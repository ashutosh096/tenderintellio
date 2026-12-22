import { useEffect, useState } from "react";
import { useTenderDetails } from "../lib/details";
import { formatAuthority, formatDateTime, formatINRCompact, relativeDeadline } from "../lib/format";
import { classifyEhmCategory, evaluateProfileVerdict } from "../lib/match";
import { useWorkspace } from "../lib/store";
import { SourceBadge, StatusBadge } from "./Badges";
import type { TenderDoc } from "../lib/types";

function cleanIdent(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isSystemTenderId(value: string | null | undefined): boolean {
  if (!value) return false;
  return /^(?:\d{4}_[A-Za-z0-9]+_\d+_\d+|GEM\/\d{4}\/[A-Za-z]+\/\d+)$/i.test(value.trim());
}

/** Right-side vertical slide-over drawer showing the Main Brief of a similar tender. */
export default function SimilarTenderDrawer({
  tender,
  onClose,
  onViewFull,
}: {
  tender: TenderDoc;
  onClose: () => void;
  onViewFull: (id: string) => void;
}) {
  const ws = useWorkspace();
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const {
    docs: [fullDoc],
  } = useTenderDetails([tender]);

  const s = fullDoc ?? tender;

  useEffect(() => {
    const id = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(id);
  }, [tender.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const tnClean = cleanIdent(s.tender_number);
  const refClean = cleanIdent(s.ref);
  const sysId = isSystemTenderId(tnClean) ? tnClean : isSystemTenderId(refClean) ? refClean : null;
  const refNo = refClean && refClean !== sysId ? refClean : !sysId ? tnClean : null;
  const primaryId = sysId ?? refNo ?? s.id;
  const idLabel = sysId ? "TENDER ID" : refNo ? "REF NO." : "RECORD ID";

  const ehmCategory = classifyEhmCategory(s);
  const fit = evaluateProfileVerdict(s, ws.profile);
  const verdictCls =
    fit.verdict === "BID"
      ? "border-emerald-300 bg-emerald-50 text-emerald-700"
      : fit.verdict === "NO-BID"
        ? "border-red-300 bg-red-50 text-red-700"
        : "border-amber-300 bg-amber-50 text-amber-700";

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(primaryId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* fallback: code block remains selectable */
    }
  };

  return (
    <>
      <div
        className={`fixed inset-0 z-40 bg-black/40 transition-opacity duration-300 ${
          visible ? "opacity-100" : "opacity-0"
        }`}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Quick brief: ${s.title ?? s.id}`}
        data-testid="similar-tender-drawer"
        className={`fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-ink-200 bg-white shadow-2xl transition-transform duration-300 ease-out ${
          visible ? "translate-x-0" : "translate-x-full"
        }`}
      >
        {/* Top bar */}
        <div className="flex items-center justify-between gap-2 border-b border-ink-200 px-4 py-3">
          <span className="text-xs font-semibold uppercase tracking-wide text-ink-500">Quick Brief</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onViewFull(s.id)}
              className="btn btn-primary !py-1 text-xs"
            >
              View Full Tender →
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close quick brief"
              className="btn !py-1 text-xs"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <StatusBadge status={s.status} closingAt={s.closing_at} />
              <SourceBadge source={s.source} />
            </div>
            <h3 className="mt-2 text-base font-bold leading-snug text-ink-900">{s.title ?? "Untitled tender"}</h3>
            <p className="mt-1 text-xs text-ink-600">{formatAuthority(s.authority) || s.source}</p>
          </div>

          {/* System Tender ID / Ref No. */}
          <div className="rounded-md border border-ink-200 bg-ink-50/70 px-3 py-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold uppercase tracking-wider text-ink-500">{idLabel}</span>
              <button type="button" onClick={() => void copyId()} className="btn !py-0.5 text-[11px]">
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <code className="mt-1 block select-all break-all font-mono text-ink-800">{primaryId}</code>
            {sysId && refNo && (
              <p className="mt-1 text-[11px] text-ink-500">
                Ref No.: <code className="font-mono text-ink-700">{refNo}</code>
              </p>
            )}
          </div>

          {/* 2x2 Key Metrics Grid */}
          <dl className="grid grid-cols-2 gap-3 rounded-md border border-ink-200 p-3 text-xs">
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Estimated Value</dt>
              <dd className="mt-0.5 font-semibold text-ink-800">
                {s.value != null ? formatINRCompact(s.value) : <span className="italic font-normal text-ink-400">Not disclosed</span>}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">EMD</dt>
              <dd className="mt-0.5 font-semibold text-ink-800">
                {s.emd != null ? formatINRCompact(s.emd) : <span className="italic font-normal text-ink-400">Not disclosed</span>}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Published Date</dt>
              <dd className="mt-0.5 text-ink-700">
                {s.published_at ? formatDateTime(s.published_at) : <span className="italic text-ink-400">Not disclosed</span>}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Closing Date</dt>
              <dd className="mt-0.5 font-semibold text-ink-800">
                {s.closing_at ? (
                  <>
                    <span className="block">{relativeDeadline(s.closing_at)}</span>
                    <span className="block text-[11px] font-normal text-ink-500">{formatDateTime(s.closing_at)}</span>
                  </>
                ) : (
                  <span className="italic font-normal text-ink-400">Open notice</span>
                )}
              </dd>
            </div>
          </dl>

          {/* EHM Category & Fit Verdict */}
          <div className="space-y-2 rounded-md border border-ink-200 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="rounded-full bg-ink-100 px-2.5 py-0.5 font-medium text-ink-700">{ehmCategory}</span>
              <span className={`chip border px-2 py-0.5 font-bold ${verdictCls}`}>
                {fit.verdict}
                {ws.profile ? ` · ${fit.score}%` : ""}
              </span>
            </div>
            <p className="leading-relaxed text-ink-600">{fit.note}</p>
          </div>

          {/* Concise Scope Description */}
          <div className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-500">Scope Summary</h4>
            <p className="text-xs leading-relaxed text-ink-700">
              {s.description
                ? s.description.slice(0, 480) + (s.description.length > 480 ? "…" : "")
                : `${s.title ?? "Tender notice"} issued by ${formatAuthority(s.authority) || s.source}. Open full tender for documents and AI eligibility audit.`}
            </p>
          </div>
        </div>

        {/* Bottom bar */}
        <div className="flex items-center justify-between gap-2 border-t border-ink-200 bg-ink-50/70 px-4 py-3">
          <button type="button" onClick={onClose} className="btn text-xs">
            Close
          </button>
          <button
            type="button"
            onClick={() => onViewFull(s.id)}
            className="btn btn-primary text-xs"
          >
            View Full Tender →
          </button>
        </div>
      </aside>
    </>
  );
}
