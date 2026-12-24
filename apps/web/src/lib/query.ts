import type { Filters } from "./filters";
import { applyFilters, passesStructure, sortDocs, valueVerdict } from "./filters";
import { parseQuery, type ParsedQuery } from "./nlq";
import { decomposeQuery, searchHits, type TenderIndex } from "./search";
import type { TenderDoc } from "./types";

/**
 * One pipeline for Discover and the command palette: exact word-boundary
 * MiniSearch ranking first, then structured filters on top. Never pads 0 results
 * with unrelated fallback matches.
 */

export interface QueryCtx {
  index: TenderIndex | null;
  byId: Map<string, TenderDoc>;
}

export interface QueryResult {
  docs: TenderDoc[];
  /** keyword AND was relaxed to OR (only when explicitly in OR mode) */
  relaxed: boolean;
  /** rows excluded only because their value is not disclosed while a value filter is active */
  hiddenUnknownValue: number;
  /** false while the search index is still building (word-boundary scan used) */
  indexed: boolean;
}

export function runQuery(docs: TenderDoc[], f: Filters, ctx: QueryCtx, now = new Date()): QueryResult {
  const kw = f.keywords.trim();
  const chips = f.keywordChips ?? [];
  const matchOp = f.matchOp ?? "AND";
  const finish = (ranked: TenderDoc[], indexed: boolean, wasRelaxed = false): QueryResult => {
    const kept: TenderDoc[] = [];
    let hidden = 0;
    for (const d of ranked) {
      const v = valueVerdict(d, f);
      if (v === "ok") kept.push(d);
      else if (v === "unknown") hidden++;
    }
    return { docs: sortDocs(kept, f.sort), relaxed: wasRelaxed, hiddenUnknownValue: hidden, indexed };
  };

  if (!kw && chips.length === 0) {
    return finish(
      docs.filter((d) => passesStructure(d, f, now)),
      ctx.index != null,
    );
  }

  if (!ctx.index) {
    const strictDocs = applyFilters(docs, { ...f, includeUnknownValue: true }, now);
    return finish(strictDocs, false);
  }

  let ranked = searchHits(ctx.index, ctx.byId, kw, matchOp, chips)
    .map((h) => h.doc)
    .filter((d) => passesStructure(d, f, now));

  // For multi-word Tier A short queries typed naturally without explicit manual chips (e.g. "developing a pipeline"),
  // if co-occurrence AND is empty, fall back strictly to whole-word matching across those meaningful words (never fuzzy typos).
  let relaxed = false;
  if (ranked.length === 0 && chips.length === 0 && matchOp === "AND") {
    const decomp = decomposeQuery(kw);
    if (decomp.tier === "short" && decomp.altGroups.length >= 2) {
      ranked = searchHits(ctx.index, ctx.byId, kw, "OR", [])
        .map((h) => h.doc)
        .filter((d) => passesStructure(d, f, now));
      relaxed = ranked.length > 0;
    }
  }
  return finish(ranked, true, relaxed);
}

/** Layer NLQ-parsed hints under explicit URL filters (explicit always wins). */
export function mergeParsed(f: Filters, parsed: ParsedQuery): Filters {

  return {
    ...f,
    keywords: parsed.keywords,
    state: f.state ?? parsed.state,
    category: f.category ?? parsed.category,
    minValue: f.minValue ?? parsed.minValue,
    maxValue: f.maxValue ?? parsed.maxValue,
    closingWithinDays: f.closingWithinDays ?? parsed.closingWithinDays,
    closingThisMonth: f.closingThisMonth || parsed.closingThisMonth === true,
    source: f.source ?? parsed.sourceHint,
  };
}

/** Raw search text -> URL params (structured hints become real, visible filters). */
export function queryToParams(raw: string, base?: URLSearchParams): URLSearchParams {
  const parsed = parseQuery(raw);
  const sp = new URLSearchParams(base);
  sp.delete("q");
  if (parsed.keywords) sp.set("q", parsed.keywords);
  if (parsed.state) sp.set("state", parsed.state);
  if (parsed.category) sp.set("category", parsed.category);
  if (parsed.minValue != null) sp.set("min", String(Math.round(parsed.minValue)));
  if (parsed.maxValue != null) sp.set("max", String(Math.round(parsed.maxValue)));
  if (parsed.closingWithinDays != null) sp.set("within", String(parsed.closingWithinDays));
  if (parsed.closingThisMonth) sp.set("month", "1");
  if (parsed.sourceHint) sp.set("source", parsed.sourceHint);
  return sp;
}

