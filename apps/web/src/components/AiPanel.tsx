import { useEffect, useRef, useState } from "react";
import { useMatch } from "react-router-dom";
import { useData } from "../App";
import { askTenderQuestion } from "../lib/api";
import { useWorkspace } from "../lib/store";
import type { TenderAIAnalysis } from "../lib/types";

function buildSuggestedQuestions(companyName?: string | null): readonly string[] {
  const label = companyName?.trim() || "Company";
  return [
    `Are we eligible based on ${label}'s profile?`,
    "Is EMD exempted for MSME?",
    "What documents & certificates are mandatory?",
    "Summarize scope & key deliverables",
  ];
}

/** Tender Copilot drawer: grounded Q&A via local API (/api/tenders/:id/ask) with offline PDF fallback. */
export default function AiPanel({
  open,
  onClose,
  contextId: contextIdProp,
}: {
  open: boolean;
  onClose: () => void;
  contextId?: string;
}) {
  const routeContext = useMatch("/tender/:id")?.params.id;
  const contextId = contextIdProp ?? routeContext;
  const ws = useWorkspace();
  const { byId } = useData();
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<TenderAIAnalysis | null>(null);
  const [askedPrompt, setAskedPrompt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    setResult(null);
    setAskedPrompt(null);
    setError(null);
    setQuestion("");
    setBusy(false);
    return () => request.current?.abort();
  }, [contextId, open]);

  if (!open) return null;

  const ask = async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed || !contextId || busy) return;
    const doc = byId.get(contextId);
    if (!doc) {
      setError("This tender is unavailable.");
      return;
    }
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setBusy(true);
    setError(null);
    setAskedPrompt(trimmed);
    try {
      const analysis = await askTenderQuestion(doc, trimmed, ws.profile, { signal: controller.signal });
      if (!controller.signal.aborted) {
        setResult(analysis);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(e instanceof Error ? e.message : "Could not analyze tender");
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
      }
      listRef.current?.scrollTo({ top: 0 });
    }
  };

  return (
    <aside
      className="fixed inset-0 z-40 flex flex-col bg-white lg:relative lg:inset-auto lg:w-[400px] lg:shrink-0 lg:border-l lg:border-ink-200"
      aria-label="Ask AI about this tender"
    >
      <div className="flex items-center justify-between border-b border-ink-200 px-4 py-3">
        <div>
          <h2 className="text-sm font-bold text-ink-900">Ask AI about this tender</h2>
          <p className="text-[11px] text-ink-400">Grounded on official metadata &amp; cached PDF chunks</p>
        </div>
        <div className="flex items-center gap-2">
          {result && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                result.mode === "llm"
                  ? "border-sky-200 bg-sky-50 text-sky-700"
                  : "border-emerald-200 bg-emerald-50 text-emerald-700"
              }`}
            >
              {result.mode === "llm" ? "Live LLM" : "PDF Analyzer"}
            </span>
          )}
          <button onClick={onClose} className="rounded p-1 text-ink-400 hover:bg-ink-100" aria-label="Close panel">
            ✕
          </button>
        </div>
      </div>

      {!contextId ? (
        <p className="p-4 text-sm text-ink-500">Open any tender detail page to ask grounded questions about its NIT and eligibility criteria.</p>
      ) : (
        <>
          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-4">
            <div className="space-y-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">Quick prompts</p>
              {buildSuggestedQuestions(ws.profile?.companyName).map((s) => (
                <button
                  key={s}
                  type="button"
                  disabled={busy}
                  onClick={() => void ask(s)}
                  className="card block w-full px-3 py-2 text-left text-xs font-medium text-ink-700 hover:border-accent-300 hover:bg-accent-50/40"
                >
                  {s}
                </button>
              ))}
            </div>

            {busy && <p className="animate-pulse text-sm text-ink-500">Analyzing tender metadata &amp; PDF clauses…</p>}

            {error && (
              <div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                {error}
              </div>
            )}

            {result && !busy && (
              <div className="card space-y-3 p-3.5" data-testid="ai-qa-result">
                {askedPrompt && <p className="text-xs font-semibold text-accent-700">Q: {askedPrompt}</p>}
                <StructuredAnswerBody text={result.answer_to_question || result.executive_summary} />

                <div className="flex flex-wrap items-center gap-2 rounded bg-ink-50 px-2.5 py-2 text-xs">
                  <span
                    data-testid="ai-verdict-badge"
                    className={`rounded px-1.5 py-0.5 font-bold uppercase ${
                      result.ehm_fit_verdict.verdict === "BID"
                        ? "bg-emerald-100 text-emerald-700"
                        : result.ehm_fit_verdict.verdict === "NO-BID"
                          ? "bg-red-100 text-red-700"
                          : "bg-amber-100 text-amber-700"
                    }`}
                  >
                    {result.ehm_fit_verdict.verdict} · {result.fit_score ?? result.ehm_fit_verdict.score}%
                  </span>
                  <span className="text-ink-600">{result.ehm_fit_verdict.category}</span>
                </div>

                {result.citations.length > 0 && (
                  <div className="border-t border-ink-100 pt-2">
                    <p className="text-[10px] font-bold uppercase tracking-wide text-ink-400">Source Citations</p>
                    <ul className="mt-1.5 space-y-1.5">
                      {result.citations.map((c, i) => (
                        <li key={i} className="rounded bg-accent-50/40 px-2.5 py-1.5 text-xs text-ink-700">
                          <span className="font-semibold text-accent-700">
                            {c.document_title}
                            {c.page != null ? ` · p.${c.page}` : ""}
                            {c.section ? ` (${c.section})` : ""}
                          </span>
                          <p className="mt-0.5 text-ink-600">“{c.quote}”</p>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <p className="text-right text-[10px] text-ink-400">Engine: {result.model}</p>
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void ask(question);
              setQuestion("");
            }}
            className="border-t border-ink-200 p-3"
          >
            <div className="flex gap-2">
              <input
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask about eligibility, EMD, scope…"
                aria-label="Ask about this tender"
                className="input min-w-0 flex-1"
              />
              <button type="submit" disabled={busy || !question.trim()} className="btn btn-primary shrink-0">
                Ask
              </button>
            </div>
          </form>
        </>
      )}
    </aside>
  );
}

function InlineBold({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((part, idx) =>
        part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
          <strong key={idx} className="font-semibold text-ink-900">
            {part.slice(2, -2)}
          </strong>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

export function StructuredAnswerBody({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: { heading?: string; paragraphs: string[]; bullets: string[] }[] = [];
  let current: { heading?: string; paragraphs: string[]; bullets: string[] } = {
    paragraphs: [],
    bullets: [],
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (current.heading || current.paragraphs.length > 0 || current.bullets.length > 0) {
        blocks.push(current);
        current = { paragraphs: [], bullets: [] };
      }
      continue;
    }
    const headerMatch = line.match(/^\*\*([^*]+)\*\*$/);
    if (headerMatch) {
      if (current.heading || current.paragraphs.length > 0 || current.bullets.length > 0) {
        blocks.push(current);
        current = { paragraphs: [], bullets: [] };
      }
      current.heading = headerMatch[1].trim();
      continue;
    }
    if (line.startsWith("- ") || line.startsWith("* ")) {
      current.bullets.push(line.slice(2).trim());
    } else {
      current.paragraphs.push(line);
    }
  }
  if (current.heading || current.paragraphs.length > 0 || current.bullets.length > 0) {
    blocks.push(current);
  }

  return (
    <div className="space-y-3 text-sm leading-relaxed text-ink-800" data-testid="ai-structured-answer">
      {blocks.map((block, bIdx) => (
        <div key={bIdx} className="space-y-1">
          {block.heading && (
            <h3 className="text-[11px] font-bold uppercase tracking-wide text-ink-500">
              {block.heading}
            </h3>
          )}
          {block.paragraphs.map((p, pIdx) => (
            <p key={pIdx} className="text-xs leading-relaxed text-ink-800">
              <InlineBold text={p} />
            </p>
          ))}
          {block.bullets.length > 0 && (
            <ul className="space-y-1.5 pl-3.5 text-xs text-ink-700 list-disc marker:text-ink-400">
              {block.bullets.map((b, i) => (
                <li key={i} className="leading-relaxed">
                  <InlineBold text={b} />
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}
