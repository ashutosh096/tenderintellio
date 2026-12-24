"""Pure-Python tender PDF downloader and deterministic criteria extractor.

Downloads official tender PDFs politely into ``apps/web/public/data/pdfs/<canonical_id>/``,
discovers PDF links on detail HTML pages when the listing lacked direct PDFs,
extracts text via ``pypdf`` (zero native C DLLs), populates structured financial,
date, reference-number, and eligibility fields on ``CanonicalTender``, and records
local URLs + document categories in ``data/pdf-cache.json``.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import logging
import re
import shutil
import time
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import quote, unquote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup
from pypdf import PdfReader

from scrapers.core.amounts import parse_amount, parse_plain_number
from scrapers.core.dates import parse_datetime
from scrapers.core.http import HttpClient, RobotsDisallowedError
from scrapers.core.models import CanonicalTender, TenderDocument
from scrapers.core.parsers.documents import save_extracted_pages
from scrapers.core.store import TenderStore
from scrapers.core.textutil import clean_text

log = logging.getLogger("opentender.pdf")

MAX_PDF_BYTES = 15 * 1024 * 1024
MAX_PAGES_READ = 15

_WS = re.compile(r"\s+")
_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")

_DATE_SNIPPET = (
    r"(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}(?:\s+\d{1,2}:\d{2}(?:\s*(?:AM|PM|hrs?))?)?"
    r"|\d{1,2}-[A-Za-z]{3}-\d{4}(?:\s+\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)?"
    r"|\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)"
)

_EST_VALUE_RE = re.compile(
    r"(?:estimated\s+(?:cost|value|amount|tender\s+value|bid\s+value)|tender\s+value|project\s+cost|put\s+to\s+tender|ceiling\s+amount(?:\s+of)?)\s*[:\-]?\s*([^\n;]{0,120}(?:\n[^\n;]{0,60})?)",
    re.I,
)
_EMD_RE = re.compile(
    r"(?:earnest\s+money(?:\s+deposit)?(?:\s*\(EMD\))?|\bEMD\s+Amount|\bEMD\b|bid\s+security)\s*[:\-]?\s*([^\n;]{0,120}(?:\n[^\n;]{0,60})?)",
    re.I,
)
_FEE_RE = re.compile(
    r"(?:tender\s+(?:document\s+)?fee|cost\s+of\s+tender(?:\s+document)?|document\s+fee|processing\s+fee)\s*[:\-]?\s*([^\n;]{0,120}(?:\n[^\n;]{0,60})?)",
    re.I,
)
_TURNOVER_RE = re.compile(
    r"([^\n]{0,80}(?:average\s+)?annual\s+turnover[^\n]{0,160}(?:\n[^\n]{0,80}){0,2})",
    re.I,
)
_EXPERIENCE_RE = re.compile(
    r"([^\n]{0,80}(?:\d+\s+years?\s+(?:of\s+)?experience|similar\s+(?:nature\s+of\s+)?works?|prior\s+experience)[^\n]{0,240})",
    re.I,
)
_MSME_RE = re.compile(
    r"([^\n]{0,80}(?:MSME|MSE|Micro\s+and\s+Small|Startup|NSIC)[^\n]{0,200}(?:exempt|relax|preference|benefit)[^\n]{0,120})",
    re.I,
)
_PREQUAL_RE = re.compile(
    r"([^\n]{0,80}(?:pre-?qualification|eligibility\s+criteria)[^\n]{0,240})",
    re.I,
)

_REF_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\b(GEM/\d{4}/[BR]/\d+)\b"),
    re.compile(r"(?:RFP|NIT|RFQ|EOI|Tender\s+Ref\.?|Tender\s+Reference)\s*(?:No\.?|Number|ID)\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9/.\-_()]{3,60})", re.I),
    re.compile(r"(?:Bid\s*Number|Bid\s*No\.?)\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9/.\-_()]{3,60})", re.I),
    re.compile(r"(?:Tender\s*No\.?)\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9/.\-_()]{3,60})", re.I),
)
_BAD_REF_WORDS = {"dated", "date", "only", "for", "the", "and", "nil", "none", "not", "available"}


def classify_document_category(title: str, doc_type: str | None, source_url: str) -> str:
    """Group a document into one of the three frontend Document tabs."""
    low_t = (title or "").lower()
    low_u = (source_url or "").lower()
    low_type = (doc_type or "").lower()
    if low_type == "snapshot" or low_u.endswith((".html", ".htm")):
        return "Tender Page Snapshot"
    if any(
        k in low_t or k in low_u
        for k in ("corrigend", "extension", "reply", "pre-bid", "pre_bid", "boq", "schedule", "drawing", "addendum", "work")
    ) or low_type in {"boq", "drawing", "corrigendum", "work_item"}:
        return "Work Item Documents"
    return "NIT Documents"


def _safe_filename(url: str, index: int) -> str:
    path = unquote(urlparse(url).path)
    name = path.rsplit("/", 1)[-1] or f"document-{index + 1}.pdf"
    name = _SAFE_NAME.sub("_", name).strip("_") or f"document-{index + 1}.pdf"
    if "." not in name:
        name = f"{name}.pdf"
    return name[:120]


def _abs_url(base: str, href: str) -> str:
    full = urljoin(base, href.strip())
    p = urlparse(full)
    return p._replace(path=quote(unquote(p.path), safe="/%:@+,;=()'!~-._")).geturl()


def extract_pdf_pages(data: bytes, *, doc_name: str, max_pages: int = MAX_PAGES_READ) -> list[dict]:
    """Extract page-numbered text entries from a PDF using pure-Python pypdf."""
    reader = PdfReader(io.BytesIO(data), strict=False)
    pages: list[dict] = []
    for i, page in enumerate(reader.pages[:max_pages], start=1):
        try:
            txt = page.extract_text() or ""
        except Exception:  # noqa: BLE001
            txt = ""
        if txt.strip():
            pages.append({"doc": doc_name, "page": i, "text": txt.strip()})
    return pages


def extract_pdf_text(data: bytes, *, max_pages: int = MAX_PAGES_READ) -> str:
    """Extract text from up to ``max_pages`` of a PDF using pure-Python pypdf."""
    return "\n".join(p["text"] for p in extract_pdf_pages(data, doc_name="document.pdf", max_pages=max_pages))


def sync_cached_pdfs_to_extracted_text(store: TenderStore, *, pdfs_dir: Path, data_dir: Path) -> int:
    """Ensure every cached local PDF has an ``extracted-text/<cid>.json.gz`` file."""
    if not pdfs_dir.exists():
        return 0
    extracted_dir = data_dir / "extracted-text"
    written = 0
    for cid in sorted(store._state):
        target = extracted_dir / f"{cid}.json.gz"
        if target.exists():
            continue
        safe_id = _SAFE_NAME.sub("_", cid)
        tender_dir = pdfs_dir / safe_id
        if not tender_dir.is_dir():
            continue
        pages: list[dict] = []
        for pdf_file in sorted(tender_dir.glob("*.pdf"))[:5]:
            try:
                data = pdf_file.read_bytes()
                if not data.lstrip().startswith(b"%PDF"):
                    continue
                pages.extend(extract_pdf_pages(data, doc_name=pdf_file.name))
            except Exception:  # noqa: BLE001
                continue
        if pages:
            save_extracted_pages(data_dir, cid, pages)
            written += 1
    return written


def extract_reference_number(text: str) -> str | None:
    """Extract an NIT/RFP/Bid reference number from the first 2 pages of PDF text."""
    if not text:
        return None
    for pat in _REF_PATTERNS:
        for m in pat.finditer(text):
            cand = m.group(1).strip(" .,:;)")
            if len(cand) < 5 or cand.lower() in _BAD_REF_WORDS:
                continue
            if not any(ch.isdigit() for ch in cand):
                continue
            return clean_text(cand, max_len=120)
    return None


_ABBR_DOT_RE = re.compile(
    r"\b(Rs|No|Nos|Ref|Dt|Sl|Cr|Ltd|Pvt|Mr|Mrs|Ms|Dr|Prof|Sec|Cl|Art|Sr|S\.No|Sr\.No|approx|etc|viz|i\.e|e\.g)\.\s+",
    re.I,
)


def _split_sentences_safe(text: str) -> list[str]:
    normalized = re.sub(r"[ \t]*\n[ \t]*", " ", text)
    normalized = _WS.sub(" ", normalized).strip()
    if not normalized:
        return []
    # Protect common tender abbreviations from false sentence splits (e.g. "Rs. 1.50 Crore", "No. 12/2026")
    shielded = _ABBR_DOT_RE.sub(lambda m: f"{m.group(1)}\x00 ", normalized)
    # Only split at . ! ? when not a list index ("1.") and followed by an uppercase letter or paren/bracket
    raw_parts = re.split(r"(?<=[.!?])(?<!\b\d\.)(?<!\b\d\d\.)\s+(?=[A-Z(\[])", shielded)
    return [p.replace("\x00", ".").strip() for p in raw_parts if p.strip()]


def _extract_full_sentences(text: str, pat: re.Pattern[str], *, max_sentences: int = 2, max_len: int = 600) -> str | None:
    """Return complete untruncated sentences matching ``pat``."""
    candidates = _split_sentences_safe(text)
    picked: list[str] = []
    seen: set[str] = set()
    for sent in candidates:
        if pat.search(sent):
            cleaned = clean_text(sent, max_len=max_len)
            if cleaned and cleaned.lower() not in seen:
                seen.add(cleaned.lower())
                picked.append(cleaned)
                if len(picked) >= max_sentences:
                    break
    if picked:
        return clean_text(" ".join(picked), max_len=max_len)
    return None


def extract_criteria_from_text(text: str, *, head_text: str | None = None) -> dict[str, object]:
    """Deterministically extract financial, eligibility, date, and ref fields from PDF text."""
    if not text or not text.strip():
        return {}
    out: dict[str, object] = {}

    ref = extract_reference_number(head_text or text[:6000])
    if ref:
        out["reference_number"] = ref

    for pat, key in (
        (_EST_VALUE_RE, "estimated_value"),
        (_EMD_RE, "emd_amount"),
        (_FEE_RE, "tender_fee"),
    ):
        for m in pat.finditer(text):
            raw_snippet = _WS.sub(" ", m.group(1)).strip()
            snippet = re.split(r"(?<!\bRs)(?<!\bNo)(?<!\bDt)(?<!\bCr)\.\s+(?=[A-Z])", raw_snippet, maxsplit=1)[0].strip()
            if not snippet:
                snippet = raw_snippet
            if re.match(r"^(?:is\s+)?(?:not\s+required|exempt|nil|na\b)", snippet, re.I):
                continue
            amt = parse_amount(snippet)
            if amt is None:
                num_m = re.match(r"^(\d{1,3}(?:,\d{2,3})+|\d{4,})(?:\.\d+)?\b", snippet)
                if num_m:
                    cand = parse_plain_number(num_m.group(0))
                    if cand is not None and cand >= 100:
                        amt = cand
            if amt is not None:
                out[key] = amt
                break

    turn = _extract_full_sentences(text, re.compile(r"(?:average\s+)?annual\s+turnover", re.I), max_sentences=1, max_len=550)
    if not turn:
        tm = _TURNOVER_RE.search(text)
        if tm:
            turn = clean_text(_WS.sub(" ", tm.group(1)), max_len=550)
    if turn:
        out["turnover_requirement_text"] = turn

    exp = _extract_full_sentences(
        text,
        re.compile(r"(?:\d+\s*\+?\s*years?\s+(?:of\s+)?experience|past\s+experience|similar\s+(?:nature\s+of\s+)?works?|prior\s+experience)", re.I),
        max_sentences=1,
        max_len=550,
    )
    if not exp:
        em = _EXPERIENCE_RE.search(text)
        if em:
            exp = clean_text(_WS.sub(" ", em.group(1)), max_len=550)
    if exp:
        out["experience_requirement_text"] = exp

    preq_parts: list[str] = []
    msme_sent = _extract_full_sentences(
        text,
        re.compile(r"\b(?:MSME|MSE|Micro\s+and\s+Small|Startup|NSIC|Udyam)\b[^\n.]{0,160}\b(?:exempt|relax|prefer|benefit|waiv)", re.I),
        max_sentences=1,
        max_len=500,
    )
    if not msme_sent:
        mm = _MSME_RE.search(text)
        if mm:
            msme_sent = clean_text(_WS.sub(" ", mm.group(1)), max_len=500)
    if msme_sent:
        preq_parts.append(msme_sent)

    preq_sent = _extract_full_sentences(
        text,
        re.compile(r"(?:pre-?qualification|eligibility\s+criteria)", re.I),
        max_sentences=1,
        max_len=500,
    )
    if not preq_sent:
        pm = _PREQUAL_RE.search(text)
        if pm:
            preq_sent = clean_text(_WS.sub(" ", pm.group(1)), max_len=500)
    if preq_sent:
        preq_parts.append(preq_sent)

    preq_joined = " ".join(p for p in preq_parts if p)
    if preq_joined:
        out["prequalification_text"] = clean_text(preq_joined, max_len=700)

    for label_pat, key in (
        (rf"(?:bid\s+submission\s+end|last\s+date\s+(?:of|for)\s+(?:bid\s+)?submission|closing\s+date)\s*[:\-]?\s*{_DATE_SNIPPET}", "bid_submission_end"),
        (rf"(?:bid\s+opening\s+date|opening\s+of\s+(?:technical\s+)?bids?)\s*[:\-]?\s*{_DATE_SNIPPET}", "bid_opening_at"),
        (rf"(?:pre-?bid\s+(?:meeting|conference)\s*(?:date)?)\s*[:\-]?\s*{_DATE_SNIPPET}", "pre_bid_meeting_at"),
    ):
        dm = re.search(label_pat, text, re.I)
        if dm:
            dt = parse_datetime(dm.group(1))
            if dt is not None:
                out[key] = dt

    return out


def discover_pdfs_on_detail_html(html: str, page_url: str, fallback_title: str) -> list[TenderDocument]:
    """Extract tender-specific PDF links from a portal detail page (excluding nav/footer)."""
    soup = BeautifulSoup(html, "html.parser")
    for chrome in soup.select("header, nav, footer"):
        chrome.decompose()
    containers = soup.select(
        ".tender_tendermaster, #tender_tendermaster, [class*='tender_tendermaster'], [id*='tender_tendermaster'], "
        ".tender_detail, #tender_detail, [class*='tender_detail'], [id*='tender_detail'], "
        ".view-content, main, article, #content, .region-content, .entry-content, table"
    )
    if not containers:
        containers = [soup]
    docs: list[TenderDocument] = []
    seen: set[str] = set()

    def _scan(root) -> None:
        for a in root.find_all("a", href=True):
            href = a["href"].strip()
            low = href.lower()
            if ".pdf" not in low:
                continue
            if any(skip in low for skip in ("/gallery/", "/pdf_link/")):
                continue
            abs_u = _abs_url(page_url, href)
            if abs_u in seen:
                continue
            seen.add(abs_u)
            link_txt = clean_text(a.get_text(" ", strip=True), max_len=200)
            title = (
                fallback_title
                if not link_txt or link_txt.lower() in {"download", "download pdf", "view", "click here"}
                else link_txt
            )
            docs.append(TenderDocument(title=title or "Tender document", type="nit", source_url=abs_u))

    for container in containers:
        _scan(container)
    if not docs and containers != [soup]:
        _scan(soup)
    return docs


def _has_pdf_docs(tender: CanonicalTender) -> bool:
    return any(
        ".pdf" in d.source_url.lower()
        or "showbidDocument" in d.source_url
        or "showradocumentPdf" in d.source_url
        for d in tender.documents
    )


def _apply_extracted(tender: CanonicalTender, criteria: dict[str, object]) -> bool:
    changed = False
    ref = criteria.get("reference_number")
    if isinstance(ref, str) and ref:
        if not tender.identity.reference_number:
            tender.identity.reference_number = ref
            changed = True
        if not tender.identity.tender_number or "%" in tender.identity.tender_number:
            tender.identity.tender_number = ref
            changed = True
    elif tender.identity.tender_number and "%" in tender.identity.tender_number:
        tender.identity.tender_number = unquote(tender.identity.tender_number)
        changed = True

    for fin_key in ("estimated_value", "emd_amount", "tender_fee"):
        val = criteria.get(fin_key)
        if val is not None and getattr(tender.financial, fin_key) is None:
            setattr(tender.financial, fin_key, val)
            changed = True
    for elig_key in ("turnover_requirement_text", "experience_requirement_text", "prequalification_text"):
        val = criteria.get(elig_key)
        if val and not getattr(tender.eligibility, elig_key):
            setattr(tender.eligibility, elig_key, val)
            changed = True
    for date_key in ("bid_submission_end", "bid_opening_at", "pre_bid_meeting_at"):
        val = criteria.get(date_key)
        if val is not None and getattr(tender.dates, date_key) is None:
            setattr(tender.dates, date_key, val)
            changed = True
    return changed


def load_pdf_cache(cache_path: Path) -> dict[str, dict[str, dict]]:
    if not cache_path.exists():
        return {}
    try:
        raw = json.loads(cache_path.read_text("utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def save_pdf_cache(cache_path: Path, cache: dict[str, dict[str, dict]]) -> None:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(cache, indent=2, sort_keys=True), "utf-8")


def _download_with_retry(client: HttpClient, url: str) -> bytes:
    try:
        return client.download(url, max_bytes=MAX_PDF_BYTES)
    except httpx.RemoteProtocolError:
        time.sleep(3.5)
        return client.download(url, max_bytes=MAX_PDF_BYTES)


def _score_tender_for_ehm(tender: CanonicalTender, profile: dict) -> int:
    from scrapers.briefing import match_and_verdict

    d = {
        "id": tender.canonical_id,
        "title": tender.procurement.title or "",
        "authority": tender.organization.authority or "",
        "state": tender.geography.state or "",
        "category": tender.procurement.category or "",
        "value": tender.financial.estimated_value,
        "emd": tender.financial.emd_amount,
        "closing_at": tender.dates.bid_submission_end.isoformat() if tender.dates.bid_submission_end else None,
        "published_at": tender.dates.published_at.isoformat() if tender.dates.published_at else None,
        "description": tender.procurement.description or "",
        "extracted_eligibility": {
            "turnover_requirement_text": tender.eligibility.turnover_requirement_text,
            "experience_requirement_text": tender.eligibility.experience_requirement_text,
            "prequalification_text": tender.eligibility.prequalification_text,
        },
    }
    res = match_and_verdict(d, profile)
    return int(res.get("score") or 0)


def extract_pdfs_for_store(
    store: TenderStore,
    *,
    pdfs_dir: Path,
    cache_path: Path,
    limit: int = 20,
    max_docs_per_tender: int = 3,
    http: HttpClient | None = None,
    skip_sources: tuple[str, ...] = ("gem_bids", "gem_browser"),
    ehm_only: bool = False,
    min_fit_score: int = 60,
    profile_path: Path | None = None,
    starred_ids: set[str] | None = None,
) -> dict[str, int]:
    """Discover detail PDFs, download PDFs locally, and populate criteria fields."""
    from scrapers.briefing import load_company_profile

    cache = load_pdf_cache(cache_path)
    client = http or HttpClient(min_delay=3.0, extra_headers={"Connection": "close"})
    own_client = http is None
    processed = downloaded = extracted = updated = skipped = discovered_docs = 0

    profile = load_company_profile(profile_path or (cache_path.parent / "company-profile.json"))
    starred_set: set[str] = set(starred_ids or ())
    starred_file = cache_path.parent / "starred-ids.json"
    if starred_file.exists():
        try:
            loaded_star = json.loads(starred_file.read_text("utf-8"))
            if isinstance(loaded_star, list):
                starred_set.update(str(x) for x in loaded_star if x)
        except Exception:  # noqa: BLE001
            pass

    scored_candidates: list[tuple[int, CanonicalTender]] = []
    for cid in sorted(store._state):
        t = store.existing(cid)
        if t is None:
            continue
        if skip_sources and t.identity.source in skip_sources and t.canonical_id not in starred_set:
            continue
        has_source_page = (
            t.provenance.official_source_url.startswith(("http://", "https://"))
            and not t.provenance.official_source_url.lower().endswith(".pdf")
            and not t.identity.source.endswith("_browser")
            and "#/" not in t.provenance.official_source_url
        )
        if not (_has_pdf_docs(t) or has_source_page):
            continue
        score = _score_tender_for_ehm(t, profile)
        if ehm_only and score < min_fit_score and t.canonical_id not in starred_set:
            continue
        scored_candidates.append((score, t))

    # Prioritize: unextracted first, starred first, highest EHM fit score first, active before closed
    scored_candidates.sort(
        key=lambda pair: (
            1 if (pair[1].documents and all(d.text_extracted for d in pair[1].documents[:max_docs_per_tender])) else 0,
            0 if pair[1].canonical_id in starred_set else 1,
            -pair[0],
            0 if pair[1].status == "active" else (1 if pair[1].status == "unknown" else 2),
            pair[1].canonical_id,
        )
    )
    candidates = [pair[1] for pair in scored_candidates]

    try:
        for tender in candidates[:limit]:
            processed += 1
            safe_id = _SAFE_NAME.sub("_", tender.canonical_id)
            tender_pdf_dir = pdfs_dir / safe_id
            tender_cache = dict(cache.get(tender.canonical_id, {}))
            combined_text: list[str] = []
            head_text: list[str] = []
            extracted_pages: list[dict] = []
            doc_changed = False

            if not _has_pdf_docs(tender):
                detail_url = tender.provenance.official_source_url
                try:
                    res = client.get(detail_url)
                    if res.status_code == 200:
                        found = discover_pdfs_on_detail_html(
                            res.text, res.url, tender.procurement.title or "Tender document"
                        )
                        if found:
                            existing_urls = {d.source_url for d in tender.documents}
                            for fd in found:
                                if fd.source_url not in existing_urls:
                                    tender.documents.append(fd)
                                    existing_urls.add(fd.source_url)
                                    discovered_docs += 1
                                    doc_changed = True
                except (RobotsDisallowedError, Exception) as exc:  # noqa: BLE001
                    log.info("detail discovery skipped %s (%s: %s)", detail_url, type(exc).__name__, exc)

            for idx, doc in enumerate(tender.documents[:max_docs_per_tender]):
                url = doc.source_url
                if not url.startswith(("http://", "https://")):
                    continue
                fname = _safe_filename(url, idx)
                local_file = tender_pdf_dir / fname
                local_url = f"/data/pdfs/{safe_id}/{fname}"
                category = classify_document_category(doc.title, doc.type, url)

                data: bytes | None = None
                if local_file.exists() and local_file.stat().st_size > 0:
                    data = local_file.read_bytes()
                else:
                    try:
                        data = _download_with_retry(client, url)
                    except (RobotsDisallowedError, Exception) as exc:  # noqa: BLE001
                        log.info("skip download %s (%s: %s)", url, type(exc).__name__, exc)
                        skipped += 1
                        continue
                    if not data.lstrip().startswith(b"%PDF"):
                        log.info("non-PDF response skipped: %s", url)
                        skipped += 1
                        continue
                    tender_pdf_dir.mkdir(parents=True, exist_ok=True)
                    local_file.write_bytes(data)
                    downloaded += 1

                digest = f"sha256:{hashlib.sha256(data).hexdigest()}"
                if doc.file_size != len(data) or doc.hash != digest or not doc.text_extracted:
                    doc.file_size = len(data)
                    doc.hash = digest
                    doc.text_extracted = True
                    doc_changed = True

                tender_cache[url] = {
                    "local_url": local_url,
                    "category": category,
                    "file_size": len(data),
                    "hash": digest,
                }

                try:
                    pages = extract_pdf_pages(data, doc_name=fname)
                except Exception as exc:  # noqa: BLE001
                    log.info("pypdf failed on %s: %s", local_file, exc)
                    continue
                if pages:
                    extracted_pages.extend(pages)
                    combined_text.append("\n".join(p["text"] for p in pages))
                    head_text.append("\n".join(p["text"] for p in pages[:2]))
                    extracted += 1

            if extracted_pages:
                save_extracted_pages(cache_path.parent, tender.canonical_id, extracted_pages)

            criteria = (
                extract_criteria_from_text("\n".join(combined_text), head_text="\n".join(head_text))
                if combined_text
                else {}
            )
            criteria_changed = _apply_extracted(tender, criteria)

            if doc_changed or criteria_changed:
                store.upsert(tender)
                updated += 1
            if tender_cache:
                cache[tender.canonical_id] = tender_cache

        store.commit_state()
        save_pdf_cache(cache_path, cache)
    finally:
        if own_client:
            client.close()

    return {
        "processed": processed,
        "discovered_docs": discovered_docs,
        "downloaded": downloaded,
        "extracted": extracted,
        "updated": updated,
        "skipped": skipped,
    }


def _parse_iso_dt(raw: str | None, fallback_tz) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=fallback_tz)
    except ValueError:
        return None


def _load_protected_tender_ids(data_dir: Path, extra_ids: set[str] | None = None) -> set[str]:
    """Return starred + Track Record tender IDs that must never be auto-pruned."""
    protected: set[str] = set(extra_ids or ())
    starred_path = data_dir / "starred-ids.json"
    if starred_path.exists():
        try:
            items = json.loads(starred_path.read_text("utf-8"))
            if isinstance(items, list):
                protected.update(str(x) for x in items if x)
        except Exception:  # noqa: BLE001
            pass

    bids_path = data_dir / "bid-records.json"
    if bids_path.exists():
        try:
            raw = json.loads(bids_path.read_text("utf-8"))
            for b in raw.get("bids") or []:
                if isinstance(b, dict) and b.get("tender_id"):
                    protected.add(str(b["tender_id"]))
            for c in raw.get("companies") or []:
                if not isinstance(c, dict):
                    continue
                for b in c.get("tracked_bids") or []:
                    if isinstance(b, dict) and b.get("tender_id"):
                        protected.add(str(b["tender_id"]))
        except Exception:  # noqa: BLE001
            pass
    return protected


def cleanup_expired_storage(
    store: TenderStore,
    *,
    pdfs_dir: Path,
    cache_path: Path,
    details_dirs: list[Path],
    search_docs_paths: list[Path],
    expired_grace_days: int = 90,
    now: datetime | None = None,
    prune_store: bool = False,
    protected_ids: set[str] | None = None,
    extra_pdfs_dirs: list[Path] | None = None,
) -> dict[str, int]:
    """Clean orphaned shards & aged PDF caches; preserve closed tenders in store by default."""
    ref_now = now or datetime.now().astimezone()
    cutoff = ref_now - timedelta(days=expired_grace_days)
    protected = _load_protected_tender_ids(cache_path.parent, protected_ids)

    expired_ids: set[str] = set()
    expired_safe_ids: set[str] = set()
    pruned_store_tenders = 0

    for cid, rec in list(store._state.items()):
        if cid in protected:
            continue
        closing_dt = _parse_iso_dt(rec.get("closing_at"), ref_now.tzinfo)
        if closing_dt is not None and closing_dt < cutoff:
            expired_ids.add(cid)
            expired_safe_ids.add(_SAFE_NAME.sub("_", cid))

    if prune_store and expired_ids:
        for cid in expired_ids:
            try:
                store._tender_path(cid).unlink(missing_ok=True)
            except Exception:  # noqa: BLE001
                pass
            store._state.pop(cid, None)
            (cache_path.parent / "extracted-text" / f"{cid}.json.gz").unlink(missing_ok=True)
            (cache_path.parent / "indexes" / "chunks" / f"{cid}.json.gz").unlink(missing_ok=True)
            pruned_store_tenders += 1
        store.commit_state()

    known_safe_ids = {_SAFE_NAME.sub("_", cid) for cid in store._state}

    removed_pdf_dirs = 0
    for dir_path in [pdfs_dir, *(extra_pdfs_dirs or [])]:
        if not dir_path.exists():
            continue
        for folder in list(dir_path.iterdir()):
            if not folder.is_dir():
                continue
            if folder.name in expired_safe_ids or folder.name not in known_safe_ids:
                shutil.rmtree(folder, ignore_errors=True)
                removed_pdf_dirs += 1

    cache = load_pdf_cache(cache_path)
    pruned_cache_entries = 0
    if cache:
        cleaned_cache: dict[str, dict[str, dict]] = {}
        for cid, doc_map in cache.items():
            safe_id = _SAFE_NAME.sub("_", cid)
            if cid not in store._state or cid in expired_ids or safe_id in expired_safe_ids or not doc_map:
                pruned_cache_entries += 1
                continue
            cleaned_cache[cid] = doc_map
        if len(cleaned_cache) != len(cache) or pruned_cache_entries:
            save_pdf_cache(cache_path, cleaned_cache)

    removed_shards = 0
    pruned_shard_records = 0
    docs_path = next((p for p in search_docs_paths if p.exists()), None)
    if docs_path is not None:
        try:
            docs = json.loads(gzip.decompress(docs_path.read_bytes()))
            referenced_ids = {d["id"] for d in docs if isinstance(d, dict) and d.get("id") and d["id"] in store._state}
            referenced_shards = {f"{cid[:2].lower()}.json.gz" for cid in referenced_ids}
        except Exception:  # noqa: BLE001
            referenced_ids = set()
            referenced_shards = set()

        if referenced_ids or docs_path.exists():
            for details_dir in details_dirs:
                if not details_dir.exists():
                    continue
                for shard_file in list(details_dir.glob("*.json.gz")):
                    if shard_file.name not in referenced_shards:
                        shard_file.unlink(missing_ok=True)
                        removed_shards += 1
                        continue
                    try:
                        payload = json.loads(gzip.decompress(shard_file.read_bytes()))
                    except Exception:  # noqa: BLE001
                        continue
                    if not isinstance(payload, dict):
                        continue
                    kept = {k: v for k, v in payload.items() if k in referenced_ids}
                    if len(kept) < len(payload):
                        pruned_shard_records += len(payload) - len(kept)
                        if not kept:
                            shard_file.unlink(missing_ok=True)
                            removed_shards += 1
                        else:
                            blob = gzip.compress(json.dumps(kept, ensure_ascii=False).encode("utf-8"), mtime=0)
                            shard_file.write_bytes(blob)

    return {
        "pruned_store_tenders": pruned_store_tenders,
        "removed_pdf_dirs": removed_pdf_dirs,
        "pruned_cache_entries": pruned_cache_entries,
        "removed_shards": removed_shards,
        "pruned_shard_records": pruned_shard_records,
    }
