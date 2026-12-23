import { useState, type FormEvent } from "react";
import { unlockWorkspace, useAuth } from "../lib/auth";

export default function LockScreen(props: { initialError?: string | null }) {
  const { initialError = null } = props;
  const auth = useAuth();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const errorMsg = auth.error ?? initialError;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || auth.busy) return;
    await unlockWorkspace(password);
  };

  return (
    <div
      className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-8"
      data-testid="lock-screen"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-xl">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-slate-900 text-white shadow-sm">
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-5 w-5"
          >
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </div>

        <h1 className="mt-4 text-center text-xl font-bold tracking-tight text-slate-900">
          TenderIntellio
        </h1>
        <p className="mt-1.5 text-center text-sm text-slate-600">
          This workspace is password protected. Enter access password to continue.
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4">
          <div>
            <label htmlFor="workspace-password" className="sr-only">
              Access password
            </label>
            <div className="relative">
              <input
                id="workspace-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter access password"
                autoComplete="current-password"
                autoFocus
                disabled={auth.busy}
                data-testid="lock-password-input"
                className="input w-full !pr-16 text-sm"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                data-testid="toggle-password-visibility"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
          </div>

          {errorMsg && (
            <p
              role="alert"
              data-testid="lock-error-message"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700"
            >
              {errorMsg}
            </p>
          )}

          <button
            type="submit"
            disabled={auth.busy || !password}
            data-testid="unlock-workspace-btn"
            className="btn btn-primary w-full justify-center py-2.5 text-sm font-semibold disabled:opacity-50"
          >
            {auth.busy ? "Unlocking…" : "Unlock Workspace"}
          </button>
        </form>
      </div>
    </div>
  );
}
