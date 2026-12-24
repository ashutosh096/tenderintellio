import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ProfileFields } from "./Profile";
import { useData } from "../App";
import ExportModal from "../components/ExportModal";
import { formatPortalLabel } from "../components/FilterBar";
import { HighlightText } from "../components/HighlightText";
import { exportTendersFile, type ExportTenderInput } from "../lib/excelExport";
import { buildHighlightRegex, decomposeQuery, searchableText, textMatchesDecomposed } from "../lib/search";
import {
  classifyEhmCategory,
  computeDeepFitScore,
  EHM_CATEGORIES,
  evaluateProfileVerdict,
  type DeepFitScoreResult,
  type ProfileVerdictResult,
} from "../lib/match";
import {
  DEFAULT_PAGE_SIZE,
  normalizePageSize,
  PaginationNav,
  PaginationSummaryControls,
  paginateSlice,
  type PageSizeOption,
} from "../components/PaginationBar";
import { cleanTenderTitle, isTenderClosed, relativeDeadline, resolveEstimatedValue } from "../lib/format";
import { useWorkspace, useSyncPrefs, type CompanyProfile } from "../lib/store";
import type { RecommendationTier, TenderDoc } from "../lib/types";

export type TierFilter = "ALL" | "RECOMMENDED" | "MUST_FILE" | "MAY_FILE";
export type ForYouViewMode = "for_today" | "all";

export const FOR_TODAY_LIMIT = 20;

export interface RankedForYouItem {
  doc: TenderDoc;
  deep: DeepFitScoreResult;
  ev: ProfileVerdictResult;
  vertical: string;
  stateLabel: string;
}

export interface ForYouFilterOptions {
  categories: string[];
  verticalCounts: Map<string, number>;
  mustCount: number;
  mayCount: number;
  sources: { id: string; label: string; count: number }[];
  states: { name: string; count: number }[];
}

export function isEhmProfile(profile: CompanyProfile | null): boolean {
  if (!profile) return true;
  if (!profile.id || profile.id === "ehm-consultancy-pvt-ltd") return true;
  const verts = profile.verticals_and_keywords?.verticals ?? [];
  return verts.some((v) => (EHM_CATEGORIES as readonly string[]).includes(v) && v !== "General / Other");
}

export function classifyProfileCategory(
  doc: TenderDoc,
  profile: CompanyProfile | null,
  matchedKeywords: string[] = [],
): string {
  if (isEhmProfile(profile)) {
    return classifyEhmCategory(doc);
  }
  const verts = profile?.verticals_and_keywords?.verticals ?? [];
  if (verts.length === 0) return "General / Other";
  const text = `${cleanTenderTitle(doc.title, "")} ${doc.category ?? ""} ${doc.description ?? ""} ${matchedKeywords.join(" ")}`.toLowerCase();
  const stop = new Set(["and", "for", "with", "of", "the", "services", "service", "support", "compliance", "solutions"]);
  let bestVert = "";
  let bestHits = 0;
  for (const v of verts) {
    const tokens = v
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2 && !stop.has(t));
    // Extra IT cluster aliases per vertical name
    const aliases: string[] = [...tokens];
    if (/software|web|mobile/i.test(v)) aliases.push("software", "portal", "website", "app", "application", "erp");
    if (/cloud|hosting/i.test(v)) aliases.push("cloud", "aws", "azure", "server", "storage", "database");
    if (/cyber|security/i.test(v)) aliases.push("cyber", "security", "vapt", "firewall", "cert");
    if (/ai|analytics|erp/i.test(v)) aliases.push("ai", "analytics", "erp", "crm", "gis", "data");
    if (/managed|amc|support|infrastructure/i.test(v)) aliases.push("amc", "network", "networking", "computer", "workstation", "laptop", "bandwidth");
    let hits = 0;
    for (const tok of new Set(aliases)) {
      if (tok.length <= 3 ? new RegExp(`(?:^|[^a-z0-9])${tok}(?:[^a-z0-9]|$)`).test(text) : text.includes(tok)) {
        hits++;
      }
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestVert = v;
    }
  }
  return bestHits > 0 ? bestVert : "General / Other";
}

export interface ForYouMatchResult {
  openAll: RankedForYouItem[];
  filteredOpen: RankedForYouItem[];
  visibleOpen: RankedForYouItem[];
  closedRanked: RankedForYouItem[];
  options: ForYouFilterOptions;
}

export function normalizeStateLabel(state?: string | null): string {
  const s = (state ?? "").trim();
  if (!s || /^pan-?india\s*\/\s*central$/i.test(s) || /^central\s*\/\s*pan-?india$/i.test(s)) {
    return "Central / Pan-India";
  }
  return s;
}

export function computeForYouMatches(
  docs: TenderDoc[],
  profile: CompanyProfile | null,
  params: {
    searchQuery?: string;
    keywordChips?: string[];
    matchOp?: "AND" | "OR";
    viewMode?: ForYouViewMode;
    selectedVertical?: string;
    tierFilter?: TierFilter;
    selectedSource?: string;
    selectedState?: string;
    autoHideExpired?: boolean;
    nowMs?: number;
  } = {},
): ForYouMatchResult {
  const emptyOptions: ForYouFilterOptions = {
    categories: [],
    verticalCounts: new Map<string, number>(),
    mustCount: 0,
    mayCount: 0,
    sources: [],
    states: [],
  };
  if (!profile) {
    return { openAll: [], filteredOpen: [], visibleOpen: [], closedRanked: [], options: emptyOptions };
  }

  const searchQuery = (params.searchQuery ?? "").trim();
  const keywordChips = params.keywordChips ?? [];
  const matchOp = params.matchOp ?? "AND";
  const viewMode = params.viewMode ?? "for_today";
  const selectedVertical = params.selectedVertical ?? "ALL";
  const tierFilter = params.tierFilter ?? (viewMode === "for_today" ? "MUST_FILE" : "ALL");
  const selectedSource = params.selectedSource ?? "ALL";
  const selectedState = params.selectedState ?? "ALL";
  const autoHideExpired = params.autoHideExpired ?? true;
  const nowMs = params.nowMs ?? Date.now();

  const decomposed = decomposeQuery(searchQuery, keywordChips);
  const matchesSearch = (d: TenderDoc, matchedKeywords: string[]) => {
    if (decomposed.altGroups.length === 0) return true;
    const hay = `${searchableText(d)} ${matchedKeywords.join(" ")}`;
    return textMatchesDecomposed(hay, decomposed, matchOp);
  };

  const isExpired = (d: TenderDoc) => isTenderClosed(d.status, d.closing_at, nowMs);

  // For You & Must File default strictly to Open Only so expired tenders never pollute active recommendations.
  const openAll: RankedForYouItem[] = docs
    .filter((d) => (!isExpired(d) && (d.status === "active" || d.status === "unknown")) || (!autoHideExpired && !isExpired(d)))
    .map((d) => {
      const deep = computeDeepFitScore(d, profile);
      return {
        doc: d,
        deep,
        ev: evaluateProfileVerdict(d, profile),
        vertical: classifyProfileCategory(d, profile, deep.matched_keywords),
        stateLabel: normalizeStateLabel(d.state),
      };
    })
    .filter((x) => matchesSearch(x.doc, x.deep.matched_keywords))
    .sort(
      (a, b) =>
        b.deep.fit_score - a.deep.fit_score ||
        b.deep.matched_keywords.length - a.deep.matched_keywords.length,
    );

  const ehmMode = isEhmProfile(profile);
  const configuredCats = ehmMode
    ? [...EHM_CATEGORIES]
    : Array.from(new Set([...(profile.verticals_and_keywords?.verticals ?? []), "General / Other"]));
  const verticalCounts = new Map<string, number>();
  const sourceCounts = new Map<string, number>();
  const stateCounts = new Map<string, number>();
  let mustCount = 0;
  let mayCount = 0;

  for (const row of openAll) {
    verticalCounts.set(row.vertical, (verticalCounts.get(row.vertical) ?? 0) + 1);
    if (row.deep.recommendation_tier === "MUST_FILE") mustCount++;
    else if (row.deep.recommendation_tier === "MAY_FILE") mayCount++;
    if (row.doc.source) {
      sourceCounts.set(row.doc.source, (sourceCounts.get(row.doc.source) ?? 0) + 1);
    }
    stateCounts.set(row.stateLabel, (stateCounts.get(row.stateLabel) ?? 0) + 1);
  }

  const sources = Array.from(sourceCounts.entries())
    .map(([id, count]) => ({ id, label: formatPortalLabel(id), count }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const states = Array.from(stateCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const matchesDropdowns = (x: RankedForYouItem) =>
    (selectedVertical === "ALL" || x.vertical === selectedVertical) &&
    (tierFilter === "ALL" ||
      (tierFilter === "RECOMMENDED"
        ? x.deep.recommendation_tier === "MUST_FILE" || x.deep.recommendation_tier === "MAY_FILE"
        : x.deep.recommendation_tier === tierFilter)) &&
    (selectedSource === "ALL" || x.doc.source === selectedSource) &&
    (selectedState === "ALL" || x.stateLabel === selectedState);

  const filteredOpen = openAll.filter(matchesDropdowns);
  const visibleOpen = viewMode === "for_today" ? filteredOpen.slice(0, FOR_TODAY_LIMIT) : filteredOpen;

  const closedRanked: RankedForYouItem[] = !autoHideExpired
    ? []
    : docs
    .filter((d) => isExpired(d))
    .map((d) => {
      const deep = computeDeepFitScore(d, profile);
      return {
        doc: d,
        deep,
        ev: evaluateProfileVerdict(d, profile),
        vertical: classifyProfileCategory(d, profile, deep.matched_keywords),
        stateLabel: normalizeStateLabel(d.state),
      };
    })
    .filter(
      (x) =>
        matchesSearch(x.doc, x.deep.matched_keywords) &&
        (x.deep.fit_score >= 40 || x.deep.matched_keywords.length > 0) &&
        matchesDropdowns(x),
    )
    .sort(
      (a, b) =>
        b.deep.fit_score - a.deep.fit_score ||
        b.deep.matched_keywords.length - a.deep.matched_keywords.length,
    );

  return {
    openAll,
    filteredOpen,
    visibleOpen,
    closedRanked,
    options: {
      categories: configuredCats,
      verticalCounts,
      mustCount,
      mayCount,
      sources,
      states,
    },
  };
}

function tierBadgeProps(tier: RecommendationTier) {
  if (tier === "MUST_FILE") {
    return {
      label: "Must File",
      cls: "border border-emerald-200 bg-emerald-50 text-emerald-700",
    };
  }
  if (tier === "MAY_FILE") {
    return {
      label: "May File",
      cls: "border border-amber-200 bg-amber-50 text-amber-700",
    };
  }
  return {
    label: "Low Fit",
    cls: "border border-ink-200 bg-ink-100 text-ink-600",
  };
}

export function ForYouControls({
  viewMode,
  selectedVertical,
  tierFilter,
  selectedSource,
  selectedState,
  mustThreshold,
  mayThreshold,
  totalOpenCount,
  filteredTotalCount,
  visibleCount,
  options,
  onSelectMode,
  onChangeVertical,
  onChangeTier,
  onChangeSource,
  onChangeState,
  onReset,
  onViewAll,
  onOpenExport,
}: {
  viewMode: ForYouViewMode;
  selectedVertical: string;
  tierFilter: TierFilter;
  selectedSource: string;
  selectedState: string;
  mustThreshold: number;
  mayThreshold: number;
  totalOpenCount: number;
  filteredTotalCount: number;
  visibleCount: number;
  options: ForYouFilterOptions;
  onSelectMode: (mode: ForYouViewMode) => void;
  onChangeVertical: (v: string) => void;
  onChangeTier: (t: TierFilter) => void;
  onChangeSource: (s: string) => void;
  onChangeState: (st: string) => void;
  onReset: () => void;
  onViewAll: () => void;
  onOpenExport?: () => void;
}) {
  const defaultTier: TierFilter = viewMode === "for_today" ? "RECOMMENDED" : "ALL";
  const hasActiveFilter =
    selectedVertical !== "ALL" ||
    (tierFilter !== defaultTier && !(viewMode === "for_today" && tierFilter === "MUST_FILE")) ||
    selectedSource !== "ALL" ||
    selectedState !== "ALL";

  const tierText =
    tierFilter === "MUST_FILE"
      ? "Must File"
      : tierFilter === "MAY_FILE"
        ? "May File"
        : tierFilter === "RECOMMENDED"
          ? "Recommended"
          : "matched";

  return (
    <div className="mt-4 space-y-3">
      {/* Primary For Today vs All Segmented Toggle + Summary */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5"
          role="group"
          aria-label="Opportunity view mode"
          data-testid="foryou-mode-toggle"
        >
          <button
            type="button"
            onClick={() => onSelectMode("for_today")}
            aria-pressed={viewMode === "for_today"}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
              viewMode === "for_today"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            For Today
          </button>
          <button
            type="button"
            onClick={() => onSelectMode("all")}
            aria-pressed={viewMode === "all"}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
              viewMode === "all"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            All ({totalOpenCount})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-500" data-testid="foryou-mode-summary">
          {viewMode === "for_today" ? (
            <>
              <span>
                Showing top {visibleCount}
                {filteredTotalCount > visibleCount ? ` of ${filteredTotalCount}` : ""} {tierText} opportunities for today
              </span>
              <button
                type="button"
                onClick={onViewAll}
                className="font-semibold text-accent-600 hover:underline"
              >
                View all matches →
              </button>
            </>
          ) : (
            <span>Showing all {filteredTotalCount} matched opportunities</span>
          )}
        </div>
      </div>

      {/* 4 Clean Inline Dropdown Filters */}
      <div
        className="flex flex-wrap items-center gap-2"
        role="group"
        aria-label="Filter opportunities"
        data-testid="foryou-dropdown-filters"
      >
        <select
          aria-label="Category / Vertical"
          value={selectedVertical}
          onChange={(e) => onChangeVertical(e.target.value)}
          className="input !py-1.5 text-xs"
        >
          <option value="ALL">All Categories ({totalOpenCount})</option>
          {[...(options.categories.length > 0 ? options.categories : [...EHM_CATEGORIES])]
            .sort((a, b) => a.localeCompare(b))
            .map((cat) => (
              <option key={cat} value={cat}>
                {cat} ({options.verticalCounts.get(cat) ?? 0})
              </option>
            ))}
        </select>

        <select
          aria-label="Match Tier"
          value={tierFilter}
          onChange={(e) => onChangeTier(e.target.value as TierFilter)}
          className="input !py-1.5 text-xs"
        >
          <option value="ALL">All Match Tiers ({totalOpenCount})</option>
          <option value="RECOMMENDED">
            Recommended ({mayThreshold}+) ({options.mustCount + options.mayCount})
          </option>
          <option value="MUST_FILE">
            Must File ({mustThreshold}+) ({options.mustCount})
          </option>
          <option value="MAY_FILE">
            May File ({mayThreshold}–{mustThreshold - 1}) ({options.mayCount})
          </option>
        </select>

        <select
          aria-label="Source / Portal"
          value={selectedSource}
          onChange={(e) => onChangeSource(e.target.value)}
          className="input !py-1.5 text-xs"
        >
          <option value="ALL">All Sources</option>
          {options.sources.map((src) => (
            <option key={src.id} value={src.id}>
              {src.label} ({src.count})
            </option>
          ))}
        </select>

        <select
          aria-label="State / Region"
          value={selectedState}
          onChange={(e) => onChangeState(e.target.value)}
          className="input !py-1.5 text-xs"
        >
          <option value="ALL">All States</option>
          {options.states.map((st) => (
            <option key={st.name} value={st.name}>
              {st.name} ({st.count})
            </option>
          ))}
        </select>

        {hasActiveFilter && (
          <button
            type="button"
            onClick={onReset}
            className="px-1.5 text-xs font-medium text-accent-600 hover:underline"
          >
            Reset
          </button>
        )}

        <button
          type="button"
          onClick={onOpenExport}
          disabled={filteredTotalCount === 0 || !onOpenExport}
          data-testid="open-export-modal"
          className="btn ml-auto !py-1.5 text-xs !border-slate-300 !bg-white font-semibold !text-slate-800 hover:!bg-slate-50 disabled:opacity-50"
        >
          Export
        </button>
      </div>
    </div>
  );
}

/** Personal briefing (spec #33): ranked locally using 10-point weighted scoring. */
export default function ForYou() {
  const { docs, loading } = useData();
  const ws = useWorkspace();
  const syncPrefs = useSyncPrefs();
  const [sp, setSp] = useSearchParams();
  const [showSetup, setShowSetup] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const [viewMode, setViewMode] = useState<ForYouViewMode>("for_today");
  const [selectedVertical, setSelectedVertical] = useState<string>("ALL");
  const [tierFilter, setTierFilter] = useState<TierFilter>("RECOMMENDED");
  const [selectedSource, setSelectedSource] = useState<string>("ALL");
  const [selectedState, setSelectedState] = useState<string>("ALL");
  const [showExportModal, setShowExportModal] = useState(false);

  const searchQuery = (sp.get("q") ?? "").trim();
  const keywordChips = useMemo(
    () =>
      Array.from(
        new Set(
          sp
            .getAll("kw")
            .flatMap((s) => s.split(","))
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ),
    [sp],
  );
  const matchOp: "AND" | "OR" = sp.get("op")?.toLowerCase() === "or" ? "OR" : "AND";
  const hasSearchFilter = Boolean(searchQuery || keywordChips.length > 0);
  const searchDisplayLabel = [...keywordChips, ...(searchQuery ? [searchQuery] : [])].join(
    matchOp === "OR" ? " OR " : " + ",
  );
  const highlightRx = useMemo(
    () => buildHighlightRegex(keywordChips, searchQuery),
    [keywordChips, searchQuery],
  );
  const mustThreshold = ws.profile?.must_file_threshold ?? 80;
  const mayThreshold = ws.profile?.may_file_threshold ?? 60;
  const effectiveTierFilter: TierFilter =
    hasSearchFilter && tierFilter === "RECOMMENDED" ? "ALL" : tierFilter;
  const effectiveViewMode: ForYouViewMode = hasSearchFilter ? "all" : viewMode;

  const { openAll, filteredOpen, visibleOpen, closedRanked, options } = useMemo(
    () =>
      computeForYouMatches(docs, ws.profile, {
        searchQuery,
        keywordChips,
        matchOp,
        viewMode: effectiveViewMode,
        selectedVertical,
        tierFilter: effectiveTierFilter,
        selectedSource,
        selectedState,
        autoHideExpired: syncPrefs.autoHideExpired,
      }),
    [
      docs,
      ws.profile,
      searchQuery,
      keywordChips,
      matchOp,
      effectiveViewMode,
      selectedVertical,
      effectiveTierFilter,
      selectedSource,
      selectedState,
      syncPrefs.autoHideExpired,
    ],
  );

  const rawPage = sp.get("page") ?? "1";
  const perPage: PageSizeOption = normalizePageSize(sp.get("perPage") ?? DEFAULT_PAGE_SIZE);

  const resetPageInUrl = () => {
    if (!sp.has("page") || sp.get("page") === "1") return;
    const next = new URLSearchParams(sp);
    next.set("page", "1");
    setSp(next, { replace: true });
  };

  const setPageInUrl = (nextPage: number, nextPerPage: PageSizeOption = perPage) => {
    const next = new URLSearchParams(sp);
    next.set("page", String(Math.max(1, nextPage)));
    if (nextPerPage !== DEFAULT_PAGE_SIZE) next.set("perPage", String(nextPerPage));
    else next.delete("perPage");
    setSp(next);
  };

  const handleSelectMode = (nextMode: ForYouViewMode) => {
    setViewMode(nextMode);
    setTierFilter(nextMode === "for_today" ? "RECOMMENDED" : "ALL");
    resetPageInUrl();
  };

  const handleReset = () => {
    setSelectedVertical("ALL");
    setTierFilter(viewMode === "for_today" ? "RECOMMENDED" : "ALL");
    setSelectedSource("ALL");
    setSelectedState("ALL");
    resetPageInUrl();
  };

  const handleViewAll = () => {
    setViewMode("all");
    setTierFilter("ALL");
    resetPageInUrl();
  };

  const orderedDisplayItems = useMemo(() => {
    const must = visibleOpen.filter((x) => x.deep.recommendation_tier === "MUST_FILE");
    const may = visibleOpen.filter((x) => x.deep.recommendation_tier === "MAY_FILE");
    const low =
      effectiveTierFilter === "ALL"
        ? visibleOpen.filter(
            (x) =>
              x.deep.recommendation_tier === "LOW_FIT" &&
              (x.deep.matched_keywords.length > 0 || hasSearchFilter),
          )
        : [];
    return [...must, ...may, ...low];
  }, [visibleOpen, effectiveTierFilter, hasSearchFilter]);

  const { pageItems, page: currentPage, totalPages, startNum, endNum, total: totalDisplayCount } = useMemo(
    () => paginateSlice(orderedDisplayItems, rawPage, perPage),
    [orderedDisplayItems, rawPage, perPage],
  );

  const mustFileItems = pageItems.filter((x) => x.deep.recommendation_tier === "MUST_FILE");
  const mayFileItems = pageItems.filter((x) => x.deep.recommendation_tier === "MAY_FILE");
  const lowFitKeywordItems = pageItems.filter((x) => x.deep.recommendation_tier === "LOW_FIT");

  const totalMustCount = visibleOpen.filter((x) => x.deep.recommendation_tier === "MUST_FILE").length;
  const totalMayCount = visibleOpen.filter((x) => x.deep.recommendation_tier === "MAY_FILE").length;
  const totalLowCount =
    effectiveTierFilter === "ALL"
      ? visibleOpen.filter(
          (x) =>
            x.deep.recommendation_tier === "LOW_FIT" &&
            (x.deep.matched_keywords.length > 0 || hasSearchFilter),
        ).length
      : 0;

  const forYouExportItems: ExportTenderInput[] = useMemo(
    () =>
      filteredOpen.map(({ doc, deep, vertical }) => ({
        doc,
        fit_score: deep.fit_score,
        recommendation:
          deep.recommendation_tier === "MUST_FILE"
            ? "Must File"
            : deep.recommendation_tier === "MAY_FILE"
              ? "May File"
              : "Low Fit",
        vertical,
        matched_keywords: deep.matched_keywords,
        noise_excluded: deep.noise_excluded,
      })),
    [filteredOpen],
  );

  if (loading) return null;

  if (!ws.profile) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-10">
        <h1 className="text-xl font-bold text-ink-900">Opportunities for you</h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-600">
          Configure your active company’s 10-pillar capability profile to rank opportunities locally (0–100 score).
        </p>
        <ProfileForm />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-ink-900">Today’s opportunities for you</h1>
          <p className="mt-0.5 text-sm text-ink-500">
            Matched for <strong className="font-semibold text-ink-800">{ws.profile.companyName || "Active Company"}</strong> (0–100) across Domain (35), Financial (20), Experience (20), Compliance (15), and Geography/Ticket (10).
          </p>
        </div>
        <button onClick={() => setShowSetup((v) => !v)} className="btn shrink-0">
          {showSetup ? "Close editor" : "Edit profile"}
        </button>
      </div>

      {showSetup && (
        <div className="card mt-4 p-4">
          <ProfileForm onDone={() => setShowSetup(false)} />
        </div>
      )}

      {hasSearchFilter && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-ink-600">
          <span className="rounded-full border border-accent-200 bg-accent-50 px-2.5 py-1 font-medium text-accent-800">
            Filtered by: “{searchDisplayLabel}” ({matchOp === "OR" ? "Match Any" : "Match All"})
          </span>
          <button
            type="button"
            onClick={() => {
              const next = new URLSearchParams(sp);
              next.delete("q");
              next.delete("kw");
              next.delete("op");
              setSp(next, { replace: true });
            }}
            className="font-medium text-accent-600 hover:underline"
          >
            Clear search
          </button>
        </div>
      )}

      <ForYouControls
        viewMode={effectiveViewMode}
        selectedVertical={selectedVertical}
        tierFilter={effectiveTierFilter}
        selectedSource={selectedSource}
        selectedState={selectedState}
        mustThreshold={mustThreshold}
        mayThreshold={mayThreshold}
        totalOpenCount={openAll.length}
        filteredTotalCount={filteredOpen.length}
        visibleCount={visibleOpen.length}
        options={options}
        onSelectMode={handleSelectMode}
        onChangeVertical={(v) => {
          setSelectedVertical(v);
          resetPageInUrl();
        }}
        onChangeTier={(t) => {
          setTierFilter(t);
          resetPageInUrl();
        }}
        onChangeSource={(s) => {
          setSelectedSource(s);
          resetPageInUrl();
        }}
        onChangeState={(st) => {
          setSelectedState(st);
          resetPageInUrl();
        }}
        onReset={handleReset}
        onViewAll={handleViewAll}
        onOpenExport={() => setShowExportModal(true)}
      />

      {totalDisplayCount > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <PaginationSummaryControls
            startNum={startNum}
            endNum={endNum}
            total={totalDisplayCount}
            perPage={perPage}
            onChangePerPage={(nextSize) => setPageInUrl(1, nextSize)}
          />
        </div>
      )}

      {hasSearchFilter && visibleOpen.length === 0 && closedRanked.length === 0 ? (
        <div className="mt-4 card p-6 text-center" data-testid="search-empty-state">
          <p className="text-sm font-semibold text-ink-900">
            No matching tenders found in your connected sources for &apos;{searchDisplayLabel}&apos;.
          </p>
          <p className="mt-1 text-xs text-ink-500">
            Try another keyword, remove a keyword chip, or switch to Match Any (OR).
          </p>
        </div>
      ) : (
        <>
          <MatchGroup
            title={`Must File (${mustThreshold}+) — ${totalMustCount}`}
            items={mustFileItems}
            highlightRx={highlightRx}
            emptyHint={
              mayFileItems.length === 0 && lowFitKeywordItems.length === 0
                ? "No tenders currently match these filters — try clicking Reset or adjusting your keywords in Profile."
                : ""
            }
          />
          <MatchGroup
            title={`May File (${mayThreshold}–${mustThreshold - 1}) — ${totalMayCount}`}
            items={mayFileItems}
            highlightRx={highlightRx}
            emptyHint=""
          />
          {effectiveTierFilter === "ALL" && (
            <MatchGroup
              title={`Other keyword matches (< ${mayThreshold}) — ${totalLowCount}`}
              items={lowFitKeywordItems}
              highlightRx={highlightRx}
              emptyHint=""
            />
          )}
          <div className="mt-5">
            <PaginationNav
              page={currentPage}
              totalPages={totalPages}
              onPageChange={(nextPage) => setPageInUrl(nextPage)}
            />
          </div>
        </>
      )}
      {closedRanked.length > 0 && (
        <div className="mt-5">
          <button onClick={() => setShowClosed((v) => !v)} className="btn text-xs">
            {showClosed ? "Hide expired/closed matches" : `Show ${closedRanked.length} expired/closed matches`}
          </button>
          {showClosed && (
            <MatchGroup
              title={`${closedRanked.length} expired / closed matches`}
              items={closedRanked}
              highlightRx={highlightRx}
              emptyHint=""
              muted
            />
          )}
        </div>
      )}

      {(visibleOpen.length > 0 || closedRanked.length > 0) && (
        <>
          <h2 className="mt-8 text-sm font-semibold uppercase tracking-wide text-ink-500">10-Point Fit Scoring Model</h2>
          <p className="mt-1 text-xs leading-relaxed text-ink-400">
            Scores are deterministic (0–100): Domain &amp; Scope Alignment (35 pts), Financial &amp; Turnover Eligibility
            (20 pts), Past Similar Work &amp; Experience (20 pts), Certifications &amp; Compliance (15 pts), and
            Geography &amp; Ticket Size Fit (10 pts). Configure thresholds in Profile.
          </p>
        </>
      )}

      <ExportModal
        open={showExportModal}
        items={forYouExportItems}
        sourceView="for_you"
        onClose={() => setShowExportModal(false)}
        onExport={async ({ format, count }) => {
          await exportTendersFile({
            items: forYouExportItems,
            format,
            count,
            includeFit: true,
            sourceView: "for_you",
          });
        }}
      />
    </div>
  );
}

export function MatchGroup({
  title,
  items,
  emptyHint,
  muted = false,
  highlightRx = null,
}: {
  title: string;
  items: { doc: TenderDoc; deep: DeepFitScoreResult; ev: ProfileVerdictResult; vertical: string }[];
  emptyHint: string;
  muted?: boolean;
  highlightRx?: RegExp | null;
}) {
  if (items.length === 0) {
    return emptyHint ? <p className="mt-4 card p-3 text-sm text-ink-400">{emptyHint}</p> : null;
  }
  return (
    <section className="mt-5">
      <h2 className="mb-2.5 text-sm font-semibold uppercase tracking-wide text-ink-500">{title}</h2>
      <ul className={`space-y-3 ${muted ? "opacity-80" : ""}`} data-testid="foryou-card-list">
        {items.map(({ doc, deep, vertical }) => {
          const badge = tierBadgeProps(deep.recommendation_tier);
          const closed = isTenderClosed(doc.status, doc.closing_at);
          return (
            <li
              key={doc.id}
              data-testid="foryou-tender-card"
              className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs transition hover:border-blue-300"
            >
              <Link to={`/tender/${doc.id}`} className="group block">
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-semibold text-slate-900 group-hover:text-blue-700">
                        <HighlightText text={cleanTenderTitle(doc.title, doc.id)} highlightRx={highlightRx} />
                      </span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${badge.cls}`}>
                        {badge.label}
                      </span>
                      <span className="rounded bg-ink-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-700">
                        {vertical}
                      </span>
                      {closed && (
                        <span className="rounded bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-red-700 ring-1 ring-red-200">
                          Closed
                        </span>
                      )}
                      {!closed && doc.status === "unknown" && (
                        <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-sky-700">
                          Open notice
                        </span>
                      )}
                    </span>
                    <span className="mt-1 block text-xs text-ink-500">
                      <HighlightText text={doc.authority ?? ""} highlightRx={highlightRx} />
                      {doc.state ? ` · ${doc.state}` : ""}
                      {(() => {
                        const valInfo = resolveEstimatedValue(doc.value, doc.emd, doc.value_estimated_from_emd);
                        return valInfo.label ? ` · ${valInfo.label}` : "";
                      })()}
                      {" · "}
                      {doc.closing_at ? relativeDeadline(doc.closing_at) : "Closing date not listed"}
                    </span>
                    {deep.matched_keywords.length > 0 && (
                      <span className="mt-2 flex flex-wrap gap-1">
                        {deep.matched_keywords.slice(0, 6).map((kw) => (
                          <span
                            key={kw}
                            className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700"
                          >
                            {kw}
                          </span>
                        ))}
                      </span>
                    )}
                    {deep.eligibility_gaps.length > 0 && (
                      <span className="mt-1 block truncate text-xs text-amber-700">
                        Gap: {deep.eligibility_gaps[0]}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-right">
                    <span
                      className={`text-sm font-bold ${
                        deep.recommendation_tier === "MUST_FILE"
                          ? "text-emerald-600"
                          : deep.recommendation_tier === "MAY_FILE"
                            ? "text-amber-600"
                            : "text-ink-500"
                      }`}
                    >
                      {deep.fit_score}%
                    </span>
                    <span className="block text-[10px] uppercase tracking-wide text-ink-400">fit</span>
                  </span>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ProfileForm({ onDone }: { onDone?: () => void }) {
  return (
    <div className="mt-4">
      <ProfileFields onSaved={onDone} />
      {onDone && (
        <button onClick={onDone} className="btn mt-3">
          Close
        </button>
      )}
    </div>
  );
}
