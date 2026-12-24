"""World Bank Procurement Notices (India) JSON API adapter.

Fetches open India procurement opportunities (IFB, REOI, SPN, GPN) from the
official public World Bank Search v2 API (``countrycode / project_ctry_code=IN``),
excluding already-awarded ``Contract Award`` rows.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from html import unescape
from typing import TYPE_CHECKING, Any, Iterator

from scrapers.core.adapter import AdapterMeta, FetchOutcome

if TYPE_CHECKING:
    from scrapers.core.registry import SourceConfig
from scrapers.core.http import HttpClient
from scrapers.core.models import (
    CanonicalTender,
    DateInfo,
    OrganizationInfo,
    GeographyInfo,
    ProcurementInfo,
    ProvenanceInfo,
    TenderDocument,
    TenderIdentity,
    canonical_id_for,
)
from scrapers.core.dates import IST, now_ist, parse_datetime
from scrapers.core.textutil import clean_text

API_BASE = "https://search.worldbank.org/api/v2/procnotices"
DETAIL_BASE = "https://projects.worldbank.org/en/projects-operations/procurement-detail"

_INDIAN_STATES = (
    "Andhra Pradesh",
    "Arunachal Pradesh",
    "Assam",
    "Bihar",
    "Chhattisgarh",
    "Delhi",
    "Goa",
    "Gujarat",
    "Haryana",
    "Himachal Pradesh",
    "Jammu and Kashmir",
    "Jharkhand",
    "Karnataka",
    "Kerala",
    "Ladakh",
    "Madhya Pradesh",
    "Maharashtra",
    "Manipur",
    "Meghalaya",
    "Mizoram",
    "Nagaland",
    "Odisha",
    "Puducherry",
    "Punjab",
    "Rajasthan",
    "Sikkim",
    "Tamil Nadu",
    "Telangana",
    "Tripura",
    "Uttar Pradesh",
    "Uttarakhand",
    "West Bengal",
)

_STATE_PATTERNS = [(re.compile(rf"\b{re.escape(s)}\b", re.I), s) for s in _INDIAN_STATES]


def _strip_html(raw: str | None) -> str:
    if not raw:
        return ""
    text = re.sub(r"<br\s*/?>", " ", raw, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    return clean_text(unescape(text), max_len=1600)


def _infer_state(*parts: str | None) -> str:
    hay = " ".join(p for p in parts if p)
    for pat, state in _STATE_PATTERNS:
        if pat.search(hay):
            return state
    return "All India"


def _parse_deadline(notice: dict[str, Any]) -> datetime | None:
    raw_date = str(notice.get("submission_deadline_date") or "").strip()
    if not raw_date:
        return None
    date_part = raw_date[:10]
    raw_time = str(notice.get("submission_deadline_time") or "").strip()
    if re.match(r"^\d{1,2}:\d{2}$", raw_time) and raw_time != "00:00":
        return parse_datetime(f"{date_part} {raw_time}")
    return parse_datetime(raw_date)


def _map_procurement_type(notice: dict[str, Any]) -> str:
    nt = str(notice.get("notice_type") or "").lower()
    grp = str(notice.get("procurement_group") or "").upper()
    if "expression of interest" in nt:
        return "eoi"
    if grp in {"CS", "NC"} or "consult" in nt:
        return "services"
    if grp == "CW":
        return "works"
    if grp == "GO":
        return "goods"
    return "unknown"


def parse_worldbank_notices(
    payload: dict[str, Any],
    *,
    source_code: str = "worldbank_india",
    portal_url: str = "https://projects.worldbank.org",
    listing_url: str = API_BASE,
    include_awards: bool = False,
    country_filter: str | None = "India",
) -> list[CanonicalTender]:
    """Parse a World Bank v2 procnotices JSON response into CanonicalTenders."""
    notices = payload.get("procnotices")
    if not isinstance(notices, list):
        return []
    scraped = now_ist()
    out: list[CanonicalTender] = []
    for item in notices:
        if not isinstance(item, dict):
            continue
        if country_filter:
            ctry = str(item.get("project_ctry_name") or "").strip()
            if ctry and ctry.lower() != country_filter.lower():
                continue
        notice_id = str(item.get("id") or "").strip()
        if not notice_id:
            continue
        notice_type = clean_text(str(item.get("notice_type") or ""), max_len=120) or "Procurement Notice"
        if not include_awards and notice_type.lower() == "contract award":
            continue
        project_id = clean_text(str(item.get("project_id") or ""), max_len=60) or None
        project_name = clean_text(str(item.get("project_name") or ""), max_len=300) or None
        bid_ref = clean_text(str(item.get("bid_reference_no") or ""), max_len=160) or None
        title = clean_text(str(item.get("bid_description") or ""), max_len=500)
        if not title:
            title = project_name or f"World Bank {notice_type} ({notice_id})"
        authority = (
            clean_text(str(item.get("contact_organization") or ""), max_len=240)
            or clean_text(str(item.get("contact_name") or ""), max_len=240)
            or "World Bank-Funded Project Agency (India)"
        )
        notice_text = _strip_html(item.get("notice_text"))
        contact_bits = [
            f"Contact: {clean_text(str(item.get('contact_name') or ''), max_len=120)}"
            if item.get("contact_name")
            else "",
            f"Email: {clean_text(str(item.get('contact_email') or ''), max_len=120)}"
            if item.get("contact_email")
            else "",
            f"Phone: {clean_text(str(item.get('contact_phone_no') or ''), max_len=60)}"
            if item.get("contact_phone_no")
            else "",
        ]
        desc_parts = [
            f"Project: {project_name} ({project_id})" if project_name and project_id else (project_name or ""),
            f"Notice Type: {notice_type}",
            f"Method: {clean_text(str(item.get('procurement_method_name') or ''), max_len=120)}"
            if item.get("procurement_method_name")
            else "",
            notice_text,
            " | ".join(b for b in contact_bits if b),
        ]
        description = clean_text(" — ".join(p for p in desc_parts if p), max_len=2000) or None
        published_at = parse_datetime(str(item.get("noticedate") or item.get("submission_date") or ""))
        closing_at = _parse_deadline(item)
        status = "closed" if (closing_at is not None and closing_at <= scraped) else "active"
        official_url = f"{DETAIL_BASE}/{notice_id}"
        tender = CanonicalTender(
            canonical_id=canonical_id_for(source_code, notice_id),
            identity=TenderIdentity(
                source=source_code,
                source_portal=portal_url,
                source_tender_id=notice_id,
                tender_number=bid_ref or notice_id,
                reference_number=project_id or bid_ref,
            ),
            procurement=ProcurementInfo(
                title=title,
                description=description,
                procurement_type=_map_procurement_type(item),
                tender_type=notice_type,
                contract_type=clean_text(str(item.get("procurement_method_name") or ""), max_len=120) or None,
                category=clean_text(str(item.get("procurement_group") or ""), max_len=60) or "World Bank Procurement",
            ),
            organization=OrganizationInfo(
                organization=authority,
                authority=authority,
            ),
            geography=GeographyInfo(
                state=_infer_state(project_name, title, str(item.get("contact_address") or "")),
                location_text=clean_text(str(item.get("contact_address") or ""), max_len=240) or None,
            ),
            dates=DateInfo(
                published_at=published_at,
                bid_submission_end=closing_at,
            ),
            documents=[
                TenderDocument(
                    title=f"World Bank Procurement Notice ({notice_id})",
                    type="notice",
                    source_url=official_url,
                )
            ],
            status=status,
            provenance=ProvenanceInfo(
                official_source_url=official_url,
                source_listing_url=listing_url,
                scraped_at=scraped,
                first_seen_at=scraped,
                last_seen_at=scraped,
                parser_version="worldbank-v2-1",
                content_hash="pending",
            ),
        )
        tender.provenance.content_hash = tender.compute_content_hash()
        out.append(tender)
    return out


class WorldBankAdapter:
    family = "worldbank"

    def __init__(self, cfg: SourceConfig, http: HttpClient | None = None):
        self.cfg = cfg
        opts = cfg.options
        self.api_url = str(opts.get("api_url") or API_BASE)
        raw_cc = str(opts.get("countrycode") or opts.get("country_code") or "IND").upper()
        self.country_code = "IN" if raw_cc == "IND" else raw_cc
        self.country_filter = "India" if self.country_code == "IN" else None
        self.rows_per_page = max(10, min(100, int(opts.get("rows_per_page", 50))))
        self.max_pages = max(1, min(10, int(opts.get("max_pages", 3))))
        self.include_awards = bool(opts.get("include_awards", False))
        self.meta = AdapterMeta(
            source_code=cfg.id,
            source_name=cfg.name,
            portal_family="worldbank",
            base_url=cfg.base_url,
            region=cfg.region,
            crawl_delay=max(cfg.crawl_delay, 2.0),
            supports_documents=False,
            supports_results=False,
            supports_corrigenda=False,
            policy_notes="Official World Bank Procurement Notices v2 API filtered to India.",
        )
        self.http = http or HttpClient(min_delay=self.meta.crawl_delay)

    def fetch_incremental(self, *, since: datetime | None = None) -> Iterator[CanonicalTender]:
        yield from self.fetch_outcome().tenders

    def fetch_outcome(
        self,
        *,
        max_items: int | None = None,
        known_ids: set[str] | None = None,
        consecutive_known_stop: int = 3,
    ) -> FetchOutcome:
        outcome = FetchOutcome()
        seen: set[str] = set()
        consecutive_known = 0
        try:
            for page in range(self.max_pages):
                os_offset = page * self.rows_per_page
                url = (
                    f"{self.api_url}?format=json"
                    f"&project_ctry_code={self.country_code}"
                    f"&rows={self.rows_per_page}&os={os_offset}&apilang=en"
                )
                res = self.http.get(url)
                if res.status_code != 200:
                    outcome.errors.append(f"HTTP {res.status_code} for {url}")
                    break
                payload = json.loads(res.text)
                batch = parse_worldbank_notices(
                    payload,
                    source_code=self.meta.source_code,
                    portal_url=self.meta.base_url,
                    listing_url=url,
                    include_awards=self.include_awards,
                    country_filter=self.country_filter,
                )
                if not payload.get("procnotices"):
                    if page == 0:
                        outcome.degraded = True
                        outcome.notes.append("empty procnotices list from World Bank API")
                    break
                for tender in batch:
                    if tender.canonical_id in seen:
                        continue
                    seen.add(tender.canonical_id)
                    if known_ids and tender.canonical_id in known_ids:
                        consecutive_known += 1
                        if consecutive_known >= consecutive_known_stop:
                            outcome.notes.append(
                                f"early-stop after {consecutive_known} consecutive already-indexed tenders"
                            )
                            return outcome
                        continue
                    consecutive_known = 0
                    outcome.tenders.append(tender)
                    if max_items is not None and len(outcome.tenders) >= max_items:
                        return outcome
        except Exception as exc:  # noqa: BLE001 - isolate source failures
            outcome.errors.append(f"{type(exc).__name__}: {exc}")
        return outcome

    def healthcheck(self) -> dict[str, object]:
        started = datetime.now()
        ok, error = False, None
        try:
            url = f"{self.api_url}?format=json&project_ctry_code={self.country_code}&rows=5&os=0&apilang=en"
            res = self.http.get(url)
            if res.status_code != 200:
                error = f"HTTP {res.status_code}"
            else:
                data = json.loads(res.text)
                if isinstance(data.get("procnotices"), list) and data["procnotices"]:
                    ok = True
                else:
                    error = "procnotices empty"
        except Exception as exc:  # noqa: BLE001
            error = f"{type(exc).__name__}: {exc}"
        return {
            "source": self.meta.source_code,
            "ok": ok,
            "error": error,
            "checked_at": started.astimezone().isoformat(),
            "latency_ms": int((datetime.now() - started).total_seconds() * 1000),
        }

    def close(self) -> None:
        self.http.close()
