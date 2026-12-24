"""3-Way Instant Live Tender Fetch & NIT/REOI PDF Creator.

Supports:
  Mode A: Fetch by patterned Tender ID (^GEM/, ^\\d{4}_CPPP_, ^WB- / ^P\\d{6} / ^OP\\d{6,})
  Mode B: Fetch by Official Portal URL (GeM, CPPP, World Bank, ADB, AFD, SIDBI, PSU/State pages, or direct PDF)
  Mode C: Create & extract full searchable tender directly from an uploaded NIT / REOI PDF
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import re
import socket
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from scrapers.adapters.gem import GemAdapter
from scrapers.adapters.worldbank import API_BASE as WB_API_BASE
from scrapers.adapters.worldbank import parse_worldbank_notices
from scrapers.briefing import classify_ehm_category
from scrapers.core.dates import IST, parse_datetime
from scrapers.core.models import (
    CanonicalTender,
    DateInfo,
    EligibilityInfo,
    FinancialInfo,
    GeographyInfo,
    OrganizationInfo,
    ProcurementInfo,
    ProvenanceInfo,
    TenderDocument,
    TenderIdentity,
    canonical_id_for,
)
from scrapers.core.parsers.documents import save_extracted_pages
from scrapers.core.registry import SourceConfig
from scrapers.core.store import TenderStore
from scrapers.core.textutil import clean_text
from scrapers.pdf_extractor import (
    classify_document_category,
    extract_criteria_from_text,
    extract_pdf_pages,
)
from services.tender_index import TenderIndexStore, apply_emd_value_fallback

log = logging.getLogger("opentender.live_fetch")

_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")
_GEM_ID_RE = re.compile(r"^GEM/\d{4}/[BR]/\d+$", re.I)
_CPPP_ID_RE = re.compile(r"^\d{4}_[A-Z0-9]+_\d+(?:_\d+)?$", re.I)
_WB_ID_RE = re.compile(r"^(?:WB[-_]|OP\d{5,}|P\d{6})$", re.I)

_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _validate_public_http_url(raw_url: str) -> str:
    url = raw_url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Provide a valid http:// or https:// official portal URL.")
    host = (parsed.hostname or "").strip().lower()
    if not host or host in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("Private or localhost URLs are not permitted for live fetch.")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            raise ValueError("Private network IP addresses are not permitted.")
    except ValueError as exc:
        if "not permitted" in str(exc):
            raise
        # Resolve DNS to guard against private-IP SSRF
        try:
            for _, _, _, _, sockaddr in socket.getaddrinfo(host, None):
                resolved = ipaddress.ip_address(sockaddr[0])
                if resolved.is_private or resolved.is_loopback or resolved.is_link_local:
                    raise ValueError("Target hostname resolves to a restricted private IP.")
        except socket.gaierror as gerr:
            raise ValueError(f"Could not resolve hostname '{host}': {gerr}") from gerr
    return url


def _store(data_dir: Path) -> TenderStore:
    return TenderStore(data_dir)


def _canonical_to_index_row(
    rec: CanonicalTender,
    *,
    local_docs: list[dict[str, Any]] | None = None,
    evidence_chunks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    closing = rec.dates.bid_submission_end
    now = datetime.now(tz=IST)
    status = rec.status
    if status == "active" and closing is not None and closing < now:
        status = "closed"

    extracted_elig = rec.eligibility.model_dump(mode="json")
    has_elig = any(extracted_elig.values())
    docs_list = local_docs if local_docs is not None else [d.model_dump(mode="json") for d in rec.documents]
    for dd in docs_list:
        dd.setdefault("category", classify_document_category(dd.get("title") or "", dd.get("type"), dd.get("source_url") or ""))

    row: dict[str, Any] = {
        "id": rec.canonical_id,
        "title": rec.procurement.title,
        "description": rec.procurement.description,
        "authority": rec.organization.authority,
        "state": rec.geography.state or "All India",
        "city": rec.geography.city,
        "category": rec.procurement.category,
        "ehm_category": classify_ehm_category(
            title=rec.procurement.title,
            category=rec.procurement.category,
            description=rec.procurement.description,
            authority=rec.organization.authority,
            source=rec.identity.source,
        ),
        "type": rec.procurement.procurement_type or "services",
        "value": rec.financial.estimated_value,
        "emd": rec.financial.emd_amount,
        "fee": rec.financial.tender_fee,
        "published_at": rec.dates.published_at.isoformat() if rec.dates.published_at else None,
        "closing_at": closing.isoformat() if closing else None,
        "pre_bid_meeting_at": rec.dates.pre_bid_meeting_at.isoformat() if rec.dates.pre_bid_meeting_at else None,
        "opening_at": rec.dates.bid_opening_at.isoformat() if rec.dates.bid_opening_at else None,
        "status": status,
        "source": rec.identity.source,
        "portal": rec.identity.source_portal,
        "ref": rec.identity.reference_number,
        "tender_number": rec.identity.tender_number or rec.identity.source_tender_id,
        "url": rec.provenance.official_source_url,
        "first_seen_at": rec.provenance.first_seen_at.isoformat(),
        "last_seen_at": rec.provenance.last_seen_at.isoformat(),
        "documents": docs_list,
        "evidence_chunks": evidence_chunks or [],
        "extracted_eligibility": extracted_elig if has_elig else None,
        "corrigenda_count": len(rec.corrigenda),
        "changes": [],
        "award": None,
        "ai": {"summary": None, "eligibility": None, "risk": None},
    }
    return apply_emd_value_fallback(row)


def _persist_tender(
    rec: CanonicalTender,
    *,
    root: Path,
    data_dir: Path,
    index_store: TenderIndexStore,
    local_docs: list[dict[str, Any]] | None = None,
    evidence_chunks: list[dict[str, Any]] | None = None,
    pdf_text: str = "",
) -> dict[str, Any]:
    store = _store(data_dir)
    store.upsert(rec)
    store.commit_state()
    if evidence_chunks:
        save_extracted_pages(data_dir, rec.canonical_id, evidence_chunks)
    row = _canonical_to_index_row(rec, local_docs=local_docs, evidence_chunks=evidence_chunks)
    saved_row = index_store.upsert_live_tender(row, pdf_text=pdf_text)
    return saved_row


def _save_pdf_to_public(
    cid: str,
    pdf_bytes: bytes,
    filename: str,
    *,
    root: Path,
    source_url: str,
    title: str,
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any], str]:
    safe_id = _SAFE_NAME.sub("_", cid)
    safe_fname = _SAFE_NAME.sub("_", unquote(filename or "nit-document.pdf")).strip("_") or "nit-document.pdf"
    if not safe_fname.lower().endswith(".pdf"):
        safe_fname = f"{safe_fname}.pdf"

    local_rel = f"/data/pdfs/{quote(safe_id)}/{quote(safe_fname)}"
    for base in (root / "apps" / "web" / "public", root / "apps" / "web" / "dist"):
        if not base.exists() and base != root / "apps" / "web" / "public":
            continue
        target_dir = base / "data" / "pdfs" / safe_id
        target_dir.mkdir(parents=True, exist_ok=True)
        (target_dir / safe_fname).write_bytes(pdf_bytes)

    pages = extract_pdf_pages(pdf_bytes, doc_name=safe_fname, max_pages=15)
    full_txt = "\n".join(str(p.get("text") or "") for p in pages)
    head_txt = "\n".join(str(p.get("text") or "") for p in pages[:2])
    criteria = extract_criteria_from_text(full_txt, head_text=head_txt)
    doc_entry = {
        "title": title or safe_fname,
        "type": "nit",
        "source_url": source_url or local_rel,
        "local_url": local_rel,
        "file_size": len(pdf_bytes),
        "text_extracted": bool(pages),
        "category": classify_document_category(title or safe_fname, "nit", source_url or local_rel),
    }
    return doc_entry, pages, criteria, full_txt


def _infer_title_from_pdf(pages: list[dict[str, Any]], filename: str) -> str:
    if pages:
        first_txt = str(pages[0].get("text") or "")
        for ln in first_txt.splitlines():
            clean = clean_text(ln, max_len=240)
            if len(clean) >= 20 and not re.match(r"^(?:page\s*\d+|s\.?\s*no\.?|table\s+of\s+contents|confidential)$", clean, re.I):
                if re.search(r"\b(?:rfp|nit|eoi|rfq|tender|request\s+for|invitation|consultancy|study|survey|audit|work|project|engagement)\b", clean, re.I) or len(clean) >= 35:
                    return clean
    stem = Path(unquote(filename)).stem
    return clean_text(stem.replace("_", " ").replace("-", " "), max_len=240) or "Uploaded NIT / REOI Tender"


def _infer_authority_from_text(text: str) -> str:
    if not text:
        return "Uploaded NIT / Direct Document"
    m = re.search(
        r"(?:Government\s+of\s+[A-Z][A-Za-z &]+|Ministry\s+of\s+[A-Z][A-Za-z &,]+|Department\s+of\s+[A-Z][A-Za-z &,]+|"
        r"National\s+[A-Z][A-Za-z &,]+(?:Authority|Mission|Institute|Council|Board)|"
        r"[A-Z][A-Za-z &,]{3,60}(?:Limited|Corporation|Authority|Board|Agency|Consultancy|Bank|University))",
        text[:3500],
    )
    if m:
        return clean_text(m.group(0), max_len=180)
    return "Uploaded NIT / Direct Document"


def create_tender_from_pdf(
    pdf_bytes: bytes,
    filename: str = "uploaded-nit.pdf",
    *,
    root: Path,
    data_dir: Path,
    index_store: TenderIndexStore,
    title_override: str | None = None,
    authority_override: str | None = None,
    official_url: str | None = None,
    source: str = "uploaded_pdf",
    source_portal: str | None = None,
) -> dict[str, Any]:
    """Create a complete searchable tender record from an uploaded or downloaded NIT/REOI PDF."""
    if not pdf_bytes or not pdf_bytes.lstrip().startswith(b"%PDF"):
        raise ValueError("Uploaded file is not a valid PDF document.")
    if len(pdf_bytes) > 20 * 1024 * 1024:
        raise ValueError("PDF exceeds 20 MB maximum size.")

    digest = hashlib.sha256(pdf_bytes).hexdigest()[:12]
    safe_fname = _SAFE_NAME.sub("_", unquote(filename or "uploaded-nit.pdf")).strip("_") or "uploaded-nit.pdf"
    pages_preview = extract_pdf_pages(pdf_bytes, doc_name=safe_fname, max_pages=15)
    full_txt = "\n".join(str(p.get("text") or "") for p in pages_preview)
    head_txt = "\n".join(str(p.get("text") or "") for p in pages_preview[:2])
    criteria = extract_criteria_from_text(full_txt, head_text=head_txt)

    ref_no = str(criteria.get("reference_number") or "").strip() or None
    source_tender_id = ref_no or f"PDF-{digest}"
    cid = canonical_id_for(source, source_tender_id)

    title = clean_text(title_override, max_len=400) if title_override else _infer_title_from_pdf(pages_preview, safe_fname)
    authority = clean_text(authority_override, max_len=240) if authority_override else _infer_authority_from_text(head_txt or full_txt)
    doc_entry, pages, criteria, full_txt = _save_pdf_to_public(
        cid,
        pdf_bytes,
        safe_fname,
        root=root,
        source_url=official_url or "",
        title=f"{title[:80]} (NIT PDF)",
    )

    closing_dt = None
    if criteria.get("bid_submission_end"):
        closing_dt = parse_datetime(str(criteria["bid_submission_end"]))
    pub_dt = None
    if criteria.get("published_at"):
        pub_dt = parse_datetime(str(criteria["published_at"]))

    est_val = criteria.get("estimated_value")
    emd_val = criteria.get("emd_amount")
    fee_val = criteria.get("tender_fee")
    now = datetime.now(tz=IST)
    scope_desc = clean_text(head_txt or full_txt, max_len=1400) or None

    rec = CanonicalTender(
        canonical_id=cid,
        identity=TenderIdentity(
            source=source,
            source_portal=source_portal or official_url or "Direct NIT Upload",
            source_tender_id=source_tender_id,
            tender_number=ref_no or source_tender_id,
            reference_number=ref_no,
        ),
        procurement=ProcurementInfo(
            title=title,
            description=scope_desc,
            procurement_type="services",
            category="Uploaded NIT / REOI" if source == "uploaded_pdf" else "Live Fetched Notice",
        ),
        organization=OrganizationInfo(
            organization=authority,
            authority=authority,
        ),
        geography=GeographyInfo(state="All India"),
        financial=FinancialInfo(
            estimated_value=float(est_val) if isinstance(est_val, (int, float)) else None,
            emd_amount=float(emd_val) if isinstance(emd_val, (int, float)) else None,
            tender_fee=float(fee_val) if isinstance(fee_val, (int, float)) else None,
        ),
        dates=DateInfo(
            published_at=pub_dt or now,
            bid_submission_end=closing_dt,
        ),
        eligibility=EligibilityInfo(
            prequalification_text=str(criteria.get("prequalification_text")) if criteria.get("prequalification_text") else None,
            experience_requirement_text=str(criteria.get("experience_requirement_text")) if criteria.get("experience_requirement_text") else None,
            turnover_requirement_text=str(criteria.get("turnover_requirement_text")) if criteria.get("turnover_requirement_text") else None,
        ),
        documents=[
            TenderDocument(
                title=doc_entry["title"],
                type="nit",
                source_url=doc_entry["source_url"],
                file_size=len(pdf_bytes),
                text_extracted=bool(pages),
            )
        ],
        status="closed" if (closing_dt is not None and closing_dt < now) else "active",
        provenance=ProvenanceInfo(
            official_source_url=official_url or doc_entry["local_url"],
            source_listing_url=official_url or "direct://upload-pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="live-pdf-1",
            content_hash="pending",
        ),
    )
    rec.provenance.content_hash = rec.compute_content_hash()
    row = _persist_tender(
        rec,
        root=root,
        data_dir=data_dir,
        index_store=index_store,
        local_docs=[doc_entry],
        evidence_chunks=pages[:24],
        pdf_text=full_txt,
    )
    return {"ok": True, "id": rec.canonical_id, "tender": row, "extracted": criteria, "pages_extracted": len(pages)}


def _fetch_gem_bid_by_id(bid_number: str) -> dict[str, Any] | None:
    """Query GeM all-bids-data for a specific GEM/... Bid Number across ongoing + bidrastatus."""
    try:
        r_html = subprocess.run(
            ["curl.exe", "-s", "-L", "--max-time", "15", "-c", "-", "https://bidplus.gem.gov.in/all-bids"],
            capture_output=True,
            text=True,
            timeout=20,
        )
        html = r_html.stdout or ""
    except Exception:
        html = ""
    m = re.search(r"csrf_bd_gem_nk[\"'=\s:]+([0-9a-f]{32})", html, re.I)
    if not m:
        return None
    token = m.group(1)

    with httpx.Client(headers={"User-Agent": _UA, "Referer": "https://bidplus.gem.gov.in/all-bids", "Origin": "https://bidplus.gem.gov.in", "X-Requested-With": "XMLHttpRequest"}, timeout=20.0) as client:
        # Warm cookies via httpx too; fall back to curl if remote protocol closes
        try:
            res0 = client.get("https://bidplus.gem.gov.in/all-bids")
            m0 = re.search(r"csrf_bd_gem_nk[\"'=\s:]+([0-9a-f]{32})", res0.text, re.I)
            if m0:
                token = m0.group(1)
            for status_type in ("ongoing_bids", "bidrastatus"):
                payload = json.dumps({
                    "page": 1,
                    "param": {"searchBid": bid_number, "searchType": "fullText"},
                    "filter": {"bidStatusType": status_type, "byType": "all", "highBidValue": "", "byEndDate": {"from": "", "to": ""}, "sort": "Bid-Start-Date-Latest"},
                })
                res = client.post("https://bidplus.gem.gov.in/all-bids-data", data={"payload": payload, "csrf_bd_gem_nk": token})
                if res.status_code == 200:
                    docs = ((json.loads(res.text).get("response") or {}).get("response") or {}).get("docs") or []
                    for doc in docs:
                        bn = doc.get("b_bid_number")
                        if isinstance(bn, list):
                            bn = bn[0] if bn else ""
                        if str(bn or "").strip().upper() == bid_number.strip().upper():
                            return doc
                    if docs:
                        return docs[0]
        except Exception:
            pass
    return None


def _fetch_worldbank_by_id(identifier: str) -> CanonicalTender | None:
    clean_id = identifier.strip().upper()
    if clean_id.startswith(("WB-", "WB_")):
        clean_id = clean_id[3:]
    params: dict[str, Any] = {"format": "json", "rows": 10, "apilang": "en"}
    if clean_id.startswith("OP"):
        params["id"] = clean_id
    elif clean_id.startswith("P"):
        params["project_id"] = clean_id
    else:
        params["qterm"] = clean_id

    with httpx.Client(headers={"User-Agent": _UA}, timeout=20.0, follow_redirects=True) as client:
        res = client.get(WB_API_BASE, params=params)
        if res.status_code != 200:
            return None
        payload = json.loads(res.text)
    tenders = parse_worldbank_notices(payload, country_filter=None, include_awards=True)
    return tenders[0] if tenders else None


def live_fetch_by_id(
    tender_id_query: str,
    *,
    root: Path,
    data_dir: Path,
    index_store: TenderIndexStore,
) -> dict[str, Any]:
    """Mode A: Resolve and ingest a tender live by Tender ID / Reference Number."""
    q = clean_text(tender_id_query, max_len=120)
    if not q:
        raise ValueError("Provide a Tender ID (e.g. GEM/2026/B/..., 2026_CPPP_..., OP00487842, or P177876).")

    # Check if already present in index by exact tender_number / ref / id
    existing = index_store.query_tenders(q=q, limit=5)
    for row in existing.get("items") or []:
        if q.lower() in (
            str(row.get("id") or "").lower(),
            str(row.get("tender_number") or "").lower(),
            str(row.get("ref") or "").lower(),
        ):
            return {"ok": True, "id": row["id"], "tender": row, "already_indexed": True}

    if _GEM_ID_RE.match(q):
        doc = _fetch_gem_bid_by_id(q)
        if doc is None:
            raise LookupError(
                f"Bid '{q}' was not returned by GeM's public ongoing/status API (or GeM blocked automated TLS from this network). "
                "Try Mode B (GeM PDF URL) or Mode C (Upload GeM Bid PDF)."
            )
        cfg = SourceConfig.from_dict({
            "id": "gem_browser",
            "family": "gem",
            "name": "GeM BidPlus",
            "base_url": "https://bidplus.gem.gov.in",
            "region": "Central / all-India",
            "crawl_delay": 3.5,
        })
        ad = GemAdapter(cfg)
        try:
            rec = ad._doc_to_tender(doc)
        finally:
            ad.close()
        if rec is None:
            raise ValueError(f"Could not parse GeM record for '{q}'.")
        row = _persist_tender(rec, root=root, data_dir=data_dir, index_store=index_store)
        return {"ok": True, "id": rec.canonical_id, "tender": row, "routed_via": "gem"}

    if _WB_ID_RE.match(q):
        rec = _fetch_worldbank_by_id(q)
        if rec is None:
            raise LookupError(f"No World Bank procurement notice found for '{q}'.")
        row = _persist_tender(rec, root=root, data_dir=data_dir, index_store=index_store)
        return {"ok": True, "id": rec.canonical_id, "tender": row, "routed_via": "worldbank"}

    if _CPPP_ID_RE.match(q):
        raise LookupError(
            f"CPPP / GePNIC ID '{q}' requires portal CAPTCHA/session lookup for direct ID resolution. "
            "Open the notice on CPPP/GePNIC and paste its official URL in Mode B or upload its NIT PDF in Mode C."
        )

    raise ValueError(
        f"Unrecognized Tender ID pattern '{q}'. Supported patterns: GEM/YYYY/B/..., OP.../P.../WB-..., or YYYY_CPPP_...."
    )


def live_fetch_by_url(
    portal_url: str,
    *,
    root: Path,
    data_dir: Path,
    index_store: TenderIndexStore,
) -> dict[str, Any]:
    """Mode B: Fetch and parse any public official portal URL or direct PDF URL."""
    url = _validate_public_http_url(portal_url)

    # Route World Bank notice URLs via clean official JSON API first
    wb_m = re.search(r"worldbank\.org/.+?(OP\d{5,}|P\d{6})", url, re.I)
    if wb_m:
        rec = _fetch_worldbank_by_id(wb_m.group(1))
        if rec is not None:
            row = _persist_tender(rec, root=root, data_dir=data_dir, index_store=index_store)
            return {"ok": True, "id": rec.canonical_id, "tender": row, "routed_via": "worldbank_url"}

    headers = {
        "User-Agent": _UA,
        "Accept": "text/html,application/pdf,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-IN,en;q=0.9",
    }
    with httpx.Client(headers=headers, timeout=25.0, follow_redirects=True) as client:
        res = client.get(url)
        if res.status_code != 200:
            raise ValueError(f"Portal returned HTTP {res.status_code} for {url}")
        ct = (res.headers.get("content-type") or "").lower()
        raw_bytes = res.content
        if "application/pdf" in ct or raw_bytes.lstrip().startswith(b"%PDF") or url.lower().endswith(".pdf"):
            fname = Path(unquote(urlparse(url).path)).name or "tender-document.pdf"
            return create_tender_from_pdf(
                raw_bytes,
                filename=fname,
                root=root,
                data_dir=data_dir,
                index_store=index_store,
                official_url=url,
                source="live_url",
                source_portal=f"{urlparse(url).scheme}://{urlparse(url).netloc}",
            )

        html = res.text
        soup = BeautifulSoup(html, "html.parser")
        title = ""
        for sel in ("h1", "h2", ".page-title", "title"):
            el = soup.select_one(sel)
            if el and clean_text(el.get_text(" ", strip=True), max_len=300):
                title = clean_text(el.get_text(" ", strip=True), max_len=300)
                break
        if not title:
            title = f"Tender Notice from {urlparse(url).netloc}"

        body_txt = clean_text(soup.get_text("\n", strip=True), max_len=8000)
        criteria = extract_criteria_from_text(body_txt, head_text=body_txt[:3000])
        authority = _infer_authority_from_text(body_txt)
        if authority == "Uploaded NIT / Direct Document":
            authority = urlparse(url).netloc

        # Discover first downloadable PDF link if any
        pdf_links: list[tuple[str, str]] = []
        for a in soup.select("a[href]"):
            href = (a.get("href") or "").strip()
            if ".pdf" in href.lower() or "showbiddocument" in href.lower() or "download" in href.lower():
                pdf_links.append((clean_text(a.get_text(" ", strip=True), max_len=120) or "NIT PDF", urljoin(url, href)))

        cid = canonical_id_for("live_url", url)
        local_docs: list[dict[str, Any]] = []
        evidence_chunks: list[dict[str, Any]] = []
        pdf_txt = ""
        if pdf_links:
            doc_title, doc_href = pdf_links[0]
            try:
                pres = client.get(doc_href)
                if pres.status_code == 200 and pres.content.lstrip().startswith(b"%PDF"):
                    d_entry, pages, p_crit, p_txt = _save_pdf_to_public(
                        cid,
                        pres.content,
                        Path(unquote(urlparse(doc_href).path)).name or "nit.pdf",
                        root=root,
                        source_url=doc_href,
                        title=doc_title,
                    )
                    local_docs.append(d_entry)
                    evidence_chunks = pages[:24]
                    pdf_txt = p_txt
                    for k, v in p_crit.items():
                        criteria.setdefault(k, v)
            except Exception as exc:  # noqa: BLE001
                log.debug("Optional PDF download skipped for %s: %s", doc_href, exc)

        if not local_docs:
            local_docs = [
                TenderDocument(
                    title="Official Tender Notice Page",
                    type="notice",
                    source_url=url,
                ).model_dump(mode="json")
            ]

        closing_dt = None
        for m in re.finditer(r"(?:closing|deadline|last\s+date|submission\s+end)[^\n:]{0,25}[:\-]?\s*([^\n]{6,45})", body_txt, re.I):
            closing_dt = parse_datetime(m.group(1))
            if closing_dt:
                break

        now = datetime.now(tz=IST)
        ref_no = str(criteria.get("reference_number") or "").strip() or None
        est_val = criteria.get("estimated_value")
        emd_val = criteria.get("emd_amount")
        fee_val = criteria.get("tender_fee")

        rec = CanonicalTender(
            canonical_id=cid,
            identity=TenderIdentity(
                source="live_url",
                source_portal=f"{urlparse(url).scheme}://{urlparse(url).netloc}",
                source_tender_id=ref_no or hashlib.sha256(url.encode()).hexdigest()[:14],
                tender_number=ref_no or hashlib.sha256(url.encode()).hexdigest()[:12],
                reference_number=ref_no,
            ),
            procurement=ProcurementInfo(
                title=title,
                description=clean_text(body_txt, max_len=1400) or None,
                procurement_type="services",
                category="Live Portal Fetch",
            ),
            organization=OrganizationInfo(organization=authority, authority=authority),
            geography=GeographyInfo(state="All India"),
            financial=FinancialInfo(
                estimated_value=float(est_val) if isinstance(est_val, (int, float)) else None,
                emd_amount=float(emd_val) if isinstance(emd_val, (int, float)) else None,
                tender_fee=float(fee_val) if isinstance(fee_val, (int, float)) else None,
            ),
            dates=DateInfo(published_at=now, bid_submission_end=closing_dt),
            eligibility=EligibilityInfo(
                prequalification_text=str(criteria.get("prequalification_text")) if criteria.get("prequalification_text") else None,
                experience_requirement_text=str(criteria.get("experience_requirement_text")) if criteria.get("experience_requirement_text") else None,
                turnover_requirement_text=str(criteria.get("turnover_requirement_text")) if criteria.get("turnover_requirement_text") else None,
            ),
            documents=[TenderDocument(**{k: d[k] for k in ("title", "type", "source_url") if k in d}) for d in local_docs],
            status="closed" if (closing_dt is not None and closing_dt < now) else "active",
            provenance=ProvenanceInfo(
                official_source_url=url,
                source_listing_url=url,
                scraped_at=now,
                first_seen_at=now,
                last_seen_at=now,
                parser_version="live-url-1",
                content_hash="pending",
            ),
        )
        rec.provenance.content_hash = rec.compute_content_hash()
        row = _persist_tender(
            rec,
            root=root,
            data_dir=data_dir,
            index_store=index_store,
            local_docs=local_docs,
            evidence_chunks=evidence_chunks,
            pdf_text=pdf_txt or body_txt,
        )
        return {"ok": True, "id": rec.canonical_id, "tender": row, "routed_via": "html_url"}
