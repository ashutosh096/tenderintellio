from __future__ import annotations

import gzip
import json

from scrapers.adapters.gem import is_allowed_gem_doc
from scrapers.adapters.notice_pages import parse_afd
from services.live_fetcher import create_tender_from_pdf
from services.tender_index import TenderIndexStore, apply_emd_value_fallback, deduplicate_index_docs


def test_gem_smart_bid_filtering():
    # Services & Service Bunch -> allowed
    assert is_allowed_gem_doc({"b_type": [1], "b_is_bunch": [1], "b_cat_id": ["services_home_cust"], "is_rc_bid": [0]})
    assert is_allowed_gem_doc({"b_type": [1], "b_is_bunch": [4], "b_cat_id": ["services_env_eia"], "is_rc_bid": [0]})
    # BOQ Bids -> allowed
    assert is_allowed_gem_doc({"b_type": [0], "b_is_boq": [1], "b_cat_id": ["home_boq_boql_boql_boq"], "is_rc_bid": [0]})
    # Product Custom Bid/RAs -> allowed
    assert is_allowed_gem_doc({"b_type": [0], "b_is_custom_item": [1], "b_cat_id": ["home_univ_univ_univ_univ"], "is_rc_bid": [0]})
    # Standard Commodity Product Bid/RAs -> skipped
    assert not is_allowed_gem_doc({"b_type": [0], "b_is_custom_item": [0], "b_is_boq": None, "b_cat_id": ["home_stru_plum_fauc"], "is_rc_bid": [0]})
    # Rate Contract Bids -> skipped
    assert not is_allowed_gem_doc({"b_type": [1], "b_cat_id": ["services_home"], "is_rc_bid": [1]})


def test_emd_value_fallback_and_cross_portal_dedupe():
    docs = [
        {
            "id": "a1",
            "title": "River Basin EIA & GIS Consultancy",
            "source": "cppp_state",
            "ref": "NMCG/EIA/2026-01",
            "closing_at": "2027-02-01T17:00+05:30",
            "value": None,
            "emd": 200_000,
            "url": "https://eprocure.gov.in/cppp/a1",
        },
        {
            "id": "a2",
            "title": "River Basin EIA & GIS Consultancy",
            "source": "cppp_epublish",
            "ref": "NMCG/EIA/2026-01",
            "closing_at": "2027-02-01T17:00+05:30",
            "value": 0,
            "emd": 200_000,
            "documents": [{"title": "NIT.pdf", "source_url": "https://eprocure.gov.in/nit.pdf"}],
            "url": "https://eprocure.gov.in/epublish/a2",
        },
    ]
    deduped = deduplicate_index_docs(docs)
    assert len(deduped) == 1
    row = deduped[0]
    assert row["id"] == "a2"  # richer record wins
    assert row["value"] == 10_000_000.0  # 200,000 * 50
    assert row["value_estimated_from_emd"] is True
    assert row["also_seen_on"][0]["source"] == "cppp_state"

    explicit = apply_emd_value_fallback({"id": "b1", "value": 5_000_000, "emd": 200_000})
    assert explicit["value"] == 5_000_000
    assert "value_estimated_from_emd" not in explicit


def test_parse_afd_filters_india():
    html = """
    <table>
      <tr><th>Country</th><th>Notice Title</th><th>Published</th><th>Deadline</th></tr>
      <tr>
        <td>India</td>
        <td><a href="/tender/118735222">Technical Assistance Programme to assist SIDBI</a></td>
        <td>Dec 3, 2026</td>
        <td>Jan 8, 2027</td>
      </tr>
      <tr>
        <td>Kenya</td>
        <td><a href="/tender/118735999">Other Country Notice</a></td>
        <td>Dec 4, 2026</td>
        <td>Jan 9, 2027</td>
      </tr>
    </table>
    """
    rows = parse_afd(html)
    assert len(rows) == 1
    assert rows[0]["tender_number"] == "AFD-118735222"
    assert rows[0]["url"] == "https://tenders-afd.dgmarket.com/tender/118735222"


def test_create_tender_from_pdf_persists_to_sqlite(tmp_path):
    from pypdf import PdfWriter

    root = tmp_path
    data_dir = tmp_path / "data"
    (data_dir / "indexes").mkdir(parents=True)
    (root / "apps" / "web" / "public" / "data" / "index").mkdir(parents=True)
    seed_blob = gzip.compress(json.dumps([]).encode("utf-8"))
    (data_dir / "indexes" / "search-docs.json.gz").write_bytes(seed_blob)
    (root / "apps" / "web" / "public" / "data" / "index" / "search-docs.json.gz").write_bytes(seed_blob)

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    pdf_path = tmp_path / "sample.pdf"
    with pdf_path.open("wb") as fh:
        writer.write(fh)

    store = TenderIndexStore(root=root, data_dir=data_dir)
    res = create_tender_from_pdf(
        pdf_path.read_bytes(),
        filename="EHM_Watershed_Consultancy_RFP.pdf",
        root=root,
        data_dir=data_dir,
        index_store=store,
        title_override="Watershed Restoration & GIS Mapping RFP",
        authority_override="National Mission for Clean Ganga",
    )
    assert res["ok"] is True
    tid = res["id"]
    found = store.query_tenders(q="Watershed Restoration", limit=10)
    assert any(item["id"] == tid for item in found["items"])
