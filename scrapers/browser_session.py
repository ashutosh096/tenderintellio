"""Browser collector for Group 4 portals (silent headless by default).

Uses the user's installed Google Chrome (``channel="chrome"``) with a persistent
profile under ``data/browser-profile`` and defaults strictly to ``headless=True``
so scheduled background syncs never pop up visible desktop windows. Never automates
or bypasses CAPTCHAs: in ``--headed`` interactive mode it pauses for operator input;
in headless mode it logs cleanly and exits without blocking.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urljoin, urlparse

from scrapers.adapters.gem import GemAdapter
from scrapers.core.adaptive import ADAPTIVE_BATCH_SIZES, apply_early_stop
from scrapers.core.amounts import parse_amount, parse_plain_number
from scrapers.core.dates import IST, now_ist, parse_datetime
from scrapers.core.html_compat import HTMLParser
from scrapers.core.http import detect_captcha
from scrapers.core.models import (
    CanonicalTender,
    OrganizationInfo,
    ProcurementInfo,
    ProvenanceInfo,
    TenderDocument,
    TenderIdentity,
)
from scrapers.core.registry import SourceConfig
from scrapers.core.textutil import clean_text

log = logging.getLogger("opentender.browser")

PARSER_VERSION = "browser-session-0.2.0"
BROWSER_SOURCES = (
    "gem_browser",
    "up_browser",
    "central_browser",
    "defproc_browser",
    "bee_browser",
    "niti_browser",
    "ndma_browser",
    "cgwb_browser",
)
_SERIAL_RE = re.compile(r"^\s*\d+\.\s*")


def _needs_human(html: str) -> bool:
    if detect_captcha(html):
        return True
    lowered = html.lower()
    return (
        'name="captchatext"' in lowered
        or "name='captchatext'" in lowered
        or 'id="captchatext"' in lowered
        or "id='captchatext'" in lowered
        or "access denied" in lowered
        or "verify you are human" in lowered
    )


def _wait_for_human_if_needed(
    page,
    ready_check: Callable[[], bool],
    *,
    timeout_s: float = 10.0,
    allow_prompt: bool = False,
) -> None:
    """Wait politely for client-side rendering; pause only in interactive headed mode."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if ready_check():
            return
        time.sleep(min(1.0, max(0.01, deadline - time.monotonic())))

    html = page.content()
    if _needs_human(html):
        if not allow_prompt:
            raise RuntimeError(
                "CAPTCHA or verification challenge encountered in headless mode; re-run manually with --headed."
            )
        print(
            "[action needed] Complete verification in the Chrome window, then press Enter...",
            flush=True,
        )
        try:
            input()
        except EOFError as exc:
            raise RuntimeError(
                "Human verification required in Chrome window, but stdin is non-interactive."
            ) from exc
        time.sleep(2.0)
        return

    if not ready_check() and allow_prompt:
        print(
            "[action needed] Page content did not finish loading; verify in Chrome, then press Enter...",
            flush=True,
        )
        try:
            input()
        except EOFError:
            return
        time.sleep(1.5)


def _status_for(closing: datetime | None) -> str:
    if closing is None:
        return "unknown"
    return "active" if closing > now_ist() else "closed"


def _clean_cell_date(raw: str | None) -> datetime | None:
    if not raw:
        return None
    cleaned = clean_text(raw, max_len=120)
    if not cleaned:
        return None
    dt = parse_datetime(cleaned)
    if dt is not None:
        return dt
    normalized = re.sub(
        r"^(?:mon|tues?|wed(?:nes)?|thurs?|fri|sat(?:ur)?|sun)(?:day)?,?\s+",
        "",
        cleaned,
        flags=re.I,
    )
    normalized = re.sub(r"(\d)(?:st|nd|rd|th)\b", r"\1", normalized, flags=re.I)
    dt = parse_datetime(normalized)
    if dt is not None:
        return dt
    for fmt in (
        "%B %d, %Y %H:%M:%S",
        "%B %d, %Y %I:%M %p",
        "%B %d, %Y",
        "%d %B, %Y",
        "%d %b, %Y",
    ):
        try:
            return datetime.strptime(normalized, fmt).replace(tzinfo=IST)
        except ValueError:
            continue
    return None


def _build_tender(
    *,
    source_id: str,
    portal_url: str,
    listing_url: str,
    source_tender_id: str,
    title: str,
    authority: str,
    official_url: str,
    tender_number: str | None = None,
    reference_number: str | None = None,
    description: str | None = None,
    category: str | None = None,
    procurement_type: str | None = None,
    tender_type: str | None = None,
    state: str | None = None,
    city: str | None = None,
    pincode: str | None = None,
    department: str | None = None,
    estimated_value: float | None = None,
    emd_amount: float | None = None,
    tender_fee: float | None = None,
    published: datetime | None = None,
    submission_start: datetime | None = None,
    closing: datetime | None = None,
    opening: datetime | None = None,
    pre_bid_meeting: datetime | None = None,
    period_of_work_days: int | None = None,
    bid_validity_days: int | None = None,
    documents: list[TenderDocument] | None = None,
) -> CanonicalTender:
    now = datetime.now(tz=IST)
    ptype = procurement_type if procurement_type in ("goods", "works", "services", "eoi", "auction", "unknown") else "unknown"
    tender = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id(source_id, source_tender_id),
        identity=TenderIdentity(
            source=source_id,
            source_portal=portal_url,
            source_tender_id=source_tender_id,
            tender_number=tender_number,
            reference_number=reference_number,
        ),
        procurement=ProcurementInfo(
            title=title,
            description=description,
            category=category,
            procurement_type=ptype,
            tender_type=tender_type,
        ),
        organization=OrganizationInfo(authority=authority, department=department),
        geography={k: v for k, v in (("state", state), ("city", city), ("pincode", pincode)) if v},
        financial={
            k: v
            for k, v in (
                ("estimated_value", estimated_value),
                ("emd_amount", emd_amount),
                ("tender_fee", tender_fee),
            )
            if v is not None
        },
        dates={
            "published_at": published,
            "bid_submission_start": submission_start,
            "bid_submission_end": closing,
            "bid_opening_at": opening,
            "pre_bid_meeting_at": pre_bid_meeting,
        },
        work={
            k: v
            for k, v in (
                ("period_of_work_days", period_of_work_days),
                ("bid_validity_days", bid_validity_days),
            )
            if v is not None
        },
        documents=documents or [],
        status=_status_for(closing),
        provenance=ProvenanceInfo(
            official_source_url=official_url,
            source_listing_url=listing_url,
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version=PARSER_VERSION,
            content_hash="pending",
        ),
    )
    tender.provenance.content_hash = tender.compute_content_hash()
    return tender


def gem_docs_to_tenders(
    docs: list[dict],
    *,
    source_id: str = "gem_browser",
    listing_url: str = "https://bidplus.gem.gov.in/all-bids",
    filter_relevant: bool = True,
) -> list[CanonicalTender]:
    """Convert raw GeM ``all-bids-data`` Solr docs into ``CanonicalTender`` records."""
    from scrapers.adapters.gem import is_allowed_gem_doc

    cfg = SourceConfig.from_dict({
        "id": source_id,
        "family": "gem",
        "name": "GeM BidPlus (Browser)",
        "base_url": "https://bidplus.gem.gov.in",
        "region": "Central / all-India",
        "crawl_delay": 3.5,
    })
    adapter = GemAdapter(cfg)
    try:
        tenders: list[CanonicalTender] = []
        seen: set[str] = set()
        for doc in docs:
            if filter_relevant and not is_allowed_gem_doc(doc):
                continue
            tender = adapter._doc_to_tender(doc)
            if tender is None:
                continue
            sid = tender.identity.source_tender_id
            if sid in seen:
                continue
            seen.add(sid)
            tender.provenance.source_listing_url = listing_url
            tender.provenance.parser_version = PARSER_VERSION
            tender.provenance.content_hash = tender.compute_content_hash()
            tenders.append(tender)
        return tenders
    finally:
        adapter.close()


def parse_gem_dom_cards(
    html: str,
    *,
    source_id: str = "gem_browser",
    base_url: str = "https://bidplus.gem.gov.in",
    listing_url: str = "https://bidplus.gem.gov.in/all-bids",
) -> list[CanonicalTender]:
    """Fallback DOM parser for rendered GeM ``/all-bids`` cards."""
    tree = HTMLParser(html)
    tenders: list[CanonicalTender] = []
    seen: set[str] = set()
    for card in tree.css("#bidCard .card, .card"):
        bid_link = card.css_first("a[href*='showbidDocument'], a[href*='showradocumentPdf'], a.bid_no_hover")
        if bid_link is None:
            continue
        bid_no = clean_text(bid_link.text(separator=" ", deep=True), max_len=120)
        href = (bid_link.attributes.get("href") or "").strip()
        if not bid_no or not href or bid_no in seen:
            continue
        seen.add(bid_no)

        text = clean_text(card.text(separator=" ", deep=True), max_len=2000) or ""
        item_m = re.search(r"Items?\s*:\s*(.+?)(?:\s+Quantity\s*:|\s+Department|\s+Start Date|$)", text, re.I)
        dept_m = re.search(r"Department(?:\s+Name\s+And\s+Address)?\s*:\s*(.+?)(?:\s+Start Date|\s+End Date|$)", text, re.I)
        start_m = re.search(r"Start Date\s*:\s*([0-9]{2}-[0-9]{2}-[0-9]{4}\s+[0-9]{1,2}:[0-9]{2}\s*(?:AM|PM))", text, re.I)
        end_m = re.search(r"End Date\s*:\s*([0-9]{2}-[0-9]{2}-[0-9]{4}\s+[0-9]{1,2}:[0-9]{2}\s*(?:AM|PM))", text, re.I)

        doc_url = urljoin(base_url, href)
        tenders.append(
            _build_tender(
                source_id=source_id,
                portal_url=base_url,
                listing_url=listing_url,
                source_tender_id=bid_no,
                tender_number=bid_no,
                title=clean_text(item_m.group(1), max_len=500) if item_m else bid_no,
                authority=clean_text(dept_m.group(1), max_len=300) if dept_m else None or "Government e-Marketplace (GeM)",
                published=_clean_cell_date(start_m.group(1)) if start_m else None,
                closing=_clean_cell_date(end_m.group(1)) if end_m else None,
                official_url=doc_url,
                documents=[TenderDocument(title="Bid document (official PDF)", type="nit", source_url=doc_url)],
            )
        )
    return tenders


def _extract_table_headers(table) -> list[str]:
    ths = table.css("thead th") or table.css("tr:first-child th")
    if ths:
        return [(clean_text(h.text(separator=" ", deep=True)) or "").lower() for h in ths]
    first_tr = table.css_first("tr")
    if first_tr is not None and "header" in (first_tr.attributes.get("class") or "").lower():
        return [(clean_text(c.text(separator=" ", deep=True)) or "").lower() for c in first_tr.css("td, th")]
    return []


def _is_header_only_table(table) -> list[str] | None:
    """Return header names if ``table`` is a 1-row Vue/Angular split header table."""
    trs = table.css("tr")
    if len(trs) != 1:
        return None
    headers = _extract_table_headers(table)
    joined = " ".join(headers)
    if headers and any(k in joined for k in ("tender title", "corrigendum title", "reference no")):
        return headers
    return None


def parse_gepnic_browser_tables(
    html: str,
    *,
    source_id: str,
    portal_url: str,
    listing_url: str,
    default_authority: str,
    state: str | None = None,
) -> list[CanonicalTender]:
    """Parse rendered GePNIC / CPPP / Vue tender tables from browser DOM."""
    tree = HTMLParser(html)
    tenders: list[CanonicalTender] = []
    seen: set[str] = set()

    # Check if split header+body tables (Vue/GePNIC #/ portals) exist.
    all_tables = tree.css("table")
    table_pairs: list[tuple[list[str], object]] = []
    i = 0
    while i < len(all_tables):
        hdr = _is_header_only_table(all_tables[i])
        if hdr is not None and i + 1 < len(all_tables):
            body_tbl = all_tables[i + 1]
            # Prefer Tender Title tables over Corrigendum-only tables first.
            table_pairs.append((hdr, body_tbl))
            i += 2
            continue
        i += 1

    # Put "tender title" tables before "corrigendum" tables so Latest Tenders fill first.
    table_pairs.sort(key=lambda pair: 0 if any("tender title" in h for h in pair[0]) else 1)

    if not table_pairs:
        preferred = tree.css("table#activeTenders") or all_tables
        table_pairs = [(_extract_table_headers(tbl), tbl) for tbl in preferred]

    for headers, table in table_pairs:
        # Skip corrigendum-only split tables when tender title tables are present.
        if any("corrigendum title" in h for h in headers) and any(
            any("tender title" in h for h in hdr) for hdr, _ in table_pairs
        ):
            continue

        idx_title = next((idx for idx, h in enumerate(headers) if "title" in h or "work" in h or "particular" in h), None)
        idx_ref = next((idx for idx, h in enumerate(headers) if "ref" in h or "tender id" in h or "nit" in h), None)
        idx_close = next((idx for idx, h in enumerate(headers) if "closing" in h or "submission" in h or re.search(r"\bend\b", h)), None)
        idx_open = next((idx for idx, h in enumerate(headers) if "opening" in h), None)
        idx_pub = next((idx for idx, h in enumerate(headers) if "publish" in h or "e-publish" in h), None)
        idx_org = next((idx for idx, h in enumerate(headers) if "organi" in h or "dept" in h or "department" in h), None)

        for tr in table.css("tr"):
            # Vue/GePNIC body rows use <th scope="row"> for the first cell and <td> for the rest!
            cells = tr.css("th, td")
            if len(cells) < 3:
                continue
            texts = [clean_text(c.text(separator=" ", deep=True), max_len=1000) or "" for c in cells]

            if table.attributes.get("id") == "activeTenders" and len(texts) >= 4 and idx_title is None:
                raw_title = _SERIAL_RE.sub("", texts[0])
                ref_no = texts[1] or None
                closing = _clean_cell_date(texts[2])
                opening = _clean_cell_date(texts[3])
                published = None
                org = None
            elif idx_title is not None and idx_title < len(texts):
                raw_title = _SERIAL_RE.sub("", texts[idx_title])
                ref_no = texts[idx_ref] if idx_ref is not None and idx_ref < len(texts) and texts[idx_ref] else None
                closing = _clean_cell_date(texts[idx_close]) if idx_close is not None and idx_close < len(texts) else None
                opening = _clean_cell_date(texts[idx_open]) if idx_open is not None and idx_open < len(texts) else None
                published = _clean_cell_date(texts[idx_pub]) if idx_pub is not None and idx_pub < len(texts) else None
                org = texts[idx_org] if idx_org is not None and idx_org < len(texts) and texts[idx_org] else None
            else:
                if not headers or len(texts) < 4:
                    continue
                offset = 1 if texts[0].rstrip(".").isdigit() else 0
                if len(texts) - offset < 3:
                    continue
                raw_title = _SERIAL_RE.sub("", texts[offset])
                ref_no = texts[offset + 1] or None
                closing = _clean_cell_date(texts[offset + 2])
                opening = _clean_cell_date(texts[offset + 3]) if len(texts) > offset + 3 else None
                published = None
                org = None

            title = clean_text(raw_title, max_len=500)
            if not title or title.lower() in {"tender title", "corrigendum title", "title", "sl.no", "s.no"}:
                continue

            link = tr.css_first("a[href]")
            href = (link.attributes.get("href") or "").strip() if link is not None else ""
            official_url = urljoin(portal_url, href) if href and not href.lower().startswith("javascript:") else listing_url

            key_raw = f"{title}|{ref_no or ''}"
            tid_m = re.search(r"(\d{4}_[A-Z0-9]+_\d+_\d+)", f"{title} {ref_no or ''}")
            source_tender_id = tid_m.group(1) if tid_m else f"hash:{hashlib.sha256(key_raw.encode()).hexdigest()[:16]}"
            if source_tender_id in seen:
                continue
            seen.add(source_tender_id)

            tenders.append(
                _build_tender(
                    source_id=source_id,
                    portal_url=portal_url,
                    listing_url=listing_url,
                    source_tender_id=source_tender_id,
                    tender_number=tid_m.group(1) if tid_m else None,
                    reference_number=ref_no,
                    title=title,
                    authority=org or default_authority,
                    state=state,
                    published=published,
                    closing=closing,
                    opening=opening,
                    official_url=official_url,
                )
            )
    return tenders


def _parse_gepnic_money(raw: str | None) -> float | None:
    if not raw or raw.strip().lower() in {"na", "n/a", "nil", "-"}:
        return None
    return parse_plain_number(raw) or parse_amount(raw)


def _parse_gepnic_int(raw: str | None) -> int | None:
    if not raw:
        return None
    m = re.search(r"\d+", raw.replace(",", ""))
    return int(m.group()) if m else None


def parse_gepnic_vue_detail(
    html: str,
    *,
    source_id: str,
    portal_url: str,
    listing_url: str,
    default_authority: str,
    state: str | None = None,
    fallback_title: str | None = None,
    fallback_ref: str | None = None,
    fallback_closing: datetime | None = None,
    fallback_opening: datetime | None = None,
) -> CanonicalTender | None:
    """Parse an expanded GePNIC Vue detail view into a full ``CanonicalTender``."""
    tree = HTMLParser(html)
    flat = clean_text(tree.text(separator=" ", deep=True), max_len=20000) or ""

    # Top header summary fields appear as "Label : Value" text before "Basic Details"
    m_org = re.search(r"Organisation Chain\s*:\s*(.+?)\s+Tender ID\s*:", flat)
    m_tid = re.search(r"Tender ID\s*:\s*([A-Za-z0-9_/-]+)", flat)
    m_ref = re.search(r"Tender Reference Number\s*:\s*(.+?)\s+Tender Title\s*:", flat)
    m_title = re.search(
        r"Tender Title\s*:\s*(.+?)(?:\s+Basic Details|\s+Payment Instruments|\s+Covers Information|$)",
        flat,
    )

    tender_id = m_tid.group(1).strip() if m_tid else None
    ref_no = clean_text(m_ref.group(1), max_len=200) if m_ref else fallback_ref
    title = clean_text(m_title.group(1), max_len=500) if m_title else fallback_title
    if not tender_id and not title:
        return None

    org_chain = m_org.group(1).strip() if m_org else ""
    authority = (
        clean_text(" › ".join(p.strip() for p in org_chain.split("||") if p.strip()), max_len=500)
        if org_chain
        else default_authority
    ) or default_authority

    # Expanded accordion tables store pairs [label, value, label2, value2, ...] per <tr>
    kv: dict[str, str] = {}
    documents: list[TenderDocument] = []
    seen_doc_titles: set[str] = set()

    for tbl in tree.css("table"):
        hdrs = _extract_table_headers(tbl)
        # NIT / Work Item document tables
        if hdrs and "document name" in " ".join(hdrs):
            idx_name = next((i for i, h in enumerate(hdrs) if "document name" in h), None)
            idx_desc = next((i for i, h in enumerate(hdrs) if "description" in h), None)
            idx_size = next((i for i, h in enumerate(hdrs) if "size" in h), None)
            idx_type = next((i for i, h in enumerate(hdrs) if "document type" in h), None)
            for tr in tbl.css("tr"):
                cells = tr.css("td")
                if not cells or idx_name is None or idx_name >= len(cells):
                    continue
                dname = clean_text(cells[idx_name].text(separator=" ", deep=True), max_len=200)
                if not dname or dname in seen_doc_titles:
                    continue
                seen_doc_titles.add(dname)
                ddesc = clean_text(cells[idx_desc].text(separator=" ", deep=True), max_len=200) if idx_desc is not None and idx_desc < len(cells) else None
                dtype_raw = (clean_text(cells[idx_type].text(separator=" ", deep=True)) or "").lower() if idx_type is not None and idx_type < len(cells) else ""
                fsize = None
                if idx_size is not None and idx_size < len(cells):
                    sm = re.search(r"([\d.]+)", cells[idx_size].text(separator=" ", deep=True))
                    if sm:
                        fsize = int(float(sm.group(1)) * 1024)
                dtype = "boq" if "boq" in dtype_raw or dname.lower().endswith(".xls") else "nit"
                full_title = f"{dname} ({ddesc})" if ddesc and ddesc.lower() not in dname.lower() else dname
                documents.append(
                    TenderDocument(
                        title=full_title,
                        type=dtype,
                        source_url=listing_url,
                        file_size=fsize,
                    )
                )
            continue

        for tr in tbl.css("tr"):
            vals = [clean_text(c.text(separator=" ", deep=True), max_len=1000) or "" for c in tr.css("th, td")]
            if len(vals) >= 2 and len(vals) % 2 == 0:
                for k_i in range(0, len(vals), 2):
                    lbl = vals[k_i].lower().strip(" :₹")
                    val = vals[k_i + 1].strip()
                    if lbl and val and lbl not in kv:
                        kv[lbl] = val

    # Fall back to header badge text if Tender Fee accordion was collapsed/absent
    if "tender fee in" not in kv and "tender fee in ₹" not in kv:
        fm = re.search(r"Total Fee in \*?\s*:\s*₹\s*([\d,]+(?:\.\d+)?)", flat)
        if fm:
            kv["tender fee in ₹"] = fm.group(1)

    est_val = _parse_gepnic_money(kv.get("tender value in ₹") or kv.get("tender value in") or kv.get("tender value"))
    emd_val = _parse_gepnic_money(kv.get("emd amount in ₹") or kv.get("emd amount in") or kv.get("emd amount"))
    fee_val = _parse_gepnic_money(kv.get("tender fee in ₹") or kv.get("tender fee in") or kv.get("tender fee"))

    published = _clean_cell_date(kv.get("published date"))
    sub_start = _clean_cell_date(kv.get("bid submission start date"))
    closing = _clean_cell_date(kv.get("bid submission end date")) or fallback_closing
    opening = _clean_cell_date(kv.get("bid opening date")) or fallback_opening
    pre_bid = _clean_cell_date(kv.get("pre bid meeting date"))

    raw_cat = kv.get("tender category", "").lower()
    ptype = "works" if "work" in raw_cat else ("goods" if "good" in raw_cat else ("services" if "service" in raw_cat else "unknown"))
    raw_ttype = kv.get("tender type", "").lower()
    ttype = "open" if "open" in raw_ttype else ("limited" if "limit" in raw_ttype else None)

    key_raw = f"{title}|{ref_no or ''}"
    source_tender_id = tender_id or f"hash:{hashlib.sha256(key_raw.encode()).hexdigest()[:16]}"

    return _build_tender(
        source_id=source_id,
        portal_url=portal_url,
        listing_url=listing_url,
        source_tender_id=source_tender_id,
        tender_number=tender_id,
        reference_number=ref_no,
        title=title or tender_id or "Untitled tender",
        description=clean_text(kv.get("work description"), max_len=2000),
        category=clean_text(kv.get("product category") or kv.get("tender category"), max_len=200),
        procurement_type=ptype,
        tender_type=ttype,
        authority=authority,
        state=state,
        city=clean_text(kv.get("location"), max_len=120),
        pincode=clean_text(kv.get("pincode"), max_len=20),
        estimated_value=est_val,
        emd_amount=emd_val,
        tender_fee=fee_val,
        published=published,
        submission_start=sub_start,
        closing=closing,
        opening=opening,
        pre_bid_meeting=pre_bid,
        period_of_work_days=_parse_gepnic_int(kv.get("period of work(days)") or kv.get("period of work")),
        bid_validity_days=_parse_gepnic_int(kv.get("bid validity(days)") or kv.get("bid validity")),
        official_url=portal_url,
        documents=documents,
    )


def parse_bee_browser_table(
    html: str,
    *,
    source_id: str = "bee_browser",
    listing_url: str = "https://www.beeindia.gov.in/show_tenders.php?lang=1&level=0&ls_id=206&lid=12",
) -> list[CanonicalTender]:
    """Parse BEE ``show_tenders.php`` table rows."""
    tree = HTMLParser(html)
    tenders: list[CanonicalTender] = []
    for tbl in tree.css("table"):
        headers = _extract_table_headers(tbl)
        if not any("bid-submission" in h or "title" in h for h in headers):
            continue
        for tr in tbl.css("tr"):
            tds = tr.css("td")
            if len(tds) < 5:
                continue
            title = clean_text(tds[1].text(separator=" ", deep=True), max_len=500)
            if not title:
                continue
            published = _clean_cell_date(tds[2].text(separator=" ", deep=True))
            closing = _clean_cell_date(tds[3].text(separator=" ", deep=True))
            opening = _clean_cell_date(tds[4].text(separator=" ", deep=True))
            icon = tr.css_first("[data-t_id]")
            t_id = icon.attributes.get("data-t_id") if icon is not None else None
            sid = f"bee-{t_id}" if t_id else f"hash:{hashlib.sha256(title.encode()).hexdigest()[:16]}"
            tenders.append(
                _build_tender(
                    source_id=source_id,
                    portal_url="https://www.beeindia.gov.in",
                    listing_url=listing_url,
                    source_tender_id=sid,
                    title=title,
                    authority="Bureau of Energy Efficiency (BEE)",
                    published=published,
                    closing=closing,
                    opening=opening,
                    official_url=listing_url,
                )
            )
    return tenders


def parse_niti_browser_table(
    html: str,
    *,
    source_id: str = "niti_browser",
    listing_url: str = "https://www.niti.gov.in/archive-tender",
) -> list[CanonicalTender]:
    """Parse NITI Aayog tender archive table (S. No. | Title | Start Date | End Date | Document)."""
    tree = HTMLParser(html)
    tenders: list[CanonicalTender] = []
    for tbl in tree.css("table"):
        headers = _extract_table_headers(tbl)
        if not any("title" in h for h in headers):
            continue
        for tr in tbl.css("tr"):
            tds = tr.css("td")
            if len(tds) < 5:
                continue
            title = clean_text(tds[1].text(separator=" ", deep=True), max_len=500)
            if not title:
                continue
            published = _clean_cell_date(tds[2].text(separator=" ", deep=True))
            closing = _clean_cell_date(tds[3].text(separator=" ", deep=True))
            link = tds[4].css_first("a[href]")
            href = (link.attributes.get("href") or "").strip() if link is not None else ""
            doc_url = urljoin(listing_url, href) if href else listing_url
            docs = [TenderDocument(title=title, type="nit", source_url=doc_url)] if href else []
            sid = urlparse(doc_url).path.rstrip("/").rsplit("/", 1)[-1].removesuffix(".pdf") if href else f"hash:{hashlib.sha256(title.encode()).hexdigest()[:16]}"
            tenders.append(
                _build_tender(
                    source_id=source_id,
                    portal_url="https://www.niti.gov.in",
                    listing_url=listing_url,
                    source_tender_id=sid,
                    title=title,
                    authority="NITI Aayog",
                    published=published,
                    closing=closing,
                    official_url=doc_url,
                    documents=docs,
                )
            )
    return tenders


def parse_ndma_browser_table(
    html: str,
    *,
    source_id: str = "ndma_browser",
    listing_url: str = "https://ndma.gov.in/en/tender-archive",
) -> list[CanonicalTender]:
    """Parse NDMA Tender Archive table (Tender Details | Issue Date | Last Date | Tender Document)."""
    tree = HTMLParser(html)
    tenders: list[CanonicalTender] = []
    for tbl in tree.css("table.views-table, table"):
        headers = _extract_table_headers(tbl)
        if not any("tender details" in h or "issue date" in h for h in headers):
            continue
        for tr in tbl.css("tr"):
            tds = tr.css("td")
            if len(tds) < 4:
                continue
            title = clean_text(tds[0].text(separator=" ", deep=True), max_len=500)
            if not title:
                continue
            published = _clean_cell_date(tds[1].text(separator=" ", deep=True))
            closing = _clean_cell_date(tds[2].text(separator=" ", deep=True))
            link = tds[3].css_first("a[href]")
            href = (link.attributes.get("href") or "").strip() if link is not None else ""
            doc_url = urljoin(listing_url, href) if href else listing_url
            docs = [TenderDocument(title=title, type="nit", source_url=doc_url)] if href else []
            sid = urlparse(doc_url).path.rstrip("/").rsplit("/", 1)[-1].removesuffix(".pdf") if href else f"hash:{hashlib.sha256(title.encode()).hexdigest()[:16]}"
            tenders.append(
                _build_tender(
                    source_id=source_id,
                    portal_url="https://ndma.gov.in",
                    listing_url=listing_url,
                    source_tender_id=sid,
                    title=title,
                    authority="National Disaster Management Authority (NDMA)",
                    published=published,
                    closing=closing,
                    official_url=doc_url,
                    documents=docs,
                )
            )
    return tenders


def parse_cgwb_browser_table(
    html: str,
    *,
    source_id: str = "cgwb_browser",
    listing_url: str = "https://cgwb.gov.in/en/tenders",
) -> list[CanonicalTender]:
    """Parse CGWB Drupal Views tender table (Title | State | Nodal Centre | Est. Cost | PDF)."""
    tree = HTMLParser(html)
    tenders: list[CanonicalTender] = []
    for tbl in tree.css("table"):
        for tr in tbl.css("tbody tr, tr"):
            tds = tr.css("td")
            if len(tds) < 5:
                continue
            title = clean_text(tds[0].text(separator=" ", deep=True), max_len=500)
            if not title:
                continue
            state = clean_text(tds[1].text(separator=" ", deep=True), max_len=100) or None
            nodal = clean_text(tds[2].text(separator=" ", deep=True), max_len=200) or None
            est_val = parse_plain_number(tds[3].text(separator=" ", deep=True))
            link = tds[4].css_first("a[href]")
            href = (link.attributes.get("href") or "").strip() if link is not None else ""
            doc_url = urljoin(listing_url, href) if href else listing_url
            docs = [TenderDocument(title=title, type="nit", source_url=doc_url)] if href else []
            sid = urlparse(doc_url).path.rstrip("/").rsplit("/", 1)[-1].removesuffix(".pdf") if href else f"hash:{hashlib.sha256(title.encode()).hexdigest()[:16]}"
            tenders.append(
                _build_tender(
                    source_id=source_id,
                    portal_url="https://cgwb.gov.in",
                    listing_url=listing_url,
                    source_tender_id=sid,
                    title=title,
                    authority="Central Ground Water Board (CGWB)",
                    state=state,
                    department=nodal,
                    estimated_value=est_val,
                    official_url=doc_url,
                    documents=docs,
                )
            )
    return tenders


EHM_GEM_KEYWORDS: tuple[str, ...] = (
    "environment",
    "sustainability",
    "climate",
    "water",
    "GIS",
    "hydrogeological",
    "survey",
    "consultancy",
    "urban planning",
    "ESG",
)


async def _fetch_gem_browser_concurrent(
    *,
    limit: int,
    user_data_dir: Path,
    headless: bool,
    known_ids: set[str] | None = None,
    tab_concurrency: int = 3,
) -> list[CanonicalTender]:
    """Fetch ongoing GeM bids + EHM keywords concurrently across 3 headless Playwright tabs."""
    from playwright.async_api import async_playwright

    listing_url = "https://bidplus.gem.gov.in/all-bids"
    profile_path = Path(user_data_dir)
    profile_path.mkdir(parents=True, exist_ok=True)
    stealth_ua = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    )
    launch_args = (
        ["--headless=new", "--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-gpu"]
        if headless
        else ["--start-minimized"]
    )
    captured_docs: list[dict] = []
    seen_bids: set[str] = set()
    allow_prompt = not headless

    def _add_docs(items: list[dict]) -> None:
        from scrapers.adapters.gem import is_allowed_gem_doc

        for item in items:
            if not is_allowed_gem_doc(item):
                continue
            bid = str(item.get("b_bid_number") or item.get("b_id") or "")
            if bid and bid in seen_bids:
                continue
            if bid:
                seen_bids.add(bid)
            captured_docs.append(item)

    async with async_playwright() as p:
        context = await p.chromium.launch_persistent_context(
            user_data_dir=str(profile_path),
            channel="chrome",
            headless=headless,
            user_agent=stealth_ua,
            locale="en-IN",
            timezone_id="Asia/Kolkata",
            viewport={"width": 1366, "height": 900},
            args=launch_args,
        )
        if headless:
            await context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined});")

        page0 = await context.new_page()

        def on_response(response) -> None:
            if "all-bids-data" not in response.url or response.status != 200:
                return

            async def _read_resp() -> None:
                try:
                    body = json.loads(await response.text())
                    docs = ((body.get("response") or {}).get("response")) or {}
                    _add_docs(docs.get("docs") or [])
                except Exception:  # noqa: BLE001
                    return

            asyncio.create_task(_read_resp())

        page0.on("response", on_response)
        extra_tabs: list[Any] = []
        try:
            await page0.goto(listing_url, wait_until="domcontentloaded", timeout=45000)
            await page0.wait_for_timeout(2500)

            deadline = time.monotonic() + 12.0
            while time.monotonic() < deadline:
                card_cnt = await page0.locator("#bidCard .card, a[href*='showbidDocument']").count()
                if captured_docs or card_cnt > 0:
                    break
                await asyncio.sleep(0.8)

            html = await page0.content()
            if _needs_human(html):
                if not allow_prompt:
                    raise RuntimeError(
                        "CAPTCHA or verification challenge encountered on GeM in headless mode; re-run manually with --headed."
                    )
                print("[action needed] Complete GeM verification in Chrome, then press Enter...", flush=True)
                input()
                html = await page0.content()

            csrf_m = re.search(r"csrf_bd_gem_nk[\"'=\s:]+([0-9a-f]{32})", html, re.I)
            token = csrf_m.group(1) if csrf_m else await page0.evaluate(
                """() => (window.csrf_bd_gem_nk || (document.cookie.match(/csrf_gem_cookie=([0-9a-f]{32})/i) || [])[1] || '')"""
            )

            if token:
                # Create up to 3 concurrent tabs sharing the persistent authenticated context
                tabs = [page0]
                for _ in range(max(0, tab_concurrency - 1)):
                    tp = await context.new_page()
                    await tp.goto(listing_url, wait_until="domcontentloaded", timeout=35000)
                    extra_tabs.append(tp)
                    tabs.append(tp)

                sem = asyncio.Semaphore(len(tabs))
                tab_pool: asyncio.Queue[Any] = asyncio.Queue()
                for tp in tabs:
                    tab_pool.put_nowait(tp)

                async def _query_gem_tab(search_bid: str, max_pages: int, start_page: int = 1, by_type: str = "service") -> list[dict]:
                    async with sem:
                        tp = await tab_pool.get()
                        try:
                            return await tp.evaluate(
                                """async ({ token, searchBid, maxPages, startPage, byType }) => {
                                    const out = [];
                                    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                                    for (let p = startPage; p <= maxPages; p++) {
                                        try {
                                            const payload = JSON.stringify({
                                                page: p,
                                                param: { searchBid, searchType: "fullText" },
                                                filter: {
                                                    bidStatusType: "ongoing_bids",
                                                    byType: byType || "service",
                                                    highBidValue: "",
                                                    byEndDate: { from: "", to: "" },
                                                    sort: "Bid-Start-Date-Latest"
                                                }
                                            });
                                            const res = await fetch("/all-bids-data", {
                                                method: "POST",
                                                credentials: "include",
                                                headers: {
                                                    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                                                    "X-Requested-With": "XMLHttpRequest"
                                                },
                                                body: new URLSearchParams({ payload, csrf_bd_gem_nk: token })
                                            });
                                            if (!res.ok) break;
                                            const body = await res.json();
                                            const docs = (body?.response?.response?.docs) || [];
                                            if (!docs.length) break;
                                            out.push(...docs);
                                            if (docs.length < 10) break;
                                        } catch (e) {
                                            break;
                                        }
                                        await sleep(250);
                                    }
                                    return out;
                                }""",
                                {
                                    "token": token,
                                    "searchBid": search_bid,
                                    "maxPages": max_pages,
                                    "startPage": start_page,
                                    "byType": by_type,
                                },
                            )
                        finally:
                            tab_pool.put_nowait(tp)

                # Run targeted EHM keyword queries across Service, BOQ & Custom types concurrently
                kw_batches = await asyncio.gather(
                    *(_query_gem_tab(kw, 2, 1, "all") for kw in EHM_GEM_KEYWORDS)
                )
                for batch in kw_batches:
                    _add_docs(batch or [])

                # Adaptive step-down for latest Service, BOQ, and Product Custom bids (skipping standard commodity/RC)
                remaining = max(0, limit - len(captured_docs))
                if remaining > 0:
                    start_pg = 1
                    end_pg = min(200, start_pg + ((remaining + 9) // 10))
                    page_ranges: list[tuple[int, int]] = []
                    cur_pg = start_pg
                    step_sizes = [max(1, sz // 10) for sz in ADAPTIVE_BATCH_SIZES]
                    step_idx = 0
                    while cur_pg <= end_pg:
                        span = step_sizes[min(step_idx, len(step_sizes) - 1)]
                        hi = min(end_pg, cur_pg + span - 1)
                        page_ranges.append((cur_pg, hi))
                        cur_pg = hi + 1
                        step_idx += 1

                    gen_tasks = [
                        _query_gem_tab("", hi, lo, bt)
                        for bt in ("service", "boq", "custom")
                        for lo, hi in page_ranges
                    ]
                    gen_batches = await asyncio.gather(*gen_tasks)
                    for batch in gen_batches:
                        tenders_chunk = gem_docs_to_tenders(batch or [], source_id="gem_browser", listing_url=listing_url)
                        kept, stopped = apply_early_stop(
                            tenders_chunk,
                            known_ids=known_ids,
                            max_items=limit,
                        )
                        if kept:
                            for td in kept:
                                if len(captured_docs) >= limit:
                                    break
                            _add_docs(batch or [])
                        if stopped:
                            break

            if captured_docs:
                tenders_all = gem_docs_to_tenders(captured_docs, source_id="gem_browser", listing_url=listing_url)
                if known_ids:
                    fresh, _ = apply_early_stop(tenders_all, known_ids=known_ids, max_items=limit)
                    return fresh if fresh else tenders_all[:limit]
                return tenders_all[:limit]

            dom_tenders = parse_gem_dom_cards(await page0.content(), source_id="gem_browser", listing_url=listing_url)
            return dom_tenders[:limit]
        finally:
            for tp in extra_tabs:
                await tp.close()
            await page0.close()
            await context.close()


def _fetch_gem_browser(context, *, limit: int, allow_prompt: bool = False) -> list[CanonicalTender]:
    """Fetch ongoing GeM bids + EHM targeted keyword searches via in-session XHR (~0.3s pacing)."""
    listing_url = "https://bidplus.gem.gov.in/all-bids"
    captured_docs: list[dict] = []
    seen_bids: set[str] = set()
    page = context.new_page()

    def _add_docs(items: list[dict]) -> None:
        from scrapers.adapters.gem import is_allowed_gem_doc

        for item in items:
            if not is_allowed_gem_doc(item):
                continue
            bid = str(item.get("b_bid_number") or item.get("b_id") or "")
            if bid and bid in seen_bids:
                continue
            if bid:
                seen_bids.add(bid)
            captured_docs.append(item)

    def on_response(response) -> None:
        if "all-bids-data" not in response.url or response.status != 200:
            return
        try:
            body = json.loads(response.text())
        except Exception:  # noqa: BLE001
            return
        docs = ((body.get("response") or {}).get("response")) or {}
        _add_docs(docs.get("docs") or [])

    page.on("response", on_response)
    try:
        page.goto(listing_url, wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(2500)

        def is_ready() -> bool:
            if captured_docs:
                return True
            return page.locator("#bidCard .card, a[href*='showbidDocument']").count() > 0

        _wait_for_human_if_needed(page, is_ready, timeout_s=12.0, allow_prompt=allow_prompt)

        html = page.content()
        csrf_m = re.search(r"csrf_bd_gem_nk[\"'=\s:]+([0-9a-f]{32})", html, re.I)
        token = csrf_m.group(1) if csrf_m else page.evaluate(
            """() => (window.csrf_bd_gem_nk || (document.cookie.match(/csrf_gem_cookie=([0-9a-f]{32})/i) || [])[1] || '')"""
        )

        if token:
            # 1) Targeted EHM Consultancy keyword queries first (2 pages per keyword)
            kw_docs: list[dict] = page.evaluate(
                """async ({ token, keywords }) => {
                    const out = [];
                    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                    for (const kw of keywords) {
                        for (let p = 1; p <= 2; p++) {
                            try {
                                const payload = JSON.stringify({
                                    page: p,
                                    param: { searchBid: kw, searchType: "fullText" },
                                    filter: {
                                        bidStatusType: "ongoing_bids",
                                        byType: "service",
                                        highBidValue: "",
                                        byEndDate: { from: "", to: "" },
                                        sort: "Bid-Start-Date-Latest"
                                    }
                                });
                                const res = await fetch("/all-bids-data", {
                                    method: "POST",
                                    credentials: "include",
                                    headers: {
                                        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                                        "X-Requested-With": "XMLHttpRequest"
                                    },
                                    body: new URLSearchParams({ payload, csrf_bd_gem_nk: token })
                                });
                                if (!res.ok) break;
                                const body = await res.json();
                                const docs = (body?.response?.response?.docs) || [];
                                if (!docs.length) break;
                                out.push(...docs);
                                if (docs.length < 10) break;
                            } catch (e) {
                                break;
                            }
                            await sleep(300);
                        }
                    }
                    return out;
                }""",
                {"token": token, "keywords": list(EHM_GEM_KEYWORDS)},
            )
            _add_docs(kw_docs or [])

            # 2) Broad latest bids (pages 1..max_pages) at 0.3s pacing up to limit
            remaining = max(0, limit - len(captured_docs))
            if remaining > 0:
                max_pages = min(50, (remaining + 9) // 10 + 1)
                general_docs: list[dict] = page.evaluate(
                    """async ({ token, maxPages, startPage }) => {
                        const out = [];
                        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                        for (let p = startPage; p <= maxPages; p++) {
                            try {
                                const payload = JSON.stringify({
                                    page: p,
                                    param: { searchBid: "", searchType: "fullText" },
                                    filter: {
                                        bidStatusType: "ongoing_bids",
                                        byType: "service",
                                        highBidValue: "",
                                        byEndDate: { from: "", to: "" },
                                        sort: "Bid-Start-Date-Latest"
                                    }
                                });
                                const res = await fetch("/all-bids-data", {
                                    method: "POST",
                                    credentials: "include",
                                    headers: {
                                        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                                        "X-Requested-With": "XMLHttpRequest"
                                    },
                                    body: new URLSearchParams({ payload, csrf_bd_gem_nk: token })
                                });
                                if (!res.ok) break;
                                const body = await res.json();
                                const docs = (body?.response?.response?.docs) || [];
                                if (!docs.length) break;
                                out.push(...docs);
                                if (docs.length < 10) break;
                            } catch (e) {
                                break;
                            }
                            await sleep(300);
                        }
                        return out;
                    }""",
                    {"token": token, "maxPages": max_pages, "startPage": 2 if captured_docs else 1},
                )
                _add_docs(general_docs or [])

        if captured_docs:
            return gem_docs_to_tenders(captured_docs, source_id="gem_browser", listing_url=listing_url)[:limit]
        return parse_gem_dom_cards(page.content(), source_id="gem_browser", listing_url=listing_url)[:limit]
    finally:
        page.close()


def _fetch_dom_browser(
    context,
    *,
    urls: list[str],
    parser_fn: Callable[[str, str], list[CanonicalTender]],
    limit: int,
    allow_prompt: bool = False,
) -> list[CanonicalTender]:
    page = context.new_page()
    collected: list[CanonicalTender] = []
    seen: set[str] = set()
    try:
        for url in urls:
            if len(collected) >= limit:
                break
            page.goto(url, wait_until="domcontentloaded", timeout=45000)
            time.sleep(4.0)

            _wait_for_human_if_needed(
                page,
                lambda u=url: len(parser_fn(page.content(), page.url or u)) > 0,
                timeout_s=10.0,
                allow_prompt=allow_prompt,
            )
            for p_idx in range(5):
                rows = parser_fn(page.content(), page.url or url)
                for t in rows:
                    if t.canonical_id not in seen:
                        seen.add(t.canonical_id)
                        collected.append(t)
                        if len(collected) >= limit:
                            break
                if len(collected) >= limit or p_idx >= 4:
                    break
                nxt = page.locator("li.pager__item--next a[href], a[rel='next'], ul.pagination a.next").first
                if nxt.count() == 0 or not nxt.is_visible():
                    break
                time.sleep(3.5)
                nxt.click()
                time.sleep(3.5)
        return collected
    finally:
        page.close()


def _fetch_gepnic_vue_with_details(
    context,
    *,
    source_id: str,
    urls: list[str],
    default_authority: str,
    state: str | None,
    limit: int,
    allow_prompt: bool = False,
) -> list[CanonicalTender]:
    """Visit GePNIC Vue ``#/`` listing, click each row for system Tender ID + financials + docs."""
    page = context.new_page()
    collected: list[CanonicalTender] = []
    seen_ids: set[str] = set()
    try:
        for url in urls:
            if len(collected) >= limit:
                break
            page.goto(url, wait_until="domcontentloaded", timeout=45000)
            time.sleep(4.0)

            _wait_for_human_if_needed(
                page,
                lambda u=url: len(
                    parse_gepnic_browser_tables(
                        page.content(),
                        source_id=source_id,
                        portal_url=u,
                        listing_url=u,
                        default_authority=default_authority,
                        state=state,
                    )
                ) > 0,
                timeout_s=10.0,
                allow_prompt=allow_prompt,
            )

            listing_rows = parse_gepnic_browser_tables(
                page.content(),
                source_id=source_id,
                portal_url=url,
                listing_url=url,
                default_authority=default_authority,
                state=state,
            )
            if not listing_rows:
                continue

            for idx, stub in enumerate(listing_rows):
                if len(collected) >= limit:
                    break
                target_title = (stub.procurement.title or "").strip()
                prefix = target_title[:45]
                enriched: CanonicalTender | None = None

                try:
                    # Locate matching row by title prefix (marquee animates continuously).
                    clicked = False
                    body_rows = page.locator("table").nth(1).locator("tbody tr") if page.locator("table").count() >= 2 else page.locator("table tbody tr")
                    row_count = body_rows.count()
                    for r_i in range(row_count):
                        cell0 = body_rows.nth(r_i).locator("th, td").first
                        txt = (cell0.inner_text() or "").strip()
                        if prefix and txt.startswith(prefix):
                            cell0.evaluate("el => el.click()")
                            clicked = True
                            break
                    if not clicked and idx < row_count:
                        body_rows.nth(idx).locator("th, td").first.evaluate("el => el.click()")
                        clicked = True

                    if clicked:
                        time.sleep(2.5)
                        _wait_for_human_if_needed(
                            page,
                            lambda: "tender id" in page.content().lower() or "tender reference number" in page.content().lower(),
                            timeout_s=8.0,
                            allow_prompt=allow_prompt,
                        )
                        exp = page.locator("button:has-text('Expand All')").first
                        if exp.count() > 0:
                            exp.evaluate("el => el.click()")
                            time.sleep(1.5)
                        enriched = parse_gepnic_vue_detail(
                            page.content(),
                            source_id=source_id,
                            portal_url=url,
                            listing_url=page.url or url,
                            default_authority=default_authority,
                            state=state,
                            fallback_title=stub.procurement.title,
                            fallback_ref=stub.identity.reference_number,
                            fallback_closing=stub.dates.bid_submission_end,
                            fallback_opening=stub.dates.bid_opening_at,
                        )
                        back_btn = page.locator("button:has-text('Back To Home')").first
                        if back_btn.count() > 0:
                            back_btn.evaluate("el => el.click()")
                            time.sleep(2.5)
                        else:
                            page.goto(url, wait_until="domcontentloaded", timeout=35000)
                            time.sleep(3.5)
                except Exception as exc:  # noqa: BLE001 - fall back to listing row cleanly
                    log.info("%s detail click failed for %r: %s", source_id, prefix, exc)

                rec = enriched or stub
                if rec.canonical_id not in seen_ids:
                    seen_ids.add(rec.canonical_id)
                    collected.append(rec)
        return collected
    finally:
        page.close()


def run_browser_fetch(
    source_id: str,
    *,
    limit: int = 10,
    user_data_dir: Path = Path("data/browser-profile"),
    headless: bool = True,
    known_ids: set[str] | None = None,
) -> list[CanonicalTender]:
    """Run one browser-session fetch for a Group 4 portal (silent headless by default)."""
    if source_id not in BROWSER_SOURCES:
        raise ValueError(f"Unknown browser source {source_id!r}. Choose from: {', '.join(BROWSER_SOURCES)}")

    if source_id == "gem_browser":
        return asyncio.run(
            _fetch_gem_browser_concurrent(
                limit=limit,
                user_data_dir=user_data_dir,
                headless=headless,
                known_ids=known_ids,
                tab_concurrency=3,
            )
        )

    from playwright.sync_api import sync_playwright

    profile_path = Path(user_data_dir)
    profile_path.mkdir(parents=True, exist_ok=True)
    stealth_ua = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    )
    launch_args = (
        ["--headless=new", "--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-gpu"]
        if headless
        else ["--start-minimized"]
    )
    with sync_playwright() as p:
        context = p.chromium.launch_persistent_context(
            user_data_dir=str(profile_path),
            channel="chrome",
            headless=headless,
            user_agent=stealth_ua,
            locale="en-IN",
            timezone_id="Asia/Kolkata",
            viewport={"width": 1366, "height": 900},
            args=launch_args,
        )
        if headless:
            context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined});")
        allow_prompt = not headless
        try:
            if source_id == "gem_browser":
                return _fetch_gem_browser(context, limit=limit, allow_prompt=allow_prompt)
            if source_id == "up_browser":
                return _fetch_gepnic_vue_with_details(
                    context,
                    source_id="up_browser",
                    urls=["https://etender.up.nic.in/#/"],
                    default_authority="Uttar Pradesh eProcurement (GePNIC)",
                    state="Uttar Pradesh",
                    limit=limit,
                    allow_prompt=allow_prompt,
                )
            if source_id == "central_browser":
                return _fetch_gepnic_vue_with_details(
                    context,
                    source_id="central_browser",
                    urls=["https://etenders.gov.in/#/", "https://eprocure.gov.in/cppp/"],
                    default_authority="Central Public Procurement Portal (CPPP)",
                    state=None,
                    limit=limit,
                    allow_prompt=allow_prompt,
                )
            if source_id == "defproc_browser":
                return _fetch_gepnic_vue_with_details(
                    context,
                    source_id="defproc_browser",
                    urls=["https://defproc.gov.in/"],
                    default_authority="Defence Procurement Portal (DefProc)",
                    state=None,
                    limit=limit,
                    allow_prompt=allow_prompt,
                )
            if source_id == "bee_browser":
                return _fetch_dom_browser(
                    context,
                    urls=["https://www.beeindia.gov.in/show_content.php?lang=1&level=0&ls_id=206&lid=12"],
                    parser_fn=lambda html, url: parse_bee_browser_table(html, source_id="bee_browser", listing_url=url),
                    limit=limit,
                    allow_prompt=allow_prompt,
                )
            if source_id == "niti_browser":
                return _fetch_dom_browser(
                    context,
                    urls=["https://www.niti.gov.in/archive-tender"],
                    parser_fn=lambda html, url: parse_niti_browser_table(html, source_id="niti_browser", listing_url=url),
                    limit=limit,
                    allow_prompt=allow_prompt,
                )
            if source_id == "ndma_browser":
                return _fetch_dom_browser(
                    context,
                    urls=["https://ndma.gov.in/en/tender-archive"],
                    parser_fn=lambda html, url: parse_ndma_browser_table(html, source_id="ndma_browser", listing_url=url),
                    limit=limit,
                    allow_prompt=allow_prompt,
                )
            return _fetch_dom_browser(
                context,
                urls=["https://cgwb.gov.in/en/tenders"],
                parser_fn=lambda html, url: parse_cgwb_browser_table(html, source_id="cgwb_browser", listing_url=url),
                limit=limit,
                allow_prompt=allow_prompt,
            )
        finally:
            context.close()
