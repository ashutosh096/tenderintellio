import { stateKey, type ParsedQuery } from "./nlq";
import { classifyEhmCategory } from "./match";
import { decomposeQuery, docMatchesDecomposed, searchableText } from "./search";
import { effectiveTenderStatus, istMonthEnd } from "./format";
import type { TenderDoc } from "./types";

/**
 * URL-encoded filter state (spec #57). Every filter is a query param so
 * searches are shareable and back-button safe.
 */

export const MARKET_CATEGORIES = [
  "Consultancy & Advisory",
  "Works & Civil",
  "IT & Software",
  "Goods & Equipment",
  "Survey & GIS",
] as const;

export type MarketCategory = (typeof MARKET_CATEGORIES)[number];

const MARKET_RULES: [MarketCategory, RegExp][] = [
  [
    "Survey & GIS",
    /\b(?:gis|remote\s*sens|lidar|dgps|topograph|bathymetr|geophysic|hydrogeolog|hydrolog|soil\s+test|survey|mapping|drone|uav|cartograph)\b/i,
  ],
  [
    "IT & Software",
    /\b(?:software|erp|portal|website|web\s*app|mobile\s*app|cloud|server|cyber|database|dashboard|ai\s+based|machine\s+learning|it\s+system|digitization|cctv|biometric|networking|computer)\b/i,
  ],
  [
    "Consultancy & Advisory",
    /\b(?:consultan|advisory|study|assessment|audit|dpr|feasibility|master\s+plan|mobility\s+plan|capacity\s+building|training|monitoring\s+agency|third\s+party|pmc|evaluation|eia|esg|rfp|eoi)\b/i,
  ],
  [
    "Works & Civil",
    /\b(?:epc|civil\s+work|construction|rejuvenation|desilting|excavation|stp|sewage\s+treatment|road|highway|bridge|culvert|building|renovation|electrification|solar\s+power\s+plant|installation|laying\s+of|maintenance|drainage|horticulture|canteen|housekeeping)\b/i,
  ],
  [
    "Goods & Equipment",
    /\b(?:supply|procurement\s+of|purchase\s+of|equipment|instrument|detector|analyzer|machinery|furniture|vehicle|tipper|truck|laptop|printer|pump|cable|wire|transformer|meter|battery|kit)\b/i,
  ],
];

export function classifyMarketCategory(d: TenderDoc): MarketCategory {
  const text = `${d.title ?? ""} ${d.category ?? ""} ${d.description ?? ""}`.trim();
  for (const [label, pat] of MARKET_RULES) {
    if (pat.test(text)) return label;
  }
  const t = (d.type ?? "").toLowerCase();
  if (t === "works") return "Works & Civil";
  if (t === "goods") return "Goods & Equipment";
  return "Consultancy & Advisory";
}

export interface Filters extends ParsedQuery {
  keywordChips?: string[];
  matchOp?: "AND" | "OR";
  includeClosed?: boolean;
  buyer?: string;
  exclude?: string;
  status?: string;
  source?: string;
  sources?: string[];
  ehmCategory?: string;
  marketCategory?: string;
  marketCategories?: string[];
  newToday?: boolean;
  changed?: boolean;
  sort?: "relevance" | "closing" | "value" | "newest";
  /** include tenders whose value is not disclosed even when a value filter is active */
  includeUnknownValue?: boolean;
}

export function filtersFromSearchParams(sp: URLSearchParams): Filters {
  const f: Filters = { keywords: sp.get("q") ?? "" };
  const rawChips = sp
    .getAll("kw")
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawChips.length > 0) {
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const c of rawChips) {
      const k = c.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        deduped.push(c);
      }
    }
    f.keywordChips = deduped;
  }
  if (sp.get("op")?.toLowerCase() === "or") f.matchOp = "OR";
  if (sp.get("closed") === "1") f.includeClosed = true;
  if (sp.get("exclude")) f.exclude = sp.get("exclude")!;
  if (sp.get("buyer")) f.buyer = sp.get("buyer")!;
  if (sp.get("state")) f.state = sp.get("state")!;
  if (sp.get("category")) f.category = sp.get("category")!;
  const min = parseFloatSafe(sp.get("min"));
  if (min != null) f.minValue = min;
  const max = parseFloatSafe(sp.get("max"));
  if (max != null) f.maxValue = max;
  const days = parseIntSafe(sp.get("within"));
  if (days != null) f.closingWithinDays = days;
  if (sp.get("month") === "1") f.closingThisMonth = true;
  const rawSource = sp.get("source");
  if (rawSource) {
    const list = rawSource.split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length === 1) f.source = list[0];
    if (list.length > 0) f.sources = list;
  }
  if (sp.get("ehm")) f.ehmCategory = sp.get("ehm")!;
  const rawMcat = sp.get("mcat");
  if (rawMcat) {
    const list = rawMcat.split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length === 1) f.marketCategory = list[0];
    if (list.length > 0) f.marketCategories = list;
  }
  if (sp.get("newToday") === "1") f.newToday = true;
  if (sp.get("changed") === "1") f.changed = true;
  if (sp.get("status")) f.status = sp.get("status")!;
  if (sp.get("unknown") === "1") f.includeUnknownValue = true;
  if (sp.get("sort")) f.sort = sp.get("sort") as Filters["sort"];
  return f;
}

export function filtersToSearchParams(f: Filters): URLSearchParams {
  const sp = new URLSearchParams();
  if (f.keywords) sp.set("q", f.keywords);
  if (f.keywordChips && f.keywordChips.length > 0) sp.set("kw", f.keywordChips.join(","));
  if (f.matchOp === "OR") sp.set("op", "or");
  if (f.includeClosed) sp.set("closed", "1");
  if (f.exclude) sp.set("exclude", f.exclude);
  if (f.buyer) sp.set("buyer", f.buyer);
  if (f.state) sp.set("state", f.state);
  if (f.category) sp.set("category", f.category);
  if (f.minValue != null) sp.set("min", String(Math.round(f.minValue)));
  if (f.maxValue != null) sp.set("max", String(Math.round(f.maxValue)));
  if (f.closingWithinDays != null) sp.set("within", String(f.closingWithinDays));
  if (f.closingThisMonth) sp.set("month", "1");
  const srcList = f.sources && f.sources.length > 0 ? f.sources : f.source ? [f.source] : [];
  if (srcList.length > 0) sp.set("source", srcList.join(","));
  if (f.ehmCategory) sp.set("ehm", f.ehmCategory);
  const mcatList =
    f.marketCategories && f.marketCategories.length > 0
      ? f.marketCategories
      : f.marketCategory
        ? [f.marketCategory]
        : [];
  if (mcatList.length > 0) sp.set("mcat", mcatList.join(","));
  if (f.newToday) sp.set("newToday", "1");
  if (f.changed) sp.set("changed", "1");
  if (f.status) sp.set("status", f.status);
  if (f.includeUnknownValue) sp.set("unknown", "1");
  if (f.sort && f.sort !== "relevance") sp.set("sort", f.sort);
  return sp;
}

// ---- deterministic filtering + ranking --------------------------------------

export function valueFilterActive(f: Filters): boolean {
  return f.minValue != null || f.maxValue != null;
}

/**
 * Value filter verdict. A missing value is UNKNOWN, never zero (spec #31):
 * with an active value filter unknown rows are excluded unless the user opts
 * in, and callers surface how many were hidden.
 */
export function valueVerdict(d: TenderDoc, f: Filters): "ok" | "fail" | "unknown" {
  if (!valueFilterActive(f)) return "ok";
  if (d.value == null) return f.includeUnknownValue ? "ok" : "unknown";
  if (f.minValue != null && d.value < f.minValue) return "fail";
  if (f.maxValue != null && d.value > f.maxValue) return "fail";
  return "ok";
}

const CENTRAL_SOURCES = new Set([
  "gem_browser",
  "gem_bids",
  "cppp_epublish",
  "central_browser",
  "defproc_browser",
  "niua_tenders",
  "nmcg_tenders",
  "worldbank_india",
  "afd_india",
  "live_url",
  "uploaded_pdf",
  "nhai_tenders",
  "nhpc_tenders",
  "bee_browser",
  "niti_browser",
  "ndma_browser",
  "cgwb_browser",
]);

/** Every structured (non-keyword, non-value) filter. Shared by strict and relaxed paths. */
export function passesStructure(d: TenderDoc, f: Filters, now = new Date()): boolean {
  if (f.exclude) {
    const text = searchableText(d);
    if (f.exclude.toLowerCase().split(",").some(term => term.trim() && text.includes(term.trim()))) return false;
  }
  if (f.buyer && d.authority !== f.buyer) return false;
  if (f.state) {
    if (f.state === "Central / Pan-India") {
      const isCentral =
        !d.state ||
        CENTRAL_SOURCES.has(d.source) ||
        d.state.toLowerCase().includes("delhi") ||
        d.state.toLowerCase().includes("central");
      if (!isCentral) return false;
    } else if (stateKey(d.state) !== stateKey(f.state)) {
      return false;
    }
  }
  const srcList = f.sources && f.sources.length > 0 ? f.sources : f.source ? [f.source] : [];
  if (srcList.length > 0 && !srcList.includes(d.source)) return false;
  if (f.ehmCategory && classifyEhmCategory(d) !== f.ehmCategory) return false;
  const mcatList =
    f.marketCategories && f.marketCategories.length > 0
      ? f.marketCategories
      : f.marketCategory
        ? [f.marketCategory]
        : [];
  if (mcatList.length > 0 && !mcatList.includes(classifyMarketCategory(d))) return false;
  if (f.status && effectiveTenderStatus(d.status, d.closing_at, now.getTime()) !== f.status) return false;
  if (f.category && !(d.category ?? "").toLowerCase().includes(f.category.toLowerCase())) return false;
  const closing = d.closing_at ? new Date(d.closing_at).getTime() : null;
  if (f.closingWithinDays != null) {
    if (closing == null || Number.isNaN(closing)) return false;
    const horizon = now.getTime() + f.closingWithinDays * 86_400_000;
    if (closing < now.getTime() || closing > horizon) return false;
  }
  if (f.closingThisMonth) {
    if (closing == null || Number.isNaN(closing)) return false;
    if (closing < now.getTime() || closing > istMonthEnd(now)) return false;
  }
  return true;
}

/** Whole-word + Tier A/B decomposed keyword filtering (used until the search index is ready). */
export function applyFilters(docs: TenderDoc[], f: Filters, now = new Date()): TenderDoc[] {
  const decomposed = decomposeQuery(f.keywords ?? "", f.keywordChips ?? []);
  const op = f.matchOp ?? "AND";
  return docs.filter((d) => {
    if (!passesStructure(d, f, now)) return false;
    if (valueVerdict(d, f) !== "ok") return false;
    return docMatchesDecomposed(d, decomposed, op);
  });
}

/**
 * Strict AND filtering; when it would return zero results for multi-term
 * queries, degrade gracefully to ranked OR (matched-terms count desc). Only the
 * keyword AND is relaxed: every structured filter stays in force.
 */
export function applyFiltersRelaxed(
  docs: TenderDoc[],
  f: Filters,
  now = new Date(),
): { docs: TenderDoc[]; relaxed: boolean } {
  const strict = applyFilters(docs, f, now);
  const kw = f.keywords.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  if (strict.length > 0 || kw.length < 2) {
    return { docs: strict, relaxed: false };
  }
  const scored = docs
    .map((d) => {
      const hay = searchableText(d);
      let hits = 0;
      for (const t of kw) if (hay.includes(t)) hits++;
      return { d, hits };
    })
    .filter((x) => x.hits > 0 && passesStructure(x.d, f, now) && valueVerdict(x.d, f) === "ok")
    .sort((a, b) => b.hits - a.hits)
    .map((x) => x.d);
  return { docs: scored, relaxed: scored.length > 0 };
}

export function sortDocs(docs: TenderDoc[], sort: Filters["sort"]): TenderDoc[] {
  const arr = [...docs];
  switch (sort) {
    case "closing":
      return arr.sort(
        (a, b) => ts(a.closing_at, Infinity) - ts(b.closing_at, Infinity),
      );
    case "value":
      return arr.sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
    case "newest":
      return arr.sort((a, b) => ts(b.published_at, 0) - ts(a.published_at, 0));
    default:
      return arr;
  }
}

function ts(v: string | null, fallback: number): number {
  if (!v) return fallback;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? fallback : t;
}

function parseFloatSafe(s: string | null): number | undefined {
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

function parseIntSafe(s: string | null): number | undefined {
  if (!s) return undefined;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}
