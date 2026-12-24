import { Link } from "react-router-dom";
import { cleanTenderTitle, daysRemaining, formatINRCompact, formatDate, formatAuthority, formatTimeRemaining, isTenderClosed, resolveEstimatedValue } from "../lib/format";
import { classifyMarketCategory } from "../lib/filters";
import { parseInrThreshold } from "../lib/match";
import type { RecommendationTier, TenderDoc } from "../lib/types";
import { DeadlineBadge, SourceBadge, StatusBadge } from "./Badges";
import { extractMatchedSnippet, HighlightText } from "./HighlightText";

interface RowProps {
  doc: TenderDoc;
  isNew: boolean;
  bookmarked: boolean;
  selected: boolean;
  match?: { score: number; reasons: string[]; tier?: RecommendationTier };
  onToggleBookmark: () => void;
  onToggleCompare: () => void;
}

export function TenderRow({ doc, isNew, bookmarked, selected, match, onToggleBookmark, onToggleCompare }: RowProps) {
  return (
    <tr className="border-b border-ink-100 text-sm hover:bg-accent-50/40">
      <td className="px-3 py-2.5">
        <input
          type="checkbox"
          className="h-4 w-4 rounded border-ink-300 text-accent-600 focus:ring-accent-500"
          checked={selected}
          onChange={onToggleCompare}
          aria-label={`Select ${doc.title ?? "tender"} for comparison`}
        />
      </td>
      <td className="max-w-md px-3 py-2.5">
        <Link to={`/tender/${doc.id}`} className="group block">
          <div className="flex items-start gap-1.5">
            {isNew && (
              <span className="mt-0.5 shrink-0 rounded bg-accent-100 px-1 py-px text-[9px] font-bold uppercase tracking-wider text-accent-700">
                New
              </span>
            )}
            <span className="line-clamp-1 font-medium text-ink-900 group-hover:text-accent-700" title={cleanTenderTitle(doc.title, "")}>
              {cleanTenderTitle(doc.title, "Untitled tender")}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-500">
            {doc.tender_number && <span className="font-mono">{doc.tender_number}</span>}
            {doc.ref && !doc.tender_number && <span className="font-mono">{doc.ref}</span>}
            <span className="truncate max-w-[16rem]" title={formatAuthority(doc.authority)}>{formatAuthority(doc.authority)}</span>
          </div>
        </Link>
      </td>
      <td className="hidden whitespace-nowrap px-3 py-2.5 text-xs text-ink-600 md:table-cell">{doc.state ?? "—"}</td>
      <td className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums text-ink-800">
        {(() => {
          const v = resolveEstimatedValue(doc.value, doc.emd, doc.value_estimated_from_emd);
          return v.label ? (
            <span title={v.estimatedFromEmd ? "Estimated at 50x EMD (2% rule)" : undefined}>{v.label}</span>
          ) : (
            <span title="Value not disclosed" className="text-ink-400">—</span>
          );
        })()}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 text-xs text-ink-600">
        <div>{formatDate(doc.closing_at)}</div>
        <DeadlineBadge closingAt={doc.closing_at} />
      </td>
      <td className="hidden px-3 py-2.5 lg:table-cell">
        {match ? (
          match.tier === "MUST_FILE" ? (
            <span className="whitespace-nowrap rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
              Must File · {match.score}%
            </span>
          ) : match.tier === "MAY_FILE" ? (
            <span className="whitespace-nowrap rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700 ring-1 ring-amber-200">
              May File · {match.score}%
            </span>
          ) : (
            <span className="text-sm font-semibold text-ink-700">{match.score > 0 ? `${match.score}%` : "—"}</span>
          )
        ) : null}
      </td>
      <td className="hidden px-3 py-2.5 md:table-cell"><StatusBadge status={doc.status} closingAt={doc.closing_at} /></td>
      <td className="hidden whitespace-nowrap px-3 py-2.5 xl:table-cell"><SourceBadge source={doc.source} /></td>
      <td className="px-2 py-2.5 text-right">
        <button
          onClick={onToggleBookmark}
          aria-label={bookmarked ? "Remove bookmark" : "Bookmark"}
          className={`rounded p-1.5 hover:bg-ink-100 ${bookmarked ? "text-amber-500" : "text-ink-300"}`}
        >
          {bookmarked ? "★" : "☆"}
        </button>
      </td>
    </tr>
  );
}

export interface SearchMatchHint {
  matched_fields?: string[];
  matched_keywords?: string[];
}

export function TenderCard({
  doc,
  isNew,
  bookmarked,
  match,
  searchMatch,
  highlightRx = null,
  variant = "default",
  onToggleBookmark,
}: Omit<RowProps, "onToggleCompare" | "selected"> & {
  variant?: "discover" | "default";
  searchMatch?: SearchMatchHint;
  highlightRx?: RegExp | null;
}) {
  const locationText = [...new Set([doc.city, doc.state])].filter(Boolean).join(", ") || "Pan-India / Central";
  const authorityText = formatAuthority(doc.authority);
  const closed = isTenderClosed(doc.status, doc.closing_at);
  const daysLeft = daysRemaining(doc.closing_at);
  const countdownText = formatTimeRemaining(doc.closing_at);
  const deadlineTone = closed || daysLeft === 0
    ? "border-rose-200 bg-rose-50 text-rose-700"
    : daysLeft === 1
      ? "border-amber-200 bg-amber-50 text-amber-800"
      : daysLeft != null && daysLeft <= 3
        ? "border-rose-200 bg-rose-50 text-rose-700"
        : "border-slate-200 bg-slate-50 text-slate-600";

  const hideScores = variant === "discover";
  const titleText = cleanTenderTitle(doc.title, "Untitled tender");
  const descSnippet = extractMatchedSnippet(doc.description, highlightRx);

  return (
    <article
      data-testid="discover-tender-card"
      className="flex min-w-0 flex-col justify-between rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs transition hover:border-blue-300"
    >
      <div>
        <div className="flex min-w-0 items-start justify-between gap-2.5">
          <Link to={`/tender/${doc.id}`} className="group min-w-0 flex-1">
            <h3 className="flex items-start gap-1.5 text-sm font-semibold leading-snug text-slate-900 group-hover:text-blue-700">
              {isNew && <NewTag />}
              <span className="line-clamp-2">
                <HighlightText text={titleText} highlightRx={highlightRx} />
              </span>
            </h3>
            {doc.tender_number && (
              <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                <HighlightText text={doc.tender_number} highlightRx={highlightRx} />
              </div>
            )}
            <p className="mt-1 truncate text-xs text-slate-500" title={authorityText}>
              <HighlightText text={authorityText || "Issuing authority not listed"} highlightRx={highlightRx} />
            </p>
            {descSnippet && (
              <p className="mt-1 line-clamp-2 text-[11px] text-slate-600">
                <HighlightText text={descSnippet} highlightRx={highlightRx} />
              </p>
            )}
            {searchMatch?.matched_fields && searchMatch.matched_fields.length > 0 && (
              <p className="mt-1 text-[11px] font-medium text-blue-700" data-testid="search-matched-fields">
                Matched in: {searchMatch.matched_fields.slice(0, 4).join(" · ")}
              </p>
            )}
          </Link>
          <button
            type="button"
            onClick={onToggleBookmark}
            aria-label={bookmarked ? "Remove star" : "Star tender"}
            className={`shrink-0 rounded-md border px-1.5 py-1 text-base leading-none transition-colors hover:bg-amber-50 ${
              bookmarked ? "border-amber-300 bg-amber-50 text-amber-500" : "border-slate-200 bg-white text-slate-300 hover:text-amber-500"
            }`}
          >
            {bookmarked ? "★" : "☆"}
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-slate-700">
            {locationText}
          </span>
          <span className="inline-flex items-center rounded-md border border-slate-200 bg-white px-2 py-0.5 font-semibold tabular-nums text-slate-800">
            {resolveEstimatedValue(doc.value, doc.emd, doc.value_estimated_from_emd).label ?? "Refer NIT Document"}
          </span>
          {doc.emd != null && (
            <span className="inline-flex items-center rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 font-medium text-indigo-800">
              EMD: {formatINRCompact(doc.emd)}
            </span>
          )}
          <span className={`inline-flex items-center rounded-md border px-2 py-0.5 font-medium ${deadlineTone}`}>
            {doc.closing_at ? `${formatDate(doc.closing_at)} · ${countdownText}` : "Open notice"}
          </span>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5">
        <div className="flex items-center gap-1.5">
          <SourceBadge source={doc.source} />
          <StatusBadge status={doc.status} closingAt={doc.closing_at} />
        </div>
        {!hideScores && match && match.score > 0 ? (
          match.tier === "MUST_FILE" ? (
            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
              Must File · {match.score}%
            </span>
          ) : match.tier === "MAY_FILE" ? (
            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700 ring-1 ring-amber-200">
              May File · {match.score}%
            </span>
          ) : (
            <span className="text-xs font-semibold text-ink-500">{match.score}% fit</span>
          )
        ) : (
          <span className="text-[11px] font-medium text-slate-400">
            {classifyMarketCategory(doc)}
          </span>
        )}
      </div>
    </article>
  );
}

/** Full-width horizontal market row card for Discover (zero company fit scores). */
export function DiscoverRowCard({
  doc,
  isNew,
  bookmarked,
  searchMatch,
  highlightRx = null,
  onToggleBookmark,
}: {
  doc: TenderDoc;
  isNew: boolean;
  bookmarked: boolean;
  searchMatch?: SearchMatchHint;
  highlightRx?: RegExp | null;
  onToggleBookmark: () => void;
}) {
  const tenderId = doc.tender_number || doc.id;
  const authorityText = formatAuthority(doc.authority) || "Issuing authority not listed";
  const locationText = [...new Set([doc.city, doc.state])].filter(Boolean).join(", ") || "Pan-India / Central";
  const titleText = cleanTenderTitle(doc.title, "Untitled tender");
  const descSnippet = extractMatchedSnippet(doc.description, highlightRx);
  const closed = isTenderClosed(doc.status, doc.closing_at);
  const daysLeft = daysRemaining(doc.closing_at);
  const countdownText = formatTimeRemaining(doc.closing_at);
  const countdownTone = closed || daysLeft === 0
    ? "border-rose-200 bg-rose-50 text-rose-700"
    : daysLeft === 1
      ? "border-amber-200 bg-amber-50 text-amber-800"
      : daysLeft != null && daysLeft <= 3
        ? "border-rose-200 bg-rose-50 text-rose-700"
        : "border-slate-200 bg-slate-50 text-slate-600";

  const turnVal = parseInrThreshold(doc.extracted_eligibility?.turnover_requirement_text);
  const expText = doc.extracted_eligibility?.experience_requirement_text;
  const preqText = doc.extracted_eligibility?.prequalification_text ?? "";
  const msmeBadge = /\b(?:msme|mse|startup|udyam)\b/i.test(preqText);

  return (
    <article
      data-testid="discover-row-card"
      className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs transition hover:border-blue-300 lg:flex-row lg:items-center lg:justify-between"
    >
      {/* Left block: Title, Tender ID, Issuing Authority */}
      <div className="min-w-0 flex-1">
        <Link to={`/tender/${doc.id}`} className="group block">
          <div className="flex items-start gap-2">
            {isNew && <NewTag />}
            <h3 className="text-sm font-semibold leading-snug text-slate-900 group-hover:text-blue-700">
              <HighlightText text={titleText} highlightRx={highlightRx} />
            </h3>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-slate-500">
            <span className="font-mono text-[11px] text-slate-400">
              <HighlightText text={tenderId} highlightRx={highlightRx} />
            </span>
            <span aria-hidden>·</span>
            <span className="truncate">
              <HighlightText text={authorityText} highlightRx={highlightRx} />
            </span>
          </div>
          {descSnippet && (
            <p className="mt-1 line-clamp-1 text-[11px] text-slate-600">
              <HighlightText text={descSnippet} highlightRx={highlightRx} />
            </p>
          )}
          {(doc.emd != null || turnVal != null || Boolean(expText) || msmeBadge) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
              {doc.emd != null && (
                <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 font-medium text-indigo-800">
                  EMD: {formatINRCompact(doc.emd)}
                </span>
              )}
              {turnVal != null && (
                <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-800">
                  Turnover: {formatINRCompact(turnVal)}
                </span>
              )}
              {expText && (
                <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 font-medium text-sky-800">
                  Experience Required
                </span>
              )}
              {msmeBadge && (
                <span className="rounded border border-teal-200 bg-teal-50 px-1.5 py-0.5 font-medium text-teal-800">
                  MSME / Startup
                </span>
              )}
            </div>
          )}
          {searchMatch?.matched_fields && searchMatch.matched_fields.length > 0 && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="search-matched-fields">
              <span className="rounded bg-blue-50 px-1.5 py-0.5 font-medium text-blue-700">
                Matched in: {searchMatch.matched_fields.slice(0, 4).join(" · ")}
              </span>
              {(searchMatch.matched_keywords ?? []).slice(0, 2).map((kw) => (
                <span key={kw} className="rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-700">
                  {kw}
                </span>
              ))}
            </div>
          )}
        </Link>
      </div>

      {/* Right metadata pills aligned cleanly on one row */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs lg:justify-end">
        <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-slate-700">
          {locationText}
        </span>
        <span className="inline-flex items-center rounded-md border border-slate-200 bg-white px-2.5 py-1 font-semibold tabular-nums text-slate-800">
          {resolveEstimatedValue(doc.value, doc.emd, doc.value_estimated_from_emd).label ?? "Refer NIT Document"}
        </span>
        <span className={`inline-flex items-center rounded-md border px-2.5 py-1 font-medium ${countdownTone}`}>
          {doc.closing_at ? `${formatDate(doc.closing_at)} · ${countdownText}` : "Open notice"}
        </span>
        <SourceBadge source={doc.source} />
        <StatusBadge status={doc.status} closingAt={doc.closing_at} />
        <button
          type="button"
          onClick={onToggleBookmark}
          aria-label={bookmarked ? "Remove star" : "Star tender"}
          className={`rounded-md border px-2 py-1 text-sm leading-none transition-colors hover:bg-amber-50 ${
            bookmarked
              ? "border-amber-300 bg-amber-50 text-amber-500"
              : "border-slate-200 bg-white text-slate-400 hover:text-amber-500"
          }`}
        >
          {bookmarked ? "★" : "☆"}
        </button>
      </div>
    </article>
  );
}

function NewTag() {
  return (
    <span className="mt-0.5 shrink-0 rounded bg-accent-100 px-1 py-px text-[9px] font-bold uppercase tracking-wider text-accent-700">
      New
    </span>
  );
}
