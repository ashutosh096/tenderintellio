import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import App from "../App";
import FilterBar from "../components/FilterBar";
import { DiscoverStatPills, computeDiscoverSummary } from "../components/ResultsList";
import { DiscoverRowCard } from "../components/TenderViews";
import { MARKET_CATEGORIES, classifyMarketCategory } from "../lib/filters";
import { evaluateProfileVerdict } from "../lib/match";
import { DEFAULT_EHM_PROFILE } from "../lib/store";
import type { TenderDoc } from "../lib/types";
import Discover from "./Discover";
import ForYou, { computeForYouMatches, FOR_TODAY_LIMIT, ForYouControls, MatchGroup } from "./ForYou";
import SourcesPage, { ACTIVE_PORTALS } from "./SourcesPage";

const sampleDocs: TenderDoc[] = [
  {
    id: "t-gis-1",
    title: "GIS & Drone Topographic Survey for River Basin Mapping",
    authority: "National Institute of Urban Affairs",
    state: "Delhi",
    category: "Consultancy",
    ehm_category: "Climate Risk & AI/GIS",
    type: "service",
    value: 9500000,
    emd: 190000,
    fee: 5000,
    published_at: "2026-12-21T09:00:00+05:30",
    closing_at: new Date(Date.now() + 14 * 86400_000).toISOString(),
    status: "active",
    source: "niua_tenders",
    ref: "NIUA/GIS/01",
    tender_number: "NIUA-GIS-01",
    url: "https://niua.in/tenders/gis-01",
    first_seen_at: "2026-12-21T09:00:00+05:30",
    corrigenda_count: 0,
  },
  {
    id: "t-work-2",
    title: "Civil Works for Sewage Treatment Plant Construction",
    authority: "NHPC Limited",
    state: "Uttarakhand",
    category: "Works",
    type: "works",
    value: 32000000,
    emd: 600000,
    fee: 10000,
    published_at: "2026-12-18T10:00:00+05:30",
    closing_at: "2027-01-10T17:00:00+05:30",
    status: "active",
    source: "nhpc_tenders",
    ref: "NHPC/STP/02",
    tender_number: "NHPC-STP-02",
    url: "https://www.nhpcindia.com/tenders/stp-02",
    first_seen_at: "2026-12-18T10:00:00+05:30",
    corrigenda_count: 0,
  },
];

describe("Discover horizontal row layout & single global search bar", () => {
  it("renders strictly one search input across App + Discover and App + For You", () => {
    const appDiscoverHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/discover"] }, createElement(App)),
    );
    expect(appDiscoverHtml.match(/type="search"/g)?.length ?? 0).toBe(1);
    expect(appDiscoverHtml).toContain('data-testid="global-search-input"');
    expect(appDiscoverHtml).not.toContain("Search by keyword, tender number");

    const discoverOnlyHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/discover"] }, createElement(Discover, { mode: "all" })),
    );
    expect(discoverOnlyHtml.match(/type="search"/g)?.length ?? 0).toBe(0);

    const forYouOnlyHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/for-you"] }, createElement(ForYou)),
    );
    expect(forYouOnlyHtml.match(/type="search"/g)?.length ?? 0).toBe(0);
  });

  it("renders inline stat pills, clean filter dropdowns, universal categories, and horizontal row cards without EHM scores", () => {
    const nowMs = Date.parse("2026-12-21T16:00:00+05:30");
    const stats = computeDiscoverSummary(sampleDocs, nowMs);
    expect(stats.activeTotal).toBe(2);
    expect(stats.newTodayCount).toBe(1);
    expect(stats.portalsCount).toBe(ACTIVE_PORTALS.length);

    const pillsHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/discover"] },
        createElement(DiscoverStatPills, {
          stats,
          newTodayActive: false,
          onClearNewToday: () => {},
          onToggleNewToday: () => {},
        }),
      ),
    );
    expect(pillsHtml).toContain(`2 live opportunities across ${ACTIVE_PORTALS.length} official portals`);
    expect(pillsHtml).toContain("2 Active Tenders");
    expect(pillsHtml).toContain("1 New Today");
    expect(pillsHtml).toContain(`${ACTIVE_PORTALS.length} Portals Connected`);
    expect(pillsHtml).toContain('href="/sources"');

    expect([...MARKET_CATEGORIES]).toEqual([
      "Consultancy & Advisory",
      "Works & Civil",
      "IT & Software",
      "Goods & Equipment",
      "Survey & GIS",
    ]);
    expect(classifyMarketCategory(sampleDocs[0])).toBe("Survey & GIS");
    expect(classifyMarketCategory(sampleDocs[1])).toBe("Works & Civil");

    const filterHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/discover"] },
        createElement(FilterBar, {
          filters: { keywords: "" },
          onChange: () => {},
          onResetAll: () => {},
        }),
      ),
    );
    expect(filterHtml).toContain("All States");
    expect(filterHtml).toContain("All Portals");
    expect(filterHtml).toContain("Value: Any");
    expect(filterHtml).toContain("Deadline: Any");
    expect(filterHtml).toContain("✧ New Today");
    expect(filterHtml).toContain("More Filters");

    const rowHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/discover"] },
        createElement(DiscoverRowCard, {
          doc: sampleDocs[0],
          isNew: true,
          bookmarked: false,
          onToggleBookmark: () => {},
        }),
      ),
    );
    expect(rowHtml).toContain("GIS &amp; Drone Topographic Survey for River Basin Mapping");
    expect(rowHtml).toContain("NIUA-GIS-01");
    expect(rowHtml).toContain("National Institute of Urban Affairs");
    expect(rowHtml).toContain("Delhi");
    expect(rowHtml).toContain("₹95 L");
    expect(rowHtml).toContain("NIUA TENDERS");
    expect(rowHtml).toContain("active");
    expect(rowHtml).not.toContain("Must File");
    expect(rowHtml).not.toContain("May File");
    expect(rowHtml).not.toContain("% fit");
  });

  it("renders SourcesPage with All-India / Central, State-Level, PSU & Utilities, Active Only pills and excludes S3WaaS districts", () => {
    expect(ACTIVE_PORTALS.some((p) => p.id.startsWith("s3waas_"))).toBe(false);
    const sourcesHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/sources"] }, createElement(SourcesPage)),
    );
    expect(sourcesHtml).toContain("All Portals");
    expect(sourcesHtml).toContain("All-India / Central");
    expect(sourcesHtml).toContain("State-Level");
    expect(sourcesHtml).toContain("PSU &amp; Utilities");
    expect(sourcesHtml).toContain("Active Only");
    expect(sourcesHtml).toContain("cppp_epublish");
    expect(sourcesHtml).toContain("mahagenco_notices");
    expect(sourcesHtml).toContain("msedcl_tenders");
    expect(sourcesHtml).not.toContain("s3waas_");
  });

  it("keeps Discover neutral without EHM vertical pills and renders ForYou MatchGroup as separated space-y-3 cards", () => {
    const discoverHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/discover"] }, createElement(Discover, { mode: "all" })),
    );
    expect(discoverHtml).not.toContain("Sustainability &amp; ESG");
    expect(discoverHtml).not.toContain("Water &amp; Environmental Management");
    expect(discoverHtml).not.toContain("Climate Risk &amp; AI/GIS");
    expect(discoverHtml).not.toContain("Geophysical &amp; Hydrogeological Survey");
    expect(discoverHtml).not.toContain("Urban Planning &amp; Infrastructure");
    expect(discoverHtml).not.toContain("Training &amp; Capacity Building");

    const matchHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/for-you"] },
        createElement(MatchGroup, {
          title: "Must File (80+) — 1",
          emptyHint: "",
          items: [
            {
              doc: sampleDocs[0],
              vertical: "Climate Risk & AI/GIS",
              deep: {
                fit_score: 93,
                recommendation_tier: "MUST_FILE",
                score_breakdown: [],
                matched_keywords: ["GIS", "River Basin"],
                eligibility_gaps: [],
                ehm_category: "Climate Risk & AI/GIS",
              },
              ev: evaluateProfileVerdict(sampleDocs[0], DEFAULT_EHM_PROFILE),
            },
          ],
        }),
      ),
    );
    expect(matchHtml).toContain("space-y-3");
    expect(matchHtml).toContain("rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs transition hover:border-blue-300");
    expect(matchHtml).not.toContain("divide-y");
    expect(matchHtml).toContain(">Must File<");
    expect(matchHtml).not.toContain("Must File ·");
    expect(matchHtml).toContain("Climate Risk &amp; AI/GIS");
    expect(matchHtml).toContain("River Basin");
    expect(matchHtml).toContain("93%");
  });

  it("supports For Today (top 20 Must File) vs All mode and all 4 inline dropdown filters in ForYou", () => {
    const nowMs = Date.parse("2026-12-21T16:00:00+05:30");
    // Build 24 strong Must-File tenders + 2 lower-fit tenders across multiple sources & states
    const bulkDocs: TenderDoc[] = Array.from({ length: 24 }, (_, idx) => ({
      id: `t-must-${idx}`,
      title: `GIS & Biodiversity Watershed Assessment and Environmental Impact Study #${idx}`,
      authority: "Ministry of Environment",
      state: idx % 2 === 0 ? "Gujarat" : "Uttar Pradesh",
      category: "Consultancy",
      ehm_category: idx % 3 === 0 ? "Sustainability & ESG" : "Climate Risk & AI/GIS",
      type: "service",
      value: 8_500_000,
      emd: 150_000,
      fee: 5_000,
      published_at: "2026-12-20T09:00:00+05:30",
      closing_at: "2027-01-15T17:00:00+05:30",
      status: "active",
      source: idx % 2 === 0 ? "gem_browser" : "niua_tenders",
      ref: `REF-${idx}`,
      tender_number: `TEN-${idx}`,
      url: `https://example.gov.in/${idx}`,
      first_seen_at: "2026-12-21T09:00:00+05:30",
      corrigenda_count: 0,
    }));
    bulkDocs.push({
      id: "t-may-1",
      title: "Supply of Solar Plant Maintenance Support",
      authority: "MSEDCL",
      state: "Maharashtra",
      category: "Works",
      ehm_category: "Sustainability & ESG",
      type: "works",
      value: 4_000_000,
      emd: null,
      fee: null,
      published_at: "2026-12-20T09:00:00+05:30",
      closing_at: "2027-01-18T17:00:00+05:30",
      status: "active",
      source: "msedcl_tenders",
      ref: "MSEDCL-1",
      tender_number: "MSEDCL-1",
      url: "https://example.gov.in/msedcl",
      first_seen_at: "2026-12-21T09:00:00+05:30",
      corrigenda_count: 0,
    });

    // Default For Today mode -> filters MUST_FILE and caps at FOR_TODAY_LIMIT (20)
    const todayRes = computeForYouMatches(bulkDocs, DEFAULT_EHM_PROFILE, {
      viewMode: "for_today",
      tierFilter: "MUST_FILE",
      nowMs,
    });
    expect(todayRes.filteredOpen.length).toBeGreaterThan(FOR_TODAY_LIMIT);
    expect(todayRes.visibleOpen.length).toBe(FOR_TODAY_LIMIT);
    expect(todayRes.visibleOpen.every((x) => x.deep.recommendation_tier === "MUST_FILE")).toBe(true);
    for (let i = 1; i < todayRes.visibleOpen.length; i++) {
      expect(todayRes.visibleOpen[i - 1].deep.fit_score).toBeGreaterThanOrEqual(todayRes.visibleOpen[i].deep.fit_score);
    }

    // All mode -> removes Top-20 cap
    const allRes = computeForYouMatches(bulkDocs, DEFAULT_EHM_PROFILE, {
      viewMode: "all",
      tierFilter: "ALL",
      nowMs,
    });
    expect(allRes.visibleOpen.length).toBe(bulkDocs.length);

    // Filter by Category, Source / Portal, and State / Region
    const filteredSourceState = computeForYouMatches(bulkDocs, DEFAULT_EHM_PROFILE, {
      viewMode: "all",
      selectedVertical: "Sustainability & ESG",
      selectedSource: "gem_browser",
      selectedState: "Gujarat",
      tierFilter: "ALL",
      nowMs,
    });
    expect(filteredSourceState.visibleOpen.length).toBeGreaterThan(0);
    expect(
      filteredSourceState.visibleOpen.every(
        (x) => x.vertical === "Sustainability & ESG" && x.doc.source === "gem_browser" && x.stateLabel === "Gujarat",
      ),
    ).toBe(true);

    // Filter by Match Tier
    const tierOnlyRes = computeForYouMatches(bulkDocs, DEFAULT_EHM_PROFILE, {
      viewMode: "all",
      selectedSource: "msedcl_tenders",
      tierFilter: "ALL",
      nowMs,
    });
    expect(tierOnlyRes.visibleOpen.map((x) => x.doc.id)).toEqual(["t-may-1"]);

    // Render controls UI and verify 4 dropdowns + For Today / All toggle without vertical pills
    const controlsHtml = renderToStaticMarkup(
      createElement(ForYouControls, {
        viewMode: "for_today",
        selectedVertical: "Sustainability & ESG",
        tierFilter: "MUST_FILE",
        selectedSource: "ALL",
        selectedState: "ALL",
        mustThreshold: 80,
        mayThreshold: 60,
        totalOpenCount: todayRes.openAll.length,
        filteredTotalCount: todayRes.filteredOpen.length,
        visibleCount: todayRes.visibleOpen.length,
        options: todayRes.options,
        onSelectMode: () => {},
        onChangeVertical: () => {},
        onChangeTier: () => {},
        onChangeSource: () => {},
        onChangeState: () => {},
        onReset: () => {},
        onViewAll: () => {},
      }),
    );
    expect(controlsHtml).toContain("For Today");
    expect(controlsHtml).toContain(`All (${todayRes.openAll.length})`);
    expect(controlsHtml).toContain("View all matches →");
    expect(controlsHtml).toContain('aria-label="Category / Vertical"');
    expect(controlsHtml).toContain('aria-label="Match Tier"');
    expect(controlsHtml).toContain('aria-label="Source / Portal"');
    expect(controlsHtml).toContain('aria-label="State / Region"');
    expect(controlsHtml).toContain("GeM BidPlus");
    expect(controlsHtml).toContain("Gujarat");
    expect(controlsHtml).toContain(">Reset<");
    expect(controlsHtml).not.toContain('aria-label="Filter by service vertical"');

    // Verify strict A-Z alphabetical order of Category, Source, and State options
    expect(todayRes.options.sources.map((s) => s.label)).toEqual(["GeM BidPlus", "MSEDCL", "NIUA"]);
    expect(todayRes.options.states.map((s) => s.name)).toEqual(["Gujarat", "Maharashtra", "Uttar Pradesh"]);

    const catSelectMatch = controlsHtml.match(/aria-label="Category \/ Vertical"[^>]*>([\s\S]*?)<\/select>/);
    const catLabels = Array.from((catSelectMatch?.[1] ?? "").matchAll(/<option[^>]*>([^<]+)<\/option>/g))
      .map((m) => m[1].replace(/&amp;/g, "&").replace(/\s*\(\d+\)$/, ""));
    expect(catLabels).toEqual([
      "All Categories",
      "Climate Risk & AI/GIS",
      "General / Other",
      "Geophysical & Hydrogeological Survey",
      "Sustainability & ESG",
      "Training & Capacity Building",
      "Urban Planning & Infrastructure",
      "Water & Environmental Management",
    ]);
  });

  it("enforces whole-word boundary matching (tiles never matches tires or textiles), AND/OR chips, and / -> /for-you redirect", async () => {
    const { buildIndex, searchHits } = await import("../lib/search");
    const { runQuery } = await import("../lib/query");
    const { filtersFromSearchParams } = await import("../lib/filters");

    const precisionDocs: TenderDoc[] = [
      {
        ...sampleDocs[0],
        id: "tile-a",
        title: "Supply and Laying of Ceramic Wall Tiles with Flooring",
        description: "Ceramic glazed tile and flooring specification",
        tender_number: "TILE-100",
        ref: "REF-TILE-100",
      },
      {
        ...sampleDocs[0],
        id: "tile-b",
        title: "Providing Vitrified Floor Tile in Office Complex",
        description: "Vitrified tile work",
        tender_number: "TILE-200",
        ref: "REF-TILE-200",
      },
      {
        ...sampleDocs[0],
        id: "tire-bad",
        title: "Purchase of Tires and Tubes for Trucks",
        description: "Heavy vehicle tire replacement",
        tender_number: "TIRE-300",
        ref: "REF-TIRE-300",
      },
      {
        ...sampleDocs[0],
        id: "textile-bad",
        title: "Procurement of Textile Uniforms",
        description: "Cotton textiles bulk supply",
        tender_number: "TEX-400",
        ref: "REF-TEX-400",
      },
    ];

    const idx = buildIndex(precisionDocs);
    const byId = new Map(precisionDocs.map((d) => [d.id, d]));

    const tilesHits = searchHits(idx, byId, "tiles", "AND").map((h) => h.doc.id);
    expect(tilesHits).toContain("tile-a");
    expect(tilesHits).toContain("tile-b");
    expect(tilesHits).not.toContain("tire-bad");
    expect(tilesHits).not.toContain("textile-bad");

    // Non-existent query returns 0 without fallback padding
    const noneRes = runQuery(
      precisionDocs,
      filtersFromSearchParams(new URLSearchParams("q=xyznonexistent")),
      { index: idx, byId },
    );
    expect(noneRes.docs).toEqual([]);
    expect(noneRes.relaxed).toBe(false);

    // Multi-keyword chips in AND vs OR modes
    const andRes = runQuery(
      precisionDocs,
      filtersFromSearchParams(new URLSearchParams("kw=tile,flooring")),
      { index: idx, byId },
    );
    expect(andRes.docs.map((d) => d.id)).toEqual(["tile-a"]);

    const orRes = runQuery(
      precisionDocs,
      filtersFromSearchParams(new URLSearchParams("kw=tile,tires&op=or")),
      { index: idx, byId },
    );
    expect(orRes.docs.map((d) => d.id).sort()).toEqual(["tile-a", "tile-b", "tire-bad"]);

    // ForYou keyword search respects strict word-boundary AND/OR
    const fyRes = computeForYouMatches(precisionDocs, DEFAULT_EHM_PROFILE, {
      keywordChips: ["tile", "flooring"],
      matchOp: "AND",
      viewMode: "all",
      tierFilter: "ALL",
      autoHideExpired: false,
    });
    expect(fyRes.visibleOpen.map((x) => x.doc.id)).toEqual(["tile-a"]);

    // Legacy Home briefing never renders on /
    const rootHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/"] }, createElement(App)),
    );
    expect(rootHtml).not.toContain("Today’s briefing");
    expect(rootHtml).not.toContain("04 Oct 2026");

    // App shell renders + Add keyword button and chip bar when kw is active
    const chipAppHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/discover?kw=tile,flooring&op=or"] }, createElement(App)),
    );
    expect(chipAppHtml).toContain('data-testid="add-keyword-btn"');
    expect(chipAppHtml).toContain('data-testid="keyword-chips-bar"');
    expect(chipAppHtml).toContain("Match Any (OR)");

    // Three-tier search: "developing a pipeline", "STP" <-> "Sewage Treatment Plant", SIDBI REOI decomposition, and no glue-word highlights
    const { buildHighlightRegex, decomposeQuery } = await import("../lib/search");
    const devPipeDocs: TenderDoc[] = [
      {
        ...sampleDocs[0],
        id: "dev-1",
        title: "Developing a Data Pipeline for Basin Runoff",
        description: "End-to-end pipeline engineering",
      },
      {
        ...sampleDocs[0],
        id: "stp-1",
        title: "Construction of 15 MLD Sewage Treatment Plant with O&M",
        description: "Municipal sewerage infrastructure",
      },
      {
        ...sampleDocs[0],
        id: "sidbi-1",
        title: "Technical Assistance Programme on Climate Adaptation Investments",
        authority: "Small Industries Development Bank of India",
      },
    ];
    const devIdx = buildIndex(devPipeDocs);
    const devById = new Map(devPipeDocs.map((d) => [d.id, d]));

    expect(searchHits(devIdx, devById, "developing a pipeline", "AND").map((h) => h.doc.id)).toEqual(["dev-1"]);
    expect(searchHits(devIdx, devById, "STP", "AND").map((h) => h.doc.id)).toEqual(["stp-1"]);
    expect(searchHits(devIdx, devById, "Operation and Maintenance", "AND").map((h) => h.doc.id)).toEqual(["stp-1"]);

    const hlRx = buildHighlightRegex([], "developing a pipeline");
    expect(hlRx).not.toBeNull();
    expect("Developing".match(hlRx!)).toBeTruthy();
    expect("a".match(hlRx!)).toBeNull();

    const sidbiDecomp = decomposeQuery(
      "Request for Expressions of Interest (REOI) Selection of Consultants for Technical Assistance Programme on Climate Adaptation Investments by Small Industries Development Bank of India (SIDBI)",
    );
    expect(sidbiDecomp.tier).toBe("long");
    expect(sidbiDecomp.chips.map((c) => c.label)).toContain("SIDBI");
    expect(searchHits(devIdx, devById, sidbiDecomp.normalized, "AND").map((h) => h.doc.id)).toEqual(["sidbi-1"]);

    // FilterBar exposes explicit Open Only vs Include Closed toggle
    const filterHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/discover"] },
        createElement(FilterBar, {
          filters: { keywords: "" },
          onChange: () => {},
          onResetAll: () => {},
        }),
      ),
    );
    expect(filterHtml).toContain('data-testid="open-closed-toggle"');
    expect(filterHtml).toContain("Open Only");
    expect(filterHtml).toContain("Include Closed");
  });
});
