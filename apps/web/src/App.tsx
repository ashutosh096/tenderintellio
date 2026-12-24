import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { TenderDoc } from "./lib/types";
import { loadDataset } from "./lib/data";
import { extractLongChips, normalizeQueryText } from "./lib/queryDecomposer";
import { buildIndexAsync, type TenderIndex } from "./lib/search";
import { initWorkspace, updateWorkspace, useWorkspace } from "./lib/store";
import { lockWorkspace, useAuth } from "./lib/auth";
import { clearCompare, toggleCompare, useCompareIds } from "./lib/compare";
import CommandPalette from "./components/CommandPalette";
import AiPanel from "./components/AiPanel";
import LockScreen from "./components/LockScreen";
import { Buyers, WorldBankNotices } from "./pages/Market";
import PrivateNotices from "./pages/PrivateNotices";
import MapViewer from "./pages/MapViewer";
import DocumentTools from "./pages/DocumentTools";
import Discover from "./pages/Discover";
import ForYou from "./pages/ForYou";
import Saved from "./pages/Saved";
import SourcesPage from "./pages/SourcesPage";
import TenderDetail from "./pages/TenderDetail";
import Compare from "./pages/Compare";
import Profile from "./pages/Profile";
import Settings from "./pages/Settings";

interface Ctx {
  docs: TenderDoc[];
  /** null until the (deferred, chunked) search index has been built */
  index: TenderIndex | null;
  byId: Map<string, TenderDoc>;
  loading: boolean;
  /** set when the dataset could not be loaded (production never falls back to fake data) */
  error: string | null;
  fixture: boolean;
  generatedAt: string | null;
  upsertLiveDoc: (doc: TenderDoc) => void;
}
const DataContext = createContext<Ctx>({
  docs: [],
  index: null,
  byId: new Map(),
  loading: true,
  error: null,
  fixture: false,
  generatedAt: null,
  upsertLiveDoc: () => {},
});
export const useData = () => useContext(DataContext);

export default function App() {
  const [docs, setDocs] = useState<TenderDoc[]>([]);
  const [index, setIndex] = useState<TenderIndex | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fixture, setFixture] = useState(false);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const compareIds = useCompareIds();
  const ws = useWorkspace();
  const auth = useAuth();
  const isAuthenticated = typeof window === "undefined" || auth.status === "authenticated";

  const latestSyncedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      setDocs([]);
      setIndex(null);
      setError(null);
      setLoading(false);
      latestSyncedRef.current = null;
      return;
    }
    let active = true;
    setLoading(true);
    void initWorkspace(true);
    const refresh = () =>
      loadDataset()
        .then((d) => {
          if (!active) return;
          setDocs(d.docs);
          setFixture(d.fixture);
          setGeneratedAt(d.generatedAt);
          latestSyncedRef.current = d.generatedAt;
        })
        .catch((e: unknown) => {
          if (active) setError(e instanceof Error ? e.message : "The tender dataset could not be loaded.");
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    void refresh();

    const checkSync = async () => {
      try {
        const res = await fetch("/api/health", { cache: "no-store", credentials: "include" });
        if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) return;
        const meta = (await res.json()) as { last_synced_at?: string | null };
        const cur = latestSyncedRef.current;
        if (meta.last_synced_at && (!cur || Date.parse(meta.last_synced_at) > Date.parse(cur))) {
          void refresh();
        }
      } catch {
        /* API offline or static hosting */
      }
    };
    const timer = window.setInterval(checkSync, 60_000);
    window.addEventListener("focus", checkSync);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", checkSync);
    };
  }, [isAuthenticated]);

  // Build the MiniSearch index after first paint, in yielding chunks, so a
  // ~25k-document dataset never blocks rendering or typing.
  useEffect(() => {
    setIndex(null);
    if (docs.length === 0) return;
    let stop = false;
    void buildIndexAsync(docs, () => stop).then((built) => {
      if (!stop && built) setIndex(built);
    });
    return () => {
      stop = true;
    };
  }, [docs]);

  const upsertLiveDoc = (doc: TenderDoc) => {
    setDocs((prev) => [doc, ...prev.filter((d) => d.id !== doc.id)]);
  };

  const ctx = useMemo<Ctx>(() => {
    const byId = new Map(docs.map((d) => [d.id, d]));
    return { docs, index, byId, loading, error, fixture, generatedAt, upsertLiveDoc };
  }, [docs, index, loading, error, fixture, generatedAt]);

  // keyboard shortcuts (spec #53/#54)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = /input|textarea|select/i.test(target.tagName) || target.isContentEditable;
      if ((e.key === "/" && !typing) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        setPaletteOpen(true);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setCopilotOpen((v) => !v);
      }
      if (e.key === "Escape") setPaletteOpen(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  if (typeof window !== "undefined" && auth.status === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100 text-sm text-slate-500">
        Verifying workspace access…
      </div>
    );
  }

  if (typeof window !== "undefined" && auth.status === "locked") {
    return <LockScreen />;
  }

  return (
    <DataContext.Provider value={ctx}>
      <div className="flex min-h-screen">
        {/* Left nav rail (desktop) */}
        <aside className="hidden lg:flex w-56 shrink-0 flex-col border-r border-ink-200 bg-white">
          <Brand />
          <SidebarNav compareCount={compareIds.length} />
          <div className="border-t border-ink-200 px-3 py-2.5">
            <button
              type="button"
              onClick={() => void lockWorkspace()}
              data-testid="lock-workspace-btn"
              className="flex w-full items-center justify-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:border-slate-300 hover:bg-slate-100"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-3.5 w-3.5"
              >
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              Lock Workspace
            </button>
          </div>
          <div className="border-t border-ink-200 p-3 text-[11px] leading-relaxed text-ink-400">
            Independent open-source project.
            <br />
            Not affiliated with the Government of India.
          </div>
        </aside>

        {/* Center workspace */}
        <div className="flex min-w-0 flex-1 flex-col">
          {fixture && (
            <div className="bg-amber-100 border-b border-amber-300 px-4 py-1.5 text-center text-xs font-medium text-amber-800">
              Development mode — showing clearly-labelled synthetic fixture data. Run the ingestion
              pipeline to populate real tender datasets.
            </div>
          )}
          <TopBar onOpenPalette={() => setPaletteOpen(true)} compareCount={compareIds.length} />

          {error && (
            <div role="alert" className="border-b border-red-300 bg-red-50 px-4 py-2 text-center text-sm text-red-800">
              {error} Check your connection and reload; no placeholder data is shown.
            </div>
          )}
          <main className="min-w-0 flex-1 pb-20 lg:pb-6">
            <Routes>
              <Route path="/" element={<Navigate to="/for-you" replace />} />
              <Route path="/discover" element={<Discover mode="all" />} />
              <Route path="/for-you" element={<ForYou />} />
              <Route path="/new" element={<Navigate to="/discover?newToday=1" replace />} />
              <Route path="/new-today" element={<Navigate to="/discover?newToday=1" replace />} />
              <Route path="/closing-soon" element={<Discover mode="closing" />} />
              <Route path="/changed" element={<Navigate to="/discover?changed=1" replace />} />
              <Route
                path="/tender/:id"
                element={
                  <TenderDetail
                    copilotOpen={copilotOpen}
                    setCopilotOpen={setCopilotOpen}
                    compareIds={compareIds}
                    toggleCompare={toggleCompare}
                  />
                }
              />
              <Route path="/saved" element={<Saved />} />
              <Route path="/compare" element={<Compare compareIds={compareIds} toggleCompare={toggleCompare} />} />
              <Route path="/private" element={<PrivateNotices />} />
              <Route path="/map" element={<MapViewer />} />
              <Route path="/documents" element={<DocumentTools />} />
              <Route path="/buyers" element={<Buyers />} />
              <Route path="/awards" element={<WorldBankNotices indianAwards />} />
              <Route path="/global" element={<WorldBankNotices />} />
              <Route path="/sources" element={<SourcesPage />} />
              <Route path="/profile" element={<Profile />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="/home" element={<Navigate to="/for-you" replace />} />
              <Route path="*" element={<Navigate to="/for-you" replace />} />
            </Routes>
          </main>
        </div>

        {/* Right Copilot panel (desktop, contextual) */}
        <AiPanel open={copilotOpen} onClose={() => setCopilotOpen(false)} />

        {/* Mobile bottom nav */}
        <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-ink-200 bg-white/95 backdrop-blur lg:hidden pb-safe">
          <MobileItem to="/discover" icon="◎" label="Discover" />
          <MobileItem to="/for-you" icon="✦" label="For You" />
          <MobileItem to="/saved" icon="★" label="Saved" />
          <button
            onClick={() => setCopilotOpen(true)}
            className="flex flex-col items-center gap-0.5 py-2 text-xs text-ink-500"
          >
            <span className="text-base">✦</span>
            AI
          </button>
          <MobileItem to="/more" icon="⋯" label="More" hidden />
        </nav>

        {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
        {compareIds.length > 0 && (
          <CompareBar ids={compareIds} clear={clearCompare} />
        )}
        {!ws.prefs.onboarded && !loading && <OnboardingHint />}
      </div>
    </DataContext.Provider>
  );
}

function Brand() {
  return (
    <div className="border-b border-ink-200 px-4 py-4">
      <NavLink to="/for-you" className="block">
        <div className="text-base font-bold tracking-tight text-ink-900">TenderIntellio</div>
      </NavLink>
    </div>
  );
}

function parseChipEntries(raw: string): string[] {
  const norm = normalizeQueryText(raw);
  if (!norm) return [];
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length >= 5 && !/[,;]/.test(norm)) {
    return extractLongChips(norm).map((c) => c.label);
  }
  return norm
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function TopBar({ onOpenPalette, compareCount }: { onOpenPalette: () => void; compareCount: number }) {
  const [sp, setSp] = useSearchParams();
  const loc = useLocation();
  const navigate = useNavigate();
  const urlQ = sp.get("q") ?? "";
  const [text, setText] = useState(urlQ);
  const [wasLongDecomposed, setWasLongDecomposed] = useState(false);

  const chips = useMemo(
    () =>
      Array.from(
        new Set(
          sp
            .getAll("kw")
            .flatMap((s) => s.split(","))
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ),
    [sp],
  );
  const matchOp: "AND" | "OR" = sp.get("op")?.toLowerCase() === "or" ? "OR" : "AND";

  useEffect(() => {
    setText(urlQ);
    if (chips.length === 0) setWasLongDecomposed(false);
  }, [urlQ, loc.pathname, chips.length]);

  const isFilterableRoute =
    loc.pathname === "/discover" ||
    loc.pathname === "/closing-soon" ||
    loc.pathname === "/for-you";

  const commitKeywordUrl = (nextChips: string[], nextQ: string, nextOp: "AND" | "OR") => {
    const next = new URLSearchParams(isFilterableRoute ? sp : undefined);
    next.delete("q");
    next.delete("kw");
    next.delete("op");
    next.delete("page");
    if (nextChips.length > 0) next.set("kw", nextChips.join(","));
    if (nextQ.trim()) next.set("q", nextQ.trim());
    if (nextOp === "OR") next.set("op", "or");
    if (isFilterableRoute) {
      setSp(next, { replace: true });
    } else {
      const target = next.toString() ? `/discover?${next.toString()}` : "/discover";
      navigate(target);
    }
  };

  const addKeywordChips = (rawInput: string) => {
    const words = normalizeQueryText(rawInput).split(/\s+/).filter(Boolean);
    const isLong = words.length >= 5 && !/[,;]/.test(rawInput);
    const incoming = parseChipEntries(rawInput);
    if (incoming.length === 0) return;
    const seen = new Set(chips.map((c) => c.toLowerCase()));
    const nextChips = [...chips];
    for (const item of incoming) {
      if (!seen.has(item.toLowerCase())) {
        seen.add(item.toLowerCase());
        nextChips.push(item);
      }
    }
    setText("");
    if (isLong) setWasLongDecomposed(true);
    commitKeywordUrl(nextChips, "", matchOp);
  };

  const previewChips = useMemo(() => {
    if (chips.length > 0) return [];
    const words = normalizeQueryText(text).split(/\s+/).filter(Boolean);
    if (words.length < 5) return [];
    return extractLongChips(text).map((c) => c.label);
  }, [chips.length, text]);

  const removeChip = (chipToRemove: string) => {
    if (chips.length === 0 && previewChips.length > 0) {
      const nextChips = previewChips.filter((c) => c.toLowerCase() !== chipToRemove.toLowerCase());
      setText("");
      setWasLongDecomposed(nextChips.length > 0);
      commitKeywordUrl(nextChips, "", matchOp);
      return;
    }
    const nextChips = chips.filter((c) => c.toLowerCase() !== chipToRemove.toLowerCase());
    if (nextChips.length === 0) setWasLongDecomposed(false);
    commitKeywordUrl(nextChips, text, matchOp);
  };

  const setOperator = (nextOp: "AND" | "OR") => {
    if (chips.length === 0 && previewChips.length > 0) {
      setText("");
      setWasLongDecomposed(true);
      commitKeywordUrl(previewChips, "", nextOp);
      return;
    }
    commitKeywordUrl(chips, text, nextOp);
  };

  const handleChange = (val: string) => {
    setText(val);
    if (!isFilterableRoute) return;
    const next = new URLSearchParams(sp);
    if (val.trim()) next.set("q", val);
    else next.delete("q");
    setSp(next, { replace: true });
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text") || "";
    const words = normalizeQueryText(pasted).split(/\s+/).filter(Boolean);
    if (words.length >= 5) {
      e.preventDefault();
      addKeywordChips(pasted);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = text.trim();
    if (raw) {
      addKeywordChips(raw);
      return;
    }
    if (!isFilterableRoute) {
      navigate(chips.length > 0 ? `/discover?kw=${encodeURIComponent(chips.join(","))}` : "/discover");
    }
  };

  const visibleChips = chips.length > 0 ? chips : previewChips;
  const showDecompositionHint = wasLongDecomposed || previewChips.length > 0;
  const showChipToolbar = visibleChips.length > 0 || text.trim().length > 0;

  return (
    <header className="sticky top-0 z-20 border-b border-ink-200 bg-white/90 backdrop-blur">
      <div className="mx-auto max-w-6xl space-y-2 px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <form onSubmit={handleSubmit} role="search" className="relative flex w-full items-center gap-2">
            <div className="relative flex-1">
              <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400">
                ⌕
              </span>
              <input
                type="search"
                aria-label="Search tenders"
                data-testid="global-search-input"
                value={text}
                onChange={(e) => handleChange(e.target.value)}
                onPaste={handlePaste}
                onKeyDown={(e) => {
                  if (e.key === "Backspace" && !text && chips.length > 0) {
                    e.preventDefault();
                    removeChip(chips[chips.length - 1]);
                  }
                }}
                placeholder="Type keyword (e.g. tile) or paste full NIT title & press Enter / + Add keyword…"
                className="input w-full !pl-8 !pr-16"
              />
              <button
                type="button"
                onClick={onOpenPalette}
                title="Open quick command palette (/)"
                aria-label="Open command palette"
                className="absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-ink-200 bg-ink-50 px-1.5 py-0.5 text-[10px] font-medium text-ink-500 hover:border-accent-300 hover:text-accent-700 sm:block"
              >
                / · AI
              </button>
            </div>
            <button
              type="button"
              onClick={() => addKeywordChips(text)}
              disabled={!text.trim()}
              data-testid="add-keyword-btn"
              className="btn shrink-0 whitespace-nowrap !border-slate-300 !bg-slate-50 !py-1.5 text-xs font-semibold text-slate-800 hover:!bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              + Add keyword
            </button>
          </form>
          {compareCount > 0 && (
            <Link to="/compare" className="btn whitespace-nowrap">
              Compare ({compareCount})
            </Link>
          )}
        </div>

        {showChipToolbar && (
          <div className="space-y-1.5 pt-0.5 text-xs" data-testid="keyword-chips-bar">
            {showDecompositionHint && (
              <p className="text-[11px] font-medium text-slate-500" data-testid="long-query-decomposed-hint">
                Broken down into key phrases — click × to remove or switch Match All / Match Any
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {visibleChips.map((chip) => (
                  <span
                    key={chip}
                    data-testid="search-keyword-chip"
                    className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 font-medium text-blue-800"
                  >
                    <span>{chip}</span>
                    <button
                      type="button"
                      onClick={() => removeChip(chip)}
                      aria-label={`Remove keyword ${chip}`}
                      className="rounded-full px-1 text-blue-600 hover:bg-blue-100 hover:text-blue-950"
                    >
                      ×
                    </button>
                  </span>
                ))}
                {visibleChips.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setText("");
                      setWasLongDecomposed(false);
                      commitKeywordUrl([], "", "AND");
                    }}
                    className="px-1.5 text-[11px] font-medium text-slate-500 hover:text-slate-800 hover:underline"
                  >
                    Clear keywords
                  </button>
                )}
              </div>

              <div
                className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100 p-0.5"
                role="group"
                aria-label="Keyword match operator"
              >
                <button
                  type="button"
                  data-testid="match-mode-and"
                  onClick={() => setOperator("AND")}
                  aria-pressed={matchOp === "AND"}
                  className={`rounded px-2 py-0.5 text-[11px] font-semibold transition ${
                    matchOp === "AND"
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Match All (AND)
                </button>
                <button
                  type="button"
                  data-testid="match-mode-or"
                  onClick={() => setOperator("OR")}
                  aria-pressed={matchOp === "OR"}
                  className={`rounded px-2 py-0.5 text-[11px] font-semibold transition ${
                    matchOp === "OR"
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Match Any (OR)
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </header>
  );
}

export function SidebarNav({ compareCount: _compareCount = 0 }: { compareCount?: number } = {}) {
  return (
    <nav className="flex-1 px-2 py-4 space-y-0.5" aria-label="Main navigation">
      <NavItem to="/discover" icon="◎" label="Discover" />
      <NavItem to="/for-you" icon="✦" label="For You" />
      <NavItem to="/closing-soon" icon="⌛" label="Closing Soon" />
      <NavItem to="/saved" icon="★" label="Saved" />
      <NavItem to="/profile" icon="◈" label="Profile" />
      <NavItem to="/sources" icon="⛁" label="Sources" />
      <NavItem to="/settings" icon="⚙" label="Settings" />
    </nav>
  );
}

function NavItem({
  to,
  icon,
  label,
  end,
}: {
  to: string;
  icon: string;
  label: string;
  end?: boolean;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        `flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
          isActive
            ? "border-[length:1.5px] border-slate-900 bg-accent-50 text-accent-700 font-semibold"
            : "border-[length:1.5px] border-transparent text-ink-600 hover:bg-ink-50"
        }`
      }
    >
      <span aria-hidden className="w-4 text-center opacity-70">{icon}</span>
      {label}
    </NavLink>
  );
}

function MobileItem({
  to,
  icon,
  label,
  end,
  hidden,
}: {
  to: string;
  icon: string;
  label: string;
  end?: boolean;
  hidden?: boolean;
}) {
  if (hidden) return <MoreLink />;
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        `flex flex-col items-center gap-0.5 py-2 text-xs ${isActive ? "font-semibold text-accent-600" : "text-ink-500"}`
      }
    >
      <span aria-hidden className="text-base">{icon}</span>
      {label}
    </NavLink>
  );
}

function MoreLink() {
  return (
    <NavLink to="/settings" className="flex flex-col items-center gap-0.5 py-2 text-xs text-ink-500">
      <span aria-hidden className="text-base">⋯</span>
      More
    </NavLink>
  );
}

function CompareBar({ ids, clear }: { ids: string[]; clear: () => void }) {
  return (
    <div className="fixed bottom-16 left-1/2 z-40 -translate-x-1/2 lg:bottom-4">
      <div className="flex items-center gap-3 rounded-full border border-ink-200 bg-ink-900 py-2 pl-4 pr-2 text-white shadow-lg">
        <span className="text-sm">{ids.length} selected</span>
        <Link to="/compare" className="rounded-full bg-accent-500 px-3 py-1 text-sm font-medium hover:bg-accent-600">
          Compare →
        </Link>
        <button onClick={clear} className="rounded-full px-2 text-ink-300 hover:text-white" aria-label="Clear selection">
          ✕
        </button>
      </div>
    </div>
  );
}

function OnboardingHint() {
  const location = useLocation();
  if (location.pathname !== "/") return null;
  return (
    <div className="fixed bottom-24 left-1/2 z-40 w-[92%] max-w-md -translate-x-1/2 rounded-lg border border-ink-200 bg-white p-4 shadow-xl lg:bottom-6 lg:left-auto lg:right-6 lg:translate-x-0">
      <p className="text-sm font-semibold text-ink-900">Welcome to TenderIntellio</p>
      <p className="mt-1 text-sm text-ink-600">
        Optionally tell us your industry and states to see matched opportunities — or just start searching.
        Everything stays in your browser.
      </p>
      <div className="mt-3 flex justify-end gap-2">
        <SkipButton />
        <Link to="/for-you" className="btn btn-primary">Set up profile</Link>
      </div>
    </div>
  );
}

function SkipButton() {
  return (
    <button className="btn" onClick={() => updateWorkspace((ws) => ({ ...ws, prefs: { ...ws.prefs, onboarded: true } }))}>
      Skip setup
    </button>
  );
}
