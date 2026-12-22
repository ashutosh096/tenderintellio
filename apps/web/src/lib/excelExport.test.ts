import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import ExportModal, { clampExportCount, defaultExportCount } from "../components/ExportModal";
import {
  STARRED_EXCEL_COLUMNS,
  TENDERS_EXPORT_COLUMNS_DISCOVER,
  TENDERS_EXPORT_COLUMNS_FOR_YOU,
  buildFormattedTendersCsvBlob,
  buildStarredExcelClientBlob,
  buildStarredExcelFilename,
  buildStarredRegisterRows,
  buildTendersExcelClientBlob,
  buildUnifiedTenderExportRows,
  exportStarredTendersExcel,
  exportTendersFile,
  type ExportTenderInput,
} from "./excelExport";
import { DEFAULT_EHM_PROFILE } from "./store";
import type { TenderDoc } from "./types";

const sampleDocs: TenderDoc[] = [
  {
    id: "niua-101",
    title: "Consultancy for Sewage Treatment Plant & GIS Waterbody Mapping",
    authority: "National Institute of Urban Affairs",
    state: "Delhi",
    category: "Consultancy",
    ehm_category: "Water & Environmental Management",
    type: "service",
    value: 12000000,
    emd: 240000,
    fee: 5000,
    published_at: "2026-12-04T11:00:00+05:30",
    closing_at: "2027-01-20T17:00:00+05:30",
    status: "active",
    source: "niua_tenders",
    ref: "NIUA/RFP/01",
    tender_number: "NIUA-2026-01",
    url: "https://niua.in/tenders/01",
    first_seen_at: "2026-12-04T11:00:00+05:30",
    corrigenda_count: 0,
  },
  {
    id: "nhpc-202",
    title: "Biodiversity Assessment Study",
    authority: "NHPC Limited",
    state: "Uttarakhand",
    category: "Services",
    type: "service",
    value: 4500000,
    emd: null,
    fee: null,
    published_at: "2026-12-10T10:00:00+05:30",
    closing_at: "2027-01-25T15:00:00+05:30",
    status: "active",
    source: "nhpc_tenders",
    ref: "NHPC/BIO/02",
    tender_number: null,
    url: "https://www.nhpcindia.com/tenders/02",
    first_seen_at: "2026-12-10T10:00:00+05:30",
    corrigenda_count: 0,
  },
];

describe("Starred Tenders Excel export", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("builds valid client-side .xlsx workbook with all 17 exact columns and totals", async () => {
    expect(STARRED_EXCEL_COLUMNS).toHaveLength(17);
    expect(STARRED_EXCEL_COLUMNS[0]).toBe("S. No.");
    expect(STARRED_EXCEL_COLUMNS[16]).toBe("Official Tender Link");

    const rows = buildStarredRegisterRows(sampleDocs, DEFAULT_EHM_PROFILE);
    expect(rows).toHaveLength(2);
    expect(rows[0].tender_id).toBe("NIUA-2026-01");
    expect(rows[1].tender_id).toBe("nhpc-202");

    const blob = buildStarredExcelClientBlob(
      rows,
      "EHM Consultancy Private Limited",
      new Date("2026-12-21T17:00:00+05:30"),
    );
    const ab = await blob.arrayBuffer();
    const wb = XLSX.read(ab, { type: "array" });
    const ws = wb.Sheets["Starred Tenders"];
    expect(ws).toBeDefined();

    const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(ws, { header: 1 });
    expect(String(aoa[0][0])).toContain("EHM Consultancy Private Limited — Starred Tenders Bid Register");
    expect(String(aoa[1][0])).toContain("Total Shortlisted Tenders: 2");
    expect(aoa[3]).toEqual([...STARRED_EXCEL_COLUMNS]);
    expect(aoa[4][1]).toBe("NIUA-2026-01");
    expect(aoa[5][10]).toBe(4500000);
    expect(aoa[6][3]).toBe("Total Shortlisted Tenders: 2");
    expect(aoa[6][10]).toBe(16500000);
    expect(aoa[6][11]).toBe(240000);
  });

  it("prefers /api/export/starred-excel when available and falls back seamlessly offline", async () => {
    const filename = buildStarredExcelFilename("EHM Consultancy Private Limited", new Date("2026-12-21T17:00:00+05:30"));
    expect(filename).toBe("EHM_Consultancy_Private_Limited_Starred_Tenders_2026-12-21.xlsx");

    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mock"),
      revokeObjectURL: vi.fn(),
    });
    const clickMock = vi.fn();
    vi.stubGlobal("document", {
      createElement: () => ({
        href: "",
        download: "",
        click: clickMock,
        remove: vi.fn(),
      }),
      body: { appendChild: vi.fn() },
    });

    // Server mode
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new Uint8Array([80, 75, 3, 4]), {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        }),
      ),
    );
    const online = await exportStarredTendersExcel(sampleDocs, DEFAULT_EHM_PROFILE);
    expect(online.mode).toBe("server");
    expect(clickMock).toHaveBeenCalledTimes(1);

    // Offline fallback mode
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const offline = await exportStarredTendersExcel(sampleDocs, DEFAULT_EHM_PROFILE);
    expect(offline.mode).toBe("client");
    expect(clickMock).toHaveBeenCalledTimes(2);
  });
});

describe("Unified Discover & For You Export Modal + Top-N XLSX/CSV Export", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const makeItems = (n: number): ExportTenderInput[] =>
    Array.from({ length: n }, (_, i) => ({
      doc: {
        ...sampleDocs[0],
        id: `id-${i + 1}`,
        tender_number: `2026_NHPC_${1000 + i}`,
        title: `GIS & Hydrogeology Study #${i + 1}`,
        value: 2_500_000 + i * 50_000,
      },
      fit_score: Math.max(40, 99 - i),
      recommendation: i < 25 ? "Must File" : "May File",
      vertical: "Climate Risk & AI/GIS",
      matched_keywords: ["GIS", "Hydrogeology"],
    }));

  it("renders ExportModal with Excel default, top-100 default, presets, and summary", () => {
    const items = makeItems(120);
    expect(defaultExportCount(120)).toBe(100);
    expect(defaultExportCount(45)).toBe(45);
    expect(clampExportCount(500, 120)).toBe(120);
    expect(clampExportCount(0, 120)).toBe(1);

    const html = renderToStaticMarkup(
      createElement(ExportModal, {
        open: true,
        items,
        sourceView: "discover",
        onClose: () => {},
        onExport: () => {},
      }),
    );
    expect(html).toContain("Excel Workbook (.xlsx)");
    expect(html).toContain("CSV Spreadsheet (.csv)");
    expect(html).toContain("Top 20");
    expect(html).toContain("Top 50");
    expect(html).toContain("Top 100");
    expect(html).toContain("All Filtered (120)");
    expect(html).toContain('value="100"');
    expect(html).toContain("Ready to export top");
    expect(html).toContain(">100</b> of <b");
    expect(html).toContain(">120</b> tenders as <b");
    expect(html).toContain(">XLSX</b>");
    expect(html).toContain("Download File");
  });

  it("slices exact top 100 filtered/sorted tenders on Discover & For You for both XLSX and UTF-8 BOM CSV", async () => {
    const items = makeItems(130);
    const downloadedBlobs: { blob: Blob; filename: string }[] = [];

    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mock"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("document", {
      createElement: () => ({
        href: "",
        download: "",
        click: vi.fn(),
        remove: vi.fn(),
      }),
      body: { appendChild: vi.fn() },
    });
    const origCreateObjectURL = URL.createObjectURL as unknown as ReturnType<typeof vi.fn>;
    origCreateObjectURL.mockImplementation((b: Blob) => {
      downloadedBlobs.push({ blob: b, filename: "" });
      return "blob:mock";
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("static mode")));

    // 1) Discover Top 100 XLSX
    const discXlsx = await exportTendersFile({
      items,
      format: "xlsx",
      count: 100,
      includeFit: false,
      sourceView: "discover",
    });
    expect(discXlsx.exportedCount).toBe(100);
    expect(discXlsx.filename).toContain("opentender-discover-top100-");

    const wbDisc = XLSX.read(await downloadedBlobs[0].blob.arrayBuffer(), { type: "array" });
    const wsDisc = wbDisc.Sheets["Discover Tenders"];
    const aoaDisc = XLSX.utils.sheet_to_json<(string | number)[]>(wsDisc, { header: 1 });
    expect(aoaDisc[0]).toEqual([...TENDERS_EXPORT_COLUMNS_DISCOVER]);
    expect(aoaDisc).toHaveLength(101); // 1 header + 100 rows
    expect(aoaDisc[1][1]).toBe("2026_NHPC_1000");
    expect(aoaDisc[1][9]).toBe("Title/Scope: GIS, Hydrogeology [Survey & GIS]");
    expect(aoaDisc[1][10]).toBe("EMD: ₹2,40,000");
    expect(aoaDisc[1][11]).toBe("https://niua.in/tenders/01");
    expect(aoaDisc[100][0]).toBe(100);
    expect(wsDisc["!autofilter"]?.ref).toBe("A1:L101");

    // 2) For You Top 100 XLSX (with Fit Score (%) & Recommendation + Why This Matched, EMD, Portal Link)
    const fyXlsx = await exportTendersFile({
      items,
      format: "xlsx",
      count: 100,
      includeFit: true,
      sourceView: "for_you",
    });
    expect(fyXlsx.exportedCount).toBe(100);
    expect(fyXlsx.filename).toContain("opentender-for-you-top100-");

    const wbFy = XLSX.read(await downloadedBlobs[1].blob.arrayBuffer(), { type: "array" });
    const wsFy = wbFy.Sheets["For You Opportunities"];
    const aoaFy = XLSX.utils.sheet_to_json<(string | number)[]>(wsFy, { header: 1 });
    expect(aoaFy[0]).toEqual([...TENDERS_EXPORT_COLUMNS_FOR_YOU]);
    expect(aoaFy).toHaveLength(101);
    expect(aoaFy[1][9]).toBe(99);
    expect(aoaFy[1][10]).toBe("Must File");
    expect(aoaFy[1][11]).toBe("Title/Scope: GIS, Hydrogeology [Climate Risk & AI/GIS]");
    expect(aoaFy[1][12]).toBe("EMD: ₹2,40,000");
    expect(aoaFy[1][13]).toBe("https://niua.in/tenders/01");
    expect(wsFy["!autofilter"]?.ref).toBe("A1:N101");

    // 3) UTF-8 BOM CSV with Rupee symbol & 100 rows
    const fyCsvRows = buildUnifiedTenderExportRows(items.slice(0, 100), { includeFit: true });
    const csvBlob = buildFormattedTendersCsvBlob(fyCsvRows, { includeFit: true });
    const rawBytes = new Uint8Array(await csvBlob.arrayBuffer());
    // UTF-8 BOM: EF BB BF
    expect(rawBytes[0]).toBe(0xef);
    expect(rawBytes[1]).toBe(0xbb);
    expect(rawBytes[2]).toBe(0xbf);
    const csvText = new TextDecoder("utf-8").decode(rawBytes);
    expect(csvText).toContain("Fit Score (%),Recommendation,Why This Matched,EMD & Preferences,Portal Link");
    expect(csvText).toContain("₹25,00,000");
    expect(csvText.trim().split(/\r?\n/)).toHaveLength(101);

    // Direct client XLSX helper test for column widths
    const directBlob = buildTendersExcelClientBlob(fyCsvRows, { includeFit: true });
    expect(directBlob.size).toBeGreaterThan(0);
  });
});
