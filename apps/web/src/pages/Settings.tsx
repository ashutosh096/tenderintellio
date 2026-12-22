import { Link } from "react-router-dom";
import { useEffect, useState } from "react";
import { loadSyncPrefs, saveSyncPrefs as persistSyncPrefs, updateWorkspace, useWorkspace, type SyncPrefs } from "../lib/store";
import RestoreBackup from "../components/RestoreBackup";

/** Application preferences: Daily Sync Preferences & AI Analyzer Mode Status. */
export default function Settings() {
  const ws = useWorkspace();
  const [syncPrefs, setSyncPrefs] = useState<SyncPrefs>(loadSyncPrefs);
  const [syncSaved, setSyncSaved] = useState(false);

  const [aiStatus, setAiStatus] = useState<{ mode: string; provider: string; online: boolean } | null>(null);
  const [keyInput, setKeyInput] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/health")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("offline"))))
      .then((data: { mode?: string; provider?: string }) => {
        if (active) {
          setAiStatus({
            mode: data.mode === "llm" ? "Mode A (Live LLM)" : "Mode B (Offline PDF Analyzer)",
            provider: data.provider ?? "offline",
            online: true,
          });
        }
      })
      .catch(() => {
        if (active) {
          setAiStatus({
            mode: "Mode B (Client Offline PDF Fallback)",
            provider: "browser",
            online: false,
          });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const saveSyncPrefs = () => {
    persistSyncPrefs(syncPrefs);
    setSyncSaved(true);
    setTimeout(() => setSyncSaved(false), 2000);
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-6" data-testid="settings-page">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold text-ink-900">Settings</h1>
          <p className="mt-0.5 text-sm text-ink-500">
            Daily sync preferences and AI analyzer mode configuration.
          </p>
        </div>
        <Link className="btn text-xs" to="/sources">
          14 Portal Sources →
        </Link>
      </div>

      {/* 1. Daily Sync Preferences */}
      <section className="card p-5" data-testid="sync-preferences">
        <h2 className="font-semibold text-ink-900">Daily Sync Preferences</h2>
        <p className="mt-0.5 text-xs text-ink-500">
          Preferences for index retention and active tender visibility across <code className="font-mono">sync_daily.ps1</code>.
        </p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className="text-xs font-medium text-ink-600">
            Index Retention Window (days)
            <input
              type="number"
              min={7}
              max={365}
              value={syncPrefs.retentionDays}
              onChange={(e) => setSyncPrefs((p) => ({ ...p, retentionDays: Number(e.target.value || 90) }))}
              className="input mt-1 w-full"
            />
          </label>
          <label className="text-xs font-medium text-ink-600">
            Default Notice Portal Batch Limit
            <input
              type="number"
              min={5}
              max={200}
              value={syncPrefs.syncBatchLimit}
              onChange={(e) => setSyncPrefs((p) => ({ ...p, syncBatchLimit: Number(e.target.value || 20) }))}
              className="input mt-1 w-full"
            />
          </label>
        </div>
        <label className="mt-3 flex items-center gap-2 text-sm text-ink-700">
          <input
            type="checkbox"
            checked={syncPrefs.autoHideExpired}
            onChange={(e) => {
              const next = { ...syncPrefs, autoHideExpired: e.target.checked };
              setSyncPrefs(next);
              persistSyncPrefs(next);
            }}
          />
          Auto-hide expired tenders from Discover and For You feeds by default
        </label>
        <div className="mt-3 flex items-center gap-3">
          <button type="button" onClick={saveSyncPrefs} className="btn text-xs">
            Save Sync Preferences
          </button>
          {syncSaved && <span className="text-xs font-semibold text-emerald-700">✓ Preferences saved</span>}
        </div>
      </section>

      {/* 2. AI Analyzer Mode & Privacy */}
      <section className="card p-5" data-testid="ai-analyzer-status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-ink-900">AI Analyzer Mode &amp; Privacy</h2>
            <p className="mt-0.5 text-xs text-ink-500">
              Mode A uses your API key if configured in <code className="font-mono">.env</code>; Mode B runs grounded PDF clause extraction locally.
            </p>
          </div>
          {aiStatus && (
            <span
              className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                aiStatus.mode.startsWith("Mode A")
                  ? "border-sky-200 bg-sky-50 text-sky-700"
                  : "border-emerald-200 bg-emerald-50 text-emerald-700"
              }`}
            >
              {aiStatus.mode}
            </span>
          )}
        </div>

        <fieldset className="mt-4">
          <legend className="text-xs font-semibold uppercase tracking-wide text-ink-400">Privacy mode</legend>
          {(
            [
              ["local", "Local only", "No tender or profile data is ever sent to external AI."],
              ["public", "Public tender AI", "Only public tender/document data may be sent to AI providers."],
              ["personal", "Personalised AI", "Additionally allows profile-derived context, after you opt in."],
            ] as const
          ).map(([value, label, hint]) => (
            <label
              key={value}
              className={`mt-2 flex cursor-pointer items-start gap-2.5 rounded-md border p-2.5 ${
                ws.prefs.aiMode === value ? "border-accent-400 bg-accent-50/60" : "border-ink-200"
              }`}
            >
              <input
                type="radio"
                name="aiMode"
                checked={ws.prefs.aiMode === value}
                onChange={() => updateWorkspace((cur) => ({ ...cur, prefs: { ...cur.prefs, aiMode: value } }))}
                className="mt-0.5"
              />
              <span>
                <span className="block text-sm font-medium text-ink-800">{label}</span>
                <span className="block text-xs text-ink-500">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <div className="mt-4 flex items-end gap-2">
          <label className="min-w-0 flex-1 text-xs font-medium text-ink-500">
            Optional Browser OpenRouter API key
            <input
              type="password"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              placeholder="sk-or-v1-…"
              autoComplete="off"
              className="input mt-1 w-full font-mono"
            />
          </label>
          <button
            className="btn btn-primary"
            onClick={() =>
              updateWorkspace((cur) => ({
                ...cur,
                prefs: { ...cur.prefs, apiKey: keyInput.trim() || undefined },
              }))
            }
          >
            Save key
          </button>
          {ws.prefs.apiKey && (
            <button
              className="btn !border-red-200 !text-red-600"
              onClick={() => {
                setKeyInput("");
                updateWorkspace((cur) => ({ ...cur, prefs: { ...cur.prefs, apiKey: undefined } }));
              }}
            >
              Remove
            </button>
          )}
        </div>
        {ws.prefs.apiKey && (
          <p className="mt-1 text-xs text-emerald-600">✓ Key stored locally (sk-or-v1-…{ws.prefs.apiKey.slice(-6)})</p>
        )}
      </section>

      <section className="card p-5">
        <h2 className="font-semibold text-ink-900">Workspace backup</h2>
        <p className="mt-1 text-xs leading-relaxed text-ink-500">
          Restore bookmarks, saved searches and profile from a “Backup JSON” file.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <RestoreBackup />
        </div>
      </section>
    </div>
  );
}
