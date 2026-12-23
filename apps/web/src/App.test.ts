import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarNav } from "./App";
import {
  DEFAULT_EHM_PROFILE,
  EHM_DEFAULT_KEYWORDS,
  PROFILE_LS_KEY,
  PROFILES_BUNDLE_LS_KEY,
  getSavedIds,
  getWorkspace,
  isTenderSaved,
  resetProfileToDefaults,
  saveProfilePersistence,
  setActiveCompanyProfile,
  toggleSaved,
} from "./lib/store";
import {
  CompanyProfileGrid,
  ProfileFields,
  StarredTendersTab,
  parseKeywordInput,
} from "./pages/Profile";
import Settings from "./pages/Settings";
import LockScreen from "./components/LockScreen";

describe("Sidebar navigation & EHM profile persistence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the exact 7 sidebar navigation items (without Compare) and keeps Settings strictly to sync & AI preferences", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/discover"] },
        createElement(SidebarNav),
      ),
    );

    const labels = Array.from(html.matchAll(/<a [^>]*>(.*?)<\/a>/g)).map((m) =>
      m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    );
    expect(labels.some((l) => l.includes("Discover"))).toBe(true);
    expect(labels.some((l) => l.includes("For You"))).toBe(true);
    expect(labels.some((l) => l.includes("Closing Soon"))).toBe(true);
    expect(labels.some((l) => l.includes("Saved"))).toBe(true);
    expect(labels.some((l) => l.includes("Profile"))).toBe(true);
    expect(labels.some((l) => l.includes("Sources"))).toBe(true);
    expect(labels.some((l) => l.includes("Settings"))).toBe(true);
    expect(labels).toHaveLength(7);
    expect(html).not.toContain(">Compare<");
    expect(html).not.toContain(">Changed<");
    expect(html).not.toContain(">New Today<");

    const settingsPageHtml = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/settings"] }, createElement(Settings)),
    );
    expect(settingsPageHtml).toContain("Daily Sync Preferences");
    expect(settingsPageHtml).toContain("AI Analyzer Mode");
    expect(settingsPageHtml).not.toContain("Relevance Score Thresholds");
    expect(settingsPageHtml).not.toContain("Edit EHM capability pillars");
    expect(settingsPageHtml).not.toContain("Target keyword tags");
  });

  it("persists edited EHM profile keywords to localStorage fallback when API is offline and syncs when /api/profile is online", async () => {
    const storeMap = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => storeMap.set(k, v),
        removeItem: (k: string) => storeMap.delete(k),
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const updated = {
      ...DEFAULT_EHM_PROFILE,
      verticals_and_keywords: {
        verticals: DEFAULT_EHM_PROFILE.verticals_and_keywords!.verticals,
        keywords: ["climate", "urban flood", "GIS"],
      },
      pastProjectKeywords: ["climate", "urban flood", "GIS"],
    };

    const offlineRes = await saveProfilePersistence(updated);
    expect(offlineRes.ok).toBe(true);
    expect(offlineRes.syncedToServer).toBe(false);
    const savedLocal = JSON.parse(storeMap.get(PROFILE_LS_KEY)!);
    expect(savedLocal.pastProjectKeywords).toContain("urban flood");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    const onlineRes = await saveProfilePersistence(updated);
    expect(onlineRes.ok).toBe(true);
    expect(onlineRes.syncedToServer).toBe(true);

    // Reset clears localStorage override first and restores all 17 core EHM keywords
    const removeSpy = vi.spyOn(window.localStorage, "removeItem");
    const resetRes = await resetProfileToDefaults();
    expect(removeSpy).toHaveBeenCalledWith(PROFILE_LS_KEY);
    expect(resetRes.profile.companyName).toBe("EHM Consultancy Private Limited");
    expect(resetRes.profile.pastProjectKeywords).toEqual(EHM_DEFAULT_KEYWORDS);
    expect(storeMap.has(PROFILES_BUNDLE_LS_KEY)).toBe(true);

    // Multi-company profile creation & switching + Starred tender store sync
    const secondCompany = {
      ...DEFAULT_EHM_PROFILE,
      id: "climagro-analytics",
      companyName: "ClimAgro Analytics",
      verticals_and_keywords: { verticals: ["Climate Risk & AI/GIS"], keywords: ["agriculture", "satellite"] },
      pastProjectKeywords: ["agriculture", "satellite"],
      must_file_threshold: 75,
      may_file_threshold: 55,
    };
    await saveProfilePersistence(secondCompany, true);
    expect(getWorkspace().activeProfileId).toBe("climagro-analytics");
    await setActiveCompanyProfile(DEFAULT_EHM_PROFILE.id!);
    expect(getWorkspace().activeProfileId).toBe(DEFAULT_EHM_PROFILE.id);

    expect(isTenderSaved(getWorkspace(), "t-star-1")).toBe(false);
    expect(toggleSaved("t-star-1")).toBe(true);
    expect(getSavedIds(getWorkspace())).toContain("t-star-1");
    expect(toggleSaved("t-star-1")).toBe(false);
  });

  it("renders CompanyProfileGrid, Relevance Score Thresholds inside ProfileFields, and StarredTendersTab", () => {
    expect(
      parseKeywordInput("Sewage Treatment Plant, Biodiversity Assessment; Solar Plant, solar plant"),
    ).toEqual(["Sewage Treatment Plant", "Biodiversity Assessment", "Solar Plant"]);

    const gridHtml = renderToStaticMarkup(
      createElement(CompanyProfileGrid, {
        profiles: [
          DEFAULT_EHM_PROFILE,
          { ...DEFAULT_EHM_PROFILE, id: "climagro", companyName: "ClimAgro Analytics", must_file_threshold: 75 },
        ],
        activeProfileId: DEFAULT_EHM_PROFILE.id!,
        starredCount: 3,
        onOpenProfile: () => {},
        onSetActive: () => {},
        onOpenCreateModal: () => {},
      }),
    );
    expect(gridHtml).toContain("EHM Consultancy Private Limited");
    expect(gridHtml).toContain("ClimAgro Analytics");
    expect(gridHtml).toContain("Active Profile");
    expect(gridHtml).toContain("Add New Company Profile");
    expect(gridHtml).toContain("3 starred");

    const fieldsHtml = renderToStaticMarkup(createElement(ProfileFields));
    expect(fieldsHtml).toContain("Relevance Score Thresholds");
    expect(fieldsHtml).toContain("Sewage Treatment Plant");
    expect(fieldsHtml).toContain("Suggested EHM Keywords");
    expect(fieldsHtml).toContain("CSJMU Kanpur");

    const emptyStarredHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/profile"] },
        createElement(StarredTendersTab, { profile: DEFAULT_EHM_PROFILE }),
      ),
    );
    expect(emptyStarredHtml).toContain("No starred tenders yet");
    expect(emptyStarredHtml).toContain("Export Excel (.xlsx)");
  });

  it("renders TenderIntellio password LockScreen with input, visibility toggle, and inline error", () => {
    const html = renderToStaticMarkup(
      createElement(LockScreen, { initialError: "Incorrect password. Please try again." }),
    );
    expect(html).toContain("TenderIntellio");
    expect(html).toContain("This workspace is password protected. Enter access password to continue.");
    expect(html).toContain('data-testid="lock-password-input"');
    expect(html).toContain('data-testid="toggle-password-visibility"');
    expect(html).toContain("Incorrect password. Please try again.");
    expect(html).toContain("Unlock Workspace");
  });
});
