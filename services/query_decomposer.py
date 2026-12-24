"""Three-tier search query normalization, domain synonym expansion, and long-paste decomposition."""

from __future__ import annotations

import re
from dataclasses import dataclass

GLUE_WORDS: frozenset[str] = frozenset(
    {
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
    }
)

_ATOMIC_ID_RE = re.compile(
    r"\b(?:GEM/\d{4}/[A-Z]{1,4}/\d+|\d{4}_[A-Za-z0-9]+_\d+_\d+)\b",
    re.IGNORECASE,
)

_ORG_ACRONYM_RE = re.compile(
    r"([A-Z][A-Za-z0-9&.,'\- ]{5,90}?)\s*\(([A-Z]{2,12})\)(?=\s|$|[.,;:])"
)

_BOILERPLATE_PREFIXES: tuple[re.Pattern[str], ...] = (
    re.compile(r"\brequest\s+for\s+expressions?\s+of\s+interest\s*(?:\(\s*REOI\s*\))?\b", re.I),
    re.compile(r"\brequest\s+for\s+(?:proposal|quotation|qualification)\s*(?:\(\s*(?:RFP|RFQ)\s*\))?\b", re.I),
    re.compile(r"\bexpressions?\s+of\s+interest\s*(?:\(\s*EOI\s*\))?\b", re.I),
    re.compile(r"\bnotice\s+inviting\s+(?:tender|e-?tender|bid|proposal)s?\s*(?:\(\s*(?:NIT|NIB)\s*\))?\b", re.I),
    re.compile(r"\bselection\s+of\s+(?:consultants?|agency|firm|vendor|service\s+provider)s?\s*(?:for)?\b", re.I),
    re.compile(r"\bengagement\s+of\s+(?:consultants?|agency|firm)s?\s*(?:for)?\b", re.I),
    re.compile(r"\bhiring\s+of\s+(?:consultants?|agency|service\s+provider)s?\s*(?:for)?\b", re.I),
    re.compile(r"\bappointment\s+of\s+(?:consultants?|agency)s?\s*(?:for)?\b", re.I),
    re.compile(r"\b(?:tender|bid|e-?tender)\s+(?:notice\s+)?for\b", re.I),
    re.compile(r"\b(?:supply|procurement)\s+of\b", re.I),
    re.compile(r"^\s*providing\b|\bproviding\s+services\s+of\b", re.I),
    re.compile(r"\(\s*(?:REOI|EOI|RFP|RFQ|NIT|NIB)\s*\)", re.I),
)

_SYNONYM_GROUPS: tuple[tuple[str, ...], ...] = (
    ("stp", "sewage treatment plant", "sewerage treatment plant"),
    ("etp", "effluent treatment plant"),
    ("wtp", "water treatment plant"),
    ("eia", "environmental impact assessment"),
    ("dpr", "detailed project report"),
    ("pmc", "project management consultancy", "project management consultant"),
    ("o&m", "o & m", "operation and maintenance", "operations and maintenance", "operation maintenance", "operations maintenance"),
    ("gis", "geographic information system", "geographical information system"),
    ("esg", "environmental social and governance"),
    ("eoi", "expression of interest"),
    ("reoi", "request for expressions of interest", "request for expression of interest"),
    ("rfp", "request for proposal"),
    ("biodiversity", "bio-diversity", "bio diversity"),
    ("waterbody", "water body", "water-body"),
    ("wastewater", "waste water", "waste-water"),
    ("hydrogeology", "hydro-geology"),
    ("geotechnical", "geo-technical"),
    ("groundwater", "ground water", "ground-water"),
    ("rainwater", "rain water", "rain-water"),
    ("lake rejuvenation", "waterbody rejuvenation", "pond restoration"),
)

_COMPOUND_HYPHEN_MAP: dict[str, str] = {
    "biodiversity": r"bio[-\s]?diversit(?:y|ies)",
    "waterbody": r"water[-\s]?bod(?:y|ies)",
    "wastewater": r"waste[-\s]?waters?",
    "hydrogeology": r"hydro[-\s]?geolog(?:y|ical)",
    "geotechnical": r"geo[-\s]?technical",
    "groundwater": r"ground[-\s]?waters?",
    "rainwater": r"rain[-\s]?waters?",
    "egovernance": r"e[-\s]?governance",
}

_KNOWN_SHORT_ACRONYMS: frozenset[str] = frozenset(
    {"ai", "it", "up", "mp", "hp", "jk", "uk", "wb", "hr", "tn", "ap", "ev", "gis", "stp", "etp", "wtp", "eia", "dpr", "pmc", "esg", "eoi", "rfp"}
)

_STEM_IRREGULAR_E: frozenset[str] = frozenset(
    {"provid", "manag", "mak", "creat", "prepar", "operat", "rejuvenat", "evaluat", "upgrad", "updat", "integrat", "mitigat"}
)

_ACTION_VERB_STEMS: frozenset[str] = frozenset(
    {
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
    }
)


def normalize_query_text(raw: str) -> str:
    """Normalize PDF newlines, smart quotes, dashes, and repeated whitespace."""
    if not raw:
        return ""
    s = raw.replace("\r\n", " ").replace("\n", " ").replace("\r", " ").replace("\t", " ")
    s = s.replace("\u2013", "-").replace("\u2014", "-").replace("\u2212", "-")
    s = s.replace("\u2018", "'").replace("\u2019", "'").replace("\u201c", '"').replace("\u201d", '"')
    s = s.replace("\u00a0", " ")
    return re.sub(r"\s+", " ", s).strip()


def expand_domain_synonyms(phrase: str) -> list[str]:
    """Return bi-directional synonym equivalents for a word or phrase."""
    low = normalize_query_text(phrase).lower()
    if not low:
        return []
    collapsed = re.sub(r"\s+", "", low)
    alts: list[str] = [low]
    for grp in _SYNONYM_GROUPS:
        if low in grp or (low == "o&m" and "o&m" in grp) or (collapsed == "o&m" and "o&m" in grp):
            alts.extend(grp)
    return list(dict.fromkeys(a for a in alts if a))


def root_variants(word: str) -> list[str]:
    """Safe singular/plural and verb-stem variants (never edit-distance typos like tiles -> tires)."""
    low = word.strip().lower()
    if not low:
        return []
    if low == "o&m":
        return ["o&m"]
    alnum = re.sub(r"[-]+", "", low)
    if alnum in _COMPOUND_HYPHEN_MAP:
        return list(dict.fromkeys([low, alnum]))
    if not low.isalpha() or len(low) <= 2:
        return [low]

    out = [low]
    if low.endswith("ing") and len(low) >= 6:
        stem = low[:-3]
        if stem in _STEM_IRREGULAR_E:
            base = stem + "e"
            out.extend([base, base + "s", base + "d", stem + "ing", base + "ment"])
        elif stem in _ACTION_VERB_STEMS:
            out.extend([stem, stem + "s", stem + "es", stem + "ed", stem + "ing", stem + "ment", stem + "ion"])
    elif low.endswith("ed") and len(low) >= 6:
        stem = low[:-2]
        if stem in _STEM_IRREGULAR_E:
            base = stem + "e"
            out.extend([base, base + "s", base + "d", stem + "ing", base + "ment"])
        elif stem in _ACTION_VERB_STEMS:
            out.extend([stem, stem + "s", stem + "ed", stem + "ing", stem + "ment"])
    elif low.endswith("ment") and len(low) >= 8:
        stem = low[:-4]
        if stem in _ACTION_VERB_STEMS or stem in _STEM_IRREGULAR_E:
            base = stem + ("e" if stem in _STEM_IRREGULAR_E else "")
            out.extend([base, base + "s", stem + "ed", stem + "ing", low])
    elif re.search(r"(?:ches|shes|xes|zes|sses)$", low):
        out.append(low[:-2])
    elif low.endswith("ies") and len(low) >= 5:
        out.append(low[:-3] + "y")
    elif re.search(r"[^aeiou]y$", low) and len(low) >= 4:
        out.append(low[:-1] + "ies")
    elif low.endswith("s") and not re.search(r"(?:ss|is|us|ias)$", low) and len(low) >= 4:
        out.append(low[:-1])
    elif re.search(r"(?:ch|sh|x|z)$", low):
        out.append(low + "es")
    elif not low.endswith("s"):
        out.append(low + "s")
    return list(dict.fromkeys(v for v in out if v))


def term_regex_pattern(term: str) -> str:
    """Whole-word boundary regex source fragment supporting safe inflections and hyphen normalization."""
    clean = normalize_query_text(term)
    low = clean.lower()
    if not low:
        return ""
    if low in ("o&m", "o & m"):
        return r"(?<![A-Za-z0-9])o\s*&\s*m(?![A-Za-z0-9])"
    collapsed = re.sub(r"[-\s]+", "", low)
    if collapsed in _COMPOUND_HYPHEN_MAP and "-" in low or collapsed in _COMPOUND_HYPHEN_MAP:
        return rf"\b{_COMPOUND_HYPHEN_MAP[collapsed]}\b"

    if re.fullmatch(r"[a-z]+", low):
        n = len(low)
        if n <= 2:
            pat = re.escape(low)
        elif low.endswith("ing") and n >= 6 and low[:-3] in _STEM_IRREGULAR_E:
            pat = re.escape(low[:-3]) + r"(?:e|es|ed|ing|ement|ations?)?"
        elif low.endswith("ing") and n >= 6 and low[:-3] in _ACTION_VERB_STEMS:
            pat = re.escape(low[:-3]) + r"(?:s|es|ed|ing|ments?|ions?)?"
        elif low.endswith("ed") and n >= 6 and low[:-2] in _STEM_IRREGULAR_E:
            pat = re.escape(low[:-2]) + r"(?:e|es|ed|ing|ement)?"
        elif low.endswith("ed") and n >= 6 and low[:-2] in _ACTION_VERB_STEMS:
            pat = re.escape(low[:-2]) + r"(?:s|es|ed|ing|ments?)?"
        elif low.endswith("ment") and n >= 8 and (low[:-4] in _ACTION_VERB_STEMS or low[:-4] in _STEM_IRREGULAR_E):
            stem = low[:-4]
            pat = re.escape(stem) + (r"(?:e|es|ed|ing|ement)?" if stem in _STEM_IRREGULAR_E else r"(?:s|es|ed|ing|ments?)?")
        elif re.search(r"(?:ches|shes|xes|zes|sses)$", low):
            pat = re.escape(low[:-2]) + r"(?:es)?"
        elif low.endswith("ies") and n >= 5:
            pat = re.escape(low[:-3]) + r"(?:y|ies)"
        elif re.search(r"[^aeiou]y$", low) and n >= 4:
            pat = re.escape(low[:-1]) + r"(?:y|ies)"
        elif low.endswith("s") and not re.search(r"(?:ss|is|us|ias)$", low) and n >= 4:
            pat = re.escape(low[:-1]) + r"s?"
        elif re.search(r"(?:ch|sh|x|z)$", low):
            pat = re.escape(low) + r"(?:es)?"
        elif not low.endswith("s"):
            pat = re.escape(low) + r"s?"
        else:
            pat = re.escape(low)
        return rf"\b{pat}\b"

    if "-" in low and re.fullmatch(r"[a-z]+(?:-[a-z]+)+", low):
        parts = [re.escape(p) for p in low.split("-") if p]
        return r"\b" + r"[-\s]?".join(parts) + r"s?\b"

    escaped = re.escape(clean)
    return rf"(?<![A-Za-z0-9]){escaped}(?![A-Za-z0-9])"


def compile_phrase_alt_regex(phrase_or_term: str) -> re.Pattern[str]:
    """Compile a regex matching a multi-word phrase or single term across safe whitespace/hyphens."""
    words = [w for w in normalize_query_text(phrase_or_term).split() if w]
    if len(words) <= 1:
        return re.compile(term_regex_pattern(phrase_or_term), re.IGNORECASE)
    parts = [term_regex_pattern(w) for w in words]
    return re.compile(r"\s+".join(parts), re.IGNORECASE)


@dataclass
class QueryChip:
    label: str
    aliases: list[str]
    kind: str  # "id" | "org" | "phrase" | "manual"


@dataclass
class DecomposedQuery:
    tier: str  # "empty" | "short" | "long" | "chips"
    normalized: str
    chips: list[QueryChip]
    meaningful_terms: list[str]
    alt_groups: list[list[re.Pattern[str]]]  # OUTER: AND/OR over groups; INNER: any alias in group matches
    phrase_boost_re: re.Pattern[str] | None
    fts_clauses: list[str]


def _fts_clause_for_alt(alt: str) -> str | None:
    toks = [t for t in re.findall(r"[A-Za-z0-9]{2,}", alt.lower()) if t not in {"and", "or", "not"}]
    if not toks:
        return None
    per_tok: list[str] = []
    for tok in toks:
        variants = root_variants(tok)
        if len(variants) > 1:
            per_tok.append("(" + " OR ".join(f'"{v}"' for v in variants) + ")")
        else:
            per_tok.append(f'"{variants[0]}"')
    if len(per_tok) == 1:
        return per_tok[0]
    return "(" + " AND ".join(per_tok) + ")"


def _group_for_chip(chip: QueryChip) -> tuple[list[re.Pattern[str]], str | None]:
    regexes: list[re.Pattern[str]] = []
    fts_alts: list[str] = []
    seen_pat: set[str] = set()
    for alias in chip.aliases:
        expanded = expand_domain_synonyms(alias) or [alias]
        for cand in expanded:
            rx = compile_phrase_alt_regex(cand)
            if rx.pattern not in seen_pat:
                seen_pat.add(rx.pattern)
                regexes.append(rx)
            fc = _fts_clause_for_alt(cand)
            if fc and fc not in fts_alts:
                fts_alts.append(fc)
    fts_group = "(" + " OR ".join(fts_alts) + ")" if len(fts_alts) > 1 else (fts_alts[0] if fts_alts else None)
    return regexes, fts_group


def _extract_long_chips(norm: str) -> list[QueryChip]:
    """Tier B decomposition for 5+ word pasted titles/paragraphs -> top 4 highest-signal chips."""
    work = norm
    id_chips: list[QueryChip] = []
    org_chips: list[QueryChip] = []
    phrase_candidates: list[tuple[int, QueryChip]] = []
    seen_labels: set[str] = set()

    # 1. Atomic Tender IDs first
    for m in _ATOMIC_ID_RE.finditer(work):
        tid = m.group(0).strip()
        if tid.lower() not in seen_labels:
            seen_labels.add(tid.lower())
            id_chips.append(QueryChip(label=tid, aliases=[tid], kind="id"))
    work = _ATOMIC_ID_RE.sub(" ", work)

    # 2. Strip tender boilerplate before pairing orgs / extracting domain phrases
    for bp in _BOILERPLATE_PREFIXES:
        work = bp.sub(" , ", work)

    # 3. Pair parenthetical acronyms with full organization names without swallowing preceding scope phrases
    def _capture_org(m: re.Match[str]) -> str:
        raw_full = normalize_query_text(m.group(1)).strip(" ,;:-")
        acronym = m.group(2).strip()
        prefix_kept = ""
        prep_split = re.split(r"\b(?:by|from|to|with|under|regarding|through)\s+(?=[A-Z])", raw_full)
        if len(prep_split) > 1:
            prefix_kept = " ".join(prep_split[:-1]).strip(" ,;:-")
            org_cand = prep_split[-1].strip(" ,;:-")
        else:
            org_cand = raw_full
        words = org_cand.split()
        while words and words[0].lower() in GLUE_WORDS:
            words.pop(0)
        full_clean = " ".join(words)
        if acronym.upper() in {"REOI", "EOI", "RFP", "RFQ", "NIT", "NIB"}:
            return f" {prefix_kept} {full_clean} "
        if full_clean and len(full_clean.split()) >= 2 and acronym.lower() not in seen_labels:
            seen_labels.add(acronym.lower())
            org_chips.append(QueryChip(label=acronym, aliases=[acronym, full_clean], kind="org"))
        elif acronym.lower() not in seen_labels:
            seen_labels.add(acronym.lower())
            org_chips.append(QueryChip(label=acronym, aliases=[acronym], kind="org"))
        return f" {prefix_kept} , " if prefix_kept else " , "

    work = _ORG_ACRONYM_RE.sub(_capture_org, work)

    # 4. Group remaining non-glue words into clean 2-3 word domain phrases
    segments = [seg.strip() for seg in re.split(r"[,;:.!?()\[\]]+|\s+-\s+", work) if seg.strip()]
    for seg in segments:
        raw_words = [w.strip(".,;:'\"") for w in seg.split()]
        runs: list[list[str]] = []
        cur: list[str] = []
        for w in raw_words:
            low = w.lower()
            if not w or low in GLUE_WORDS:
                if cur:
                    runs.append(cur)
                    cur = []
                continue
            cur.append(w)
        if cur:
            runs.append(cur)

        for run in runs:
            if len(run) == 1:
                tok = run[0]
                if len(tok) >= 4 or tok.lower() in _KNOWN_SHORT_ACRONYMS:
                    lbl = tok
                    if lbl.lower() not in seen_labels:
                        seen_labels.add(lbl.lower())
                        score = 45 + (15 if tok.isupper() else 0) + min(15, len(tok))
                        phrase_candidates.append((score, QueryChip(label=lbl, aliases=[lbl], kind="phrase")))
            elif len(run) == 2:
                lbl = " ".join(run)
                if lbl.lower() not in seen_labels:
                    seen_labels.add(lbl.lower())
                    phrase_candidates.append((88, QueryChip(label=lbl, aliases=[lbl], kind="phrase")))
            else:
                # Split 3+ word runs into crisp 2-word domain phrases (e.g. "Technical Assistance", "Climate Adaptation")
                for idx in range(0, len(run), 2):
                    chunk = run[idx : idx + 2]
                    if len(chunk) == 1 and len(chunk[0]) < 5:
                        continue
                    lbl = " ".join(chunk)
                    if lbl.lower() not in seen_labels:
                        seen_labels.add(lbl.lower())
                        score = 82 + len(chunk) * 4 - idx
                        phrase_candidates.append((score, QueryChip(label=lbl, aliases=[lbl], kind="phrase")))

    phrase_candidates.sort(key=lambda pair: pair[0], reverse=True)
    combined: list[QueryChip] = [*id_chips, *org_chips, *(ch for _, ch in phrase_candidates)]
    return combined[:4]


def decompose_query(
    q: str = "",
    *,
    explicit_chips: list[str] | None = None,
) -> DecomposedQuery:
    """Decompose search input into strict matching groups according to Tier A / Tier B / Explicit Chips."""
    norm_q = normalize_query_text(q)
    manual_chips = [normalize_query_text(c) for c in (explicit_chips or []) if normalize_query_text(c)]

    chips: list[QueryChip] = []
    seen = set()
    for mc in manual_chips:
        if mc.lower() not in seen:
            seen.add(mc.lower())
            chips.append(QueryChip(label=mc, aliases=[mc], kind="manual"))

    raw_words = [w for w in norm_q.split() if w] if norm_q else []

    if not raw_words and not chips:
        return DecomposedQuery(
            tier="empty",
            normalized="",
            chips=[],
            meaningful_terms=[],
            alt_groups=[],
            phrase_boost_re=None,
            fts_clauses=[],
        )

    meaningful: list[str] = []
    phrase_boost_re: re.Pattern[str] | None = None

    if len(raw_words) >= 5 and not chips:
        tier = "long"
        chips = _extract_long_chips(norm_q)
        meaningful = [c.label for c in chips]
    else:
        tier = "chips" if chips and not raw_words else "short"
        if raw_words:
            # Tier A (1-4 words): never drop user words except grammatical glue words
            filtered = [w for w in raw_words if w.lower().strip(".,;:'\"") not in GLUE_WORDS]
            if not filtered:
                filtered = raw_words
            meaningful = filtered

            # Build contiguous phrase boost for short multi-word queries
            if len(raw_words) >= 2:
                joined_parts: list[str] = []
                for w in raw_words:
                    wl = w.lower().strip(".,;:'\"")
                    if wl in GLUE_WORDS:
                        joined_parts.append(r"(?:\b" + re.escape(wl) + r"\b\s+)*")
                    else:
                        joined_parts.append(term_regex_pattern(w) + r"\s*")
                try:
                    phrase_boost_re = re.compile("".join(joined_parts).strip(), re.IGNORECASE)
                except re.error:
                    phrase_boost_re = None

            full_syns = expand_domain_synonyms(norm_q)
            if len(full_syns) <= 1:
                full_syns = expand_domain_synonyms(" ".join(meaningful))
            if len(full_syns) > 1:
                chips.append(QueryChip(label=norm_q, aliases=full_syns, kind="phrase"))
            else:
                for w in meaningful:
                    chips.append(QueryChip(label=w, aliases=expand_domain_synonyms(w) or [w], kind="manual"))

    alt_groups: list[list[re.Pattern[str]]] = []
    fts_clauses: list[str] = []
    for ch in chips:
        rx_list, fts_clause = _group_for_chip(ch)
        if rx_list:
            alt_groups.append(rx_list)
        if fts_clause:
            fts_clauses.append(fts_clause)

    return DecomposedQuery(
        tier=tier,
        normalized=norm_q,
        chips=chips,
        meaningful_terms=meaningful,
        alt_groups=alt_groups,
        phrase_boost_re=phrase_boost_re,
        fts_clauses=fts_clauses,
    )


def doc_matches_decomposed(text: str, decomposed: DecomposedQuery, match_mode: str = "AND") -> bool:
    """Check whether normalized text satisfies the decomposed alt_groups under AND/OR."""
    if not decomposed.alt_groups:
        return True
    op = "OR" if str(match_mode).strip().upper() == "OR" else "AND"
    if op == "OR":
        return any(any(rx.search(text) for rx in grp) for grp in decomposed.alt_groups)
    return all(any(rx.search(text) for rx in grp) for grp in decomposed.alt_groups)
