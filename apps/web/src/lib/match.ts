/**
 * Local company-profile matching (spec #20). Fully deterministic, fully local:
 * profile data never leaves the device in "local"/"public" privacy modes.
 */

import { cleanTenderTitle, formatAuthority, isTenderClosed } from "./format";
import { canonicalizeIndianLocation } from "./queryDecomposer";
import { normalizeCompanyProfile, type CompanyProfile } from "./store";
import type { EvidenceChunk, RecommendationTier, ScorePillarItem, TenderDoc } from "./types";

export const NOISE_EXCLUSION_RE =
  /\b(?:sweeper|sanitation\s+service\s*[-–—]?\s*manpower|housekeeping|security\s+guard|goods\s+transport\s+service|lcv\s+truck|vehicle\s+hiring|catering|canteen(?:\s+services?)?|structure\s+painting|25\s*hp\s+motor(?:\s+repair)?|water\s*proofing|plumbing|carbon\s+brush(?:es)?|carbon\s+paper|activated\s+carbon\s+filter)\b/i;

export const CONSULTANCY_OVERRIDE_RE =
  /\b(?:dpr|pmc|eia|gis|consultancy|audit|study)\b/i;

export interface MatchResult {
  score: number; // 0-100
  reasons: string[];
  matchedKeywords: string[];
}

function normText(parts: (string | null | undefined)[]): string {
  return parts
    .filter((p): p is string => Boolean(p))
    .join(" ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function escapeRegex(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PHRASE_SYNONYMS: Record<string, readonly string[]> = {
  "sewage treatment plant": ["sewage treatment plant", "sewerage treatment plant", "stp"],
  "effluent treatment plant": ["effluent treatment plant", "etp"],
  "water treatment plant": ["water treatment plant", "wtp"],
  "waterbody rejuvenation": ["waterbody rejuvenation", "water body rejuvenation", "lake rejuvenation", "pond restoration", "river rejuvenation"],
  "waterbody restoration": ["waterbody restoration", "water body restoration", "lake rejuvenation", "pond restoration", "waterbody rejuvenation"],
  "environmental impact assessment": ["environmental impact assessment", "eia"],
  "detailed project report": ["detailed project report", "dpr"],
  "project management consultancy": ["project management consultancy", "project management consultant", "pmc"],
  "geophysical assessment": ["geophysical assessment", "geophysical survey", "hydrogeological survey", "ert survey"],
  "biodiversity assessment": ["biodiversity assessment", "bio-diversity assessment", "biodiversity study", "biodiversity survey"],
  gis: ["gis", "geographic information system", "geographical information system", "remote sensing"],
  "gis assessment": ["gis assessment", "gis survey", "gis mapping", "remote sensing"],
  "smart water management": ["smart water management", "scada water management"],
};

function containsTerm(haystack: string, rawTerm: string): boolean {
  const term = rawTerm.trim().replace(/\s+/g, " ").toLowerCase();
  if (!term || !haystack) return false;
  const alts = PHRASE_SYNONYMS[term] ?? [term];
  for (const cand of alts) {
    const words = cand.split(/\s+/).filter(Boolean).map(escapeRegex);
    if (words.length === 0) continue;
    const pat = words.join("\\s+");
    if (new RegExp(`(?<![a-z0-9])${pat}s?(?![a-z0-9])`, "i").test(haystack)) {
      return true;
    }
  }
  return false;
}

function uniqueTerms(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = raw.trim().replace(/\s+/g, " ");
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function matchTender(tender: TenderDoc, profile: CompanyProfile | null): MatchResult {
  if (!profile) return { score: 0, reasons: [], matchedKeywords: [] };
  const reasons: string[] = [];
  let score = 0;

  const extraDesc = (tender as TenderDoc & { description?: string | null }).description;
  const cleanedTitle = cleanTenderTitle(tender.title);
  // Match core domain/keywords strictly against tender scope (never authority/ministry names).
  const scopeHaystack = normText([
    cleanedTitle,
    tender.category,
    extraDesc,
    tender.ai?.summary?.opportunity?.value,
  ]);

  const interestTerms = uniqueTerms([
    ...profile.industries,
    ...profile.productCategories,
    ...profile.services,
  ]);
  const keywordTerms = uniqueTerms(profile.pastProjectKeywords ?? []);

  const matchedInterests = interestTerms.filter((t) => containsTerm(scopeHaystack, t));
  const matchedKeywordTerms = keywordTerms.filter((t) => containsTerm(scopeHaystack, t));
  const matchedKeywords = uniqueTerms([...matchedKeywordTerms, ...matchedInterests]);

  const interestScore =
    matchedInterests.length > 0 ? Math.min(35, 25 + (matchedInterests.length - 1) * 5) : 0;
  const keywordScore =
    matchedKeywordTerms.length > 0
      ? matchedInterests.length > 0
        ? Math.min(20, matchedKeywordTerms.length * 7)
        : Math.min(45, 25 + (matchedKeywordTerms.length - 1) * 10)
      : 0;
  const relevanceScore = Math.min(45, interestScore + keywordScore);
  score += relevanceScore;

  if (matchedKeywordTerms.length > 0) {
    reasons.push(`Matched keywords: ${matchedKeywordTerms.join(", ")}`);
  }
  if (matchedInterests.length > 0) {
    reasons.push(`Matches your interest: ${matchedInterests.join(", ")}`);
  }

  // geographic relevance (max 20)
  const preferredStates = profile.preferredStates
    .map((s) => canonicalizeIndianLocation(s))
    .filter(Boolean);
  if (preferredStates.length === 0) {
    score += 10;
  } else if (tender.state && preferredStates.includes(canonicalizeIndianLocation(tender.state))) {
    score += 20;
    reasons.push(`State: ${tender.state}`);
  }

  // contract size fit (max 25)
  if (tender.value != null) {
    const min = profile.minContractSize ?? 0;
    const max = profile.maxContractSize ?? Infinity;
    if (tender.value >= min && tender.value <= max) {
      score += 25;
      reasons.push("Contract size fits your range");
    } else if (tender.value < min) {
      reasons.push("Below your minimum contract size");
    } else {
      reasons.push("Above your maximum contract size");
    }
  }

  // certification fit (max 7)
  if (profile.msme || profile.startup) {
    score += 7;
    reasons.push(profile.msme ? "MSME status may earn exemptions" : "Startup status may earn exemptions");
  }

  // deadline feasibility (max 10)
  if (tender.closing_at) {
    const days = (new Date(tender.closing_at).getTime() - Date.now()) / 86_400_000;
    if (days >= 7) {
      score += 10;
    } else if (days >= 3) {
      score += 5;
      reasons.push("Deadline is tight (<7 days)");
    } else if (days >= 0) {
      reasons.push("Closes very soon — review immediately");
    }
  }

  const titleScope = [cleanedTitle, tender.category, extraDesc].filter(Boolean).join(" ");
  const excludedHits = uniqueTerms(profile.excluded_keywords ?? []).filter((t) => containsTerm(scopeHaystack, t));
  if (excludedHits.length > 0) {
    score = Math.min(39, Math.max(0, score - 45));
    reasons.push(`Excluded keyword(s): ${excludedHits.join(", ")}`);
  } else if (NOISE_EXCLUSION_RE.test(titleScope) && !CONSULTANCY_OVERRIDE_RE.test(scopeHaystack)) {
    score = Math.min(44, Math.max(0, score - 40));
    reasons.push("Excluded non-consultancy manpower/logistics/maintenance scope (-40 pts)");
  }

  return { score: Math.min(100, Math.round(score)), reasons, matchedKeywords };
}

export type ProfileVerdict = "BID" | "REVIEW" | "NO-BID";

export interface ProfileVerdictResult {
  verdict: ProfileVerdict;
  score: number;
  reasons: string[];
  matchedKeywords: string[];
  note: string;
}

export function parseInrThreshold(text: string | null | undefined): number | null {
  if (!text) return null;
  const cr = text.match(/(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d+)?)\s*(?:crores?|cr\.?)\b/i);
  if (cr) return parseFloat(cr[1].replace(/,/g, "")) * 1e7;
  const lk = text.match(/(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d+)?)\s*(?:lakhs?|lac?s\.?)\b/i);
  if (lk) return parseFloat(lk[1].replace(/,/g, "")) * 1e5;
  const plain = text.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)/i);
  if (plain) return parseFloat(plain[1].replace(/,/g, ""));
  return null;
}

function compactInr(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "Not disclosed";
  if (value >= 1e7) return `Rs. ${(value / 1e7).toFixed(2)} Cr`;
  if (value >= 1e5) return `Rs. ${(value / 1e5).toFixed(2)} L`;
  return `Rs. ${Math.round(value).toLocaleString("en-IN")}`;
}

export function evaluateProfileVerdict(
  doc: TenderDoc,
  profile: CompanyProfile | null,
): ProfileVerdictResult {
  if (!profile) {
    return {
      verdict: "REVIEW",
      score: 0,
      reasons: [],
      matchedKeywords: [],
      note: "Set up your Company Profile in Settings for automated BID / REVIEW / NO-BID checks.",
    };
  }
  const m = matchTender(doc, profile);
  const reqTurnover = parseInrThreshold(doc.extracted_eligibility?.turnover_requirement_text);
  const msmeExempt =
    /msme|mse|startup/i.test(doc.extracted_eligibility?.prequalification_text ?? "") &&
    (profile.msme || profile.startup);

  if (reqTurnover != null && profile.turnover != null && profile.turnover < reqTurnover && !msmeExempt) {
    return {
      verdict: "NO-BID",
      score: m.score,
      reasons: m.reasons,
      matchedKeywords: m.matchedKeywords,
      note: `Profile turnover (${compactInr(profile.turnover)}) is below extracted requirement (${compactInr(reqTurnover)}).`,
    };
  }
  if (doc.value != null && profile.maxContractSize != null && doc.value > profile.maxContractSize * 1.5) {
    return {
      verdict: "NO-BID",
      score: m.score,
      reasons: m.reasons,
      matchedKeywords: m.matchedKeywords,
      note: `Estimated value (${compactInr(doc.value)}) exceeds your maximum contract size (${compactInr(profile.maxContractSize)}).`,
    };
  }
  if (m.score >= 55 && m.matchedKeywords.length > 0) {
    return {
      verdict: "BID",
      score: m.score,
      reasons: m.reasons,
      matchedKeywords: m.matchedKeywords,
      note: `Strong profile match (${m.score}%)${msmeExempt ? " with MSME/Startup exemption noted" : ""}.`,
    };
  }
  return {
    verdict: "REVIEW",
    score: m.score,
    reasons: m.reasons,
    matchedKeywords: m.matchedKeywords,
    note: `Partial profile fit (${m.score}%) — verify eligibility clauses in the attached NIT.`,
  };
}

export const EHM_CATEGORIES = [
  "Sustainability & ESG",
  "Water & Environmental Management",
  "Climate Risk & AI/GIS",
  "Geophysical & Hydrogeological Survey",
  "Urban Planning & Infrastructure",
  "Training & Capacity Building",
  "General / Other",
] as const;

export type EhmCategory = (typeof EHM_CATEGORIES)[number];

const EHM_RULES: readonly [EhmCategory, RegExp][] = [
  [
    "Geophysical & Hydrogeological Survey",
    /\b(?:geophysical|hydrogeolog(?:ical|y)|ground\s*water|groundwater|ert|resistivity|bore\s*hole|borehole|aquifer|cgwb|soil\s+survey|geotechnical|piezometer|meris|icp-ms|hydrograph|seismic)\b/i,
  ],
  [
    "Water & Environmental Management",
    /\b(?:stp|sewage|wastewater|waste\s*water|water\s*body|waterbody|river|lake|rejuvenation|eia|environmental\s+(?:audit|impact|management|clearance|monitoring)|environment|biodiversity|pollution|solid\s+waste|waste\s+management|sanitation|effluent|water\s+supply|drinking\s+water|wetland|drainage|forestry|ecology)\b/i,
  ],
  [
    "Sustainability & ESG",
    /\b(?:esg|sustainab(?:ility|le)|green\s+audit|carbon\s+(?:footprint|credit|audit|accounting|emission|trading|neutral|offset)|low\s+carbon|net\s*zero|sdg|energy\s+efficiency|energy\s+conservation|adeetie|solar|renewable|clean\s+energy|ghg|emissions?|decarboni[sz]ation)\b/i,
  ],
  [
    "Climate Risk & AI/GIS",
    /\b(?:climate\s+risk|climate\s+change|climate|disaster|flood|drought|gis|arcgis|remote\s+sensing|satellite|artificial\s+intelligence|analytics|machine\s+learning|weather|agro-?met|agromet|early\s+warning|cyclone|landslide|heatwave|scada|emergency\s+response|aapda|apda)\b/i,
  ],
  [
    "Training & Capacity Building",
    /\b(?:training|workshop|capacity\s+building|awareness|iec|tot|seminar|conference|orientation|outreach|media\s+campaign|skilling|curriculum)\b/i,
  ],
  [
    "Urban Planning & Infrastructure",
    /\b(?:urban\s+planning|urban|mobility|transit|smart\s+city|master\s+plan|municipal|niua|dpr|town\s+planning|highway|expressway|road|bridge|building|civil\s+work|infrastructure|housing|metro|transport|renovation|construction|repair)\b/i,
  ],
];

export function classifyEhmCategory(doc: Pick<TenderDoc, "ehm_category" | "title" | "category" | "description" | "authority" | "source">): EhmCategory {
  if (doc.ehm_category && (EHM_CATEGORIES as readonly string[]).includes(doc.ehm_category)) {
    return doc.ehm_category as EhmCategory;
  }
  const coreText = [doc.title, doc.category, doc.description]
    .filter((p): p is string => Boolean(p))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (coreText) {
    for (const [label, re] of EHM_RULES) {
      if (re.test(coreText)) return label;
    }
  }
  const src = (doc.source ?? "").toLowerCase();
  const auth = (doc.authority ?? "").toLowerCase();
  if (src === "bee_browser" || auth.includes("bureau of energy efficiency")) {
    return "Sustainability & ESG";
  }
  if (src === "cgwb_browser" || auth.includes("central ground water board")) {
    return "Geophysical & Hydrogeological Survey";
  }
  if (src === "niua_tenders" || src === "nhai_tenders" || auth.includes("urban affairs") || auth.includes("highways authority")) {
    return "Urban Planning & Infrastructure";
  }
  if (
    src === "ndma_browser" ||
    src === "usdma_tenders" ||
    src === "asdma_tenders" ||
    src === "osdma_tenders" ||
    auth.includes("disaster management")
  ) {
    return "Climate Risk & AI/GIS";
  }
  return "General / Other";
}

export interface DeepFitScoreResult {
  fit_score: number;
  recommendation_tier: RecommendationTier;
  score_breakdown: ScorePillarItem[];
  matched_keywords: string[];
  eligibility_gaps: string[];
  ehm_category: EhmCategory;
  noise_excluded?: boolean;
}

export function computeDeepFitScore(
  doc: TenderDoc,
  rawProfile: CompanyProfile | null,
  chunks: EvidenceChunk[] = [],
  jvStatus = "Not Specified",
): DeepFitScoreResult {
  const profile = normalizeCompanyProfile(rawProfile);
  const ehmCategory = classifyEhmCategory(doc);
  const cleanedTitle = cleanTenderTitle(doc.title);
  const chunkText = chunks.map((c) => c.text).join("\n");
  // Match core domain/keywords strictly against tender scope & BOQ/PDF chunks (never authority names).
  const haystack = normText([
    cleanedTitle,
    doc.category,
    doc.description,
    doc.ai?.summary?.opportunity?.value,
    chunkText,
  ]);

  const vk = profile.verticals_and_keywords ?? { verticals: [], keywords: [] };
  const explicitKw = uniqueTerms([...(vk.keywords ?? []), ...(profile.pastProjectKeywords ?? [])]);
  const genericIndustrySkip = new Set(["water", "urban", "services", "monitoring", "study", "analytical", "consultancy"]);
  const extraTerms = uniqueTerms([
    ...(profile.industries ?? []),
    ...(profile.productCategories ?? []),
    ...(profile.services ?? []),
  ]).filter((t) => explicitKw.length === 0 || !genericIndustrySkip.has(t.toLowerCase()));
  const profileTerms = uniqueTerms([...explicitKw, ...extraTerms]);

  const enabledVerticals = vk.verticals ?? [];
  const profileDomainText = [
    profile.industry_sector ?? "",
    profile.capabilities_summary ?? "",
    ...enabledVerticals,
    ...(profile.industries ?? []),
    ...(profile.services ?? []),
  ]
    .join(" ")
    .toLowerCase();
  const isItProfile =
    /\b(?:it\s+services|software|cloud|cyber\s*security|cybersecurity|erp|web\s+portal|mobile\s+app|e-governance|database|data\s+analytics)\b/i.test(
      profileDomainText,
    );
  const STRONG_IT_CONTEXT_RE =
    /\b(?:software|cyber\s*security|cybersecurity|infosec|information\s+security|vapt|cert-?in|cloud\s*(?:hosting|migration|service|infrastructure|computing)|aws|azure|saas|iaas|paas|web\s*portal|e-?governance|website|web\s+application|mobile\s+app(?:lication)?|server|rack\s+server|blade\s+server|workstation|desktop\s+computer|laptop|computer\s+system|all\s+in\s+one\s+pc|network\s+(?:switch|bandwidth|attached\s+storage)|networking|ethernet|firewall|router|database|dbms|rdbms|data\s+(?:migration|center|centre|analytics|science)|erp|crm|enterprise\s+email|digitization|it\s+infrastructure|it\s+system|it\s+support|ai\s+workstation|ai\s+lab|artificial\s+intelligence|machine\s+learning)\b/i;
  const NON_IT_CONFLICT_RE =
    /\b(?:biomedical|bio-?medical|medical|hospital|surgical|pathology|diagnostic|substation|transformer|battery|refilling|hydrotesting|fire\s+extinguisher|fast\s+intercept\s+craft|vessel|boat|ship|marine|bleaching|toilet|building|civil\s+work|painting|road|highway|bridge|culvert|fencing|drain|boundary\s+wall|housekeeping|sweeper|horticulture|elevator|lift|hvac|dg\s+set|generator|ro\s+plant|water\s+cooler|vehicle\s+hiring|lcv\s+truck|mat\s+portal|tunnel\s+portal)\b/i;
  const IT_SYNONYMS: Record<string, readonly string[]> = {
    "software development": ["software development", "software", "application development", "web development", "productivity suite", "enterprise email"],
    "web portal": ["web portal", "e-governance portal", "online portal", "website", "web application", "digital portal"],
    "mobile application": ["mobile application", "mobile app", "android app", "ios app"],
    "cloud hosting": ["cloud hosting", "cloud migration", "cloud infrastructure", "aws", "azure", "cloud", "saas"],
    cybersecurity: ["cybersecurity", "cyber security", "infosec", "information security", "security audit", "vapt", "cert-in", "firewall"],
    "it infrastructure": ["it infrastructure", "infrastructure audit", "it system", "network bandwidth", "computer system", "desktop computer", "workstation", "all in one pc", "digital"],
    erp: ["erp", "crm", "enterprise resource planning", "enterprise email"],
    "database management": ["database management", "database", "dbms", "rdbms", "data migration", "storage solution", "network attached storage"],
    server: ["server", "rack server", "workstation server", "network attached storage"],
    networking: ["networking", "network switch", "network bandwidth", "ethernet", "lan", "wan", "rf access network", "router", "firewall"],
    ai: ["ai", "artificial intelligence", "machine learning", "ai lab", "ai workstation"],
    "data analytics": ["data analytics", "analytics", "data migration", "business intelligence", "dashboard"],
  };

  const titleScope = [cleanedTitle, doc.category, doc.description].filter(Boolean).join(" ");
  const strongItHit = STRONG_IT_CONTEXT_RE.test(haystack);
  const nonItConflict = NON_IT_CONFLICT_RE.test(titleScope);
  const itDomainMismatch = isItProfile && nonItConflict && !strongItHit;

  let matchedKeywords = profileTerms.filter((t) => {
    const tl = t.toLowerCase().trim();
    if (!isItProfile) return containsTerm(haystack, t);
    if (tl === "amc" || tl === "annual maintenance contract") {
      return containsTerm(haystack, t) && strongItHit && !nonItConflict;
    }
    if (tl === "web portal" || tl === "portal") {
      return (
        IT_SYNONYMS["web portal"].some((alt) => containsTerm(haystack, alt)) &&
        !/\b(?:mat|tunnel)\s+portal\b/i.test(haystack)
      );
    }
    const alts = IT_SYNONYMS[tl];
    if (alts) return alts.some((alt) => containsTerm(haystack, alt));
    return containsTerm(haystack, t);
  });
  if (
    isItProfile &&
    !strongItHit &&
    matchedKeywords.every((k) => new Set(["amc", "it", "services", "server"]).has(k.toLowerCase()))
  ) {
    matchedKeywords = [];
  }

  const excludedHits = uniqueTerms(profile.excluded_keywords ?? []).filter((t) => containsTerm(haystack, t));
  const expertHits = (profile.key_experts ?? []).filter((ex) => containsTerm(haystack, ex));
  const noiseExcluded =
    excludedHits.length > 0 ||
    itDomainMismatch ||
    (NOISE_EXCLUSION_RE.test(titleScope) && !CONSULTANCY_OVERRIDE_RE.test(haystack));

  const ehmBucketSet = new Set<string>(EHM_CATEGORIES.filter((c) => c !== "General / Other"));
  const customProfileVerticals =
    enabledVerticals.length > 0 && !enabledVerticals.some((v) => ehmBucketSet.has(v));
  const verticalHit =
    !noiseExcluded &&
    ehmCategory !== "General / Other" &&
    (enabledVerticals.length === 0 || enabledVerticals.includes(ehmCategory));
  const itAuthorityHit =
    isItProfile &&
    /\b(?:nic|meity|stpi|c-dac|cdac|uidai|cert-in|negd|digital|it\s+dept|electronics|information\s+technology|msedcl)\b/i.test(
      doc.authority ?? "",
    );

  // Pillar 1: Domain & Scope Alignment (35 pts)
  let domainPts = 0;
  if (verticalHit) domainPts += 12;
  else if (!noiseExcluded && customProfileVerticals && matchedKeywords.length > 0) {
    domainPts += matchedKeywords.length >= 2 || strongItHit ? 12 : 10;
  }
  if (matchedKeywords.length > 0) domainPts += Math.min(23, 11 + (matchedKeywords.length - 1) * 4);
  if ((expertHits.length > 0 || itAuthorityHit) && !noiseExcluded && domainPts < 35) {
    domainPts = Math.min(35, domainPts + 3);
  }
  if (noiseExcluded) domainPts = 0;
  domainPts = Math.min(35, domainPts);
  const domainStatus: ScorePillarItem["status"] = domainPts >= 22 ? "pass" : domainPts >= 10 ? "warn" : "fail";
  const companyLabel = profile.companyName ?? "Company";
  const domainDetail =
    excludedHits.length > 0
      ? `Excluded negative keyword(s): ${excludedHits.join(", ")}`
      : itDomainMismatch
        ? "Cross-domain non-IT tender (biomedical/civil/mechanical scope) outside active IT profile"
        : noiseExcluded
          ? "Non-consultancy manpower/logistics/maintenance scope detected (-40 penalty; capped below 45%)"
          : matchedKeywords.length > 0
            ? `Vertical '${ehmCategory}'; ${matchedKeywords.length} profile keyword match(es)`
            : `Vertical '${ehmCategory}'; limited direct keyword overlap`;

  const gaps: string[] = [];
  if (excludedHits.length > 0) {
    gaps.push(`Excluded domain keyword(s) matched: ${excludedHits.join(", ")}`);
  } else if (itDomainMismatch) {
    gaps.push("Cross-domain non-IT scope (biomedical/civil/mechanical) does not match active IT profile.");
  } else if (noiseExcluded) {
    gaps.push("Non-consultancy manpower/logistics/maintenance scope (-40 pts penalty; capped below 45%).");
  } else if (domainPts < 12) {
    gaps.push(`Weak scope overlap with ${companyLabel} verticals & target keywords.`);
  }

  // Pillar 2: Financial & Turnover Eligibility (20 pts)
  const elig = doc.extracted_eligibility;
  let reqTurnover = parseInrThreshold(elig?.turnover_requirement_text);
  if (reqTurnover == null && chunkText) {
    const mTurn = chunkText.match(
      /annual\s+turnover[^\n.]{0,80}((?:rs\.?|inr|₹)?\s*[\d,.]+\s*(?:crores?|cr\.?|lakhs?|lacs?))/i,
    );
    if (mTurn) reqTurnover = parseInrThreshold(mTurn[1]);
  }
  const msmeExempt =
    /\b(?:msme|mse|udyam|startup|nsic)\b/i.test(`${elig?.prequalification_text ?? ""} ${chunkText}`) &&
    Boolean(profile.msme_udyam || profile.dpiit_startup);
  const profTurnoverLakhs = profile.avg_annual_turnover_lakhs ?? 250;
  const profTurnoverInr = profTurnoverLakhs * 1e5;
  const maxEmdLakhs = profile.ticket_size_range?.max_emd_lakhs ?? 15;
  const maxEmdInr = maxEmdLakhs * 1e5;

  let finPts = 16;
  let finStatus: ScorePillarItem["status"] = "pass";
  let finDetail = `${companyLabel} turnover Rs. ${profTurnoverLakhs} L`;
  if (reqTurnover != null) {
    if (profTurnoverInr >= reqTurnover) {
      finPts = 20;
      finDetail = `Meets required turnover (${compactInr(reqTurnover)})`;
    } else if (msmeExempt) {
      finPts = 16;
      finDetail = `Below turnover (${compactInr(reqTurnover)}), but MSME/Startup exemption applies`;
    } else {
      finPts = 4;
      finStatus = "fail";
      finDetail = `Turnover below NIT threshold (${compactInr(reqTurnover)})`;
      gaps.push(finDetail);
    }
  } else if (msmeExempt) {
    finPts = 20;
    finDetail += " + MSME/Startup EMD exemption noted";
  }

  if (doc.emd != null && doc.emd > maxEmdInr && !msmeExempt) {
    finPts = Math.max(4, finPts - 6);
    if (finStatus === "pass") finStatus = "warn";
    const gapMsg = `EMD (${compactInr(doc.emd)}) exceeds max EMD limit (Rs. ${Math.round(maxEmdLakhs)} L)`;
    finDetail += `; ${gapMsg}`;
    gaps.push(gapMsg);
  }

  // Pillar 3: Past Similar Work & Experience (20 pts)
  const expText = elig?.experience_requirement_text ?? "";
  const ym = (expText || chunkText).match(/(\d{1,2})\s*\+?\s*years?/i);
  const expYearsReq = ym ? parseInt(ym[1], 10) : null;
  const yearsOp = profile.years_in_operation ?? profile.yearsInBusiness ?? 8;
  const completed = profile.completed_projects ?? [];
  const matchingProjects = completed.filter(
    (p) =>
      p.domain.toLowerCase() === ehmCategory.toLowerCase() ||
      p.title.split(/\s+/).some((tok) => tok.length > 4 && containsTerm(haystack, tok)),
  );

  let expPts = matchingProjects.length > 0 ? 18 : 10;
  let expStatus: ScorePillarItem["status"] = matchingProjects.length > 0 ? "pass" : "warn";
  let expDetail = `${yearsOp} yrs in operation; ${matchingProjects.length} matching ${companyLabel} past project(s)`;
  if (expYearsReq != null) {
    if (yearsOp >= expYearsReq) {
      expPts = matchingProjects.length > 0 ? 20 : 17;
      expStatus = "pass";
      expDetail = `Satisfies ${expYearsReq} yr experience threshold (${yearsOp} yrs in operation)`;
    } else if (msmeExempt) {
      expPts = 15;
      expStatus = "warn";
      expDetail = `Requires ${expYearsReq} yrs vs ${yearsOp} yrs (MSME/Startup relaxation may apply)`;
    } else {
      expPts = 5;
      expStatus = "fail";
      const gapMsg = `Experience requirement (${expYearsReq} yrs) exceeds ${companyLabel} years (${yearsOp} yrs)`;
      expDetail = gapMsg;
      gaps.push(gapMsg);
    }
  }

  // Pillar 4: Certifications & Compliance (15 pts)
  const certsUpper = (profile.certifications ?? []).map((c) => c.toUpperCase().replace(/\s+/g, ""));
  const reqIsoMatches = haystack.match(/ISO\s*\d{4,5}/gi) ?? [];
  const missingIso = Array.from(
    new Set(reqIsoMatches.map((x) => x.toUpperCase().replace(/\s+/g, " "))),
  ).filter((iso) => !certsUpper.includes(iso.replace(/\s+/g, "")));
  const compPts = missingIso.length === 0 ? 15 : 7;
  const compStatus: ScorePillarItem["status"] = missingIso.length === 0 ? "pass" : "warn";
  let compDetail =
    missingIso.length === 0
      ? `Active certifications: ${(profile.certifications ?? ["PAN", "GSTIN"]).join(", ")}`
      : `Verify specific certification(s): ${missingIso.join(", ")}`;
  if (missingIso.length > 0) {
    gaps.push(`NIT mentions ${missingIso.join(", ")} — confirm current certificate copy.`);
  }
  if (jvStatus === "Not Allowed" && profile.jv_consortium_open === false) {
    compDetail += " · Solo bidder matches clause";
  }

  // Pillar 5: Geography & Ticket Size Fit (10 pts)
  const locsLower = (profile.preferred_locations ?? []).map((l) => canonicalizeIndianLocation(l)).filter(Boolean);
  const panIndia = locsLower.length === 0 || locsLower.some((l) => l === "pan-india" || l === "pan india" || l === "all india");
  const tenderState = canonicalizeIndianLocation(doc.state);
  const srcLower = (doc.source ?? "").toLowerCase();
  const centralSrc = [
    "gem_browser",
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
  ].includes(srcLower);
  const geoMatch = panIndia || (Boolean(tenderState) && locsLower.includes(tenderState)) || (centralSrc && locsLower.includes("central ministries"));
  const geoPts = geoMatch ? 5 : 2;

  const minInr = (profile.ticket_size_range?.min_lakhs ?? 0) * 1e5;
  const maxInr = (profile.ticket_size_range?.max_lakhs ?? 5000) * 1e5;
  let ticketPts = 4;
  let ticketNote = "value undisclosed (within consultancy norm)";
  if (doc.value != null) {
    if (doc.value >= minInr && doc.value <= maxInr) {
      ticketPts = 5;
      ticketNote = `${compactInr(doc.value)} inside preferred ticket range`;
    } else {
      ticketPts = 1;
      ticketNote = `${compactInr(doc.value)} outside preferred ticket range`;
      gaps.push(`Contract ${ticketNote}`);
    }
  }
  const gtPts = geoPts + ticketPts;
  const gtStatus: ScorePillarItem["status"] = gtPts >= 8 ? "pass" : gtPts >= 5 ? "warn" : "fail";
  const gtDetail = `${geoMatch ? "Location matches" : `State ${doc.state ?? "Outside priority"}`}; ${ticketNote}`;

  const breakdown: ScorePillarItem[] = [
    { key: "domain", label: "Domain & Scope Alignment", score: domainPts, max_score: 35, status: domainStatus, detail: domainDetail },
    { key: "financial", label: "Financial & Turnover Eligibility", score: finPts, max_score: 20, status: finStatus, detail: finDetail },
    { key: "experience", label: "Past Similar Work & Experience", score: expPts, max_score: 20, status: expStatus, detail: expDetail },
    { key: "compliance", label: "Certifications & Compliance", score: compPts, max_score: 15, status: compStatus, detail: compDetail },
    { key: "geography_ticket", label: "Geography & Ticket Size Fit", score: gtPts, max_score: 10, status: gtStatus, detail: gtDetail },
  ];

  const rawScore = breakdown.reduce((sum, b) => sum + b.score, 0);
  if (matchedKeywords.length === 0 && !noiseExcluded && !itDomainMismatch && excludedHits.length === 0) {
    gaps.push("No direct profile phrase or domain-synonym match found (capped at 45% LOW_FIT).");
  }
  const fitScore =
    excludedHits.length > 0 || itDomainMismatch
      ? Math.min(39, Math.max(0, rawScore - 45))
      : noiseExcluded
        ? Math.min(44, Math.max(0, rawScore - 40))
        : matchedKeywords.length === 0
          ? Math.min(45, Math.max(0, rawScore))
          : Math.min(100, Math.max(0, rawScore));
  const mustThresh = profile.must_file_threshold ?? 80;
  const mayThresh = profile.may_file_threshold ?? 60;
  const tier: RecommendationTier =
    fitScore >= mustThresh ? "MUST_FILE" : fitScore >= mayThresh ? "MAY_FILE" : "LOW_FIT";

  return {
    fit_score: fitScore,
    recommendation_tier: tier,
    score_breakdown: breakdown,
    matched_keywords: matchedKeywords,
    eligibility_gaps: gaps,
    ehm_category: ehmCategory,
    noise_excluded: noiseExcluded,
  };
}

export interface SimilarTenderMatch {
  doc: TenderDoc;
  score: number; // 0-100
  matchedTerms: string[];
  sameBuyer: boolean;
  sameCategory: boolean;
  buyerLabel: string | null;
  categoryLabel: string | null;
  isClosed: boolean;
}

const SIMILAR_STOPWORDS = new Set([
  "purchase",
  "supply",
  "procurement",
  "hiring",
  "agency",
  "services",
  "service",
  "work",
  "works",
  "tender",
  "limited",
  "ltd",
  "corporation",
  "department",
  "dept",
  "government",
  "govt",
  "india",
  "uttar",
  "pradesh",
  "nos",
  "for",
  "the",
  "and",
  "of",
  "in",
  "on",
  "to",
  "as",
  "per",
  "with",
  "from",
  "under",
  "at",
  "by",
  "or",
  "an",
  "is",
  "are",
  "etc",
  "item",
  "items",
  "various",
  "based",
  "using",
  "bid",
  "nit",
  "rfp",
  "eoi",
  "notice",
  "contract",
  "project",
  "year",
  "years",
  "month",
  "months",
  "date",
  "dated",
]);

const GENERIC_CATEGORIES = new Set([
  "",
  "unknown",
  "general",
  "other",
  "general / other",
  "services",
]);

function formatMatchedLabel(raw: string): string {
  return raw
    .split(/\s+/)
    .map((part) => {
      if (part === part.toUpperCase() && part.length <= 5) return part;
      if (/^[a-z]{2,4}$/.test(part) && ["gis", "esg", "stp", "led", "ups", "gps", "dgps", "eia", "msw", "boq", "iot"].includes(part)) {
        return part.toUpperCase();
      }
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join(" ");
}

const TWO_LETTER_DOMAIN_ACRONYMS = new Set(["ai", "it", "ev", "ro"]);

interface TokenizedFeatures {
  terms: Set<string>;
  unigrams: Set<string>;
  bigrams: Set<string>;
  displayLabels: Map<string, string>;
}

function extractScopeFeatures(tender: TenderDoc): TokenizedFeatures {
  const terms = new Set<string>();
  const unigrams = new Set<string>();
  const bigrams = new Set<string>();
  const displayLabels = new Map<string, string>();

  const validCategory =
    tender.category &&
    !GENERIC_CATEGORIES.has(tender.category.trim().toLowerCase()) &&
    tender.category.trim().toLowerCase() !== (tender.ehm_category ?? "").trim().toLowerCase()
      ? tender.category
      : null;

  const rawText = [
    tender.title,
    validCategory,
    tender.description,
    tender.ai?.summary?.opportunity?.value,
  ]
    .filter((p): p is string => Boolean(p))
    .join(" | ");

  const segments = rawText.split(/[.,;:/()\-\n|]+/);
  for (const seg of segments) {
    const rawWords = seg
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ""))
      .filter(Boolean);

    const cleanWords: { key: string; raw: string }[] = [];
    for (const raw of rawWords) {
      const key = raw.toLowerCase();
      const validShort = key.length === 2 && raw === raw.toUpperCase() && TWO_LETTER_DOMAIN_ACRONYMS.has(key);
      if ((key.length < 3 && !validShort) || /^\d+$/.test(key) || SIMILAR_STOPWORDS.has(key)) continue;
      cleanWords.push({ key, raw });
      terms.add(key);
      unigrams.add(key);
      if (!displayLabels.has(key)) {
        displayLabels.set(key, formatMatchedLabel(raw));
      }
    }

    for (let i = 0; i < cleanWords.length - 1; i++) {
      const biKey = `${cleanWords[i].key} ${cleanWords[i + 1].key}`;
      terms.add(biKey);
      bigrams.add(biKey);
      if (!displayLabels.has(biKey)) {
        displayLabels.set(biKey, formatMatchedLabel(`${cleanWords[i].raw} ${cleanWords[i + 1].raw}`));
      }
    }
  }

  return { terms, unigrams, bigrams, displayLabels };
}

function normalizeVertical(tender: TenderDoc): string | null {
  const ehm = (tender.ehm_category ?? "").trim();
  if (ehm && !GENERIC_CATEGORIES.has(ehm.toLowerCase())) return ehm;
  const cat = (tender.category ?? "").trim();
  if (cat && !GENERIC_CATEGORIES.has(cat.toLowerCase())) return cat;
  return null;
}

function normalizeBuyerKey(authority: string | null | undefined): { key: string; label: string } | null {
  const formatted = formatAuthority(authority);
  if (!formatted) return null;
  const root = formatted.split("›")[0]?.trim() || formatted;
  const key = root
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(limited|ltd|government|govt|india|department|dept|of|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!key || key === "unknown" || key.length < 3) return null;
  const shortLabel = root.length > 26 ? `${root.slice(0, 24).trim()}…` : root;
  return { key, label: shortLabel };
}

/**
 * Rank candidates by 4-factor weighted similarity (0-100) and return strictly up to `limit` (max 4):
 * - Title & Scope Keyword Overlap (55%) with IDF + bigram boost
 * - Category / EHM Vertical Alignment (20%)
 * - Issuing Authority / Buyer Match (15%)
 * - Status (Active preference) & Ticket Size Proximity 0.2x-5x (10%)
 */
export function getTopSimilarTenders(
  currentTender: TenderDoc,
  allTenders: TenderDoc[],
  limit = 4,
  nowMs = Date.now(),
): SimilarTenderMatch[] {
  const maxResults = Math.min(4, Math.max(0, limit));
  if (maxResults === 0) return [];

  const candidates = allTenders.filter((d) => d.id !== currentTender.id);
  if (candidates.length === 0) return [];

  const curFeatures = extractScopeFeatures(currentTender);
  const candFeatureList = candidates.map((d) => ({ doc: d, features: extractScopeFeatures(d) }));

  // Build corpus document frequency across current + candidates
  const corpusCount = 1 + candFeatureList.length;
  const df = new Map<string, number>();
  for (const term of curFeatures.terms) {
    df.set(term, (df.get(term) ?? 0) + 1);
  }
  for (const { features } of candFeatureList) {
    for (const term of features.terms) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const termWeight = (term: string, isBigram: boolean): number => {
    const idf = Math.log((corpusCount + 1) / ((df.get(term) ?? 1) + 1)) + 1;
    return isBigram ? idf * 1.65 : idf;
  };

  let curWeightSum = 0;
  const curTermWeights: number[] = [];
  for (const t of curFeatures.terms) {
    const w = termWeight(t, curFeatures.bigrams.has(t));
    curWeightSum += w;
    curTermWeights.push(w);
  }
  const top3CurWeight = curTermWeights
    .sort((a, b) => b - a)
    .slice(0, 3)
    .reduce((sum, w) => sum + w, 0);

  const curVertical = normalizeVertical(currentTender);
  const curBuyer = normalizeBuyerKey(currentTender.authority);

  const scored: SimilarTenderMatch[] = [];

  for (const { doc, features } of candFeatureList) {
    // 1. Title & Scope Keyword Overlap (0-55 pts)
    let sharedWeight = 0;
    const sharedBigrams: { key: string; weight: number; label: string }[] = [];
    const sharedUnigrams: { key: string; weight: number; label: string }[] = [];

    let candWeightSum = 0;
    for (const t of features.terms) {
      candWeightSum += termWeight(t, features.bigrams.has(t));
    }

    for (const t of curFeatures.terms) {
      if (!features.terms.has(t)) continue;
      const isBi = curFeatures.bigrams.has(t) || features.bigrams.has(t);
      const w = termWeight(t, isBi);
      sharedWeight += w;
      const label = curFeatures.displayLabels.get(t) ?? features.displayLabels.get(t) ?? formatMatchedLabel(t);
      if (isBi) {
        sharedBigrams.push({ key: t, weight: w, label });
      } else {
        sharedUnigrams.push({ key: t, weight: w, label });
      }
    }

    let keywordScore = 0;
    if (sharedWeight > 0 && curWeightSum > 0 && candWeightSum > 0) {
      const dice = (2 * sharedWeight) / (curWeightSum + candWeightSum);
      const anchorCoverage = Math.min(1, sharedWeight / Math.max(1e-6, top3CurWeight));
      keywordScore = Math.min(55, 55 * (0.45 * dice + 0.55 * anchorCoverage));
    }

    // Build top 2-3 deduplicated display matchedTerms (bigrams first, omitting constituent unigrams)
    sharedBigrams.sort((a, b) => b.weight - a.weight);
    sharedUnigrams.sort((a, b) => b.weight - a.weight);
    const matchedTerms: string[] = [];
    const coveredWords = new Set<string>();
    for (const bi of sharedBigrams) {
      if (matchedTerms.length >= 3) break;
      matchedTerms.push(bi.label);
      for (const word of bi.key.split(" ")) coveredWords.add(word);
    }
    for (const uni of sharedUnigrams) {
      if (matchedTerms.length >= 3) break;
      if (coveredWords.has(uni.key)) continue;
      matchedTerms.push(uni.label);
    }

    // 2. Category / EHM Vertical Alignment (0-20 pts)
    const candVertical = normalizeVertical(doc);
    const sameCategory = Boolean(
      curVertical && candVertical && curVertical.toLowerCase() === candVertical.toLowerCase(),
    );
    const categoryScore = sameCategory ? 20 : 0;

    // 3. Issuing Authority / Buyer Match (0-15 pts)
    const candBuyer = normalizeBuyerKey(doc.authority);
    const sameBuyer = Boolean(curBuyer && candBuyer && curBuyer.key === candBuyer.key);
    const buyerScore = sameBuyer ? 15 : 0;

    // 4. Status & Ticket Size Relevance (0-10 pts)
    const candClosed = isTenderClosed(doc.status, doc.closing_at, nowMs);
    const statusScore = candClosed ? 0 : 5;
    let valueScore = 0;
    if (currentTender.value != null && currentTender.value > 0 && doc.value != null && doc.value > 0) {
      const ratio = doc.value / currentTender.value;
      if (ratio >= 0.2 && ratio <= 5) {
        valueScore = 5;
      }
    }

    // Require at least one semantic/vertical/buyer signal so unrelated tenders aren't surfaced
    if (matchedTerms.length === 0 && !sameCategory && !sameBuyer) {
      continue;
    }

    const totalScore = Math.min(
      100,
      Math.round(keywordScore + categoryScore + buyerScore + statusScore + valueScore),
    );

    scored.push({
      doc,
      score: totalScore,
      matchedTerms,
      sameBuyer,
      sameCategory,
      buyerLabel: candBuyer?.label ?? null,
      categoryLabel: candVertical,
      isClosed: candClosed,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.isClosed !== b.isClosed) return a.isClosed ? 1 : -1;
    return b.matchedTerms.length - a.matchedTerms.length;
  });

  return scored.slice(0, maxResults);
}
