/** Dynamic Bid Records analytics + Tracked Company search client (with localStorage offline fallback). */

import { DEFAULT_EHM_PROFILE, type CompanyProfile } from "./store";
import type { BidRecord, BidStatus, CompanySearchResult, TrackedCompany } from "./types";

export const BIDS_LS_KEY = "opentender-bid-records-v1";
export const COMPANIES_LS_KEY = "opentender-tracked-companies-v1";

function extractOrg(title: string): string {
  const m = title.trim().match(/\(([^()]{3,80})\)\s*$/);
  return m ? m[1].trim() : "Procuring Authority";
}

export function seedBidsFromProfile(profile: CompanyProfile | null): BidRecord[] {
  const p = profile ?? DEFAULT_EHM_PROFILE;
  const projects = p.completed_projects ?? [];
  const company = p.companyName ?? "EHM Consultancy Private Limited";
  const nowIso = new Date().toISOString();
  const todayDate = nowIso.slice(0, 10);
  return projects.map((proj, idx) => ({
    id: `seed-proj-${idx + 1}`,
    tender_id: null,
    tender_title: proj.title,
    organisation: extractOrg(proj.title),
    state: /\b(kanpur|up|csjmu)\b/i.test(proj.title) ? "Uttar Pradesh" : "Central / Pan-India",
    portal: "Official Tender",
    value_lakhs: proj.value_lakhs ?? 0,
    status: "Awarded",
    l1_winner: company,
    award_date: todayDate,
    created_at: nowIso,
    source: "profile_seed",
  }));
}

function readLocalBids(fallbackProfile: CompanyProfile | null): BidRecord[] {
  if (typeof window === "undefined") return seedBidsFromProfile(fallbackProfile);
  try {
    const raw = window.localStorage.getItem(BIDS_LS_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as BidRecord[];
    }
  } catch {
    /* ignore */
  }
  const seeded = seedBidsFromProfile(fallbackProfile);
  writeLocalBids(seeded);
  return seeded;
}

function writeLocalBids(bids: BidRecord[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BIDS_LS_KEY, JSON.stringify(bids));
  } catch {
    /* ignore */
  }
}

function readLocalCompanies(profile: CompanyProfile | null): TrackedCompany[] {
  const fallback: TrackedCompany[] = [
    {
      id: "ehm-consultancy",
      name: profile?.companyName ?? "EHM Consultancy Private Limited",
      state: "Uttar Pradesh",
      category: "Environmental, Climate, GIS & Hydrogeological Consultancy",
      is_own_company: true,
      notes: profile?.headquarters ?? "Kanpur, Uttar Pradesh",
      tracked_bids: [],
      created_at: new Date().toISOString(),
    },
  ];
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(COMPANIES_LS_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed as TrackedCompany[];
    }
  } catch {
    /* ignore */
  }
  writeLocalCompanies(fallback);
  return fallback;
}

function writeLocalCompanies(companies: TrackedCompany[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COMPANIES_LS_KEY, JSON.stringify(companies));
  } catch {
    /* ignore */
  }
}

export async function fetchBidRecords(fallbackProfile: CompanyProfile | null): Promise<BidRecord[]> {
  try {
    const res = await fetch("/api/bids");
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const body = (await res.json()) as { bids?: BidRecord[] };
      if (Array.isArray(body.bids)) {
        writeLocalBids(body.bids);
        return body.bids;
      }
    }
  } catch {
    /* offline static fallback */
  }
  return readLocalBids(fallbackProfile);
}

export async function upsertBidRecord(
  payload: Omit<BidRecord, "id" | "created_at"> & { id?: string; created_at?: string },
  fallbackProfile: CompanyProfile | null,
): Promise<BidRecord[]> {
  try {
    const res = await fetch("/api/bids", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const body = (await res.json()) as { bids?: BidRecord[] };
      if (Array.isArray(body.bids)) {
        writeLocalBids(body.bids);
        return body.bids;
      }
    }
  } catch {
    /* offline fallback */
  }

  const cur = readLocalBids(fallbackProfile);
  const nowIso = new Date().toISOString();
  const id = payload.id ?? `bid-${Date.now().toString(36)}`;
  const nextRec: BidRecord = {
    ...payload,
    id,
    created_at: payload.created_at ?? nowIso,
  };
  const updated = [
    nextRec,
    ...cur.filter((r) => r.id !== id && (!nextRec.tender_id || r.tender_id !== nextRec.tender_id)),
  ];
  writeLocalBids(updated);
  return updated;
}

export async function deleteBidRecord(id: string, fallbackProfile: CompanyProfile | null): Promise<BidRecord[]> {
  try {
    const res = await fetch(`/api/bids/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const body = (await res.json()) as { bids?: BidRecord[] };
      if (Array.isArray(body.bids)) {
        writeLocalBids(body.bids);
        return body.bids;
      }
    }
  } catch {
    /* offline fallback */
  }
  const updated = readLocalBids(fallbackProfile).filter((r) => r.id !== id);
  writeLocalBids(updated);
  return updated;
}

export async function searchCompanies(
  query: string,
  fallbackProfile: CompanyProfile | null,
): Promise<CompanySearchResult[]> {
  try {
    const res = await fetch(`/api/companies/search?q=${encodeURIComponent(query)}`);
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const body = (await res.json()) as { results?: CompanySearchResult[] };
      if (Array.isArray(body.results)) return body.results;
    }
  } catch {
    /* offline fallback */
  }

  const q = query.trim().toLowerCase();
  const bids = readLocalBids(fallbackProfile);
  const tracked = readLocalCompanies(fallbackProfile);
  const ownName = (fallbackProfile?.companyName ?? "EHM Consultancy Private Limited").toLowerCase();

  const map = new Map<string, CompanySearchResult>();
  for (const c of tracked) {
    const compBids = c.is_own_company ? bids : (c.tracked_bids ?? []);
    const awarded = compBids.filter((b) => b.status === "Awarded");
    const decided = compBids.filter((b) => b.status !== "Pending").length;
    map.set(c.name.toLowerCase(), {
      id: c.id,
      name: c.name,
      state: c.state,
      category: c.category,
      gstin: c.gstin,
      is_own_company: Boolean(c.is_own_company),
      is_tracked: true,
      notes: c.notes,
      bid_count: compBids.length,
      awarded_count: awarded.length,
      win_rate: decided > 0 ? Math.round((awarded.length / decided) * 100) : 0,
      total_awarded_lakhs: Math.round(awarded.reduce((s, b) => s + (b.value_lakhs || 0), 0) * 100) / 100,
      bids: compBids,
    });
  }

  for (const b of bids) {
    const w = b.l1_winner?.trim();
    if (!w) continue;
    const wk = w.toLowerCase();
    if (wk === ownName || wk.includes("ehm")) continue;
    const prev = map.get(wk);
    const wonBid: BidRecord = { ...b, status: "Awarded" };
    if (prev) {
      prev.bids = [...prev.bids, wonBid];
      prev.bid_count = prev.bids.length;
      prev.awarded_count += 1;
      prev.win_rate = Math.round((prev.awarded_count / prev.bid_count) * 100);
      prev.total_awarded_lakhs = Math.round((prev.total_awarded_lakhs + (b.value_lakhs || 0)) * 100) / 100;
    } else {
      map.set(wk, {
        id: wk.replace(/[^a-z0-9]+/g, "-"),
        name: w,
        state: b.state,
        category: "Winning Bidder (from Bid History)",
        is_own_company: false,
        is_tracked: false,
        bid_count: 1,
        awarded_count: 1,
        win_rate: 100,
        total_awarded_lakhs: Math.round((b.value_lakhs || 0) * 100) / 100,
        bids: [wonBid],
      });
    }
  }

  const all = Array.from(map.values());
  if (!q) return all;
  return all.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      (c.state && c.state.toLowerCase().includes(q)) ||
      (c.category && c.category.toLowerCase().includes(q)) ||
      (c.gstin && c.gstin.toLowerCase().includes(q)),
  );
}

export async function addTrackedCompany(
  payload: Omit<TrackedCompany, "id" | "created_at"> & { id?: string },
  fallbackProfile: CompanyProfile | null,
): Promise<TrackedCompany> {
  try {
    const res = await fetch("/api/companies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const body = (await res.json()) as { company?: TrackedCompany; companies?: TrackedCompany[] };
      if (Array.isArray(body.companies)) writeLocalCompanies(body.companies);
      if (body.company) return body.company;
    }
  } catch {
    /* offline fallback */
  }

  const cur = readLocalCompanies(fallbackProfile);
  const comp: TrackedCompany = {
    ...payload,
    id: payload.id ?? payload.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    created_at: new Date().toISOString(),
  };
  const updated = [comp, ...cur.filter((c) => c.name.toLowerCase() !== comp.name.toLowerCase())];
  writeLocalCompanies(updated);
  return comp;
}

export interface OutcomeStat {
  status: BidStatus;
  count: number;
  value_lakhs: number;
  color: string;
}

export interface BidAnalytics {
  totalBids: number;
  awardedBids: number;
  lostBids: number;
  pendingBids: number;
  techRejectedBids: number;
  decidedBids: number;
  awardedValueLakhs: number;
  totalValueLakhs: number;
  winRate: number;
  outcomes: OutcomeStat[];
  topOrganisations: { name: string; count: number; value_lakhs: number }[];
  operatingStates: { name: string; count: number; value_lakhs: number }[];
  topCompetitors: { name: string; wins: number; value_lakhs: number; tenders: string[] }[];
}

export function computeBidAnalytics(bids: BidRecord[]): BidAnalytics {
  let awardedBids = 0;
  let lostBids = 0;
  let pendingBids = 0;
  let techRejectedBids = 0;
  let awardedValueLakhs = 0;
  let totalValueLakhs = 0;

  const orgMap = new Map<string, { count: number; value_lakhs: number }>();
  const stateMap = new Map<string, { count: number; value_lakhs: number }>();
  const compMap = new Map<string, { name: string; wins: number; value_lakhs: number; tenders: string[] }>();

  const valueByStatus: Record<BidStatus, number> = {
    Awarded: 0,
    Lost: 0,
    Pending: 0,
    "Tech Rejected": 0,
  };

  for (const b of bids) {
    const val = Number(b.value_lakhs || 0);
    totalValueLakhs += val;
    valueByStatus[b.status] = (valueByStatus[b.status] ?? 0) + val;

    if (b.status === "Awarded") {
      awardedBids++;
      awardedValueLakhs += val;
    } else if (b.status === "Lost") {
      lostBids++;
    } else if (b.status === "Tech Rejected") {
      techRejectedBids++;
    } else {
      pendingBids++;
    }

    const orgName = b.organisation.trim() || "Procuring Authority";
    const prevOrg = orgMap.get(orgName) ?? { count: 0, value_lakhs: 0 };
    orgMap.set(orgName, { count: prevOrg.count + 1, value_lakhs: prevOrg.value_lakhs + val });

    const stName = (b.state || "Central / Pan-India").trim();
    const prevSt = stateMap.get(stName) ?? { count: 0, value_lakhs: 0 };
    stateMap.set(stName, { count: prevSt.count + 1, value_lakhs: prevSt.value_lakhs + val });

    if ((b.status === "Lost" || b.status === "Tech Rejected") && b.l1_winner?.trim()) {
      const winner = b.l1_winner.trim();
      const key = winner.toLowerCase();
      const prevComp = compMap.get(key) ?? { name: winner, wins: 0, value_lakhs: 0, tenders: [] };
      prevComp.wins += 1;
      prevComp.value_lakhs += val;
      prevComp.tenders.push(b.tender_title);
      compMap.set(key, prevComp);
    }
  }

  const decidedBids = awardedBids + lostBids + techRejectedBids;
  const winRate = decidedBids > 0 ? Math.round((awardedBids / decidedBids) * 100) : 0;

  return {
    totalBids: bids.length,
    awardedBids,
    lostBids,
    pendingBids,
    techRejectedBids,
    decidedBids,
    awardedValueLakhs: Math.round(awardedValueLakhs * 100) / 100,
    totalValueLakhs: Math.round(totalValueLakhs * 100) / 100,
    winRate,
    outcomes: [
      { status: "Awarded", count: awardedBids, value_lakhs: Math.round(valueByStatus.Awarded * 100) / 100, color: "bg-emerald-500" },
      { status: "Pending", count: pendingBids, value_lakhs: Math.round(valueByStatus.Pending * 100) / 100, color: "bg-sky-500" },
      { status: "Lost", count: lostBids, value_lakhs: Math.round(valueByStatus.Lost * 100) / 100, color: "bg-amber-500" },
      { status: "Tech Rejected", count: techRejectedBids, value_lakhs: Math.round(valueByStatus["Tech Rejected"] * 100) / 100, color: "bg-rose-500" },
    ],
    topOrganisations: Array.from(orgMap.entries())
      .map(([name, s]) => ({ name, count: s.count, value_lakhs: Math.round(s.value_lakhs * 100) / 100 }))
      .sort((a, b) => b.count - a.count || b.value_lakhs - a.value_lakhs)
      .slice(0, 6),
    operatingStates: Array.from(stateMap.entries())
      .map(([name, s]) => ({ name, count: s.count, value_lakhs: Math.round(s.value_lakhs * 100) / 100 }))
      .sort((a, b) => b.count - a.count || b.value_lakhs - a.value_lakhs)
      .slice(0, 6),
    topCompetitors: Array.from(compMap.values())
      .map((c) => ({ ...c, value_lakhs: Math.round(c.value_lakhs * 100) / 100 }))
      .sort((a, b) => b.wins - a.wins || b.value_lakhs - a.value_lakhs)
      .slice(0, 6),
  };
}
