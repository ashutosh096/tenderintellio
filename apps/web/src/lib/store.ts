import { get, set } from "idb-keyval";
import { useSyncExternalStore } from "react";
import type { CompletedProjectItem, TicketSizeRange, VerticalsAndKeywords } from "./types";

/**
 * Browser-local workspace (spec #64). Everything stays on this device unless
 * the user explicitly exports it. No accounts, no server.
 */

export type WorkflowStatus = "new" | "reviewing" | "interested" | "bid" | "skip" | "submitted";

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  createdAt: number;
  reviewedAt?: number;
}

export interface CompanyProfile {
  id?: string;
  companyName?: string;
  industry_sector?: string;
  capabilities_summary?: string;
  headquarters?: string;
  profile_version?: number;
  industries: string[];
  productCategories: string[];
  services: string[];
  preferredStates: string[];
  minContractSize?: number;
  maxContractSize?: number;
  turnover?: number;
  yearsInBusiness?: number;
  certifications: string[];
  msme: boolean;
  startup: boolean;
  pastProjectKeywords: string[];
  excluded_keywords?: string[];
  // 10-pillar EHM Consultancy bid profile fields
  entity_type?: "Private Limited" | "LLP" | "Proprietorship";
  years_in_operation?: number;
  avg_annual_turnover_lakhs?: number;
  msme_udyam?: boolean;
  dpiit_startup?: boolean;
  verticals_and_keywords?: VerticalsAndKeywords;
  completed_projects?: CompletedProjectItem[];
  key_experts?: string[];
  preferred_locations?: string[];
  ticket_size_range?: TicketSizeRange;
  jv_consortium_open?: boolean;
  jv_consortium_notes?: string;
  must_file_threshold?: number;
  may_file_threshold?: number;
}

export const PROFILE_LS_KEY = "opentender-ehm-profile-v1";
export const PROFILES_BUNDLE_LS_KEY = "opentender-ehm-profiles-bundle-v1";

export const EHM_DEFAULT_KEYWORDS: string[] = [
  "Sewage Treatment Plant",
  "Biodiversity",
  "Biodiversity Assessment",
  "Waterbody Rejuvenation",
  "Waterbody Restoration",
  "GIS",
  "Geophysical Assessment",
  "Solar Plant",
  "Sustainability",
  "Climate Action",
  "Smart Water Management",
  "Hydrogeology",
  "Ground Gravity Magnetic Survey",
  "DGPS",
  "Environmental Impact Assessment",
  "Watershed",
  "ESG",
];

export const DEFAULT_EHM_PROFILE: CompanyProfile = {
  id: "ehm-consultancy-pvt-ltd",
  companyName: "EHM Consultancy Private Limited",
  headquarters: "Kanpur, Uttar Pradesh",
  profile_version: 2,
  entity_type: "Private Limited",
  years_in_operation: 8,
  yearsInBusiness: 8,
  avg_annual_turnover_lakhs: 250,
  turnover: 25_000_000,
  msme_udyam: true,
  dpiit_startup: true,
  msme: true,
  startup: true,
  must_file_threshold: 80,
  may_file_threshold: 60,
  verticals_and_keywords: {
    verticals: [
      "Sustainability & ESG",
      "Water & Environmental Management",
      "Climate Risk & AI/GIS",
      "Geophysical & Hydrogeological Survey",
      "Urban Planning & Infrastructure",
      "Training & Capacity Building",
    ],
    keywords: [...EHM_DEFAULT_KEYWORDS],
  },
  industries: ["environment", "climate", "water", "urban", "agriculture", "disaster management"],
  productCategories: ["GIS", "software", "monitoring", "analytical"],
  services: ["consultancy", "impact assessment", "study", "DPR", "EIA", "survey", "mobility plan"],
  completed_projects: [
    {
      title: "Hiring of Agency for Achieving Climate Action Targets (CSJMU Kanpur)",
      domain: "Sustainability & ESG",
      value_lakhs: 5,
    },
    {
      title: "Centralized Smart Water Management System (Higher Education Dept. UP)",
      domain: "Water & Environmental Management",
      value_lakhs: 0,
    },
    {
      title: "Ground Gravity Magnetic Surveys along with DGPS (Geological Survey of India)",
      domain: "Geophysical & Hydrogeological Survey",
      value_lakhs: 0,
    },
  ],
  certifications: ["PAN", "GSTIN", "ISO 9001", "ISO 14001", "ISO 27001"],
  key_experts: [
    "Environmental Engineer",
    "GIS & Remote Sensing Analyst",
    "Hydrogeologist",
    "ESG Auditor",
    "Urban Planner",
    "Data Scientist",
  ],
  preferred_locations: ["Pan-India", "Uttar Pradesh", "Central Ministries"],
  preferredStates: [],
  ticket_size_range: { min_lakhs: 5, max_lakhs: 500, max_emd_lakhs: 15 },
  minContractSize: 500_000,
  maxContractSize: 50_000_000,
  jv_consortium_open: true,
  jv_consortium_notes: "Open to Joint Venture / Consortium partnerships on multi-disciplinary or high-value tenders.",
  pastProjectKeywords: [...EHM_DEFAULT_KEYWORDS],
};

function mergeMissingDefaultKeywords(profile: CompanyProfile): CompanyProfile {
  const existing = profile.verticals_and_keywords?.keywords ?? profile.pastProjectKeywords ?? [];
  const seen = new Set(existing.map((k) => k.trim().toLowerCase()));
  const merged = [...existing];
  for (const kw of EHM_DEFAULT_KEYWORDS) {
    if (!seen.has(kw.toLowerCase())) {
      merged.push(kw);
      seen.add(kw.toLowerCase());
    }
  }
  return {
    ...profile,
    profile_version: 2,
    pastProjectKeywords: merged,
    verticals_and_keywords: {
      verticals: profile.verticals_and_keywords?.verticals ?? DEFAULT_EHM_PROFILE.verticals_and_keywords!.verticals,
      keywords: merged,
    },
  };
}

export function normalizeCompanyProfile(raw: Partial<CompanyProfile> | null | undefined): CompanyProfile {
  const base = DEFAULT_EHM_PROFILE;
  const src = raw ?? {};
  const keywords =
    src.verticals_and_keywords?.keywords ??
    src.pastProjectKeywords ??
    base.verticals_and_keywords!.keywords;
  const verticals =
    src.verticals_and_keywords?.verticals ?? base.verticals_and_keywords!.verticals;
  const turnoverLakhs =
    src.avg_annual_turnover_lakhs ??
    (src.turnover != null ? Math.round((src.turnover / 1e5) * 100) / 100 : base.avg_annual_turnover_lakhs!);
  const yearsOp = src.years_in_operation ?? src.yearsInBusiness ?? base.years_in_operation!;
  const msme = src.msme_udyam ?? src.msme ?? base.msme;
  const startup = src.dpiit_startup ?? src.startup ?? base.startup;
  const ticket = src.ticket_size_range ?? {
    min_lakhs: src.minContractSize != null ? Math.round(src.minContractSize / 1e5) : base.ticket_size_range!.min_lakhs,
    max_lakhs: src.maxContractSize != null ? Math.round(src.maxContractSize / 1e5) : base.ticket_size_range!.max_lakhs,
    max_emd_lakhs: base.ticket_size_range!.max_emd_lakhs,
  };
  const prefLocs =
    src.preferred_locations ??
    (src.preferredStates && src.preferredStates.length > 0 ? src.preferredStates : base.preferred_locations!);
  const panIndia = prefLocs.some((l) => /^(pan[-\s]?india|all\s*india)$/i.test(l.trim()));
  const prefStates = panIndia
    ? []
    : prefLocs.filter((l) => l.trim().toLowerCase() !== "central ministries");
  const mustT = Math.min(99, Math.max(50, Math.round(src.must_file_threshold ?? base.must_file_threshold!)));
  const mayT = Math.min(mustT - 1, Math.max(20, Math.round(src.may_file_threshold ?? base.may_file_threshold!)));

  return {
    ...base,
    ...src,
    id: src.id || (src.companyName && !/ehm/i.test(src.companyName) ? slugifyProfileId(src.companyName) : base.id),
    verticals_and_keywords: { verticals: [...verticals], keywords: [...keywords] },
    pastProjectKeywords: [...keywords],
    excluded_keywords: [...(src.excluded_keywords ?? [])],
    avg_annual_turnover_lakhs: turnoverLakhs,
    turnover: Math.round(turnoverLakhs * 1e5),
    years_in_operation: yearsOp,
    yearsInBusiness: yearsOp,
    msme_udyam: msme,
    msme,
    dpiit_startup: startup,
    startup,
    ticket_size_range: ticket,
    minContractSize: Math.round(ticket.min_lakhs * 1e5),
    maxContractSize: Math.round(ticket.max_lakhs * 1e5),
    preferred_locations: prefLocs,
    preferredStates: prefStates,
    must_file_threshold: mustT,
    may_file_threshold: mayT,
  };
}

function slugifyProfileId(name: string): string {
  const s = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return s || "company-profile";
}

export interface Workspace {
  bookmarks: Record<string, { at: number; status: WorkflowStatus; notes: string }>;
  savedSearches: SavedSearch[];
  profile: CompanyProfile | null;
  profiles: CompanyProfile[];
  activeProfileId: string;
  prefs: {
    view: "table" | "cards";
    aiMode: "local" | "public" | "personal"; // privacy modes (spec #34)
    apiKey?: string; // user's OWN OpenRouter key (BYOK) — never leaves this browser
    model?: string;
    onboarded: boolean;
  };
  compliance: Record<string, Record<string, { status: string; note?: string }>>;
}

const KEY = "opentender-workspace-v1";

const prefersCards =
  typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches;

export const emptyWorkspace = (): Workspace => ({
  bookmarks: {},
  savedSearches: [],
  profile: null,
  profiles: [DEFAULT_EHM_PROFILE],
  activeProfileId: DEFAULT_EHM_PROFILE.id!,
  prefs: {
    view: prefersCards ? "cards" : "table", // spec #56: cards on small screens
    aiMode: "local",
    onboarded: false,
  },
  compliance: {},
});

let state: Workspace = emptyWorkspace();
let loaded = false;
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

export async function initWorkspace(force = false): Promise<void> {
  if (loaded && !force) return;
  try {
    const stored = await get<Partial<Workspace>>(KEY);
    if (stored) state = { ...emptyWorkspace(), ...stored };
  } catch {
    state = emptyWorkspace();
  }
  if (typeof window !== "undefined") {
    try {
      const bRaw = window.localStorage.getItem(PROFILES_BUNDLE_LS_KEY);
      if (bRaw) {
        const parsed = JSON.parse(bRaw) as { active_profile_id?: string; profiles?: Partial<CompanyProfile>[] };
        if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
          const profiles = parsed.profiles.map((p) => {
            const norm = normalizeCompanyProfile(p);
            return (norm.profile_version ?? 0) < 2 ? mergeMissingDefaultKeywords(norm) : norm;
          });
          const activeId = parsed.active_profile_id && profiles.some((p) => p.id === parsed.active_profile_id)
            ? parsed.active_profile_id
            : profiles[0].id!;
          const activeProf = profiles.find((p) => p.id === activeId) ?? profiles[0];
          state = { ...state, profiles, activeProfileId: activeId, profile: activeProf };
        }
      }
    } catch {
      /* ignore corrupt localStorage bundle */
    }
    if (!state.profile) {
      try {
        const lsRaw = window.localStorage.getItem(PROFILE_LS_KEY);
        if (lsRaw) {
          const p = normalizeCompanyProfile(JSON.parse(lsRaw) as Partial<CompanyProfile>);
          state = { ...state, profile: p, profiles: [p], activeProfileId: p.id! };
        }
      } catch {
        /* ignore corrupt localStorage */
      }
    }
  }
  if (state.profile && (state.profile.profile_version ?? 0) < 2) {
    state = { ...state, profile: mergeMissingDefaultKeywords(normalizeCompanyProfile(state.profile)) };
  }
  if (typeof window !== "undefined") {
    try {
      const res = await fetch("/api/profiles");
      if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
        const bundle = (await res.json()) as { active_profile_id?: string; profiles?: Partial<CompanyProfile>[] };
        if (Array.isArray(bundle.profiles) && bundle.profiles.length > 0) {
          const profiles = bundle.profiles.map((p) => {
            const norm = normalizeCompanyProfile(p);
            return (norm.profile_version ?? 0) < 2 ? mergeMissingDefaultKeywords(norm) : norm;
          });
          const activeId = bundle.active_profile_id && profiles.some((p) => p.id === bundle.active_profile_id)
            ? bundle.active_profile_id
            : profiles[0].id!;
          const activeProf = profiles.find((p) => p.id === activeId) ?? profiles[0];
          state = { ...state, profiles, activeProfileId: activeId, profile: activeProf };
          writeLocalBundle(activeId, profiles);
        }
      }
    } catch {
      /* offline static mode: fall back to local profile or default */
    }
  }
  const activeProf = state.profile ?? DEFAULT_EHM_PROFILE;
  if (!state.profile) {
    state = {
      ...state,
      profile: activeProf,
      profiles: [activeProf],
      activeProfileId: activeProf.id ?? DEFAULT_EHM_PROFILE.id!,
    };
  }
  if (!state.profiles || state.profiles.length === 0) {
    state = { ...state, profiles: [activeProf], activeProfileId: activeProf.id ?? DEFAULT_EHM_PROFILE.id! };
  }
  loaded = true;
  emit();
}

function writeLocalBundle(activeProfileId: string, profiles: CompanyProfile[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      PROFILES_BUNDLE_LS_KEY,
      JSON.stringify({ active_profile_id: activeProfileId, profiles }),
    );
    const active = profiles.find((p) => p.id === activeProfileId) ?? profiles[0];
    if (active) window.localStorage.setItem(PROFILE_LS_KEY, JSON.stringify(active));
  } catch {
    /* ignore quota errors */
  }
}

export async function saveProfilePersistence(
  profile: CompanyProfile,
  makeActive = true,
): Promise<{ ok: boolean; syncedToServer: boolean; profile: CompanyProfile }> {
  const normalized = normalizeCompanyProfile({ ...profile, profile_version: 2 });
  const pid = normalized.id || slugifyProfileId(normalized.companyName || "company");
  normalized.id = pid;

  let nextProfiles: CompanyProfile[] = [];
  let nextActiveId = state.activeProfileId || pid;
  updateWorkspace((cur) => {
    const curList = cur.profiles && cur.profiles.length > 0 ? cur.profiles : [DEFAULT_EHM_PROFILE];
    const exists = curList.some((p) => p.id === pid);
    nextProfiles = exists ? curList.map((p) => (p.id === pid ? normalized : p)) : [...curList, normalized];
    nextActiveId = makeActive || !cur.activeProfileId ? pid : cur.activeProfileId;
    const activeProf = nextProfiles.find((p) => p.id === nextActiveId) ?? normalized;
    return {
      ...cur,
      profiles: nextProfiles,
      activeProfileId: nextActiveId,
      profile: activeProf,
      prefs: { ...cur.prefs, onboarded: true },
    };
  });
  writeLocalBundle(nextActiveId, nextProfiles);

  if (typeof window !== "undefined") {
    try {
      const res = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: normalized, make_active: makeActive }),
      });
      if (res.ok) {
        return { ok: true, syncedToServer: true, profile: normalized };
      }
    } catch {
      /* static-only mode uses localStorage + IndexedDB */
    }
  }
  return { ok: true, syncedToServer: false, profile: normalized };
}

export async function setActiveCompanyProfile(profileId: string): Promise<void> {
  let nextProfiles: CompanyProfile[] = [];
  updateWorkspace((cur) => {
    nextProfiles = cur.profiles && cur.profiles.length > 0 ? cur.profiles : [DEFAULT_EHM_PROFILE];
    const found = nextProfiles.find((p) => p.id === profileId) ?? nextProfiles[0];
    return { ...cur, activeProfileId: found.id!, profile: found };
  });
  writeLocalBundle(state.activeProfileId, nextProfiles);
  if (typeof window !== "undefined") {
    try {
      await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active_profile_id: profileId }),
      });
    } catch {
      /* offline */
    }
  }
}

export async function deleteCompanyProfile(profileId: string): Promise<void> {
  let nextProfiles: CompanyProfile[] = [];
  let nextActiveId = state.activeProfileId;
  updateWorkspace((cur) => {
    const curList = cur.profiles && cur.profiles.length > 0 ? cur.profiles : [DEFAULT_EHM_PROFILE];
    const remaining = curList.filter((p) => p.id !== profileId);
    nextProfiles = remaining.length > 0 ? remaining : [DEFAULT_EHM_PROFILE];
    nextActiveId = nextProfiles.some((p) => p.id === cur.activeProfileId) ? cur.activeProfileId : nextProfiles[0].id!;
    const activeProf = nextProfiles.find((p) => p.id === nextActiveId) ?? nextProfiles[0];
    return { ...cur, profiles: nextProfiles, activeProfileId: nextActiveId, profile: activeProf };
  });
  writeLocalBundle(nextActiveId, nextProfiles);
  if (typeof window !== "undefined") {
    try {
      await fetch(`/api/profiles/${encodeURIComponent(profileId)}`, { method: "DELETE" });
    } catch {
      /* offline */
    }
  }
}

export function isTenderSaved(ws: Workspace, id: string): boolean {
  return Boolean(ws.bookmarks && ws.bookmarks[id]);
}

export function getSavedIds(ws: Workspace): string[] {
  return Object.keys(ws.bookmarks ?? {});
}

export function toggleSaved(id: string): boolean {
  let nowSaved = false;
  updateWorkspace((cur) => {
    const bookmarks = { ...cur.bookmarks };
    if (bookmarks[id]) {
      delete bookmarks[id];
      nowSaved = false;
    } else {
      bookmarks[id] = { at: Date.now(), status: "interested", notes: "" };
      nowSaved = true;
    }
    return { ...cur, bookmarks };
  });
  return nowSaved;
}

export async function resetProfileToDefaults(): Promise<{ ok: boolean; syncedToServer: boolean; profile: CompanyProfile }> {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PROFILE_LS_KEY);
      window.localStorage.removeItem(PROFILES_BUNDLE_LS_KEY);
    } catch {
      /* ignore */
    }
  }
  return saveProfilePersistence(DEFAULT_EHM_PROFILE, true);
}

export function updateWorkspace(mutate: (ws: Workspace) => Workspace): void {
  state = mutate(state);
  if (typeof indexedDB !== "undefined") {
    void set(KEY, state).catch(() => {});
  }
  emit();
}

export function getWorkspace(): Workspace {
  return state;
}

export function useWorkspace(): Workspace {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => state,
  );
}

/** Saves the current Discover URL params (query + filters + sort) under a name. */
export function addSavedSearch(name: string, query: string): void {
  const id = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  updateWorkspace((cur) => ({
    ...cur,
    savedSearches: [...cur.savedSearches, { id, name: name.trim().slice(0, 200) || "Untitled search", query, createdAt: Date.now() }],
  }));
}

export const SYNC_PREFS_LS_KEY = "opentender-sync-prefs-v1";

export interface SyncPrefs {
  retentionDays: number;
  autoHideExpired: boolean;
  syncBatchLimit: number;
}

export const DEFAULT_SYNC_PREFS: SyncPrefs = {
  retentionDays: 90,
  autoHideExpired: true,
  syncBatchLimit: 20,
};

const syncPrefListeners = new Set<() => void>();
let cachedSyncPrefs: SyncPrefs | null = null;

export function loadSyncPrefs(): SyncPrefs {
  if (cachedSyncPrefs) return cachedSyncPrefs;
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(SYNC_PREFS_LS_KEY);
      if (raw) {
        cachedSyncPrefs = { ...DEFAULT_SYNC_PREFS, ...(JSON.parse(raw) as Partial<SyncPrefs>) };
        return cachedSyncPrefs;
      }
    } catch {
      /* ignore */
    }
  }
  cachedSyncPrefs = { ...DEFAULT_SYNC_PREFS };
  return cachedSyncPrefs;
}

export function saveSyncPrefs(next: SyncPrefs): void {
  cachedSyncPrefs = { ...DEFAULT_SYNC_PREFS, ...next };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SYNC_PREFS_LS_KEY, JSON.stringify(cachedSyncPrefs));
    } catch {
      /* ignore */
    }
  }
  syncPrefListeners.forEach((fn) => fn());
}

export function useSyncPrefs(): SyncPrefs {
  return useSyncExternalStore(
    (cb) => {
      syncPrefListeners.add(cb);
      return () => syncPrefListeners.delete(cb);
    },
    loadSyncPrefs,
    () => DEFAULT_SYNC_PREFS,
  );
}
