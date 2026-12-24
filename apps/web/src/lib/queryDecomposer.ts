/** Three-tier query decomposition, domain synonyms, safe root inflections, and state aliases. */

export const GLUE_WORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "in",
  "to",
  "for",
  "and",
  "or",
  "on",
  "at",
  "by",
  "with",
  "from",
  "is",
  "are",
  "was",
  "were",
  "as",
  "into",
  "through",
  "during",
  "including",
  "under",
  "about",
  "above",
  "below",
  "between",
  "such",
  "that",
  "this",
  "these",
  "those",
  "via",
  "per",
  "its",
  "be",
  "will",
  "shall",
  "should",
  "must",
  "may",
  "can",
  "inviting",
  "invited",
]);

const ATOMIC_ID_RE = /\b(?:GEM\/\d{4}\/[A-Z]{1,4}\/\d+|\d{4}_[A-Za-z0-9]+_\d+_\d+)\b/gi;
const ORG_ACRONYM_RE = /([A-Z][A-Za-z0-9&.,'\- ]{5,90}?)\s*\(([A-Z]{2,12})\)(?=\s|$|[.,;:])/g;

const BOILERPLATE_PREFIXES: readonly RegExp[] = [
  /\brequest\s+for\s+expressions?\s+of\s+interest\s*(?:\(\s*REOI\s*\))?\b/gi,
  /\brequest\s+for\s+(?:proposal|quotation|qualification)\s*(?:\(\s*(?:RFP|RFQ)\s*\))?\b/gi,
  /\bexpressions?\s+of\s+interest\s*(?:\(\s*EOI\s*\))?\b/gi,
  /\bnotice\s+inviting\s+(?:tender|e-?tender|bid|proposal)s?\s*(?:\(\s*(?:NIT|NIB)\s*\))?\b/gi,
  /\bselection\s+of\s+(?:consultants?|agency|firm|vendor|service\s+provider)s?\s*(?:for)?\b/gi,
  /\bengagement\s+of\s+(?:consultants?|agency|firm)s?\s*(?:for)?\b/gi,
  /\bhiring\s+of\s+(?:consultants?|agency|service\s+provider)s?\s*(?:for)?\b/gi,
  /\bappointment\s+of\s+(?:consultants?|agency)s?\s*(?:for)?\b/gi,
  /\b(?:tender|bid|e-?tender)\s+(?:notice\s+)?for\b/gi,
  /\b(?:supply|procurement)\s+of\b/gi,
  /^\s*providing\b|\bproviding\s+services\s+of\b/gi,
  /\(\s*(?:REOI|EOI|RFP|RFQ|NIT|NIB)\s*\)/gi,
];

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["stp", "sewage treatment plant", "sewerage treatment plant"],
  ["etp", "effluent treatment plant"],
  ["wtp", "water treatment plant"],
  ["eia", "environmental impact assessment"],
  ["dpr", "detailed project report"],
  ["pmc", "project management consultancy", "project management consultant"],
  ["o&m", "o & m", "operation and maintenance", "operations and maintenance", "operation maintenance", "operations maintenance"],
  ["gis", "geographic information system", "geographical information system"],
  ["esg", "environmental social and governance"],
  ["eoi", "expression of interest"],
  ["reoi", "request for expressions of interest", "request for expression of interest"],
  ["rfp", "request for proposal"],
  ["biodiversity", "bio-diversity", "bio diversity"],
  ["waterbody", "water body", "water-body"],
  ["wastewater", "waste water", "waste-water"],
  ["hydrogeology", "hydro-geology"],
  ["geotechnical", "geo-technical"],
  ["groundwater", "ground water", "ground-water"],
  ["rainwater", "rain water", "rain-water"],
  ["lake rejuvenation", "waterbody rejuvenation", "pond restoration"],
];

const COMPOUND_HYPHEN_MAP: Record<string, string> = {
  biodiversity: "bio[-\\s]?diversit(?:y|ies)",
  waterbody: "water[-\\s]?bod(?:y|ies)",
  wastewater: "waste[-\\s]?waters?",
  hydrogeology: "hydro[-\\s]?geolog(?:y|ical)",
  geotechnical: "geo[-\\s]?technical",
  groundwater: "ground[-\\s]?waters?",
  rainwater: "rain[-\\s]?waters?",
  egovernance: "e[-\\s]?governance",
};

const KNOWN_SHORT_ACRONYMS = new Set([
  "ai",
  "it",
  "up",
  "mp",
  "hp",
  "jk",
  "uk",
  "wb",
  "hr",
  "tn",
  "ap",
  "ev",
  "gis",
  "stp",
  "etp",
  "wtp",
  "eia",
  "dpr",
  "pmc",
  "esg",
  "eoi",
  "rfp",
]);

const STEM_IRREGULAR_E = new Set([
  "provid",
  "manag",
  "mak",
  "creat",
  "prepar",
  "operat",
  "rejuvenat",
  "evaluat",
  "upgrad",
  "updat",
  "integrat",
  "mitigat",
]);

const ACTION_VERB_STEMS = new Set([
  "develop",
  "establish",
  "implement",
  "construct",
  "monitor",
  "survey",
  "install",
  "conduct",
  "design",
  "plan",
  "assess",
  "build",
  "deploy",
  "strengthen",
  "enhanc",
  "improv",
  "support",
  "deliver",
  "perform",
  "execut",
  "moderniz",
  "restor",
]);

export function normalizeQueryText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n|\n|\r|\t/g, " ")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function expandDomainSynonyms(phrase: string): string[] {
  const low = normalizeQueryText(phrase).toLowerCase();
  if (!low) return [];
  const collapsed = low.replace(/\s+/g, "");
  const out = new Set<string>([low]);
  for (const grp of SYNONYM_GROUPS) {
    if (grp.includes(low) || (collapsed === "o&m" && grp.includes("o&m"))) {
      for (const item of grp) out.add(item);
    }
  }
  return Array.from(out);
}

export function rootVariants(word: string): string[] {
  const low = word.trim().toLowerCase();
  if (!low) return [];
  if (low === "o&m") return ["o&m"];
  const alnum = low.replace(/-+/g, "");
  if (alnum in COMPOUND_HYPHEN_MAP) {
    return Array.from(new Set([low, alnum]));
  }
  if (!/^[a-z]+$/.test(low) || low.length <= 2) {
    return [low];
  }
  const out = [low];
  if (low.endsWith("ing") && low.length >= 6) {
    const stem = low.slice(0, -3);
    if (STEM_IRREGULAR_E.has(stem)) {
      const base = stem + "e";
      out.push(base, base + "s", base + "d", stem + "ing", base + "ment");
    } else if (ACTION_VERB_STEMS.has(stem)) {
      out.push(stem, stem + "s", stem + "es", stem + "ed", stem + "ing", stem + "ment", stem + "ion");
    }
  } else if (low.endsWith("ed") && low.length >= 6) {
    const stem = low.slice(0, -2);
    if (STEM_IRREGULAR_E.has(stem)) {
      const base = stem + "e";
      out.push(base, base + "s", base + "d", stem + "ing", base + "ment");
    } else if (ACTION_VERB_STEMS.has(stem)) {
      out.push(stem, stem + "s", stem + "ed", stem + "ing", stem + "ment");
    }
  } else if (low.endsWith("ment") && low.length >= 8) {
    const stem = low.slice(0, -4);
    if (STEM_IRREGULAR_E.has(stem) || ACTION_VERB_STEMS.has(stem)) {
      const base = stem + (STEM_IRREGULAR_E.has(stem) ? "e" : "");
      out.push(base, base + "s", stem + "ed", stem + "ing", low);
    }
  } else if (/(?:ches|shes|xes|zes|sses)$/.test(low)) {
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

export function termRegexPattern(term: string): string {
  const clean = normalizeQueryText(term);
  const low = clean.toLowerCase();
  if (!low) return "";
  if (low === "o&m" || low === "o & m") {
    return "(?<![A-Za-z0-9])o\\s*&\\s*m(?![A-Za-z0-9])";
  }
  const collapsed = low.replace(/[-\s]+/g, "");
  if (collapsed in COMPOUND_HYPHEN_MAP) {
    return `\\b${COMPOUND_HYPHEN_MAP[collapsed]}\\b`;
  }
  if (/^[a-z]+$/.test(low)) {
    const n = low.length;
    let pat: string;
    if (n <= 2) {
      pat = escapeRegex(low);
    } else if (low.endsWith("ing") && n >= 6 && STEM_IRREGULAR_E.has(low.slice(0, -3))) {
      pat = escapeRegex(low.slice(0, -3)) + "(?:e|es|ed|ing|ement|ations?)?";
    } else if (low.endsWith("ing") && n >= 6 && ACTION_VERB_STEMS.has(low.slice(0, -3))) {
      pat = escapeRegex(low.slice(0, -3)) + "(?:s|es|ed|ing|ments?|ions?)?";
    } else if (low.endsWith("ed") && n >= 6 && STEM_IRREGULAR_E.has(low.slice(0, -2))) {
      pat = escapeRegex(low.slice(0, -2)) + "(?:e|es|ed|ing|ement)?";
    } else if (low.endsWith("ed") && n >= 6 && ACTION_VERB_STEMS.has(low.slice(0, -2))) {
      pat = escapeRegex(low.slice(0, -2)) + "(?:s|es|ed|ing|ments?)?";
    } else if (low.endsWith("ment") && n >= 8 && (ACTION_VERB_STEMS.has(low.slice(0, -4)) || STEM_IRREGULAR_E.has(low.slice(0, -4)))) {
      const stem = low.slice(0, -4);
      pat = escapeRegex(stem) + (STEM_IRREGULAR_E.has(stem) ? "(?:e|es|ed|ing|ement)?" : "(?:s|es|ed|ing|ments?)?");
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
  if (low.includes("-") && /^[a-z]+(?:-[a-z]+)+$/.test(low)) {
    const parts = low.split("-").filter(Boolean).map(escapeRegex);
    return `\\b${parts.join("[-\\s]?")}s?\\b`;
  }
  return `(?<![A-Za-z0-9])${escapeRegex(clean)}(?![A-Za-z0-9])`;
}

export function compilePhraseAltRegex(phraseOrTerm: string, flags = "i"): RegExp {
  const words = normalizeQueryText(phraseOrTerm).split(/\s+/).filter(Boolean);
  if (words.length <= 1) {
    return new RegExp(termRegexPattern(phraseOrTerm), flags);
  }
  const parts = words.map((w) => termRegexPattern(w)).filter(Boolean);
  return new RegExp(parts.join("\\s+"), flags);
}

export interface QueryChip {
  label: string;
  aliases: string[];
  kind: "id" | "org" | "phrase" | "manual";
}

export interface DecomposedQuery {
  tier: "empty" | "short" | "long" | "chips";
  normalized: string;
  chips: QueryChip[];
  meaningfulTerms: string[];
  altGroups: RegExp[][];
  phraseBoostRe: RegExp | null;
}

export function extractLongChips(rawNorm: string): QueryChip[] {
  let work = normalizeQueryText(rawNorm);
  const idChips: QueryChip[] = [];
  const orgChips: QueryChip[] = [];
  const phraseCandidates: { score: number; chip: QueryChip }[] = [];
  const seen = new Set<string>();

  for (const m of work.matchAll(ATOMIC_ID_RE)) {
    const tid = m[0].trim();
    if (!seen.has(tid.toLowerCase())) {
      seen.add(tid.toLowerCase());
      idChips.push({ label: tid, aliases: [tid], kind: "id" });
    }
  }
  work = work.replace(ATOMIC_ID_RE, " ");

  for (const bp of BOILERPLATE_PREFIXES) {
    work = work.replace(bp, " , ");
  }

  work = work.replace(ORG_ACRONYM_RE, (_all, rawFull: string, rawAcr: string) => {
    const cleanedRaw = normalizeQueryText(rawFull).replace(/^[,;:\-]+|[,;:\-]+$/g, "");
    const prepSplit = cleanedRaw.split(/\b(?:by|from|to|with|under|regarding|through)\s+(?=[A-Z])/);
    let prefixKept = "";
    let orgCand = cleanedRaw;
    if (prepSplit.length > 1) {
      prefixKept = prepSplit.slice(0, -1).join(" ").replace(/^[,;:\-]+|[,;:\-]+$/g, "").trim();
      orgCand = prepSplit[prepSplit.length - 1].replace(/^[,;:\-]+|[,;:\-]+$/g, "").trim();
    }
    const words = orgCand.split(/\s+/);
    while (words.length > 0 && GLUE_WORDS.has(words[0].toLowerCase())) {
      words.shift();
    }
    const fullClean = words.join(" ");
    const acronym = rawAcr.trim();
    if (/^(?:REOI|EOI|RFP|RFQ|NIT|NIB)$/i.test(acronym)) {
      return ` ${prefixKept} ${fullClean} `;
    }
    if (fullClean && fullClean.split(/\s+/).length >= 2 && !seen.has(acronym.toLowerCase())) {
      seen.add(acronym.toLowerCase());
      orgChips.push({ label: acronym, aliases: [acronym, fullClean], kind: "org" });
    } else if (!seen.has(acronym.toLowerCase())) {
      seen.add(acronym.toLowerCase());
      orgChips.push({ label: acronym, aliases: [acronym], kind: "org" });
    }
    return prefixKept ? ` ${prefixKept} , ` : " , ";
  });

  const segments = work
    .split(/[,;:.!?()[\]]+|\s+-\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const rawWords = seg.split(/\s+/).map((w) => w.replace(/^[.,;:'"]+|[.,;:'"]+$/g, ""));
    const runs: string[][] = [];
    let cur: string[] = [];
    for (const w of rawWords) {
      const low = w.toLowerCase();
      if (!w || GLUE_WORDS.has(low)) {
        if (cur.length > 0) {
          runs.push(cur);
          cur = [];
        }
        continue;
      }
      cur.push(w);
    }
    if (cur.length > 0) runs.push(cur);

    for (const run of runs) {
      if (run.length === 1) {
        const tok = run[0];
        if (tok.length >= 4 || KNOWN_SHORT_ACRONYMS.has(tok.toLowerCase())) {
          if (!seen.has(tok.toLowerCase())) {
            seen.add(tok.toLowerCase());
            const score = 45 + (tok === tok.toUpperCase() ? 15 : 0) + Math.min(15, tok.length);
            phraseCandidates.push({ score, chip: { label: tok, aliases: [tok], kind: "phrase" } });
          }
        }
      } else if (run.length === 2) {
        const lbl = run.join(" ");
        if (!seen.has(lbl.toLowerCase())) {
          seen.add(lbl.toLowerCase());
          phraseCandidates.push({ score: 88, chip: { label: lbl, aliases: [lbl], kind: "phrase" } });
        }
      } else {
        for (let i = 0; i < run.length; i += 2) {
          const chunk = run.slice(i, i + 2);
          if (chunk.length === 1 && chunk[0].length < 5) continue;
          const lbl = chunk.join(" ");
          if (!seen.has(lbl.toLowerCase())) {
            seen.add(lbl.toLowerCase());
            phraseCandidates.push({
              score: 82 + chunk.length * 4 - i,
              chip: { label: lbl, aliases: [lbl], kind: "phrase" },
            });
          }
        }
      }
    }
  }

  phraseCandidates.sort((a, b) => b.score - a.score);
  return [...idChips, ...orgChips, ...phraseCandidates.map((p) => p.chip)].slice(0, 4);
}

export function decomposeQuery(q = "", explicitChips: string[] = []): DecomposedQuery {
  const normQ = normalizeQueryText(q);
  const manualChips = explicitChips.map(normalizeQueryText).filter(Boolean);
  const chips: QueryChip[] = [];
  const seen = new Set<string>();
  for (const mc of manualChips) {
    if (!seen.has(mc.toLowerCase())) {
      seen.add(mc.toLowerCase());
      chips.push({ label: mc, aliases: [mc], kind: "manual" });
    }
  }

  const rawWords = normQ ? normQ.split(/\s+/).filter(Boolean) : [];
  if (rawWords.length === 0 && chips.length === 0) {
    return {
      tier: "empty",
      normalized: "",
      chips: [],
      meaningfulTerms: [],
      altGroups: [],
      phraseBoostRe: null,
    };
  }

  let meaningfulTerms: string[] = [];
  let phraseBoostRe: RegExp | null = null;
  let tier: DecomposedQuery["tier"] = "short";

  if (rawWords.length >= 5 && chips.length === 0) {
    tier = "long";
    chips.push(...extractLongChips(normQ));
    meaningfulTerms = chips.map((c) => c.label);
  } else {
    tier = chips.length > 0 && rawWords.length === 0 ? "chips" : "short";
    if (rawWords.length > 0) {
      let filtered = rawWords.filter(
        (w) => !GLUE_WORDS.has(w.toLowerCase().replace(/^[.,;:'"]+|[.,;:'"]+$/g, "")),
      );
      if (filtered.length === 0) filtered = rawWords;
      meaningfulTerms = filtered;

      if (rawWords.length >= 2) {
        const parts = rawWords.map((w) => {
          const wl = w.toLowerCase().replace(/^[.,;:'"]+|[.,;:'"]+$/g, "");
          return GLUE_WORDS.has(wl) ? `(?:\\b${escapeRegex(wl)}\\b\\s+)*` : `${termRegexPattern(w)}\\s*`;
        });
        try {
          phraseBoostRe = new RegExp(parts.join("").trim(), "i");
        } catch {
          phraseBoostRe = null;
        }
      }

      let fullSyns = expandDomainSynonyms(normQ);
      if (fullSyns.length <= 1) {
        fullSyns = expandDomainSynonyms(meaningfulTerms.join(" "));
      }
      if (fullSyns.length > 1) {
        chips.push({ label: normQ, aliases: fullSyns, kind: "phrase" });
      } else {
        for (const w of meaningfulTerms) {
          chips.push({ label: w, aliases: expandDomainSynonyms(w), kind: "manual" });
        }
      }
    }
  }

  const altGroups: RegExp[][] = [];
  for (const ch of chips) {
    const rxs: RegExp[] = [];
    const seenPat = new Set<string>();
    for (const alias of ch.aliases) {
      const alts = expandDomainSynonyms(alias);
      for (const cand of alts) {
        const rx = compilePhraseAltRegex(cand);
        if (rx.source && !seenPat.has(rx.source)) {
          seenPat.add(rx.source);
          rxs.push(rx);
        }
      }
    }
    if (rxs.length > 0) altGroups.push(rxs);
  }

  return {
    tier,
    normalized: normQ,
    chips,
    meaningfulTerms,
    altGroups,
    phraseBoostRe,
  };
}

export function textMatchesDecomposed(
  text: string,
  decomposed: DecomposedQuery,
  combineWith: "AND" | "OR" = "AND",
): boolean {
  if (decomposed.altGroups.length === 0) return true;
  if (combineWith === "OR") {
    return decomposed.altGroups.some((grp) => grp.some((rx) => rx.test(text)));
  }
  return decomposed.altGroups.every((grp) => grp.some((rx) => rx.test(text)));
}

/** Collect regexes from active search chips/query excluding glue words for safe highlighting. */
export function buildDecomposedHighlightRegex(chips: string[] = [], draftQuery = ""): RegExp | null {
  const decomp = decomposeQuery(draftQuery, chips);
  if (decomp.altGroups.length === 0) return null;
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const grp of decomp.altGroups) {
    for (const rx of grp) {
      if (rx.source && !seen.has(rx.source)) {
        seen.add(rx.source);
        patterns.push(rx.source);
      }
    }
  }
  if (patterns.length === 0) return null;
  patterns.sort((a, b) => b.length - a.length);
  return new RegExp(`(${patterns.join("|")})`, "gi");
}

const STATE_ALIASES: Record<string, string> = {
  orissa: "odisha",
  uttaranchal: "uttarakhand",
  pondicherry: "puducherry",
  bangalore: "bengaluru",
  gurgaon: "gurugram",
  bombay: "mumbai",
  madras: "chennai",
  calcutta: "kolkata",
  "j&k": "jammu and kashmir",
  "jammu & kashmir": "jammu and kashmir",
  "new delhi": "delhi",
};

export function canonicalizeIndianLocation(value: string | null | undefined): string {
  const clean = (value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return STATE_ALIASES[clean] ?? STATE_ALIASES[(value ?? "").trim().toLowerCase()] ?? clean;
}
