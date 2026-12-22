import { formatAuthority, formatDateTime, formatINR, formatINRCompact } from "./format";
import type { TenderDoc } from "./types";

function esc(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanIdent(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasMseExemption(doc: TenderDoc): boolean {
  const txt = `${doc.extracted_eligibility?.prequalification_text ?? ""} ${doc.description ?? ""}`;
  return /\b(?:msme|mse|startup|nsic)\b[\s\S]{0,80}\b(?:exempt|relax|waiv)|\b(?:exempt|relax|waiv)[\s\S]{0,80}\b(?:msme|mse|startup|nsic)\b/i.test(
    txt,
  );
}

/** Generate a standalone official-style details.html notice sheet for inline preview or download. */
export function buildOfficialNoticeHtml(doc: TenderDoc): string {
  const refNo = cleanIdent(doc.ref) ?? "Refer Portal";
  const tenderId = cleanIdent(doc.tender_number) ?? doc.id;
  const authority = formatAuthority(doc.authority) || doc.source;
  const location = [...new Set([doc.city, doc.district, doc.state])].filter(Boolean).join(", ") || "Pan-India / As per NIT";
  const mseExempt = hasMseExemption(doc);

  const valueText =
    doc.value != null ? `${formatINRCompact(doc.value)} (${formatINR(doc.value)})` : "Refer Tender Documents";
  const emdText =
    doc.emd != null
      ? `${formatINRCompact(doc.emd)} (${formatINR(doc.emd)})`
      : mseExempt
        ? "MSE / Startup Exempted"
        : "Refer Tender Documents";
  const feeText =
    doc.fee != null
      ? doc.fee === 0
        ? "Nil"
        : `${formatINRCompact(doc.fee)} (${formatINR(doc.fee)})`
      : mseExempt
        ? "Exempted for eligible MSEs"
        : "Refer Tender Documents";

  const docRows = (doc.documents ?? [])
    .map(
      (d, idx) => `
      <tr>
        <td class="num">${idx + 1}</td>
        <td>${esc(d.category ?? (d.type ? d.type.toUpperCase() : "NIT Document"))}</td>
        <td>${esc(d.title)}</td>
        <td>${esc(d.local_url ? "Cached" : "Portal Link")}</td>
      </tr>`,
    )
    .join("");

  const noticeTimestamp = formatDateTime(doc.last_seen_at ?? doc.first_seen_at);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>details.html — ${esc(doc.title ?? tenderId)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f1f5f9;
      color: #1e293b;
      font-size: 13px;
      line-height: 1.45;
    }
    .sheet {
      max-width: 920px;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      overflow: hidden;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.06);
    }
    .banner {
      background: linear-gradient(90deg, #1e3a8a 0%, #1d4ed8 100%);
      color: #ffffff;
      padding: 14px 18px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .banner h1 {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: 0.01em;
    }
    .banner .meta {
      font-size: 11px;
      opacity: 0.9;
    }
    .section {
      padding: 14px 18px 4px 18px;
    }
    .section-title {
      margin: 0 0 8px 0;
      padding: 6px 10px;
      background: #eff6ff;
      border-left: 3px solid #2563eb;
      color: #1e3a8a;
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14px;
    }
    th, td {
      border: 1px solid #cbd5e1;
      padding: 7px 10px;
      text-align: left;
      vertical-align: top;
    }
    th {
      width: 22%;
      background: #f8fafc;
      color: #475569;
      font-weight: 600;
      font-size: 12px;
    }
    td {
      width: 28%;
      color: #0f172a;
      word-break: break-word;
    }
    td.num {
      width: 48px;
      text-align: center;
    }
    .badge-exempt {
      display: inline-block;
      background: #ecfdf5;
      color: #047857;
      border: 1px solid #a7f3d0;
      border-radius: 999px;
      padding: 1px 8px;
      font-size: 11px;
      font-weight: 600;
    }
    .foot {
      padding: 12px 18px 16px;
      font-size: 11px;
      color: #64748b;
      border-top: 1px solid #e2e8f0;
      background: #f8fafc;
    }
    @media (max-width: 640px) {
      th, td { display: block; width: 100%; }
    }
  </style>
</head>
<body>
  <div class="sheet">
    <div class="banner">
      <div>
        <h1>Official Tender Notice Summary (details.html)</h1>
        <div class="meta">Portal: ${esc(doc.portal ?? doc.source)} · Record ID: ${esc(doc.id)}</div>
      </div>
      <div class="meta">Snapshot: ${esc(noticeTimestamp)}</div>
    </div>

    <div class="section">
      <h2 class="section-title">Basic Details</h2>
      <table>
        <tr>
          <th>Organisation Chain</th>
          <td colspan="3">${esc(authority)}</td>
        </tr>
        <tr>
          <th>Tender Reference Number</th>
          <td>${esc(refNo)}</td>
          <th>Tender ID</th>
          <td><code>${esc(tenderId)}</code></td>
        </tr>
        <tr>
          <th>Tender Type</th>
          <td>${esc(doc.type && doc.type !== "unknown" ? doc.type.toUpperCase() : "Open Tender")}</td>
          <th>Form of Contract</th>
          <td>${esc(doc.category || "As per NIT")}</td>
        </tr>
        <tr>
          <th>Tender Category</th>
          <td>${esc(doc.ehm_category || doc.category || "General Procurement")}</td>
          <th>Payment Mode</th>
          <td>Online / Portal Prescribed</td>
        </tr>
      </table>

      <h2 class="section-title">Tender Fee &amp; EMD Details</h2>
      <table>
        <tr>
          <th>Tender Fee</th>
          <td>${esc(feeText)}</td>
          <th>EMD Amount</th>
          <td>${mseExempt && doc.emd == null ? '<span class="badge-exempt">MSE Exempted</span>' : esc(emdText)}</td>
        </tr>
        <tr>
          <th>EMD Exemption Allowed</th>
          <td>${mseExempt ? '<span class="badge-exempt">Yes (MSE / Startup Clause Detected)</span>' : "Refer NIT Terms"}</td>
          <th>EMD Payment Mode</th>
          <td>Online / BG / Exemption Certificate</td>
        </tr>
      </table>

      <h2 class="section-title">Work / Item(s)</h2>
      <table>
        <tr>
          <th>Title</th>
          <td colspan="3"><strong>${esc(doc.title ?? "Untitled Tender")}</strong></td>
        </tr>
        <tr>
          <th>Work Description</th>
          <td colspan="3">${esc(doc.description || doc.title || "Refer official portal documents for complete technical scope.")}</td>
        </tr>
        <tr>
          <th>Tender Value</th>
          <td>${esc(valueText)}</td>
          <th>Location</th>
          <td>${esc(location)}</td>
        </tr>
        <tr>
          <th>Bid Validity</th>
          <td>As per NIT (typically 90–180 days)</td>
          <th>Period of Work</th>
          <td>As specified in Work Schedule</td>
        </tr>
      </table>

      <h2 class="section-title">Critical Dates</h2>
      <table>
        <tr>
          <th>Publish Date</th>
          <td>${esc(doc.published_at ? formatDateTime(doc.published_at) : "Not disclosed")}</td>
          <th>Bid Opening Date</th>
          <td>${esc(doc.opening_at ? formatDateTime(doc.opening_at) : "To be notified")}</td>
        </tr>
        <tr>
          <th>Document Download Start</th>
          <td>${esc(doc.published_at ? formatDateTime(doc.published_at) : "As per NIT")}</td>
          <th>Document Download End</th>
          <td>${esc(doc.closing_at ? formatDateTime(doc.closing_at) : "Open notice")}</td>
        </tr>
        <tr>
          <th>Clarification / Pre-Bid</th>
          <td>${esc(doc.pre_bid_meeting_at ? formatDateTime(doc.pre_bid_meeting_at) : "Not disclosed")}</td>
          <th>Bid Submission End Date</th>
          <td><strong>${esc(doc.closing_at ? formatDateTime(doc.closing_at) : "Open notice")}</strong></td>
        </tr>
      </table>

      <h2 class="section-title">Tender Documents / Cover Details</h2>
      <table>
        <tr>
          <th style="width:48px">#</th>
          <th>Category / Cover</th>
          <th>Document Name</th>
          <th>Availability</th>
        </tr>
        ${docRows || '<tr><td colspan="4">No standalone PDF attachments indexed — verify documents directly on the official portal.</td></tr>'}
      </table>

      <h2 class="section-title">Tender Inviting Authority</h2>
      <table>
        <tr>
          <th>Name</th>
          <td>${esc(authority)}</td>
          <th>Address / Region</th>
          <td>${esc(location)}</td>
        </tr>
      </table>
    </div>

    <div class="foot">
      Generated from OpenTender India verified portal snapshot · Official URL: ${esc(doc.url)}
    </div>
  </div>
</body>
</html>`;
}

export function noticeSheetByteSize(html: string): number {
  return new TextEncoder().encode(html).byteLength;
}
