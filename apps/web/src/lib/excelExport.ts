import * as XLSX from "xlsx";
import { formatPortalLabel } from "../components/FilterBar";
import { buildCsv, downloadBlob } from "./export";
import { classifyMarketCategory } from "./filters";
import {
  cleanTenderTitle,
  effectiveTenderStatus,
  formatAuthority,
  formatDate,
  formatDateTime,
  istDateKey,
} from "./format";
import { classifyEhmCategory, computeDeepFitScore } from "./match";
import { DEFAULT_EHM_PROFILE, type CompanyProfile } from "./store";
import type { TenderDoc } from "./types";

export const STARRED_EXCEL_COLUMNS = [
  "S. No.",
  "Tender ID",
  "Reference Number",
  "Tender Title",
  "Issuing Authority / Organisation",
  "Portal / Source",
  "Location / State",
  "Service Vertical",
  "Fit Score (%)",
  "Recommendation",
  "Estimated Value (₹)",
  "EMD Value (₹)",
  "Tender Fee (₹)",
  "Published Date",
  "Closing Date & Time",
  "Status",
  "Official Tender Link",
] as const;

export interface StarredExcelRow {
  s_no: number;
  tender_id: string;
  reference_number: string;
  title: string;
  authority: string;
  portal: string;
  state: string;
  vertical: string;
  fit_score: number;
  recommendation: "Must File" | "May File" | "Low Fit";
  estimated_value: number | null;
  emd_value: number | null;
  tender_fee: number | null;
  published_at: string | null;
  closing_at: string | null;
  status: string;
  url: string;
}

function cleanIdent(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function sanitizeSheetText(val: string): string {
  if (!val) return val;
  if (/^[=+@\t\r]/.test(val)) return `'${val}`;
  if (val.startsWith("-") && !/^-\d+(?:\.\d+)?$/.test(val)) return `'${val}`;
  return val;
}

function recommendationLabel(tier: "MUST_FILE" | "MAY_FILE" | "LOW_FIT"): "Must File" | "May File" | "Low Fit" {
  if (tier === "MUST_FILE") return "Must File";
  if (tier === "MAY_FILE") return "May File";
  return "Low Fit";
}

function capitalizeStatus(raw: string): string {
  if (!raw) return "Unknown";
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

export function buildStarredExcelFilename(companyName: string, now = new Date()): string {
  const datePart = istDateKey(now) ?? new Date().toISOString().slice(0, 10);
  const slug =
    (companyName || "Company")
      .trim()
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "Company";
  return `${slug}_Starred_Tenders_${datePart}.xlsx`;
}

export function buildStarredRegisterRows(docs: TenderDoc[], profile: CompanyProfile | null): StarredExcelRow[] {
  const effectiveProfile = profile ?? DEFAULT_EHM_PROFILE;
  return docs.map((doc, idx) => {
    const score = computeDeepFitScore(doc, effectiveProfile);
    const vertical = classifyEhmCategory(doc);
    const locationParts = [...new Set([doc.city, doc.district, doc.state])].filter(
      (x): x is string => Boolean(x && x.trim()),
    );
    const liveStatus = effectiveTenderStatus(doc.status, doc.closing_at);

    return {
      s_no: idx + 1,
      tender_id: cleanIdent(doc.tender_number) ?? doc.id,
      reference_number: cleanIdent(doc.ref) ?? "Not listed",
      title: (doc.title ?? doc.id).trim(),
      authority: formatAuthority(doc.authority) || "Not listed",
      portal: (doc.portal || doc.source || "—").replace(/_/g, " ").toUpperCase(),
      state: locationParts.join(", ") || "Pan-India / Central",
      vertical,
      fit_score: score.fit_score,
      recommendation: recommendationLabel(score.recommendation_tier),
      estimated_value: doc.value ?? null,
      emd_value: doc.emd ?? null,
      tender_fee: doc.fee ?? null,
      published_at: doc.published_at ?? null,
      closing_at: doc.closing_at ?? null,
      status: capitalizeStatus(liveStatus),
      url: doc.url ?? "",
    };
  });
}

function formatSubtitleStamp(now: Date): string {
  const d = formatDate(now.toISOString());
  const tm = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  return `${d}, ${tm} IST`;
}

export function buildStarredExcelClientBlob(
  rows: StarredExcelRow[],
  companyName: string,
  now = new Date(),
): Blob {
  const company = companyName.trim() || "EHM Consultancy Private Limited";
  const lastCol = STARRED_EXCEL_COLUMNS.length - 1;

  const totalEst = rows.reduce((sum, r) => sum + (r.estimated_value != null ? r.estimated_value : 0), 0);
  const totalEmd = rows.reduce((sum, r) => sum + (r.emd_value != null ? r.emd_value : 0), 0);

  const aoa: (string | number)[][] = [
    [`${company} — Starred Tenders Bid Register`],
    [`Generated on ${formatSubtitleStamp(now)} · Total Shortlisted Tenders: ${rows.length}`],
    [],
    [...STARRED_EXCEL_COLUMNS],
    ...rows.map((r) => [
      r.s_no,
      sanitizeSheetText(r.tender_id),
      sanitizeSheetText(r.reference_number),
      sanitizeSheetText(r.title),
      sanitizeSheetText(r.authority),
      sanitizeSheetText(r.portal),
      sanitizeSheetText(r.state),
      sanitizeSheetText(r.vertical),
      r.fit_score,
      r.recommendation,
      r.estimated_value != null ? r.estimated_value : "Not disclosed",
      r.emd_value != null ? r.emd_value : "Not disclosed",
      r.tender_fee != null ? r.tender_fee : "Not disclosed",
      r.published_at ? formatDate(r.published_at) : "Not listed",
      r.closing_at ? `${formatDateTime(r.closing_at)} IST` : "Not listed",
      r.status,
      r.url || "—",
    ]),
    [
      "",
      "",
      "",
      `Total Shortlisted Tenders: ${rows.length}`,
      "",
      "",
      "",
      "",
      "",
      "",
      Math.round(totalEst * 100) / 100,
      Math.round(totalEmd * 100) / 100,
      "",
      "",
      "",
      "",
      "",
    ],
  ];

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: lastCol } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: lastCol } },
  ];
  ws["!autofilter"] = { ref: `A4:Q${Math.max(4, 4 + rows.length)}` };
  ws["!cols"] = [
    { wch: 8 },
    { wch: 24 },
    { wch: 24 },
    { wch: 46 },
    { wch: 34 },
    { wch: 18 },
    { wch: 20 },
    { wch: 28 },
    { wch: 14 },
    { wch: 16 },
    { wch: 20 },
    { wch: 16 },
    { wch: 16 },
    { wch: 16 },
    { wch: 24 },
    { wch: 12 },
    { wch: 36 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Starred Tenders");
  const out = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  return new Blob([out], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

export async function exportStarredTendersExcel(
  docs: TenderDoc[],
  profile: CompanyProfile | null,
): Promise<{ filename: string; mode: "server" | "client" }> {
  const companyName = profile?.companyName?.trim() || "EHM Consultancy Private Limited";
  const rows = buildStarredRegisterRows(docs, profile);
  const filename = buildStarredExcelFilename(companyName);

  try {
    const res = await fetch("/api/export/starred-excel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ company_name: companyName, tenders: rows }),
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (res.ok && contentType.includes("spreadsheetml.sheet")) {
      const serverBlob = await res.blob();
      if (serverBlob.size > 0) {
        downloadBlob(serverBlob, filename);
        return { filename, mode: "server" };
      }
    }
  } catch {
    /* static-only mode or API offline -> fall back seamlessly to client SheetJS export */
  }

  const clientBlob = buildStarredExcelClientBlob(rows, companyName);
  downloadBlob(clientBlob, filename);
  return { filename, mode: "client" };
}

export type ExportFormat = "xlsx" | "csv";

export interface ExportTenderInput {
  doc: TenderDoc;
  fit_score?: number;
  recommendation?: "Must File" | "May File" | "Low Fit";
  vertical?: string;
  matched_keywords?: string[];
  noise_excluded?: boolean;
}

export interface UnifiedExportRow {
  s_no: number;
  tender_id: string;
  title: string;
  authority: string;
  state_location: string;
  category_vertical: string;
  estimated_value: number | null;
  closing_date: string;
  closing_at: string | null;
  portal_source: string;
  fit_score?: number;
  recommendation?: "Must File" | "May File" | "Low Fit";
  why_matched: string;
  emd_preferences: string;
  portal_link: string;
}

export const TENDERS_EXPORT_COLUMNS_DISCOVER = [
  "S.No.",
  "Tender ID",
  "Tender Title",
  "Issuing Authority",
  "State / Location",
  "Category / Vertical",
  "Estimated Value",
  "Closing Date",
  "Portal Source",
  "Why This Matched",
  "EMD & Preferences",
  "Portal Link",
] as const;

export const TENDERS_EXPORT_COLUMNS_FOR_YOU = [
  "S.No.",
  "Tender ID",
  "Tender Title",
  "Issuing Authority",
  "State / Location",
  "Category / Vertical",
  "Estimated Value",
  "Closing Date",
  "Portal Source",
  "Fit Score (%)",
  "Recommendation",
  "Why This Matched",
  "EMD & Preferences",
  "Portal Link",
] as const;

export function buildTendersExportFilename(
  sourceView: "discover" | "for_you",
  count: number,
  format: ExportFormat,
  now = new Date(),
): string {
  const datePart = istDateKey(now) ?? new Date().toISOString().slice(0, 10);
  const viewSlug = sourceView === "for_you" ? "for-you" : "discover";
  return `opentender-${viewSlug}-top${count}-${datePart}.${format}`;
}

function buildWhyMatchedText(item: ExportTenderInput, categoryVertical: string, includeFit: boolean): string {
  if (item.noise_excluded) {
    return `Excluded non-consultancy manpower/logistics [${categoryVertical}] (-40 penalty)`;
  }
  const kws = (item.matched_keywords ?? []).slice(0, 5);
  if (kws.length > 0) {
    return `Title/Scope: ${kws.join(", ")} [${categoryVertical}]`;
  }
  if (includeFit) {
    return `Scope/Vertical: ${categoryVertical}`;
  }
  return `Market Category: ${categoryVertical}`;
}

function buildEmdPreferencesText(doc: TenderDoc): string {
  const parts: string[] = [];
  if (doc.emd != null) {
    parts.push(`EMD: ₹${Math.round(doc.emd).toLocaleString("en-IN")}`);
  }
  const eligText = [
    doc.extracted_eligibility?.prequalification_text,
    doc.extracted_eligibility?.experience_requirement_text,
    doc.extracted_eligibility?.turnover_requirement_text,
    doc.description,
  ]
    .filter(Boolean)
    .join(" ");
  if (/\b(?:msme|mse|udyam|startup|nsic)\b/i.test(eligText)) {
    parts.push("MSE / EMD Exemption");
  }
  if (parts.length === 0) return "Refer Docs";
  return parts.join(" | ");
}

export function buildUnifiedTenderExportRows(
  items: ExportTenderInput[],
  options: { includeFit: boolean },
): UnifiedExportRow[] {
  return items.map((item, idx) => {
    const { doc } = item;
    const locationParts = [...new Set([doc.city, doc.district, doc.state])].filter(
      (x): x is string => Boolean(x && x.trim()),
    );
    const categoryVertical = options.includeFit
      ? item.vertical ?? classifyEhmCategory(doc)
      : classifyMarketCategory(doc);

    const base: UnifiedExportRow = {
      s_no: idx + 1,
      tender_id: cleanIdent(doc.tender_number) ?? cleanIdent(doc.ref) ?? doc.id,
      title: cleanTenderTitle(doc.title, doc.id),
      authority: formatAuthority(doc.authority) || "Not listed",
      state_location: locationParts.join(", ") || "Central / Pan-India",
      category_vertical: categoryVertical,
      estimated_value: doc.value ?? null,
      closing_date: doc.closing_at ? formatDate(doc.closing_at) : "Open notice",
      closing_at: doc.closing_at ?? null,
      portal_source: formatPortalLabel(doc.source),
      why_matched: buildWhyMatchedText(item, categoryVertical, options.includeFit),
      emd_preferences: buildEmdPreferencesText(doc),
      portal_link: doc.url ?? "",
    };
    if (options.includeFit) {
      base.fit_score = item.fit_score ?? 0;
      base.recommendation = item.recommendation ?? "Low Fit";
    }
    return base;
  });
}

export function buildFormattedTendersCsvBlob(
  rows: UnifiedExportRow[],
  options: { includeFit: boolean },
): Blob {
  const columns = options.includeFit
    ? [...TENDERS_EXPORT_COLUMNS_FOR_YOU]
    : [...TENDERS_EXPORT_COLUMNS_DISCOVER];

  const mapped = rows.map((r) => {
    const rec: Record<string, unknown> = {
      "S.No.": r.s_no,
      "Tender ID": r.tender_id,
      "Tender Title": r.title,
      "Issuing Authority": r.authority,
      "State / Location": r.state_location,
      "Category / Vertical": r.category_vertical,
      "Estimated Value":
        r.estimated_value != null
          ? `₹${r.estimated_value.toLocaleString("en-IN")}`
          : "Not disclosed",
      "Closing Date": r.closing_date,
      "Portal Source": r.portal_source,
      "Why This Matched": r.why_matched,
      "EMD & Preferences": r.emd_preferences,
      "Portal Link": r.portal_link || "—",
    };
    if (options.includeFit) {
      rec["Fit Score (%)"] = `${r.fit_score ?? 0}%`;
      rec["Recommendation"] = r.recommendation ?? "Low Fit";
    }
    return rec;
  });
  return buildCsv(mapped, columns);
}

export function buildTendersExcelClientBlob(
  rows: UnifiedExportRow[],
  options: { includeFit: boolean },
): Blob {
  const headers = options.includeFit
    ? [...TENDERS_EXPORT_COLUMNS_FOR_YOU]
    : [...TENDERS_EXPORT_COLUMNS_DISCOVER];

  const aoa: (string | number)[][] = [
    headers,
    ...rows.map((r) => {
      const base: (string | number)[] = [
        r.s_no,
        sanitizeSheetText(r.tender_id),
        sanitizeSheetText(r.title),
        sanitizeSheetText(r.authority),
        sanitizeSheetText(r.state_location),
        sanitizeSheetText(r.category_vertical),
        r.estimated_value != null ? r.estimated_value : "Not disclosed",
        r.closing_date,
        sanitizeSheetText(r.portal_source),
      ];
      if (options.includeFit) {
        base.push(r.fit_score ?? 0, r.recommendation ?? "Low Fit");
      }
      base.push(
        sanitizeSheetText(r.why_matched),
        sanitizeSheetText(r.emd_preferences),
        r.portal_link || "—",
      );
      return base;
    }),
  ];

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const lastCol = options.includeFit ? "N" : "L";
  ws["!autofilter"] = { ref: `A1:${lastCol}${Math.max(1, 1 + rows.length)}` };
  ws["!cols"] = [
    { wch: 7 },
    { wch: 24 },
    { wch: 48 },
    { wch: 34 },
    { wch: 18 },
    { wch: 24 },
    { wch: 18 },
    { wch: 18 },
    { wch: 18 },
    ...(options.includeFit ? [{ wch: 14 }, { wch: 18 }] : []),
    { wch: 34 },
    { wch: 24 },
    { wch: 36 },
  ];

  // Force Tender ID cells (column B) to explicit text format "@"
  for (let rowIdx = 1; rowIdx <= rows.length; rowIdx++) {
    const addr = XLSX.utils.encode_cell({ r: rowIdx, c: 1 });
    if (ws[addr]) {
      ws[addr].t = "s";
      ws[addr].z = "@";
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    ws,
    options.includeFit ? "For You Opportunities" : "Discover Tenders",
  );
  const out = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  return new Blob([out], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

export async function exportTendersFile({
  items,
  format,
  count,
  includeFit,
  sourceView,
}: {
  items: ExportTenderInput[];
  format: ExportFormat;
  count: number;
  includeFit: boolean;
  sourceView: "discover" | "for_you";
}): Promise<{ filename: string; exportedCount: number; mode: "server" | "client" }> {
  const safeCount = Math.max(1, Math.min(count, items.length));
  const sliced = items.slice(0, safeCount);
  const rows = buildUnifiedTenderExportRows(sliced, { includeFit });
  const filename = buildTendersExportFilename(sourceView, sliced.length, format);

  if (format === "csv") {
    const csvBlob = buildFormattedTendersCsvBlob(rows, { includeFit });
    downloadBlob(csvBlob, filename);
    return { filename, exportedCount: sliced.length, mode: "client" };
  }

  try {
    const res = await fetch("/api/export/tenders-excel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenders: rows,
        include_fit: includeFit,
        source_view: sourceView,
      }),
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (res.ok && contentType.includes("spreadsheetml.sheet")) {
      const serverBlob = await res.blob();
      if (serverBlob.size > 0) {
        downloadBlob(serverBlob, filename);
        return { filename, exportedCount: sliced.length, mode: "server" };
      }
    }
  } catch {
    /* fallback to client-side SheetJS workbook when running static-only */
  }

  const clientBlob = buildTendersExcelClientBlob(rows, { includeFit });
  downloadBlob(clientBlob, filename);
  return { filename, exportedCount: sliced.length, mode: "client" };
}
