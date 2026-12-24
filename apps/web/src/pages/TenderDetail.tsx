import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import JSZip from "jszip";
import { useData } from "../App";
import { assetUrl } from "../lib/data";
import { analyzeTender, fetchTenderEligibility, uploadTenderNitPdf } from "../lib/api";
import { isTenderSaved, toggleSaved, useWorkspace } from "../lib/store";
import { cleanTenderTitle, formatAuthority, formatDate, formatINR, formatINRCompact, formatDateTime, isTenderClosed, relativeDeadline, resolveEstimatedValue, timeAgo } from "../lib/format";
import { getTopSimilarTenders, parseInrThreshold, type SimilarTenderMatch } from "../lib/match";
import { useTenderDetails, type DetailsState } from "../lib/details";
import { buildCsv, buildIcs, downloadBlob } from "../lib/export";
import { ACTIVE_PORTALS } from "./SourcesPage";
import { SourceBadge, StatusBadge, EmptyState } from "../components/Badges";
import InlineDocumentModal, { isPreviewableDoc, safeDocHref, type AttachedDoc } from "../components/InlineDocumentModal";
import { StructuredAnswerBody } from "../components/AiPanel";
import SimilarTenderDrawer from "../components/SimilarTenderDrawer";
import type { IsolatedEligibilityPayload, TenderDoc, TenderAIAnalysis } from "../lib/types";

const TABS = ["overview", "eligibility", "documents", "timeline", "ai"] as const;
type Tab = (typeof TABS)[number];

export default function TenderDetail({
  copilotOpen,
  setCopilotOpen,
  compareIds,
  toggleCompare,
}: {
  copilotOpen: boolean;
  setCopilotOpen: (v: boolean) => void;
  compareIds: string[];
  toggleCompare: (id: string) => void;
}) {
  const { id = "" } = useParams();
  const { byId, docs } = useData();
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>("overview");
  const ws = useWorkspace();
  const starred = isTenderSaved(ws, id);
  const [quickDocModal, setQuickDocModal] = useState<{
    open: boolean;
    initialIndex: number;
    initialPage: number | null;
  }>({ open: false, initialIndex: 0, initialPage: null });
  const [selectedSimilar, setSelectedSimilar] = useState<TenderDoc | null>(null);
  const [isolatedEligById, setIsolatedEligById] = useState<Record<string, IsolatedEligibilityPayload>>({});
  const {
    docs: [baseDoc],
    state: detailState,
  } = useTenderDetails([byId.get(id)]);

  const doc = useMemo(() => {
    if (!baseDoc) return undefined;
    const ov = isolatedEligById[baseDoc.id];
    if (!ov || ov.tender_id !== baseDoc.id) return baseDoc;
    return {
      ...baseDoc,
      value: ov.estimated_value_amount ?? baseDoc.value,
      emd: ov.emd_amount ?? baseDoc.emd,
      extracted_eligibility: ov.extracted_eligibility ?? baseDoc.extracted_eligibility,
      documents: ov.documents && ov.documents.length > 0 ? ov.documents : baseDoc.documents,
      evidence_chunks:
        ov.evidence_chunks && ov.evidence_chunks.length > 0 ? ov.evidence_chunks : baseDoc.evidence_chunks,
    };
  }, [baseDoc, isolatedEligById]);

  useEffect(() => {
    setQuickDocModal({ open: false, initialIndex: 0, initialPage: null });
    setSelectedSimilar(null);
  }, [id]);

  // Isolate per-tender server eligibility strictly by doc.id
  useEffect(() => {
    if (!baseDoc?.id) return;
    const targetId = baseDoc.id;
    const ctrl = new AbortController();
    void fetchTenderEligibility(targetId, ctrl.signal).then((payload) => {
      if (!ctrl.signal.aborted && payload && payload.tender_id === targetId) {
        setIsolatedEligById((cur) => ({ ...cur, [targetId]: payload }));
      }
    });
    return () => ctrl.abort();
  }, [baseDoc?.id]);

  const similar = useMemo(() => {
    if (!doc) return [];
    return getTopSimilarTenders(doc, docs, 4);
  }, [docs, doc]);

  const quickDocs = useMemo(() => (doc ? resolveQuickDocs(doc) : []), [doc]);

  if (!doc) {
    return <EmptyState title="Tender not found" hint="It may have been archived. Try searching for its title or tender number." />;
  }

  const addToCalendar = (remind = false) => {
    if (!doc.closing_at) return;
    const blob = buildIcs([
      { uid: `${doc.id}-closing`, title: `Bid closing: ${doc.title ?? doc.tender_number ?? doc.id}`, start: new Date(doc.closing_at), url: doc.url, remind },
      ...(doc.pre_bid_meeting_at
        ? [{ uid: `${doc.id}-prebid`, title: `Pre-bid meeting: ${doc.title ?? doc.id}`, start: new Date(doc.pre_bid_meeting_at), url: doc.url }]
        : []),
    ]);
    downloadBlob(blob, `opentender-${doc.tender_number ?? doc.id.slice(0, 8)}.ics`);
  };

  const exportCsv = () => {
    const row = flattenForCsv(doc);
    const values = Object.entries(row).map(([field, value]) => ({ field, value }));
    downloadBlob(buildCsv(values, ["field", "value"]), `tender-${doc.tender_number ?? doc.id.slice(0, 8)}.csv`);
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-5">
      {/* Hero: Option 1 Unified Stat Box with Top Timeline Pill */}
      <div className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <StatusBadge status={doc.status} closingAt={doc.closing_at} />
            <SourceBadge source={doc.source} />
          </div>
          <div className="shrink-0">
            <HeaderTimelinePill doc={doc} onJumpToTimeline={() => setTab("timeline")} />
          </div>
        </div>
        <h1 className="mt-3 text-xl font-bold leading-snug text-slate-900">{cleanTenderTitle(doc.title, "Untitled tender")}</h1>
        <p className="mt-1 text-sm text-slate-600">{formatAuthority(doc.authority)}</p>
        <SmartHeaderSummary doc={doc} />
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => toggleCompare(doc.id)} disabled={!compareIds.includes(doc.id) && compareIds.length >= 5} className="btn">
              {compareIds.includes(doc.id) ? "✓ In compare list" : "Compare"}
            </button>
            <button onClick={() => addToCalendar()} disabled={!doc.closing_at} className="btn">Add to calendar</button>
            <button className="btn" disabled={!doc.closing_at} onClick={() => addToCalendar(true)}>Remind me 1 day before</button>
            <button onClick={exportCsv} className="btn">Export</button>
            <button
              type="button"
              onClick={() => toggleSaved(doc.id)}
              aria-pressed={starred}
              className={`btn flex items-center gap-1.5 ${
                starred ? "!border-amber-300 !bg-amber-50 !text-amber-800" : ""
              }`}
            >
              <span aria-hidden="true" className={starred ? "text-amber-500" : "text-ink-400"}>
                {starred ? "★" : "☆"}
              </span>
              <span>{starred ? "Starred" : "Star"}</span>
            </button>
            <button onClick={() => setCopilotOpen(!copilotOpen)} className="btn btn-primary">Ask AI about this tender</button>
          </div>
          <OfficialPortalAction doc={doc} />
        </div>
      </div>

      {/* Tabs */}
      <div className="sticky top-[57px] z-10 -mx-4 mt-4 bg-ink-50/95 px-4 py-2 backdrop-blur">
        <div role="tablist" aria-label="Tender sections" className="flex gap-1 overflow-x-auto">
          {TABS.map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium capitalize ${
                tab === t ? "bg-white text-ink-900 shadow-sm ring-1 ring-ink-200" : "text-ink-500 hover:text-ink-800"
              }`}
            >
              {t === "ai" ? "AI Analysis" : t}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 min-h-64">
        {tab === "overview" && (
          <Overview
            key={doc.id}
            doc={doc}
            docsCount={quickDocs.length}
            onOpenQuickDoc={() => setQuickDocModal({ open: true, initialIndex: 0, initialPage: null })}
          />
        )}
        {tab === "eligibility" && (
          <Eligibility
            key={doc.id}
            doc={doc}
            detail={detailState}
            isolatedEligibility={isolatedEligById[doc.id]?.tender_id === doc.id ? isolatedEligById[doc.id] : null}
            onEligibilityUpdated={(payload) => {
              if (payload.tender_id === doc.id) {
                setIsolatedEligById((cur) => ({ ...cur, [doc.id]: payload }));
              }
            }}
            docsCount={quickDocs.length}
            onOpenQuickDoc={(docName, page) => {
              const target = (docName || "").trim().toLowerCase();
              const matchedIdx = quickDocs.findIndex((d) => {
                const title = (d.title || "").toLowerCase();
                const local = (d.local_url || "").toLowerCase();
                const src = (d.source_url || d.url || "").toLowerCase();
                return Boolean(target) && (title === target || title.includes(target) || local.includes(target) || src.includes(target));
              });
              setQuickDocModal({
                open: true,
                initialIndex: matchedIdx >= 0 ? matchedIdx : 0,
                initialPage: page ?? null,
              });
            }}
          />
        )}
        {tab === "documents" && <Documents key={doc.id} doc={doc} detail={detailState} />}
        {tab === "timeline" && <Timeline key={doc.id} doc={doc} />}
        {tab === "ai" && (
          <AiAnalysis
            key={doc.id}
            doc={doc}
            detail={detailState}
            onOpenCitation={(docName, page) => {
              const target = (docName || "").trim().toLowerCase();
              const matchedIdx = quickDocs.findIndex((d) => {
                const title = (d.title || "").toLowerCase();
                const local = (d.local_url || "").toLowerCase();
                const src = (d.source_url || d.url || "").toLowerCase();
                return Boolean(target) && (title === target || title.includes(target) || local.includes(target) || src.includes(target));
              });
              setQuickDocModal({
                open: true,
                initialIndex: matchedIdx >= 0 ? matchedIdx : 0,
                initialPage: page ?? null,
              });
            }}
          />
        )}
      </div>

      {similar.length > 0 && (
        <SimilarOpportunitiesSection items={similar} onSelect={setSelectedSimilar} />
      )}

      {quickDocModal.open && (
        <InlineDocumentModal
          tender={doc}
          documents={quickDocs}
          initialIndex={quickDocModal.initialIndex}
          initialPage={quickDocModal.initialPage}
          onClose={() => setQuickDocModal({ open: false, initialIndex: 0, initialPage: null })}
        />
      )}

      {selectedSimilar && (
        <SimilarTenderDrawer
          tender={selectedSimilar}
          onClose={() => setSelectedSimilar(null)}
          onViewFull={(similarId) => {
            setSelectedSimilar(null);
            navigate(`/tender/${similarId}`);
          }}
        />
      )}

      {/* Sticky action bar */}
      <div className="fixed inset-x-0 bottom-14 z-20 border-t border-ink-200 bg-white/95 backdrop-blur lg:hidden">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-4 py-2">
          <span className="text-sm font-semibold text-red-600">{relativeDeadline(doc.closing_at)}</span>
          <div className="flex gap-2">
            <button onClick={() => setCopilotOpen(true)} className="btn btn-primary">Ask AI</button>
            {safeHref(doc.url) && (
              <a href={safeHref(doc.url)!} target="_blank" rel="noopener noreferrer nofollow" className="btn">Official ↗</a>
            )}
          </div>
        </div>
      </div>

      <p className="mt-10 text-xs leading-relaxed text-ink-400">
        Discovered {timeAgo(doc.first_seen_at)} · Last checked {timeAgo(doc.last_seen_at ?? doc.first_seen_at)} · Source portal {doc.portal ?? doc.source}. TenderIntellio is an independent
        open-source project and is not affiliated with the Government of India or any procurement authority. Always
        verify on the official portal before bidding.{" "}
        <button className="text-accent-600 hover:underline" onClick={() => navigate("/for-you")}>Back to For You</button>
      </p>
    </div>
  );
}

function Fact({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`min-w-0 ${className}`}>
      <dt className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{label}</dt>
      <dd className="mt-1 text-sm font-semibold text-slate-900">{children}</dd>
    </div>
  );
}

export function SmartHeaderSummary({ doc }: { doc: TenderDoc }) {
  const preqText = `${doc.extracted_eligibility?.prequalification_text ?? ""} ${doc.description ?? ""}`;
  const mseExempt =
    /\b(?:msme|mse|startup|nsic)\b[\s\S]{0,80}\b(?:exempt|relax|waiv)|\b(?:exempt|relax|waiv)[\s\S]{0,80}\b(?:msme|mse|startup|nsic)\b/i.test(
      preqText,
    );
  const closedLive = isTenderClosed(doc.status, doc.closing_at);
  const deadlineLabel = relativeDeadline(doc.closing_at);
  const deadlineTone = !doc.closing_at
    ? "border-sky-200 bg-sky-50 text-sky-700"
    : closedLive || /closed|passed/i.test(deadlineLabel)
      ? "border-rose-200 bg-rose-50 text-rose-700"
      : /today|tomorrow|hours?|1 day|2 days|3 days/i.test(deadlineLabel)
        ? "border-amber-200 bg-amber-50 text-amber-800"
        : "border-emerald-200 bg-emerald-50 text-emerald-700";

  return (
    <dl
      className="mt-4 grid grid-cols-2 gap-4 rounded-xl border border-slate-200/80 bg-slate-50 px-4 py-3.5 lg:grid-cols-4 lg:divide-x lg:divide-slate-200"
      data-testid="smart-header-summary"
    >
      {/* 1. Tender Value */}
      <Fact label="Tender Value">
        {(() => {
          const resolved = resolveEstimatedValue(doc.value, doc.emd, doc.value_estimated_from_emd);
          if (resolved.amount == null) {
            return <span className="text-slate-600">Refer Docs</span>;
          }
          return resolved.estimatedFromEmd ? (
            <span title="Estimated using standard 2% EMD rule (50 × EMD)">{resolved.label}</span>
          ) : (
            <>
              {formatINRCompact(resolved.amount)}
              <span className="ml-1 text-[11px] font-normal text-slate-500">{formatINR(resolved.amount)}</span>
            </>
          );
        })()}
      </Fact>

      {/* 2. EMD Value */}
      <Fact label="EMD Value" className="lg:pl-4">
        {doc.emd != null ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span>{formatINRCompact(doc.emd)}</span>
            {mseExempt && (
              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200">
                Exempted
              </span>
            )}
          </div>
        ) : mseExempt ? (
          <span className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
            Exempted
          </span>
        ) : (
          <span className="text-slate-600">Refer Docs</span>
        )}
      </Fact>

      {/* 3. Tender Fee */}
      <Fact label="Tender Fee" className="lg:pl-4">
        {doc.fee != null ? (
          doc.fee === 0 ? (
            <span className="text-emerald-700">Nil</span>
          ) : (
            formatINRCompact(doc.fee)
          )
        ) : mseExempt ? (
          <span className="text-emerald-700">Exempted</span>
        ) : (
          <span className="text-slate-600">Refer Docs</span>
        )}
      </Fact>

      {/* 4. Last Date */}
      <Fact label="Last Date" className="lg:pl-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-semibold text-slate-900">
            {doc.closing_at ? formatDateTime(doc.closing_at) : "Open notice"}
          </span>
          <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${deadlineTone}`}>
            · {doc.closing_at ? deadlineLabel : "No fixed date"}
          </span>
        </div>
      </Fact>
    </dl>
  );
}

function cleanIdent(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function Overview({
  doc,
  docsCount,
  onOpenQuickDoc,
}: {
  doc: TenderDoc;
  docsCount: number;
  onOpenQuickDoc: () => void;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  // Missing fields stay visible: "Not disclosed" = the portal did not publish it
  // for this tender; "Unknown" = we could not determine it. Never shown as zero.
  const ND = "Not disclosed";
  const UNK = "Unknown";
  const dt = (s: string | null) => (s ? formatDateTime(s) : ND);
  const money = (n: number | null) => (n != null ? `${formatINRCompact(n)} (${formatINR(n)})` : ND);
  const tenderIdValue = cleanIdent(doc.tender_number) ?? doc.id;
  const refValue = cleanIdent(doc.ref);
  const copyIdent = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {
      /* clipboard unavailable: text remains selectable */
    }
  };
  const rows: [string, string | null, string][] = [
    ["Authority", formatAuthority(doc.authority) || null, UNK],
    ["Tender ID", tenderIdValue, UNK],
    ["Reference Number", refValue, UNK],
    ["Category", doc.category, UNK],
    ["Type", doc.type, UNK],
    ["Location", [...new Set([doc.city, doc.district, doc.state])].filter(Boolean).join(", ") || null, UNK],
    ["Estimated value", (() => {
      const r = resolveEstimatedValue(doc.value, doc.emd, doc.value_estimated_from_emd);
      if (r.amount == null) return null;
      return r.estimatedFromEmd ? `${r.label} (${money(r.amount)})` : money(r.amount);
    })(), ND],
    ["EMD", doc.emd != null ? money(doc.emd) : null, ND],
    ["Tender fee", doc.fee != null ? money(doc.fee) : null, ND],
    ["Published", dt(doc.published_at), ND],
    ["Closing", dt(doc.closing_at), ND],
    ["Bid opening", dt(doc.opening_at ?? null), ND],
    ["Pre-bid meeting", dt(doc.pre_bid_meeting_at ?? null), ND],
    ...(doc.description ? ([["Description", doc.description, ND]] as [string, string | null, string][]) : []),
    ["Award", doc.award?.winning_bidder ?? null, "No published award in this record"],
  ];
  return (
    <div className="card divide-y divide-ink-100">
      {rows.map(([k, v, missing]) => (
        <div key={k} className="grid grid-cols-[9rem_1fr] gap-3 px-4 py-2.5 text-sm">
          <span className="font-medium text-ink-500">{k}</span>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {v && v !== ND ? (
                <span className={`break-words text-ink-800 ${k === "Tender ID" || k === "Reference Number" ? "select-all font-mono text-[13px]" : ""}`}>
                  {v}
                </span>
              ) : (
                <span className="italic text-ink-400">{missing}</span>
              )}
              {(k === "Tender ID" || k === "Reference Number") && v && v !== ND && (
                <button
                  type="button"
                  onClick={() => copyIdent(k, v)}
                  className="btn !px-2 !py-0.5 text-[11px]"
                  aria-label={`Copy ${k}`}
                >
                  {copiedKey === k ? "Copied ✓" : "Copy"}
                </button>
              )}
            </div>
            {k === "Authority" && (
              <button
                type="button"
                onClick={onOpenQuickDoc}
                className="btn !py-1 text-xs !border-accent-200 !bg-accent-50 !text-accent-700 hover:!bg-accent-100"
              >
                View Document{docsCount > 1 ? ` (${docsCount})` : ""}
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Only http(s) links are ever rendered as hrefs. */
function safeHref(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:" ? p.href : null;
  } catch {
    return null;
  }
}

const isSessionBound = (doc: TenderDoc) => doc.source.startsWith("gepnic");

const DIRECT_DOC_PATH_RE = /\/(?:showbidDocument|showradocumentPdf|showdirectradocumentPdf)\b|\.(?:pdf|docx?|xlsx?|zip)$/i;

export function isDirectDocumentUrl(u: string | null | undefined): boolean {
  if (!u) return false;
  try {
    const parsed = new URL(u);
    return DIRECT_DOC_PATH_RE.test(parsed.pathname);
  } catch {
    return DIRECT_DOC_PATH_RE.test(u.split("?")[0] ?? "");
  }
}

export function isGemTender(doc: Pick<TenderDoc, "source" | "tender_number" | "url">): boolean {
  if (doc.source === "gem_browser" || doc.source === "gem_bids") return true;
  if (/^GEM\//i.test(doc.tender_number ?? "")) return true;
  return /bidplus\.gem\.gov\.in/i.test(doc.url ?? "");
}

export function resolveOfficialPortalUrl(
  doc: Pick<TenderDoc, "url" | "source" | "portal" | "tender_number">,
): string | null {
  const raw = safeHref(doc.url);
  if (raw && !isDirectDocumentUrl(raw)) {
    return raw;
  }
  if (isGemTender(doc)) {
    return "https://bidplus.gem.gov.in/all-bids";
  }
  const knownPortal = ACTIVE_PORTALS.find((p) => p.id === doc.source)?.url;
  if (knownPortal) return safeHref(knownPortal);
  const portalHref = safeHref(doc.portal);
  if (portalHref && !isDirectDocumentUrl(portalHref)) return portalHref;
  if (raw) {
    try {
      return `${new URL(raw).origin}/`;
    } catch {
      return raw;
    }
  }
  return null;
}

export function resolveQuickDocs(doc: TenderDoc): AttachedDoc[] {
  const docs: AttachedDoc[] = doc.documents ? [...doc.documents] : [];
  if (doc.url && isDirectDocumentUrl(doc.url)) {
    const exists = docs.some((d) => (d.source_url ?? d.url) === doc.url);
    if (!exists) {
      docs.push({
        title: cleanTenderTitle(doc.title, "Official Bid Document (PDF)"),
        type: "nit",
        source_url: doc.url,
      });
    }
  }
  return docs;
}

export function OfficialPortalAction({ doc }: { doc: TenderDoc }) {
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const portalHref = resolveOfficialPortalUrl(doc);
  const gem = isGemTender(doc);
  const bidId = cleanIdent(doc.tender_number) ?? cleanIdent(doc.ref) ?? doc.id;

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!portalHref) return null;

  const handleClick = () => {
    if (!gem || !bidId) return;
    try {
      void navigator.clipboard?.writeText(bidId).catch(() => {});
    } catch {
      /* ignore clipboard restrictions */
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    setToastMsg(`Copied ${bidId} — opening GeM BidPlus portal`);
    timerRef.current = setTimeout(() => setToastMsg(null), 4000);
  };

  return (
    <>
      <a
        href={portalHref}
        target="_blank"
        rel="noopener noreferrer nofollow"
        onClick={handleClick}
        data-testid="view-official-tender-link"
        className="btn !border-accent-200 !bg-accent-50 !text-accent-700 hover:!bg-accent-100"
      >
        {isSessionBound(doc) ? "Open official portal ↗" : "View official tender ↗"}
      </a>
      {toastMsg && (
        <div
          role="status"
          data-testid="official-portal-toast"
          className="fixed bottom-5 right-5 z-50 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-medium text-white shadow-lg"
        >
          {toastMsg}
        </div>
      )}
    </>
  );
}

/** Placeholder while the detail shard loads, or when it is missing. */
function DetailGate({ detail, what }: { detail: DetailsState; what: string }) {
  if (detail === "loading") return <p className="card p-4 text-sm text-ink-400" role="status">Loading {what}…</p>;
  return <EmptyState title="Details unavailable" hint={`The ${what} for this tender could not be loaded. Use the official portal link for the authoritative record.`} />;
}

export interface EligibilityClauseItem {
  text: string;
  page?: number | null;
  doc?: string | null;
}

export interface TenderEligibilityBreakdown {
  turnover: EligibilityClauseItem;
  experience: EligibilityClauseItem;
  msmeRelaxation: EligibilityClauseItem;
  technicalCertifications: EligibilityClauseItem;
  consortiumJv: EligibilityClauseItem;
  additionalClauses: EligibilityClauseItem[];
}

const ABBR_DOT_RE =
  /\b(Rs|No|Nos|Ref|Dt|Sl|Cr|Ltd|Pvt|Mr|Mrs|Ms|Dr|Prof|Sec|Cl|Art|Sr|S\.No|Sr\.No|approx|etc|viz|i\.e|e\.g)\.\s+/gi;

function splitFullSentences(raw: string): string[] {
  const normalized = raw.replace(/[ \t]*\n[ \t]*/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  const shielded = normalized.replace(ABBR_DOT_RE, (_m, abbr: string) => `${abbr}\u0000 `);
  return shielded
    .split(/(?<=[.!?])(?<!\b\d\.)(?<!\b\d\d\.)\s+(?=[A-Z(\[])/)
    .map((s) => s.replace(/\u0000/g, ".").trim())
    .filter((s) => s.length >= 12);
}

function isLikelyTruncatedClause(text: string | null | undefined): boolean {
  if (!text) return true;
  const s = text.trim();
  if (s.length < 18) return true;
  if (/\.\.\.$|…$/.test(s)) return true;
  if (/\b(?:for|of|in|to|and|or|the|a|an|with|by|at|on)$/i.test(s)) return true;
  return false;
}

function findMatchingChunkSentence(
  doc: TenderDoc,
  pat: RegExp,
  excludeLower: Set<string> = new Set(),
): EligibilityClauseItem | null {
  for (const ch of doc.evidence_chunks ?? []) {
    const sentences = splitFullSentences(ch.text);
    for (const s of sentences) {
      if (s.length < 20) continue;
      const key = s.toLowerCase();
      if (excludeLower.has(key)) continue;
      if (pat.test(s)) {
        return { text: s, page: ch.page ?? null, doc: ch.doc || null };
      }
    }
    if (pat.test(ch.text) && sentences.length === 0) {
      const cleaned = ch.text.replace(/\s+/g, " ").trim();
      if (cleaned.length >= 20 && !excludeLower.has(cleaned.toLowerCase())) {
        return { text: cleaned, page: ch.page ?? null, doc: ch.doc || null };
      }
    }
  }
  return null;
}

export function extractTenderEligibilityBreakdown(doc: TenderDoc): TenderEligibilityBreakdown {
  const extracted = doc.extracted_eligibility;
  const reqs = doc.ai?.eligibility?.requirements ?? [];
  const exemptionsNoted = doc.ai?.eligibility?.exemptions_noted ?? [];
  const seen = new Set<string>();
  const markSeen = (item: EligibilityClauseItem | null) => {
    if (item?.text) seen.add(item.text.toLowerCase());
  };

  // 1. Minimum Annual Turnover
  const rawTurn = extracted?.turnover_requirement_text?.trim();
  const chunkTurn = findMatchingChunkSentence(
    doc,
    /\b(?:(?:average\s+)?annual\s+turnover|net\s*worth|minimum\s+turnover|ca\s+certificate)\b/i,
  );
  const aiTurn = reqs.find((r) => /turnover/i.test(r.requirement));
  const turnover: EligibilityClauseItem =
    chunkTurn && (isLikelyTruncatedClause(rawTurn) || chunkTurn.text.length > (rawTurn?.length ?? 0))
      ? chunkTurn
      : rawTurn && !isLikelyTruncatedClause(rawTurn)
        ? { text: rawTurn, page: chunkTurn?.page ?? null, doc: chunkTurn?.doc ?? null }
        : aiTurn
          ? { text: `${aiTurn.requirement}${aiTurn.value ? `: ${aiTurn.value}` : ""}`, page: aiTurn.source_page ?? null }
          : rawTurn
            ? { text: rawTurn }
            : { text: "Not specified in tender notice" };
  markSeen(turnover);

  // 2. Past Work Experience
  const rawExp = extracted?.experience_requirement_text?.trim();
  const chunkExp = findMatchingChunkSentence(
    doc,
    /\b(?:\d+\s*\+?\s*years?\s+(?:of\s+)?(?:past\s+)?experience|past\s+experience|work\s+experience|similar\s+(?:nature\s+of\s+)?(?:works?|assignments?|services?|projects?)\s+(?:completed|executed|undertaken|experience)|work\s+orders?|completion\s+certificates?)\b/i,
    seen,
  );
  const aiExp = reqs.find((r) => /experience|similar/i.test(r.requirement));
  const experience: EligibilityClauseItem =
    chunkExp && (isLikelyTruncatedClause(rawExp) || chunkExp.text.length > (rawExp?.length ?? 0))
      ? chunkExp
      : rawExp && !isLikelyTruncatedClause(rawExp)
        ? { text: rawExp, page: chunkExp?.page ?? null, doc: chunkExp?.doc ?? null }
        : aiExp
          ? { text: `${aiExp.requirement}${aiExp.value ? `: ${aiExp.value}` : ""}`, page: aiExp.source_page ?? null }
          : rawExp
            ? { text: rawExp }
            : { text: "Refer attached NIT" };
  markSeen(experience);

  // 3. MSME / Startup Relaxation
  const rawPreq = extracted?.prequalification_text?.trim();
  const chunkMsme = findMatchingChunkSentence(
    doc,
    /\b(?:MSME|MSE|Micro\s+and\s+Small|Startup|DPIIT|NSIC|Udyam)\b[^\n]{0,220}\b(?:exempt|relax|waiv|prefer|benefit|turnover|experience)\b|\b(?:exempt|relax|waiv)[^\n]{0,160}\b(?:MSME|MSE|Startup|Udyam|NSIC)\b/i,
    seen,
  );
  const rawMsmePart =
    rawPreq && /\b(?:msme|mse|startup|udyam|nsic)\b/i.test(rawPreq) && !isLikelyTruncatedClause(rawPreq)
      ? rawPreq
      : null;
  const msmeRelaxation: EligibilityClauseItem = chunkMsme
    ? chunkMsme
    : rawMsmePart
      ? { text: rawMsmePart }
      : exemptionsNoted.length > 0
        ? { text: exemptionsNoted.join("; ") }
        : { text: "Not specified in tender notice" };
  markSeen(msmeRelaxation);

  // 4. Technical / OEM & Certifications
  const chunkTech = findMatchingChunkSentence(
    doc,
    /\b(?:ISO\s*\d{4,5}|OEM|manufacturer\s+authori[sz]ation|\bMAF\b|\bNABET\b|\bQCI\b|\bBIS\b|PAN|GSTIN|GST\s+registration|statutory\s+licen[cs]e|technical\s+(?:criteria|capacity|qualification))\b/i,
    seen,
  );
  const aiTech = reqs.find((r) => /iso|certif|oem|licen[cs]|gst|pan|technical/i.test(r.requirement));
  const technicalCertifications: EligibilityClauseItem = chunkTech
    ? chunkTech
    : aiTech
      ? { text: `${aiTech.requirement}${aiTech.value ? `: ${aiTech.value}` : ""}`, page: aiTech.source_page ?? null }
      : { text: "Standard PAN, GSTIN, and technical compliance (refer NIT)" };
  markSeen(technicalCertifications);

  // 5. Consortium / Joint Venture (JV)
  const chunkJv = findMatchingChunkSentence(
    doc,
    /\b(?:joint\s+venture|consortium|\bJV\b|association\s+of\s+firms)\b/i,
    seen,
  );
  const consortiumJv: EligibilityClauseItem = chunkJv
    ? chunkJv
    : { text: "Not specified in tender notice (verify ITB)" };
  markSeen(consortiumJv);

  // 6. Additional Qualification Clauses from chunks + AI eligibility reqs
  const additionalClauses: EligibilityClauseItem[] = [];
  const addSeen = new Set(seen);
  const qualRe = /\b(?:eligib|qualif|pre-?qualification|bidder\s+(?:must|shall|should)|not\s+(?:be\s+)?black\s*list|debar|bid\s+capacity|financial\s+bid|technical\s+bid|undertaking)\b/i;

  for (const ch of doc.evidence_chunks ?? []) {
    for (const s of splitFullSentences(ch.text)) {
      if (s.length < 25 || s.length > 550) continue;
      const key = s.toLowerCase();
      if (addSeen.has(key)) continue;
      if (qualRe.test(s)) {
        addSeen.add(key);
        additionalClauses.push({ text: s, page: ch.page ?? null, doc: ch.doc || null });
        if (additionalClauses.length >= 6) break;
      }
    }
    if (additionalClauses.length >= 6) break;
  }

  for (const r of reqs) {
    if (additionalClauses.length >= 6) break;
    const label = `${r.requirement}${r.operator ? ` ${r.operator}` : ""}${r.value ? ` ${r.value}` : ""}${r.period ? ` (${r.period})` : ""}`.trim();
    if (!addSeen.has(label.toLowerCase())) {
      addSeen.add(label.toLowerCase());
      additionalClauses.push({ text: label, page: r.source_page ?? null, doc: null });
    }
  }

  return {
    turnover,
    experience,
    msmeRelaxation,
    technicalCertifications,
    consortiumJv,
    additionalClauses,
  };
}

export function Eligibility({
  doc,
  detail,
  isolatedEligibility = null,
  onEligibilityUpdated,
  docsCount = 0,
  onOpenQuickDoc,
}: {
  doc: TenderDoc;
  detail: DetailsState;
  isolatedEligibility?: IsolatedEligibilityPayload | null;
  onEligibilityUpdated?: (payload: IsolatedEligibilityPayload) => void;
  docsCount?: number;
  onOpenQuickDoc?: (documentTitle?: string, page?: number | null) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const serverElig =
    isolatedEligibility && isolatedEligibility.tender_id === doc.id ? isolatedEligibility : null;
  const breakdown = extractTenderEligibilityBreakdown(doc);

  const handleUploadFile = async (file: File | null | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".pdf") && file.type !== "application/pdf") {
      setUploadError("Please select a valid .pdf NIT document.");
      return;
    }
    setUploading(true);
    setUploadError(null);
    setUploadSuccess(null);
    try {
      const updated = await uploadTenderNitPdf(doc.id, file);
      if (updated.tender_id === doc.id) {
        onEligibilityUpdated?.(updated);
        setUploadSuccess(
          `Extracted eligibility from ${updated.uploaded_filename || file.name} (${updated.pages_extracted ?? 1} page(s), ${updated.chunks_count} chunk(s)).`,
        );
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Failed to extract NIT PDF.");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  // Normalized Indian currency badges keyed strictly to this tender.id
  const emdNorm = doc.emd != null
    ? formatINRCompact(doc.emd)
    : serverElig?.emd && serverElig.emd !== "Refer NIT Document"
      ? serverElig.emd
      : "Refer NIT Document";
  const parsedTurnAmt =
    serverElig?.turnover_amount ?? parseInrThreshold(breakdown.turnover.text);
  const turnNorm = parsedTurnAmt != null
    ? formatINRCompact(parsedTurnAmt)
    : serverElig?.turnover_normalized && serverElig.turnover_normalized !== "Refer NIT Document"
      ? serverElig.turnover_normalized
      : "Refer NIT Document";
  const expKnown =
    breakdown.experience.text !== "Refer attached NIT" &&
    breakdown.experience.text !== "Refer NIT Document";
  const msmeActive =
    serverElig?.msme_flag ||
    /\b(?:msme|mse|udyam)\b/i.test(breakdown.msmeRelaxation.text);
  const startupActive =
    serverElig?.startup_flag ||
    /\b(?:startup|dpiit)\b/i.test(breakdown.msmeRelaxation.text);
  const jvStatus = serverElig?.jv_consortium.status ??
    (/\bnot\s+(?:allowed|permitted)\b/i.test(breakdown.consortiumJv.text)
      ? "Not Allowed"
      : /\b(?:allowed|permitted)\b/i.test(breakdown.consortiumJv.text)
        ? "Allowed"
        : "Not Specified");

  const rows: { label: string; item: EligibilityClauseItem; mutedFallback?: string }[] = [
    {
      label: "Minimum Annual Turnover",
      item:
        breakdown.turnover.text === "Not specified in tender notice" && serverElig?.turnover && serverElig.turnover !== "Refer NIT Document"
          ? { text: serverElig.turnover }
          : breakdown.turnover.text === "Not specified in tender notice"
            ? { text: "Refer NIT Document" }
            : breakdown.turnover,
      mutedFallback: "Refer NIT Document",
    },
    {
      label: "Past Work Experience",
      item:
        breakdown.experience.text === "Refer attached NIT" && serverElig?.experience && serverElig.experience !== "Refer NIT Document"
          ? { text: serverElig.experience }
          : breakdown.experience.text === "Refer attached NIT"
            ? { text: "Refer NIT Document" }
            : breakdown.experience,
      mutedFallback: "Refer NIT Document",
    },
    {
      label: "MSME / Startup Relaxation",
      item:
        breakdown.msmeRelaxation.text === "Not specified in tender notice" && serverElig?.msme_summary
          ? { text: serverElig.msme_summary }
          : breakdown.msmeRelaxation.text === "Not specified in tender notice"
            ? { text: "Refer NIT Document" }
            : breakdown.msmeRelaxation,
      mutedFallback: "Refer NIT Document",
    },
    { label: "Technical / OEM & Certifications", item: breakdown.technicalCertifications },
    {
      label: "Consortium / Joint Venture (JV)",
      item:
        breakdown.consortiumJv.text === "Not specified in tender notice (verify ITB)" && serverElig?.jv_consortium.summary
          ? { text: `${serverElig.jv_consortium.status} — ${serverElig.jv_consortium.summary}`, page: serverElig.jv_consortium.page }
          : breakdown.consortiumJv,
      mutedFallback: "Not specified in tender notice (verify ITB)",
    },
  ];

  const additionalClauses =
    breakdown.additionalClauses.length > 0
      ? breakdown.additionalClauses
      : (serverElig?.qualifications ?? []);

  const renderPageBadge = (item: EligibilityClauseItem) => {
    if (item.page == null) return null;
    if (onOpenQuickDoc) {
      return (
        <button
          type="button"
          onClick={() => onOpenQuickDoc(item.doc ?? undefined, item.page)}
          className="ml-2 inline-flex items-center rounded border border-accent-200 bg-accent-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent-700 hover:bg-accent-100"
          title={`Open ${item.doc || "document"} at page ${item.page}`}
        >
          p. {item.page}
        </button>
      );
    }
    return (
      <span className="ml-2 inline-flex items-center rounded border border-ink-200 bg-ink-50 px-1.5 py-0.5 font-mono text-[11px] text-ink-500">
        p. {item.page}
      </span>
    );
  };

  return (
    <div className="space-y-4" data-testid="tender-eligibility-criteria" data-tender-id={doc.id}>
      {/* Per-Tender Eligibility Badges (EMD, Turnover, Experience, MSME/Startup/JV) */}
      <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="eligibility-summary-badges">
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-semibold ${
            emdNorm === "Refer NIT Document"
              ? "border-slate-200 bg-slate-50 text-slate-600"
              : "border-indigo-200 bg-indigo-50 text-indigo-800"
          }`}
        >
          EMD: {emdNorm}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-semibold ${
            turnNorm === "Refer NIT Document"
              ? "border-slate-200 bg-slate-50 text-slate-600"
              : "border-emerald-200 bg-emerald-50 text-emerald-800"
          }`}
        >
          Turnover: {turnNorm}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-semibold ${
            expKnown
              ? "border-sky-200 bg-sky-50 text-sky-800"
              : "border-slate-200 bg-slate-50 text-slate-600"
          }`}
        >
          Experience: {expKnown ? "Extracted" : "Refer NIT Document"}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-semibold ${
            msmeActive
              ? "border-teal-200 bg-teal-50 text-teal-800"
              : "border-slate-200 bg-slate-50 text-slate-600"
          }`}
        >
          MSME: {msmeActive ? "Exempt / Eligible" : "Refer NIT"}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-semibold ${
            startupActive
              ? "border-teal-200 bg-teal-50 text-teal-800"
              : "border-slate-200 bg-slate-50 text-slate-600"
          }`}
        >
          Startup: {startupActive ? "Exempt / Eligible" : "Refer NIT"}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-semibold ${
            jvStatus === "Allowed"
              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
              : jvStatus === "Not Allowed"
                ? "border-rose-200 bg-rose-50 text-rose-700"
                : "border-slate-200 bg-slate-50 text-slate-600"
          }`}
        >
          JV: {jvStatus === "Not Specified" ? "Refer NIT" : jvStatus}
        </span>
      </div>

      {/* Upload NIT PDF to Extract Eligibility Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const dropped = e.dataTransfer.files?.[0];
          void handleUploadFile(dropped);
        }}
        className={`card flex flex-wrap items-center justify-between gap-3 border-dashed px-4 py-3 text-xs transition ${
          dragging ? "border-blue-500 bg-blue-50/70" : "border-slate-300 bg-slate-50/60"
        }`}
        data-testid="upload-nit-pdf-panel"
      >
        <div>
          <p className="font-semibold text-slate-800">Upload NIT PDF to Extract Eligibility</p>
          <p className="mt-0.5 text-slate-500">
            Manually downloaded the official NIT PDF? Drop or select it to extract EMD, Turnover, Experience &amp; qualification clauses strictly for <span className="font-mono text-slate-700">{doc.id}</span>.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            data-testid="upload-nit-pdf-input"
            onChange={(e) => void handleUploadFile(e.target.files?.[0])}
            className="hidden"
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            data-testid="upload-nit-pdf-btn"
            className="btn btn-primary !py-1.5 text-xs disabled:opacity-50"
          >
            {uploading ? "Extracting PDF…" : "Upload NIT PDF to Extract Eligibility"}
          </button>
        </div>
        {uploadError && (
          <p role="alert" className="w-full rounded border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700">
            {uploadError}
          </p>
        )}
        {uploadSuccess && (
          <p role="status" className="w-full rounded border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700" data-testid="upload-nit-pdf-success">
            {uploadSuccess}
          </p>
        )}
      </div>

      {doc.ai === undefined && doc.extracted_eligibility === undefined && (doc.evidence_chunks?.length ?? 0) === 0 && detail === "loading" && !serverElig && (
        <p className="text-xs text-ink-400" role="status">Loading indexed shard details for {doc.id}…</p>
      )}

      <div className="card divide-y divide-ink-100 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 bg-ink-100/50 px-4 py-2.5">
          <span className="text-xs font-semibold uppercase tracking-wide text-ink-500">
            Tender Eligibility Criteria
          </span>
          {onOpenQuickDoc && (
            <button
              type="button"
              onClick={() => onOpenQuickDoc()}
              className="btn !py-1 text-xs !border-accent-200 !bg-accent-50 !text-accent-700 hover:!bg-accent-100"
            >
              View Document{docsCount > 1 ? ` (${docsCount})` : ""}
            </button>
          )}
        </div>

        {rows.map(({ label, item, mutedFallback }) => {
          const isMuted = Boolean(mutedFallback && item.text === mutedFallback);
          return (
            <div key={label} className="grid grid-cols-[12.5rem_1fr] gap-3 px-4 py-3 text-sm">
              <span className="font-medium text-ink-500">{label}</span>
              <div className="min-w-0 leading-relaxed">
                <span className={isMuted ? "italic text-ink-400" : "text-ink-800"}>{item.text}</span>
                {renderPageBadge(item)}
              </div>
            </div>
          );
        })}

        <div className="grid grid-cols-[12.5rem_1fr] gap-3 px-4 py-3 text-sm">
          <span className="font-medium text-ink-500">Additional Qualification Clauses</span>
          <div className="min-w-0">
            {additionalClauses.length > 0 ? (
              <ul className="list-disc space-y-1.5 pl-4 text-ink-800">
                {additionalClauses.map((clause, idx) => (
                  <li key={idx} className="leading-relaxed">
                    <span>{clause.text}</span>
                    {renderPageBadge(clause)}
                  </li>
                ))}
              </ul>
            ) : (
              <span className="italic text-ink-400">
                Refer NIT Document or upload the PDF above to extract site-specific qualification clauses.
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const DOC_CATEGORIES = ["Tender Page Snapshot", "NIT Documents", "Work Item Documents"] as const;

function docCategory(d: NonNullable<TenderDoc["documents"]>[number]): string {
  if (d.category && (DOC_CATEGORIES as readonly string[]).includes(d.category)) return d.category;
  const low = `${d.title} ${d.source_url ?? d.url ?? ""}`.toLowerCase();
  if ((d.type ?? "").toLowerCase() === "snapshot" || low.endsWith(".html")) return "Tender Page Snapshot";
  if (/corrigend|extension|reply|pre-bid|boq|schedule|drawing|addendum|work/.test(low)) return "Work Item Documents";
  return "NIT Documents";
}

function formatBytes(n: number | null | undefined): string | null {
  if (!n || n <= 0) return null;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function Documents({ doc, detail }: { doc: TenderDoc; detail: DetailsState }) {
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const [zipping, setZipping] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);

  const docsList = useMemo(() => resolveQuickDocs(doc), [doc]);

  if (doc.documents === undefined && docsList.length === 0) {
    return <DetailGate detail={detail} what="documents" />;
  }
  if (!docsList.length) {
    return (
      <div className="space-y-3">
        <EmptyState
          title="No standalone PDFs indexed"
          hint="You can preview the structured details.html Official Notice Sheet below or visit the official portal."
        />
        <div className="text-center">
          <button type="button" onClick={() => setPreviewIdx(0)} className="btn btn-primary text-xs">
            Preview details.html Notice Sheet
          </button>
        </div>
        {previewIdx !== null && (
          <InlineDocumentModal tender={doc} documents={[]} onClose={() => setPreviewIdx(null)} />
        )}
      </div>
    );
  }

  const indexedDocs = docsList.map((d, idx) => ({ d, idx }));
  const resolveLocal = (d: NonNullable<TenderDoc["documents"]>[number]) =>
    d.local_url ? assetUrl(d.local_url) : null;

  const grouped = DOC_CATEGORIES.map((cat) => ({
    category: cat,
    items: indexedDocs.filter(({ d }) => docCategory(d) === cat),
  })).filter((g) => g.items.length > 0);

  const downloadAllZip = async () => {
    setZipping(true);
    setZipError(null);
    try {
      const zip = new JSZip();
      let added = 0;
      for (let i = 0; i < docsList.length; i++) {
        const d = docsList[i];
        const target = resolveLocal(d) ?? safeHref(d.source_url ?? d.url);
        if (!target) continue;
        try {
          const res = await fetch(target);
          if (!res.ok) continue;
          const buf = await res.arrayBuffer();
          const rawName = (target.split("/").pop()?.split("?")[0] || `document-${i + 1}.pdf`).replace(/[^A-Za-z0-9._-]+/g, "_");
          zip.file(rawName, buf);
          added += 1;
        } catch {
          /* skip cross-origin unfetchable files */
        }
      }
      if (added === 0) {
        setZipError("No locally cached files could be bundled (run `python cli.py extract-pdfs` to cache PDFs locally).");
        return;
      }
      const blob = await zip.generateAsync({ type: "blob" });
      downloadBlob(blob, `tender-${(doc.tender_number ?? doc.id.slice(0, 8)).replace(/[^A-Za-z0-9._-]+/g, "_")}-docs.zip`);
    } finally {
      setZipping(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-ink-500">
          {docsList.length} document{docsList.length === 1 ? "" : "s"} indexed
        </p>
        <button onClick={() => void downloadAllZip()} disabled={zipping} className="btn btn-primary text-xs">
          {zipping ? "Building ZIP…" : "Download All (ZIP)"}
        </button>
      </div>
      {zipError && <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{zipError}</p>}

      {grouped.map(({ category, items }) => (
        <div key={category} className="card overflow-hidden">
          <div className="border-b border-ink-100 bg-ink-100/50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-ink-500">
            {category} ({items.length})
          </div>
          <ul className="divide-y divide-ink-100">
            {items.map(({ d, idx }) => {
              const localHref = resolveLocal(d);
              const remoteHref = safeDocHref(d.source_url ?? d.url);
              const canPreview = isPreviewableDoc(d);
              const activeHref = localHref ?? remoteHref;
              const sizeStr = formatBytes(d.file_size);
              return (
                <li key={idx} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-ink-800">{d.title}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-ink-400">
                      <span className="uppercase">{d.type ?? "file"}</span>
                      {sizeStr && <span>· {sizeStr}</span>}
                      {localHref ? (
                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">Cached locally</span>
                      ) : canPreview ? (
                        <span>· Remote link</span>
                      ) : (
                        <span>· Download on official portal</span>
                      )}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {activeHref && canPreview && (
                      <button
                        type="button"
                        onClick={() => setPreviewIdx(idx)}
                        className="btn !py-1 text-xs"
                      >
                        Preview
                      </button>
                    )}
                    {activeHref && (
                      <a
                        href={activeHref}
                        download={localHref ? d.title || "" : undefined}
                        target={localHref ? undefined : "_blank"}
                        rel={localHref ? undefined : "noopener noreferrer nofollow"}
                        className="btn !py-1 text-xs"
                      >
                        {canPreview ? "Download" : "Open portal ↗"}
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      {previewIdx !== null && (
        <InlineDocumentModal
          tender={doc}
          documents={docsList}
          initialIndex={previewIdx}
          onClose={() => setPreviewIdx(null)}
        />
      )}
    </div>
  );
}

export function computeLifecycleState(doc: TenderDoc) {
  const nowMs = Date.now();
  const startStr = doc.published_at ?? doc.first_seen_at;
  const startMs = Date.parse(startStr);
  const closeMs = doc.closing_at ? Date.parse(doc.closing_at) : NaN;

  let pct = 0;
  let remainingLabel = "Open notice";
  let isClosed = isTenderClosed(doc.status, doc.closing_at, nowMs);

  if (!Number.isNaN(closeMs)) {
    const diffMs = closeMs - nowMs;
    if (diffMs <= 0) {
      pct = 100;
      isClosed = true;
      remainingLabel = "Submission closed";
    } else {
      const totalDays = Math.floor(diffMs / 86_400_000);
      const remHours = Math.floor((diffMs % 86_400_000) / 3_600_000);
      remainingLabel =
        totalDays > 0 ? `${totalDays}d ${remHours}h remaining` : `${Math.max(1, remHours)}h remaining`;
      if (!Number.isNaN(startMs) && closeMs > startMs) {
        pct = Math.max(4, Math.min(98, Math.round(((nowMs - startMs) / (closeMs - startMs)) * 100)));
      } else {
        pct = 35;
      }
    }
  } else if (doc.status !== "closed") {
    pct = 25;
  }

  const milestones: { key: string; label: string; when: string | null; done: boolean; active: boolean }[] = [
    {
      key: "start",
      label: doc.published_at ? "Published" : "Discovered",
      when: startStr,
      done: !Number.isNaN(startMs) && nowMs >= startMs,
      active: false,
    },
    {
      key: "prebid",
      label: "Pre-Bid Meeting",
      when: doc.pre_bid_meeting_at ?? null,
      done: Boolean(doc.pre_bid_meeting_at && Date.parse(doc.pre_bid_meeting_at) <= nowMs),
      active: Boolean(
        doc.pre_bid_meeting_at &&
          Date.parse(doc.pre_bid_meeting_at) > nowMs &&
          Date.parse(doc.pre_bid_meeting_at) - nowMs <= 3 * 86_400_000,
      ),
    },
    {
      key: "closing",
      label: "Closing Date",
      when: doc.closing_at,
      done: !Number.isNaN(closeMs) && closeMs <= nowMs,
      active: !isClosed && !Number.isNaN(closeMs) && closeMs > nowMs,
    },
    {
      key: "opening",
      label: "Bid Opening",
      when: doc.opening_at ?? null,
      done: Boolean(doc.opening_at && Date.parse(doc.opening_at) <= nowMs),
      active: Boolean(
        doc.opening_at &&
          !Number.isNaN(closeMs) &&
          closeMs <= nowMs &&
          Date.parse(doc.opening_at) > nowMs,
      ),
    },
  ];

  return { pct, remainingLabel, isClosed, hasClose: !Number.isNaN(closeMs), milestones };
}

export function LifecycleProgressBar({
  percentElapsed,
  isClosed,
}: {
  percentElapsed: number;
  isClosed: boolean;
}) {
  const clamped = Math.min(100, Math.max(4, Math.round(percentElapsed)));
  const fillCls =
    isClosed || percentElapsed >= 100
      ? "bg-emerald-600"
      : percentElapsed >= 75
        ? "bg-gradient-to-r from-amber-500 to-orange-500"
        : "bg-gradient-to-r from-emerald-500 to-blue-500";

  return (
    <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200/80" role="progressbar" aria-valuenow={clamped} aria-valuemin={0} aria-valuemax={100}>
      <div
        className={`h-full rounded-full transition-all duration-700 ease-out ${fillCls}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

function LifecycleStatusBadge({
  pct,
  hasClose,
  isClosed,
  remainingLabel,
}: {
  pct: number;
  hasClose: boolean;
  isClosed: boolean;
  remainingLabel: string;
}) {
  if (isClosed || (hasClose && pct >= 100)) {
    return (
      <span className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700">
          100% completed
        </span>
        <span className="font-semibold text-ink-600">{remainingLabel}</span>
      </span>
    );
  }
  const urgent = hasClose && pct >= 75;
  return (
    <span className={`text-xs font-semibold ${urgent ? "text-amber-700" : "text-emerald-700"}`}>
      {hasClose ? `${pct}% elapsed · ` : ""}
      {remainingLabel}
    </span>
  );
}

function milestoneStageStatus(m: { when: string | null; done: boolean; active: boolean }): string {
  if (m.done) return "Completed";
  if (m.active) return "Active stage";
  if (!m.when) return "Pending / Not disclosed";
  return "Upcoming";
}

export function HeaderTimelinePill({
  doc,
  onJumpToTimeline,
}: {
  doc: TenderDoc;
  onJumpToTimeline: () => void;
}) {
  const [open, setOpen] = useState(false);

  const { pct, remainingLabel, isClosed, hasClose, milestones } = computeLifecycleState(doc);
  const doneCount = milestones.filter((m) => m.done).length;
  const trackFillPct = isClosed
    ? 100
    : Math.max(hasClose ? pct : doneCount * 28, milestones[0]?.done ? 18 : 0);
  const urgent = !isClosed && hasClose && pct >= 75;
  const pillLabel = isClosed ? "100% elapsed" : remainingLabel;

  return (
    <div
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      {/* Connected 4-node compact timeline track */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex items-center gap-2.5 rounded-full border border-ink-200 bg-white px-3 py-1.5 text-xs shadow-sm transition-colors hover:border-accent-300"
        data-testid="header-timeline-pill"
      >
        <span className="relative flex items-center gap-4" aria-hidden="true">
          <span className="absolute left-1.5 right-1.5 top-1/2 h-0.5 -translate-y-1/2 rounded-full bg-slate-200/80" />
          <span
            className={`absolute left-1.5 top-1/2 h-0.5 -translate-y-1/2 rounded-full transition-all duration-700 ease-out ${
              isClosed ? "bg-emerald-600" : urgent ? "bg-amber-500" : "bg-emerald-500"
            }`}
            style={{ width: `calc((100% - 12px) * ${Math.min(100, trackFillPct) / 100})` }}
          />
          {milestones.map((m) => (
            <span
              key={m.key}
              className={`relative z-10 flex h-2.5 w-2.5 items-center justify-center rounded-full border transition-all duration-500 ${
                m.done
                  ? "border-emerald-600 bg-emerald-500"
                  : m.active
                    ? urgent
                      ? "border-amber-600 bg-amber-400 ring-2 ring-amber-200"
                      : "border-sky-600 bg-sky-500 ring-2 ring-sky-200"
                    : "border-ink-300 bg-white"
              }`}
            >
              {!m.done && m.active && (
                <span
                  className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${
                    urgent ? "bg-amber-400" : "bg-sky-400"
                  }`}
                />
              )}
            </span>
          ))}
        </span>
        <span className={`whitespace-nowrap font-semibold ${isClosed ? "text-emerald-700" : urgent ? "text-amber-700" : "text-emerald-700"}`}>
          {pillLabel}
        </span>
      </button>

      {/* Hover-expandable vertical connected series popover */}
      <div
        className={`absolute right-0 top-full z-40 mt-2 w-80 origin-top-right rounded-lg border border-ink-200 bg-white p-4 shadow-xl transition-all duration-300 ease-out sm:w-96 ${
          open ? "pointer-events-auto scale-100 opacity-100 translate-y-0" : "pointer-events-none scale-95 opacity-0 -translate-y-1"
        }`}
        role="region"
        aria-label="Tender lifecycle summary"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold uppercase tracking-wide text-ink-500">Lifecycle Timeline</span>
          <LifecycleStatusBadge
            pct={pct}
            hasClose={hasClose}
            isClosed={isClosed}
            remainingLabel={remainingLabel}
          />
        </div>
        <div className="mt-2.5">
          <LifecycleProgressBar percentElapsed={pct} isClosed={isClosed} />
        </div>
        <ol className="mt-4">
          {milestones.map((m, idx) => {
            const isLast = idx === milestones.length - 1;
            return (
              <li
                key={m.key}
                className={`relative flex items-start justify-between gap-3 ${isLast ? "" : "pb-4"} ${open ? "animate-fadeIn" : ""}`}
                style={{ animationDelay: `${idx * 55}ms` }}
              >
                {!isLast && (
                  <span
                    aria-hidden="true"
                    className={`absolute left-[9px] top-5 bottom-0 w-0.5 transition-colors duration-500 ${
                      m.done ? "bg-emerald-500" : "border-l-2 border-dashed border-ink-200 bg-transparent"
                    }`}
                  />
                )}
                <span className="flex items-start gap-2.5">
                  <span
                    className={`relative z-10 mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 text-[10px] font-bold transition-all duration-500 ${
                      m.done
                        ? "border-emerald-600 bg-emerald-500 text-white"
                        : m.active
                          ? urgent
                            ? "border-amber-600 bg-white ring-4 ring-amber-100"
                            : "border-sky-600 bg-white ring-4 ring-sky-100"
                          : "border-ink-300 bg-white"
                    }`}
                  >
                    {m.done ? (
                      "✓"
                    ) : m.active ? (
                      <span className={`h-2 w-2 animate-pulse rounded-full ${urgent ? "bg-amber-500" : "bg-sky-600"}`} />
                    ) : null}
                  </span>
                  <span>
                    <span className="block text-xs font-semibold text-ink-800">{m.label}</span>
                    <span className="block text-[10px] text-ink-400">
                      {milestoneStageStatus(m)}
                    </span>
                  </span>
                </span>
                <span className="shrink-0 pt-0.5 text-xs tabular-nums text-ink-500">
                  {m.when ? formatDateTime(m.when) : <span className="italic text-ink-400">Not disclosed</span>}
                </span>
              </li>
            );
          })}
        </ol>
        <div className="mt-3 border-t border-ink-100 pt-2.5 text-right">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onJumpToTimeline();
            }}
            className="text-xs font-semibold text-accent-600 hover:underline"
          >
            Jump to full Timeline →
          </button>
        </div>
      </div>
    </div>
  );
}

export function LifecycleProgress({ doc, compact = false }: { doc: TenderDoc; compact?: boolean }) {
  const { pct, remainingLabel, isClosed, hasClose, milestones } = computeLifecycleState(doc);

  return (
    <div className="card p-4" data-testid="tender-lifecycle">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="flex items-center gap-2 font-semibold uppercase tracking-wide text-ink-600">
          <span className="relative flex h-2.5 w-2.5">
            {!isClosed && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            )}
            <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${isClosed ? "bg-emerald-600" : "bg-emerald-500"}`} />
          </span>
          Tender Lifecycle Progress
        </span>
        <LifecycleStatusBadge
          pct={pct}
          hasClose={hasClose}
          isClosed={isClosed}
          remainingLabel={remainingLabel}
        />
      </div>

      {/* Synchronized high-contrast progress bar between Start and Closing */}
      <div className="mt-2.5">
        <LifecycleProgressBar percentElapsed={pct} isClosed={isClosed} />
      </div>

      {!compact && (
        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-4">
          {milestones.map((m) => (
            <div key={m.key} className="relative flex items-start gap-2.5 sm:block">
              <div className="flex items-center gap-2">
                <span
                  className={`relative flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 transition-colors duration-500 ${
                    m.done
                      ? "border-emerald-600 bg-emerald-500 text-white"
                      : m.active
                        ? "border-sky-600 bg-white ring-4 ring-sky-100"
                        : "border-ink-300 bg-white"
                  }`}
                >
                  {m.done && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                  {!m.done && m.active && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-600" />}
                </span>
                <span className="text-xs font-semibold text-ink-800">{m.label}</span>
              </div>
              <p className="mt-1 text-xs tabular-nums text-ink-500 sm:pl-6">
                {m.when ? formatDateTime(m.when) : <span className="italic text-ink-400">Not disclosed</span>}
              </p>
              <p className="mt-0.5 text-[10px] text-ink-400 sm:pl-6">{milestoneStageStatus(m)}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Timeline({ doc }: { doc: TenderDoc }) {
  const events: { when: string | null; what: string; tone?: string }[] = [
    { when: doc.published_at, what: "Published" },
    { when: doc.pre_bid_meeting_at ?? null, what: "Pre-bid meeting" },
    { when: doc.first_seen_at, what: "Discovered by TenderIntellio", tone: "accent" },
    ...(doc.changes ?? []).map(c => ({ when: c.detected_at, what: c.summary, tone: "amber" })),
    { when: doc.closing_at, what: "Bid submission closes", tone: "red" },
    { when: doc.opening_at ?? null, what: "Bids opened" },
  ].filter((e) => e.when);
  events.sort((a, b) => new Date(a.when!).getTime() - new Date(b.when!).getTime());
  return (
    <div className="space-y-4">
      <LifecycleProgress doc={doc} />
      <ol className="card space-y-0 divide-y divide-ink-100">
        {events.map((e, i) => (
          <li key={i} className="flex items-baseline gap-4 px-4 py-3">
            <span className="w-44 shrink-0 text-xs tabular-nums text-ink-500">{formatDateTime(e.when)}</span>
            <span className={`text-sm ${e.tone === "red" ? "font-semibold text-red-600" : e.tone === "amber" ? "font-medium text-amber-700" : e.tone === "accent" ? "text-accent-600" : "text-ink-800"}`}>
              {e.what}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function buildAnalysisBriefMarkdown(
  doc: TenderDoc,
  analysis: TenderAIAnalysis,
  companyName?: string | null,
): string {
  const activeCompanyName = companyName?.trim() || "EHM Consultancy Private Limited";
  const activeCompanyShort = /^EHM\b/i.test(activeCompanyName) ? "EHM" : activeCompanyName;
  const fit = analysis.ehm_fit_verdict;
  const c = analysis.commercial_clauses;
  const jv = analysis.jv_consortium;
  const ac = analysis.authority_contacts;
  const tierLabel =
    analysis.recommendation_tier === "MUST_FILE"
      ? "Must File"
      : analysis.recommendation_tier === "MAY_FILE"
        ? "May File"
        : "Low Fit";
  const lines: string[] = [
    `# ${activeCompanyName} Go / No-Go Analysis`,
    "",
    `- **Tender:** ${doc.title ?? doc.id}`,
    `- **Tender ID:** ${doc.tender_number ?? doc.id}`,
    `- **Reference Number:** ${doc.ref ?? "Not disclosed"}`,
    `- **Authority:** ${formatAuthority(doc.authority) || doc.source}`,
    `- **Portal:** ${doc.portal ?? doc.source}`,
    `- **Recommendation:** **${tierLabel}** (**${analysis.fit_score}/100** · Verdict: **${fit.verdict}** · Vertical: ${fit.category})`,
    `- **Generated:** ${analysis.generated_at} (${analysis.model})`,
    "",
    `## ${activeCompanyShort} Fit Scorecard`,
    ...analysis.score_breakdown.map(
      (b) => `- **${b.label}:** ${b.score}/${b.max_score} (${b.status.toUpperCase()}) — ${b.detail}`,
    ),
    ...(analysis.matched_keywords.length > 0
      ? [`- **Matched Profile Keywords:** ${analysis.matched_keywords.join(", ")}`]
      : []),
    ...(analysis.eligibility_gaps.length > 0
      ? [`- **Eligibility Gaps:** ${analysis.eligibility_gaps.join("; ")}`]
      : []),
    "",
    `## Executive Summary`,
    analysis.executive_summary,
    "",
    `## JV / Consortium Eligibility`,
    `- **Status:** ${jv.status}`,
    `- **Details:** ${jv.summary}`,
    ...(jv.clause_quote ? [`- **Clause:** "${jv.clause_quote}"`] : []),
    "",
    `## Inviting Authority Contacts`,
    `- **Contact / Authority:** ${ac.contact_name ?? "Not disclosed"}`,
    `- **Email:** ${ac.email ?? "Not disclosed"}`,
    `- **Phone:** ${ac.phone ?? "Not disclosed"}`,
    `- **Submission Address:** ${ac.submission_address ?? "Not disclosed"}`,
    "",
    `## Commercial Clauses & Eligibility`,
    `- **Estimated Value:** ${c.estimated_value}`,
    `- **EMD:** ${c.emd}`,
    `- **Tender Fee:** ${c.tender_fee}`,
    `- **PBG:** ${c.pbg}`,
    `- **Turnover Requirement:** ${c.turnover_requirement}`,
    `- **Experience Requirement:** ${c.experience_requirement}`,
    `- **Bid Validity:** ${c.bid_validity}`,
    ...analysis.mandatory_eligibility.map((e) => `- ${e}`),
    "",
    `## Required Documents Checklist`,
    ...analysis.required_documents.map(
      (d) =>
        `- **[${d.requirement_type}]** ${d.name}${d.condition_note ? ` — _${d.condition_note}_` : ""}${d.filename ? ` (${d.filename}${d.page != null ? ` · p${d.page}` : ""})` : ""}`,
    ),
    "",
    `## Commercial Risks & Gaps`,
    ...(analysis.commercial_risks.length > 0
      ? analysis.commercial_risks.map((r) => `- ${r}`)
      : ["- No major red flags identified in cached metadata."]),
    "",
    `## Source Citations`,
    ...analysis.citations.map(
      (cit) => `- **${cit.document_title}${cit.page != null ? ` · p${cit.page}` : ""}:** "${cit.quote}"`,
    ),
  ];
  return lines.join("\n");
}

export function AiAnalysisView({
  doc,
  analysis,
  loading = false,
  onRefresh,
  onOpenCitation,
}: {
  doc: TenderDoc;
  analysis: TenderAIAnalysis;
  loading?: boolean;
  onRefresh?: () => void;
  onOpenCitation?: (documentTitle: string, page?: number | null) => void;
}) {
  const [exported, setExported] = useState(false);
  const ws = useWorkspace();
  const activeCompanyName = ws.profile?.companyName?.trim() || "EHM Consultancy Private Limited";
  const activeCompanyShort = /^EHM\b/i.test(activeCompanyName) ? "EHM" : activeCompanyName;

  const fit = analysis.ehm_fit_verdict;
  const verdictCls =
    fit.verdict === "BID"
      ? "border-emerald-300 bg-emerald-50 text-emerald-700"
      : fit.verdict === "NO-BID"
        ? "border-red-300 bg-red-50 text-red-700"
        : "border-amber-300 bg-amber-50 text-amber-700";

  const jv = analysis.jv_consortium;
  const jvBadgeCls =
    jv.status === "Allowed"
      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
      : jv.status === "Not Allowed"
        ? "border-rose-200 bg-rose-50 text-rose-700"
        : "border-ink-200 bg-ink-100 text-ink-600";

  const contacts = analysis.authority_contacts;
  const clauses = analysis.commercial_clauses;

  const handleExport = () => {
    const md = buildAnalysisBriefMarkdown(doc, analysis, activeCompanyName);
    const safeSlug = (doc.tender_number ?? doc.id.slice(0, 8)).replace(/[^A-Za-z0-9._-]+/g, "_");
    const compSlug = activeCompanyShort.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "company";
    downloadBlob(new Blob([md], { type: "text/markdown;charset=utf-8" }), `${compSlug}-analysis-${safeSlug}.md`);
    setExported(true);
    setTimeout(() => setExported(false), 1800);
  };

  const renderCitationChip = (docTitle?: string | null, page?: number | null, labelOverride?: string) => {
    if (!docTitle && page == null) return null;
    const displayDoc = docTitle || "Tender PDF";
    const label = labelOverride || `${displayDoc}${page != null ? ` · p${page}` : ""}`;
    if (!onOpenCitation || displayDoc === "Tender metadata") {
      return (
        <span className="inline-flex items-center rounded border border-ink-200 bg-white px-2 py-0.5 font-mono text-[11px] text-ink-600">
          {label}
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={() => onOpenCitation(displayDoc, page)}
        title={`Open ${displayDoc}${page != null ? ` at page ${page}` : ""}`}
        className="inline-flex items-center gap-1 rounded border border-accent-200 bg-accent-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-accent-700 transition hover:bg-accent-100"
      >
        <span>{label}</span>
        <span aria-hidden="true">↗</span>
      </button>
    );
  };

  return (
    <div className="space-y-4" data-testid="ai-analysis-panel">
      {/* Header status strip */}
      <div className="card flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded-full border px-2.5 py-0.5 font-semibold ${
              analysis.mode === "llm"
                ? "border-sky-200 bg-sky-50 text-sky-700"
                : "border-emerald-200 bg-emerald-50 text-emerald-700"
            }`}
          >
            {analysis.mode === "llm" ? "Live LLM Analysis" : "Grounded Offline PDF Analyzer"}
          </span>
          <span className="font-mono text-ink-500">{analysis.model}</span>
          <span className="text-ink-400">· {(doc.evidence_chunks ?? []).length} indexed PDF chunks</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExport}
            className="btn !py-1 text-xs !border-accent-200 !bg-accent-50 !text-accent-700 hover:!bg-accent-100"
          >
            {exported ? "Exported ✓" : "Export Analysis"}
          </button>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="btn !py-1 text-xs"
              disabled={loading}
            >
              {loading ? "Refreshing…" : "Re-analyze"}
            </button>
          )}
        </div>
      </div>

      {/* EHM Fit Scorecard (0-100 Weighted 5-Pillar Card) */}
      <section className="card p-4" data-testid="ehm-fit-scorecard">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">
              {activeCompanyShort} Fit Scorecard (10-Pillar Profile Audit)
            </h3>
            <p className="mt-0.5 text-xs text-ink-500">Vertical: {fit.category}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full border px-3 py-1 text-xs font-bold ${
                analysis.recommendation_tier === "MUST_FILE"
                  ? "border-emerald-300 bg-emerald-50 text-emerald-700"
                  : analysis.recommendation_tier === "MAY_FILE"
                    ? "border-amber-300 bg-amber-50 text-amber-800"
                    : "border-ink-200 bg-ink-100 text-ink-600"
              }`}
            >
              {analysis.recommendation_tier === "MUST_FILE"
                ? "Must File"
                : analysis.recommendation_tier === "MAY_FILE"
                  ? "May File"
                  : "Low Fit"}{" "}
              · {analysis.fit_score}/100
            </span>
          </div>
        </div>

        <div className="mt-3 space-y-2.5">
          {analysis.score_breakdown.map((pillar) => {
            const pct = Math.min(100, Math.round((pillar.score / pillar.max_score) * 100));
            const barColor =
              pillar.status === "pass"
                ? "bg-emerald-500"
                : pillar.status === "warn"
                  ? "bg-amber-500"
                  : "bg-rose-500";
            return (
              <div key={pillar.key} className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-ink-800">{pillar.label}</span>
                  <span className="font-mono font-semibold text-ink-700">
                    {pillar.score}/{pillar.max_score}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200/80">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                    style={{ width: `${Math.max(4, pct)}%` }}
                  />
                </div>
                <p className="text-[11px] text-ink-500">{pillar.detail}</p>
              </div>
            );
          })}
        </div>

        {analysis.matched_keywords.length > 0 && (
          <div className="mt-3 border-t border-ink-100 pt-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">
              Matched {activeCompanyShort} Profile Keywords
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {analysis.matched_keywords.map((kw) => (
                <span
                  key={kw}
                  className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-200"
                >
                  {kw}
                </span>
              ))}
            </div>
          </div>
        )}

        {analysis.eligibility_gaps.length > 0 && (
          <div className="mt-3 rounded-md border border-amber-200 bg-amber-50/70 p-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-800">
              Eligibility Gaps &amp; Review Items
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-amber-900">
              {analysis.eligibility_gaps.map((gap, i) => (
                <li key={i}>{gap}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* Executive Summary */}
      <section className="card p-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">Executive Summary</h3>
        <div className="mt-2">
          <StructuredAnswerBody text={analysis.executive_summary} />
        </div>
      </section>

      {/* EHM Consultancy Fit & Eligibility Audit */}
      <section className="card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">
              {activeCompanyName} Fit &amp; Eligibility Audit
            </h3>
            <p className="mt-0.5 text-xs text-ink-500">Vertical: {fit.category}</p>
          </div>
          <span className={`chip border px-2.5 py-1 text-xs font-bold ${verdictCls}`}>
            {fit.verdict} · {fit.score}%
          </span>
        </div>
        {fit.reasons.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {fit.reasons.map((r, idx) => (
              <span key={idx} className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                {r}
              </span>
            ))}
          </div>
        )}
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-ink-700">
          {analysis.mandatory_eligibility.map((item, idx) => (
            <li key={idx}>{item}</li>
          ))}
        </ul>
      </section>

      {/* JV / Consortium Eligibility */}
      <section className="card p-4" data-testid="jv-consortium-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">
            JV / Consortium Eligibility
          </h3>
          <div className="flex items-center gap-2">
            {renderCitationChip(jv.document_title, jv.page)}
            <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${jvBadgeCls}`}>
              {jv.status}
            </span>
          </div>
        </div>
        <p className="mt-2 text-sm text-ink-800">{jv.summary}</p>
        {jv.clause_quote && (
          <p className="mt-2 rounded border border-ink-100 bg-ink-50/70 px-3 py-2 text-xs italic text-ink-600">
            “{jv.clause_quote}”
          </p>
        )}
      </section>

      {/* Inviting Authority Contacts */}
      <section className="card p-4" data-testid="authority-contacts-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">
            Inviting Authority Contacts
          </h3>
          {renderCitationChip(contacts.document_title, contacts.page)}
        </div>
        <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs font-medium text-ink-500">Officer / Contact Name</dt>
            <dd className="text-ink-800">{contacts.contact_name || <span className="italic text-ink-400">Not disclosed</span>}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Email</dt>
            <dd className="text-ink-800">
              {contacts.email ? (
                <a href={`mailto:${contacts.email}`} className="text-accent-700 hover:underline">
                  {contacts.email}
                </a>
              ) : (
                <span className="italic text-ink-400">Not disclosed</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Phone</dt>
            <dd className="font-mono text-xs text-ink-800">{contacts.phone || <span className="font-sans text-sm italic text-ink-400">Not disclosed</span>}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Submission / Office Address</dt>
            <dd className="text-ink-800">{contacts.submission_address || <span className="italic text-ink-400">Not disclosed</span>}</dd>
          </div>
        </dl>
      </section>

      {/* Commercial Clauses & Required Documents */}
      <section className="card overflow-hidden">
        <div className="border-b border-ink-100 bg-ink-100/50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-ink-500">
          Commercial Clauses &amp; Required Documents
        </div>
        <dl className="grid gap-3 border-b border-ink-100 p-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs font-medium text-ink-500">Estimated Value</dt>
            <dd className="font-semibold text-ink-800">{clauses.estimated_value}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">EMD</dt>
            <dd className="font-semibold text-ink-800">{clauses.emd}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Tender Fee</dt>
            <dd className="font-semibold text-ink-800">{clauses.tender_fee}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Performance Bank Guarantee (PBG)</dt>
            <dd className="text-ink-800">{clauses.pbg}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Turnover Requirement</dt>
            <dd className="text-ink-800">{clauses.turnover_requirement}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Experience Requirement</dt>
            <dd className="text-ink-800">{clauses.experience_requirement}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-ink-500">Bid Validity</dt>
            <dd className="text-ink-800">{clauses.bid_validity}</dd>
          </div>
        </dl>

        <div className="grid gap-4 p-4 sm:grid-cols-2">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-500">Required Documents</h4>
            <ul className="mt-2 space-y-2 text-xs text-ink-700">
              {analysis.required_documents.map((d, idx) => {
                const isMandatory = d.requirement_type === "Mandatory";
                return (
                  <li key={idx} className="rounded border border-ink-100 bg-ink-50/50 px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${
                          isMandatory
                            ? "border-rose-200 bg-rose-50 text-rose-700"
                            : "border-sky-200 bg-sky-50 text-sky-700"
                        }`}
                      >
                        {d.requirement_type}
                      </span>
                      <span className="font-medium text-ink-800">{d.name}</span>
                      {d.page != null && renderCitationChip(d.filename, d.page)}
                    </div>
                    {d.condition_note && <p className="mt-1 text-[11px] text-ink-500">{d.condition_note}</p>}
                  </li>
                );
              })}
            </ul>
          </div>
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-amber-700">Commercial Risks &amp; Gaps</h4>
            <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-amber-800">
              {analysis.commercial_risks.map((r, idx) => (
                <li key={idx}>{r}</li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* Source Citations */}
      {analysis.citations.length > 0 && (
        <section className="card p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-500">
            Source Citations ({analysis.citations.length})
          </h3>
          <ul className="mt-2 space-y-2">
            {analysis.citations.map((c, idx) => (
              <li key={idx} className="rounded-md border border-ink-100 bg-ink-50/70 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  {renderCitationChip(c.document_title, c.page)}
                  {c.section && <span className="font-medium text-ink-600">· {c.section}</span>}
                </div>
                <p className="mt-1 text-ink-700">“{c.quote}”</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function AiAnalysis({
  doc,
  detail,
  onOpenCitation,
}: {
  doc: TenderDoc;
  detail: DetailsState;
  onOpenCitation: (documentTitle: string, page?: number | null) => void;
}) {
  const ws = useWorkspace();
  const [analysis, setAnalysis] = useState<TenderAIAnalysis | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setAnalysis(null);
    setLoading(true);
    setError(null);
    void analyzeTender(doc, ws.profile, {
      force: refreshTick > 0,
      signal: controller.signal,
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          setAnalysis(res);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Could not analyze tender");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [doc, ws.profile, detail, refreshTick]);

  if (loading && !analysis) {
    return (
      <div className="card p-5 text-sm text-ink-500" role="status">
        Generating structured tender audit &amp; checking PDF clauses…
      </div>
    );
  }
  if (error && !analysis) {
    return <EmptyState title="AI analysis unavailable" hint={error} />;
  }
  if (!analysis) return null;

  return (
    <AiAnalysisView
      doc={doc}
      analysis={analysis}
      loading={loading}
      onRefresh={() => setRefreshTick((t) => t + 1)}
      onOpenCitation={onOpenCitation}
    />
  );
}

export function SimilarOpportunitiesSection({
  items,
  onSelect,
}: {
  items: SimilarTenderMatch[];
  onSelect: (tender: TenderDoc) => void;
}) {
  const visible = items.slice(0, 4);
  if (visible.length === 0) return null;

  return (
    <section className="mt-8" data-testid="similar-opportunities">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-500">
          Similar opportunities
        </h2>
        <span className="text-[11px] font-medium text-ink-400">
          Top {visible.length} matched
        </span>
      </div>
      <ul className="card divide-y divide-ink-100">
        {visible.map(({ doc: s, matchedTerms, sameBuyer, sameCategory, buyerLabel, categoryLabel, isClosed }) => {
          const authorityText = formatAuthority(s.authority);
          return (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onSelect(s)}
                aria-label={`Inspect ${s.title ?? s.id}`}
                className="group flex w-full flex-col gap-2.5 px-4 py-3 text-left transition-colors hover:bg-accent-50/40 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate text-sm font-medium text-ink-800 group-hover:text-accent-700">
                    {s.title ?? s.id}
                  </div>
                  {authorityText && (
                    <div className="truncate text-xs text-ink-500">
                      {authorityText}
                    </div>
                  )}
                  {(matchedTerms.length > 0 || sameBuyer || sameCategory) && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {matchedTerms.length > 0 && (
                        <span className="inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-800">
                          Matched: {matchedTerms.join(" · ")}
                        </span>
                      )}
                      {sameBuyer && buyerLabel && (
                        <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                          Same Buyer · {buyerLabel}
                        </span>
                      )}
                      {matchedTerms.length === 0 && !sameBuyer && sameCategory && categoryLabel && (
                        <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                          Vertical · {categoryLabel}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <span className="flex shrink-0 flex-wrap items-center gap-2 text-xs sm:justify-end sm:pl-3">
                  <SourceBadge source={s.source} />
                  {s.value != null && (
                    <span className="rounded-md border border-ink-200 bg-ink-50 px-2 py-0.5 font-semibold tabular-nums text-ink-700">
                      {formatINRCompact(s.value)}
                    </span>
                  )}
                  {isClosed ? (
                    <span className="rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700">
                      Closed
                    </span>
                  ) : (
                    <span
                      className="rounded-full border border-ink-200 bg-white px-2 py-0.5 text-[11px] font-medium text-ink-600"
                      title={s.closing_at ? relativeDeadline(s.closing_at) : undefined}
                    >
                      {s.closing_at ? formatDate(s.closing_at) : "Open notice"}
                    </span>
                  )}
                  <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-ink-200 bg-white text-ink-500 transition-all duration-200 group-hover:translate-x-0.5 group-hover:border-accent-300 group-hover:text-accent-700">
                    →
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function flattenForCsv(d: TenderDoc): Record<string, string> {
  return {
    title: d.title ?? "",
    authority: d.authority ?? "",
    state: d.state ?? "",
    city: d.city ?? "",
    category: d.category ?? "",
    reference: d.ref ?? "",
    tender_number: d.tender_number ?? "",
    value_inr: d.value != null ? String(Math.round(d.value)) : "",
    emd_inr: d.emd != null ? String(Math.round(d.emd)) : "",
    fee_inr: d.fee != null ? String(Math.round(d.fee)) : "",
    published_at: d.published_at ?? "",
    closing_at: d.closing_at ?? "",
    status: d.status,
    source_portal: d.portal ?? d.source,
    official_url: d.url,
  };
}
