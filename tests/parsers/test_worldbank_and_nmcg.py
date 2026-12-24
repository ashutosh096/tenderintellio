from __future__ import annotations

from types import SimpleNamespace

from scrapers.adapters.gepnic import GePNICAdapter
from scrapers.adapters.notice_pages import parse_nmcg
from scrapers.adapters.worldbank import WorldBankAdapter, parse_worldbank_notices
from scrapers.core.registry import SourceConfig


def test_parse_worldbank_notices_filters_awards_and_maps_fields():
    payload = {
        "procnotices": [
            {
                "id": "OP00487842",
                "notice_type": "Invitation for Bids",
                "noticedate": "16-Dec-2026",
                "submission_deadline_date": "2027-01-08T00:00:00Z",
                "submission_deadline_time": "14:00",
                "project_id": "P177876",
                "project_name": "West Bengal Accelerated Development of Minor Irrigation Project - Phase II",
                "bid_reference_no": "IN-DPMU-BANKURA-583341-CW-RFB",
                "bid_description": "Hydrogeological Survey and Minor Irrigation Works in Bankura",
                "procurement_group": "CW",
                "procurement_method_name": "Request for Bids",
                "contact_organization": "SPMU, WBADMIP",
                "contact_name": "Executive Engineer",
                "contact_email": "wbadmip@example.in",
                "notice_text": "<p>LAST DATE: 08/01/2027</p>",
            },
            {
                "id": "OP00487808",
                "notice_type": "Contract Award",
                "noticedate": "16-Dec-2026",
                "project_id": "P177876",
                "bid_description": "Already awarded contract should be excluded",
            },
        ]
    }
    tenders = parse_worldbank_notices(payload)
    assert len(tenders) == 1
    t = tenders[0]
    assert t.identity.source == "worldbank_india"
    assert t.identity.source_tender_id == "OP00487842"
    assert t.identity.tender_number == "IN-DPMU-BANKURA-583341-CW-RFB"
    assert t.identity.reference_number == "P177876"
    assert t.geography.state == "West Bengal"
    assert t.organization.authority == "SPMU, WBADMIP"
    assert t.procurement.procurement_type == "works"
    assert t.dates.bid_submission_end is not None
    assert t.dates.bid_submission_end.hour == 14


def test_parse_nmcg_table_extracts_rows_and_unquotes_filename():
    html = """
    <table>
      <tr><th>S.No.</th><th>Subject</th><th>Published Date</th><th>Expiry Date</th><th>PDF</th></tr>
      <tr>
        <td>1</td>
        <td>RFP for Selection of Agency for River Basin GIS &amp; EIA Study</td>
        <td>22/12/2026</td>
        <td>15/01/2027</td>
        <td><a href="writereaddata/fileupload/9_RFP%20River%20GIS.pdf">PDF</a></td>
      </tr>
    </table>
    """
    rows = parse_nmcg(html, "https://nmcg.nic.in/tenders.aspx")
    assert len(rows) == 1
    assert rows[0]["title"].startswith("RFP for Selection of Agency")
    assert rows[0]["url"] == "https://nmcg.nic.in/writereaddata/fileupload/9_RFP%20River%20GIS.pdf"
    assert rows[0]["published"] is not None
    assert rows[0]["closing"] is not None
    assert "%20" not in (rows[0]["tender_number"] or "")


def test_gepnic_session_warmup_sets_browser_headers_and_visits_app_url(monkeypatch):
    cfg = SourceConfig(
        id="gepnic_test",
        family="gepnic",
        name="Test GePNIC",
        base_url="https://example.gov.in",
        region="Test",
        declared_status="EXPERIMENTAL",
        enabled=True,
        crawl_delay=0.0,
        policy_notes=None,
        options={"harvest": ["home_widget"]},
    )
    ad = GePNICAdapter(cfg)
    calls = []

    def fake_get(url):
        calls.append((url, dict(ad._http._client.headers)))
        return SimpleNamespace(status_code=200, text="<html><body></body></html>")

    monkeypatch.setattr(ad._http, "get", fake_get)
    try:
        ad.fetch_outcome()
    finally:
        ad.close()
    assert len(calls) >= 2
    assert calls[0][0] == "https://example.gov.in/nicgep/app"
    headers = {k.lower(): v for k, v in calls[0][1].items()}
    assert "text/html" in headers.get("accept", "")
    assert "en-in" in headers.get("accept-language", "").lower()
    assert "referer" in headers
