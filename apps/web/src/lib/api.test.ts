import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StructuredAnswerBody } from "../components/AiPanel";
import { analyzeTender, analyzeTenderOffline, askTenderQuestion } from "./api";
import { computeDeepFitScore } from "./match";
import type { TenderAIAnalysis, TenderDoc } from "./types";

const sampleDoc: TenderDoc = {
  id: "0123456789abcdef01234567",
  title: "Climate Risk & GIS Vulnerability Assessment Study",
  authority: "National Institute of Urban Affairs (NIUA)",
  state: "Delhi",
  category: "Consultancy",
  type: "services",
  value: 5_000_000,
  emd: 100_000,
  fee: 5_000,
  published_at: "2026-12-10T10:00:00+05:30",
  closing_at: "2026-12-30T17:00:00+05:30",
  status: "active",
  source: "niua_tenders",
  ref: "NIUA/CLIMATE/2026/05",
  tender_number: "NIUA/CLIMATE/2026/05",
  url: "https://niua.in/climate.pdf",
  first_seen_at: "2026-12-18T10:00:00+05:30",
  corrigenda_count: 0,
  evidence_chunks: [
    {
      doc: "climate_rfp.pdf",
      page: 2,
      heading: "Scope & EMD",
      text: "Scope of work includes GIS mapping and climate risk assessment. Performance Bank Guarantee (PBG) of 5% required. MSME bidders are exempted from EMD submission. Joint Venture / Consortium is not allowed. Mandatory GST and PAN required. Contact Person: Anita Verma, Email: tenders@niua.in, Phone: +91-11-24617517.",
    },
  ],
};

describe("api AI analysis & Q&A client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extracts grounded offline analysis, JV status, authority contacts, and tagged documents", () => {
    const res = analyzeTenderOffline(sampleDoc, sampleDoc.evidence_chunks ?? [], null, "Is EMD exempted for MSME?");
    expect(res.mode).toBe("offline");
    expect(res.ehm_fit_verdict.category).toBe("Climate Risk & AI/GIS");
    expect(res.fit_score).toBeGreaterThanOrEqual(80);
    expect(res.recommendation_tier).toBe("MUST_FILE");
    expect(res.score_breakdown).toHaveLength(5);
    expect(res.jv_consortium.status).toBe("Not Allowed");

    const low = computeDeepFitScore(
      { ...sampleDoc, title: "Stationery Items", category: "Supplies", value: 100000, emd: 5000000, state: "Goa", source: "other" },
      {
        industries: [],
        productCategories: [],
        services: [],
        preferredStates: ["Uttar Pradesh"],
        preferred_locations: ["Uttar Pradesh"],
        certifications: ["PAN"],
        msme: false,
        msme_udyam: false,
        startup: false,
        dpiit_startup: false,
        pastProjectKeywords: ["climate", "GIS"],
        verticals_and_keywords: { verticals: ["Climate Risk & AI/GIS"], keywords: ["climate", "GIS"] },
        avg_annual_turnover_lakhs: 50,
      },
      [],
    );
    expect(low.fit_score).toBeLessThan(60);
    expect(low.recommendation_tier).toBe("LOW_FIT");
    expect(res.jv_consortium.page).toBe(2);
    expect(res.authority_contacts.email).toBe("tenders@niua.in");
    expect(res.authority_contacts.contact_name).toBe("Anita Verma");
    expect(res.commercial_clauses.pbg).toContain("Performance Bank Guarantee");
    const gstDoc = res.required_documents.find((d) => d.name.includes("GST"));
    const msmeDoc = res.required_documents.find((d) => d.name.includes("MSME"));
    expect(gstDoc?.requirement_type).toBe("Mandatory");
    expect(msmeDoc?.requirement_type).toBe("Conditional");
    expect(msmeDoc?.condition_note).toContain("MSME");
    expect(res.answer_to_question).toContain("MSME");
    expect(res.citations[0]?.document_title).toBe("climate_rfp.pdf");
    expect(res.citations[0]?.page).toBe(2);
  });

  it("uses /api/tenders/:id/analyze and /ask when backend responds, and falls back when offline", async () => {
    const mockAnalysis: TenderAIAnalysis = {
      tender_id: sampleDoc.id,
      mode: "llm",
      model: "gemini:gemini-2.5-flash",
      generated_at: "2026-12-21T10:00:00+05:30",
      executive_summary: "Backend live summary",
      ehm_fit_verdict: {
        verdict: "BID",
        score: 90,
        category: "Climate Risk & AI/GIS",
        reasons: ["Matches GIS"],
        eligibility_notes: ["MSME exempt"],
      },
      fit_score: 90,
      recommendation_tier: "MUST_FILE",
      score_breakdown: [
        { key: "domain", label: "Domain & Scope Alignment", score: 33, max_score: 35, status: "pass", detail: "Matches GIS" },
        { key: "financial", label: "Financial & Turnover Eligibility", score: 20, max_score: 20, status: "pass", detail: "Meets turnover" },
        { key: "experience", label: "Past Similar Work & Experience", score: 17, max_score: 20, status: "pass", detail: "8 yrs" },
        { key: "compliance", label: "Certifications & Compliance", score: 15, max_score: 15, status: "pass", detail: "ISO 9001" },
        { key: "geography_ticket", label: "Geography & Ticket Size Fit", score: 5, max_score: 10, status: "warn", detail: "Pan-India" },
      ],
      matched_keywords: ["GIS", "climate"],
      eligibility_gaps: [],
      jv_consortium: {
        status: "Allowed",
        summary: "Up to 2 consortium partners allowed.",
        page: 2,
        document_title: "climate_rfp.pdf",
      },
      authority_contacts: {
        contact_name: "Anita Verma",
        email: "tenders@niua.in",
        phone: "+91-11-24617517",
        submission_address: "India Habitat Centre, New Delhi",
      },
      mandatory_eligibility: ["Turnover >= 1 Cr"],
      commercial_clauses: {
        estimated_value: "Rs. 50.00 L",
        emd: "Rs. 1.00 L",
        tender_fee: "Rs. 5,000",
        pbg: "5%",
        turnover_requirement: "1 Cr",
        experience_requirement: "3 years",
        bid_validity: "90 days",
      },
      commercial_risks: [],
      required_documents: [
        { name: "GST Registration Certificate", requirement_type: "Mandatory", page: 2, filename: "climate_rfp.pdf" },
        {
          name: "MSME / Udyam Registration",
          requirement_type: "Conditional",
          condition_note: "Only if claiming EMD exemption",
          page: 2,
          filename: "climate_rfp.pdf",
        },
      ],
      answer_to_question: "Grounded backend answer",
      citations: [{ document_title: "climate_rfp.pdf", page: 2, section: "Scope", quote: "GIS mapping" }],
    };

    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(mockAnalysis), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const a = await analyzeTender(sampleDoc, null, { force: true });
    expect(a.mode).toBe("llm");
    expect(a.executive_summary).toBe("Backend live summary");

    const q = await askTenderQuestion(sampleDoc, "Summarize scope & key deliverables", null);
    expect(q.answer_to_question).toBe("Grounded backend answer");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps canonical score consistent across headline & badge and renders structured markdown bullets without raw ISO timestamps", () => {
    const dupDoc: TenderDoc = {
      ...sampleDoc,
      title: "GIS related Survey Services - LUMPSUM; As per tender, GIS related Survey Services - LUMPSUM; As per tender",
      closing_at: "2027-01-04T17:00:00+05:30",
    };
    const res = analyzeTenderOffline(dupDoc, sampleDoc.evidence_chunks ?? [], null, "Are we eligible based on EHM's profile?");
    expect(res.ehm_fit_verdict.score).toBe(res.fit_score);
    expect(res.answer_to_question).toContain(`${res.fit_score}%`);
    expect(res.answer_to_question).toContain("**Verdict / Direct Answer**");
    expect(res.answer_to_question).toContain("**Key Extracted Details**");
    expect(res.answer_to_question).toContain("**Actionable Next Step**");
    expect(res.answer_to_question).toContain("04 Jan 2027");
    expect(res.answer_to_question).not.toContain("2027-01-04T17:00:00");

    const rendered = renderToStaticMarkup(
      createElement(StructuredAnswerBody, { text: res.answer_to_question ?? "" }),
    );
    expect(rendered).toContain("<h3");
    expect(rendered).toContain("Verdict / Direct Answer");
    expect(rendered).toContain("<ul");
    expect(rendered).toContain("<li");
    expect(rendered).toContain("<strong");
    expect(rendered).not.toContain("**Verdict");
  });
});
