"""Unit tests for pure-Python PDF criteria extraction and document caching."""

from io import BytesIO
from pathlib import Path

from pypdf import PdfWriter

from scrapers.core.models import (
    CanonicalTender,
    ProvenanceInfo,
    TenderDocument,
    TenderIdentity,
)
from scrapers.core.store import TenderStore
from scrapers.pdf_extractor import (
    classify_document_category,
    discover_pdfs_on_detail_html,
    extract_criteria_from_text,
    extract_pdfs_for_store,
    extract_reference_number,
)


def _blank_pdf_bytes() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_extract_criteria_from_text():
    sample = """
    Notice Inviting Tender
    Estimated Cost: Rs. 2.50 Crore
    Earnest Money Deposit (EMD): Rs. 5,00,000
    Tender Document Fee: Rs. 5,900
    Last date for submission: 29-12-2026 05:00 PM
    Bid Opening Date: 30-12-2026 11:00 AM
    Pre-Bid Meeting Date: 22-12-2026 03:00 PM
    Eligibility Criteria: Bidder must have Average Annual Turnover of at least Rs. 1.50 Crore in the last 3 financial years.
    Bidder should have minimum 5 years of experience in solid waste management projects.
    MSME / Startup firms are exempted from EMD and prior turnover criteria.
    """
    got = extract_criteria_from_text(sample)
    assert got["estimated_value"] == 25_000_000.0
    assert got["emd_amount"] == 500_000.0
    assert got["tender_fee"] == 5_900.0
    assert got["bid_submission_end"] is not None
    assert got["bid_opening_at"] is not None
    assert got["pre_bid_meeting_at"] is not None
    assert "turnover" in str(got["turnover_requirement_text"]).lower()
    assert "5 years of experience" in str(got["experience_requirement_text"]).lower()
    assert "msme" in str(got["prequalification_text"]).lower()


def test_classify_document_category():
    assert classify_document_category("Corrigendum - I.pdf", "notice", "https://x.in/Corrigendum.pdf") == "Work Item Documents"
    assert classify_document_category("RFP_Sample.pdf", "nit", "https://x.in/RFP.pdf") == "NIT Documents"
    assert classify_document_category("Portal Page", "snapshot", "https://x.in/tender.html") == "Tender Page Snapshot"


def test_extract_pdfs_for_store_caches_and_updates(tmp_path: Path):
    from datetime import datetime
    from scrapers.core.dates import IST

    store = TenderStore(tmp_path / "data")
    now = datetime.now(tz=IST)
    t = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id("niua_tenders", "rfp-1"),
        identity=TenderIdentity(source="niua_tenders", source_portal="https://niua.in/tenders", source_tender_id="rfp-1"),
        procurement={"title": "RFP Sample"},
        documents=[TenderDocument(title="RFP Sample.pdf", type="notice", source_url="https://niua.in/RFP_Sample.pdf")],
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/RFP_Sample.pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="test",
            content_hash="pending",
        ),
    )
    t.provenance.content_hash = t.compute_content_hash()
    store.upsert(t)
    store.commit_state()

    pdf_bytes = _blank_pdf_bytes()

    class FakeHttp:
        def download(self, url: str, *, max_bytes: int) -> bytes:
            return pdf_bytes

        def close(self) -> None:
            pass

    pdfs_dir = tmp_path / "web_pdfs"
    cache_path = tmp_path / "data/pdf-cache.json"
    stats = extract_pdfs_for_store(store, pdfs_dir=pdfs_dir, cache_path=cache_path, limit=5, http=FakeHttp())
    assert stats["processed"] == 1
    assert stats["downloaded"] == 1
    cached_file = pdfs_dir / t.canonical_id / "RFP_Sample.pdf"
    assert cached_file.exists()
    updated = store.existing(t.canonical_id)
    assert updated is not None
    assert updated.documents[0].text_extracted is True
    assert updated.documents[0].file_size == len(pdf_bytes)


def test_extract_reference_number_and_detail_discovery():
    txt = "National Institute of Urban Affairs\nRFP No.: NIUA/UrbanShift/Ti-SAMP/2026-27/04\nDate: 04.12.2026"
    assert extract_reference_number(txt) == "NIUA/UrbanShift/Ti-SAMP/2026-27/04"

    html = """
    <html><body>
      <header><a href="/gallery/rules.pdf">Rules</a></header>
      <main>
        <a href="/assests/pzi_public/tender_tendermaster/abc123.pdf">Download PDF</a>
      </main>
    </body></html>
    """
    docs = discover_pdfs_on_detail_html(html, "https://www.nhpcindia.com/welcome/tender_detail/9966", "Test Tender")
    assert len(docs) == 1
    assert docs[0].title == "Test Tender"
    assert docs[0].source_url == "https://www.nhpcindia.com/assests/pzi_public/tender_tendermaster/abc123.pdf"

    outside_main = """
    <html><body>
      <main><p>Details below</p></main>
      <div class="tender_detail">
        <table><tr><td><a href="/assests/pzi_public/tender_tendermaster/nhpc_nit.pdf">NIT Document</a></td></tr></table>
      </div>
    </body></html>
    """
    docs2 = discover_pdfs_on_detail_html(outside_main, "https://www.nhpcindia.com/welcome/tender_detail/1001", "NHPC NIT")
    assert len(docs2) == 1
    assert docs2[0].source_url == "https://www.nhpcindia.com/assests/pzi_public/tender_tendermaster/nhpc_nit.pdf"


def test_cleanup_expired_storage_prunes_pdfs_cache_and_orphans(tmp_path: Path):
    import gzip
    import json
    from datetime import datetime, timedelta
    from scrapers.core.dates import IST
    from scrapers.pdf_extractor import cleanup_expired_storage, load_pdf_cache

    store = TenderStore(tmp_path / "data")
    now = datetime.now(tz=IST)
    active = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id("niua_tenders", "active-1"),
        identity=TenderIdentity(source="niua_tenders", source_portal="https://niua.in", source_tender_id="active-1"),
        procurement={"title": "Active Climate RFP"},
        dates={"bid_submission_end": now + timedelta(days=5)},
        status="active",
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/a.pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="test",
            content_hash="pending",
        ),
    )
    old_expired = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id("niua_tenders", "expired-1"),
        identity=TenderIdentity(source="niua_tenders", source_portal="https://niua.in", source_tender_id="expired-1"),
        procurement={"title": "Old Expired RFP"},
        dates={"bid_submission_end": now - timedelta(days=10)},
        status="closed",
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/b.pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="test",
            content_hash="pending",
        ),
    )
    for t in (active, old_expired):
        t.provenance.content_hash = t.compute_content_hash()
        store.upsert(t)
    store.commit_state()

    pdfs_dir = tmp_path / "public/pdfs"
    (pdfs_dir / active.canonical_id).mkdir(parents=True)
    (pdfs_dir / active.canonical_id / "a.pdf").write_bytes(b"%PDF-1.4")
    (pdfs_dir / old_expired.canonical_id).mkdir(parents=True)
    (pdfs_dir / old_expired.canonical_id / "b.pdf").write_bytes(b"%PDF-1.4")

    cache_path = tmp_path / "data/pdf-cache.json"
    cache_path.write_text(
        json.dumps(
            {
                active.canonical_id: {"https://niua.in/a.pdf": {"local_url": f"/data/pdfs/{active.canonical_id}/a.pdf"}},
                old_expired.canonical_id: {"https://niua.in/b.pdf": {"local_url": f"/data/pdfs/{old_expired.canonical_id}/b.pdf"}},
            }
        ),
        "utf-8",
    )

    search_docs = tmp_path / "data/indexes/search-docs.json.gz"
    search_docs.parent.mkdir(parents=True)
    search_docs.write_bytes(gzip.compress(json.dumps([{"id": active.canonical_id}]).encode("utf-8")))

    details_dir = tmp_path / "public/details"
    details_dir.mkdir(parents=True)
    keep_shard = details_dir / f"{active.canonical_id[:2]}.json.gz"
    keep_shard.write_bytes(
        gzip.compress(json.dumps({active.canonical_id: {"documents": []}, "deadbeef" * 3: {"documents": []}}).encode())
    )
    orphan_shard = details_dir / "zz.json.gz"
    orphan_shard.write_bytes(gzip.compress(json.dumps({"zz" + "0" * 22: {}}).encode()))

    stats = cleanup_expired_storage(
        store,
        pdfs_dir=pdfs_dir,
        cache_path=cache_path,
        details_dirs=[details_dir],
        search_docs_paths=[search_docs],
        expired_grace_days=7,
        now=now,
    )

    assert stats["removed_pdf_dirs"] == 1
    assert stats["pruned_cache_entries"] == 1
    assert stats["removed_shards"] == 1
    assert (pdfs_dir / active.canonical_id).exists()
    assert not (pdfs_dir / old_expired.canonical_id).exists()
    assert not orphan_shard.exists()
    kept_cache = load_pdf_cache(cache_path)
    assert list(kept_cache.keys()) == [active.canonical_id]
    kept_payload = json.loads(gzip.decompress(keep_shard.read_bytes()))
    assert list(kept_payload.keys()) == [active.canonical_id]


def test_extract_pdfs_ehm_only_filters_low_score_and_keeps_relevant(tmp_path: Path):
    from datetime import datetime, timedelta
    from pypdf import PdfWriter
    from io import BytesIO
    from scrapers.core.dates import IST
    from scrapers.core.models import TenderDocument
    from scrapers.pdf_extractor import extract_pdfs_for_store

    store = TenderStore(tmp_path / "data")
    now = datetime.now(tz=IST)

    relevant = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id("niua_tenders", "ehm-1"),
        identity=TenderIdentity(source="niua_tenders", source_portal="https://niua.in", source_tender_id="ehm-1"),
        procurement={"title": "Consultancy for Sewage Treatment Plant EIA & GIS Watershed Assessment", "category": "Consultancy"},
        organization={"authority": "NIUA"},
        geography={"state": "Uttar Pradesh"},
        financial={"estimated_value": 5000000},
        dates={"bid_submission_end": now + timedelta(days=14)},
        status="active",
        documents=[TenderDocument(title="RFP.pdf", source_url="https://niua.in/rfp.pdf", type="nit")],
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/rfp.pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="test",
            content_hash="pending",
        ),
    )
    irrelevant = CanonicalTender(
        canonical_id=CanonicalTender.make_canonical_id("niua_tenders", "low-1"),
        identity=TenderIdentity(source="niua_tenders", source_portal="https://niua.in", source_tender_id="low-1"),
        procurement={"title": "Purchase of Desk Chairs and Office Stationery"},
        dates={"bid_submission_end": now + timedelta(days=14)},
        status="active",
        documents=[TenderDocument(title="Stationery.pdf", source_url="https://niua.in/stat.pdf", type="nit")],
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/stat.pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="test",
            content_hash="pending",
        ),
    )
    for t in (relevant, irrelevant):
        t.provenance.content_hash = t.compute_content_hash()
        store.upsert(t)
    store.commit_state()

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    class StubHttp:
        def __init__(self):
            self.urls: list[str] = []

        def download(self, url: str, max_bytes: int = 0) -> bytes:
            self.urls.append(url)
            return pdf_bytes

        def close(self) -> None:
            pass

    stub = StubHttp()
    stats = extract_pdfs_for_store(
        store,
        pdfs_dir=tmp_path / "pdfs",
        cache_path=tmp_path / "data/pdf-cache.json",
        limit=10,
        http=stub,
        ehm_only=True,
        min_fit_score=50,
    )
    assert stats["processed"] == 1
    assert stub.urls == ["https://niua.in/rfp.pdf"]
