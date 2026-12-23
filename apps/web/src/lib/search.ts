import MiniSearch, { type SearchResult } from "minisearch";
import type { TenderDoc } from "./types";

/**
 * Local search (spec #72). Weighted fields:
 * tender number / reference > title > category > authority > location.
 * Strict whole-word boundary matching with safe singular/plural root forms
 * and zero character-substitution fuzziness.
 */
function createIndex(): MiniSearch<TenderDoc> {
  return new MiniSearch<TenderDoc>({
    idField: "id",
    fields: [
      "tender_number",
      "ref",
      "title",
      "description",
      "category",
      "ehm_category",
      "authority",
      "state",
      "city",
      "district",
      "source",
    ],
    storeFields: ["id"],
    searchOptions: {
      boost: {
        tender_number: 8,
        ref: 6,
        title: 3.5,
        description: 2.5,
        category: 2,
        ehm_category: 1.8,
        authority: 1.5,
      },
      prefix: false,
      fuzzy: false,
      combineWith: "AND",
    },
    extractField: (doc, field) => {
      const v = String((doc as unknown as Record<string, unknown>)[field] ?? "");
      if (field === "source") return v.replace(/_/g, " ");
      return field === "authority" ? v.replace(/[|›]+/g, " ") : v;
    },
  });
}

export type TenderIndex = MiniSearch<TenderDoc>;

export function buildIndex(docs: TenderDoc[]): TenderIndex {
  const index = createIndex();
  index.addAll(docs);
  return index;
}

/**
 * Builds the index in small chunks that yield to the event loop between each,
 * so ~25k documents never block first paint or input. `cancelled` aborts early.
 */
export async function buildIndexAsync(
  docs: TenderDoc[],
  cancelled: () => boolean = () => false,
  chunkSize = 1000,
): Promise<TenderIndex | null> {
  const index = createIndex();
  for (let i = 0; i < docs.length; i += chunkSize) {
    if (cancelled()) return null;
    index.addAll(docs.slice(i, i + chunkSize));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return cancelled() ? null : index;
}

export interface SearchHit {
  doc: TenderDoc;
  score: number;
}

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Safe singular/plural root variants for alphabetic words (e.g. tiles <-> tile,
 * batteries <-> battery, boxes <-> box). Never generates character-substitution typos.
 */
export function rootVariants(word: string): string[] {
  const low = word.trim().toLowerCase();
  if (!low || !/^[a-z]+$/.test(low) || low.length <= 2) {
    return low ? [low] : [];
  }
  const out = [low];
  if (/(?:ches|shes|xes|zes|sses)$/.test(low)) {
    out.push(low.slice(0, -2));
  } else if (low.endsWith("ies") && low.length >= 5) {
    out.push(low.slice(0, -3) + "y");
  } else if (/[^aeiou]y$/.test(low) && low.length >= 4) {
    out.push(low.slice(0, -1) + "ies");
  } else if (low.endsWith("s") && !/(?:ss|is|us|ias)$/.test(low) && low.length >= 4) {
    out.push(low.slice(0, -1));
  } else if (/(?:ch|sh|x|z)$/.test(low)) {
    out.push(low + "es");
  } else if (!low.endsWith("s")) {
    out.push(low + "s");
  }
  return Array.from(new Set(out.filter(Boolean)));
}

/** Build a word-boundary regex source fragment for a single term. */
export function termRegexPattern(term: string): string {
  const clean = term.trim();
  const low = clean.toLowerCase();
  if (/^[a-z]+$/.test(low)) {
    const n = low.length;
    let pat: string;
    if (n <= 2) {
      pat = escapeRegex(low);
    } else if (/(?:ches|shes|xes|zes|sses)$/.test(low)) {
      pat = escapeRegex(low.slice(0, -2)) + "(?:es)?";
    } else if (low.endsWith("ies") && n >= 5) {
      pat = escapeRegex(low.slice(0, -3)) + "(?:y|ies)";
    } else if (/[^aeiou]y$/.test(low) && n >= 4) {
      pat = escapeRegex(low.slice(0, -1)) + "(?:y|ies)";
    } else if (low.endsWith("s") && !/(?:ss|is|us|ias)$/.test(low) && n >= 4) {
      pat = escapeRegex(low.slice(0, -1)) + "s?";
    } else if (/(?:ch|sh|x|z)$/.test(low)) {
      pat = escapeRegex(low) + "(?:es)?";
    } else if (!low.endsWith("s")) {
      pat = escapeRegex(low) + "s?";
    } else {
      pat = escapeRegex(low);
    }
    return `\\b${pat}\\b`;
  }
  return `(?<![A-Za-z0-9])${escapeRegex(clean)}(?![A-Za-z0-9])`;
}

export function buildTermRegex(term: string, flags = "i"): RegExp {
  return new RegExp(termRegexPattern(term), flags);
}

/**
 * Compiles keyword chips + draft query text into regex groups.
 * Each chip (or standalone word in draft query) forms a group whose sub-tokens must all match.
 */
export function compileKeywordGroups(chips: string[] = [], draftQuery = ""): RegExp[][] {
  const groups: RegExp[][] = [];
  for (const chip of chips) {
    const parts = chip.trim().split(/\s+/).filter(Boolean);
    if (parts.length > 0) {
      groups.push(parts.map((p) => buildTermRegex(p)));
    }
  }
  for (const tok of draftQuery.trim().split(/\s+/).filter(Boolean)) {
    groups.push([buildTermRegex(tok)]);
  }
  return groups;
}

export function searchableText(d: TenderDoc): string {
  return [
    d.title,
    d.description,
    d.authority,
    d.category,
    d.ehm_category,
    d.ref,
    d.tender_number,
    d.id,
    d.state,
    d.city,
    d.district,
    d.source?.replace(/_/g, " "),
  ]
    .filter(Boolean)
    .join(" ");
}

export function textMatchesGroups(
  text: string,
  groups: RegExp[][],
  combineWith: "AND" | "OR" = "AND",
): boolean {
  if (groups.length === 0) return true;
  if (combineWith === "OR") {
    return groups.some((grp) => grp.every((rx) => rx.test(text)));
  }
  return groups.every((grp) => grp.every((rx) => rx.test(text)));
}

export function docMatchesKeywordGroups(
  d: TenderDoc,
  groups: RegExp[][],
  combineWith: "AND" | "OR" = "AND",
): boolean {
  return textMatchesGroups(searchableText(d), groups, combineWith);
}

export function buildHighlightRegex(chips: string[] = [], draftQuery = ""): RegExp | null {
  const terms = [
    ...chips.flatMap((c) => c.trim().split(/\s+/).filter(Boolean)),
    ...draftQuery.trim().split(/\s+/).filter(Boolean),
  ];
  const unique = Array.from(new Set(terms.map((t) => t.trim()).filter((t) => t.length >= 2)));
  if (unique.length === 0) return null;
  unique.sort((a, b) => b.length - a.length);
  const pattern = unique.map((t) => termRegexPattern(t)).join("|");
  return new RegExp(`(${pattern})`, "gi");
}

/** Docs whose id / reference / tender number equals the whole query (case-insensitive). */
export function exactMatches(docs: Iterable<TenderDoc>, query: string): TenderDoc[] {
  const q = norm(query);
  if (q.length < 3) return [];
  const out: TenderDoc[] = [];
  for (const d of docs) {
    if (norm(d.tender_number) === q || norm(d.ref) === q || norm(d.id) === q) out.push(d);
  }
  return out;
}

export function termCount(query: string): number {
  return query.split(/[\s/\\_-]+/).filter(Boolean).length;
}

/** Ranked hits for one combination mode with strict whole-word boundary verification. */
export function searchHits(
  index: TenderIndex,
  docsById: Map<string, TenderDoc>,
  query: string,
  combineWith: "AND" | "OR" = "AND",
  chips: string[] = [],
): SearchHit[] {
  const groups = compileKeywordGroups(chips, query);
  if (groups.length === 0) return [];

  const allRawTerms = [...chips, ...query.trim().split(/\s+/).filter(Boolean)];
  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  const fullQuery = query.trim() || (chips.length === 1 ? chips[0].trim() : "");
  if (fullQuery) {
    for (const d of exactMatches(docsById.values(), fullQuery)) {
      seen.add(d.id);
      hits.push({ doc: d, score: 1000 });
    }
  }

  // Expand each token into safe singular/plural MiniSearch query to retrieve fast candidates
  const candidateScores = new Map<string, number>();
  for (const term of allRawTerms) {
    const subWords = term.split(/[\s/\\_-]+/).filter(Boolean);
    const expanded = subWords.flatMap((w) => rootVariants(w));
    const qStr = expanded.length > 0 ? expanded.join(" ") : term;
    const results: SearchResult[] = index.search(qStr, { combineWith: "OR" });
    for (const r of results) {
      const id = r.id as string;
      candidateScores.set(id, (candidateScores.get(id) ?? 0) + r.score);
    }
  }

  const rankedIds = Array.from(candidateScores.entries()).sort((a, b) => b[1] - a[1]);
  for (const [id, score] of rankedIds) {
    if (seen.has(id)) continue;
    const doc = docsById.get(id);
    if (!doc) continue;
    if (docMatchesKeywordGroups(doc, groups, combineWith)) {
      seen.add(id);
      hits.push({ doc, score });
    }
  }

  // Scan fallback for compound / hyphenated / short tokens that MiniSearch tokenizer missed
  if (hits.length === 0) {
    for (const doc of docsById.values()) {
      if (seen.has(doc.id)) continue;
      if (docMatchesKeywordGroups(doc, groups, combineWith)) {
        seen.add(doc.id);
        hits.push({ doc, score: 1 });
      }
    }
  }

  return hits;
}

/** Strict AND by default (or OR if explicitly passed to searchHits). Never degrades into unrelated fuzziness. */
export function searchDocs(
  index: TenderIndex,
  docsById: Map<string, TenderDoc>,
  query: string,
): SearchHit[] {
  return searchHits(index, docsById, query, "AND");
}

export function matchedFieldsForDoc(
  d: TenderDoc,
  query: string,
  chips: string[] = [],
): string[] {
  const groups = compileKeywordGroups(chips, query);
  if (groups.length === 0) return [];
  const flatRegexes = groups.flat();
  const fields: [string, string | null | undefined][] = [
    ["Title", d.title],
    ["Tender ID", d.tender_number],
    ["Ref No.", d.ref],
    ["Authority", d.authority],
    ["Description", d.description],
    ["Location", [d.state, d.city, d.district].filter(Boolean).join(" ")],
    ["Portal", d.source?.replace(/_/g, " ")],
  ];
  const matched: string[] = [];
  for (const [label, raw] of fields) {
    if (!raw) continue;
    if (flatRegexes.some((rx) => rx.test(raw))) matched.push(label);
  }
  return matched;
}

/** Whole-word quick search used while the MiniSearch index is still building. */
export function quickSearch(docs: TenderDoc[], query: string, limit = 50): TenderDoc[] {
  const groups = compileKeywordGroups([], query);
  if (groups.length === 0) return [];
  const out: TenderDoc[] = [];
  for (const d of docs) {
    if (docMatchesKeywordGroups(d, groups, "AND")) {
      out.push(d);
      if (out.length >= limit) break;
    }
  }
  return out;
}
