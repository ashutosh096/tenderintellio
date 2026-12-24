"""Notice-page adapters for Maharashtra public bodies (EXPERIMENTAL).

One config-driven family (`notice_pages`) with a `parser` option selecting the
page grammar. All pages are official, public and server-rendered; every request
goes through HttpClient (project UA, robots.txt enforced, per-host delay).

parser values:
- mahagenco   : https://www.mahagenco.in/tenders - one huge page of notices
                (`ul#tenderlst_1e`, English list); the publication timestamp is
                only present in the PDF filename (`..._YYYYMMDDHHMMSSmmm.pdf`),
                so only notices published inside `window_days` are emitted.
- mahatransco : https://www.mahatransco.in/tenders/active - HTML table, 20 rows
                per page, offset pagination (`/tenders/active/20`, `/40`, ...).
- msedcl      : https://www.mahadiscom.in/en/supplier/tenders/ - WordPress post
                grid (6 per page, `/page/N/`); only title + post date are
                listed, closing dates live inside the linked notice.

Closing dates are never invented: absent -> None and status "unknown".
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta
from urllib.parse import quote, unquote, urljoin, urlparse

from scrapers.core.html_compat import HTMLParser

from scrapers.core.adapter import AdapterMeta, FetchOutcome
from scrapers.core.dates import IST, now_ist, parse_datetime
from scrapers.core.http import HttpClient
from scrapers.core.models import CanonicalTender, ProcurementInfo, ProvenanceInfo, TenderIdentity
from scrapers.core.registry import SourceConfig
from scrapers.core.textutil import clean_text

log = logging.getLogger("opentender.notice_pages")

PARSER_VERSION = "notice-pages-0.1.0"
STATE = "Maharashtra"

AUTHORITIES = {
    "mahagenco": "Maharashtra State Power Generation Co. Ltd (MahaGenco)",
    "mahatransco": "Maharashtra State Electricity Transmission Co. Ltd (MSETCL / MahaTransco)",
    "msedcl": "Maharashtra State Electricity Distribution Co. Ltd (MSEDCL / Mahadiscom)",
    "niua": "National Institute of Urban Affairs (NIUA)",
    "usdma": "Uttarakhand State Disaster Management Authority (USDMA)",
    "asdma": "Assam State Disaster Management Authority (ASDMA)",
    "nhai": "National Highways Authority of India (NHAI)",
    "osdma": "Odisha State Disaster Management Authority (OSDMA)",
    "nhpc": "NHPC Limited (National Hydroelectric Power Corporation)",
    "nmcg": "National Mission for Clean Ganga (NMCG)",
    "afd": "Agence Française de Développement (AFD) — India",
}

_PDF_TS = re.compile(r"_(\d{14})\d{0,6}\.pdf$", re.I)
_NOTICE_NO = re.compile(r"Notice\s*No\.?\s*:?\s*([A-Za-z0-9()./\-]+)", re.I)
_BID_NO = re.compile(r"Bid\s*Number\s*:\s*([A-Za-z0-9/._-]+)", re.I)
_EXTENDED_CLOSING = re.compile(r"Final\s+Date\s+of\s+Submission\s+Extended\s+to\s*:\s*(.+)", re.I)


def status_for(closing: datetime | None, now: datetime | None = None) -> str:
    if closing is None:
        return "unknown"
    return "active" if closing > (now or now_ist()) else "closed"


def build_tender(
    *,
    source: str,
    portal: str,
    source_id: str,
    title: str,
    official_url: str,
    listing_url: str | None,
    authority: str,
    published: datetime | None = None,
    start: datetime | None = None,
    closing: datetime | None = None,
    tender_number: str | None = None,
    description: str | None = None,
    department: str | None = None,
    district: str | None = None,
    state: str | None = STATE,
    documents: list[dict] | None = None,
    parser_version: str = PARSER_VERSION,
) -> CanonicalTender:
    now = datetime.now(tz=IST)
    docs = (
        documents
        if documents is not None
        else (
            [{"title": title, "source_url": official_url, "type": "notice"}]
            if urlparse(official_url).path.lower().endswith(".pdf")
            else []
        )
    )
    tender = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id(source, source_id),
        identity=TenderIdentity(
            source=source, source_portal=portal, source_tender_id=source_id,
            tender_number=tender_number,
        ),
        procurement=ProcurementInfo(
            title=clean_text(title, max_len=500), description=clean_text(description, max_len=2000),
            procurement_type="unknown",
        ),
        organization={"authority": authority, "department": department},
        geography={"state": state, "district": district},
        dates={"published_at": published, "bid_submission_start": start, "bid_submission_end": closing},
        documents=docs,
        status=status_for(closing, now),
        provenance=ProvenanceInfo(
            official_source_url=official_url, source_listing_url=listing_url,
            scraped_at=now, first_seen_at=now, last_seen_at=now,
            parser_version=parser_version, content_hash="pending",
        ),
    )
    tender.provenance.content_hash = tender.compute_content_hash()
    return tender


def _text(node) -> str:
    return clean_text(node.text(separator=" ", deep=True)) or ""


def _abs_pdf(base: str, href: str) -> str:
    """Absolute URL with spaces/odd chars percent-encoded (idempotent)."""
    full = urljoin(base, href.strip())
    p = urlparse(full)
    return p._replace(path=quote(p.path, safe="/%:@+,;=()'!~-._")).geturl()


# -- page grammars (pure functions, unit-tested against fixtures) --------------

def parse_mahagenco(html: str, base_url: str = "https://www.mahagenco.in/tenders") -> list[dict]:
    tree = HTMLParser(html)
    out: list[dict] = []
    for li in tree.css("ul#tenderlst_1e > li"):
        span = li.css_first("span.item")
        link = li.css_first("a[href]")
        if span is None or link is None:
            continue
        title = _text(span)
        href = link.attributes.get("href") or ""
        if not title or ".pdf" not in href.lower():
            continue
        m = _PDF_TS.search(href)
        published = None
        if m:
            try:
                published = datetime.strptime(m.group(1), "%Y%m%d%H%M%S").replace(tzinfo=IST)
            except ValueError:
                published = None
        nm = _NOTICE_NO.search(title)
        url = _abs_pdf(base_url, href)
        out.append({
            "title": title,
            "url": url,
            "pdf_key": urlparse(url).path.rsplit("/", 1)[-1],
            "notice_no": nm.group(1).rstrip(".,") if nm else None,
            "published": published,
        })
    return out


def parse_mahatransco(html: str, base_url: str = "https://www.mahatransco.in/tenders/active") -> tuple[list[dict], str | None]:
    tree = HTMLParser(html)
    rows: list[dict] = []
    for tr in tree.css("table.CustmTable tbody tr"):
        tds = tr.css("td")
        if len(tds) < 6:
            continue
        link = tds[2].css_first("a[href]") or tds[5].css_first("a[href]")
        title = _text(tds[2])
        if not title:
            continue
        href = link.attributes.get("href") if link is not None else None
        rows.append({
            "rfx_no": _text(tds[0]),
            "zone": _text(tds[1]),
            "title": title,
            "start": parse_datetime(_text(tds[3])),
            "end": parse_datetime(_text(tds[4])),
            "url": _abs_pdf(base_url, href) if href else None,
        })
    nxt = tree.css_first("ul.pagination a[rel=next]")
    next_url = urljoin(base_url, nxt.attributes["href"]) if nxt is not None and nxt.attributes.get("href") else None
    return rows, next_url


def parse_msedcl(html: str) -> tuple[list[dict], int | None]:
    tree = HTMLParser(html)
    posts: list[dict] = []
    for wrap in tree.css("div.pp-post-wrap"):
        a = wrap.css_first("h2.pp-post-title a[href]")
        if a is None:
            continue
        cls = wrap.attributes.get("class") or ""
        pm = re.search(r"\bpost-(\d+)\b", cls)
        date_node = wrap.css_first("span.pp-post-date")
        published = None
        if date_node is not None:
            raw = _text(date_node)
            for fmt in ("%B %d, %Y, %I:%M %p", "%B %d, %Y"):
                try:
                    published = datetime.strptime(raw, fmt).replace(tzinfo=IST)
                    break
                except ValueError:
                    continue
        posts.append({
            "post_id": pm.group(1) if pm else None,
            "title": _text(a),
            "url": a.attributes["href"],
            "published": published,
        })
    nav = tree.css_first("nav.pp-posts-pagination")
    total = None
    if nav is not None and (nav.attributes.get("data-total") or "").isdigit():
        total = int(nav.attributes["data-total"])
    return posts, total


def parse_niua(html: str, base_url: str = "https://niua.in/tenders") -> tuple[list[dict], str | None]:
    """Parse NIUA Drupal Views tender cards (title, dates, tender number, PDF links)."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for item in tree.css("div.views-row"):
        h5 = item.css_first("h5")
        if h5 is None:
            continue
        title = _text(h5)
        if not title:
            continue
        docs: list[dict] = []
        seen_urls: set[str] = set()
        for a in item.css("span.file a[href]") or item.css("a[href]"):
            href = a.attributes.get("href") or ""
            if ".pdf" not in href.lower():
                continue
            url = _abs_pdf(base_url, href)
            if url in seen_urls:
                continue
            seen_urls.add(url)
            docs.append({
                "title": _text(a) or title,
                "source_url": url,
                "type": "notice",
            })
        if not docs:
            continue
        published = None
        closing = None
        for col in item.css("div.col-md-4"):
            col_text = _text(col).lower()
            date_node = col.css_first("span.date-display-single")
            if date_node is None:
                continue
            iso_raw = date_node.attributes.get("content") or _text(date_node)
            dt = parse_datetime(iso_raw)
            if "date of issue" in col_text:
                published = dt
            elif "final date of submission" in col_text:
                closing = dt
        bid_no = None
        for p in item.css("p"):
            pt = _text(p)
            if not pt:
                continue
            bm = _BID_NO.search(pt)
            if bm:
                bid_no = bm.group(1)
            em = _EXTENDED_CLOSING.search(pt)
            if em:
                ext_raw = re.sub(r"^(?:mon|tues?|wed(?:nes)?|thurs?|fri|sat(?:ur)?|sun)(?:day)?\s+", "", em.group(1).strip(), flags=re.I)
                ext_raw = re.sub(r"(\d)(?:st|nd|rd|th)\b", r"\1", ext_raw, flags=re.I)
                ext_raw = re.sub(r"(\d)(am|pm)\b", r"\1 \2", ext_raw, flags=re.I)
                ext_dt = parse_datetime(ext_raw)
                if ext_dt is None:
                    for fmt in ("%d %B %Y %I:%M %p", "%d %b %Y %I:%M %p"):
                        try:
                            ext_dt = datetime.strptime(" ".join(ext_raw.split()), fmt).replace(tzinfo=IST)
                            break
                        except ValueError:
                            continue
                if ext_dt is not None:
                    closing = ext_dt
        rows.append({
            "title": title,
            "tender_number": bid_no,
            "published": published,
            "closing": closing,
            "url": docs[0]["source_url"],
            "documents": docs,
        })
    nxt = tree.css_first("li.pager-next a[href], ul.pager a[title*='next' i][href]")
    next_url = urljoin(base_url, nxt.attributes["href"]) if nxt is not None and nxt.attributes.get("href") else None
    return rows, next_url


def parse_usdma(html: str, base_url: str = "https://usdma.uk.gov.in/tenders-notices/") -> list[dict]:
    """Parse USDMA S3WaaS-style data-table-1 rows (S.No | Tender No | Description | Uploaded | View)."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for tr in tree.css("table.data-table-1 tbody tr"):
        tds = tr.css("td")
        if len(tds) < 5:
            continue
        tender_no = _text(tds[1]) or None
        title = _text(tds[2])
        if not title:
            continue
        published = parse_datetime(_text(tds[3]))
        link = tds[4].css_first("a[href]")
        href = link.attributes.get("href") if link is not None else None
        url = _abs_pdf(base_url, href) if href else base_url
        rows.append({
            "tender_number": tender_no,
            "title": title,
            "published": published,
            "url": url,
        })
    return rows


def parse_asdma(html: str, base_url: str = "https://asdma.assam.gov.in/document/tenders-0") -> list[dict]:
    """Parse ASDMA Drupal document tender cards."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for card in tree.css("div.documents"):
        a = card.css_first("div.documents_body a[href]")
        if a is None:
            continue
        title = clean_text(a.attributes.get("title") or _text(a), max_len=500)
        href = (a.attributes.get("href") or "").strip()
        if not title or not href:
            continue
        time_node = card.css_first("time.datetime")
        dt_raw = (time_node.attributes.get("datetime") or _text(time_node)) if time_node is not None else None
        published = parse_datetime(dt_raw)
        rows.append({
            "title": title,
            "url": urljoin(base_url, href),
            "published": published,
        })
    return rows


def parse_osdma(html: str, base_url: str = "https://www.osdma.org/all-tenders/") -> list[dict]:
    """Parse OSDMA All Tenders ticker/list items under ``div.bn-news li``."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for li in tree.css("div.bn-news li"):
        a = li.css_first("a[href]")
        if a is None:
            continue
        title = clean_text(re.sub(r"^\d+\s*\.\s*", "", _text(a)), max_len=500)
        href = (a.attributes.get("href") or "").strip()
        if not title or not href:
            continue
        url = _abs_pdf(base_url, href) if ".pdf" in href.lower() else urljoin(base_url, href)
        rfp_m = re.search(r"RFP\s*No\.?\s*:?\s*([A-Za-z0-9/._-]+)", title, re.I)
        rows.append({
            "title": title,
            "url": url,
            "tender_number": rfp_m.group(1) if rfp_m else None,
        })
    return rows


def parse_nhpc(html: str, base_url: str = "https://www.nhpcindia.com/welcome/tender") -> list[dict]:
    """Parse NHPC active tender cards under ``#nav-active-tender div.media-release-box``."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    boxes = tree.css("#nav-active-tender div.media-release-box") or tree.css("div.media-release-box")
    for box in boxes:
        title = None
        tender_no = None
        published = None
        location = None
        for p in box.css("p"):
            txt = _text(p)
            if not txt:
                continue
            low = txt.lower()
            if low.startswith("tender title"):
                title = clean_text(txt.split(":", 1)[1], max_len=500) if ":" in txt else None
            elif low.startswith("nit no.") or low.startswith("nit no"):
                raw_nit = txt.split(":", 1)[1].strip() if ":" in txt else ""
                dm = re.search(r"\bDated\s*:\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})", raw_nit, re.I)
                if dm:
                    published = parse_datetime(dm.group(1))
                    raw_nit = raw_nit[: dm.start()].strip()
                tender_no = clean_text(raw_nit, max_len=120) or None
            elif low.startswith("location"):
                location = clean_text(txt.split(":", 1)[1], max_len=200) if ":" in txt else None
        link = box.css_first("a[href*='tender_detail']") or box.css_first("a[href]")
        if not title or link is None:
            continue
        href = (link.attributes.get("href") or "").strip()
        if not href:
            continue
        rows.append({
            "title": title,
            "tender_number": tender_no,
            "published": published,
            "location": location,
            "url": urljoin(base_url, href),
        })
    return rows


def parse_nhai(html: str, base_url: str = "https://nhai.gov.in/nhai/node") -> list[dict]:
    """Parse NHAI Drupal Views teaser rows."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for item in tree.css("div.views-row"):
        a = item.css_first("h2.node__title a[href]")
        if a is None:
            continue
        title = _text(a)
        href = (a.attributes.get("href") or "").strip()
        if not title or not href:
            continue
        dt_node = item.css_first("span.field--name-created")
        published = None
        if dt_node is not None:
            raw_dt = re.sub(r"^[A-Za-z]+,\s*", "", _text(dt_node))
            for fmt in ("%m/%d/%Y - %H:%M", "%d/%m/%Y - %H:%M"):
                try:
                    published = datetime.strptime(raw_dt, fmt).replace(tzinfo=IST)
                    break
                except ValueError:
                    continue
        rows.append({
            "title": title,
            "url": urljoin(base_url, href),
            "published": published,
        })
    return rows


def parse_osdma(html: str, base_url: str = "https://www.osdma.org/all-tenders/") -> list[dict]:
    """Parse OSDMA All Tenders ticker/list items under ``div.bn-news li``."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for li in tree.css("div.bn-news li"):
        a = li.css_first("a[href]")
        if a is None:
            continue
        title = clean_text(re.sub(r"^\d+\s*\.\s*", "", _text(a)), max_len=500)
        href = (a.attributes.get("href") or "").strip()
        if not title or not href:
            continue
        url = _abs_pdf(base_url, href) if ".pdf" in href.lower() else urljoin(base_url, href)
        rfp_m = re.search(r"RFP\s*No\.?\s*:?\s*([A-Za-z0-9/._-]+)", title, re.I)
        rows.append({
            "title": title,
            "url": url,
            "tender_number": rfp_m.group(1) if rfp_m else None,
        })
    return rows


def parse_nhpc(html: str, base_url: str = "https://www.nhpcindia.com/welcome/tender") -> list[dict]:
    """Parse NHPC active tender cards under ``#nav-active-tender div.media-release-box``."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    boxes = tree.css("#nav-active-tender div.media-release-box") or tree.css("div.media-release-box")
    for box in boxes:
        title = None
        tender_no = None
        published = None
        location = None
        for p in box.css("p"):
            txt = _text(p)
            if not txt:
                continue
            low = txt.lower()
            if low.startswith("tender title"):
                title = clean_text(txt.split(":", 1)[1], max_len=500) if ":" in txt else None
            elif low.startswith("nit no.") or low.startswith("nit no"):
                raw_nit = txt.split(":", 1)[1].strip() if ":" in txt else ""
                dm = re.search(r"\bDated\s*:\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})", raw_nit, re.I)
                if dm:
                    published = parse_datetime(dm.group(1))
                    raw_nit = raw_nit[: dm.start()].strip()
                tender_no = clean_text(raw_nit, max_len=120) or None
            elif low.startswith("location"):
                location = clean_text(txt.split(":", 1)[1], max_len=200) if ":" in txt else None
        link = box.css_first("a[href*='tender_detail']") or box.css_first("a[href]")
        if not title or link is None:
            continue
        href = (link.attributes.get("href") or "").strip()
        if not href:
            continue
        rows.append({
            "title": title,
            "tender_number": tender_no,
            "published": published,
            "location": location,
            "url": urljoin(base_url, href),
        })
    return rows


def parse_nmcg(html: str, base_url: str = "https://nmcg.nic.in/tenders.aspx") -> list[dict]:
    """Parse NMCG tender table rows (S.No. | Subject | Published Date | Expiry Date | PDF)."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    for tr in tree.css("table tr"):
        cells = tr.css("td")
        if len(cells) < 4:
            continue
        sno = _text(cells[0])
        if not sno or not re.match(r"^\d+$", sno):
            continue
        title = clean_text(_text(cells[1]), max_len=500)
        published = parse_datetime(_text(cells[2]))
        closing = parse_datetime(_text(cells[3])) if len(cells) >= 4 else None
        link = tr.css_first("a[href]")
        if not title or link is None:
            continue
        href = (link.attributes.get("href") or "").strip()
        if not href:
            continue
        full_url = urljoin(base_url, href)
        fname = unquote(urlparse(full_url).path).rsplit("/", 1)[-1].removesuffix(".pdf")
        m_ref = re.search(r"\b((?:RFP|NIT)\s*No\.?\s*[:\-]?\s*[A-Za-z0-9./_-]+)", title, re.I)
        tender_no = clean_text(m_ref.group(1), max_len=120) if m_ref else clean_text(fname, max_len=120)
        docs = [{"title": title[:120], "type": "nit", "source_url": full_url}]
        rows.append({
            "title": title,
            "published": published,
            "closing": closing,
            "url": full_url,
            "tender_number": tender_no or None,
            "documents": docs,
        })
    return rows


def parse_afd(
    html: str,
    base_url: str = "https://tenders-afd.dgmarket.com/tenders/brandedNoticeList.do?locationISO=in",
) -> list[dict]:
    """Parse AFD dgMarket India notice table rows (Country | Notice Title | Published | Deadline)."""
    tree = HTMLParser(html)
    rows: list[dict] = []
    seen: set[str] = set()
    for tr in tree.css("table tr"):
        cells = tr.css("td")
        if len(cells) < 4:
            continue
        country = _text(cells[0])
        if country.lower() != "india":
            continue
        link = tr.css_first("a[href*='/tender/']") or tr.css_first("a[href]")
        if link is None:
            continue
        title = clean_text(_text(link) or _text(cells[1]), max_len=500)
        href = (link.attributes.get("href") or "").strip()
        if not title or not href:
            continue
        full_url = urljoin(base_url, href)
        if full_url in seen:
            continue
        seen.add(full_url)
        published = parse_datetime(_text(cells[2]))
        closing = parse_datetime(_text(cells[3]))
        m_id = re.search(r"/tender/(\d+)", full_url)
        tender_no = f"AFD-{m_id.group(1)}" if m_id else None
        rows.append({
            "title": title,
            "published": published,
            "closing": closing,
            "url": full_url,
            "tender_number": tender_no,
            "country": country,
        })
    return rows


# -- adapter -------------------------------------------------------------------

class NoticePagesAdapter:
    family = "notice_pages"

    def __init__(self, cfg: SourceConfig, http: HttpClient | None = None):
        self.cfg = cfg
        opts = cfg.options
        self.parser = str(opts.get("parser", "")).lower()
        if self.parser not in AUTHORITIES:
            raise ValueError(f"notice_pages: unknown parser {self.parser!r} ({cfg.id})")
        self.window_days = int(opts.get("window_days", 60))
        self.max_pages = int(opts.get("max_pages", 3))
        self.authority = opts.get("authority") or AUTHORITIES[self.parser]
        self.state = opts.get("state", STATE)
        self.meta = AdapterMeta(
            source_code=cfg.id, source_name=cfg.name, portal_family="notice_pages",
            base_url=cfg.base_url, region=cfg.region,
            crawl_delay=max(cfg.crawl_delay, 4.0),
            supports_documents=False, supports_results=False, supports_corrigenda=False,
            policy_notes="Public notice listing only; links point to the official PDFs/pages.",
        )
        self.http = http or HttpClient(min_delay=self.meta.crawl_delay)

    # -- public API ------------------------------------------------------------

    def fetch_outcome(self) -> FetchOutcome:
        outcome = FetchOutcome()
        try:
            getattr(self, f"_run_{self.parser}")(outcome)
        except Exception as exc:  # noqa: BLE001 - isolate source failures
            outcome.errors.append(f"{type(exc).__name__}: {exc}")
        return outcome

    def fetch_incremental(self, *, since: datetime | None = None):
        yield from self.fetch_outcome().tenders

    def healthcheck(self) -> dict[str, object]:
        started = datetime.now()
        ok, error = False, None
        try:
            res = self.http.get(self.cfg.base_url)
            if res.status_code != 200:
                error = f"HTTP {res.status_code}"
            elif self._has_rows(res.text):
                ok = True
            else:
                error = "expected notice rows missing"
        except Exception as exc:  # noqa: BLE001
            error = f"{type(exc).__name__}: {exc}"
        return {
            "source": self.meta.source_code, "ok": ok, "error": error,
            "checked_at": started.astimezone().isoformat(),
            "latency_ms": int((datetime.now() - started).total_seconds() * 1000),
        }

    def close(self) -> None:
        self.http.close()

    # -- internals -------------------------------------------------------------

    def _has_rows(self, html: str) -> bool:
        if self.parser == "mahagenco":
            return bool(parse_mahagenco(html, self.cfg.base_url))
        if self.parser == "mahatransco":
            return bool(parse_mahatransco(html, self.cfg.base_url)[0])
        if self.parser == "niua":
            return bool(parse_niua(html, self.cfg.base_url)[0])
        if self.parser == "usdma":
            return bool(parse_usdma(html, self.cfg.base_url))
        if self.parser == "asdma":
            return bool(parse_asdma(html, self.cfg.base_url))
        if self.parser == "nhai":
            return bool(parse_nhai(html, self.cfg.base_url))
        if self.parser == "osdma":
            return bool(parse_osdma(html, self.cfg.base_url))
        if self.parser == "nhpc":
            return bool(parse_nhpc(html, self.cfg.base_url))
        if self.parser == "nmcg":
            return bool(parse_nmcg(html, self.cfg.base_url))
        if self.parser == "afd":
            return bool(parse_afd(html, self.cfg.base_url))
        return bool(parse_msedcl(html)[0])

    def _get(self, url: str, outcome: FetchOutcome) -> str | None:
        res = self.http.get(url)
        if res.status_code != 200:
            outcome.errors.append(f"HTTP {res.status_code} for {url}")
            return None
        return res.text

    def _run_mahagenco(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_mahagenco(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no notices parsed from ul#tenderlst_1e; layout may have changed")
            return
        cutoff = now_ist() - timedelta(days=self.window_days)
        undated = 0
        for row in rows:
            if row["published"] is None:
                undated += 1
                continue
            if row["published"] < cutoff:
                continue
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url,
                source_id=row["pdf_key"], title=row["title"], official_url=row["url"],
                listing_url=url, authority=self.authority, published=row["published"],
                tender_number=row["notice_no"],
            ))
        outcome.notes.append(
            f"{len(rows)} notices on page; {len(outcome.tenders)} within {self.window_days}d; "
            f"{undated} without filename timestamp skipped"
        )

    def _run_mahatransco(self, outcome: FetchOutcome) -> None:
        url: str | None = self.cfg.base_url
        seen: set[str] = set()
        for page in range(1, self.max_pages + 1):
            if not url or url in seen:
                break
            seen.add(url)
            html = self._get(url, outcome)
            if html is None:
                return
            rows, nxt = parse_mahatransco(html, self.cfg.base_url)
            if not rows:
                if page == 1:
                    outcome.degraded = True
                    outcome.notes.append("no table rows parsed on first page; layout may have changed")
                break
            for r in rows:
                official = r["url"] or url
                slug = unquote(urlparse(official).path).rsplit("/", 1)[-1].removesuffix(".pdf")
                sid = f"{r['rfx_no']}-{slug}"
                outcome.tenders.append(build_tender(
                    source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                    title=r["title"], official_url=official, listing_url=url,
                    authority=self.authority, start=r["start"], closing=r["end"],
                    tender_number=r["rfx_no"] or None, department=r["zone"] or None,
                ))
            url = nxt

    def _run_msedcl(self, outcome: FetchOutcome) -> None:
        base = self.cfg.base_url.rstrip("/") + "/"
        cutoff = now_ist() - timedelta(days=self.window_days)
        for page in range(1, self.max_pages + 1):
            url = base if page == 1 else f"{base}page/{page}/"
            html = self._get(url, outcome)
            if html is None:
                return
            posts, total = parse_msedcl(html)
            if not posts:
                if page == 1:
                    outcome.degraded = True
                    outcome.notes.append("no posts parsed on first page; layout may have changed")
                break
            all_old = True
            for p in posts:
                if p["published"] is not None and p["published"] < cutoff:
                    continue
                all_old = False
                sid = f"post-{p['post_id']}" if p["post_id"] else p["url"]
                outcome.tenders.append(build_tender(
                    source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                    title=p["title"], official_url=p["url"], listing_url=url,
                    authority=self.authority, published=p["published"],
                ))
            if all_old or (total is not None and page >= total):
                break

    def _run_niua(self, outcome: FetchOutcome) -> None:
        url: str | None = self.cfg.base_url
        seen: set[str] = set()
        for page in range(1, self.max_pages + 1):
            if not url or url in seen:
                break
            seen.add(url)
            html = self._get(url, outcome)
            if html is None:
                return
            rows, nxt = parse_niua(html, self.cfg.base_url)
            if not rows:
                if page == 1:
                    outcome.degraded = True
                    outcome.notes.append("no tender cards parsed on first page; layout may have changed")
                break
            for r in rows:
                sid = unquote(urlparse(r["url"]).path).rsplit("/", 1)[-1].removesuffix(".pdf")
                outcome.tenders.append(build_tender(
                    source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                    title=r["title"], official_url=r["url"], listing_url=url,
                    authority=self.authority, published=r["published"], closing=r["closing"],
                    tender_number=r["tender_number"] or sid, state=self.state, documents=r["documents"],
                ))
            url = nxt

    def _run_usdma(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_usdma(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no table rows parsed from table.data-table-1; layout may have changed")
            return
        for r in rows:
            pdf_slug = urlparse(r["url"]).path.rsplit("/", 1)[-1].removesuffix(".pdf")
            sid = f"{r['tender_number']}-{pdf_slug}" if r["tender_number"] else pdf_slug
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, published=r["published"],
                tender_number=r["tender_number"], state=self.state,
            ))

    def _run_asdma(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_asdma(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no tender cards parsed from div.documents; layout may have changed")
            return
        for r in rows:
            sid = urlparse(r["url"]).path.rstrip("/").rsplit("/", 1)[-1]
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, published=r["published"], state=self.state,
            ))

    def _run_osdma(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_osdma(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no tender items parsed from div.bn-news; layout may have changed")
            return
        for r in rows:
            sid = unquote(urlparse(r["url"]).path).rstrip("/").rsplit("/", 1)[-1].removesuffix(".pdf")
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, tender_number=r["tender_number"] or sid, state=self.state,
            ))

    def _run_nhpc(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_nhpc(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no active tenders parsed from #nav-active-tender; layout may have changed")
            return
        for r in rows:
            sid = urlparse(r["url"]).path.rstrip("/").rsplit("/", 1)[-1]
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, published=r["published"],
                tender_number=r["tender_number"], department=r["location"], state=self.state,
            ))

    def _run_nhai(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_nhai(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no rows parsed from div.views-row; layout may have changed")
            return
        for r in rows:
            sid = urlparse(r["url"]).path.rstrip("/").rsplit("/", 1)[-1]
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, published=r["published"], state=self.state,
            ))

    def _run_osdma(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_osdma(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no tender items parsed from div.bn-news; layout may have changed")
            return
        for r in rows:
            sid = unquote(urlparse(r["url"]).path).rstrip("/").rsplit("/", 1)[-1].removesuffix(".pdf")
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, tender_number=r["tender_number"] or sid, state=self.state,
            ))

    def _run_nhpc(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_nhpc(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no active tenders parsed from #nav-active-tender; layout may have changed")
            return
        for r in rows:
            sid = urlparse(r["url"]).path.rstrip("/").rsplit("/", 1)[-1]
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, published=r["published"],
                tender_number=r["tender_number"], department=r["location"], state=self.state,
            ))

    def _run_nmcg(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_nmcg(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no tender rows parsed on nmcg.nic.in/tenders.aspx; layout may have changed")
            return
        for r in rows:
            sid = unquote(urlparse(r["url"]).path).rsplit("/", 1)[-1].removesuffix(".pdf")
            outcome.tenders.append(build_tender(
                source=self.meta.source_code, portal=self.meta.base_url, source_id=sid,
                title=r["title"], official_url=r["url"], listing_url=url,
                authority=self.authority, published=r["published"], closing=r["closing"],
                tender_number=r["tender_number"] or sid, state=self.state, documents=r["documents"],
            ))

    def _run_afd(self, outcome: FetchOutcome) -> None:
        url = self.cfg.base_url
        html = self._get(url, outcome)
        if html is None:
            return
        rows = parse_afd(html, url)
        if not rows:
            outcome.degraded = True
            outcome.notes.append("no India notices parsed from tenders-afd.dgmarket.com; layout may have changed")
            return
        for r in rows:
            sid = r["tender_number"] or urlparse(r["url"]).path.rstrip("/").rsplit("/", 1)[-1]
            outcome.tenders.append(build_tender(
                source=self.meta.source_code,
                portal="https://tenders-afd.dgmarket.com",
                source_id=sid,
                title=r["title"],
                official_url=r["url"],
                listing_url=url,
                authority=self.authority,
                published=r["published"],
                closing=r["closing"],
                tender_number=r["tender_number"],
                state="All India",
            ))
