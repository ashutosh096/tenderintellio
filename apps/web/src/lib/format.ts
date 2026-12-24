/** India-specific formatting (spec #71). Raw numbers in; display strings out. */

export function formatINR(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(value);
}

export function formatINRCompact(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  if (value >= 1e7) return `₹${trimZeros(value / 1e7)} Cr`;
  if (value >= 1e5) return `₹${trimZeros(value / 1e5)} L`;
  return formatINR(value);
}

/** Resolves contract value, falling back to EMD * 50 (2% rule) when value is missing/zero. */
export function resolveEstimatedValue(
  value: number | null | undefined,
  emd: number | null | undefined,
  valueEstimatedFromEmd?: boolean,
): { amount: number | null; estimatedFromEmd: boolean; label: string | null } {
  if (value != null && !Number.isNaN(value) && value > 0) {
    if (valueEstimatedFromEmd) {
      return {
        amount: value,
        estimatedFromEmd: true,
        label: `~${formatINRCompact(value)} (Est. from EMD)`,
      };
    }
    return {
      amount: value,
      estimatedFromEmd: false,
      label: formatINRCompact(value),
    };
  }
  if (emd != null && !Number.isNaN(emd) && emd > 0) {
    const est = Math.round(emd * 50);
    return {
      amount: est,
      estimatedFromEmd: true,
      label: `~${formatINRCompact(est)} (Est. from EMD)`,
    };
  }
  return { amount: null, estimatedFromEmd: false, label: null };
}

function trimZeros(n: number): string {
  const s = n.toFixed(2);
  return s.endsWith(".00") ? s.slice(0, -3) : s.replace(/0$/, "");
}

const ist = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  year: "numeric",
});

const istTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

export function parseISO(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDate(s: string | null | undefined): string {
  const d = parseISO(s);
  return d ? ist.format(d) : "—";
}

export function formatDateTime(s: string | null | undefined): string {
  const d = parseISO(s);
  if (!d) return "—";
  return `${ist.format(d)}, ${istTime.format(d)}`;
}

const istDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Calendar day in IST as YYYY-MM-DD (never use UTC slices: India is UTC+5:30). */
export function istDateKey(v: Date | string | number | null | undefined): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : istDay.format(d);
}

/** Last millisecond of the current IST month. */
export function istMonthEnd(now: Date): number {
  const [y, m] = istDay.format(now).split("-").map(Number);
  return Date.UTC(y, m, 1) - 19_800_000 - 1;
}

/** Tenders first seen in the last 48 hours count as new. */
export const NEW_WINDOW_MS = 48 * 3_600_000;

export function isRecentlyDiscovered(firstSeen: string | null | undefined, now = Date.now()): boolean {
  const d = parseISO(firstSeen);
  if (!d) return false;
  const age = now - d.getTime();
  return age >= -3_600_000 && age <= NEW_WINDOW_MS;
}

/** "Dept › District › Office" (also accepts the legacy "||" separator). */
export function authorityParts(a: string | null | undefined): string[] {
  if (!a) return [];
  return a
    .split(/\s*(?:›|\|\|+|\|)\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export function formatAuthority(a: string | null | undefined): string {
  return authorityParts(a).join(" › ");
}

/** Live closing check (treats closing_at <= now as closed for active/unknown statuses). */
export function isTenderClosed(
  status: string,
  closingAt: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (status === "closed") return true;
  if (status === "awarded" || status === "cancelled" || status === "retendered") return false;
  const d = parseISO(closingAt);
  return d != null && d.getTime() <= nowMs;
}

/** Effective status computed live against closing_at and current time. */
export function effectiveTenderStatus(
  status: string,
  closingAt: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (status === "awarded" || status === "cancelled" || status === "retendered") return status;
  if (isTenderClosed(status, closingAt, nowMs)) return "closed";
  return status;
}

/** Days remaining until a deadline (strictly negative once passed). */
export function daysRemaining(s: string | null | undefined, nowMs = Date.now()): number | null {
  const d = parseISO(s);
  if (!d) return null;
  const diffMs = d.getTime() - nowMs;
  if (diffMs <= 0) {
    return Math.min(-1, Math.floor(diffMs / 86_400_000));
  }
  if (istDateKey(d) === istDateKey(nowMs)) return 0;
  return Math.max(1, Math.ceil(diffMs / 86_400_000));
}

export function relativeDeadline(s: string | null | undefined, nowMs = Date.now()): string {
  const d = parseISO(s);
  if (!d) return "no deadline";
  const diffMs = d.getTime() - nowMs;
  if (diffMs <= 0) {
    if (istDateKey(d) === istDateKey(nowMs)) return "Closed today";
    const pastHours = Math.floor(-diffMs / 3_600_000);
    if (pastHours < 24) return `Closed ${Math.max(1, pastHours)}h ago`;
    const pastDays = Math.max(1, Math.floor(-diffMs / 86_400_000));
    return `Closed ${pastDays}d ago`;
  }
  const days = daysRemaining(s, nowMs)!;
  if (days === 0) return "closes today";
  if (days === 1) return "closes tomorrow";
  return `${days} days left`;
}

/** Unified countdown helper for cards and deadline badges. */
export function formatTimeRemaining(s: string | null | undefined, nowMs = Date.now()): string {
  const d = parseISO(s);
  if (!d) return "Open notice";
  const diffMs = d.getTime() - nowMs;
  if (diffMs <= 0) return relativeDeadline(s, nowMs);
  if (diffMs < 86_400_000) {
    const hrs = Math.max(1, Math.floor(diffMs / 3_600_000));
    const mins = Math.max(1, Math.floor(diffMs / 60_000));
    return diffMs < 3_600_000 ? `${mins}m left` : `${hrs}h left`;
  }
  return relativeDeadline(s, nowMs);
}

export function timeAgo(s: string | null | undefined): string {
  const d = parseISO(s);
  if (!d) return "";
  const secs = Math.floor((Date.now() - d.getTime()) / 1000);
  if (secs < 90) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

/** Collapse repeated comma-separated phrases commonly emitted in GeM bid titles. */
export function cleanTenderTitle(raw: string | null | undefined, fallback = ""): string {
  if (!raw) return fallback;
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  const parts = text
    .split(/\s*,\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) return text;

  const norm = (s: string) =>
    s
      .replace(/\.\.\.$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const kept: string[] = [];
  const seenNorm: string[] = [];
  for (const part of parts) {
    const n = norm(part);
    if (!n) continue;
    const isTruncRepeat = part.endsWith("...") && n.length >= 10 && seenNorm.some((prev) => prev.startsWith(n));
    const isDup = seenNorm.some((prev) => prev === n || (n.length >= 18 && prev.startsWith(n)));
    if (isDup || isTruncRepeat) continue;
    seenNorm.push(n);
    kept.push(part);
  }
  return kept.join(", ") || text;
}
