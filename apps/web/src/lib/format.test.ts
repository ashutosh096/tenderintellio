import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeadlineBadge, StatusBadge } from "../components/Badges";
import { daysRemaining, effectiveTenderStatus, isTenderClosed, relativeDeadline } from "./format";

describe("live tender closing status and relativeDeadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows Closed and Closed today when closing_at is earlier on the same calendar day", () => {
    const now = Date.parse("2026-12-21T14:05:00+05:30");
    const earlierToday = "2026-12-21T11:00:00+05:30";

    expect(isTenderClosed("active", earlierToday, now)).toBe(true);
    expect(effectiveTenderStatus("active", earlierToday, now)).toBe("closed");
    expect(daysRemaining(earlierToday, now)).toBeLessThan(0);
    expect(relativeDeadline(earlierToday, now)).toBe("Closed today");

    vi.useFakeTimers();
    vi.setSystemTime(now);
    const badgeHtml = renderToStaticMarkup(createElement(StatusBadge, { status: "active", closingAt: earlierToday }));
    expect(badgeHtml).toContain(">closed<");
    expect(badgeHtml).toContain("text-red-700");

    const deadlineHtml = renderToStaticMarkup(createElement(DeadlineBadge, { closingAt: earlierToday }));
    expect(deadlineHtml).toContain("Closed today");
    expect(deadlineHtml).not.toContain("closes today");
  });

  it("shows active and closes today when closing_at is later on the same calendar day", () => {
    const now = Date.parse("2026-12-21T14:05:00+05:30");
    const laterToday = "2026-12-21T18:00:00+05:30";

    expect(isTenderClosed("active", laterToday, now)).toBe(false);
    expect(effectiveTenderStatus("active", laterToday, now)).toBe("active");
    expect(daysRemaining(laterToday, now)).toBe(0);
    expect(relativeDeadline(laterToday, now)).toBe("closes today");
  });

  it("formats past-day closures cleanly as Xh ago across midnight or Xd ago", () => {
    const now = Date.parse("2026-12-21T02:00:00+05:30");
    expect(relativeDeadline("2026-12-20T23:00:00+05:30", now)).toBe("Closed 3h ago");
    expect(relativeDeadline("2026-12-18T12:00:00+05:30", now)).toBe("Closed 2d ago");
  });
});
