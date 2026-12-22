"""Dynamic bid-records store, tracked companies, and company tender lookup."""

from __future__ import annotations

import gzip
import json
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from scrapers.core.dates import IST
from scrapers.core.store import TenderStore
from services.ai_analyzer import load_ehm_profile

BidStatus = Literal["Awarded", "Lost", "Pending", "Tech Rejected"]


class BidRecord(BaseModel):
    id: str
    tender_id: str | None = None
    tender_title: str
    organisation: str
    state: str | None = None
    portal: str | None = None
    value_lakhs: float = 0.0
    status: BidStatus = "Pending"
    l1_winner: str | None = None
    award_date: str | None = None
    created_at: str
    source: Literal["manual", "tender_action", "profile_seed"] = "manual"


class TrackedCompany(BaseModel):
    id: str
    name: str
    state: str | None = None
    category: str | None = None
    gstin: str | None = None
    is_own_company: bool = False
    notes: str | None = None
    tracked_bids: list[BidRecord] = Field(default_factory=list)
    created_at: str


def _extract_org_from_title(title: str) -> str:
    m = re.search(r"\(([^()]{3,80})\)\s*$", title.strip())
    if m:
        return m.group(1).strip()
    return "Procuring Authority"


def _seed_bids_from_profile(data_dir: Path) -> list[BidRecord]:
    profile = load_ehm_profile(data_dir)
    company_name = str(profile.get("companyName") or "EHM Consultancy Private Limited")
    now_iso = datetime.now(IST).isoformat()
    today_date = datetime.now(IST).strftime("%Y-%m-%d")
    seeded: list[BidRecord] = []
    for idx, proj in enumerate(profile.get("completed_projects") or []):
        title = str(proj.get("title") or "").strip()
        if not title:
            continue
        org = _extract_org_from_title(title)
        state = "Uttar Pradesh" if any(k in title.upper() for k in ("KANPUR", "UP", "CSJMU")) else "Central / Pan-India"
        val_l = float(proj.get("value_lakhs") or 0.0)
        seeded.append(
            BidRecord(
                id=f"seed-proj-{idx + 1}",
                tender_id=None,
                tender_title=title,
                organisation=org,
                state=state,
                portal="Official Tender",
                value_lakhs=val_l,
                status="Awarded",
                l1_winner=company_name,
                award_date=today_date,
                created_at=now_iso,
                source="profile_seed",
            )
        )
    return seeded


def load_bid_records(data_dir: Path) -> list[dict[str, Any]]:
    """Load persisted bid records, seeding once from EHM's verified completed_projects if missing."""
    path = data_dir / "bid-records.json"
    if path.exists():
        try:
            raw = json.loads(path.read_text("utf-8"))
            if isinstance(raw, list):
                return [BidRecord.model_validate(item).model_dump(mode="json") for item in raw]
        except Exception:  # noqa: BLE001
            pass
    seeded = [b.model_dump(mode="json") for b in _seed_bids_from_profile(data_dir)]
    save_bid_records(data_dir, seeded)
    return seeded


def save_bid_records(data_dir: Path, records: list[dict[str, Any]]) -> None:
    path = data_dir / "bid-records.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(records, indent=2, ensure_ascii=False), "utf-8")


def upsert_bid_record(data_dir: Path, payload: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Create or update one bid record cleanly."""
    existing = load_bid_records(data_dir)
    now_iso = datetime.now(IST).isoformat()
    bid_id = str(payload.get("id") or f"bid-{uuid.uuid4().hex[:10]}")
    title = str(payload.get("tender_title") or "").strip()
    if not title:
        raise ValueError("tender_title is required")
    org = str(payload.get("organisation") or "").strip() or "Procuring Authority"
    rec = BidRecord(
        id=bid_id,
        tender_id=str(payload["tender_id"]) if payload.get("tender_id") else None,
        tender_title=title,
        organisation=org,
        state=str(payload["state"]).strip() if payload.get("state") else None,
        portal=str(payload["portal"]).strip() if payload.get("portal") else None,
        value_lakhs=float(payload.get("value_lakhs") or 0.0),
        status=payload.get("status") or "Pending",
        l1_winner=str(payload["l1_winner"]).strip() if payload.get("l1_winner") else None,
        award_date=str(payload["award_date"]).strip() if payload.get("award_date") else None,
        created_at=str(payload.get("created_at") or now_iso),
        source=payload.get("source") or "manual",
    ).model_dump(mode="json")

    updated: list[dict[str, Any]] = []
    replaced = False
    for row in existing:
        if row.get("id") == bid_id or (rec.get("tender_id") and row.get("tender_id") == rec["tender_id"]):
            if not replaced:
                updated.append(rec)
                replaced = True
        else:
            updated.append(row)
    if not replaced:
        updated.insert(0, rec)
    save_bid_records(data_dir, updated)
    return rec, updated


def delete_bid_record(data_dir: Path, bid_id: str) -> list[dict[str, Any]]:
    existing = load_bid_records(data_dir)
    updated = [row for row in existing if row.get("id") != bid_id]
    save_bid_records(data_dir, updated)
    return updated


def load_tracked_companies(data_dir: Path) -> list[dict[str, Any]]:
    """Load saved tracked companies (seeding EHM Consultancy Private Limited once if absent)."""
    path = data_dir / "tracked-companies.json"
    if path.exists():
        try:
            raw = json.loads(path.read_text("utf-8"))
            if isinstance(raw, list):
                return [TrackedCompany.model_validate(c).model_dump(mode="json") for c in raw]
        except Exception:  # noqa: BLE001
            pass

    profile = load_ehm_profile(data_dir)
    ehm = TrackedCompany(
        id="ehm-consultancy",
        name=str(profile.get("companyName") or "EHM Consultancy Private Limited"),
        state="Uttar Pradesh",
        category="Environmental, Climate, GIS & Hydrogeological Consultancy",
        gstin=None,
        is_own_company=True,
        notes=str(profile.get("headquarters") or "Kanpur, Uttar Pradesh"),
        tracked_bids=[],
        created_at=datetime.now(IST).isoformat(),
    ).model_dump(mode="json")
    save_tracked_companies(data_dir, [ehm])
    return [ehm]


def save_tracked_companies(data_dir: Path, companies: list[dict[str, Any]]) -> None:
    path = data_dir / "tracked-companies.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(companies, indent=2, ensure_ascii=False), "utf-8")


def add_tracked_company(data_dir: Path, payload: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    name = str(payload.get("name") or "").strip()
    if not name:
        raise ValueError("Company name is required")
    existing = load_tracked_companies(data_dir)
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or uuid.uuid4().hex[:8]
    cid = str(payload.get("id") or slug)
    now_iso = datetime.now(IST).isoformat()
    tracked_bids = [
        BidRecord.model_validate(
            {
                "id": b.get("id") or f"{cid}-bid-{i + 1}",
                "created_at": b.get("created_at") or now_iso,
                "organisation": b.get("organisation") or "Procuring Authority",
                "tender_title": b.get("tender_title") or "Tracked Bid",
                **b,
            }
        ).model_dump(mode="json")
        for i, b in enumerate(payload.get("tracked_bids") or [])
        if isinstance(b, dict)
    ]
    comp = TrackedCompany(
        id=cid,
        name=name,
        state=str(payload["state"]).strip() if payload.get("state") else None,
        category=str(payload["category"]).strip() if payload.get("category") else None,
        gstin=str(payload["gstin"]).strip().upper() if payload.get("gstin") else None,
        is_own_company=bool(payload.get("is_own_company", False)),
        notes=str(payload["notes"]).strip() if payload.get("notes") else None,
        tracked_bids=tracked_bids,
        created_at=str(payload.get("created_at") or now_iso),
    ).model_dump(mode="json")

    updated = [c for c in existing if c.get("id") != cid and c.get("name", "").lower() != name.lower()]
    updated.insert(0, comp)
    save_tracked_companies(data_dir, updated)
    return comp, updated


def _iter_award_records(data_dir: Path) -> list[BidRecord]:
    """Extract any published AOC/award records from the local tender store, details shards, or tenders.jsonl."""
    out: list[BidRecord] = []
    seen_ids: set[str] = set()
    store = TenderStore(data_dir)
    for cid in sorted(store._state):  # noqa: SLF001
        t = store.existing(cid)
        if t is None:
            continue
        winner = None
        award_val_lakhs = round((t.financial.estimated_value or 0.0) / 1e5, 2)
        if getattr(t, "award", None) and getattr(t.award, "winning_bidder", None):
            winner = str(t.award.winning_bidder)
            if getattr(t.award, "award_value", None):
                award_val_lakhs = round(float(t.award.award_value) / 1e5, 2)
        if not winner:
            continue
        seen_ids.add(t.canonical_id)
        out.append(
            BidRecord(
                id=f"aoc-{t.canonical_id}",
                tender_id=t.canonical_id,
                tender_title=t.procurement.title,
                organisation=t.organization.authority or t.organization.organization or "Authority",
                state=t.geography.state,
                portal=t.identity.source,
                value_lakhs=award_val_lakhs,
                status="Awarded",
                l1_winner=winner,
                award_date=t.dates.bid_opening_at.strftime("%Y-%m-%d") if t.dates.bid_opening_at else None,
                created_at=t.provenance.scraped_at.isoformat(),
                source="manual",
            )
        )

    tenders_jsonl = data_dir / "tenders.jsonl"
    if tenders_jsonl.is_file():
        try:
            for line in tenders_jsonl.read_text("utf-8").splitlines():
                if not line.strip():
                    continue
                row = json.loads(line)
                tid = str(row.get("canonical_id") or row.get("id") or "")
                aw = row.get("award")
                if not isinstance(aw, dict) or not aw.get("winning_bidder") or tid in seen_ids:
                    continue
                seen_ids.add(tid)
                val = aw.get("award_value") or row.get("value") or 0
                out.append(
                    BidRecord(
                        id=f"aoc-{tid or len(out)}",
                        tender_id=tid or None,
                        tender_title=str(row.get("title") or tid),
                        organisation=str(row.get("authority") or "Procuring Authority"),
                        state=row.get("state"),
                        portal=row.get("source"),
                        value_lakhs=round(float(val) / 1e5, 2) if val else 0.0,
                        status="Awarded",
                        l1_winner=str(aw["winning_bidder"]).strip(),
                        award_date=None,
                        created_at=datetime.now(IST).isoformat(),
                        source="manual",
                    )
                )
        except Exception:  # noqa: BLE001
            pass

    # Also check details shards for award blobs if not already seen
    det_dir = data_dir / "details"
    if det_dir.is_dir():
        for shard_file in sorted(det_dir.glob("*.json.gz")):
            try:
                shard = json.loads(gzip.decompress(shard_file.read_bytes()))
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(shard, dict):
                continue
            for tid, det in shard.items():
                if tid in seen_ids or not isinstance(det, dict):
                    continue
                aw = det.get("award")
                if not isinstance(aw, dict) or not aw.get("winning_bidder"):
                    continue
                winner = str(aw["winning_bidder"]).strip()
                val = aw.get("award_value") or det.get("value") or 0
                out.append(
                    BidRecord(
                        id=f"aoc-{tid}",
                        tender_id=tid,
                        tender_title=str(det.get("title") or tid),
                        organisation=str(det.get("authority") or "Procuring Authority"),
                        state=det.get("state"),
                        portal=det.get("source"),
                        value_lakhs=round(float(val) / 1e5, 2) if val else 0.0,
                        status="Awarded",
                        l1_winner=winner,
                        award_date=None,
                        created_at=str(det.get("first_seen_at") or datetime.now(IST).isoformat()),
                        source="manual",
                    )
                )
    return out


def _summarize_company(
    comp: dict[str, Any],
    bids: list[dict[str, Any]],
    *,
    is_tracked: bool,
) -> dict[str, Any]:
    total = len(bids)
    awarded = sum(1 for b in bids if b.get("status") == "Awarded")
    decided = sum(1 for b in bids if b.get("status") in {"Awarded", "Lost", "Tech Rejected"})
    win_rate = round((awarded / decided) * 100) if decided > 0 else 0
    total_awarded_lakhs = round(
        sum(float(b.get("value_lakhs") or 0.0) for b in bids if b.get("status") == "Awarded"),
        2,
    )
    return {
        "id": comp["id"],
        "name": comp["name"],
        "state": comp.get("state"),
        "category": comp.get("category"),
        "gstin": comp.get("gstin"),
        "is_own_company": bool(comp.get("is_own_company", False)),
        "is_tracked": is_tracked,
        "notes": comp.get("notes"),
        "bid_count": total,
        "awarded_count": awarded,
        "win_rate": win_rate,
        "total_awarded_lakhs": total_awarded_lakhs,
        "bids": bids,
    }


def search_companies(data_dir: Path, query: str) -> list[dict[str, Any]]:
    """Search saved tracked companies, bid_records, and local tender AOC/award records."""
    q = query.strip().lower()
    tracked = load_tracked_companies(data_dir)
    bid_records = load_bid_records(data_dir)
    aoc_records = [r.model_dump(mode="json") for r in _iter_award_records(data_dir)]
    profile = load_ehm_profile(data_dir)
    own_name = str(profile.get("companyName") or "EHM Consultancy Private Limited")

    by_key: dict[str, dict[str, Any]] = {}

    # 1. Tracked companies
    for c in tracked:
        key = c["name"].strip().lower()
        bids = list(bid_records) if c.get("is_own_company") else list(c.get("tracked_bids") or [])
        by_key[key] = _summarize_company(c, bids, is_tracked=True)

    # 2. Dynamically discovered competitors / winners from bid_records & AOC awards
    extra_bids_by_name: dict[str, list[dict[str, Any]]] = {}
    for row in bid_records + aoc_records:
        winner = str(row.get("l1_winner") or "").strip()
        if not winner:
            continue
        wkey = winner.lower()
        if wkey == own_name.lower() or ("ehm" in own_name.lower() and "ehm" in wkey):
            continue
        extra_bids_by_name.setdefault(wkey, []).append(
            {
                **row,
                "status": "Awarded",
            }
        )

    for wkey, wbids in extra_bids_by_name.items():
        display = str(wbids[0].get("l1_winner") or wkey)
        if wkey in by_key:
            merged_bids = by_key[wkey]["bids"] + wbids
            by_key[wkey] = _summarize_company(by_key[wkey], merged_bids, is_tracked=True)
        else:
            slug = re.sub(r"[^a-z0-9]+", "-", wkey).strip("-") or "company"
            by_key[wkey] = _summarize_company(
                {
                    "id": slug,
                    "name": display,
                    "state": wbids[0].get("state"),
                    "category": "Winning Bidder (from Bid History / AOC)",
                },
                wbids,
                is_tracked=False,
            )

    all_entries = list(by_key.values())
    if not q:
        return sorted(all_entries, key=lambda c: (not c["is_own_company"], -c["bid_count"], c["name"]))

    matched = [
        c
        for c in all_entries
        if q in c["name"].lower()
        or (c.get("gstin") and q in c["gstin"].lower())
        or (c.get("category") and q in c["category"].lower())
        or (c.get("state") and q in c["state"].lower())
        or any(
            q in str(b.get("tender_title") or "").lower()
            or q in str(b.get("organisation") or "").lower()
            for b in c["bids"]
        )
    ]
    return sorted(matched, key=lambda c: (not c["name"].lower().startswith(q), -c["bid_count"], c["name"]))
