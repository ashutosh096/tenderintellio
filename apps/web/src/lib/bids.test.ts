import { afterEach, describe, expect, it, vi } from "vitest";
import { addTrackedCompany, computeBidAnalytics, searchCompanies } from "./bids";
import { DEFAULT_EHM_PROFILE } from "./store";
import type { BidRecord } from "./types";

describe("dynamic bid analytics and company lookup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("computes dynamic Total Bids, Awarded Bids, Awarded Value, Win Rate %, and Top Competitors", () => {
    const bids: BidRecord[] = [
      {
        id: "b1",
        tender_title: "Climate Action Plan",
        organisation: "CSJMU Kanpur",
        state: "Uttar Pradesh",
        value_lakhs: 5,
        status: "Awarded",
        l1_winner: "EHM Consultancy Private Limited",
        created_at: "2026-12-01T10:00:00Z",
      },
      {
        id: "b2",
        tender_title: "Smart Water Management",
        organisation: "Higher Education Dept UP",
        state: "Uttar Pradesh",
        value_lakhs: 25,
        status: "Awarded",
        l1_winner: "EHM Consultancy Private Limited",
        created_at: "2026-12-05T10:00:00Z",
      },
      {
        id: "b3",
        tender_title: "City Stormwater GIS",
        organisation: "NIUA",
        state: "Delhi",
        value_lakhs: 40,
        status: "Lost",
        l1_winner: "Rival Infra Pvt Ltd",
        created_at: "2026-12-10T10:00:00Z",
      },
      {
        id: "b4",
        tender_title: "Watershed Mapping Study",
        organisation: "CGWB",
        state: "Central / Pan-India",
        value_lakhs: 15,
        status: "Pending",
        created_at: "2026-12-15T10:00:00Z",
      },
    ];

    const stats = computeBidAnalytics(bids);
    expect(stats.totalBids).toBe(4);
    expect(stats.awardedBids).toBe(2);
    expect(stats.lostBids).toBe(1);
    expect(stats.pendingBids).toBe(1);
    expect(stats.awardedValueLakhs).toBe(30);
    // 2 won out of 3 decided (Awarded + Lost) -> 67%
    expect(stats.winRate).toBe(67);
    expect(stats.topCompetitors).toHaveLength(1);
    expect(stats.topCompetitors[0].name).toBe("Rival Infra Pvt Ltd");
    expect(stats.topCompetitors[0].wins).toBe(1);
    expect(stats.operatingStates[0].name).toBe("Uttar Pradesh");
  });

  it("adds a tracked company and searches across tracked companies offline", async () => {
    const storeMap = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => storeMap.set(k, v),
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    await addTrackedCompany(
      {
        name: "GeoHydro Surveyors Pvt Ltd",
        state: "Maharashtra",
        gstin: "27AAACG1234M1Z2",
        category: "Geophysical Survey",
        is_own_company: false,
        tracked_bids: [
          {
            id: "tb-1",
            tender_title: "Ground Gravity Survey",
            organisation: "GSI",
            value_lakhs: 32,
            status: "Awarded",
            created_at: "2026-12-10T00:00:00Z",
          },
        ],
      },
      DEFAULT_EHM_PROFILE,
    );

    const found = await searchCompanies("GeoHydro", DEFAULT_EHM_PROFILE);
    expect(found).toHaveLength(1);
    expect(found[0].name).toBe("GeoHydro Surveyors Pvt Ltd");
    expect(found[0].bid_count).toBe(1);
    expect(found[0].win_rate).toBe(100);
    expect(found[0].total_awarded_lakhs).toBe(32);

    const ehmFound = await searchCompanies("ehm", DEFAULT_EHM_PROFILE);
    expect(ehmFound.length).toBeGreaterThanOrEqual(1);
    expect(ehmFound[0].name).toContain("EHM Consultancy");
  });
});
