import { useSyncExternalStore } from "react";

export type AuthStatus = "checking" | "locked" | "authenticated";

export interface AuthState {
  status: AuthStatus;
  busy: boolean;
  error: string | null;
}

let authState: AuthState = {
  status: typeof window === "undefined" ? "authenticated" : "checking",
  busy: false,
  error: null,
};

const listeners = new Set<() => void>();
let fetchInstalled = false;

function emit(): void {
  for (const fn of listeners) fn();
}

export function subscribeAuth(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getAuthState(): AuthState {
  return authState;
}

export function useAuth(): AuthState {
  return useSyncExternalStore(subscribeAuth, getAuthState, getAuthState);
}

export function notifyUnauthorized(): void {
  if (typeof window === "undefined") return;
  if (authState.status !== "locked") {
    authState = { status: "locked", busy: false, error: null };
    emit();
  }
}

export function installAuthFetchInterceptor(): void {
  if (fetchInstalled || typeof window === "undefined" || typeof window.fetch !== "function") return;
  fetchInstalled = true;
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const isSameOriginProtected =
      rawUrl.startsWith("/api/") ||
      rawUrl.startsWith("/data/") ||
      (typeof window.location !== "undefined" &&
        rawUrl.startsWith(window.location.origin) &&
        (rawUrl.slice(window.location.origin.length).startsWith("/api/") ||
          rawUrl.slice(window.location.origin.length).startsWith("/data/")));

    const nextInit: RequestInit | undefined = isSameOriginProtected
      ? { ...init, credentials: init?.credentials ?? "include" }
      : init;

    const res = await origFetch(input, nextInit);
    const isAuthRoute = rawUrl.includes("/api/auth/unlock") || rawUrl.includes("/api/auth/status");
    if (isSameOriginProtected && !isAuthRoute && res.status === 401) {
      notifyUnauthorized();
    }
    return res;
  };
}

export async function checkAuthStatus(): Promise<boolean> {
  if (typeof window === "undefined") return true;
  authState = { ...authState, status: "checking", error: null };
  emit();
  try {
    const res = await fetch("/api/auth/status", {
      method: "GET",
      credentials: "include",
      cache: "no-store",
    });
    if (!res.ok) {
      authState = { status: "locked", busy: false, error: null };
      emit();
      return false;
    }
    const payload = (await res.json()) as { authenticated?: boolean };
    const ok = Boolean(payload.authenticated);
    authState = { status: ok ? "authenticated" : "locked", busy: false, error: null };
    emit();
    return ok;
  } catch {
    authState = { status: "locked", busy: false, error: null };
    emit();
    return false;
  }
}

export async function unlockWorkspace(password: string): Promise<boolean> {
  authState = { ...authState, busy: true, error: null };
  emit();
  try {
    const res = await fetch("/api/auth/unlock", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const payload = (await res.json().catch(() => ({}))) as {
      authenticated?: boolean;
      error?: string;
    };
    if (res.ok && payload.authenticated) {
      authState = { status: "authenticated", busy: false, error: null };
      emit();
      return true;
    }
    authState = {
      status: "locked",
      busy: false,
      error: payload.error || "Incorrect password. Please try again.",
    };
    emit();
    return false;
  } catch {
    authState = {
      status: "locked",
      busy: false,
      error: "Unable to verify password. Ensure the backend server is running.",
    };
    emit();
    return false;
  }
}

export async function lockWorkspace(): Promise<void> {
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "include",
    });
  } catch {
    /* always lock client even if network fails */
  }
  authState = { status: "locked", busy: false, error: null };
  emit();
}
