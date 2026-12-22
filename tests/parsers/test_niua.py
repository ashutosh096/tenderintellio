"""Unit tests for the NIUA notice-page parser."""

from datetime import datetime

from scrapers.adapters.notice_pages import NoticePagesAdapter, parse_niua
from scrapers.core.dates import IST
from scrapers.core.registry import SourceConfig

SAMPLE_NIUA_HTML = """
<html><body>
<div class="views-row">
  <span class="field-content">
    <div class="row">
      <div class="col-md-9">
        <h5 class="mb-3">Preparation of Mobility Plan</h5>
        <p><strong>Bid Number: GEM/2026/B/12345</strong></p>
        <p><strong>Final Date of Submission Extended to: Friday 27 November 2026 11:00am</strong></p>
        <div class="row">
          <div class="col-md-4">Date of Issue<br/><span class="date-display-single" content="2026-10-16T12:00:00+05:30">16 Oct</span></div>
          <div class="col-md-4">Final Date of Submission<br/><span class="date-display-single" content="2026-11-10T17:00:00+05:30">10 Nov</span></div>
        </div>
      </div>
      <div class="col-md-3">
        <span class="file"><a href="https://niua.in/sites/default/files/tenders/RFP_Sample.pdf">RFP_Sample.pdf</a></span>
        <span class="file"><a href="/sites/default/files/tenders/Corrigendum.pdf">Corrigendum.pdf</a></span>
      </div>
    </div>
  </span>
</div>
<div class="views-row">
  <span class="field-content"><a href="/subscribe">Newsletter</a></span>
</div>
<ul class="pager"><li class="pager-next"><a href="/tenders?page=1">next</a></li></ul>
</body></html>
"""


def test_parse_niua_extracts_title_dates_bid_and_pdfs():
    rows, next_url = parse_niua(SAMPLE_NIUA_HTML, "https://niua.in/tenders")
    assert len(rows) == 1
    row = rows[0]
    assert row["title"] == "Preparation of Mobility Plan"
    assert row["tender_number"] == "GEM/2026/B/12345"
    assert row["published"] == datetime(2026, 10, 16, 12, 0, tzinfo=IST)
    assert row["closing"] == datetime(2026, 11, 27, 11, 0, tzinfo=IST)
    assert row["url"] == "https://niua.in/sites/default/files/tenders/RFP_Sample.pdf"
    assert len(row["documents"]) == 2
    assert row["documents"][1]["source_url"] == "https://niua.in/sites/default/files/tenders/Corrigendum.pdf"
    assert next_url == "https://niua.in/tenders?page=1"


def test_niua_adapter_builds_canonical_tender():
    cfg = SourceConfig.from_dict({
        "id": "niua_tenders",
        "family": "notice_pages",
        "parser": "niua",
        "name": "NIUA Tenders",
        "base_url": "https://niua.in/tenders",
        "region": "Central Government",
        "state": "Delhi",
        "crawl_delay": 4.0,
        "max_pages": 1,
    })

    class FakeHttp:
        def get(self, url):
            from types import SimpleNamespace
            return SimpleNamespace(status_code=200, text=SAMPLE_NIUA_HTML)

        def close(self):
            pass

    out = NoticePagesAdapter(cfg, http=FakeHttp()).fetch_outcome()
    assert not out.errors
    assert len(out.tenders) == 1
    t = out.tenders[0]
    assert t.geography.state == "Delhi"
    assert t.identity.tender_number == "GEM/2026/B/12345"
    assert len(t.documents) == 2
