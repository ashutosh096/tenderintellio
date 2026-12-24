import { describe, expect, it } from "vitest";
import { buildPageTokens, normalizePageSize, paginateSlice } from "../components/PaginationBar";
import { resolveEstimatedValue } from "./format";

describe("PaginationBar & EMD Value Fallback", () => {
  it("paginates 25 per page by default and supports 20 / 25 / 50 sizes", () => {
    const rows = Array.from({ length: 63 }, (_, i) => `item-${i + 1}`);
    const p1 = paginateSlice(rows, "1", undefined);
    expect(p1.perPage).toBe(25);
    expect(p1.totalPages).toBe(3);
    expect(p1.startNum).toBe(1);
    expect(p1.endNum).toBe(25);
    expect(p1.pageItems.length).toBe(25);

    const p3 = paginateSlice(rows, "3", "25");
    expect(p3.startNum).toBe(51);
    expect(p3.endNum).toBe(63);
    expect(p3.pageItems).toEqual(rows.slice(50, 63));

    const p2Size20 = paginateSlice(rows, "2", "20");
    expect(p2Size20.perPage).toBe(20);
    expect(p2Size20.totalPages).toBe(4);
    expect(p2Size20.startNum).toBe(21);
    expect(p2Size20.endNum).toBe(40);

    expect(normalizePageSize("999")).toBe(25);
    expect(buildPageTokens(5, 12)).toEqual([1, "ellipsis-left", 4, 5, 6, "ellipsis-right", 12]);
  });

  it("computes ~Est. from EMD (50x) when value is missing or zero", () => {
    const est = resolveEstimatedValue(null, 200_000, false);
    expect(est.amount).toBe(10_000_000);
    expect(est.estimatedFromEmd).toBe(true);
    expect(est.label).toBe("~₹1 Cr (Est. from EMD)");

    const estZero = resolveEstimatedValue(0, 50_000, false);
    expect(estZero.amount).toBe(2_500_000);
    expect(estZero.label).toBe("~₹25 L (Est. from EMD)");

    const exact = resolveEstimatedValue(4_500_000, 200_000, false);
    expect(exact.estimatedFromEmd).toBe(false);
    expect(exact.label).toBe("₹45 L");
  });
});
