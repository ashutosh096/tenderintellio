import { useEffect, useMemo, useState } from "react";
import { assetUrl } from "../lib/data";
import { downloadBlob } from "../lib/export";
import { formatDateTime } from "../lib/format";
import { buildOfficialNoticeHtml, noticeSheetByteSize } from "../lib/noticeSheet";
import { fetchInlinePdfBlobUrl } from "../lib/pdfPreview";
import type { TenderDoc } from "../lib/types";

export type AttachedDoc = NonNullable<TenderDoc["documents"]>[number];

export function safeDocHref(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:" ? p.href : null;
  } catch {
    return null;
  }
}

export function isPreviewableDoc(doc: AttachedDoc): boolean {
  const localHref = doc.local_url ? assetUrl(doc.local_url) : null;
  const remoteHref = safeDocHref(doc.source_url ?? doc.url);
  if (localHref || remoteHref) return true;
  return false;
}

function formatBytesShort(bytes: number | null | undefined): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * In-window Document Modal:
 * 1) Streams PDFs inline via cached URL or backend proxy (/api/tenders/:id/pdf?index=...) as Blob URL
 * 2) Falls back cleanly to a structured `details.html` Official Tender Notice Sheet when no PDF exists
 *    or when an upstream portal blocks PDF retrieval.
 */
export default function InlineDocumentModal({
  tender,
  documents,
  initialIndex = 0,
  initialPage = null,
  onClose,
}: {
  tender: TenderDoc;
  documents: AttachedDoc[];
  initialIndex?: number;
  initialPage?: number | null;
  onClose: () => void;
}) {
  // idx === documents.length selects the built-in details.html notice sheet
  const noticeTabIdx = documents.length;
  const [idx, setIdx] = useState(() =>
    documents.length > 0 ? Math.min(Math.max(0, initialIndex), documents.length - 1) : noticeTabIdx,
  );
  const [activePage, setActivePage] = useState<number | null>(() =>
    initialPage && initialPage > 0 ? initialPage : null,
  );
  const [fullscreen, setFullscreen] = useState(false);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fallbackNoticeBanner, setFallbackNoticeBanner] = useState<string | null>(null);

  const noticeHtml = useMemo(() => buildOfficialNoticeHtml(tender), [tender]);
  const noticeBytes = useMemo(() => noticeSheetByteSize(noticeHtml), [noticeHtml]);

  const viewingNoticeSheet = idx >= documents.length || documents.length === 0 || Boolean(fallbackNoticeBanner);
  const activeDoc = idx < documents.length ? documents[idx] : undefined;
  const localHref = activeDoc?.local_url ? assetUrl(activeDoc.local_url) : null;
  const remoteHref = activeDoc ? safeDocHref(activeDoc.source_url ?? activeDoc.url) : null;
  const proxyHref = activeDoc ? `/api/tenders/${encodeURIComponent(tender.id)}/pdf?index=${idx}` : null;
  const directDownloadHref = localHref ?? proxyHref ?? remoteHref;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (/input|textarea|select/i.test(target.tagName) || target.isContentEditable);
      if (e.key === "Escape") {
        onClose();
      } else if (!typing && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        setFullscreen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (idx >= documents.length || !activeDoc) {
      setBlobUrl(null);
      setFallbackNoticeBanner(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let revokeFn: (() => void) | null = null;
    setLoading(true);
    setFallbackNoticeBanner(null);
    setBlobUrl(null);

    const loadPdf = async () => {
      // Try locally cached PDF first (if present), otherwise stream via backend proxy (/api/tenders/:id/pdf)
      const candidates = [localHref, proxyHref].filter((u): u is string => Boolean(u));
      for (const candidate of candidates) {
        try {
          const res = await fetchInlinePdfBlobUrl(candidate, controller.signal);
          if (controller.signal.aborted) {
            res.revoke();
            return;
          }
          revokeFn = res.revoke;
          setBlobUrl(res.blobUrl);
          return;
        } catch {
          if (controller.signal.aborted) return;
        }
      }
      setFallbackNoticeBanner(
        "Upstream portal did not serve a direct PDF stream — showing structured Official Notice Sheet (details.html).",
      );
    };

    void loadPdf().finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });

    return () => {
      controller.abort();
      revokeFn?.();
    };
  }, [idx, documents.length, activeDoc, localHref, proxyHref]);

  const handleDownload = () => {
    if (viewingNoticeSheet) {
      const safeSlug = (tender.tender_number ?? tender.id.slice(0, 8)).replace(/[^A-Za-z0-9._-]+/g, "_");
      downloadBlob(new Blob([noticeHtml], { type: "text/html;charset=utf-8" }), `details-${safeSlug}.html`);
    }
  };

  const sourceStamp = formatDateTime(tender.last_seen_at ?? tender.first_seen_at);
  const topTitle = viewingNoticeSheet ? "details.html" : activeDoc?.title || "Document preview";
  const topMeta = viewingNoticeSheet
    ? `${formatBytesShort(noticeBytes)} · Snapshot ${sourceStamp}`
    : [
        formatBytesShort(activeDoc?.file_size),
        localHref ? "Cached PDF" : "Proxied PDF stream",
        activePage ? `Page ${activePage}` : null,
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/60 ${fullscreen ? "p-0" : "p-3 sm:p-5"}`}
      role="dialog"
      aria-modal="true"
      aria-label={topTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`flex flex-col overflow-hidden bg-white shadow-2xl transition-all duration-200 ${
          fullscreen ? "h-screen w-screen rounded-none" : "h-[88vh] w-full max-w-5xl rounded-lg"
        }`}
      >
        {/* Top bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-200 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="truncate font-mono text-sm font-semibold text-ink-900">{topTitle}</h3>
              {topMeta && <span className="hidden text-xs text-ink-400 sm:inline">{topMeta}</span>}
            </div>
            {tender.title && <p className="truncate text-[11px] text-ink-500">{tender.title}</p>}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {viewingNoticeSheet ? (
              <button type="button" onClick={handleDownload} className="btn !py-1 text-xs">
                Download
              </button>
            ) : (
              directDownloadHref && (
                <a
                  href={directDownloadHref}
                  download={activeDoc?.title || `${tender.id.slice(0, 8)}.pdf`}
                  className="btn !py-1 text-xs"
                >
                  Download
                </a>
              )
            )}
            <button
              type="button"
              onClick={() => setFullscreen((v) => !v)}
              title="Toggle fullscreen (F)"
              className="btn !py-1 text-xs"
            >
              {fullscreen ? "Exit Fullscreen" : "Fullscreen (F)"}
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Close (Esc)"
              className="btn !py-1 text-xs"
            >
              Close (Esc)
            </button>
          </div>
        </div>

        {/* Document & details.html switcher */}
        <div className="flex gap-1.5 overflow-x-auto border-b border-ink-100 bg-ink-50 px-4 py-2">
          {documents.map((d, i) => (
            <button
              key={i}
              type="button"
              onClick={() => {
                setActivePage(null);
                setIdx(i);
              }}
              className={`whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                idx === i && !fallbackNoticeBanner
                  ? "border-accent-500 bg-accent-600 text-white"
                  : "border-ink-200 bg-white text-ink-600 hover:border-accent-300"
              }`}
            >
              {i + 1}. {d.title.slice(0, 38)}
              {d.title.length > 38 ? "…" : ""}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setFallbackNoticeBanner(null);
              setIdx(noticeTabIdx);
            }}
            className={`whitespace-nowrap rounded-full border px-2.5 py-1 font-mono text-xs font-medium transition ${
              viewingNoticeSheet
                ? "border-accent-500 bg-accent-600 text-white"
                : "border-ink-200 bg-white text-ink-600 hover:border-accent-300"
            }`}
          >
            details.html
          </button>
        </div>

        {fallbackNoticeBanner && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800">
            <span>{fallbackNoticeBanner}</span>
            {remoteHref && (
              <a
                href={remoteHref}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="font-semibold text-accent-700 hover:underline"
              >
                Open source portal link ↗
              </a>
            )}
          </div>
        )}

        {/* Preview canvas */}
        <div className="relative flex flex-1 flex-col bg-ink-100">
          {loading && (
            <div className="flex flex-1 items-center justify-center text-sm text-ink-500" role="status">
              Loading inline document preview…
            </div>
          )}
          {!loading && !viewingNoticeSheet && blobUrl && (
            <iframe
              key={`${idx}-${activePage ?? 1}`}
              src={`${blobUrl}#${activePage ? `page=${activePage}&` : ""}toolbar=1&navpanes=0`}
              title={activeDoc?.title || "PDF Preview"}
              className="h-full w-full flex-1 border-0 bg-ink-50"
            />
          )}
          {!loading && viewingNoticeSheet && (
            <iframe
              srcDoc={noticeHtml}
              sandbox="allow-same-origin"
              title="details.html"
              className="h-full w-full flex-1 border-0 bg-white"
            />
          )}
        </div>
      </div>
    </div>
  );
}
