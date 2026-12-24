import { useMemo } from "react";

export const PAGE_SIZE_OPTIONS = [20, 25, 50] as const;
export type PageSizeOption = (typeof PAGE_SIZE_OPTIONS)[number];
export const DEFAULT_PAGE_SIZE: PageSizeOption = 25;

export function normalizePageSize(raw: number | string | null | undefined): PageSizeOption {
  const n = Number(raw);
  if (n === 20 || n === 25 || n === 50) return n;
  return DEFAULT_PAGE_SIZE;
}

export function normalizePageNumber(raw: number | string | null | undefined, totalPages: number): number {
  const parsed = Number.parseInt(String(raw ?? "1"), 10);
  const p = Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  return Math.min(Math.max(1, totalPages), p);
}

export function paginateSlice<T>(
  items: readonly T[],
  rawPage: number | string | null | undefined,
  rawPerPage: number | string | null | undefined,
): {
  pageItems: T[];
  page: number;
  perPage: PageSizeOption;
  totalPages: number;
  startNum: number;
  endNum: number;
  total: number;
} {
  const perPage = normalizePageSize(rawPerPage);
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = normalizePageNumber(rawPage, totalPages);
  const offset = (page - 1) * perPage;
  const pageItems = items.slice(offset, offset + perPage);
  const startNum = total === 0 ? 0 : offset + 1;
  const endNum = total === 0 ? 0 : offset + pageItems.length;
  return { pageItems, page, perPage, totalPages, startNum, endNum, total };
}

export function buildPageTokens(current: number, totalPages: number): (number | "ellipsis-left" | "ellipsis-right")[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const tokens: (number | "ellipsis-left" | "ellipsis-right")[] = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(totalPages - 1, current + 1);
  if (left > 2) tokens.push("ellipsis-left");
  for (let p = left; p <= right; p++) tokens.push(p);
  if (right < totalPages - 1) tokens.push("ellipsis-right");
  tokens.push(totalPages);
  return tokens;
}

export function PaginationSummaryControls({
  startNum,
  endNum,
  total,
  perPage,
  onChangePerPage,
}: {
  startNum: number;
  endNum: number;
  total: number;
  perPage: PageSizeOption;
  onChangePerPage: (next: PageSizeOption) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-ink-600" data-testid="pagination-summary">
      <span>
        Showing <strong className="text-ink-900">{startNum.toLocaleString("en-IN")}</strong>–
        <strong className="text-ink-900">{endNum.toLocaleString("en-IN")}</strong> of{" "}
        <strong className="text-ink-900">{total.toLocaleString("en-IN")}</strong> tenders
      </span>
      <select
        aria-label="Tenders per page"
        value={perPage}
        onChange={(e) => onChangePerPage(normalizePageSize(e.target.value))}
        className="input !py-1 text-xs"
      >
        {PAGE_SIZE_OPTIONS.map((opt) => (
          <option key={opt} value={opt}>
            {opt} per page
          </option>
        ))}
      </select>
    </div>
  );
}

export function PaginationNav({
  page,
  totalPages,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  onPageChange: (nextPage: number) => void;
}) {
  const tokens = useMemo(() => buildPageTokens(page, totalPages), [page, totalPages]);
  if (totalPages <= 1) return null;

  const go = (target: number) => {
    const clamped = Math.min(totalPages, Math.max(1, target));
    if (clamped === page) return;
    onPageChange(clamped);
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4"
      data-testid="pagination-controls"
    >
      <button
        type="button"
        disabled={page <= 1}
        onClick={() => go(page - 1)}
        className="btn !py-1.5 text-xs disabled:opacity-40"
      >
        ← Previous
      </button>

      <div className="flex flex-wrap items-center gap-1">
        {tokens.map((tok) =>
          typeof tok === "string" ? (
            <span key={tok} className="px-1.5 text-xs text-ink-400">
              …
            </span>
          ) : (
            <button
              key={tok}
              type="button"
              onClick={() => go(tok)}
              aria-current={tok === page ? "page" : undefined}
              className={`min-w-[2rem] rounded-md border px-2 py-1 text-xs font-semibold transition ${
                tok === page
                  ? "border-slate-900 bg-slate-900 text-white"
                  : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50"
              }`}
            >
              {tok}
            </button>
          ),
        )}
      </div>

      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => go(page + 1)}
        className="btn !py-1.5 text-xs disabled:opacity-40"
      >
        Next →
      </button>
    </nav>
  );
}
