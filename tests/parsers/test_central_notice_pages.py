"""Unit tests for USDMA, ASDMA, and NHAI notice-page parsers."""

from datetime import datetime

from scrapers.adapters.notice_pages import parse_asdma, parse_nhai, parse_nhpc, parse_osdma, parse_usdma
from scrapers.core.dates import IST


def test_parse_usdma():
    html = """
    <table class="data-table-1">
      <thead><tr><th>S.No.</th><th>Tender No</th><th>Description</th><th>Uploaded</th><th>View</th></tr></thead>
      <tbody>
        <tr>
          <td>1</td><td>03-A/GOODS/USDMA/2025</td><td>Supply of EERR kits</td><td>21-06-2025</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in/uploads/2025/08/a.pdf">View</a></td>
        </tr>
      </tbody>
    </table>
    """
    rows = parse_usdma(html)
    assert len(rows) == 1
    assert rows[0]["tender_number"] == "03-A/GOODS/USDMA/2025"
    assert rows[0]["title"] == "Supply of EERR kits"
    assert rows[0]["published"] == datetime(2025, 6, 21, 0, 0, tzinfo=IST)
    assert rows[0]["url"].endswith("/a.pdf")


def test_parse_asdma():
    html = """
    <div class="documents">
      <div class="documents_body">
        <a href="/\ndocument-details/rfp-hotel\n" title="RFP for Hotel Services">RFP for Hotel…</a>
      </div>
      <div class="documents_footer">
        <time class="datetime" datetime="2026-10-28T12:00:00Z">28 Oct 26</time>
      </div>
    </div>
    """
    rows = parse_asdma(html)
    assert len(rows) == 1
    assert rows[0]["title"] == "RFP for Hotel Services"
    assert rows[0]["url"] == "https://asdma.assam.gov.in/document-details/rfp-hotel"
    assert rows[0]["published"] == datetime(2026, 10, 28, 17, 30, tzinfo=IST)


def test_parse_nhai():
    html = """
    <div class="views-row">
      <article class="node">
        <header>
          <h2 class="node__title"><a href="/nhai/node/56211">4 Laning Pkg-II</a></h2>
          <span class="field--name-created">Fri, 07/25/2025 - 11:26</span>
        </header>
      </article>
    </div>
    """
    rows = parse_nhai(html)
    assert len(rows) == 1
    assert rows[0]["title"] == "4 Laning Pkg-II"
    assert rows[0]["url"] == "https://nhai.gov.in/nhai/node/56211"
    assert rows[0]["published"] == datetime(2025, 7, 25, 11, 26, tzinfo=IST)


def test_parse_osdma():
    html = """
    <div class="bn-news"><ul>
      <li><a href="https://www.osdma.org/wp-content/uploads/2026/10/3479.pdf"> 2 . Procurement of Manpower services </a></li>
      <li><a href="/wp-content/uploads/2026/10/Corrigendum-RFP-12-10-26.pdf">1 . Date extended for RFP No. 3397/OSDMA</a></li>
    </ul></div>
    """
    rows = parse_osdma(html)
    assert len(rows) == 2
    assert rows[0]["title"] == "Procurement of Manpower services"
    assert rows[0]["url"].endswith("/3479.pdf")
    assert rows[1]["tender_number"] == "3397/OSDMA"


def test_parse_nhpc():
    html = """
    <div id="nav-active-tender">
      <div class="media-release-box">
        <div class="row">
          <div class="col-md-10">
            <p><strong>Tender Title :</strong> SF6 Gas Handling Works</p>
            <p><strong>NIT No. : NH/CPS-1/2026/68 Dated:18/12/2026</strong></p>
            <p><strong>Location :</strong> Chamera - I Power Station</p>
          </div>
          <div class="col-md-2">
            <a href="https://www.nhpcindia.com/welcome/tender_detail/9966">View More</a>
          </div>
        </div>
      </div>
    </div>
    """
    rows = parse_nhpc(html)
    assert len(rows) == 1
    assert rows[0]["title"] == "SF6 Gas Handling Works"
    assert rows[0]["tender_number"] == "NH/CPS-1/2026/68"
    assert rows[0]["published"] == datetime(2026, 12, 18, 0, 0, tzinfo=IST)
    assert rows[0]["location"] == "Chamera - I Power Station"
    assert rows[0]["url"] == "https://www.nhpcindia.com/welcome/tender_detail/9966"
