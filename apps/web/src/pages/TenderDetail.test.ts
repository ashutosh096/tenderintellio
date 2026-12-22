import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Overview,
  Eligibility,
  AiAnalysisView,
  HeaderTimelinePill,
  isDirectDocumentUrl,
  LifecycleProgress,
  LifecycleProgressBar,
  OfficialPortalAction,
  resolveOfficialPortalUrl,
  resolveQuickDocs,
  SmartHeaderSummary,
  SimilarOpportunitiesSection,
  buildAnalysisBriefMarkdown,
  computeLifecycleState,
  extractTenderEligibilityBreakdown,
} from "./TenderDetail";
import { getTopSimilarTenders } from "../lib/match";
import type { TenderAIAnalysis, TenderDoc } from "../lib/types";

const baseDoc: TenderDoc = {
  id: "gem-12345",
  title: "Consultancy Services for Environmental Monitoring",
  authority: "Ministry of Environment",
  state: "Delhi",
  category: "Consultancy",
  type: "service",
  value: 1500000,
  emd: 30000,
  fee: 1000,
  published_at: "2026-12-15T10:00:00+05:30",
  closing_at: "2026-12-21T15:00:00+05:30",
  status: "active",
  source: "gem_browser",
  ref: "GEM/2026/B/8281019",
  tender_number: "GEM/2026/R/792305",
  url: "https://bidplus.gem.gov.in/all-bids",
  first_seen_at: "2026-12-15T10:05:00+05:30",
  last_seen_at: "2026-12-21T14:00:00+05:30",
  corrigenda_count: 0,
};

describe("TenderDetail Overview and live lifecycle status", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders single Tender ID and Reference Number rows with Copy buttons and omits redundant strip text", () => {
    const html = renderToStaticMarkup(
      createElement(Overview, {
        doc: baseDoc,
        docsCount: 1,
        onOpenQuickDoc: () => {},
      }),
    );

    expect(html).toContain("Tender ID");
    expect(html).toContain("GEM/2026/R/792305");
    expect(html).toContain('aria-label="Copy Tender ID"');
    expect(html).toContain("Reference Number");
    expect(html).toContain("GEM/2026/B/8281019");
    expect(html).toContain('aria-label="Copy Reference Number"');
    expect(html).toContain("View Document");
    expect(html).not.toContain("Tender number");
    expect(html).not.toContain("Record ID:");
    expect(html).not.toContain("Report data issue");
  });

  it("falls back to doc.id for Tender ID when tender_number is missing and omits Copy when Reference Number is null", () => {
    const html = renderToStaticMarkup(
      createElement(Overview, {
        doc: { ...baseDoc, tender_number: null, ref: null },
        docsCount: 0,
        onOpenQuickDoc: () => {},
      }),
    );

    expect(html).toContain("Tender ID");
    expect(html).toContain("gem-12345");
    expect(html).toContain('aria-label="Copy Tender ID"');
    expect(html).not.toContain('aria-label="Copy Reference Number"');
  });

  it("syncs timeline lifecycle to Submission closed when closing_at <= now, and shows 1h remaining when 47m left", () => {
    vi.useFakeTimers();

    // 14:13 IST with closing at 15:00 IST -> still active, 1h remaining
    vi.setSystemTime(Date.parse("2026-12-21T14:13:00+05:30"));
    const openState = computeLifecycleState(baseDoc);
    expect(openState.isClosed).toBe(false);
    expect(openState.remainingLabel).toBe("1h remaining");

    // 15:05 IST with closing at 15:00 IST -> automatically closed
    vi.setSystemTime(Date.parse("2026-12-21T15:05:00+05:30"));
    const closedState = computeLifecycleState(baseDoc);
    expect(closedState.isClosed).toBe(true);
    expect(closedState.pct).toBe(100);
    expect(closedState.remainingLabel).toBe("Submission closed");
  });

  it("renders JV/Consortium, Authority Contacts, Mandatory/Conditional document tags, Export Analysis, and clickable citation chips", () => {
    const mockAnalysis: TenderAIAnalysis = {
      tender_id: baseDoc.id,
      mode: "offline",
      model: "deterministic-pdf-analyzer-v1",
      generated_at: "2026-12-21T15:00:00+05:30",
      executive_summary: "Consultancy tender for environmental monitoring.",
      ehm_fit_verdict: {
        verdict: "BID",
        score: 88,
        category: "Water & Environmental Management",
        reasons: ["Matches monitoring & consultancy"],
        eligibility_notes: ["MSME exemption available"],
      },
      fit_score: 88,
      recommendation_tier: "MUST_FILE",
      score_breakdown: [
        { key: "domain", label: "Domain & Scope Alignment", score: 32, max_score: 35, status: "pass", detail: "Matches monitoring" },
        { key: "financial", label: "Financial & Turnover Eligibility", score: 18, max_score: 20, status: "pass", detail: "Turnover fits" },
        { key: "experience", label: "Past Similar Work & Experience", score: 16, max_score: 20, status: "pass", detail: "8 yrs experience" },
        { key: "compliance", label: "Certifications & Compliance", score: 13, max_score: 15, status: "pass", detail: "PAN/GST/ISO" },
        { key: "geography_ticket", label: "Geography & Ticket Size Fit", score: 9, max_score: 10, status: "pass", detail: "Pan-India" },
      ],
      matched_keywords: ["monitoring", "consultancy"],
      eligibility_gaps: [],
      jv_consortium: {
        status: "Not Allowed",
        summary: "Joint Venture / Consortium bidding is not permitted.",
        clause_quote: "Consortium or JV is not allowed for this work.",
        document_title: "Notice.pdf",
        page: 3,
      },
      authority_contacts: {
        contact_name: "Chief Engineer (Env)",
        email: "ce.env@gov.in",
        phone: "+91-11-23456789",
        submission_address: "Paryavaran Bhawan, New Delhi",
        document_title: "Notice.pdf",
        page: 1,
      },
      mandatory_eligibility: ["Average turnover Rs. 1 Cr"],
      commercial_clauses: {
        estimated_value: "Rs. 15.00 L",
        emd: "Rs. 30,000",
        tender_fee: "Rs. 1,000",
        pbg: "5% PBG",
        turnover_requirement: "Rs. 1 Cr",
        experience_requirement: "3 years",
        bid_validity: "90 days",
      },
      commercial_risks: ["Short submission window"],
      required_documents: [
        { name: "GST Registration Certificate", requirement_type: "Mandatory", page: 2, filename: "Notice.pdf" },
        {
          name: "MSME / Udyam Registration",
          requirement_type: "Conditional",
          condition_note: "Only if claiming EMD exemption",
          page: 4,
          filename: "Notice.pdf",
        },
      ],
      citations: [{ document_title: "Notice.pdf", page: 3, section: "JV Clause", quote: "JV not allowed" }],
    };

    const html = renderToStaticMarkup(
      createElement(AiAnalysisView, {
        doc: baseDoc,
        analysis: mockAnalysis,
        onOpenCitation: () => {},
      }),
    );

    expect(html).toContain("Export Analysis");
    expect(html).toContain("EHM Fit Scorecard");
    expect(html).toContain("Must File · 88/100");
    expect(html).toContain("Domain &amp; Scope Alignment");
    expect(html).toContain("JV / Consortium Eligibility");
    expect(html).toContain("Not Allowed");
    expect(html).toContain("Inviting Authority Contacts");
    expect(html).toContain("ce.env@gov.in");
    expect(html).toContain("Mandatory");
    expect(html).toContain("Conditional");
    expect(html).toContain("Only if claiming EMD exemption");
    expect(html).toContain("Notice.pdf · p3");
    expect(html).toContain('title="Open Notice.pdf at page 3"');

    const md = buildAnalysisBriefMarkdown(baseDoc, mockAnalysis);
    expect(md).toContain("## JV / Consortium Eligibility");
    expect(md).toContain("**Status:** Not Allowed");
    expect(md).toContain("**Email:** ce.env@gov.in");
    expect(md).toContain("**[Conditional]** MSME / Udyam Registration");
  });

  it("renders LifecycleProgressBar with high-contrast gradients, 100% completed fill, and Pending / Not disclosed milestone states", () => {
    const activeHtml = renderToStaticMarkup(createElement(LifecycleProgressBar, { percentElapsed: 2, isClosed: false }));
    expect(activeHtml).toContain("from-emerald-500 to-blue-500");
    expect(activeHtml).toContain("width:4%");

    const soonHtml = renderToStaticMarkup(createElement(LifecycleProgressBar, { percentElapsed: 82, isClosed: false }));
    expect(soonHtml).toContain("from-amber-500 to-orange-500");
    expect(soonHtml).toContain("width:82%");

    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-21T15:05:00+05:30"));
    const closedCardHtml = renderToStaticMarkup(createElement(LifecycleProgress, { doc: baseDoc }));
    expect(closedCardHtml).toContain("bg-emerald-600");
    expect(closedCardHtml).toContain("width:100%");
    expect(closedCardHtml).toContain("100% completed");
    expect(closedCardHtml).toContain("Submission closed");
    expect(closedCardHtml).toContain("Pending / Not disclosed");
    expect(closedCardHtml).not.toContain("Upcoming");
  });

  it("renders Option 1 header pill with 100% elapsed when closed and unified 4-column stat box with inline deadline pill", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-21T15:05:00+05:30"));

    const pillHtml = renderToStaticMarkup(
      createElement(HeaderTimelinePill, { doc: baseDoc, onJumpToTimeline: () => {} }),
    );
    // Pill button label shows "100% elapsed" instead of duplicating "Submission closed"
    expect(pillHtml).toContain(">100% elapsed<");
    expect(pillHtml).toContain("z-40");

    const statHtml = renderToStaticMarkup(createElement(SmartHeaderSummary, { doc: baseDoc }));
    expect(statHtml).toContain("bg-slate-50");
    expect(statHtml).toContain("lg:divide-x");
    expect(statHtml).toContain("· Closed today");
    expect(statHtml).toContain("border-rose-200");
  });

  it("renders Tender Eligibility Criteria with full sentences, View Document button, and omits Profile eligibility check banner", () => {
    const docWithChunks: TenderDoc = {
      ...baseDoc,
      extracted_eligibility: {
        turnover_requirement_text: "MSE Exemption for", // truncated string should be upgraded by complete chunk sentence
        experience_requirement_text: "Minimum 3 years of past experience for similar consultancy services.",
        prequalification_text: "MSE Exemption for...",
      },
      evidence_chunks: [
        {
          doc: "RFP_Env.pdf",
          page: 2,
          text:
            "Bidder must have an Average Annual Turnover of at least Rs. 1.50 Crore during the last three financial years. " +
            "DPIIT Startup and MSE bidders with valid Udyam Registration are exempted from prior turnover and EMD requirements subject to technical quality compliance. " +
            "Bidder must hold ISO 9001 and valid GSTIN registration.",
        },
        {
          doc: "RFP_Env.pdf",
          page: 5,
          text:
            "Joint Venture / Consortium is not allowed for this consultancy assignment. " +
            "The bidder shall submit an undertaking that the firm has not been blacklisted by any Government agency.",
        },
      ],
    };

    const bd = extractTenderEligibilityBreakdown(docWithChunks);
    expect(bd.turnover.text).toContain("Rs. 1.50 Crore during the last three financial years.");
    expect(bd.turnover.page).toBe(2);
    expect(bd.msmeRelaxation.text).toContain("exempted from prior turnover and EMD requirements subject to technical quality compliance.");
    expect(bd.consortiumJv.text).toContain("not allowed for this consultancy assignment.");
    expect(bd.consortiumJv.page).toBe(5);
    expect(bd.additionalClauses.some((c) => c.text.includes("not been blacklisted"))).toBe(true);

    const eligHtml = renderToStaticMarkup(
      createElement(Eligibility, {
        doc: docWithChunks,
        detail: "ready",
        docsCount: 2,
        onOpenQuickDoc: () => {},
      }),
    );

    expect(eligHtml).toContain("Tender Eligibility Criteria");
    expect(eligHtml).toContain("View Document (2)");
    expect(eligHtml).toContain("Minimum Annual Turnover");
    expect(eligHtml).toContain("Past Work Experience");
    expect(eligHtml).toContain("MSME / Startup Relaxation");
    expect(eligHtml).toContain("Technical / OEM &amp; Certifications");
    expect(eligHtml).toContain("Consortium / Joint Venture (JV)");
    expect(eligHtml).toContain("Additional Qualification Clauses");
    expect(eligHtml).toContain("p. 2");
    expect(eligHtml).not.toContain("Profile eligibility check");
    expect(eligHtml).not.toContain("Partial profile fit");
  });

  it("caps Similar Opportunities at top 4 tenders and ranks specific keyword matches above generic buyer-only matches", () => {
    const current: TenderDoc = {
      ...baseDoc,
      id: "cur-gas",
      title: "Purchase and Supply of Portable Multi Gas Detector for Excavation Work",
      authority: "NHPC Limited",
      category: "Safety Equipment",
      ehm_category: "Water & Environmental Management",
      value: 2000000,
      closing_at: "2027-01-15T15:00:00+05:30",
      status: "active",
    };

    const mkCand = (overrides: Partial<TenderDoc> & { id: string }): TenderDoc => ({
      ...baseDoc,
      closing_at: "2027-01-20T15:00:00+05:30",
      status: "active",
      value: 2000000,
      ehm_category: "General / Other",
      category: "General",
      ...overrides,
    });

    const strongDomainMatch = mkCand({
      id: "match-domain-1",
      title: "Supply of Multi Gas Detector and Confined Space Excavation Kit",
      authority: "Other Municipal Body",
    });
    const mediumDomainMatch = mkCand({
      id: "match-domain-2",
      title: "Trenchless Excavation Monitoring Services",
      authority: "Public Works Department",
    });
    const buyerOnlyMatch = mkCand({
      id: "match-buyer-only",
      title: "Purchase of Stationery Supplies and Furniture",
      authority: "NHPC Limited",
    });
    const thirdDomainMatch = mkCand({
      id: "match-domain-3",
      title: "Gas Detector Calibration Instruments",
      authority: "Delhi Jal Board",
    });
    const fourthDomainMatch = mkCand({
      id: "match-domain-4",
      title: "Deep Excavation Safety Audit",
      authority: "State Agency",
    });
    const fifthCandidate = mkCand({
      id: "match-vertical-5",
      title: "Ambient Air Quality Monitoring Plan",
      authority: "State Pollution Control Board",
      ehm_category: "Water & Environmental Management",
      closing_at: "2026-01-01T10:00:00+05:30",
      status: "closed",
    });

    const ranked = getTopSimilarTenders(
      current,
      [current, buyerOnlyMatch, strongDomainMatch, mediumDomainMatch, thirdDomainMatch, fourthDomainMatch, fifthCandidate],
      10,
      Date.parse("2026-12-21T16:00:00+05:30"),
    );

    expect(ranked).toHaveLength(4);
    expect(ranked.some((r) => r.doc.id === current.id)).toBe(false);
    expect(ranked[0].doc.id).toBe("match-domain-1");
    expect(ranked[0].matchedTerms.some((t) => /Gas Detector/i.test(t))).toBe(true);
    expect(ranked[0].matchedTerms.some((t) => /^(Purchase|Supply|Work)$/i.test(t))).toBe(false);

    const idxStrong = ranked.findIndex((r) => r.doc.id === "match-domain-1");
    const idxGas = ranked.findIndex((r) => r.doc.id === "match-domain-3");
    const idxBuyerOnly = ranked.findIndex((r) => r.doc.id === "match-buyer-only");
    expect(idxStrong).toBeGreaterThanOrEqual(0);
    expect(idxGas).toBeGreaterThanOrEqual(0);
    if (idxBuyerOnly !== -1) {
      expect(idxStrong).toBeLessThan(idxBuyerOnly);
      expect(idxGas).toBeLessThan(idxBuyerOnly);
    }

    const html = renderToStaticMarkup(
      createElement(SimilarOpportunitiesSection, { items: ranked, onSelect: () => {} }),
    );
    expect(html.match(/<li\b/g)?.length ?? 0).toBeLessThanOrEqual(4);
    expect(html).toContain("Similar opportunities");
    expect(html).toContain("Top 4 matched");
    expect(html).toContain("Matched:");
    expect(html).toContain("Gas Detector");
    expect(html).toContain("₹20 L");
    expect(html).toContain("→");
  });

  it("resolves View official tender for GeM showbidDocument PDFs to BidPlus portal while keeping View Document on the PDF URL", () => {
    const gemTender: TenderDoc = {
      id: "gem-bid-10336106",
      title: "GIS related Survey Services - ACRES",
      authority: "Ministry of Defence",
      state: "Delhi",
      category: "Services",
      type: "service",
      value: null,
      emd: null,
      fee: null,
      published_at: "2026-12-20T10:00:00+05:30",
      closing_at: "2027-01-05T17:00:00+05:30",
      status: "active",
      source: "gem_browser",
      ref: null,
      tender_number: "GEM/2026/B/8421122",
      url: "https://bidplus.gem.gov.in/showbidDocument/10336106",
      first_seen_at: "2026-12-20T10:00:00+05:30",
      corrigenda_count: 0,
    };

    expect(isDirectDocumentUrl("https://bidplus.gem.gov.in/showbidDocument/10336106")).toBe(true);
    expect(isDirectDocumentUrl("https://niua.in/sites/default/files/tenders/rfp.pdf")).toBe(true);
    expect(isDirectDocumentUrl("https://etender.up.nic.in/nicgep/app")).toBe(false);

    // "View official tender" opens the GeM portal web page instead of downloading the PDF
    expect(resolveOfficialPortalUrl(gemTender)).toBe("https://bidplus.gem.gov.in/all-bids");

    // "View Document" keeps the official PDF URL
    const quickDocs = resolveQuickDocs(gemTender);
    expect(quickDocs).toHaveLength(1);
    expect(quickDocs[0].source_url).toBe("https://bidplus.gem.gov.in/showbidDocument/10336106");

    // Rendered button links directly to GeM portal web page
    const portalHtml = renderToStaticMarkup(createElement(OfficialPortalAction, { doc: gemTender }));
    expect(portalHtml).toContain('href="https://bidplus.gem.gov.in/all-bids"');
    expect(portalHtml).toContain("View official tender ↗");
    expect(portalHtml).not.toContain("showbidDocument");

    // Direct .pdf source_url on agency portal (e.g. NIUA) resolves to agency portal webpage
    const niuaPdfTender: TenderDoc = {
      ...gemTender,
      id: "niua-pdf-1",
      source: "niua_tenders",
      tender_number: "NIUA-01",
      url: "https://niua.in/sites/default/files/tenders/notice.pdf",
    };
    expect(resolveOfficialPortalUrl(niuaPdfTender)).toBe("https://niua.in/tenders");
    expect(resolveQuickDocs(niuaPdfTender)[0].source_url).toBe(
      "https://niua.in/sites/default/files/tenders/notice.pdf",
    );
  });
});
