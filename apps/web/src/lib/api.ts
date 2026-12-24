/** Typed client for OpenTender local AI Analysis & Q&A endpoints with offline PDF fallback. */

import { assetUrl, decodeBody } from "./data";
import { loadDetails, mergeDetails } from "./details";
import { cleanTenderTitle, formatDateTime, formatINRCompact } from "./format";
import { classifyEhmCategory, computeDeepFitScore } from "./match";
import { DEFAULT_EHM_PROFILE, type CompanyProfile } from "./store";
import type {
  AICitation,
  AuthorityContacts,
  EvidenceChunk,
  IsolatedEligibilityPayload,
  JvConsortiumInfo,
  RequiredDocumentItem,
  TenderAIAnalysis,
  TenderDoc,
} from "./types";

const analysisCache = new Map<string, TenderAIAnalysis>();

export function invalidateTenderAnalysisCache(tenderId: string): void {
  const prefix = `${tenderId}:`;
  for (const key of Array.from(analysisCache.keys())) {
    if (key.startsWith(prefix)) analysisCache.delete(key);
  }
}

const SCOPE_RE = /\b(?:scope\s+of\s+work|objective|deliverables?|terms\s+of\s+reference|consultancy\s+services|preparation\s+of|study\s+on)\b/i;
const PBG_RE = /([^\n.]{0,80}(?:performance\s+(?:bank\s+)?guarantee|performance\s+security|\bPBG\b)[^\n.]{0,160})/i;
const VALIDITY_RE = /([^\n.]{0,60}(?:bid\s+validity|validity\s+of\s+(?:the\s+)?bid)[^\n.]{0,120})/i;
const MSME_RE = /([^\n.]{0,80}(?:MSME|MSE|Udyam|Startup|NSIC)[^\n.]{0,200}(?:exempt|relax|waiv|free|benefit)[^\n.]{0,120})/i;
const RISK_RE = /([^\n.]{0,60}(?:liquidated\s+damages|penalty|forfeit|black\s*list|debar|termination|arbitration)[^\n.]{0,180})/i;
const JV_RE = /([^\n.]{0,100}(?:joint\s+venture|consortium|\bJV\b|association\s+of\s+firms)[^\n.]{0,180})/i;
const JV_NOT_ALLOWED_RE = /\b(?:not\s+allowed|not\s+permitted|not\s+eligible|shall\s+not\s+be\s+allowed|no\s+(?:joint\s+venture|consortium|\bJV\b)|only\s+single\s+entity|individual\s+bidder\s+only|consortium\s+(?:is\s+)?not\s+(?:allowed|permitted))\b/i;
const JV_ALLOWED_RE = /\b(?:(?:is|are)\s+allowed|permitted|eligible\s+(?:to|for)\s+bid|maximum\s+of\s+\d+\s+members|lead\s+(?:partner|member)|consortium\s+agreement|jv\s+agreement|may\s+form\s+a\s+(?:joint\s+venture|consortium))\b/i;
const EMAIL_RE = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/;
const PHONE_RE = /(?:Tel(?:ephone)?|Phone|Ph|Mob(?:ile)?|Contact(?:\s+No\.?)?|Fax)?[:.\-\s]*((?:\+91[-\s]?|0\d{2,4}[-\s]?)?[6-9]\d{9}|\+91[-\s]?\d{2,4}[-\s]?\d{6,8}|0\d{2,4}[-\s]?\d{6,8})\b/i;
const CONTACT_NAME_RE = /(?:Tender\s+Inviting\s+Authority|Inviting\s+Officer|Contact\s+Person|Nodal\s+Officer|Name\s+of\s+Officer|Kind\s+Attention|Officer\s+Name)[ \t]*[:\-–][ \t]*([A-Z][A-Za-z. \t]{2,65})/i;
const ADDRESS_RE = /(?:Submission\s+Address|Office\s+Address|Address(?:\s+for\s+Communication)?)\s*[:\-–]\s*([^\n]{10,160})/i;

const DOC_CHECKS: readonly [string, RegExp, "Mandatory" | "Conditional", string | null][] = [
  ["GST Registration Certificate", /\b(?:GST|GSTIN)\b/i, "Mandatory", null],
  ["PAN Card Copy", /\bPAN\b/i, "Mandatory", null],
  [
    "MSME / Udyam / NSIC Registration",
    /\b(?:MSME|MSE|Udyam|NSIC|Startup)\b/i,
    "Conditional",
    "Only if claiming MSME/Startup EMD or turnover exemption",
  ],
  ["ISO Certification (ISO 9001 / 14001 / 27001)", /\bISO\b/i, "Mandatory", null],
  [
    "Audited Financial Statements / CA Turnover Certificate",
    /\b(?:turnover|balance\s+sheet|audited|chartered\s+accountant|CA\s+certificate)\b/i,
    "Mandatory",
    null,
  ],
  ["Prior Work Experience / Completion Certificates", /\b(?:work\s+order|completion\s+certificate|similar\s+work|experience)\b/i, "Mandatory", null],
  ["EMD / Bid Security Declaration", /\b(?:EMD|earnest\s+money|bid\s+security)\b/i, "Mandatory", null],
  ["Non-Blacklisting Affidavit / Self-Declaration", /\b(?:affidavit|black\s*list|debar|undertaking|declaration)\b/i, "Mandatory", null],
  ["Power of Attorney / Board Authorization", /\b(?:power\s+of\s+attorney|authori[sz]ation)\b/i, "Mandatory", null],
  [
    "Joint Venture / Consortium Agreement",
    /\b(?:joint\s+venture|consortium|\bJV\b)\b/i,
    "Conditional",
    "Only if bidding as a Joint Venture / Consortium",
  ],
  ["Financial Bid / BOQ Price Schedule", /\b(?:BOQ|bill\s+of\s+quantities|price\s+bid|financial\s+bid)\b/i, "Mandatory", null],
];

const SYNONYMS: Record<string, string[]> = {
  eligible: ["eligibility", "qualify", "turnover", "experience", "criteria", "msme", "startup"],
  eligibility: ["eligible", "turnover", "experience", "qualification", "criteria"],
  emd: ["earnest", "money", "deposit", "bid security", "msme", "exempt", "exemption"],
  exempt: ["exemption", "exempted", "relaxation", "waived", "msme", "mse", "startup", "nsic"],
  exempted: ["exemption", "exempt", "relaxation", "waived", "msme", "mse", "startup"],
  msme: ["mse", "udyam", "nsic", "startup", "exemption", "emd"],
  document: ["documents", "certificate", "certificates", "annexure", "gst", "pan", "iso", "affidavit", "boq"],
  documents: ["document", "certificate", "certificates", "annexure", "gst", "pan", "iso", "affidavit", "boq"],
  mandatory: ["required", "must", "shall", "essential", "eligibility", "certificate"],
  scope: ["objective", "deliverables", "work", "services", "terms of reference"],
  deliverables: ["deliverable", "scope", "output", "milestone", "report"],
};

function cacheKey(id: string, profile: CompanyProfile | null): string {
  return `${id}:${profile ? JSON.stringify(profile) : "default"}`;
}

function cleanSnippet(raw: string, maxLen = 240): string {
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function extractJvConsortium(chunks: EvidenceChunk[], metaText: string): JvConsortiumInfo {
  const all: { doc?: string; page?: number | null; text: string }[] = [
    ...chunks,
    { doc: undefined, page: null, text: metaText },
  ];
  for (const ch of all) {
    const m = ch.text.match(JV_RE);
    if (!m) continue;
    const snippet = cleanSnippet(m[1], 240);
    const docTitle = ch.doc || null;
    if (JV_NOT_ALLOWED_RE.test(snippet) || JV_NOT_ALLOWED_RE.test(ch.text)) {
      return {
        status: "Not Allowed",
        summary: "Joint Venture / Consortium bidding appears disallowed by the NIT clause.",
        clause_quote: snippet,
        document_title: docTitle,
        page: ch.page ?? null,
      };
    }
    if (JV_ALLOWED_RE.test(snippet) || JV_ALLOWED_RE.test(ch.text)) {
      return {
        status: "Allowed",
        summary: "Joint Venture / Consortium bidding appears permitted subject to tender conditions.",
        clause_quote: snippet,
        document_title: docTitle,
        page: ch.page ?? null,
      };
    }
    return {
      status: "Not Specified",
      summary: `JV / Consortium term referenced; confirm eligibility: ${snippet}`,
      clause_quote: snippet,
      document_title: docTitle,
      page: ch.page ?? null,
    };
  }
  return {
    status: "Not Specified",
    summary: "No explicit Joint Venture / Consortium clause was extracted from cached pages; verify Instruction to Bidders (ITB).",
  };
}

function extractAuthorityContacts(doc: TenderDoc, chunks: EvidenceChunk[]): AuthorityContacts {
  let contact_name: string | null = null;
  let email: string | null = null;
  let phone: string | null = null;
  let submission_address: string | null = null;
  let document_title: string | null = null;
  let page: number | null = null;

  for (const ch of chunks) {
    let matchedHere = false;
    if (!email) {
      const em = ch.text.match(EMAIL_RE);
      if (em && !/example\.(com|org)$/i.test(em[1])) {
        email = em[1];
        matchedHere = true;
      }
    }
    if (!phone) {
      const pm = ch.text.match(PHONE_RE);
      if (pm) {
        phone = pm[1].replace(/\s+/g, " ").trim();
        matchedHere = true;
      }
    }
    if (!contact_name) {
      const nm = ch.text.match(CONTACT_NAME_RE);
      if (nm) {
        const cand = cleanSnippet(nm[1], 80);
        if (cand && !/^(shall|must|will)\b/i.test(cand)) {
          contact_name = cand;
          matchedHere = true;
        }
      }
    }
    if (!submission_address) {
      const am = ch.text.match(ADDRESS_RE);
      if (am) {
        submission_address = cleanSnippet(am[1], 160);
        matchedHere = true;
      }
    }
    if (matchedHere && document_title == null) {
      document_title = ch.doc || "Tender PDF";
      page = ch.page ?? null;
    }
  }

  if (!contact_name && doc.authority) {
    contact_name = cleanSnippet(doc.authority, 100);
  }
  if (!submission_address) {
    const loc = [doc.city, doc.state].filter(Boolean).join(", ");
    if (loc) submission_address = loc;
  }

  return {
    contact_name,
    email,
    phone,
    submission_address,
    document_title,
    page,
  };
}

async function resolveFullDocAndChunks(
  inputDoc: TenderDoc,
  signal?: AbortSignal,
): Promise<{ doc: TenderDoc; chunks: EvidenceChunk[] }> {
  let doc = inputDoc;
  if (doc.documents === undefined || doc.evidence_chunks === undefined) {
    const details = await loadDetails(doc.id);
    if (details) doc = mergeDetails(doc, details);
  }
  let chunks = doc.evidence_chunks ?? [];
  if (chunks.length === 0) {
    try {
      const res = await fetch(assetUrl(`data/index/chunks/${encodeURIComponent(doc.id)}.json.gz`), { signal });
      if (res.ok && !res.headers.get("content-type")?.includes("text/html")) {
        const parsed: unknown = JSON.parse(await decodeBody(await res.arrayBuffer()));
        if (Array.isArray(parsed)) chunks = parsed as EvidenceChunk[];
      }
    } catch {
      /* fallback cleanly to metadata */
    }
  }
  return { doc, chunks };
}

export function analyzeTenderOffline(
  doc: TenderDoc,
  chunks: EvidenceChunk[],
  profile: CompanyProfile | null,
  question?: string,
): TenderAIAnalysis {
  const effProfile = profile ?? DEFAULT_EHM_PROFILE;
  const cleanedTitle = cleanTenderTitle(doc.title, "Untitled tender");
  const cleanDoc = cleanedTitle === doc.title ? doc : { ...doc, title: cleanedTitle };
  const category = classifyEhmCategory(cleanDoc);
  const elig = cleanDoc.extracted_eligibility;

  const fullText = chunks.map((c) => c.text).join("\n");
  const pbgHit = fullText.match(PBG_RE)?.[1];
  const validityHit = fullText.match(VALIDITY_RE)?.[1];
  const msmeHit = fullText.match(MSME_RE)?.[1];
  const riskHit = fullText.match(RISK_RE)?.[1];

  const valStr = cleanDoc.value != null ? formatINRCompact(cleanDoc.value) : "Not disclosed";
  const emdStr = cleanDoc.emd != null ? formatINRCompact(cleanDoc.emd) : "Not disclosed";
  const feeStr = cleanDoc.fee != null ? formatINRCompact(cleanDoc.fee) : "Not disclosed";
  const closingStr = cleanDoc.closing_at
    ? `${formatDateTime(cleanDoc.closing_at)} IST`
    : "Open notice (no closing date listed)";
  const turnoverText = elig?.turnover_requirement_text ?? "Not explicitly extracted from NIT";
  const experienceText = elig?.experience_requirement_text ?? "Not explicitly extracted from NIT";
  const pbgText = pbgHit ? cleanSnippet(pbgHit, 220) : "Not specified in extracted chunks (verify NIT commercial terms)";
  const validityText = validityHit ? cleanSnippet(validityHit, 180) : "Not specified in extracted chunks";

  const scopeSnippets: string[] = [];
  const citations: AICitation[] = [];
  for (const ch of chunks) {
    if (SCOPE_RE.test(ch.text) || (ch.page === 1 && scopeSnippets.length < 2)) {
      const s = cleanSnippet(ch.text, 230);
      if (s.length >= 30) {
        scopeSnippets.push(s);
        citations.push({
          document_title: ch.doc || "Tender PDF",
          page: ch.page ?? null,
          section: ch.heading || null,
          quote: s,
        });
      }
    }
    if (scopeSnippets.length >= 2) break;
  }

  const metaText = [
    `Title: ${cleanedTitle}`,
    `Authority: ${cleanDoc.authority ?? cleanDoc.source}`,
    `Value: ${valStr}`,
    `EMD: ${emdStr}`,
    `Closing: ${closingStr}`,
    elig?.turnover_requirement_text ? `Turnover: ${elig.turnover_requirement_text}` : "",
    elig?.experience_requirement_text ? `Experience: ${elig.experience_requirement_text}` : "",
    elig?.prequalification_text ? `MSME/Prequalification: ${elig.prequalification_text}` : "",
    cleanDoc.description ?? "",
  ]
    .filter(Boolean)
    .join("\n");

  const jvConsortium = extractJvConsortium(chunks, metaText);
  const authorityContacts = extractAuthorityContacts(cleanDoc, chunks);
  const deep = computeDeepFitScore(cleanDoc, effProfile, chunks, jvConsortium.status);
  const verdictLabel: "BID" | "REVIEW" | "NO-BID" =
    deep.recommendation_tier === "MUST_FILE"
      ? "BID"
      : deep.fit_score < 40 || deep.score_breakdown.some((p) => p.key === "financial" && p.status === "fail")
        ? "NO-BID"
        : "REVIEW";
  const recLabel =
    deep.recommendation_tier === "MUST_FILE"
      ? "Must File"
      : deep.recommendation_tier === "MAY_FILE"
        ? "May File"
        : "Low Fit";

  const formatMatches = Array.from(
    new Set(
      (`${cleanedTitle}\n${fullText}`.match(/\b(?:GEO-?TIFF|TIFF|DXF|DWG|SHP|KML|KMZ|PDF|CSV|XLSX|DOCX|CAD|GIS)\b/gi) ?? []).map(
        (x) => x.toUpperCase(),
      ),
    ),
  );
  const deliverablesHint =
    formatMatches.length > 0 ? `Expected formats / outputs: ${formatMatches.slice(0, 8).join(", ")}` : null;
  const scopeDesc =
    scopeSnippets.length > 0
      ? scopeSnippets.join(" ")
      : cleanDoc.description
        ? cleanSnippet(cleanDoc.description, 220)
        : cleanedTitle;

  const formatStructured = (verdictLine: string, details: [string, string][], nextStep: string) =>
    [
      "**Verdict / Direct Answer**",
      verdictLine,
      "",
      "**Key Extracted Details**",
      ...details.filter(([, v]) => Boolean(v && v.trim())).map(([k, v]) => `- **${k}:** ${cleanSnippet(v, 260)}`),
      "",
      "**Actionable Next Step**",
      `- ${nextStep}`,
    ].join("\n");

  const executiveSummary = formatStructured(
    `**${verdictLabel} · ${deep.fit_score}% (${recLabel})** in **${category}** — ${cleanedTitle}.`,
    [
      ["Issuing Authority", cleanDoc.authority ?? cleanDoc.source],
      ["Scope", scopeDesc],
      ...(deliverablesHint ? ([["Deliverables & Formats", deliverablesHint]] as [string, string][]) : []),
      ["Estimated Value", valStr],
      ["EMD & Fee", `EMD: ${emdStr} · Tender Fee: ${feeStr}`],
      ["Closing Date", closingStr],
    ],
    "Open View Document / NIT PDF to verify BOQ quantities, eligibility proof, and submission annexures before bidding.",
  );

  const mandatoryEligibility: string[] = [];
  if (elig?.turnover_requirement_text) mandatoryEligibility.push(`Turnover: ${elig.turnover_requirement_text}`);
  if (elig?.experience_requirement_text) mandatoryEligibility.push(`Experience: ${elig.experience_requirement_text}`);
  if (elig?.prequalification_text) mandatoryEligibility.push(`Pre-qualification / MSME: ${elig.prequalification_text}`);
  else if (msmeHit) mandatoryEligibility.push(`MSME / Startup Clause: ${cleanSnippet(msmeHit, 220)}`);
  if (mandatoryEligibility.length === 0) {
    mandatoryEligibility.push("Verify detailed technical qualification and turnover criteria in the attached official NIT.");
  }

  const requiredDocuments: RequiredDocumentItem[] = [];
  const seenDocNames = new Set<string>();
  for (const [label, re, reqType, condNote] of DOC_CHECKS) {
    if (label.startsWith("Joint Venture") && jvConsortium.status === "Not Allowed") continue;
    const hitChunk = chunks.find((c) => re.test(c.text));
    if (hitChunk || re.test(metaText)) {
      if (!seenDocNames.has(label)) {
        seenDocNames.add(label);
        requiredDocuments.push({
          name: label,
          requirement_type: reqType,
          condition_note: condNote,
          page: hitChunk?.page ?? null,
          filename: hitChunk?.doc ?? null,
        });
      }
    }
  }
  for (const d of (doc.documents ?? []).slice(0, 5)) {
    if (d.title) {
      const entry = `Portal Attachment: ${d.title}`;
      if (!seenDocNames.has(entry)) {
        seenDocNames.add(entry);
        const isCond = /corrigend|amendment|annex|exemp|sample/i.test(d.title);
        requiredDocuments.push({
          name: entry,
          requirement_type: isCond ? "Conditional" : "Mandatory",
          condition_note: isCond ? "Verify applicability / updates in official portal annexures" : null,
          page: chunks.length > 0 ? 1 : null,
          filename: d.title,
        });
      }
    }
  }
  if (requiredDocuments.length === 0) {
    requiredDocuments.push({
      name: "Standard Technical & Financial Bid Forms (refer to official portal)",
      requirement_type: "Mandatory",
    });
  }

  const commercialRisks: string[] = [];
  if (riskHit) commercialRisks.push(cleanSnippet(riskHit, 220));
  if (doc.value == null) commercialRisks.push("Estimated tender value is not disclosed on listing/PDF metadata.");
  if (doc.emd == null && !msmeHit) commercialRisks.push("EMD amount or MSME exemption clause could not be confirmed automatically.");
  if (chunks.length === 0) commercialRisks.push("No locally cached PDF text chunks yet; analysis is grounded on portal metadata.");

  if (jvConsortium.clause_quote && jvConsortium.document_title && !citations.some((c) => c.quote === jvConsortium.clause_quote)) {
    citations.push({
      document_title: jvConsortium.document_title,
      page: jvConsortium.page ?? null,
      section: "JV / Consortium",
      quote: jvConsortium.clause_quote,
    });
  }

  let answerToQuestion: string | null = null;
  let activeCitations = citations;
  if (question && question.trim()) {
    const q = question.trim();
    const qLow = q.toLowerCase();
    const qCitations: AICitation[] = [];

    const rawTokens = (qLow.match(/[a-z0-9]{2,}/g) ?? []).filter(
      (t) => !["what", "is", "are", "the", "for", "this", "based", "and", "with", "any", "our", "how"].includes(t),
    );
    const expanded = new Set(rawTokens);
    for (const tok of rawTokens) {
      for (const syn of SYNONYMS[tok] ?? []) expanded.add(syn);
    }

    const scored = chunks
      .map((c) => {
        const hay = `${c.heading ?? ""} ${c.text}`.toLowerCase();
        let s = 0;
        for (const t of rawTokens) if (hay.includes(t)) s += 4;
        for (const t of expanded) if (hay.includes(t)) s += 1;
        return { s, c };
      })
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s);

    for (const { c } of scored.slice(0, 3)) {
      const snip = cleanSnippet(c.text, 250);
      if (snip) {
        qCitations.push({
          document_title: c.doc || "Tender PDF",
          page: c.page ?? null,
          section: c.heading || null,
          quote: snip,
        });
      }
    }

    if (qCitations.length === 0) {
      qCitations.push({
        document_title: "Tender metadata",
        page: null,
        section: "Portal Summary",
        quote: cleanSnippet(metaText, 220),
      });
    }
    activeCitations = qCitations;

    const matchedKws = deep.matched_keywords.slice(0, 6).join(", ") || "None directly matched";
    const msmeClause = msmeHit
      ? cleanSnippet(msmeHit, 220)
      : elig?.prequalification_text ?? "Verify MSME/EMD schedule in official NIT PDF";
    const emdMsmeSummary = `EMD: ${emdStr} (${msmeClause})`;
    const docsSummary = requiredDocuments
      .slice(0, 5)
      .map((d) => `${d.name} [${d.requirement_type}]`)
      .join("; ");

    let verdictLine: string;
    let details: [string, string][];
    let nextStep: string;

    if (/eligib|ehm|fit|qualify/.test(qLow)) {
      verdictLine = `**${verdictLabel} · ${deep.fit_score}% (${recLabel})** for EHM Consultancy in **${category}** — ${
        deep.matched_keywords.length > 0 ? deep.matched_keywords.slice(0, 4).join(", ") : "review NIT technical eligibility"
      }.`;
      details = [
        ["Matched Scope & Keywords", matchedKws],
        ["Minimum Turnover", turnoverText],
        ["Past Work Experience", experienceText],
        ["JV / Consortium", `${jvConsortium.status} — ${jvConsortium.summary}`],
        ["EMD & MSME Exemption", emdMsmeSummary],
        ["Closing Date", closingStr],
      ];
      nextStep = deep.eligibility_gaps[0]
        ? `Address gap (${deep.eligibility_gaps[0]}) before preparing bid.`
        : "Confirm financial turnover certificate, ISO copies, and similar work orders in the NIT checklist.";
    } else if (/emd|msme|exempt/.test(qLow)) {
      const confirmed = Boolean(msmeHit || /\b(?:msme|mse|udyam|startup)\b/i.test(elig?.prequalification_text ?? ""));
      verdictLine = confirmed
        ? `**MSME / Startup EMD Exemption Noted** (Listed EMD: ${emdStr}) — Udyam/DPIIT exemption clause detected.`
        : `**Verify MSME Exemption in NIT PDF** — Listed EMD is **${emdStr}**; explicit MSME waiver clause was not found in extracted text.`;
      details = [
        ["EMD Amount", emdStr],
        ["MSME / Startup Clause", msmeClause],
        ["Tender Fee", feeStr],
        ["Estimated Value", valStr],
        ["Closing Date", closingStr],
      ];
      nextStep = "Keep valid Udyam / DPIIT Startup certificate ready and confirm Exemption Allowed flag on the portal BOQ/NIT.";
    } else if (/document|certificate|mandatory|checklist/.test(qLow)) {
      const mandCount = requiredDocuments.filter((d) => d.requirement_type === "Mandatory").length;
      const condCount = requiredDocuments.filter((d) => d.requirement_type === "Conditional").length;
      verdictLine = `**${mandCount} Mandatory** and **${condCount} Conditional** submission documents identified (${verdictLabel} · ${deep.fit_score}%).`;
      details = [
        ...requiredDocuments.slice(0, 6).map((d): [string, string] => [
          `${d.requirement_type} · ${d.name}`,
          `${d.condition_note ? `${d.condition_note} ` : ""}${d.page ? `(${d.filename || "PDF"} · Page ${d.page})` : d.filename || "Referenced in portal/NIT"}`,
        ]),
        ["Closing Date", closingStr],
      ];
      nextStep = "Compile self-attested PDF scans of PAN, GST, CA Turnover, Work Orders, and signed NIT annexures prior to upload.";
    } else if (/\bjv\b|joint venture|consortium/.test(qLow)) {
      verdictLine = `**JV / Consortium: ${jvConsortium.status}** (${verdictLabel} · ${deep.fit_score}%).`;
      details = [
        ["JV Clause Summary", jvConsortium.summary],
        ["Issuing Authority", cleanDoc.authority ?? cleanDoc.source],
        ["Closing Date", closingStr],
      ];
      nextStep = "Verify lead-partner share and Joint Venture Agreement annexure format in the Instruction to Bidders (ITB).";
    } else {
      verdictLine = `**${verdictLabel} · ${deep.fit_score}% (${recLabel})** — ${cleanedTitle}.`;
      details = [
        ["Scope", scopeDesc],
        ["Deliverables & Formats", deliverablesHint || "Refer detailed technical specifications in NIT/BOQ"],
        ["Estimated Value", valStr],
        ["EMD & MSME Exemption", emdMsmeSummary],
        ["Closing Date", closingStr],
        ["Required Documents", docsSummary],
      ];
      const pdfQuote = qCitations.find((c) => c.document_title !== "Tender metadata");
      if (pdfQuote) {
        details.push([`PDF Excerpt (Page ${pdfQuote.page ?? 1})`, pdfQuote.quote]);
      }
      nextStep = "Open View Document to cross-check BOQ quantities, delivery timelines, and qualification annexures.";
    }

    answerToQuestion = formatStructured(verdictLine, details, nextStep);
  }

  if (activeCitations.length === 0) {
    activeCitations = [
      {
        document_title: "Tender metadata",
        page: null,
        section: "Portal Summary",
        quote: cleanSnippet(metaText, 220),
      },
    ];
  }

  return {
    tender_id: doc.id,
    mode: "offline",
    model: "client-offline-pdf-analyzer-v1",
    generated_at: new Date().toISOString(),
    executive_summary: executiveSummary,
    ehm_fit_verdict: {
      verdict: verdictLabel,
      score: deep.fit_score,
      category,
      reasons:
        deep.score_breakdown.filter((p) => p.status === "pass").map((p) => p.detail).slice(0, 3),
      eligibility_notes: mandatoryEligibility.slice(0, 4),
    },
    fit_score: deep.fit_score,
    recommendation_tier: deep.recommendation_tier,
    score_breakdown: deep.score_breakdown,
    matched_keywords: deep.matched_keywords,
    eligibility_gaps: deep.eligibility_gaps,
    jv_consortium: jvConsortium,
    authority_contacts: authorityContacts,
    mandatory_eligibility: mandatoryEligibility,
    commercial_clauses: {
      estimated_value: valStr,
      emd: emdStr,
      tender_fee: feeStr,
      pbg: pbgText,
      turnover_requirement: turnoverText,
      experience_requirement: experienceText,
      bid_validity: validityText,
    },
    commercial_risks: commercialRisks,
    required_documents: requiredDocuments,
    answer_to_question: answerToQuestion,
    citations: activeCitations.slice(0, 6),
  };
}

export async function analyzeTender(
  inputDoc: TenderDoc,
  profile: CompanyProfile | null,
  opts: { force?: boolean; signal?: AbortSignal } = {},
): Promise<TenderAIAnalysis> {
  const key = cacheKey(inputDoc.id, profile);
  if (!opts.force && analysisCache.has(key)) {
    return analysisCache.get(key)!;
  }

  const canonical = computeDeepFitScore(inputDoc, profile ?? DEFAULT_EHM_PROFILE, inputDoc.evidence_chunks ?? []);
  const canonicalRec =
    canonical.recommendation_tier === "MUST_FILE"
      ? "Must File"
      : canonical.recommendation_tier === "MAY_FILE"
        ? "May File"
        : "Low Fit";

  try {
    const res = await fetch(`/api/tenders/${encodeURIComponent(inputDoc.id)}/analyze`, {
      method: "POST",
      signal: opts.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        profile: profile ?? undefined,
        fit_score: canonical.fit_score,
        recommendation: canonicalRec,
      }),
    });
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const payload = (await res.json()) as TenderAIAnalysis;
      if (payload.tender_id === inputDoc.id) {
        analysisCache.set(key, payload);
        return payload;
      }
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err;
  }

  const { doc, chunks } = await resolveFullDocAndChunks(inputDoc, opts.signal);
  const offline = analyzeTenderOffline(doc, chunks, profile);
  analysisCache.set(key, offline);
  return offline;
}

export async function askTenderQuestion(
  inputDoc: TenderDoc,
  question: string,
  profile: CompanyProfile | null,
  opts: { signal?: AbortSignal } = {},
): Promise<TenderAIAnalysis> {
  const canonical = computeDeepFitScore(inputDoc, profile ?? DEFAULT_EHM_PROFILE, inputDoc.evidence_chunks ?? []);
  const canonicalRec =
    canonical.recommendation_tier === "MUST_FILE"
      ? "Must File"
      : canonical.recommendation_tier === "MAY_FILE"
        ? "May File"
        : "Low Fit";

  try {
    const res = await fetch(`/api/tenders/${encodeURIComponent(inputDoc.id)}/ask`, {
      method: "POST",
      signal: opts.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        profile: profile ?? undefined,
        fit_score: canonical.fit_score,
        recommendation: canonicalRec,
      }),
    });
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      return (await res.json()) as TenderAIAnalysis;
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err;
  }

  const { doc, chunks } = await resolveFullDocAndChunks(inputDoc, opts.signal);
  return analyzeTenderOffline(doc, chunks, profile, question);
}

/** Fetch isolated per-tender eligibility data keyed strictly by tenderId. */
export async function fetchTenderEligibility(
  tenderId: string,
  signal?: AbortSignal,
): Promise<IsolatedEligibilityPayload | null> {
  try {
    const res = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/eligibility`, {
      signal,
      cache: "no-store",
      credentials: "include",
    });
    if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) return null;
    const payload = (await res.json()) as IsolatedEligibilityPayload;
    if (payload.tender_id !== tenderId) return null;
    return payload;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

/** Upload an official NIT PDF for a specific tender.id and extract structured eligibility criteria. */
export async function uploadTenderNitPdf(
  tenderId: string,
  file: File,
): Promise<IsolatedEligibilityPayload> {
  const buf = await file.arrayBuffer();
  const res = await fetch(`/api/tenders/${encodeURIComponent(tenderId)}/upload-pdf`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/pdf",
      "X-Filename": encodeURIComponent(file.name || "uploaded-nit.pdf"),
    },
    body: buf,
  });
  const payload = (await res.json().catch(() => ({}))) as Partial<IsolatedEligibilityPayload> & {
    error?: string;
  };
  if (!res.ok || payload.tender_id !== tenderId) {
    throw new Error(payload.error || "Could not extract eligibility from uploaded NIT PDF.");
  }
  invalidateTenderAnalysisCache(tenderId);
  return payload as IsolatedEligibilityPayload;
}
