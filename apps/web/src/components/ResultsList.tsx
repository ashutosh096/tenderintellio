import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useData } from "../App";
import {
  classifyMarketCategory,
  filtersFromSearchParams,
  filtersToSearchParams,
  MARKET_CATEGORIES,
  sortDocs,
  valueFilterActive,
  type Filters,
} from "../lib/filters";
import { parseQuery, stateKey } from "../lib/nlq";
import { mergeParsed, runQuery } from "../lib/query";
import { computeDeepFitScore } from "../lib/match";
import { buildHighlightRegex, matchedFieldsForDoc } from "../lib/search";
import { isRecentlyDiscovered, isTenderClosed } from "../lib/format";
import ExportModal from "./ExportModal";
import FilterBar from "./FilterBar";
import LiveFetchModal, { type LiveFetchTab } from "./LiveFetchModal";
import {
  DEFAULT_PAGE_SIZE,
  normalizePageSize,
  PaginationNav,
  PaginationSummaryControls,
  paginateSlice,
  type PageSizeOption,
} from "./PaginationBar";
import { DiscoverRowCard, TenderCard, type SearchMatchHint } from "./TenderViews";
import { EmptyState, SkeletonRows } from "./Badges";
import { updateWorkspace, useWorkspace } from "../lib/store";
import { exportTendersFile, type ExportTenderInput } from "../lib/excelExport";
import { ACTIVE_PORTALS } from "../pages/SourcesPage";
import type { TenderDoc } from "../lib/types";

export type ResultsMode = "all" | "new" | "closing" | "changed";

export interface DiscoverSummaryStats {
  activeTotal: number;
  newTodayCount: number;
  portalsCount: number;
}

export function computeDiscoverSummary(docs: TenderDoc[], nowMs = Date.now()): DiscoverSummaryStats {
  let activeTotal = 0;
  let newTodayCount = 0;
  for (const d of docs) {
    if (isTenderClosed(d.status, d.closing_at, nowMs)) continue;
    activeTotal++;
    if (isRecentlyDiscovered(d.first_seen_at, nowMs)) newTodayCount++;
  }
  return {
    activeTotal,
    newTodayCount,
    portalsCount: ACTIVE_PORTALS.length,
  };
}

export function DiscoverStatPills({
  stats,
  newTodayActive,
  onClearNewToday,
  onToggleNewToday,
}: {
  stats: DiscoverSummaryStats;
  newTodayActive: boolean;
  onClearNewToday: () => void;
  onToggleNewToday: () => void;
}) {
  return (
    <div className="space-y-2.5" data-testid="discover-header-summary">
      <p className="text-sm text-ink-500">
        {stats.activeTotal.toLocaleString("en-IN")} live opportunities across {stats.portalsCount} official portals
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          type="button"
          onClick={onClearNewToday}
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-semibold transition ${
            !newTodayActive
              ? "border-slate-300 bg-slate-100 text-slate-800"
              : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
          }`}
        >
          <span>{stats.activeTotal.toLocaleString("en-IN")} Active Tenders</span>
        </button>

        <button
          type="button"
          onClick={onToggleNewToday}
          aria-pressed={newTodayActive}
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-semibold transition ${
            newTodayActive
              ? "border-blue-600 bg-blue-600 text-white"
              : "border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100"
          }`}
        >
          <span>{stats.newTodayCount.toLocaleString("en-IN")} New Today</span>
        </button>

        <Link
          to="/sources"
          className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 font-semibold text-emerald-700 transition hover:bg-emerald-100"
        >
          <span>{stats.portalsCount} Portals Connected</span>
        </Link>
      </div>
    </div>
  );
}

export default function ResultsList({ mode = "all" }: { mode?: ResultsMode }) {
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const { docs, index, byId, loading, error, upsertLiveDoc } = useData();
  const ws = useWorkspace();
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [showExportModal, setShowExportModal] = useState(false);
  const [liveFetchState, setLiveFetchState] = useState<{ open: boolean; tab: LiveFetchTab; value: string }>({
    open: false,
    tab: "id",
    value: "",
  });
  const [remoteHits, setRemoteHits] = useState<{
    query: string;
    items: (TenderDoc & { _search_match?: SearchMatchHint & { combined_score?: number } })[];
    relaxed?: boolean;
  } | null>(null);

  const filters = useMemo(() => {
    const f = filtersFromSearchParams(sp);
    const parsed = parseQuery(f.keywords ?? "");
    return mergeParsed(f, parsed) as Filters;
  }, [sp]);

  const rawQuery = (sp.get("q") ?? "").trim();
  const keywordChips = filters.keywordChips ?? [];
  const matchOp = filters.matchOp ?? "AND";
  const hasKeywordFilter = Boolean(rawQuery || filters.keywords.trim() || keywordChips.length > 0);
  const searchDisplayLabel = [...keywordChips, ...(rawQuery ? [rawQuery] : [])].join(matchOp === "OR" ? " OR " : " + ");
  const highlightRx = useMemo(
    () => buildHighlightRegex(keywordChips, filters.keywords || rawQuery),
    [keywordChips, filters.keywords, rawQuery],
  );

  useEffect(() => {
    if ((!rawQuery && keywordChips.length === 0) || typeof window === "undefined") {
      setRemoteHits(null);
      return;
    }
    const ctrl = new AbortController();
    const requestSig = JSON.stringify({ rawQuery, keywordChips, matchOp });
    const timer = window.setTimeout(async () => {
      try {
        const apiParams = new URLSearchParams();
        if (rawQuery) apiParams.set("q", rawQuery);
        if (keywordChips.length > 0) apiParams.set("kw", keywordChips.join(","));
        apiParams.set("op", matchOp);
        apiParams.set("limit", "100");
        const res = await fetch(`/api/tenders?${apiParams.toString()}`, {
          signal: ctrl.signal,
        });
        if (!res.ok) return;
        const ct = res.headers.get("content-type") ?? "";
        if (!ct.includes("application/json")) return;
        const payload = (await res.json()) as {
          items?: (TenderDoc & { _search_match?: SearchMatchHint & { combined_score?: number } })[];
          relaxed?: boolean;
        };
        if (!ctrl.signal.aborted && Array.isArray(payload.items)) {
          setRemoteHits({ query: requestSig, items: payload.items, relaxed: false });
        }
      } catch {
        /* fallback cleanly to local MiniSearch index */
      }
    }, 120);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [rawQuery, keywordChips, matchOp]);

  const summaryStats = useMemo(() => computeDiscoverSummary(docs), [docs]);

  // Exclude expired/closed tenders from default active feeds when autoHideExpired is enabled.
  const scoped = useMemo(() => {
    const nowMs = Date.now();
    const notExpired = (d: TenderDoc) => !isTenderClosed(d.status, d.closing_at, nowMs);
    let base = docs;
    if (mode === "new" || filters.newToday) base = base.filter((d) => isRecentlyDiscovered(d.first_seen_at));
    if (mode === "changed" || filters.changed) base = base.filter((d) => d.corrigenda_count > 0);
    if (mode === "closing") {
      base = base.filter(notExpired);
    } else if (!filters.includeClosed && !filters.status && mode !== "changed" && !filters.changed) {
      base = base.filter(notExpired);
    }
    return base;
  }, [docs, mode, filters.status, filters.includeClosed, filters.newToday, filters.changed]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of scoped) {
      const cat = classifyMarketCategory(d);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return counts;
  }, [scoped]);

  const effectiveSort: Filters["sort"] =
    filters.sort ?? (hasKeywordFilter ? "relevance" : "closing");

  const effectiveFilters = useMemo(
    () => ({
      ...(filters.status === "all" ? { ...filters, status: undefined } : filters),
      sort: effectiveSort,
    }),
    [filters, effectiveSort],
  );

  const { results, relaxed, hiddenUnknownValue, indexed, searchMetaById } = useMemo(() => {
    const r = runQuery(scoped, effectiveFilters, { index, byId });
    const metaMap = new Map<string, SearchMatchHint>();
    const requestSig = JSON.stringify({ rawQuery, keywordChips, matchOp });
    const activeBackend = remoteHits && remoteHits.query === requestSig ? remoteHits : null;

    let baseDocs = r.docs;
    if (activeBackend && hasKeywordFilter) {
      const merged: TenderDoc[] = [];
      const seen = new Set<string>();
      const localAllowedIds = new Set(scoped.map((d) => d.id));
      const noExtraStructureFilters =
        !filters.state &&
        !filters.source &&
        !filters.sources?.length &&
        !filters.marketCategory &&
        filters.minValue == null &&
        filters.maxValue == null;

      for (const item of activeBackend.items) {
        if (!noExtraStructureFilters && !localAllowedIds.has(item.id) && !byId.has(item.id)) continue;
        if (!filters.includeClosed && !filters.status && isTenderClosed(item.status, item.closing_at)) continue;
        seen.add(item.id);
        if (item._search_match) metaMap.set(item.id, item._search_match);
        merged.push(byId.get(item.id) ?? item);
      }
      for (const d of r.docs) {
        if (!seen.has(d.id)) merged.push(d);
      }
      baseDocs = merged;
    } else if (hasKeywordFilter && effectiveSort === "relevance") {
      // Blend client text rank (65%) + active profile fit score (35%) when backend search isn't active
      const prof = ws.profile;
      const total = Math.max(1, baseDocs.length);
      baseDocs = [...baseDocs]
        .map((d, idx) => {
          const textScore = ((total - idx) / total) * 100;
          const fit = prof ? computeDeepFitScore(d, prof) : null;
          metaMap.set(d.id, {
            matched_fields: matchedFieldsForDoc(d, rawQuery || filters.keywords, keywordChips),
            matched_keywords: fit?.matched_keywords.slice(0, 4) ?? [],
          });
          const blended = fit ? 0.65 * textScore + 0.35 * fit.fit_score : textScore;
          return { d, blended };
        })
        .sort((a, b) => b.blended - a.blended)
        .map((x) => x.d);
    }

    const sorted =
      effectiveSort === "closing" && !hasKeywordFilter
        ? sortDocs(baseDocs, "closing")
        : effectiveSort !== "relevance"
          ? sortDocs(baseDocs, effectiveSort)
          : baseDocs;

    return {
      results: sorted,
      relaxed: false,
      hiddenUnknownValue: r.hiddenUnknownValue,
      indexed: r.indexed || Boolean(activeBackend),
      searchMetaById: metaMap,
    };
  }, [scoped, effectiveFilters, effectiveSort, filters, rawQuery, keywordChips, matchOp, hasKeywordFilter, remoteHits, index, byId, ws.profile]);

  const stateKnown = useMemo(() => {
    const keys = new Set(docs.map((d) => stateKey(d.state)).filter(Boolean));
    return { any: keys.size > 0, has: (s: string) => keys.has(stateKey(s)) };
  }, [docs]);

  const rawPage = sp.get("page") ?? "1";
  const perPage: PageSizeOption = normalizePageSize(sp.get("perPage") ?? DEFAULT_PAGE_SIZE);
  const { pageItems: visible, page: currentPage, totalPages, startNum, endNum, total: totalMatched } = useMemo(
    () => paginateSlice(results, rawPage, perPage),
    [results, rawPage, perPage],
  );

  // Reset ?page=1 automatically if current ?page exceeds totalPages after narrowing filters
  useEffect(() => {
    const parsedPage = Number.parseInt(rawPage, 10);
    if (results.length > 0 && Number.isFinite(parsedPage) && parsedPage > totalPages) {
      const next = new URLSearchParams(sp);
      next.set("page", "1");
      navigate(`?${next.toString()}`, { replace: true });
    }
  }, [rawPage, totalPages, results.length, sp, navigate]);

  const discoverExportItems: ExportTenderInput[] = useMemo(
    () => results.map((doc) => ({ doc })),
    [results],
  );

  if (loading) return <SkeletonRows />;

  const isFresh = (doc: TenderDoc) => isRecentlyDiscovered(doc.first_seen_at);

  const toggleBookmark = (id: string) =>
    updateWorkspace((cur) => {
      const bookmarks = { ...cur.bookmarks };
      if (bookmarks[id]) delete bookmarks[id];
      else bookmarks[id] = { at: Date.now(), status: "new", notes: "" };
      return { ...cur, bookmarks };
    });

  const applyFiltersUrl = (next: Filters) => {
    const params = filtersToSearchParams(next);
    if (perPage !== DEFAULT_PAGE_SIZE) params.set("perPage", String(perPage));
    params.delete("page");
    navigate(`?${params.toString()}`);
  };

  const setPageUrl = (nextPage: number, nextPerPage: PageSizeOption = perPage) => {
    const params = new URLSearchParams(sp);
    params.set("page", String(Math.max(1, nextPage)));
    if (nextPerPage !== DEFAULT_PAGE_SIZE) params.set("perPage", String(nextPerPage));
    else params.delete("perPage");
    navigate(`?${params.toString()}`);
  };

  const resetAll = () => {
    const next = new URLSearchParams();
    if (filters.keywords) next.set("q", filters.keywords);
    if (keywordChips.length > 0) next.set("kw", keywordChips.join(","));
    if (matchOp === "OR") next.set("op", "or");
    navigate(next.toString() ? `?${next.toString()}` : "?");
  };

  const clearKeywords = () => {
    const next = new URLSearchParams(sp);
    next.delete("q");
    next.delete("kw");
    next.delete("op");
    navigate(next.toString() ? `?${next.toString()}` : "?");
  };

  const setUnknown = (include: boolean) =>
    applyFiltersUrl({ ...filters, includeUnknownValue: include });

  return (
    <div className="space-y-4">
      <DiscoverStatPills
        stats={summaryStats}
        newTodayActive={Boolean(filters.newToday)}
        onClearNewToday={() => applyFiltersUrl({ ...filters, newToday: false })}
        onToggleNewToday={() => applyFiltersUrl({ ...filters, newToday: !filters.newToday })}
      />

      <FilterBar filters={filters} onChange={applyFiltersUrl} onResetAll={resetAll} />

      {/* Universal Procurement Category Pills */}
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Procurement category filters"
        data-testid="discover-category-pills"
      >
        <button
          type="button"
          onClick={() => applyFiltersUrl({ ...filters, marketCategory: undefined, marketCategories: undefined })}
          className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
            !filters.marketCategory
              ? "border-slate-900 bg-slate-900 text-white"
              : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
          }`}
        >
          All Tenders ({scoped.length})
        </button>
        {MARKET_CATEGORIES.map((cat) => {
          const count = categoryCounts.get(cat) ?? 0;
          const active = filters.marketCategory === cat;
          return (
            <button
              key={cat}
              type="button"
              onClick={() =>
                applyFiltersUrl({
                  ...filters,
                  marketCategory: active ? undefined : cat,
                  marketCategories: active ? undefined : [cat],
                })
              }
              className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                active
                  ? "border-blue-600 bg-blue-600 text-white"
                  : "border-slate-200 bg-white text-slate-700 hover:border-blue-300"
              }`}
            >
              {cat} ({count})
            </button>
          );
        })}
      </div>

      {/* Toolbar Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="text-sm text-ink-600" role="status" data-testid="opportunities-count">
            <b className="text-ink-900">{results.length.toLocaleString("en-IN")}</b> active tenders found
            {searchDisplayLabel ? <> for “{searchDisplayLabel}”</> : null}
            {relaxed && (
              <span className="ml-2 text-xs text-accent-600">
                · closest matches
              </span>
            )}
            {hasKeywordFilter && !indexed && (
              <span className="ml-2 text-xs text-ink-400">· loading index…</span>
            )}
          </p>
          {results.length > 0 && (
            <PaginationSummaryControls
              startNum={startNum}
              endNum={endNum}
              total={totalMatched}
              perPage={perPage}
              onChangePerPage={(nextSize) => setPageUrl(1, nextSize)}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setLiveFetchState({ open: true, tab: "id", value: rawQuery })}
            data-testid="open-live-fetch-modal"
            className="btn !py-1.5 text-xs !border-blue-300 !bg-blue-50 font-semibold !text-blue-800 hover:!bg-blue-100"
          >
            + Fetch Live Tender
          </button>

          <select
            aria-label="Sort by"
            value={effectiveSort}
            onChange={(e) =>
              applyFiltersUrl({ ...filters, sort: e.target.value as Filters["sort"] })
            }
            className="input !py-1.5 text-xs"
          >
            <option value="closing">Sort by: Deadline (Earliest)</option>
            <option value="newest">Sort by: Newest first</option>
            <option value="value">Sort by: Value (High to Low)</option>
            <option value="relevance">Sort by: Relevance</option>
          </select>

          <button
            type="button"
            onClick={() => setShowExportModal(true)}
            disabled={results.length === 0}
            data-testid="open-export-modal"
            className="btn !py-1.5 text-xs !border-slate-300 !bg-white font-semibold !text-slate-800 hover:!bg-slate-50 disabled:opacity-50"
          >
            Export
          </button>

          <div className="flex overflow-hidden rounded-md border border-ink-200" role="group" aria-label="View mode">
            <button
              type="button"
              onClick={() => setViewMode("list")}
              aria-pressed={viewMode === "list"}
              aria-label="List view"
              title="Horizontal row list"
              className={`px-2 py-1 ${viewMode === "list" ? "bg-slate-900 text-white" : "bg-white text-ink-500 hover:bg-ink-50"}`}
            >
              ☰
            </button>
            <button
              type="button"
              onClick={() => setViewMode("grid")}
              aria-pressed={viewMode === "grid"}
              aria-label="Grid view"
              title="2-column card grid"
              className={`px-2 py-1 ${viewMode === "grid" ? "bg-slate-900 text-white" : "bg-white text-ink-500 hover:bg-ink-50"}`}
            >
              ▣
            </button>
          </div>
        </div>
      </div>

      {valueFilterActive(filters) && (hiddenUnknownValue > 0 || filters.includeUnknownValue) && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800" data-testid="unknown-value-note">
          {filters.includeUnknownValue ? (
            <>
              Including tenders whose value is not disclosed (unknown, not zero).{" "}
              <button type="button" className="font-medium underline" onClick={() => setUnknown(false)}>
                Hide them
              </button>
            </>
          ) : (
            <>
              {hiddenUnknownValue} {hiddenUnknownValue === 1 ? "tender" : "tenders"} hidden: value not disclosed.{" "}
              <button type="button" className="font-medium underline" onClick={() => setUnknown(true)}>
                Include them
              </button>
            </>
          )}
        </p>
      )}

      {results.length === 0 ? (
        <NoResults
          error={error}
          datasetEmpty={docs.length === 0}
          scopedEmpty={scoped.length === 0}
          mode={mode}
          searchQuery={hasKeywordFilter ? searchDisplayLabel : ""}
          onClearSearch={clearKeywords}
          onOpenLiveFetch={(tab) => setLiveFetchState({ open: true, tab, value: rawQuery })}
          state={filters.state}
          stateKnown={filters.state ? stateKnown.has(filters.state) : true}
          anyState={stateKnown.any}
        />
      ) : viewMode === "list" ? (
        <div className="space-y-3" data-testid="discover-row-list">
          {visible.map((doc) => (
            <DiscoverRowCard
              key={doc.id}
              doc={doc}
              isNew={isFresh(doc)}
              bookmarked={Boolean(ws.bookmarks[doc.id])}
              searchMatch={hasKeywordFilter ? searchMetaById.get(doc.id) : undefined}
              highlightRx={highlightRx}
              onToggleBookmark={() => toggleBookmark(doc.id)}
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 [&>*]:min-w-0" data-testid="discover-card-grid">
          {visible.map((doc) => (
            <TenderCard
              key={doc.id}
              doc={doc}
              variant="discover"
              isNew={isFresh(doc)}
              bookmarked={Boolean(ws.bookmarks[doc.id])}
              searchMatch={hasKeywordFilter ? searchMetaById.get(doc.id) : undefined}
              highlightRx={highlightRx}
              onToggleBookmark={() => toggleBookmark(doc.id)}
            />
          ))}
        </div>
      )}

      <PaginationNav
        page={currentPage}
        totalPages={totalPages}
        onPageChange={(nextPage) => setPageUrl(nextPage)}
      />

      <LiveFetchModal
        open={liveFetchState.open}
        initialTab={liveFetchState.tab}
        initialValue={liveFetchState.value}
        onClose={() => setLiveFetchState((s) => ({ ...s, open: false }))}
        onSuccess={(created) => {
          upsertLiveDoc(created);
          setLiveFetchState((s) => ({ ...s, open: false }));
          navigate(`/tender/${created.id}`);
        }}
      />

      <ExportModal
        open={showExportModal}
        items={discoverExportItems}
        sourceView="discover"
        onClose={() => setShowExportModal(false)}
        onExport={async ({ format, count }) => {
          await exportTendersFile({
            items: discoverExportItems,
            format,
            count,
            includeFit: false,
            sourceView: "discover",
          });
        }}
      />
    </div>
  );
}

function NoResults({
  error,
  datasetEmpty,
  scopedEmpty,
  mode,
  searchQuery,
  onClearSearch,
  onOpenLiveFetch,
  state,
  stateKnown,
  anyState,
}: {
  error: string | null;
  datasetEmpty: boolean;
  scopedEmpty: boolean;
  mode: ResultsMode;
  searchQuery?: string;
  onClearSearch?: () => void;
  onOpenLiveFetch?: (tab: LiveFetchTab) => void;
  state?: string;
  stateKnown: boolean;
  anyState: boolean;
}) {
  if (error) return <EmptyState title="Tender data could not be loaded" hint={error} />;
  if (datasetEmpty) return <EmptyState title="No tender dataset published yet" hint="The daily ingestion has not produced data for this site yet." />;
  if (searchQuery) {
    return (
      <div className="card space-y-3 p-6 text-center" data-testid="search-empty-state">
        <div>
          <p className="text-sm font-semibold text-ink-900">
            No matching tenders found in your connected sources for &apos;{searchQuery}&apos;.
          </p>
          <p className="mt-1 text-xs text-ink-500">
            Try another keyword, remove a keyword chip, switch to Match Any (OR), or fetch this tender live right now:
          </p>
        </div>
        {onOpenLiveFetch && (
          <div className="mx-auto flex max-w-xl flex-wrap items-center justify-center gap-2 rounded-lg border border-blue-200 bg-blue-50/60 p-3">
            <button
              type="button"
              onClick={() => onOpenLiveFetch("id")}
              className="btn !py-1.5 text-xs !border-blue-300 !bg-white font-semibold !text-blue-800 hover:!bg-blue-50"
            >
              Fetch by Tender ID
            </button>
            <button
              type="button"
              onClick={() => onOpenLiveFetch("url")}
              className="btn !py-1.5 text-xs !border-blue-300 !bg-white font-semibold !text-blue-800 hover:!bg-blue-50"
            >
              Fetch by Portal URL
            </button>
            <button
              type="button"
              onClick={() => onOpenLiveFetch("pdf")}
              className="btn !py-1.5 text-xs !border-blue-300 !bg-white font-semibold !text-blue-800 hover:!bg-blue-50"
            >
              Upload NIT / REOI PDF
            </button>
          </div>
        )}
        {onClearSearch && (
          <button type="button" onClick={onClearSearch} className="btn text-xs">
            Clear search
          </button>
        )}
      </div>
    );
  }
  if (state && state !== "Central / Pan-India" && !stateKnown) {
    return (
      <EmptyState
        title={`No tenders from ${state} in this dataset`}
        hint={
          anyState
            ? `None of the tenders collected so far are tagged to ${state}. Coverage depends on which portals are connected — see Sources.`
            : `State information is not available in the current dataset, so state filters cannot match anything yet.`
        }
      />
    );
  }
  if (mode === "changed" && scopedEmpty)
    return <EmptyState title="No corrigenda detected" hint="No tender in the dataset has a recorded corrigendum or revision yet." />;
  if (mode === "new" && scopedEmpty)
    return <EmptyState title="Nothing new in the last 48 hours" hint="No tender was first discovered recently. Check Sources for portal status." />;
  return (
    <EmptyState
      title="No tenders match these filters"
      hint="Try widening the value range or deadline window. Coverage depends on connected sources."
    />
  );
}
