import { useEffect, useState } from "react";
import type { ExportFormat, ExportTenderInput } from "../lib/excelExport";

const PRESETS = [20, 50, 100] as const;

export function clampExportCount(raw: number, totalCount: number): number {
  if (totalCount <= 0) return 0;
  if (!Number.isFinite(raw)) return Math.min(100, totalCount);
  return Math.max(1, Math.min(totalCount, Math.floor(raw)));
}

export function defaultExportCount(totalCount: number): number {
  if (totalCount <= 0) return 0;
  return totalCount >= 100 ? 100 : totalCount;
}

export default function ExportModal({
  open,
  items,
  sourceView,
  onClose,
  onExport,
}: {
  open: boolean;
  items: ExportTenderInput[];
  sourceView: "discover" | "for_you";
  onClose: () => void;
  onExport: (opts: { format: ExportFormat; count: number }) => Promise<void> | void;
}) {
  const totalCount = items.length;
  const [format, setFormat] = useState<ExportFormat>("xlsx");
  const [countInput, setCountInput] = useState<string>(() => String(defaultExportCount(totalCount)));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setFormat("xlsx");
      setCountInput(String(defaultExportCount(totalCount)));
      setBusy(false);
    }
  }, [open, totalCount]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const parsedNum = parseInt(countInput, 10);
  const resolvedCount = Number.isNaN(parsedNum)
    ? defaultExportCount(totalCount)
    : clampExportCount(parsedNum, totalCount);

  const handleDownload = async () => {
    if (totalCount === 0 || busy) return;
    setBusy(true);
    try {
      await onExport({ format, count: resolvedCount });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      data-testid="export-modal-backdrop"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-modal-title"
        data-testid="export-modal"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="export-modal-title" className="text-base font-bold text-slate-900">
              Export {sourceView === "for_you" ? "For You Opportunities" : "Filtered Tenders"}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Exported in your active sort &amp; filter order ({totalCount.toLocaleString("en-IN")} available).
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close export dialog"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            ✕
          </button>
        </div>

        {/* Format Selector */}
        <div className="mt-4">
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Format</div>
          <div className="mt-2 grid grid-cols-2 gap-2.5" role="radiogroup" aria-label="Export format">
            <label
              className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition ${
                format === "xlsx"
                  ? "border-blue-600 bg-blue-50/60 ring-1 ring-blue-600"
                  : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              <input
                type="radio"
                name="export-format"
                value="xlsx"
                checked={format === "xlsx"}
                onChange={() => setFormat("xlsx")}
                className="mt-0.5 accent-blue-600"
              />
              <span>
                <span className="block text-xs font-semibold text-slate-900">Excel Workbook (.xlsx)</span>
                <span className="mt-0.5 block text-[11px] text-slate-500">
                  Styled headers, wrapped text &amp; auto widths
                </span>
              </span>
            </label>

            <label
              className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition ${
                format === "csv"
                  ? "border-blue-600 bg-blue-50/60 ring-1 ring-blue-600"
                  : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              <input
                type="radio"
                name="export-format"
                value="csv"
                checked={format === "csv"}
                onChange={() => setFormat("csv")}
                className="mt-0.5 accent-blue-600"
              />
              <span>
                <span className="block text-xs font-semibold text-slate-900">CSV Spreadsheet (.csv)</span>
                <span className="mt-0.5 block text-[11px] text-slate-500">
                  UTF-8 BOM (₹ safe in Windows Excel)
                </span>
              </span>
            </label>
          </div>
        </div>

        {/* Number of Tenders to Export */}
        <div className="mt-4">
          <label htmlFor="export-count-input" className="block text-xs font-semibold uppercase tracking-wide text-slate-500">
            Number of Tenders to Export
          </label>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {PRESETS.map((preset) => {
              const disabled = totalCount < preset;
              const active = !disabled && resolvedCount === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  disabled={disabled}
                  onClick={() => setCountInput(String(preset))}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
                  }`}
                >
                  Top {preset}
                </button>
              );
            })}
            <button
              type="button"
              disabled={totalCount === 0}
              onClick={() => setCountInput(String(totalCount))}
              className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                totalCount > 0 && resolvedCount === totalCount && !PRESETS.includes(totalCount as 20 | 50 | 100)
                  ? "border-slate-900 bg-slate-900 text-white"
                  : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 disabled:opacity-40"
              }`}
            >
              All Filtered ({totalCount.toLocaleString("en-IN")})
            </button>
          </div>

          <div className="mt-2.5 flex items-center gap-2">
            <input
              id="export-count-input"
              aria-label="Custom tender count"
              type="number"
              min={1}
              max={Math.max(1, totalCount)}
              value={countInput}
              onChange={(e) => setCountInput(e.target.value)}
              onBlur={() => setCountInput(String(resolvedCount))}
              className="input w-28 !py-1.5 text-sm font-medium tabular-nums"
            />
            <span className="text-xs text-slate-500">
              of {totalCount.toLocaleString("en-IN")} filtered tenders
            </span>
          </div>
        </div>

        {/* Summary & Actions */}
        <div className="mt-5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700" data-testid="export-summary">
          Ready to export top <b className="text-slate-900">{resolvedCount.toLocaleString("en-IN")}</b> of{" "}
          <b className="text-slate-900">{totalCount.toLocaleString("en-IN")}</b> tenders as{" "}
          <b className="text-slate-900">{format.toUpperCase()}</b>
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="btn">
            Cancel
          </button>
          <button
            type="button"
            onClick={handleDownload}
            disabled={totalCount === 0 || busy}
            data-testid="export-download-btn"
            className="btn btn-primary"
          >
            {busy ? "Preparing…" : "Download File"}
          </button>
        </div>
      </div>
    </div>
  );
}
