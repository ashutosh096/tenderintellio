"""Styled Excel (.xlsx) workbook generator for Starred Tenders Bid Registers."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from io import BytesIO
import math
import re
from typing import Any

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from scrapers.briefing import clean_tender_title

IST = timezone(timedelta(hours=5, minutes=30))

STARRED_EXCEL_COLUMNS: tuple[str, ...] = (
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
)

_THIN_SLATE = Side(style="thin", color="CBD5E1")
_MED_NAVY = Side(style="medium", color="1E3A5F")
_CELL_BORDER = Border(left=_THIN_SLATE, right=_THIN_SLATE, top=_THIN_SLATE, bottom=_THIN_SLATE)
_FOOTER_BORDER = Border(left=_THIN_SLATE, right=_THIN_SLATE, top=_MED_NAVY, bottom=_THIN_SLATE)


def _safe_excel_text(value: Any, fallback: str = "") -> str:
    if value is None:
        return fallback
    text = str(value).strip()
    if not text:
        return fallback
    # Prevent spreadsheet formula injection on untrusted strings
    if text[0] in ("=", "+", "@", "\t", "\r"):
        return "'" + text
    if text[0] == "-" and not re.match(r"^-\d+(?:\.\d+)?$", text):
        return "'" + text
    return text


def _parse_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return None if math.isnan(value) or math.isinf(value) else float(value)
    if isinstance(value, str):
        cleaned = value.replace(",", "").replace("₹", "").strip()
        if not cleaned:
            return None
        try:
            num = float(cleaned)
            return None if math.isnan(num) or math.isinf(num) else num
        except ValueError:
            return None
    return None


def _format_ist_date(raw: Any, *, include_time: bool) -> str:
    if raw is None:
        return "Not listed"
    text = str(raw).strip()
    if not text:
        return "Not listed"
    try:
        normalized = text[:-1] + "+00:00" if text.endswith("Z") else text
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=IST)
        else:
            dt = dt.astimezone(IST)
        return dt.strftime("%d %b %Y, %I:%M %p IST") if include_time else dt.strftime("%d %b %Y")
    except ValueError:
        return _safe_excel_text(text, "Not listed")


def _recommendation_style(label: str) -> tuple[PatternFill, Font]:
    norm = label.strip().lower()
    if "must" in norm or norm == "bid":
        return (
            PatternFill(start_color="DCFCE7", end_color="DCFCE7", fill_type="solid"),
            Font(name="Calibri", size=10, bold=True, color="166534"),
        )
    if "may" in norm or "review" in norm:
        return (
            PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid"),
            Font(name="Calibri", size=10, bold=True, color="92400E"),
        )
    return (
        PatternFill(start_color="FFE4E6", end_color="FFE4E6", fill_type="solid"),
        Font(name="Calibri", size=10, bold=True, color="9F1239"),
    )


def build_starred_filename(company_name: str, now: datetime | None = None) -> str:
    now_ist = (now or datetime.now(IST)).astimezone(IST)
    slug = re.sub(r"[^A-Za-z0-9]+", "_", company_name.strip() or "Company").strip("_") or "Company"
    return f"{slug}_Starred_Tenders_{now_ist.strftime('%Y-%m-%d')}.xlsx"


def generate_starred_tenders_workbook(
    tenders: list[dict[str, Any]],
    company_name: str = "EHM Consultancy Private Limited",
    now: datetime | None = None,
) -> bytes:
    """Build a formally styled .xlsx bid register workbook in memory and return bytes."""
    now_ist = (now or datetime.now(IST)).astimezone(IST)
    company = _safe_excel_text(company_name, "EHM Consultancy Private Limited")

    wb = Workbook()
    ws = wb.active
    ws.title = "Starred Tenders"
    ws.views.sheetView[0].showGridLines = True

    total_cols = len(STARRED_EXCEL_COLUMNS)
    last_col_letter = get_column_letter(total_cols)

    # Row 1: Formal merged title banner
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=total_cols)
    title_cell = ws.cell(row=1, column=1, value=f"{company} — Starred Tenders Bid Register")
    title_cell.font = Font(name="Calibri", size=14, bold=True, color="0F172A")
    title_cell.fill = PatternFill(start_color="EFF6FF", end_color="EFF6FF", fill_type="solid")
    title_cell.alignment = Alignment(horizontal="left", vertical="center", indent=1)
    ws.row_dimensions[1].height = 28

    # Row 2: Subtitle block
    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=total_cols)
    subtitle_cell = ws.cell(
        row=2,
        column=1,
        value=f"Generated on {now_ist.strftime('%d %b %Y, %H:%M IST')} · Total Shortlisted Tenders: {len(tenders)}",
    )
    subtitle_cell.font = Font(name="Calibri", size=10, italic=True, color="334155")
    subtitle_cell.fill = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")
    subtitle_cell.alignment = Alignment(horizontal="left", vertical="center", indent=1)
    ws.row_dimensions[2].height = 20

    # Row 3: Spacer
    ws.row_dimensions[3].height = 8

    # Row 4: Navy header row, frozen pane at A5, AutoFilter across all 17 columns
    header_fill = PatternFill(start_color="1E3A5F", end_color="1E3A5F", fill_type="solid")
    header_font = Font(name="Calibri", size=10, bold=True, color="FFFFFF")
    header_align = Alignment(horizontal="center", vertical="center", wrap_text=True)

    for col_idx, col_title in enumerate(STARRED_EXCEL_COLUMNS, start=1):
        cell = ws.cell(row=4, column=col_idx, value=col_title)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = header_align
        cell.border = _CELL_BORDER
    ws.row_dimensions[4].height = 30
    ws.freeze_panes = "A5"

    data_start_row = 5
    even_fill = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")
    odd_fill = PatternFill(start_color="FFFFFF", end_color="FFFFFF", fill_type="solid")
    body_font = Font(name="Calibri", size=10, color="0F172A")
    muted_font = Font(name="Calibri", size=10, color="64748B")
    link_font = Font(name="Calibri", size=10, color="1D4ED8", underline="single")

    # Track column widths (start from header widths + padding)
    col_widths: list[int] = [max(10, len(h) + 4) for h in STARRED_EXCEL_COLUMNS]
    col_widths[0] = 8
    col_widths[3] = 46  # Tender Title
    col_widths[4] = 34  # Issuing Authority / Organisation
    col_widths[16] = 36  # Official Tender Link

    total_est_value = 0.0
    total_emd_value = 0.0

    for idx, item in enumerate(tenders):
        row_num = data_start_row + idx
        row_fill = even_fill if idx % 2 == 1 else odd_fill

        s_no = idx + 1
        tender_id = _safe_excel_text(item.get("tender_id") or item.get("tender_number") or item.get("id"), "—")
        ref_no = _safe_excel_text(item.get("reference_number") or item.get("ref"), "Not listed")
        title = _safe_excel_text(item.get("title"), tender_id)
        authority = _safe_excel_text(item.get("authority"), "Not listed")
        portal = _safe_excel_text(item.get("portal") or item.get("source"), "—")
        location = _safe_excel_text(item.get("state") or item.get("location"), "Pan-India / Central")
        vertical = _safe_excel_text(item.get("vertical") or item.get("ehm_category") or item.get("category"), "General / Other")

        fit_raw = _parse_number(item.get("fit_score"))
        fit_score = int(round(max(0.0, min(100.0, fit_raw)))) if fit_raw is not None else 0

        rec_label = _safe_excel_text(item.get("recommendation"), "Low Fit")
        est_val = _parse_number(item.get("estimated_value") if "estimated_value" in item else item.get("value"))
        emd_val = _parse_number(item.get("emd_value") if "emd_value" in item else item.get("emd"))
        fee_val = _parse_number(item.get("tender_fee") if "tender_fee" in item else item.get("fee"))
        if est_val is not None:
            total_est_value += est_val
        if emd_val is not None:
            total_emd_value += emd_val

        pub_str = _format_ist_date(item.get("published_at"), include_time=False)
        close_str = _format_ist_date(item.get("closing_at"), include_time=True)
        status_str = _safe_excel_text(item.get("status"), "Active")
        url_str = str(item.get("url") or "").strip()

        row_values: list[Any] = [
            s_no,
            tender_id,
            ref_no,
            title,
            authority,
            portal,
            location,
            vertical,
            fit_score,
            rec_label,
            est_val if est_val is not None else "Not disclosed",
            emd_val if emd_val is not None else "Not disclosed",
            fee_val if fee_val is not None else "Not disclosed",
            pub_str,
            close_str,
            status_str,
            url_str or "—",
        ]

        for col_idx, val in enumerate(row_values, start=1):
            cell = ws.cell(row=row_num, column=col_idx, value=val)
            cell.border = _CELL_BORDER
            cell.fill = row_fill
            cell.font = body_font

            if col_idx in (1, 9, 10, 14, 16):
                cell.alignment = Alignment(horizontal="center", vertical="center")
            elif col_idx in (11, 12, 13):
                if isinstance(val, (int, float)):
                    cell.number_format = "#,##0"
                    cell.alignment = Alignment(horizontal="right", vertical="center")
                else:
                    cell.font = muted_font
                    cell.alignment = Alignment(horizontal="center", vertical="center")
            elif col_idx in (4, 5):
                cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
            else:
                cell.alignment = Alignment(horizontal="left", vertical="center")

            if col_idx == 10:
                rec_fill, rec_font = _recommendation_style(rec_label)
                cell.fill = rec_fill
                cell.font = rec_font
            elif col_idx == 17 and url_str.startswith(("http://", "https://")):
                cell.hyperlink = url_str
                cell.font = link_font

            # Track comfortable width for non-wrapped fixed-cap columns
            if col_idx not in (1, 4, 5, 17):
                display_len = len(f"{val:,.0f}" if isinstance(val, (int, float)) else str(val))
                col_widths[col_idx - 1] = max(col_widths[col_idx - 1], min(38, display_len + 4))

        # Estimate comfortable row height for wrapped Title & Authority columns
        title_lines = max(1, math.ceil(len(title) / 42))
        auth_lines = max(1, math.ceil(len(authority) / 30))
        ws.row_dimensions[row_num].height = max(24, min(72, max(title_lines, auth_lines) * 15 + 6))

    last_data_row = max(4, data_start_row + len(tenders) - 1)
    ws.auto_filter.ref = f"A4:{last_col_letter}{last_data_row}"

    # Summary Footer Row right below data
    footer_row = data_start_row + len(tenders)
    footer_fill = PatternFill(start_color="F1F5F9", end_color="F1F5F9", fill_type="solid")
    footer_font = Font(name="Calibri", size=10, bold=True, color="0F172A")

    for col_idx in range(1, total_cols + 1):
        cell = ws.cell(row=footer_row, column=col_idx)
        cell.fill = footer_fill
        cell.font = footer_font
        cell.border = _FOOTER_BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center")

    ws.cell(row=footer_row, column=4, value=f"Total Shortlisted Tenders: {len(tenders)}").alignment = Alignment(
        horizontal="left", vertical="center"
    )
    est_sum_cell = ws.cell(row=footer_row, column=11, value=round(total_est_value, 2))
    est_sum_cell.number_format = "#,##0"
    est_sum_cell.alignment = Alignment(horizontal="right", vertical="center")

    emd_sum_cell = ws.cell(row=footer_row, column=12, value=round(total_emd_value, 2))
    emd_sum_cell.number_format = "#,##0"
    emd_sum_cell.alignment = Alignment(horizontal="right", vertical="center")

    ws.row_dimensions[footer_row].height = 24

    for idx, width in enumerate(col_widths, start=1):
        ws.column_dimensions[get_column_letter(idx)].width = max(8, min(52, width))

    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


TENDERS_EXPORT_COLUMNS_DISCOVER: tuple[str, ...] = (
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
)

TENDERS_EXPORT_COLUMNS_FOR_YOU: tuple[str, ...] = (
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
)

_EXPORT_BORDER_SIDE = Side(style="thin", color="E2E8F0")
_EXPORT_CELL_BORDER = Border(
    left=_EXPORT_BORDER_SIDE,
    right=_EXPORT_BORDER_SIDE,
    top=_EXPORT_BORDER_SIDE,
    bottom=_EXPORT_BORDER_SIDE,
)


def build_tenders_excel_filename(
    source_view: str = "discover",
    count: int = 0,
    now: datetime | None = None,
) -> str:
    now_ist = (now or datetime.now(IST)).astimezone(IST)
    view_slug = "for-you" if source_view == "for_you" else "discover"
    count_part = f"-top{count}" if count > 0 else ""
    return f"opentender-{view_slug}{count_part}-{now_ist.strftime('%Y-%m-%d')}.xlsx"


def _wrapped_line_count(text: str, chars_per_line: int) -> int:
    if not text:
        return 1
    lines = 0
    for segment in text.splitlines() or [""]:
        lines += max(1, math.ceil(len(segment) / max(1, chars_per_line)))
    return max(1, lines)


def generate_tenders_excel_workbook(
    tenders: list[dict[str, Any]],
    *,
    include_fit: bool = False,
    now: datetime | None = None,
) -> bytes:
    """Build a crisp, zero-clipping .xlsx workbook for Discover or For You exports."""
    del now  # deterministic sheet content regardless of clock
    columns = TENDERS_EXPORT_COLUMNS_FOR_YOU if include_fit else TENDERS_EXPORT_COLUMNS_DISCOVER
    col_widths = [7, 24, 48, 34, 18, 24, 18, 18, 18]
    if include_fit:
        col_widths.extend([14, 18])
    col_widths.extend([34, 24, 36])

    wb = Workbook()
    ws = wb.active
    ws.title = "For You Opportunities" if include_fit else "Discover Tenders"
    ws.views.sheetView[0].showGridLines = True

    header_fill = PatternFill(start_color="0F172A", end_color="0F172A", fill_type="solid")
    header_font = Font(name="Calibri", size=10, bold=True, color="FFFFFF")
    header_align = Alignment(horizontal="center", vertical="center", wrap_text=True)

    for col_idx, col_title in enumerate(columns, start=1):
        cell = ws.cell(row=1, column=col_idx, value=col_title)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = header_align
        cell.border = _EXPORT_CELL_BORDER

    ws.row_dimensions[1].height = 28
    ws.freeze_panes = "A2"

    zebra_fill = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")
    white_fill = PatternFill(start_color="FFFFFF", end_color="FFFFFF", fill_type="solid")
    body_font = Font(name="Calibri", size=10, color="0F172A")
    muted_font = Font(name="Calibri", size=10, color="64748B")
    link_font = Font(name="Calibri", size=10, color="1D4ED8", underline="single")

    for idx, item in enumerate(tenders):
        row_num = 2 + idx
        row_fill = zebra_fill if idx % 2 == 1 else white_fill

        s_no = idx + 1
        tender_id = _safe_excel_text(
            item.get("tender_id") or item.get("tender_number") or item.get("id"),
            "—",
        )
        title = _safe_excel_text(clean_tender_title(item.get("title")), tender_id)
        authority = _safe_excel_text(item.get("authority"), "Not listed")
        location = _safe_excel_text(
            item.get("state_location") or item.get("state") or item.get("location"),
            "Central / Pan-India",
        )
        category_val = _safe_excel_text(
            item.get("category_vertical") or item.get("vertical") or item.get("ehm_category") or item.get("category"),
            "General",
        )
        est_raw = item.get("estimated_value") if "estimated_value" in item else item.get("value")
        est_num = _parse_number(est_raw)
        est_cell_val: Any = est_num if est_num is not None else "Not disclosed"

        closing_raw = item.get("closing_date") if "closing_date" in item else item.get("closing_at")
        closing_str = (
            "Open notice"
            if closing_raw is None or str(closing_raw).strip() == ""
            else _format_ist_date(closing_raw, include_time=False)
        )
        portal = _safe_excel_text(item.get("portal_source") or item.get("portal") or item.get("source"), "—")
        why_matched = _safe_excel_text(item.get("why_matched"), f"Scope/Category: {category_val}")
        emd_prefs = _safe_excel_text(item.get("emd_preferences"), "Refer Docs")
        portal_link = str(item.get("portal_link") or item.get("url") or item.get("source_url") or "").strip()

        row_values: list[Any] = [
            s_no,
            tender_id,
            title,
            authority,
            location,
            category_val,
            est_cell_val,
            closing_str,
            portal,
        ]
        if include_fit:
            fit_raw = _parse_number(item.get("fit_score"))
            fit_score = int(round(max(0.0, min(100.0, fit_raw)))) if fit_raw is not None else 0
            rec_label = _safe_excel_text(item.get("recommendation"), "Low Fit")
            row_values.extend([fit_score, rec_label])
        row_values.extend([why_matched, emd_prefs, portal_link or "—"])

        why_col_idx = 12 if include_fit else 10
        emd_col_idx = 13 if include_fit else 11
        link_col_idx = 14 if include_fit else 12

        for col_idx, val in enumerate(row_values, start=1):
            cell = ws.cell(row=row_num, column=col_idx, value=val)
            cell.fill = row_fill
            cell.font = body_font
            cell.border = _EXPORT_CELL_BORDER

            if col_idx == 1:
                cell.alignment = Alignment(horizontal="center", vertical="top")
            elif col_idx == 2:
                cell.value = str(val)
                cell.number_format = "@"
                cell.alignment = Alignment(horizontal="left", vertical="top")
            elif col_idx in (3, 4, 5, 6) or col_idx in (why_col_idx, emd_col_idx):
                cell.alignment = Alignment(horizontal="left", vertical="top", wrap_text=True)
            elif col_idx == 7:
                if isinstance(val, (int, float)):
                    cell.number_format = "#,##0"
                    cell.alignment = Alignment(horizontal="right", vertical="top")
                else:
                    cell.font = muted_font
                    cell.alignment = Alignment(horizontal="right", vertical="top")
            elif col_idx in (8, 9):
                cell.alignment = Alignment(horizontal="center", vertical="top")
            elif include_fit and col_idx == 10:
                cell.alignment = Alignment(horizontal="center", vertical="top")
            elif include_fit and col_idx == 11:
                rec_fill, rec_font = _recommendation_style(str(val))
                cell.fill = rec_fill
                cell.font = rec_font
                cell.alignment = Alignment(horizontal="center", vertical="top")
            elif col_idx == link_col_idx:
                cell.alignment = Alignment(horizontal="left", vertical="top")
                if portal_link.startswith(("http://", "https://")):
                    cell.hyperlink = portal_link
                    cell.font = link_font

        title_lines = _wrapped_line_count(title, 44)
        auth_lines = _wrapped_line_count(authority, 30)
        loc_lines = _wrapped_line_count(location, 15)
        cat_lines = _wrapped_line_count(category_val, 20)
        why_lines = _wrapped_line_count(why_matched, 30)
        emd_lines = _wrapped_line_count(emd_prefs, 20)
        max_lines = max(title_lines, auth_lines, loc_lines, cat_lines, why_lines, emd_lines)
        ws.row_dimensions[row_num].height = max(24, max_lines * 16 + 8)

    last_col_letter = get_column_letter(len(columns))
    last_data_row = max(1, 1 + len(tenders))
    ws.auto_filter.ref = f"A1:{last_col_letter}{last_data_row}"

    for col_idx, width in enumerate(col_widths, start=1):
        ws.column_dimensions[get_column_letter(col_idx)].width = width

    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()
