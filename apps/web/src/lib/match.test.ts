import { describe, expect, it } from "vitest";
import { cleanTenderTitle } from "./format";
import { classifyEhmCategory, computeDeepFitScore, evaluateProfileVerdict, matchTender } from "./match";
import { DEFAULT_EHM_PROFILE, type CompanyProfile } from "./store";
import type { TenderDoc } from "./types";

const baseTender: TenderDoc = {
  id: "t-1",
  title: "Study on Assessment of Cleanliness and Solid Waste Management in Municipal Clusters",
  authority: "National Institute of Urban Affairs (NIUA)",
  state: "Delhi",
  category: "Consultancy",
  type: "unknown",
  value: null,
  emd: null,
  published_at: "2026-11-23T17:00:00+05:30",
  closing_at: null,
  status: "unknown",
  source: "niua_tenders",
  ref: null,
  tender_number: null,
  url: "https://niua.in/sites/default/files/tenders/RFQ.pdf",
  first_seen_at: "2026-12-18T17:09:49+05:30",
  corrigenda_count: 0,
};

const emptyProfile: CompanyProfile = {
  industries: [],
  productCategories: [],
  services: [],
  preferredStates: [],
  certifications: [],
  msme: false,
  startup: false,
  pastProjectKeywords: [],
};

describe("matchTender", () => {
  it("rewards multiple distinct keyword and phrase hits", () => {
    const oneHit = matchTender(baseTender, {
      ...emptyProfile,
      pastProjectKeywords: ["solid waste"],
    });
    const threeHits = matchTender(baseTender, {
      ...emptyProfile,
      pastProjectKeywords: ["solid waste", "municipal", "clusters"],
    });

    expect(oneHit.matchedKeywords).toEqual(["solid waste"]);
    expect(threeHits.matchedKeywords).toEqual(["solid waste", "municipal", "clusters"]);
    expect(threeHits.score).toBeGreaterThan(oneHit.score);
    expect(threeHits.reasons).toContain("Matched keywords: solid waste, municipal, clusters");
  });

  it("matches short tokens cleanly without false substring hits and matches states case-insensitively", () => {
    const result = matchTender(baseTender, {
      ...emptyProfile,
      preferredStates: ["delhi"],
      pastProjectKeywords: ["IT", "solid waste"],
    });

    // "IT" must not match inside "sanitation" / "institute", while "solid waste" and "delhi" match
    expect(result.matchedKeywords).toEqual(["solid waste"]);
    expect(result.reasons).toContain("State: Delhi");
  });

  it("produces BID/NO-BID verdicts cleanly from profile limits", () => {
    const bidEval = evaluateProfileVerdict(
      { ...baseTender, value: 2_000_000 },
      {
        ...emptyProfile,
        industries: ["environment"],
        pastProjectKeywords: ["solid waste", "municipal"],
        preferredStates: ["Delhi"],
        msme: true,
      },
    );
    expect(bidEval.verdict).toBe("BID");

    const noBidEval = evaluateProfileVerdict(
      { ...baseTender, value: 50_000_000 },
      {
        ...emptyProfile,
        maxContractSize: 10_000_000,
        pastProjectKeywords: ["solid waste"],
      },
    );
    expect(noBidEval.verdict).toBe("NO-BID");
  });

  it("classifies tenders into EHM Consultancy 6 service verticals deterministically", () => {
    expect(classifyEhmCategory({ ...baseTender, title: "Study on Solid Waste Management" })).toBe(
      "Water & Environmental Management",
    );
    expect(classifyEhmCategory({ ...baseTender, title: "ArcGIS Pro & Flood Risk Modeling", source: "nhpc_tenders" })).toBe(
      "Climate Risk & AI/GIS",
    );
    expect(classifyEhmCategory({ ...baseTender, title: "Portable Geophysical Borehole Logger", source: "cgwb_browser" })).toBe(
      "Geophysical & Hydrogeological Survey",
    );
    expect(classifyEhmCategory({ ...baseTender, title: "ADEETIE Energy Efficiency & Green Audit", source: "bee_browser" })).toBe(
      "Sustainability & ESG",
    );
    expect(classifyEhmCategory({ ...baseTender, title: "Station Area Mobility Plan & DPR", source: "niua_tenders" })).toBe(
      "Urban Planning & Infrastructure",
    );
    expect(classifyEhmCategory({ ...baseTender, title: "State Workshop and Capacity Building ToT", source: "ndma_browser" })).toBe(
      "Training & Capacity Building",
    );
  });

  it("blocks buyer-name false positives, penalizes routine noise below 45, and deduplicates GeM titles", () => {
    const dup = "GIS related Survey Services - LUMPSUM; As per tender, GIS related Survey Services - LUMPSUM; As per tender";
    expect(cleanTenderTitle(dup)).toBe("GIS related Survey Services - LUMPSUM; As per tender");

    for (const noiseTitle of [
      "Goods Transport Service - LCV Truck Hiring",
      "Sweeper and Sanitation Service - Manpower",
      "Repair of 25HP motor and Housekeeping",
    ]) {
      const noiseDoc: TenderDoc = {
        ...baseTender,
        id: "noise-1",
        title: noiseTitle,
        authority: "Ministry of Environment Forest and Climate Change",
        state: "Uttar Pradesh",
        category: "Services",
        value: 2_000_000,
        source: "gem_browser",
      };
      const deep = computeDeepFitScore(noiseDoc, DEFAULT_EHM_PROFILE);
      expect(deep.fit_score).toBeLessThan(45);
      expect(deep.recommendation_tier).toBe("LOW_FIT");
      expect(deep.noise_excluded).toBe(true);
      expect(deep.matched_keywords).not.toContain("Environment");
      expect(deep.matched_keywords).not.toContain("Climate");

      const legacy = matchTender(noiseDoc, DEFAULT_EHM_PROFILE);
      expect(legacy.score).toBeLessThan(45);
    }

    // Strict contiguous phrase matching (no single-word split like "water" on Waterproofing/Plumbing)
    // and hard <= 45% cap when 0 exact/synonym profile phrase matches exist
    for (const nonMatchTitle of [
      "Waterproofing of Terrace Roof and Plumbing Pipeline Maintenance",
      "Canteen Services and Catering Support for Office",
      "Supply of Carbon brushes and Bearings",
    ]) {
      const d: TenderDoc = {
        ...baseTender,
        id: `nm-${nonMatchTitle.slice(0, 6)}`,
        title: nonMatchTitle,
        authority: "Ministry of Urban Affairs",
        state: "Orissa",
        closing_at: new Date(Date.now() + 20 * 86400_000).toISOString(),
        value: 2_500_000,
      };
      const res = computeDeepFitScore(d, DEFAULT_EHM_PROFILE);
      expect(res.matched_keywords).toEqual([]);
      expect(res.fit_score).toBeLessThanOrEqual(45);
      expect(res.recommendation_tier).toBe("LOW_FIT");
    }

    // Domain synonyms match real EHM tenders cleanly + Odisha/Orissa state alias
    const lakeDoc: TenderDoc = {
      ...baseTender,
      id: "lake-1",
      title: "DPR and Lake Rejuvenation & Pond Restoration Works",
      state: "Orissa",
      closing_at: new Date(Date.now() + 20 * 86400_000).toISOString(),
      value: 5_000_000,
    };
    const lakeScore = computeDeepFitScore(lakeDoc, {
      ...DEFAULT_EHM_PROFILE,
      preferred_locations: ["Odisha"],
    });
    expect(lakeScore.matched_keywords.length).toBeGreaterThan(0);
    expect(lakeScore.score_breakdown.find((p) => p.key === "geography_ticket")?.detail).toContain("Location matches");
  });
});
