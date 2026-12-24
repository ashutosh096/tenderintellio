import { useEffect, useState } from "react";
import type { TenderDoc } from "../lib/types";

export type LiveFetchTab = "id" | "url" | "pdf";

export default function LiveFetchModal({
  open,
  initialTab = "id",
  initialValue = "",
  onClose,
  onSuccess,
}: {
  open: boolean;
  initialTab?: LiveFetchTab;
  initialValue?: string;
  onClose: () => void;
  onSuccess: (doc: TenderDoc) => void;
}) {
  const [tab, setTab] = useState<LiveFetchTab>(initialTab);
  const [idInput, setIdInput] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [pdfTitle, setPdfTitle] = useState("");
  const [pdfAuthority, setPdfAuthority] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setError(null);
    if (initialValue) {
      if (/^https?:\/\//i.test(initialValue)) {
        setTab("url");
        setUrlInput(initialValue);
      } else if (/^(?:GEM\/|\d{4}_|WB-|P\d{6}|OP\d{5,})/i.test(initialValue.trim())) {
        setTab("id");
        setIdInput(initialValue.trim());
      }
    }
  }, [open, initialTab, initialValue]);

  if (!open) return null;

  const submitLiveFetch = async (mode: "id" | "url", value: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/tenders/live-fetch", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, value: value.trim() }),
      });
      const payload = (await res.json()) as { error?: string; tender?: TenderDoc };
      if (!res.ok || !payload.tender) {
        throw new Error(payload.error || `Live fetch failed (${res.status})`);
      }
      onSuccess(payload.tender);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not fetch tender right now.");
    } finally {
      setBusy(false);
    }
  };

  const submitPdf = async () => {
    if (!pdfFile) {
      setError("Choose a NIT / REOI PDF file first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", pdfFile);
      if (pdfTitle.trim()) fd.append("title", pdfTitle.trim());
      if (pdfAuthority.trim()) fd.append("authority", pdfAuthority.trim());
      const res = await fetch("/api/tenders/from-pdf", {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      const payload = (await res.json()) as { error?: string; tender?: TenderDoc };
      if (!res.ok || !payload.tender) {
        throw new Error(payload.error || `PDF creation failed (${res.status})`);
      }
      onSuccess(payload.tender);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not process uploaded PDF.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="live-fetch-modal-title"
      data-testid="live-fetch-modal"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-5 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="live-fetch-modal-title" className="text-base font-bold text-slate-900">
              Fetch Live Tender / Add Missing NIT
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Pull a tender directly into SQLite by ID, official portal URL, or uploaded NIT / REOI PDF.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close live fetch dialog"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            ✕
          </button>
        </div>

        {/* 3 Mode Tabs */}
        <div className="mt-4 grid grid-cols-3 gap-1 rounded-lg border border-slate-200 bg-slate-100 p-1 text-xs font-semibold">
          {(
            [
              ["id", "By Tender ID"],
              ["url", "By Portal URL"],
              ["pdf", "Upload NIT / REOI PDF"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setTab(k);
                setError(null);
              }}
              className={`rounded-md px-2 py-1.5 transition ${
                tab === k ? "bg-white text-slate-900 shadow-xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mt-4 space-y-3">
          {tab === "id" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (idInput.trim()) void submitLiveFetch("id", idInput);
              }}
              className="space-y-3"
            >
              <label className="block text-xs font-medium text-slate-700">
                Tender ID / Bid Number / World Bank ID
                <input
                  type="text"
                  required
                  value={idInput}
                  onChange={(e) => setIdInput(e.target.value)}
                  placeholder="e.g. GEM/2026/B/8281019, OP00487842, P177876, or 2026_CPPP_..."
                  className="input mt-1 w-full text-sm"
                />
              </label>
              <p className="text-[11px] text-slate-500">
                Auto-routes <code className="font-mono">GEM/...</code> to GeM BidPlus,{" "}
                <code className="font-mono">WB-/P.../OP...</code> to World Bank API, and{" "}
                <code className="font-mono">2026_CPPP_...</code> to CPPP lookup.
              </p>
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={onClose} className="btn text-xs">
                  Cancel
                </button>
                <button type="submit" disabled={busy || !idInput.trim()} className="btn btn-primary text-xs">
                  {busy ? "Fetching…" : "Fetch & Open"}
                </button>
              </div>
            </form>
          )}

          {tab === "url" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (urlInput.trim()) void submitLiveFetch("url", urlInput);
              }}
              className="space-y-3"
            >
              <label className="block text-xs font-medium text-slate-700">
                Official Portal URL or Direct NIT PDF URL
                <input
                  type="url"
                  required
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://projects.worldbank.org/... or https://tenders-afd.dgmarket.com/tender/..."
                  className="input mt-1 w-full text-sm"
                />
              </label>
              <p className="text-[11px] text-slate-500">
                Fetches title, authority, closing date, EMD/value, and linked NIT PDFs directly into SQLite.
              </p>
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={onClose} className="btn text-xs">
                  Cancel
                </button>
                <button type="submit" disabled={busy || !urlInput.trim()} className="btn btn-primary text-xs">
                  {busy ? "Fetching…" : "Fetch & Open"}
                </button>
              </div>
            </form>
          )}

          {tab === "pdf" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitPdf();
              }}
              className="space-y-3"
            >
              <label className="block text-xs font-medium text-slate-700">
                NIT / REOI / RFP PDF Document (max 20 MB)
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  onChange={(e) => setPdfFile(e.target.files?.[0] ?? null)}
                  className="mt-1 block w-full rounded-md border border-slate-200 p-2 text-xs text-slate-700 file:mr-3 file:rounded file:border-0 file:bg-slate-900 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-white hover:file:bg-slate-800"
                />
              </label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="block text-xs font-medium text-slate-700">
                  Optional Title Override
                  <input
                    type="text"
                    value={pdfTitle}
                    onChange={(e) => setPdfTitle(e.target.value)}
                    placeholder="Auto-extracted if blank"
                    className="input mt-1 w-full text-xs"
                  />
                </label>
                <label className="block text-xs font-medium text-slate-700">
                  Optional Authority Override
                  <input
                    type="text"
                    value={pdfAuthority}
                    onChange={(e) => setPdfAuthority(e.target.value)}
                    placeholder="Auto-extracted if blank"
                    className="input mt-1 w-full text-xs"
                  />
                </label>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={onClose} className="btn text-xs">
                  Cancel
                </button>
                <button type="submit" disabled={busy || !pdfFile} className="btn btn-primary text-xs">
                  {busy ? "Extracting PDF…" : "Create Tender & Open"}
                </button>
              </div>
            </form>
          )}

          {error && (
            <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
