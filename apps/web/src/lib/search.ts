import MiniSearch, { type SearchResult } from "minisearch";
import {
  buildDecomposedHighlightRegex,
  decomposeQuery,
  normalizeQueryText,
  rootVariants,
  textMatchesDecomposed,
  type DecomposedQuery,
} from "./queryDecomposer";
import type { TenderDoc } from "./types";

export {
  buildDecomposedHighlightRegex as buildHighlightRegex,
  decomposeQuery,
  rootVariants,
  textMatchesDecomposed,
};

/**
 * Local search (spec #72). Weighted fields:
 * tender number / reference > title > category > authority > location.
 * Strict whole-word boundary matching with Tier A/B query decomposition,
 * safe root inflections, domain synonyms, and zero edit-distance fuzziness.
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

export function searchableText(d: TenderDoc): string {
  return normalizeQueryText(
    [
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
      .join(" "),
  );
}

export function docMatchesDecomposed(
  d: TenderDoc,
  decomposed: DecomposedQuery,
  combineWith: "AND" | "OR" = "AND",
): boolean {
  return textMatchesDecomposed(searchableText(d), decomposed, combineWith);
}

/** Ranked hits for one combination mode using Tier A/B decomposition + strict boundary check. */
export function searchHits(
  index: TenderIndex,
  docsById: Map<string, TenderDoc>,
  query: string,
  combineWith: "AND" | "OR" = "AND",
  chips: string[] = [],
): SearchHit[] {
  const decomposed = decomposeQuery(query, chips);
  if (decomposed.altGroups.length === 0) return [];

  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  const fullQuery = query.trim() || (chips.length === 1 ? chips[0].trim() : "");
  if (fullQuery) {
    for (const d of exactMatches(docsById.values(), fullQuery)) {
      seen.add(d.id);
      hits.push({ doc: d, score: 2000 });
    }
  }

  // Retrieve MiniSearch candidates across all aliases/variants cleanly
  const candidateScores = new Map<string, number>();
  for (const ch of decomposed.chips) {
    for (const alias of ch.aliases) {
      const subWords = alias.split(/[\s/\\_-]+/).filter(Boolean);
      const expanded = subWords.flatMap((w) => rootVariants(w));
      const qStr = expanded.length > 0 ? expanded.join(" ") : alias;
      const results: SearchResult[] = index.search(qStr, { combineWith: "OR" });
      for (const r of results) {
        const id = r.id as string;
        candidateScores.set(id, (candidateScores.get(id) ?? 0) + r.score);
      }
    }
  }

  const boostScore = (doc: TenderDoc, base: number): number => {
    const titleNorm = normalizeQueryText(doc.title ?? "");
    let s = base;
    if (decomposed.phraseBoostRe && decomposed.phraseBoostRe.test(titleNorm)) {
      s += 500;
    } else if (
      decomposed.altGroups.every((grp) => grp.some((rx) => rx.test(titleNorm)))
    ) {
      s += 200;
    }
    return s;
  };

  for (const [id, score] of candidateScores.entries()) {
    if (seen.has(id)) continue;
    const doc = docsById.get(id);
    if (!doc) continue;
    if (docMatchesDecomposed(doc, decomposed, combineWith)) {
      seen.add(id);
      hits.push({ doc, score: boostScore(doc, score) });
    }
  }

  // Whole-corpus scan fallback for hyphenated compounds, acronyms (`O&M`), or multi-word synonyms
  // when MiniSearch candidate retrieval missed any tokens
  if (hits.length === 0) {
    for (const doc of docsById.values()) {
      if (seen.has(doc.id)) continue;
      if (docMatchesDecomposed(doc, decomposed, combineWith)) {
        seen.add(doc.id);
        hits.push({ doc, score: boostScore(doc, 10) });
      }
    }
  }

  hits.sort((a, b) => b.score - a.score);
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
  const decomposed = decomposeQuery(query, chips);
  if (decomposed.altGroups.length === 0) return [];
  const flatRegexes = decomposed.altGroups.flat();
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
    const normRaw = normalizeQueryText(raw);
    if (flatRegexes.some((rx) => rx.test(normRaw))) matched.push(label);
  }
  return matched;
}

/** Whole-word quick search used while the MiniSearch index is still being built. */
export function quickSearch(docs: TenderDoc[], query: string, limit = 50): TenderDoc[] {
  const decomposed = decomposeQuery(query);
  if (decomposed.altGroups.length === 0) return [];
  const out: TenderDoc[] = [];
  for (const d of docs) {
    if (docMatchesDecomposed(d, decomposed, "AND")) {
      out.push(d);
      if (out.length >= limit) break;
    }
  }
  return out;
}
