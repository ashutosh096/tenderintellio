"""Unit tests for >2-day expired cleanup, adaptive batch step-down, and concurrent fetch."""

from __future__ import annotations

import asyncio
import gzip
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from scrapers.core.adaptive import (
    ADAPTIVE_BATCH_SIZES,
    apply_early_stop,
    fetch_portals_concurrently,
    run_adaptive_batches,
)
from scrapers.core.models import (
    CanonicalTender,
    DateInfo,
    ProcurementInfo,
    ProvenanceInfo,
    TenderIdentity,
)
from scrapers.core.store import TenderStore
from scrapers.pdf_extractor import cleanup_expired_storage


def _make_tender(
    source_id: str,
    tender_num: str,
    closing_at: datetime,
    *,
    now: datetime,
) -> CanonicalTender:
    cid = CanonicalTender.make_canonical_id(source_id, tender_num)
    tender = CanonicalTender(
        canonical_id=cid,
        identity=TenderIdentity(
            source=source_id,
            source_portal="https://example.gov.in",
            source_tender_id=tender_num,
            tender_number=tender_num,
        ),
        procurement=ProcurementInfo(title=f"Tender {tender_num}"),
        dates=DateInfo(
            published_at=now - timedelta(days=10),
            bid_submission_end=closing_at,
        ),
        status="active" if closing_at > now else "closed",
        provenance=ProvenanceInfo(
            official_source_url=f"https://example.gov.in/{tender_num}",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="test-1.0",
            content_hash="sha256:placeholder",
        ),
    )
    tender.provenance.content_hash = tender.compute_content_hash()
    return tender


def test_cleanup_preserves_closed_tenders_across_repeated_syncs(tmp_path: Path) -> None:
    now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)
    data_dir = tmp_path / "data"
    store = TenderStore(data_dir)

    t_old = _make_tender("niua_tenders", "CLOSED-3D", now - timedelta(days=3), now=now)
    t_recent = _make_tender("niua_tenders", "CLOSED-1D", now - timedelta(days=1), now=now)
    t_30d = _make_tender("niua_tenders", "CLOSED-30D", now - timedelta(days=30), now=now)
    t_active = _make_tender("niua_tenders", "ACTIVE-5D", now + timedelta(days=5), now=now)

    for tender in (t_old, t_recent, t_30d, t_active):
        store.upsert(tender)
    store.commit_state()

    pdfs_dir = tmp_path / "public" / "data" / "pdfs"
    docs_dir = data_dir / "documents"
    cache_path = data_dir / "pdf-cache.json"
    details_dir = tmp_path / "public" / "data" / "details"
    details_dir.mkdir(parents=True, exist_ok=True)
    extracted_dir = data_dir / "extracted-text"
    chunks_dir = data_dir / "indexes" / "chunks"
    extracted_dir.mkdir(parents=True, exist_ok=True)
    chunks_dir.mkdir(parents=True, exist_ok=True)

    cache_entries: dict[str, dict[str, dict]] = {}
    shard_map: dict[str, dict[str, dict]] = {}

    for tender in (t_old, t_recent, t_30d, t_active):
        cid = tender.canonical_id
        for root in (pdfs_dir, docs_dir):
            folder = root / cid
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "nit.pdf").write_bytes(b"%PDF-1.4\n%test\n")
        (extracted_dir / f"{cid}.json.gz").write_bytes(gzip.compress(b"{}"))
        (chunks_dir / f"{cid}.json.gz").write_bytes(gzip.compress(b"{}"))
        shard_name = f"{cid[:2].lower()}.json.gz"
        shard_map.setdefault(shard_name, {})[cid] = {"id": cid}
        cache_entries[cid] = {
            f"https://example.gov.in/{cid}.pdf": {"local_url": f"/data/pdfs/{cid}/nit.pdf"}
        }

    # Add an orphan shard not in store or search-docs
    (details_dir / "zz.json.gz").write_bytes(gzip.compress(json.dumps({"orphan123456": {"id": "orphan123456"}}).encode("utf-8")))
    cache_path.write_text(json.dumps(cache_entries), encoding="utf-8")

    search_docs = data_dir / "indexes" / "search-docs.json.gz"
    search_docs.parent.mkdir(parents=True, exist_ok=True)
    search_docs.write_bytes(
        gzip.compress(
            json.dumps([{"id": t.canonical_id} for t in (t_old, t_recent, t_30d, t_active)]).encode("utf-8")
        )
    )
    for shard_name, payload in shard_map.items():
        (details_dir / shard_name).write_bytes(gzip.compress(json.dumps(payload).encode("utf-8")))

    # Run default cleanup twice (simulating repeated syncs) -> zero closed tenders deleted!
    for _ in range(2):
        stats = cleanup_expired_storage(
            store,
            pdfs_dir=pdfs_dir,
            cache_path=cache_path,
            details_dirs=[details_dir],
            search_docs_paths=[search_docs],
            extra_pdfs_dirs=[docs_dir],
            now=now,
        )
        assert stats["pruned_store_tenders"] == 0

    for preserved in (t_old, t_recent, t_30d, t_active):
        assert store._tender_path(preserved.canonical_id).exists()
        assert preserved.canonical_id in store._state
        assert (pdfs_dir / preserved.canonical_id / "nit.pdf").exists()
        assert (docs_dir / preserved.canonical_id / "nit.pdf").exists()

    # Orphaned shard removed, indexed shards preserved
    assert not (details_dir / "zz.json.gz").exists()
    updated_cache = json.loads(cache_path.read_text(encoding="utf-8"))
    assert len(updated_cache) == 4


def test_adaptive_batch_step_down_and_early_stop() -> None:
    assert ADAPTIVE_BATCH_SIZES == (20, 15, 10, 5, 2)

    calls: list[int] = []

    def fetch_batch(offset: int, size: int) -> list[dict[str, str]]:
        calls.append(size)
        if size == 20:
            raise TimeoutError("simulated timeout on 20")
        if size == 15:
            # Fewer items than requested -> triggers step-down to 10
            return [{"canonical_id": f"id-{i}"} for i in range(offset, offset + 10)]
        if size == 10:
            # Fewer items than requested -> triggers step-down to 5
            return [{"canonical_id": f"id-{i}"} for i in range(offset, offset + 5)]
        if size == 5:
            # Fewer items than requested -> triggers step-down to 2
            return [{"canonical_id": f"id-{i}"} for i in range(offset, offset + 2)]
        # On size == 2, return empty to stop cascade cleanly
        return []

    res = run_adaptive_batches(fetch_batch)
    assert res.batch_history == [20, 15, 10, 5, 2]
    assert len(res.items) == 17
    assert len(res.errors) == 1
    assert "batch_size=20" in res.errors[0]

    # Test early-stop after 3 consecutive already-indexed tender IDs
    stream = [
        {"canonical_id": "new-1"},
        {"canonical_id": "old-1"},
        {"canonical_id": "new-2"},
        {"canonical_id": "old-2"},
        {"canonical_id": "old-3"},
        {"canonical_id": "old-4"},
        {"canonical_id": "new-3-unreachable"},
    ]
    filtered, early_stopped = apply_early_stop(
        stream,
        known_ids={"old-1", "old-2", "old-3", "old-4"},
        consecutive_known_stop=3,
    )
    assert early_stopped is True
    assert [x["canonical_id"] for x in filtered] == ["new-1", "new-2"]


def test_concurrent_multi_portal_semaphore_execution() -> None:
    lock = threading.Lock()
    active_global = 0
    peak_global = 0
    active_per_host: dict[str, int] = {}
    peak_per_host: dict[str, int] = {}

    tasks = [(f"host-{i % 6}.gov.in", (f"host-{i % 6}.gov.in", i)) for i in range(12)]

    def runner(payload: tuple[str, int]) -> int:
        nonlocal active_global, peak_global
        host, idx = payload
        with lock:
            active_global += 1
            peak_global = max(peak_global, active_global)
            active_per_host[host] = active_per_host.get(host, 0) + 1
            peak_per_host[host] = max(peak_per_host.get(host, 0), active_per_host[host])
        time.sleep(0.04)
        with lock:
            active_global -= 1
            active_per_host[host] -= 1
        return idx

    results = asyncio.run(fetch_portals_concurrently(tasks, runner, concurrency=5, max_per_host=1))
    assert sorted(results) == list(range(12))
    assert 2 <= peak_global <= 5
    assert all(cap == 1 for cap in peak_per_host.values())
