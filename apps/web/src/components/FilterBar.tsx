import { useMemo, useState } from "react";
import type { Filters } from "../lib/filters";
import { uniqueValues } from "../lib/data";
import { formatINRCompact } from "../lib/format";
import { useData } from "../App";

const PORTAL_LABELS: Record<string, string> = {
  gem_browser: "GeM BidPlus",
  gem_bids: "GeM BidPlus",
  central_browser: "CPPP (eTenders)",
  cppp_epublish: "CPPP ePublishing",
  defproc_browser: "DefProc",
  up_browser: "UP eTender",
  niua_tenders: "NIUA",
  nmcg_tenders: "NMCG",
  worldbank_india: "World Bank India",
  afd_india: "AFD India",
  live_url: "Live Portal Fetch",
  uploaded_pdf: "Uploaded NIT PDF",
  nhpc_tenders: "NHPC",
  nhai_tenders: "NHAI",
  usdma_tenders: "USDMA",
  asdma_tenders: "ASDMA",
  osdma_tenders: "OSDMA",
  bee_browser: "BEE",
  niti_browser: "NITI Aayog",
  ndma_browser: "NDMA",
  cgwb_browser: "CGWB",
  mahagenco_notices: "MahaGenco",
  mahatransco_tenders: "MahaTransco",
  msedcl_tenders: "MSEDCL",
};

export function formatPortalLabel(sourceId: string): string {
  return PORTAL_LABELS[sourceId] ?? sourceId.replace(/_/g, " ").toUpperCase();
}

const VALUE_OPTIONS: { key: string; label: string; min?: number; max?: number }[] = [
  { key: "", label: "Value: Any" },
  { key: "u10l", label: "Under ₹10L", max: 1_000_000 },
  { key: "10l_50l", label: "₹10L – ₹50L", min: 1_000_000, max: 5_000_000 },
  { key: "50l_2cr", label: "₹50L – ₹2Cr", min: 5_000_000, max: 20_000_000 },
  { key: "a2cr", label: "Above ₹2Cr", min: 20_000_000 },
];

function matchValueKey(min?: number, max?: number): string {
  const hit = VALUE_OPTIONS.find((v) => v.min === min && v.max === max);
  return hit ? hit.key : "";
}

/** Compact single-row filter bar with More Filters disclosure for Discover. */
export default function FilterBar({
  filters,
  onChange,
  onResetAll,
}: {
  filters: Filters;
  onChange: (f: Filters) => void;
  onResetAll: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { docs } = useData();
  const states = useMemo(() => uniqueValues(docs, "state"), [docs]);
  const sources = useMemo(() => uniqueValues(docs, "source"), [docs]);

  const stateOptions = useMemo(() => {
    const set = new Set<string>(states);
    set.add("Central / Pan-India");
    if (filters.state) set.add(filters.state);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [states, filters.state]);

  const portalOptions = useMemo(() => {
    const set = new Set<string>(sources);
    if (filters.source) set.add(filters.source);
    return Array.from(set).sort((a, b) => formatPortalLabel(a).localeCompare(formatPortalLabel(b)));
  }, [sources, filters.source]);

  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch });

  const activeChips: { label: string; clear: () => void }[] = [];
  if (filters.exclude) activeChips.push({ label: `Exclude: ${filters.exclude}`, clear: () => set({ exclude: undefined }) });
  if (filters.buyer) activeChips.push({ label: filters.buyer, clear: () => set({ buyer: undefined }) });
  if (filters.state) activeChips.push({ label: `State: ${filters.state}`, clear: () => set({ state: undefined }) });
  if (filters.source) activeChips.push({ label: `Portal: ${formatPortalLabel(filters.source)}`, clear: () => set({ source: undefined, sources: undefined }) });
  if (filters.marketCategory) activeChips.push({ label: filters.marketCategory, clear: () => set({ marketCategory: undefined, marketCategories: undefined }) });
  if (filters.category) activeChips.push({ label: `Tag: ${filters.category}`, clear: () => set({ category: undefined }) });
  if (filters.minValue != null) activeChips.push({ label: `Min ${formatINRCompact(filters.minValue)}`, clear: () => set({ minValue: undefined }) });
  if (filters.maxValue != null) activeChips.push({ label: `Max ${formatINRCompact(filters.maxValue)}`, clear: () => set({ maxValue: undefined }) });
  if (filters.closingWithinDays != null) {
    activeChips.push({
      label: filters.closingWithinDays === 1 ? "Closing in 24h" : `≤ ${filters.closingWithinDays} days`,
      clear: () => set({ closingWithinDays: undefined }),
    });
  }
  if (filters.newToday) activeChips.push({ label: "New Today", clear: () => set({ newToday: false }) });
  if (filters.status) activeChips.push({ label: `Status: ${filters.status}`, clear: () => set({ status: undefined }) });

  return (
    <div className="space-y-2.5" data-testid="discover-filter-strip">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="All States"
          value={filters.state ?? ""}
          onChange={(e) => set({ state: e.target.value || undefined })}
          className="input !py-1.5 text-xs"
        >
          <option value="">All States</option>
          {stateOptions.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        <select
          aria-label="All Portals"
          value={filters.source ?? ""}
          onChange={(e) => {
            const val = e.target.value || undefined;
            set({ source: val, sources: val ? [val] : undefined });
          }}
          className="input !py-1.5 text-xs"
        >
          <option value="">All Portals</option>
          {portalOptions.map((s) => (
            <option key={s} value={s}>
              {formatPortalLabel(s)}
            </option>
          ))}
        </select>

        <select
          aria-label="Value filter"
          value={matchValueKey(filters.minValue, filters.maxValue)}
          onChange={(e) => {
            const opt = VALUE_OPTIONS.find((v) => v.key === e.target.value);
            set({ minValue: opt?.min, maxValue: opt?.max });
          }}
          className="input !py-1.5 text-xs"
        >
          {VALUE_OPTIONS.map((opt) => (
            <option key={opt.key} value={opt.key}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          aria-label="Deadline filter"
          value={filters.closingWithinDays ?? ""}
          onChange={(e) =>
            set({ closingWithinDays: e.target.value ? parseInt(e.target.value, 10) : undefined })
          }
          className="input !py-1.5 text-xs"
        >
          <option value="">Deadline: Any</option>
          <option value="1">Closing in 24h</option>
          <option value="3">Next 3 days</option>
          <option value="7">Within 7 days</option>
          <option value="14">Within 14 days</option>
        </select>

        <button
          type="button"
          onClick={() => set({ newToday: !filters.newToday })}
          aria-pressed={Boolean(filters.newToday)}
          className={`btn !py-1.5 text-xs ${
            filters.newToday ? "!border-accent-500 !bg-accent-600 !text-white" : ""
          }`}
        >
          ✧ New Today
        </button>

        <div
          className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100 p-0.5"
          role="group"
          aria-label="Open or closed tenders filter"
          data-testid="open-closed-toggle"
        >
          <button
            type="button"
            onClick={() => set({ includeClosed: false, status: undefined })}
            aria-pressed={!filters.includeClosed && !filters.status}
            className={`rounded px-2.5 py-1 text-xs font-semibold transition ${
              !filters.includeClosed && !filters.status
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Open Only
          </button>
          <button
            type="button"
            onClick={() => set({ includeClosed: true, status: undefined })}
            aria-pressed={Boolean(filters.includeClosed)}
            className={`rounded px-2.5 py-1 text-xs font-semibold transition ${
              filters.includeClosed
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Include Closed
          </button>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="btn !py-1.5 text-xs"
        >
          {expanded ? "Fewer Filters" : "More Filters"}
        </button>

        {activeChips.length > 0 && (
          <button
            type="button"
            onClick={onResetAll}
            className="text-xs font-medium text-accent-600 hover:underline"
          >
            Clear all
          </button>
        )}
      </div>

      {expanded && (
        <div className="card grid grid-cols-2 gap-3 p-3 sm:grid-cols-4">
          <label className="text-xs font-medium text-ink-500">
            Exclude keywords
            <input
              value={filters.exclude ?? ""}
              onChange={(e) => set({ exclude: e.target.value || undefined })}
              placeholder="e.g. repair, rental"
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-ink-500">
            Portal Tag / Keyword
            <input
              value={filters.category ?? ""}
              onChange={(e) => set({ category: e.target.value || undefined })}
              placeholder="e.g. solar"
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-ink-500">
            Min value (₹ Cr)
            <input
              type="number"
              min={0}
              value={filters.minValue != null ? String(filters.minValue / 1e7) : ""}
              onChange={(e) => set({ minValue: e.target.value ? parseFloat(e.target.value) * 1e7 : undefined })}
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-ink-500">
            Status
            <select
              value={filters.status ?? ""}
              onChange={(e) => set({ status: e.target.value || undefined })}
              className="input mt-1 w-full"
            >
              <option value="">Active &amp; open notices</option>
              <option value="all">All (incl. closed)</option>
              <option value="active">Active only</option>
              <option value="unknown">Open notice (no deadline)</option>
              <option value="closed">Closed only</option>
            </select>
          </label>
        </div>
      )}

      {activeChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" role="list" aria-label="Active filters">
          {activeChips.map((c) => (
            <button
              key={c.label}
              type="button"
              role="listitem"
              onClick={c.clear}
              className="chip hover:border-accent-300 hover:bg-accent-50"
            >
              {c.label} ✕
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
