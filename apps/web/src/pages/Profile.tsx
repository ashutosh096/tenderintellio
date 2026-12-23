import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useData } from "../App";
import {
  DEFAULT_EHM_PROFILE,
  EHM_DEFAULT_KEYWORDS,
  deleteCompanyProfile,
  getSavedIds,
  normalizeCompanyProfile,
  resetProfileToDefaults,
  saveProfilePersistence,
  setActiveCompanyProfile,
  toggleSaved,
  useWorkspace,
  type CompanyProfile,
} from "../lib/store";
import { EHM_CATEGORIES, classifyEhmCategory, computeDeepFitScore } from "../lib/match";
import { formatDateTime, formatINRCompact, relativeDeadline } from "../lib/format";
import {
  addTrackedCompany,
  computeBidAnalytics,
  deleteBidRecord,
  fetchBidRecords,
  searchCompanies,
  upsertBidRecord,
} from "../lib/bids";
import { downloadBlob } from "../lib/export";
import { exportStarredTendersExcel } from "../lib/excelExport";
import type { BidRecord, BidStatus, CompanySearchResult } from "../lib/types";

type ProfileSubTab = "capability" | "starred" | "analytics" | "companies";

const EHM_SERVICE_VERTICALS = EHM_CATEGORIES.filter((c) => c !== "General / Other");
const COMMON_CERTIFICATIONS = ["PAN", "GSTIN", "ISO 9001", "ISO 14001", "ISO 27001", "NABET / QCI", "NSIC"];
const COMMON_LOCATIONS = [
  "Pan-India",
  "Uttar Pradesh",
  "Central Ministries",
  "Maharashtra",
  "Delhi",
  "Uttarakhand",
  "Odisha",
  "Assam",
];
const SUGGESTED_EHM_KEYWORDS = Array.from(
  new Set([...EHM_DEFAULT_KEYWORDS, "EIA", "DPR", "Solid Waste", "ArcGIS", "Air Quality"]),
);

export function parseKeywordInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;\r\n]+/)) {
    const clean = part.replace(/\s+/g, " ").trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function formatLakhs(lakhs: number): string {
  if (!lakhs || lakhs <= 0) return "₹0";
  if (lakhs >= 100) return `₹${(lakhs / 100).toFixed(2)} Cr`;
  return `₹${lakhs.toFixed(lakhs % 1 === 0 ? 0 : 1)} L`;
}

export function CompanyProfileGrid({
  profiles,
  activeProfileId,
  starredCount,
  onOpenProfile,
  onSetActive,
  onOpenCreateModal,
}: {
  profiles: CompanyProfile[];
  activeProfileId: string;
  starredCount: number;
  onOpenProfile: (id: string) => void;
  onSetActive: (id: string) => void;
  onOpenCreateModal: () => void;
}) {
  return (
    <div className="space-y-5" data-testid="company-profiles-grid">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-ink-900">Company Profiles</h1>
          <p className="mt-0.5 text-sm text-ink-500">
            Select a company card to configure capability pillars, score cutoffs, starred tenders, and bid analytics.
          </p>
        </div>
        <button type="button" onClick={onOpenCreateModal} className="btn btn-primary text-xs">
          + Add New Company Profile
        </button>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {profiles.map((prof, idx) => {
          const pid = prof.id || `prof-${idx}`;
          const isActive = pid === activeProfileId;
          const vCount = prof.verticals_and_keywords?.verticals?.length ?? 0;
          const kCount = (prof.verticals_and_keywords?.keywords ?? prof.pastProjectKeywords ?? []).length;
          const mustCut = prof.must_file_threshold ?? 80;
          const mayCut = prof.may_file_threshold ?? 60;

          return (
            <div
              key={pid}
              data-testid={`company-profile-card-${pid}`}
              className={`card flex flex-col justify-between p-5 transition hover:shadow-md ${
                isActive ? "border-accent-300 ring-1 ring-accent-200" : ""
              }`}
            >
              <div>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-ink-900">
                      {prof.companyName ?? "Unnamed Company"}
                    </h2>
                    <p className="mt-0.5 text-xs text-ink-500">
                      {[prof.headquarters, prof.entity_type].filter(Boolean).join(" · ") || "India"}
                    </p>
                  </div>
                  {isActive && (
                    <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                      Active Profile
                    </span>
                  )}
                </div>

                <dl className="mt-4 grid grid-cols-2 gap-2.5 rounded-lg bg-slate-50 px-3 py-2.5 text-xs">
                  <div>
                    <dt className="text-ink-400">Verticals &amp; Keywords</dt>
                    <dd className="font-semibold text-ink-800">
                      {vCount} verticals · {kCount} keywords
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-400">Score Cutoffs</dt>
                    <dd className="font-semibold text-ink-800">
                      Must {mustCut}+ · May {mayCut}+
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-400">3-Yr Turnover</dt>
                    <dd className="font-semibold text-ink-800">
                      ₹{prof.avg_annual_turnover_lakhs ?? 250} L
                    </dd>
                  </div>
                  <div>
                    <dt className="text-ink-400">Starred Tenders</dt>
                    <dd className="font-semibold text-amber-700">★ {starredCount} starred</dd>
                  </div>
                </dl>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-ink-100 pt-3">
                {!isActive ? (
                  <button
                    type="button"
                    onClick={() => onSetActive(pid)}
                    className="btn !py-1 text-xs"
                  >
                    Set Active
                  </button>
                ) : (
                  <span className="text-xs font-medium text-emerald-700">Scoring For You &amp; AI Analysis</span>
                )}
                <button
                  type="button"
                  onClick={() => onOpenProfile(pid)}
                  className="btn btn-primary ml-auto !py-1 text-xs"
                >
                  Open Profile →
                </button>
              </div>
            </div>
          );
        })}

        {/* Interactive "+ Add New Company Profile" card */}
        <button
          type="button"
          onClick={onOpenCreateModal}
          className="flex min-h-[210px] flex-col items-center justify-center rounded-xl border-2 border-dashed border-ink-300 bg-white/60 p-5 text-center transition hover:border-accent-400 hover:bg-accent-50/30"
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-accent-50 text-xl font-bold text-accent-600">
            +
          </span>
          <span className="mt-2 text-sm font-bold text-ink-800">Add New Company Profile</span>
          <span className="mt-1 max-w-xs text-xs text-ink-500">
            Create a separate profile for sister companies or JV partner firms with custom keywords &amp; cutoffs.
          </span>
        </button>
      </div>
    </div>
  );
}

export function StarredTendersTab({ profile }: { profile: CompanyProfile }) {
  const { byId } = useData();
  const ws = useWorkspace();
  const [exportingExcel, setExportingExcel] = useState(false);
  const starredList = useMemo(() => {
    return Object.entries(ws.bookmarks ?? {})
      .map(([id, meta]) => {
        const doc = byId.get(id);
        if (!doc) return null;
        const score = computeDeepFitScore(doc, profile);
        const vertical = classifyEhmCategory(doc);
        return { doc, meta, score, vertical };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.meta.at - a.meta.at);
  }, [ws.bookmarks, byId, profile]);

  const handleExportExcel = async () => {
    if (starredList.length === 0 || exportingExcel) return;
    setExportingExcel(true);
    try {
      await exportStarredTendersExcel(
        starredList.map((x) => x.doc),
        profile,
      );
    } finally {
      setExportingExcel(false);
    }
  };

  if (starredList.length === 0) {
    return (
      <div className="space-y-3" data-testid="starred-tenders-tab">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-500">
          <span>
            Showing <b>0</b> starred tenders scored against <b>{profile.companyName}</b>
          </span>
          <button
            type="button"
            disabled
            className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-ink-100 px-3 py-1.5 text-xs font-semibold text-ink-400 cursor-not-allowed"
          >
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-3.5 w-3.5" aria-hidden>
              <path d="M4 3.5h8l4 4V16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
              <path d="M12 3.5v4h4M6.5 11l3 3.5m0-3.5-3 3.5M12 10.5v4m-1.5-1.5 1.5 1.5 1.5-1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Export Excel (.xlsx)
          </button>
        </div>
        <div className="card p-6 text-center">
          <p className="text-sm font-semibold text-ink-800">No starred tenders yet</p>
          <p className="mt-1 text-xs text-ink-500">
            Open any tender and click <b>☆ Star</b> to bookmark it here with live {profile.companyName} fit scores.
          </p>
          <Link to="/discover" className="btn btn-primary mt-3 inline-flex text-xs">
            Browse Tenders →
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="starred-tenders-tab">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-500">
        <span>
          Showing <b>{starredList.length}</b> starred tender{starredList.length === 1 ? "" : "s"} scored against{" "}
          <b>{profile.companyName}</b>
        </span>
        <button
          type="button"
          onClick={handleExportExcel}
          disabled={starredList.length === 0 || exportingExcel}
          data-testid="export-starred-excel"
          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-3.5 w-3.5" aria-hidden>
            <path d="M4 3.5h8l4 4V16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
            <path d="M12 3.5v4h4M6.5 11l3 3.5m0-3.5-3 3.5M12 10.5v4m-1.5-1.5 1.5 1.5 1.5-1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {exportingExcel ? "Exporting…" : "Export Excel (.xlsx)"}
        </button>
      </div>
      <ul className="card divide-y divide-ink-100">
        {starredList.map(({ doc, score, vertical }) => {
          const tierCls =
            score.recommendation_tier === "MUST_FILE"
              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
              : score.recommendation_tier === "MAY_FILE"
                ? "border-amber-200 bg-amber-50 text-amber-800"
                : "border-ink-200 bg-ink-100 text-ink-600";
          const tierLabel =
            score.recommendation_tier === "MUST_FILE"
              ? "Must File"
              : score.recommendation_tier === "MAY_FILE"
                ? "May File"
                : "Low Fit";
          return (
            <li key={doc.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5 hover:bg-ink-50/40">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link to={`/tender/${doc.id}`} className="font-semibold text-ink-900 hover:text-accent-700 hover:underline">
                    {doc.title ?? doc.id}
                  </Link>
                  <span className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${tierCls}`}>
                    {tierLabel} · {score.fit_score}%
                  </span>
                  <span className="rounded bg-ink-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-600">
                    {vertical}
                  </span>
                </div>
                <p className="mt-1 text-xs text-ink-500">
                  {doc.authority}
                  {doc.value != null ? ` · ${formatINRCompact(doc.value)}` : ""}
                  {" · "}
                  {doc.closing_at
                    ? `${formatDateTime(doc.closing_at)} (${relativeDeadline(doc.closing_at)})`
                    : "Closing date not listed"}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Link to={`/tender/${doc.id}`} className="btn !py-1 text-xs">
                  Open →
                </Link>
                <button
                  type="button"
                  onClick={() => toggleSaved(doc.id)}
                  className="btn !py-1 text-xs !border-amber-300 !bg-amber-50 !text-amber-800 hover:!bg-amber-100"
                >
                  ★ Unstar
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default function Profile() {
  const [sp, setSp] = useSearchParams();
  const ws = useWorkspace();
  const profiles = ws.profiles && ws.profiles.length > 0 ? ws.profiles : [ws.profile ?? DEFAULT_EHM_PROFILE];
  const activeProfileId = ws.activeProfileId || profiles[0].id || DEFAULT_EHM_PROFILE.id!;
  const starredCount = getSavedIds(ws).length;

  const urlCompany = sp.get("company");
  const urlTab = (sp.get("tab") as ProfileSubTab) || "capability";
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(urlCompany);
  const [subTab, setSubTab] = useState<ProfileSubTab>(
    ["capability", "starred", "analytics", "companies"].includes(urlTab) ? urlTab : "capability",
  );
  const [bids, setBids] = useState<BidRecord[]>([]);
  const [bidsLoading, setBidsLoading] = useState(true);
  const [resetting, setResetting] = useState(false);

  // Add New Company Profile modal state
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newName, setNewName] = useState("");
  const [newHq, setNewHq] = useState("Kanpur, Uttar Pradesh");
  const [newEntity, setNewEntity] = useState<CompanyProfile["entity_type"]>("Private Limited");
  const [newTurnover, setNewTurnover] = useState("100");
  const [newKeywordsText, setNewKeywordsText] = useState("");
  const [newMustCut, setNewMustCut] = useState("80");
  const [newMayCut, setNewMayCut] = useState("60");
  const [creating, setCreating] = useState(false);

  const selectedProfile = useMemo(() => {
    if (!selectedProfileId) return null;
    return profiles.find((p) => p.id === selectedProfileId) ?? profiles[0];
  }, [selectedProfileId, profiles]);

  const openProfile = (id: string, tab: ProfileSubTab = "capability") => {
    setSelectedProfileId(id);
    setSubTab(tab);
    setSp({ company: id, tab }, { replace: true });
  };

  const closeToGrid = () => {
    setSelectedProfileId(null);
    setSp({}, { replace: true });
  };

  const selectSubTab = (next: ProfileSubTab) => {
    setSubTab(next);
    if (selectedProfileId) {
      setSp({ company: selectedProfileId, tab: next }, { replace: true });
    }
  };

  useEffect(() => {
    let active = true;
    void fetchBidRecords(ws.profile).then((rows) => {
      if (active) {
        setBids(rows);
        setBidsLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [ws.profile]);

  const handleReset = async () => {
    setResetting(true);
    try {
      await resetProfileToDefaults();
    } finally {
      setResetting(false);
    }
  };

  const handleCreateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    try {
      const parsedKw = parseKeywordInput(newKeywordsText);
      const slug =
        newName
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || `company-${Date.now().toString(36)}`;
      const created = normalizeCompanyProfile({
        id: slug,
        companyName: newName.trim(),
        headquarters: newHq.trim() || "India",
        entity_type: newEntity,
        profile_version: 2,
        avg_annual_turnover_lakhs: Number(newTurnover || 100),
        verticals_and_keywords: {
          verticals: EHM_SERVICE_VERTICALS,
          keywords: parsedKw,
        },
        pastProjectKeywords: parsedKw,
        completed_projects: [],
        must_file_threshold: Number(newMustCut || 80),
        may_file_threshold: Number(newMayCut || 60),
      });
      await saveProfilePersistence(created, true);
      setNewName("");
      setNewKeywordsText("");
      setShowCreateModal(false);
      openProfile(created.id!, "capability");
    } finally {
      setCreating(false);
    }
  };

  if (!selectedProfile) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-6">
        <CompanyProfileGrid
          profiles={profiles}
          activeProfileId={activeProfileId}
          starredCount={starredCount}
          onOpenProfile={(id) => openProfile(id)}
          onSetActive={(id) => void setActiveCompanyProfile(id)}
          onOpenCreateModal={() => setShowCreateModal(true)}
        />

        {showCreateModal && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Add New Company Profile"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowCreateModal(false);
            }}
          >
            <form onSubmit={(e) => void handleCreateProfile(e)} className="card w-full max-w-lg space-y-3 p-5 shadow-2xl">
              <div className="flex items-center justify-between border-b border-ink-100 pb-2">
                <h2 className="text-base font-bold text-ink-900">+ Add New Company Profile</h2>
                <button type="button" onClick={() => setShowCreateModal(false)} className="btn !py-0.5 text-xs">
                  ✕
                </button>
              </div>
              <label className="block text-xs font-medium text-ink-600">
                Company Name *
                <input
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. ClimAgro Analytics"
                  className="input mt-1 w-full"
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-medium text-ink-600">
                  Headquarters / State
                  <input value={newHq} onChange={(e) => setNewHq(e.target.value)} className="input mt-1 w-full" />
                </label>
                <label className="text-xs font-medium text-ink-600">
                  Entity Type
                  <select
                    value={newEntity ?? "Private Limited"}
                    onChange={(e) => setNewEntity(e.target.value as CompanyProfile["entity_type"])}
                    className="input mt-1 w-full"
                  >
                    <option value="Private Limited">Private Limited</option>
                    <option value="LLP">LLP</option>
                    <option value="Proprietorship">Proprietorship</option>
                  </select>
                </label>
              </div>
              <label className="block text-xs font-medium text-ink-600">
                Target Keywords (comma or semicolon separated)
                <input
                  value={newKeywordsText}
                  onChange={(e) => setNewKeywordsText(e.target.value)}
                  placeholder="e.g. agriculture, satellite, climate risk, analytics"
                  className="input mt-1 w-full"
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="text-xs font-medium text-ink-600">
                  Turnover (₹ Lakhs)
                  <input type="number" min={0} value={newTurnover} onChange={(e) => setNewTurnover(e.target.value)} className="input mt-1 w-full" />
                </label>
                <label className="text-xs font-medium text-emerald-800">
                  Must File Cutoff
                  <input type="number" min={50} max={99} value={newMustCut} onChange={(e) => setNewMustCut(e.target.value)} className="input mt-1 w-full" />
                </label>
                <label className="text-xs font-medium text-amber-800">
                  May File Cutoff
                  <input type="number" min={20} max={95} value={newMayCut} onChange={(e) => setNewMayCut(e.target.value)} className="input mt-1 w-full" />
                </label>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowCreateModal(false)} className="btn text-xs">
                  Cancel
                </button>
                <button type="submit" disabled={creating || !newName.trim()} className="btn btn-primary text-xs">
                  {creating ? "Creating…" : "Create Profile"}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    );
  }

  const isSelectedActive = (selectedProfile.id || "") === activeProfileId;

  return (
    <div className="mx-auto max-w-5xl space-y-5 px-4 py-6" data-testid="profile-detail-workspace">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <button
            type="button"
            onClick={closeToGrid}
            className="mb-1.5 inline-flex items-center gap-1 text-xs font-semibold text-accent-600 hover:underline"
          >
            ← All Company Profiles
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-ink-900">
              {selectedProfile.companyName ?? DEFAULT_EHM_PROFILE.companyName}
            </h1>
            {isSelectedActive ? (
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">
                Active Profile
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void setActiveCompanyProfile(selectedProfile.id!)}
                className="btn !py-0.5 text-xs"
              >
                Set Active
              </button>
            )}
          </div>
          <p className="mt-0.5 text-sm text-ink-500">
            {[selectedProfile.headquarters, selectedProfile.entity_type].filter(Boolean).join(" · ")} · Capability Matrix, Thresholds, Starred Tenders &amp; Bid Analytics
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedProfile.id === DEFAULT_EHM_PROFILE.id && subTab === "capability" && (
            <button
              type="button"
              onClick={() => void handleReset()}
              disabled={resetting}
              className="btn text-xs"
            >
              {resetting ? "Resetting…" : "Reset to EHM defaults"}
            </button>
          )}
          {profiles.length > 1 && (
            <button
              type="button"
              onClick={() => {
                void deleteCompanyProfile(selectedProfile.id!);
                closeToGrid();
              }}
              className="btn !border-red-200 !text-red-600 text-xs"
            >
              Delete Profile
            </button>
          )}
        </div>
      </div>

      {/* 4 Workspace Sub-Tabs */}
      <div role="tablist" aria-label="Profile views" className="flex flex-wrap gap-1.5 border-b border-ink-200 pb-2.5">
        {(
          [
            ["capability", "Capability Profile & Thresholds"],
            ["starred", `Starred Tenders (${starredCount})`],
            ["analytics", `Track Record & Analytics (${bids.length})`],
            ["companies", "Company Search"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={subTab === key}
            onClick={() => selectSubTab(key)}
            className={`rounded-md px-3.5 py-1.5 text-sm font-medium transition ${
              subTab === key
                ? "bg-accent-600 text-white shadow-sm"
                : "bg-white text-ink-600 ring-1 ring-ink-200 hover:text-ink-900"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {subTab === "capability" && (
        <section className="card p-5" data-testid="ehm-profile-section">
          <div className="border-b border-ink-100 pb-3">
            <h2 className="text-base font-bold text-ink-900">
              {selectedProfile.companyName} — Capability Profile &amp; Thresholds
            </h2>
            <p className="mt-0.5 text-xs text-ink-500">
              10 capability pillars and Must File / May File score cutoffs powering For You and AI Analysis.
            </p>
          </div>
          <ProfileFields initialProfile={selectedProfile} makeActive={isSelectedActive} />
        </section>
      )}

      {subTab === "starred" && <StarredTendersTab profile={selectedProfile} />}

      {subTab === "analytics" && (
        <TrackRecordAnalytics
          bids={bids}
          loading={bidsLoading}
          profile={selectedProfile}
          onBidsChanged={setBids}
          onAddCompetitor={(name) => {
            void addTrackedCompany(
              { name, category: "Tracked Competitor", is_own_company: false },
              selectedProfile,
            ).then(() => selectSubTab("companies"));
          }}
        />
      )}

      {subTab === "companies" && <CompanySearchTab profile={selectedProfile} />}
    </div>
  );
}

function TrackRecordAnalytics({
  bids,
  loading,
  profile,
  onBidsChanged,
  onAddCompetitor,
}: {
  bids: BidRecord[];
  loading: boolean;
  profile: CompanyProfile | null;
  onBidsChanged: (next: BidRecord[]) => void;
  onAddCompetitor: (name: string) => void;
}) {
  const analytics = useMemo(() => computeBidAnalytics(bids), [bids]);
  const [outcomeMode, setOutcomeMode] = useState<"count" | "value">("count");
  const [statusFilter, setStatusFilter] = useState<"ALL" | BidStatus>("ALL");
  const [search, setSearch] = useState("");
  const [showLogForm, setShowLogForm] = useState(false);

  // Log Bid Form state
  const [title, setTitle] = useState("");
  const [org, setOrg] = useState("");
  const [state, setState] = useState("Uttar Pradesh");
  const [portal, setPortal] = useState("GeM / eTender");
  const [valLakhs, setValLakhs] = useState("");
  const [status, setStatus] = useState<BidStatus>("Awarded");
  const [l1Winner, setL1Winner] = useState("");
  const [awardDate, setAwardDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [saving, setSaving] = useState(false);

  const filteredHistory = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bids.filter((b) => {
      if (statusFilter !== "ALL" && b.status !== statusFilter) return false;
      if (!q) return true;
      return (
        b.tender_title.toLowerCase().includes(q) ||
        b.organisation.toLowerCase().includes(q) ||
        (b.l1_winner ?? "").toLowerCase().includes(q) ||
        (b.state ?? "").toLowerCase().includes(q)
      );
    });
  }, [bids, statusFilter, search]);

  const submitBid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      const next = await upsertBidRecord(
        {
          tender_title: title.trim(),
          organisation: org.trim() || "Procuring Authority",
          state: state.trim() || null,
          portal: portal.trim() || null,
          value_lakhs: Number(valLakhs || 0),
          status,
          l1_winner:
            l1Winner.trim() ||
            (status === "Awarded" ? profile?.companyName ?? "Company Name" : null),
          award_date: awardDate || null,
          source: "manual",
        },
        profile,
      );
      onBidsChanged(next);
      setTitle("");
      setOrg("");
      setValLakhs("");
      setL1Winner("");
      setShowLogForm(false);
    } finally {
      setSaving(false);
    }
  };

  const totalMetric = outcomeMode === "count" ? analytics.totalBids : analytics.totalValueLakhs;

  return (
    <div className="space-y-5" data-testid="track-record-analytics">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-ink-600">
          Dynamically computed from logged bids and awards in <code className="font-mono text-xs">bid_records</code>.
        </p>
        <button
          type="button"
          onClick={() => setShowLogForm((v) => !v)}
          className="btn btn-primary text-xs"
        >
          {showLogForm ? "Close form" : "+ Log Bid / Award Record"}
        </button>
      </div>

      {showLogForm && (
        <form onSubmit={(e) => void submitBid(e)} className="card space-y-3 border-accent-200 bg-accent-50/20 p-4" data-testid="log-bid-form">
          <h3 className="text-sm font-bold text-ink-900">Log Bid / Award Record</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-medium text-ink-600 sm:col-span-2">
              Tender Title *
              <input
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Preparation of Waterbody Rejuvenation DPR"
                className="input mt-1 w-full"
              />
            </label>
            <label className="text-xs font-medium text-ink-600">
              Buyer / Organisation
              <input
                value={org}
                onChange={(e) => setOrg(e.target.value)}
                placeholder="e.g. NIUA / Smart City Kanpur"
                className="input mt-1 w-full"
              />
            </label>
            <label className="text-xs font-medium text-ink-600">
              State
              <input value={state} onChange={(e) => setState(e.target.value)} className="input mt-1 w-full" />
            </label>
            <label className="text-xs font-medium text-ink-600">
              Portal
              <input value={portal} onChange={(e) => setPortal(e.target.value)} className="input mt-1 w-full" />
            </label>
            <label className="text-xs font-medium text-ink-600">
              Est. / Awarded Value (₹ Lakhs)
              <input
                type="number"
                min={0}
                step="0.1"
                value={valLakhs}
                onChange={(e) => setValLakhs(e.target.value)}
                placeholder="e.g. 42"
                className="input mt-1 w-full"
              />
            </label>
            <label className="text-xs font-medium text-ink-600">
              Status
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as BidStatus)}
                className="input mt-1 w-full"
              >
                <option value="Awarded">Awarded</option>
                <option value="Lost">Lost</option>
                <option value="Pending">Pending</option>
                <option value="Tech Rejected">Tech Rejected</option>
              </select>
            </label>
            <label className="text-xs font-medium text-ink-600">
              L1 Winner Name
              <input
                value={l1Winner}
                onChange={(e) => setL1Winner(e.target.value)}
                placeholder={status === "Awarded" ? (profile?.companyName ?? "Company Name") : "Competitor L1 bidder name"}
                className="input mt-1 w-full"
              />
            </label>
            <label className="text-xs font-medium text-ink-600">
              Award / Result Date
              <input type="date" value={awardDate} onChange={(e) => setAwardDate(e.target.value)} className="input mt-1 w-full" />
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowLogForm(false)} className="btn text-xs">Cancel</button>
            <button type="submit" disabled={saving || !title.trim()} className="btn btn-primary text-xs">
              {saving ? "Saving…" : "Save Bid Record"}
            </button>
          </div>
        </form>
      )}

      {/* Dynamic KPIs */}
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="bid-kpi-grid">
        <div className="card p-4">
          <dt className="text-xs font-semibold uppercase tracking-wide text-ink-500">Total Bids</dt>
          <dd className="mt-1 text-2xl font-bold tabular-nums text-ink-900">{loading ? "…" : analytics.totalBids}</dd>
        </div>
        <div className="card p-4">
          <dt className="text-xs font-semibold uppercase tracking-wide text-emerald-700">Awarded Bids</dt>
          <dd className="mt-1 text-2xl font-bold tabular-nums text-emerald-700">{loading ? "…" : analytics.awardedBids}</dd>
        </div>
        <div className="card p-4">
          <dt className="text-xs font-semibold uppercase tracking-wide text-ink-500">Awarded Value</dt>
          <dd className="mt-1 text-2xl font-bold tabular-nums text-ink-900">
            {loading ? "…" : formatLakhs(analytics.awardedValueLakhs)}
          </dd>
        </div>
        <div className="card p-4">
          <dt className="text-xs font-semibold uppercase tracking-wide text-accent-700">Win Rate</dt>
          <dd className="mt-1 text-2xl font-bold tabular-nums text-accent-700">
            {loading ? "…" : `${analytics.winRate}%`}
          </dd>
          <span className="text-[11px] text-ink-400">
            of {analytics.decidedBids} decided
          </span>
        </div>
      </dl>

      {/* Bid Outcomes Progress Bar */}
      <section className="card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-600">Bid Outcomes</h3>
          <div className="flex rounded-md border border-ink-200 bg-ink-50 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setOutcomeMode("count")}
              className={`rounded px-2.5 py-0.5 font-medium ${outcomeMode === "count" ? "bg-white text-ink-900 shadow-sm" : "text-ink-500"}`}
            >
              By Count
            </button>
            <button
              type="button"
              onClick={() => setOutcomeMode("value")}
              className={`rounded px-2.5 py-0.5 font-medium ${outcomeMode === "value" ? "bg-white text-ink-900 shadow-sm" : "text-ink-500"}`}
            >
              By Value
            </button>
          </div>
        </div>
        <div className="mt-3 flex h-3 w-full overflow-hidden rounded-full bg-slate-200/80">
          {analytics.outcomes.map((o) => {
            const val = outcomeMode === "count" ? o.count : o.value_lakhs;
            const pct = totalMetric > 0 ? Math.round((val / totalMetric) * 100) : 0;
            if (pct <= 0) return null;
            return (
              <div
                key={o.status}
                className={`${o.color} h-full transition-all duration-500`}
                style={{ width: `${pct}%` }}
                title={`${o.status}: ${outcomeMode === "count" ? o.count : formatLakhs(o.value_lakhs)}`}
              />
            );
          })}
        </div>
        <div className="mt-2.5 flex flex-wrap gap-4 text-xs text-ink-600">
          {analytics.outcomes.map((o) => (
            <span key={o.status} className="flex items-center gap-1.5">
              <span className={`inline-block h-2.5 w-2.5 rounded-full ${o.color}`} />
              <span>{o.status}:</span>
              <b className="text-ink-800">{outcomeMode === "count" ? o.count : formatLakhs(o.value_lakhs)}</b>
            </span>
          ))}
        </div>
      </section>

      {/* Top Organisations, States, Competitors */}
      <div className="grid gap-4 md:grid-cols-3">
        <section className="card p-4">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-600">Top Organisations</h3>
          {analytics.topOrganisations.length === 0 ? (
            <p className="mt-2 text-xs italic text-ink-400">No organisations logged yet.</p>
          ) : (
            <ul className="mt-2.5 space-y-1.5 text-xs">
              {analytics.topOrganisations.map((o) => (
                <li key={o.name} className="flex items-center justify-between gap-2">
                  <span className="truncate text-ink-700" title={o.name}>{o.name}</span>
                  <span className="shrink-0 font-semibold text-ink-800">{o.count} · {formatLakhs(o.value_lakhs)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card p-4">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-600">Operating States</h3>
          {analytics.operatingStates.length === 0 ? (
            <p className="mt-2 text-xs italic text-ink-400">No states recorded yet.</p>
          ) : (
            <ul className="mt-2.5 space-y-1.5 text-xs">
              {analytics.operatingStates.map((s) => (
                <li key={s.name} className="flex items-center justify-between gap-2">
                  <span className="truncate text-ink-700">{s.name}</span>
                  <span className="shrink-0 font-semibold text-ink-800">{s.count} bids</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card p-4">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-600">Top Competitors (L1 on Lost Bids)</h3>
          {analytics.topCompetitors.length === 0 ? (
            <p className="mt-2 text-xs italic text-ink-400">No competitor L1 losses logged yet.</p>
          ) : (
            <ul className="mt-2.5 space-y-1.5 text-xs">
              {analytics.topCompetitors.map((c) => (
                <li key={c.name} className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-ink-800">{c.name}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="text-ink-600">{c.wins} wins</span>
                    <button
                      type="button"
                      onClick={() => onAddCompetitor(c.name)}
                      className="text-[11px] font-semibold text-accent-600 hover:underline"
                    >
                      + Track
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Filterable Tender History Table */}
      <section className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-100 bg-ink-50 px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(["ALL", "Awarded", "Lost", "Pending", "Tech Rejected"] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  statusFilter === st
                    ? "border-accent-500 bg-accent-600 text-white"
                    : "border-ink-200 bg-white text-ink-600 hover:border-accent-300"
                }`}
              >
                {st === "ALL" ? `All (${bids.length})` : st}
              </button>
            ))}
          </div>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter tender history…"
            className="input !py-1 text-xs sm:w-56"
          />
        </div>

        {filteredHistory.length === 0 ? (
          <p className="p-5 text-center text-sm text-ink-400">No matching bid records found.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/40 text-left text-xs uppercase text-ink-500">
                  <th className="px-4 py-2.5">Tender</th>
                  <th className="px-3 py-2.5">Organisation</th>
                  <th className="px-3 py-2.5">Value</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">L1 Winner</th>
                  <th className="px-3 py-2.5"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {filteredHistory.map((b) => (
                  <tr key={b.id} className="hover:bg-ink-50/50">
                    <td className="max-w-xs px-4 py-2.5">
                      <div className="truncate font-medium text-ink-900" title={b.tender_title}>{b.tender_title}</div>
                      <div className="text-xs text-ink-400">{[b.portal, b.state, b.award_date].filter(Boolean).join(" · ")}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-ink-700">{b.organisation}</td>
                    <td className="px-3 py-2.5 font-medium tabular-nums text-ink-800">
                      {b.value_lakhs > 0 ? formatLakhs(b.value_lakhs) : "—"}
                    </td>
                    <td className="px-3 py-2.5">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                          b.status === "Awarded"
                            ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                            : b.status === "Lost"
                              ? "bg-amber-50 text-amber-800 ring-1 ring-amber-200"
                              : b.status === "Tech Rejected"
                                ? "bg-rose-50 text-rose-700 ring-1 ring-rose-200"
                                : "bg-sky-50 text-sky-700 ring-1 ring-sky-200"
                        }`}
                      >
                        {b.status}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-ink-600">{b.l1_winner ?? "—"}</td>
                    <td className="px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => void deleteBidRecord(b.id, profile).then(onBidsChanged)}
                        className="text-xs text-ink-400 hover:text-red-600"
                        aria-label={`Delete ${b.tender_title}`}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function CompanySearchTab({ profile }: { profile: CompanyProfile | null }) {
  const [query, setQuery] = useState(() => (profile?.companyName?.split(/\s+/)[0] || "ehm").toLowerCase());
  const [results, setResults] = useState<CompanySearchResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);

  // Add company form state
  const [compName, setCompName] = useState("");
  const [compState, setCompState] = useState("Uttar Pradesh");
  const [compGstin, setCompGstin] = useState("");
  const [compCategory, setCompCategory] = useState("Environmental & GIS Consultancy");
  const [bidTitle, setBidTitle] = useState("");
  const [bidOrg, setBidOrg] = useState("");
  const [bidVal, setBidVal] = useState("");
  const [savingComp, setSavingComp] = useState(false);

  const runSearch = async (q: string) => {
    setLoading(true);
    try {
      const rows = await searchCompanies(q, profile);
      setResults(rows);
      if (rows.length === 1) setExpandedId(rows[0].id);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void runSearch(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const handleAddCompany = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!compName.trim()) return;
    setSavingComp(true);
    try {
      const trackedBids: BidRecord[] = bidTitle.trim()
        ? [
            {
              id: `tracked-${Date.now().toString(36)}`,
              tender_title: bidTitle.trim(),
              organisation: bidOrg.trim() || "Government Authority",
              state: compState.trim() || null,
              value_lakhs: Number(bidVal || 0),
              status: "Awarded",
              l1_winner: compName.trim(),
              award_date: new Date().toISOString().slice(0, 10),
              created_at: new Date().toISOString(),
              source: "manual",
            },
          ]
        : [];
      await addTrackedCompany(
        {
          name: compName.trim(),
          state: compState.trim() || null,
          gstin: compGstin.trim() || null,
          category: compCategory.trim() || null,
          is_own_company: false,
          tracked_bids: trackedBids,
        },
        profile,
      );
      const qNext = compName.trim();
      setCompName("");
      setCompGstin("");
      setBidTitle("");
      setBidOrg("");
      setBidVal("");
      setShowAddModal(false);
      setQuery(qNext);
      await runSearch(qNext);
    } finally {
      setSavingComp(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="company-search-tab">
      <div className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-ink-900">Search Any Company’s Tender Record</h2>
            <p className="mt-0.5 text-xs text-ink-500">
              Searches tracked firms, your logged bid history, and any award/AOC records across local tenders.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="btn btn-primary text-xs"
          >
            + Add a company
          </button>
        </div>

        <div className="relative mt-4">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search any company's tender record..."
            aria-label="Search company tender record"
            className="input w-full"
          />
          {query.trim() && results.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {results.slice(0, 5).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setExpandedId(r.id)}
                  className="rounded-full border border-ink-200 bg-ink-50 px-2.5 py-0.5 text-xs font-medium text-ink-700 hover:border-accent-300"
                >
                  {r.name} ({r.bid_count})
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {loading ? (
        <div className="card p-4 text-sm text-ink-500">Searching local bid history &amp; company registry…</div>
      ) : results.length === 0 ? (
        <div className="card p-5 text-center">
          <p className="text-sm font-medium text-ink-700">No tracked tender records matched “{query}”.</p>
          <p className="mt-1 text-xs text-ink-500">Add a company profile or log a bid/competitor to inspect it here.</p>
          <button
            type="button"
            onClick={() => {
              setCompName(query);
              setShowAddModal(true);
            }}
            className="btn btn-primary mt-3 text-xs"
          >
            + Add “{query || "Company"}”
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {results.map((c) => {
            const expanded = expandedId === c.id;
            return (
              <div key={c.id} className="card p-4" data-testid={`company-card-${c.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-bold text-ink-900">{c.name}</h3>
                      {c.is_own_company && (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-200">
                          Own Profile
                        </span>
                      )}
                      {c.state && <span className="text-xs text-ink-500">· {c.state}</span>}
                    </div>
                    <p className="mt-0.5 text-xs text-ink-500">
                      {c.category || "Tracked Bidder"}
                      {c.gstin ? ` · GSTIN ${c.gstin}` : ""}
                    </p>
                  </div>

                  <div className="flex items-center gap-4 text-right text-xs">
                    <div>
                      <span className="block text-ink-400">Bids</span>
                      <b className="text-sm text-ink-900">{c.bid_count}</b>
                    </div>
                    <div>
                      <span className="block text-ink-400">Win Rate</span>
                      <b className="text-sm text-emerald-700">{c.win_rate}%</b>
                    </div>
                    <div>
                      <span className="block text-ink-400">Awarded</span>
                      <b className="text-sm text-ink-900">{formatLakhs(c.total_awarded_lakhs)}</b>
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpandedId(expanded ? null : c.id)}
                      className="btn !py-1 text-xs"
                    >
                      {expanded ? "Hide history" : "View history"}
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="mt-3 border-t border-ink-100 pt-3">
                    {c.bids.length === 0 ? (
                      <p className="text-xs italic text-ink-400">No individual bids logged under this company yet.</p>
                    ) : (
                      <ul className="space-y-1.5 text-xs">
                        {c.bids.map((b) => (
                          <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-ink-50 px-3 py-2">
                            <span className="font-medium text-ink-800">{b.tender_title}</span>
                            <span className="text-ink-500">
                              {b.organisation} · {b.status}
                              {b.value_lakhs > 0 ? ` · ${formatLakhs(b.value_lakhs)}` : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showAddModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Add a company"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowAddModal(false);
          }}
        >
          <form onSubmit={(e) => void handleAddCompany(e)} className="card w-full max-w-lg space-y-3 p-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-ink-100 pb-2">
              <h3 className="text-base font-bold text-ink-900">+ Add a company</h3>
              <button type="button" onClick={() => setShowAddModal(false)} className="btn !py-0.5 text-xs">✕</button>
            </div>
            <label className="block text-xs font-medium text-ink-600">
              Company Name *
              <input
                required
                value={compName}
                onChange={(e) => setCompName(e.target.value)}
                placeholder="e.g. GeoHydro Solutions Pvt Ltd"
                className="input mt-1 w-full"
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-medium text-ink-600">
                State
                <input value={compState} onChange={(e) => setCompState(e.target.value)} className="input mt-1 w-full" />
              </label>
              <label className="text-xs font-medium text-ink-600">
                GSTIN (optional)
                <input value={compGstin} onChange={(e) => setCompGstin(e.target.value)} placeholder="09ABCDE1234F1Z5" className="input mt-1 w-full font-mono" />
              </label>
            </div>
            <label className="block text-xs font-medium text-ink-600">
              Category / Domain
              <input value={compCategory} onChange={(e) => setCompCategory(e.target.value)} className="input mt-1 w-full" />
            </label>
            <div className="border-t border-ink-100 pt-2">
              <p className="text-xs font-semibold text-ink-600">Optional Tracked Tender Award</p>
              <div className="mt-2 grid gap-2 sm:grid-cols-3">
                <input
                  value={bidTitle}
                  onChange={(e) => setBidTitle(e.target.value)}
                  placeholder="Awarded tender title"
                  className="input text-xs sm:col-span-3"
                />
                <input
                  value={bidOrg}
                  onChange={(e) => setBidOrg(e.target.value)}
                  placeholder="Buyer / Dept"
                  className="input text-xs sm:col-span-2"
                />
                <input
                  type="number"
                  min={0}
                  value={bidVal}
                  onChange={(e) => setBidVal(e.target.value)}
                  placeholder="Value (₹ L)"
                  className="input text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAddModal(false)} className="btn text-xs">Cancel</button>
              <button type="submit" disabled={savingComp || !compName.trim()} className="btn btn-primary text-xs">
                {savingComp ? "Saving…" : "Save Company"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function ProfileFields({
  initialProfile,
  makeActive = true,
  onSaved,
}: {
  initialProfile?: CompanyProfile | null;
  makeActive?: boolean;
  onSaved?: () => void;
} = {}) {
  const ws = useWorkspace();
  const sourceProf = initialProfile ?? ws.profile;
  const [form, setForm] = useState<CompanyProfile>(() => normalizeCompanyProfile(sourceProf));
  const [newKeyword, setNewKeyword] = useState("");
  const [newExpert, setNewExpert] = useState("");
  const [newCert, setNewCert] = useState("");
  const [projTitle, setProjTitle] = useState("");
  const [projDomain, setProjDomain] = useState<string>(EHM_SERVICE_VERTICALS[0]);
  const [projVal, setProjVal] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);

  useEffect(() => {
    const next = initialProfile ?? ws.profile;
    if (next) {
      setForm(normalizeCompanyProfile(next));
    }
  }, [initialProfile, ws.profile]);

  const keywords = form.verticals_and_keywords?.keywords ?? form.pastProjectKeywords ?? [];
  const verticals = form.verticals_and_keywords?.verticals ?? [];
  const certifications = form.certifications ?? [];
  const experts = form.key_experts ?? [];
  const locations = form.preferred_locations ?? [];
  const completedProjects = form.completed_projects ?? [];
  const ticket = form.ticket_size_range ?? { min_lakhs: 5, max_lakhs: 500, max_emd_lakhs: 15 };
  const isEhmCompany = !form.id || form.id === DEFAULT_EHM_PROFILE.id;
  const companyShort =
    (form.companyName ?? "EHM").replace(/\s+(?:Private\s+Limited|Pvt\.?\s*Ltd\.?|LLP)\b/gi, "").trim() || "Company";
  const verticalOptions = isEhmCompany
    ? EHM_SERVICE_VERTICALS
    : Array.from(new Set([...(form.verticals_and_keywords?.verticals ?? []), ...EHM_SERVICE_VERTICALS]));
  const suggestedKeywords = isEhmCompany
    ? SUGGESTED_EHM_KEYWORDS
    : Array.from(
        new Set([
          ...(form.verticals_and_keywords?.keywords ?? []),
          "software development",
          "web portal",
          "mobile application",
          "cloud hosting",
          "cybersecurity",
          "ERP",
          "database management",
          "server",
          "networking",
          "AI",
          "data analytics",
        ]),
      );

  const setKeywords = (nextKw: string[]) => {
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const item of nextKw) {
      const trimmed = item.replace(/\s+/g, " ").trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || seen.has(key)) continue;
      seen.add(key);
      clean.push(trimmed);
    }
    setSaveFeedback(null);
    setForm((f) => ({
      ...f,
      pastProjectKeywords: clean,
      verticals_and_keywords: {
        verticals: f.verticals_and_keywords?.verticals ?? EHM_SERVICE_VERTICALS,
        keywords: clean,
      },
    }));
  };

  const commitKeywordText = (raw: string) => {
    const parsed = parseKeywordInput(raw);
    if (parsed.length === 0) return;
    setKeywords([...keywords, ...parsed]);
  };

  const addKeyword = () => {
    commitKeywordText(newKeyword);
    setNewKeyword("");
  };

  const removeKeyword = (tag: string) => {
    setKeywords(keywords.filter((k) => k.toLowerCase() !== tag.toLowerCase()));
  };

  const toggleSuggestedKeyword = (kw: string) => {
    const exists = keywords.some((k) => k.toLowerCase() === kw.toLowerCase());
    if (exists) {
      removeKeyword(kw);
    } else {
      setKeywords([...keywords, kw]);
    }
  };

  const toggleVertical = (vertical: string) => {
    setSaveFeedback(null);
    const next = verticals.includes(vertical)
      ? verticals.filter((v) => v !== vertical)
      : [...verticals, vertical];
    setForm((f) => ({
      ...f,
      verticals_and_keywords: { verticals: next, keywords },
    }));
  };

  const toggleStringPill = (
    field: "certifications" | "preferred_locations" | "key_experts",
    value: string,
  ) => {
    setSaveFeedback(null);
    const cur = form[field] ?? [];
    const next = cur.includes(value) ? cur.filter((x) => x !== value) : [...cur, value];
    setForm((f) => ({ ...f, [field]: next }));
  };

  const addCompletedProject = () => {
    if (!projTitle.trim()) return;
    setSaveFeedback(null);
    const val = parseFloat(projVal);
    setForm((f) => ({
      ...f,
      completed_projects: [
        ...(f.completed_projects ?? []),
        {
          title: projTitle.trim(),
          domain: projDomain,
          value_lakhs: Number.isFinite(val) ? val : 0,
        },
      ],
    }));
    setProjTitle("");
    setProjVal("");
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      const normalized = normalizeCompanyProfile(form);
      const res = await saveProfilePersistence(normalized, makeActive);
      setForm(res.profile);
      setSaveFeedback(
        res.syncedToServer
          ? "✓ Saved & recalculated fit scores (synced to backend + browser)"
          : "✓ Saved & recalculated fit scores locally",
      );
      onSaved?.();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-4 space-y-5" data-testid="ehm-profile-form">
      {/* Pillar 1: Service Verticals & Editable Keywords */}
      <div className="rounded-lg border border-accent-200 bg-accent-50/30 p-4 space-y-3">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">
            1. {isEhmCompany ? "EHM" : companyShort} Service Verticals &amp; Target Keywords
          </h3>
          <p className="mt-0.5 text-[11px] text-ink-500">
            Select active service verticals and add or remove domain keywords matched across titles &amp; PDFs (35 pts).
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {verticalOptions.map((v) => {
            const active = verticals.includes(v);
            return (
              <button
                key={v}
                type="button"
                onClick={() => toggleVertical(v)}
                aria-pressed={active}
                className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                  active
                    ? "border-accent-500 bg-accent-600 text-white"
                    : "border-ink-200 bg-white text-ink-600 hover:border-accent-300"
                }`}
              >
                {active ? "✓ " : "+ "}
                {v}
              </button>
            );
          })}
        </div>

        <div>
          <div className="flex gap-2">
            <input
              type="text"
              value={newKeyword}
              onChange={(e) => setNewKeyword(e.target.value)}
              onPaste={(e) => {
                const pasted = e.clipboardData?.getData("text") ?? "";
                if (/[,;\r\n]/.test(pasted)) {
                  e.preventDefault();
                  commitKeywordText(`${newKeyword} ${pasted}`);
                  setNewKeyword("");
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addKeyword();
                }
              }}
              placeholder="Add keyword or phrase (e.g. Sewage Treatment Plant, Solar Plant) and press Enter"
              aria-label="Add target keyword"
              className="input min-w-0 flex-1 text-sm"
            />
            <button type="button" onClick={addKeyword} className="btn btn-primary shrink-0">
              Add keyword
            </button>
          </div>
          <p className="mt-1 text-[11px] text-ink-500">
            Supports Enter, Add keyword, or pasting comma/semicolon-separated phrases.
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Target keyword tags">
            {keywords.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-full border border-ink-200 bg-white px-2.5 py-0.5 text-xs font-medium text-ink-700"
              >
                <span>{tag}</span>
                <button
                  type="button"
                  onClick={() => removeKeyword(tag)}
                  aria-label={`Remove keyword ${tag}`}
                  className="ml-0.5 rounded-full text-ink-400 hover:text-red-600"
                >
                  ×
                </button>
              </span>
            ))}
          </div>

          <div className="mt-3 border-t border-accent-200/70 pt-2.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">
              Suggested {isEhmCompany ? "EHM" : companyShort} Keywords (click to toggle)
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1.5" aria-label={`Suggested ${isEhmCompany ? "EHM" : companyShort} Keywords`}>
              {suggestedKeywords.map((kw) => {
                const active = keywords.some((k) => k.toLowerCase() === kw.toLowerCase());
                return (
                  <button
                    key={kw}
                    type="button"
                    onClick={() => toggleSuggestedKeyword(kw)}
                    aria-pressed={active}
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                      active
                        ? "border-emerald-300 bg-emerald-50 text-emerald-700"
                        : "border-ink-200 bg-white text-ink-600 hover:border-accent-300"
                    }`}
                  >
                    {active ? "✓ " : "+ "}
                    {kw}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Pillars 2, 3, 4 */}
      <div className="grid gap-3 sm:grid-cols-4">
        <label className="text-xs font-medium text-ink-600">
          2. 3-Yr Avg Turnover (₹ Lakhs)
          <input
            type="number"
            min={0}
            value={form.avg_annual_turnover_lakhs ?? ""}
            onChange={(e) => {
              setSaveFeedback(null);
              const val = e.target.value ? Number(e.target.value) : 0;
              setForm((f) => ({ ...f, avg_annual_turnover_lakhs: val, turnover: val * 1e5 }));
            }}
            className="input mt-1 w-full"
          />
        </label>
        <label className="text-xs font-medium text-ink-600">
          3a. Years in Operation
          <input
            type="number"
            min={0}
            value={form.years_in_operation ?? ""}
            onChange={(e) => {
              setSaveFeedback(null);
              const val = e.target.value ? Number(e.target.value) : 0;
              setForm((f) => ({ ...f, years_in_operation: val, yearsInBusiness: val }));
            }}
            className="input mt-1 w-full"
          />
        </label>
        <label className="text-xs font-medium text-ink-600 sm:col-span-2">
          3b. Entity Type
          <select
            value={form.entity_type ?? "Private Limited"}
            onChange={(e) => {
              setSaveFeedback(null);
              setForm((f) => ({
                ...f,
                entity_type: e.target.value as CompanyProfile["entity_type"],
              }));
            }}
            className="input mt-1 w-full"
          >
            <option value="Private Limited">Private Limited</option>
            <option value="LLP">LLP</option>
            <option value="Proprietorship">Proprietorship</option>
          </select>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-6 rounded-md border border-ink-100 bg-ink-50/50 px-3.5 py-2.5">
        <span className="text-xs font-bold uppercase tracking-wide text-ink-500">4. Exemptions &amp; Registrations</span>
        <label className="flex items-center gap-2 text-sm text-ink-700">
          <input
            type="checkbox"
            checked={Boolean(form.msme_udyam ?? form.msme)}
            onChange={(e) => {
              setSaveFeedback(null);
              setForm((f) => ({ ...f, msme_udyam: e.target.checked, msme: e.target.checked }));
            }}
          />
          MSME / Udyam registered
        </label>
        <label className="flex items-center gap-2 text-sm text-ink-700">
          <input
            type="checkbox"
            checked={Boolean(form.dpiit_startup ?? form.startup)}
            onChange={(e) => {
              setSaveFeedback(null);
              setForm((f) => ({ ...f, dpiit_startup: e.target.checked, startup: e.target.checked }));
            }}
          />
          DPIIT Startup recognized
        </label>
      </div>

      {/* Pillar 5: Completed Past Projects */}
      <div className="rounded-lg border border-ink-200 p-4 space-y-2.5">
        <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">
          5. Completed Projects (Similar Work &amp; Experience Match)
        </h3>
        <ul className="space-y-1.5">
          {completedProjects.map((proj, idx) => (
            <li
              key={`${proj.title}-${idx}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-ink-100 bg-ink-50/50 px-3 py-1.5 text-xs"
            >
              <span className="font-medium text-ink-800">{proj.title}</span>
              <span className="flex items-center gap-2 text-ink-500">
                <span className="rounded bg-white px-2 py-0.5 ring-1 ring-ink-200">{proj.domain}</span>
                {proj.value_lakhs > 0 && <span className="font-semibold text-ink-700">₹{proj.value_lakhs} L</span>}
                <button
                  type="button"
                  onClick={() => {
                    setSaveFeedback(null);
                    setForm((f) => ({
                      ...f,
                      completed_projects: completedProjects.filter((_, i) => i !== idx),
                    }));
                  }}
                  aria-label={`Remove project ${proj.title}`}
                  className="text-ink-400 hover:text-red-600"
                >
                  ×
                </button>
              </span>
            </li>
          ))}
        </ul>
        <div className="grid gap-2 pt-1 sm:grid-cols-[1fr_13rem_6.5rem_auto]">
          <input
            value={projTitle}
            onChange={(e) => setProjTitle(e.target.value)}
            placeholder="Project title"
            className="input text-xs"
          />
          <select value={projDomain} onChange={(e) => setProjDomain(e.target.value)} className="input text-xs">
            {EHM_SERVICE_VERTICALS.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
          <input
            type="number"
            min={0}
            value={projVal}
            onChange={(e) => setProjVal(e.target.value)}
            placeholder="₹ Lakhs"
            className="input text-xs"
          />
          <button type="button" onClick={addCompletedProject} className="btn text-xs">
            + Add
          </button>
        </div>
      </div>

      {/* Pillar 6 & 7: Certifications & Key Experts */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-lg border border-ink-200 p-3.5 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">6. Certifications &amp; Compliance</h3>
          <div className="flex flex-wrap gap-1.5">
            {Array.from(new Set([...COMMON_CERTIFICATIONS, ...certifications])).map((c) => {
              const active = certifications.includes(c);
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => toggleStringPill("certifications", c)}
                  className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                    active ? "border-emerald-300 bg-emerald-50 text-emerald-700" : "border-ink-200 bg-white text-ink-500"
                  }`}
                >
                  {active ? "✓ " : "+ "}
                  {c}
                </button>
              );
            })}
          </div>
          <div className="flex gap-1.5 pt-1">
            <input
              value={newCert}
              onChange={(e) => setNewCert(e.target.value)}
              placeholder="Other empanelment"
              className="input min-w-0 flex-1 text-xs"
            />
            <button
              type="button"
              onClick={() => {
                if (!newCert.trim()) return;
                toggleStringPill("certifications", newCert.trim());
                setNewCert("");
              }}
              className="btn text-xs"
            >
              Add
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-ink-200 p-3.5 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">7. Key In-House Experts</h3>
          <div className="flex flex-wrap gap-1.5">
            {experts.map((ex) => (
              <span
                key={ex}
                className="inline-flex items-center gap-1 rounded-full border border-ink-200 bg-ink-50 px-2.5 py-0.5 text-xs text-ink-700"
              >
                {ex}
                <button
                  type="button"
                  onClick={() => toggleStringPill("key_experts", ex)}
                  className="text-ink-400 hover:text-red-600"
                  aria-label={`Remove expert ${ex}`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-1.5 pt-1">
            <input
              value={newExpert}
              onChange={(e) => setNewExpert(e.target.value)}
              placeholder="Add specialist role"
              className="input min-w-0 flex-1 text-xs"
            />
            <button
              type="button"
              onClick={() => {
                if (!newExpert.trim()) return;
                toggleStringPill("key_experts", newExpert.trim());
                setNewExpert("");
              }}
              className="btn text-xs"
            >
              Add
            </button>
          </div>
        </div>
      </div>

      {/* Pillar 8, 9, 10 */}
      <div className="rounded-lg border border-ink-200 p-4 space-y-3">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">8. Preferred Locations &amp; Portals</h3>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {Array.from(new Set([...COMMON_LOCATIONS, ...locations])).map((loc) => {
              const active = locations.includes(loc);
              return (
                <button
                  key={loc}
                  type="button"
                  onClick={() => toggleStringPill("preferred_locations", loc)}
                  className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                    active ? "border-sky-300 bg-sky-50 text-sky-700" : "border-ink-200 bg-white text-ink-500"
                  }`}
                >
                  {active ? "✓ " : "+ "}
                  {loc}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-3 border-t border-ink-100 pt-3 sm:grid-cols-3">
          <label className="text-xs font-medium text-ink-600">
            9a. Min Ticket Size (₹ Lakhs)
            <input
              type="number"
              min={0}
              value={ticket.min_lakhs}
              onChange={(e) => {
                setSaveFeedback(null);
                const v = Number(e.target.value || 0);
                setForm((f) => ({
                  ...f,
                  ticket_size_range: { ...ticket, min_lakhs: v },
                  minContractSize: v * 1e5,
                }));
              }}
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-ink-600">
            9b. Max Ticket Size (₹ Lakhs)
            <input
              type="number"
              min={0}
              value={ticket.max_lakhs}
              onChange={(e) => {
                setSaveFeedback(null);
                const v = Number(e.target.value || 0);
                setForm((f) => ({
                  ...f,
                  ticket_size_range: { ...ticket, max_lakhs: v },
                  maxContractSize: v * 1e5,
                }));
              }}
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-ink-600">
            9c. Max EMD Comfort (₹ Lakhs)
            <input
              type="number"
              min={0}
              value={ticket.max_emd_lakhs}
              onChange={(e) => {
                setSaveFeedback(null);
                const v = Number(e.target.value || 0);
                setForm((f) => ({
                  ...f,
                  ticket_size_range: { ...ticket, max_emd_lakhs: v },
                }));
              }}
              className="input mt-1 w-full"
            />
          </label>
        </div>

        <div className="border-t border-ink-100 pt-3 space-y-2">
          <label className="flex items-center gap-2 text-sm font-medium text-ink-800">
            <input
              type="checkbox"
              checked={form.jv_consortium_open !== false}
              onChange={(e) => {
                setSaveFeedback(null);
                setForm((f) => ({ ...f, jv_consortium_open: e.target.checked }));
              }}
            />
            10. Open to Joint Venture / Consortium partnerships on large tenders
          </label>
          <input
            value={form.jv_consortium_notes ?? ""}
            onChange={(e) => {
              setSaveFeedback(null);
              setForm((f) => ({ ...f, jv_consortium_notes: e.target.value }));
            }}
            placeholder="JV / Consortium strategy notes"
            className="input w-full text-xs"
          />
        </div>
      </div>

      {/* Relevance Score Thresholds (owned per company profile) */}
      <div className="rounded-lg border border-ink-200 bg-slate-50/70 p-4 space-y-2.5" data-testid="profile-thresholds">
        <h3 className="text-xs font-bold uppercase tracking-wide text-ink-700">
          Relevance Score Thresholds
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium text-emerald-800">
            Must File Cutoff (default 80+)
            <input
              type="number"
              min={50}
              max={99}
              value={form.must_file_threshold ?? 80}
              onChange={(e) => {
                setSaveFeedback(null);
                setForm((f) => ({ ...f, must_file_threshold: Number(e.target.value || 80) }));
              }}
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-amber-800">
            May File Cutoff (default 60–79)
            <input
              type="number"
              min={20}
              max={95}
              value={form.may_file_threshold ?? 60}
              onChange={(e) => {
                setSaveFeedback(null);
                setForm((f) => ({ ...f, may_file_threshold: Number(e.target.value || 60) }));
              }}
              className="input mt-1 w-full"
            />
          </label>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void handleSave()} disabled={saving} className="btn btn-primary">
          {saving ? "Saving…" : "Save & Recalculate Fit Scores"}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            const payload = normalizeCompanyProfile(form);
            downloadBlob(
              new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
              "company-profile.json",
            );
          }}
        >
          Export CLI profile (JSON)
        </button>
        {saveFeedback && (
          <span className="text-xs font-semibold text-emerald-700" role="status">
            {saveFeedback}
          </span>
        )}
      </div>
    </div>
  );
}
