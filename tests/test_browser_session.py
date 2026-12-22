"""Unit tests for Group 4 browser-session parsers."""

import json
from datetime import datetime
from pathlib import Path

from scrapers.browser_session import (
    gem_docs_to_tenders,
    parse_bee_browser_table,
    parse_cgwb_browser_table,
    parse_gem_dom_cards,
    parse_gepnic_browser_tables,
    parse_gepnic_vue_detail,
    parse_ndma_browser_table,
    parse_niti_browser_table,
)
from scrapers.core.dates import IST

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def test_gem_docs_to_tenders_reuses_gem_mapping():
    docs = json.loads((FIXTURES / "gem" / "all-bids-data-solr.json").read_text())
    tenders = gem_docs_to_tenders(docs, source_id="gem_browser")
    assert len(tenders) >= 1
    t = tenders[0]
    assert t.identity.source == "gem_browser"
    assert t.identity.tender_number == "GEM/2026/B/7845020"
    assert t.documents[0].source_url == "https://bidplus.gem.gov.in/showbidDocument/9673281"


def test_parse_gem_dom_cards_fallback():
    html = """
    <div id="bidCard">
      <div class="card">
        <a href="/showbidDocument/123456">GEM/2026/B/9990001</a>
        <div>Items: Supply of GIS Workstation Quantity: 5 Department Name And Address: Ministry of Urban Affairs Start Date: 15-12-2026 10:00 AM End Date: 30-12-2026 03:00 PM</div>
      </div>
    </div>
    """
    tenders = parse_gem_dom_cards(html)
    assert len(tenders) == 1
    t = tenders[0]
    assert t.identity.tender_number == "GEM/2026/B/9990001"
    assert t.procurement.title == "Supply of GIS Workstation"
    assert t.organization.authority == "Ministry of Urban Affairs"
    assert t.dates.bid_submission_end is not None
    assert t.documents[0].source_url == "https://bidplus.gem.gov.in/showbidDocument/123456"


def test_parse_gepnic_browser_tables_split_vue_tables_and_classic():
    vue_split_html = """
    <table><thead><tr><th>Tender Title</th><th>Reference No.</th><th>Closing Date</th><th>Bid Opening Date</th></tr></thead></table>
    <table><tbody><tr>
      <th scope="row">Special Repair work of Sabalpur road</th>
      <td>5406/55C-EC/2026</td>
      <td>24-Dec-2026 12:00 PM</td>
      <td>24-Dec-2026 12:30 PM</td>
    </tr></tbody></table>
    <table><thead><tr><th>Corrigendum Title</th><th>Reference No.</th><th>Closing Date</th><th>Bid Opening Date</th></tr></thead></table>
    <table><tbody><tr>
      <th scope="row">Date extended</th><td>999/CORR</td><td>25-Dec-2026 03:00 PM</td><td>26-Dec-2026 03:00 PM</td>
    </tr></tbody></table>
    """
    vue_rows = parse_gepnic_browser_tables(
        vue_split_html,
        source_id="up_browser",
        portal_url="https://etender.up.nic.in/#/",
        listing_url="https://etender.up.nic.in/#/",
        default_authority="Uttar Pradesh eProcurement (GePNIC)",
        state="Uttar Pradesh",
    )
    assert len(vue_rows) == 1
    t = vue_rows[0]
    assert t.procurement.title == "Special Repair work of Sabalpur road"
    assert t.identity.reference_number == "5406/55C-EC/2026"
    assert t.dates.bid_submission_end == datetime(2026, 12, 24, 12, 0, tzinfo=IST)
    assert t.dates.bid_opening_at == datetime(2026, 12, 24, 12, 30, tzinfo=IST)
    assert t.geography.state == "Uttar Pradesh"


def test_parse_bee_niti_ndma_cgwb_tables():
    bee_html = """
    <table>
      <thead><tr><th>S.No</th><th>Title &amp; Ref.No</th><th>Published Date</th><th>Bid-Submission/ Closing Date</th><th>Tender Opening Date</th><th>Corrigendum</th><th>Details</th></tr></thead>
      <tbody><tr>
        <td>1</td><td>RFP for Media Agency</td><td>December 01, 2026 17:24:00</td><td>January 04, 2027 15:00:00</td><td>January 05, 2027 15:00:00</td><td>N/A</td>
        <td><a href="javascript:void(0);"><i data-t_id="50"></i></a></td>
      </tr></tbody>
    </table>
    """
    bee = parse_bee_browser_table(bee_html)
    assert len(bee) == 1
    assert bee[0].identity.source_tender_id == "bee-50"
    assert bee[0].dates.bid_submission_end == datetime(2027, 1, 4, 15, 0, tzinfo=IST)

    niti_html = """
    <table>
      <thead><tr><th>S. No.</th><th>Title</th><th>Start Date</th><th>End Date</th><th>Document</th></tr></thead>
      <tbody><tr><td>1</td><td>IT Manpower</td><td>07 May, 2026</td><td>06 June, 2026</td><td><a href="/sites/default/files/a.pdf">Download</a></td></tr></tbody>
    </table>
    """
    niti = parse_niti_browser_table(niti_html)
    assert len(niti) == 1
    assert niti[0].dates.published_at == datetime(2026, 5, 7, 0, 0, tzinfo=IST)
    assert niti[0].documents[0].source_url == "https://www.niti.gov.in/sites/default/files/a.pdf"

    ndma_html = """
    <table class="views-table">
      <thead><tr><th>Tender Details</th><th>Issue Date</th><th>Last Date</th><th>Tender Document</th></tr></thead>
      <tbody><tr><td>Corrigendum Notice-2</td><td>04-11-2025</td><td>10-11-2025</td><td><a href="/sites/default/files/ndma.pdf">PDF</a></td></tr></tbody>
    </table>
    """
    ndma = parse_ndma_browser_table(ndma_html)
    assert len(ndma) == 1
    assert ndma[0].dates.bid_submission_end == datetime(2025, 11, 10, 0, 0, tzinfo=IST)

    cgwb_html = """
    <table>
      <tbody><tr><td>Borehole Logger</td><td>Chhattisgarh</td><td>RGI, Raipur</td><td>47,20,000.00</td><td><a href="/sites/default/files/cgwb.pdf">PDF</a></td></tr></tbody>
    </table>
    """
    cgwb = parse_cgwb_browser_table(cgwb_html)
    assert len(cgwb) == 1
    assert cgwb[0].geography.state == "Chhattisgarh"
    assert cgwb[0].organization.department == "RGI, Raipur"
    assert cgwb[0].financial.estimated_value == 4720000.0


def test_parse_gepnic_vue_detail():
    html = """
    <div>
      Organisation Chain : Chief Engineer PWD||Provincial Division, Unnao
      Tender ID : 2026_CEUCZ_1223637_2
      Tender Reference Number : 5474/MT/1MT/E-Tender/UC/2026
      Tender Title : Repair and Renewal of UK road
      Basic Details
      <table>
        <tr><td>Tender Type</td><td>Open Tender</td><td>Tender Category</td><td>Works</td></tr>
      </table>
      <table><tr><td>Tender Fee in ₹</td><td>2,715</td></tr></table>
      <table><tr><td>EMD Amount in ₹</td><td>5,64,150</td></tr></table>
      <table>
        <tr><td>Work Description</td><td>Repair work</td><td>Tender Value in ₹</td><td>72,83,000</td></tr>
        <tr><td>Product Category</td><td>Civil Works</td><td>Location</td><td>Unnao</td></tr>
        <tr><td>Pincode</td><td>209801</td><td>Period Of Work(Days)</td><td>60</td></tr>
      </table>
      <table>
        <tr><td>Published Date</td><td>18-Dec-2026 06:20 PM</td><td>Bid Opening Date</td><td>24-Dec-2026 12:30 PM</td></tr>
        <tr><td>Bid Submission End Date</td><td>24-Dec-2026 12:00 PM</td><td>Pre Bid Meeting Date</td><td>NA</td></tr>
      </table>
      <table>
        <thead><tr><th>S.No</th><th>Document Name</th><th>Description</th><th>Document Size (in KB)</th></tr></thead>
        <tbody><tr><td>1</td><td>Tendernotice_1.pdf</td><td>NIT</td><td>1678.52</td></tr></tbody>
      </table>
    </div>
    """
    t = parse_gepnic_vue_detail(
        html,
        source_id="up_browser",
        portal_url="https://etender.up.nic.in/#/",
        listing_url="https://etender.up.nic.in/#/",
        default_authority="UP eProcurement",
        state="Uttar Pradesh",
    )
    assert t is not None
    assert t.identity.source_tender_id == "2026_CEUCZ_1223637_2"
    assert t.identity.tender_number == "2026_CEUCZ_1223637_2"
    assert t.identity.reference_number == "5474/MT/1MT/E-Tender/UC/2026"
    assert t.organization.authority == "Chief Engineer PWD › Provincial Division, Unnao"
    assert t.financial.estimated_value == 7283000.0
    assert t.financial.emd_amount == 564150.0
    assert t.financial.tender_fee == 2715.0
    assert t.geography.city == "Unnao"
    assert t.geography.pincode == "209801"
    assert t.dates.bid_opening_at is not None
    assert len(t.documents) == 1
    assert t.documents[0].title == "Tendernotice_1.pdf (NIT)"


def test_run_browser_fetch_defaults_headless_and_never_blocks_on_captcha():
    import inspect
    import pytest
    from scrapers.browser_session import _wait_for_human_if_needed, run_browser_fetch

    sig = inspect.signature(run_browser_fetch)
    assert sig.parameters["headless"].default is True

    class FakePage:
        def content(self):
            return "<html><body>Please enter captcha text <input name='captchatext'/></body></html>"

    with pytest.raises(RuntimeError, match="CAPTCHA"):
        _wait_for_human_if_needed(FakePage(), lambda: False, timeout_s=0.05, allow_prompt=False)
