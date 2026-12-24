"""Unit & integration tests for services/ai_analyzer.py, http_api.py, and chunk indexing."""

from __future__ import annotations

import gzip
import json
import threading
import urllib.request
from datetime import datetime, timedelta
from io import BytesIO
from pathlib import Path

from pypdf import PdfWriter

from scrapers.core.dates import IST
from scrapers.core.models import (
    CanonicalTender,
    EligibilityInfo,
    FinancialInfo,
    OrganizationInfo,
    ProcurementInfo,
    ProvenanceInfo,
    TenderDocument,
    TenderIdentity,
)
from scrapers.core.parsers.documents import save_extracted_pages
from scrapers.core.store import TenderStore
from services.ai_analyzer import (
    TenderAIAnalysis,
    analyze_tender,
    compute_deep_fit_score,
    fetch_or_load_tender_pdf,
)
from services.http_api import create_server


def _seed_store_with_chunks(tmp_path: Path) -> str:
    store = TenderStore(tmp_path / "data")
    now = datetime.now(IST)
    cid = CanonicalTender.make_canonical_id("niua_tenders", "climate-rfp-1")
    t = CanonicalTender(
        canonical_id=cid,
        identity=TenderIdentity(
            source="niua_tenders",
            source_portal="https://niua.in/tenders",
            source_tender_id="climate-rfp-1",
            tender_number="NIUA/CLIMATE/2026/01",
            reference_number="NIUA/CLIMATE/2026/01",
        ),
        procurement=ProcurementInfo(
            title="Consultancy for Urban Climate Risk & GIS Watershed Study",
            category="Consultancy",
        ),
        organization=OrganizationInfo(authority="National Institute of Urban Affairs (NIUA)"),
        geography={"state": "Delhi"},
        financial=FinancialInfo(estimated_value=12_000_000.0, emd_amount=200_000.0, tender_fee=5_000.0),
        dates={"bid_submission_end": now + timedelta(days=12)},
        eligibility=EligibilityInfo(
            turnover_requirement_text="Average annual turnover of Rs. 2 Crore in last 3 financial years.",
            experience_requirement_text="Minimum 5 years of experience in GIS and climate studies.",
            prequalification_text="MSME / Startup firms are exempted from EMD payment.",
        ),
        documents=[TenderDocument(title="Climate_RFP.pdf", type="nit", source_url="https://niua.in/Climate_RFP.pdf")],
        status="active",
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/Climate_RFP.pdf",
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

    save_extracted_pages(
        tmp_path / "data",
        cid,
        [
            {
                "doc": "Climate_RFP.pdf",
                "page": 1,
                "text": (
                    "1. Scope of Work\n"
                    "The consultant shall prepare a GIS-based watershed and flood resilience master plan.\n"
                    "Mandatory documents: GST registration, PAN card, ISO 9001 certificate, and CA turnover certificate.\n"
                    "Tender Inviting Authority: Dr. Rajesh Sharma\n"
                    "Email: procurement@niua.in Tel: +91-11-24643284\n"
                    "Submission Address: Core 4B, India Habitat Centre, Lodhi Road, New Delhi"
                ),
            },
            {
                "doc": "Climate_RFP.pdf",
                "page": 4,
                "text": (
                    "2. Commercial Terms\n"
                    "Joint Venture / Consortium is allowed up to maximum of 2 members with a Consortium Agreement.\n"
                    "Successful bidder must submit Performance Bank Guarantee (PBG) of 5% of contract value.\n"
                    "Bid validity shall remain 120 days from opening. MSME firms with Udyam certificate are exempted from EMD."
                ),
            },
        ],
    )
    return cid


def test_offline_analyzer_extracts_clauses_and_answers(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    cid = _seed_store_with_chunks(tmp_path)

    res = analyze_tender(cid, root=tmp_path, data_dir=tmp_path / "data")
    assert isinstance(res, TenderAIAnalysis)
    assert res.mode == "offline"
    assert res.ehm_fit_verdict.verdict in {"BID", "REVIEW", "NO-BID"}
    assert res.ehm_fit_verdict.category == "Climate Risk & AI/GIS"
    assert res.jv_consortium.status == "Allowed"
    assert res.jv_consortium.page == 4
    assert res.authority_contacts.contact_name == "Dr. Rajesh Sharma"
    assert res.authority_contacts.email == "procurement@niua.in"
    assert res.authority_contacts.phone is not None
    assert "India Habitat Centre" in (res.authority_contacts.submission_address or "")
    assert "Performance Bank Guarantee" in res.commercial_clauses.pbg
    gst_doc = next((doc for doc in res.required_documents if "GST" in doc.name), None)
    assert gst_doc is not None and gst_doc.requirement_type == "Mandatory"
    msme_doc = next((doc for doc in res.required_documents if "MSME" in doc.name), None)
    assert msme_doc is not None and msme_doc.requirement_type == "Conditional"
    assert msme_doc.condition_note is not None
    assert 0 <= res.fit_score <= 100
    assert res.recommendation_tier in {"MUST_FILE", "MAY_FILE", "LOW_FIT"}
    assert len(res.score_breakdown) == 5
    assert sum(p.max_score for p in res.score_breakdown) == 100
    assert sum(p.score for p in res.score_breakdown) == res.fit_score
    assert res.recommendation_tier == "MUST_FILE"
    assert any(c.page in (1, 4) for c in res.citations)

    # Low-fit test when domain does not match and turnover exceeds non-MSME profile
    unrelated = {
        "id": "low-fit-1",
        "title": "Supply of Office Stationery and Toner Cartridges",
        "authority": "District Office",
        "value": 200_000,
        "emd": 500_000,
        "state": "Kerala",
        "source": "other_portal",
        "extracted_eligibility": {"turnover_requirement_text": "Average annual turnover of Rs. 50 Crore"},
    }
    low_score = compute_deep_fit_score(
        unrelated,
        [],
        {"verticals_and_keywords": {"verticals": ["Climate Risk & AI/GIS"], "keywords": ["GIS", "climate"]}, "avg_annual_turnover_lakhs": 50, "msme_udyam": False, "dpiit_startup": False, "certifications": ["PAN"], "preferred_locations": ["Uttar Pradesh"]},
    )
    assert low_score["fit_score"] < 60
    assert low_score["recommendation_tier"] == "LOW_FIT"
    assert len(low_score["eligibility_gaps"]) > 0

    qa = analyze_tender(
        cid,
        question="Is EMD exempted for MSME?",
        root=tmp_path,
        data_dir=tmp_path / "data",
    )
    assert qa.answer_to_question is not None
    assert "MSME" in qa.answer_to_question
    assert any(c.document_title == "Climate_RFP.pdf" for c in qa.citations)


def test_llm_mode_validates_schema_and_falls_back_on_error(tmp_path: Path, monkeypatch):
    cid = _seed_store_with_chunks(tmp_path)
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")

    def fake_llm_ok(provider, api_key, *, prompt, timeout=40.0):
        assert provider == "gemini"
        assert api_key == "test-key"
        return (
            json.dumps(
                {
                    "executive_summary": "Grounded LLM executive summary for climate GIS RFP.",
                    "ehm_fit_verdict": {
                        "verdict": "BID",
                        "score": 88,
                        "category": "Climate Risk & AI/GIS",
                        "reasons": ["Matches GIS and climate"],
                        "eligibility_notes": ["Turnover 2 Cr"],
                    },
                    "mandatory_eligibility": ["Turnover Rs. 2 Cr"],
                    "commercial_clauses": {
                        "estimated_value": "Rs. 1.20 Cr",
                        "emd": "Rs. 2.00 L",
                        "tender_fee": "Rs. 5,000",
                        "pbg": "5% of contract value",
                        "turnover_requirement": "Rs. 2 Cr",
                        "experience_requirement": "5 years GIS",
                        "bid_validity": "120 days",
                    },
                    "commercial_risks": ["Tight timeline"],
                    "required_documents": ["GST", "PAN", "ISO 9001"],
                    "answer_to_question": "Yes, EHM fits well.",
                    "citations": [
                        {"document_title": "Climate_RFP.pdf", "page": 1, "section": "Scope", "quote": "GIS-based watershed"}
                    ],
                }
            ),
            "gemini-2.5-flash",
        )

    monkeypatch.setattr("services.ai_analyzer._call_llm_provider", fake_llm_ok)
    res = analyze_tender(cid, question="Are we eligible?", root=tmp_path, data_dir=tmp_path / "data")
    assert res.mode == "llm"
    assert res.model == "gemini:gemini-2.5-flash"
    assert res.answer_to_question == "Yes, EHM fits well."

    # Verify fallback to Mode B offline when LLM raises
    def fake_llm_fail(provider, api_key, *, prompt, timeout=40.0):
        raise RuntimeError("API unavailable")

    monkeypatch.setattr("services.ai_analyzer._call_llm_provider", fake_llm_fail)
    fallback = analyze_tender(cid, question="What documents are mandatory?", root=tmp_path, data_dir=tmp_path / "data")
    assert fallback.mode == "offline"
    assert fallback.answer_to_question is not None


def test_http_api_analyze_and_ask_endpoints(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    cid = _seed_store_with_chunks(tmp_path)

    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=tmp_path / "data", require_auth=False)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health") as resp:
            health = json.loads(resp.read().decode("utf-8"))
        assert health["ok"] is True

        # GET /api/profile returns normalized 10-pillar EHM Consultancy profile
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/profile") as prof_resp:
            prof = json.loads(prof_resp.read().decode("utf-8"))
        assert prof["avg_annual_turnover_lakhs"] == 250.0
        assert "keywords" in prof["verticals_and_keywords"]

        # POST /api/profile persists updated thresholds and keywords to company-profile.json
        updated_payload = {
            **prof,
            "avg_annual_turnover_lakhs": 320,
            "must_file_threshold": 82,
            "verticals_and_keywords": {
                **prof["verticals_and_keywords"],
                "keywords": ["climate", "GIS", "lidar"],
            },
        }
        req_prof = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/profile",
            data=json.dumps(updated_payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_prof) as post_resp:
            post_body = json.loads(post_resp.read().decode("utf-8"))
        assert post_body["ok"] is True
        assert post_body["profile"]["avg_annual_turnover_lakhs"] == 320.0
        assert "lidar" in post_body["profile"]["pastProjectKeywords"]

        # GET/POST/DELETE /api/profiles manages multi-company profiles
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/profiles") as bundle_resp:
            bundle = json.loads(bundle_resp.read().decode("utf-8"))
        assert len(bundle["profiles"]) >= 1
        assert bundle["active_profile_id"] == bundle["profiles"][0]["id"]

        req_add_prof = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/profiles",
            data=json.dumps(
                {
                    "profile": {
                        "id": "climagro-analytics",
                        "companyName": "ClimAgro Analytics",
                        "verticals_and_keywords": {
                            "verticals": ["Climate Risk & AI/GIS"],
                            "keywords": ["agriculture", "satellite"],
                        },
                        "must_file_threshold": 75,
                        "may_file_threshold": 55,
                    },
                    "make_active": True,
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_add_prof) as add_prof_resp:
            added_bundle = json.loads(add_prof_resp.read().decode("utf-8"))
        assert added_bundle["active_profile_id"] == "climagro-analytics"
        assert any(p["companyName"] == "ClimAgro Analytics" for p in added_bundle["profiles"])

        req_del_prof = urllib.request.Request(f"http://127.0.0.1:{port}/api/profiles/climagro-analytics", method="DELETE")
        with urllib.request.urlopen(req_del_prof) as del_prof_resp:
            after_del_bundle = json.loads(del_prof_resp.read().decode("utf-8"))
        assert all(p["id"] != "climagro-analytics" for p in after_del_bundle["profiles"])

        # GET /api/bids seeds from completed_projects, POST logs new Lost bid, GET /api/companies/search finds both EHM & competitor
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/bids") as bids_resp:
            seeded_bids = json.loads(bids_resp.read().decode("utf-8"))["bids"]
        assert len(seeded_bids) >= 1

        new_bid = {
            "tender_title": "Regional GIS Hydrology Mapping",
            "organisation": "UP Jal Nigam",
            "state": "Uttar Pradesh",
            "value_lakhs": 45,
            "status": "Lost",
            "l1_winner": "GeoHydro Competitor Pvt Ltd",
        }
        req_bid = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/bids",
            data=json.dumps(new_bid).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_bid) as bid_post_resp:
            bid_post = json.loads(bid_post_resp.read().decode("utf-8"))
        assert bid_post["ok"] is True
        created_id = bid_post["bid"]["id"]

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/companies/search?q=ehm") as ehm_resp:
            ehm_res = json.loads(ehm_resp.read().decode("utf-8"))["results"]
        assert len(ehm_res) >= 1
        assert "ehm" in ehm_res[0]["name"].lower()

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/companies/search?q=GeoHydro") as comp_resp:
            comp_res = json.loads(comp_resp.read().decode("utf-8"))["results"]
        assert len(comp_res) >= 1
        assert comp_res[0]["name"] == "GeoHydro Competitor Pvt Ltd"

        # POST /api/companies adds a tracked company cleanly
        req_comp = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/companies",
            data=json.dumps({"name": "EcoMetric Advisory LLP", "state": "Delhi", "gstin": "07AAACE1234F1Z1"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_comp) as comp_post_resp:
            comp_post = json.loads(comp_post_resp.read().decode("utf-8"))
        assert comp_post["ok"] is True
        assert comp_post["company"]["name"] == "EcoMetric Advisory LLP"

        req_del = urllib.request.Request(f"http://127.0.0.1:{port}/api/bids/{created_id}", method="DELETE")
        with urllib.request.urlopen(req_del) as del_resp:
            del_body = json.loads(del_resp.read().decode("utf-8"))
        assert all(b["id"] != created_id for b in del_body["bids"])

        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/tenders/{cid}/analyze",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            analyzed = json.loads(resp.read().decode("utf-8"))
        assert analyzed["tender_id"] == cid
        assert analyzed["ehm_fit_verdict"]["category"] == "Climate Risk & AI/GIS"

        req_ask = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/tenders/{cid}/ask",
            data=json.dumps({"question": "What documents & certificates are mandatory?"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_ask) as resp:
            asked = json.loads(resp.read().decode("utf-8"))
        assert "GST" in asked["answer_to_question"]

        # Cache a PDF and verify GET /api/tenders/{id}/pdf streams inline + enforces SSRF guard
        pdf_bytes = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF"
        raw, fname = fetch_or_load_tender_pdf(
            cid,
            index=0,
            root=tmp_path,
            data_dir=tmp_path / "data",
            fetcher=lambda u: (pdf_bytes, u, "application/pdf"),
        )
        assert raw == pdf_bytes
        assert fname == "Climate_RFP.pdf"
        assert (tmp_path / "apps/web/public/data/pdfs" / cid / "Climate_RFP.pdf").exists()

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/tenders/{cid}/pdf?index=0") as pdf_resp:
            assert pdf_resp.headers.get("Content-Type") == "application/pdf"
            assert "inline" in (pdf_resp.headers.get("Content-Disposition") or "")
            assert pdf_resp.read() == pdf_bytes

        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/tenders/{cid}/pdf?url=https://evil.example/a.pdf")
            raise AssertionError("Expected 403 for untrusted url")
        except urllib.error.HTTPError as err:
            assert err.code == 403
    finally:
        server.shutdown()
        server.server_close()


def test_build_index_syncs_cached_pdfs_into_detail_shards(tmp_path: Path, monkeypatch):
    import cli
    from typer.testing import CliRunner

    monkeypatch.setattr(cli, "ROOT", tmp_path)
    monkeypatch.setattr(cli, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(cli, "STATUS_DIR", tmp_path / "status")

    store = TenderStore(tmp_path / "data")
    now = datetime.now(IST)
    cid = CanonicalTender.make_canonical_id("niua_tenders", "cached-pdf-1")
    t = CanonicalTender(
        canonical_id=cid,
        identity=TenderIdentity(source="niua_tenders", source_portal="https://niua.in", source_tender_id="cached-pdf-1"),
        procurement=ProcurementInfo(title="Solid Waste Audit RFP"),
        dates={"bid_submission_end": now + timedelta(days=5)},
        status="active",
        provenance=ProvenanceInfo(
            official_source_url="https://niua.in/doc.pdf",
            scraped_at=now,
            first_seen_at=now,
            last_seen_at=now,
            parser_version="t",
            content_hash="x",
        ),
    )
    t.provenance.content_hash = t.compute_content_hash()
    store.upsert(t)
    store.commit_state()

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = BytesIO()
    writer.write(buf)
    pdf_dir = tmp_path / "apps/web/public/data/pdfs" / cid
    pdf_dir.mkdir(parents=True)
    (pdf_dir / "doc.pdf").write_bytes(buf.getvalue())

    res = CliRunner().invoke(cli.app, ["build-index"])
    assert res.exit_code == 0, res.output
    shard = json.loads(gzip.decompress((tmp_path / f"data/details/{cid[:2].lower()}.json.gz").read_bytes()))
    assert "evidence_chunks" in shard[cid]


def test_http_api_export_starred_excel_workbook(tmp_path: Path):
    from openpyxl import load_workbook
    from services.excel_export import STARRED_EXCEL_COLUMNS

    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=tmp_path / "data", require_auth=False)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        payload = {
            "company_name": "EHM Consultancy Private Limited",
            "tenders": [
                {
                    "tender_id": "GEM/2026/B/1001",
                    "reference_number": "NIUA-RFP-01",
                    "title": "Sewage Treatment Plant EIA & GIS Mapping",
                    "authority": "National Institute of Urban Affairs",
                    "portal": "NIUA TENDERS",
                    "state": "Delhi",
                    "vertical": "Water & Environmental Management",
                    "fit_score": 88,
                    "recommendation": "Must File",
                    "estimated_value": 12000000,
                    "emd_value": 240000,
                    "tender_fee": 5000,
                    "published_at": "2026-12-04T11:00:00+05:30",
                    "closing_at": "2026-12-31T17:00:00+05:30",
                    "status": "Active",
                    "url": "https://niua.in/tenders/rfp-01",
                },
                {
                    "tender_id": "2026_NHPC_5521_1",
                    "reference_number": "NHPC/ENV/2026/12",
                    "title": "Biodiversity Assessment Study",
                    "authority": "NHPC Limited",
                    "portal": "NHPC TENDERS",
                    "state": "Uttarakhand",
                    "vertical": "Sustainability & ESG",
                    "fit_score": 68,
                    "recommendation": "May File",
                    "estimated_value": 4500000,
                    "emd_value": None,
                    "tender_fee": None,
                    "published_at": "2026-12-10T10:00:00+05:30",
                    "closing_at": "2027-01-10T15:00:00+05:30",
                    "status": "Active",
                    "url": "https://www.nhpcindia.com/tenders/5521",
                },
            ],
        }
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/export/starred-excel",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            assert "spreadsheetml.sheet" in (resp.headers.get("Content-Type") or "")
            disp = resp.headers.get("Content-Disposition") or ""
            assert "EHM_Consultancy_Private_Limited_Starred_Tenders_" in disp
            assert ".xlsx" in disp
            raw_xlsx = resp.read()

        wb = load_workbook(BytesIO(raw_xlsx))
        ws = wb["Starred Tenders"]
        assert "EHM Consultancy Private Limited — Starred Tenders Bid Register" in str(ws["A1"].value)
        assert "Total Shortlisted Tenders: 2" in str(ws["A2"].value)
        assert ws.freeze_panes == "A5"
        assert ws.auto_filter.ref == "A4:Q6"

        headers = [ws.cell(row=4, column=c).value for c in range(1, 18)]
        assert headers == list(STARRED_EXCEL_COLUMNS)
        assert len(headers) == 17
        assert ws.cell(row=4, column=1).fill.start_color.rgb.endswith("1E3A5F")

        # Recommendation color fills and hyperlink check
        assert ws.cell(row=5, column=10).value == "Must File"
        assert ws.cell(row=5, column=10).fill.start_color.rgb.endswith("DCFCE7")
        assert ws.cell(row=6, column=10).value == "May File"
        assert ws.cell(row=6, column=10).fill.start_color.rgb.endswith("FEF3C7")
        assert ws.cell(row=5, column=17).hyperlink is not None

        # Summary footer row checks
        assert ws.cell(row=7, column=4).value == "Total Shortlisted Tenders: 2"
        assert ws.cell(row=7, column=11).value == 16500000
        assert ws.cell(row=7, column=12).value == 240000
    finally:
        server.shutdown()
        server.server_close()


def test_http_api_paginated_tenders_and_live_mtime_reload(tmp_path: Path):
    import time

    idx_dir = tmp_path / "data" / "indexes"
    idx_dir.mkdir(parents=True)
    idx_file = idx_dir / "search-docs.json.gz"
    manifest_file = idx_dir / "manifest.json"

    initial_docs = [
        {
            "id": "t-1",
            "title": "Solar Plant DPR in Delhi",
            "authority": "NIUA",
            "source": "niua_tenders",
            "state": "Delhi",
            "category": "Consultancy",
            "ehm_category": "Sustainability & ESG",
            "status": "active",
            "value": 5000000,
            "closing_at": "2027-01-10T15:00:00+05:30",
            "published_at": "2026-12-20T10:00:00+05:30",
            "first_seen_at": "2026-12-20T10:00",
        },
        {
            "id": "t-2",
            "title": "Road Culvert Construction",
            "authority": "NHAI",
            "source": "nhai_tenders",
            "state": "Uttarakhand",
            "category": "Works",
            "ehm_category": "Urban Planning & Infrastructure",
            "status": "active",
            "value": 15000000,
            "closing_at": "2027-01-05T15:00:00+05:30",
            "published_at": "2026-12-21T10:00:00+05:30",
            "first_seen_at": "2026-12-21T10:00",
        },
    ]
    idx_file.write_bytes(gzip.compress(json.dumps(initial_docs).encode("utf-8")))
    manifest_file.write_text(json.dumps({"generated_at": "2026-12-21T10:00:00+05:30"}), "utf-8")

    # Also test SPA static fallback on GET /
    dist_dir = tmp_path / "apps" / "web" / "dist"
    dist_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><html><body>OpenTender SPA</body></html>", "utf-8")

    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=tmp_path / "data", require_auth=False)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # 1) Backwards-compatible unpaginated /api/tenders
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/tenders?sort=value") as r:
            res = json.loads(r.read().decode("utf-8"))
        assert res["total"] == 2
        assert [row["id"] for row in res["items"]] == ["t-2", "t-1"]

        # 2) Server-side paginated & filtered /api/tenders
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/tenders?q=Solar&state=Delhi&limit=1&offset=0") as r:
            filtered = json.loads(r.read().decode("utf-8"))
        assert filtered["total"] == 1
        assert filtered["items"][0]["id"] == "t-1"

        # 3) Live mtime auto-reload without restarting server
        time.sleep(0.05)
        updated_docs = [
            *initial_docs,
            {
                "id": "t-3",
                "title": "GIS Mapping & Biodiversity Study",
                "authority": "NHPC",
                "source": "nhpc_tenders",
                "state": "Uttarakhand",
                "category": "Survey",
                "ehm_category": "Climate Risk & AI/GIS",
                "status": "active",
                "value": 8000000,
                "closing_at": "2027-01-12T15:00:00+05:30",
                "published_at": "2026-12-22T01:00:00+05:30",
                "first_seen_at": "2026-12-22T01:00",
            },
        ]
        manifest_file.write_text(json.dumps({"generated_at": "2026-12-22T01:05:00+05:30"}), "utf-8")
        idx_file.write_bytes(gzip.compress(json.dumps(updated_docs).encode("utf-8")))

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health") as r:
            health = json.loads(r.read().decode("utf-8"))
        assert health["total_tenders"] == 3
        assert health["last_synced_at"] == "2026-12-22T01:05:00+05:30"

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/sources") as r:
            sources_res = json.loads(r.read().decode("utf-8"))
        assert sources_res["counts"]["nhpc_tenders"] == 1

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/") as r:
            assert r.status == 200
            assert "OpenTender SPA" in r.read().decode("utf-8")
    finally:
        server.shutdown()
        server.server_close()


def test_http_api_export_tenders_excel_discover_and_for_you(tmp_path: Path):
    from openpyxl import load_workbook
    from services.excel_export import TENDERS_EXPORT_COLUMNS_DISCOVER, TENDERS_EXPORT_COLUMNS_FOR_YOU

    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=tmp_path / "data", require_auth=False)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # 1) Discover export with 100 rows (including long wrapped title & numeric-like ID)
        discover_rows = [
            {
                "s_no": i + 1,
                "tender_id": f"20260000{i:03d}" if i == 0 else f"GEM/2026/B/{1000 + i}",
                "title": (
                    "GIS related Survey Services - LUMPSUM; As per tender, GIS related Survey Services - LUMPSUM; As per tender"
                    if i == 0
                    else f"Consultancy Tender #{i + 1}"
                ),
                "authority": "National Institute of Urban Affairs & State Water Resources Department",
                "state_location": "Uttar Pradesh",
                "category_vertical": "Consultancy & Advisory",
                "estimated_value": 5000000 + i * 10000,
                "closing_at": "2027-01-15T17:00:00+05:30",
                "portal_source": "GeM BidPlus",
                "why_matched": "Title/Scope: GIS, Survey [Climate Risk & AI/GIS]",
                "emd_preferences": "EMD: ₹1,00,000 | MSE / EMD Exemption",
                "portal_link": f"https://bidplus.gem.gov.in/bid/{1000 + i}",
            }
            for i in range(100)
        ]
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/export/tenders-excel",
            data=json.dumps(
                {"tenders": discover_rows, "include_fit": False, "source_view": "discover"}
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            assert "spreadsheetml.sheet" in (resp.headers.get("Content-Type") or "")
            assert "opentender-discover-top100-" in (resp.headers.get("Content-Disposition") or "")
            wb = load_workbook(BytesIO(resp.read()))

        ws = wb["Discover Tenders"]
        assert ws.freeze_panes == "A2"
        assert ws.auto_filter.ref == "A1:L101"
        assert ws.row_dimensions[1].height == 28
        headers = [ws.cell(row=1, column=c).value for c in range(1, 13)]
        assert headers == list(TENDERS_EXPORT_COLUMNS_DISCOVER)
        assert ws.cell(row=1, column=1).fill.start_color.rgb.endswith("0F172A")
        assert ws.column_dimensions["A"].width == 7
        assert ws.column_dimensions["B"].width == 24
        assert ws.column_dimensions["C"].width == 48
        assert ws.column_dimensions["D"].width == 34
        assert ws.column_dimensions["J"].width == 34
        assert ws.column_dimensions["K"].width == 24
        assert ws.column_dimensions["L"].width == 36

        # Deduplicated GeM title, explicit text format on Tender ID, clickable hyperlink
        assert ws.cell(row=2, column=2).number_format == "@"
        assert ws.cell(row=2, column=2).value == "20260000000"
        assert ws.cell(row=2, column=3).value == "GIS related Survey Services - LUMPSUM; As per tender"
        assert ws.cell(row=2, column=3).alignment.wrap_text is True
        assert ws.cell(row=2, column=3).alignment.vertical == "top"
        assert ws.cell(row=2, column=10).value == "Title/Scope: GIS, Survey [Climate Risk & AI/GIS]"
        assert ws.cell(row=2, column=11).value == "EMD: ₹1,00,000 | MSE / EMD Exemption"
        assert ws.cell(row=2, column=12).hyperlink is not None
        assert ws.cell(row=2, column=12).hyperlink.target == "https://bidplus.gem.gov.in/bid/1000"
        assert (ws.row_dimensions[2].height or 0) >= 24
        assert ws.cell(row=3, column=1).fill.start_color.rgb.endswith("F8FAFC")
        assert ws.max_row == 101

        # 2) For You export automatically appends Fit Score (%) and Recommendation + 3 actionable cols
        for_you_rows = [
            {
                **discover_rows[0],
                "category_vertical": "Water & Environmental Management",
                "fit_score": 92,
                "recommendation": "Must File",
            }
        ]
        req_fy = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/export/tenders-excel",
            data=json.dumps(
                {"tenders": for_you_rows, "include_fit": True, "source_view": "for_you"}
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_fy) as resp_fy:
            assert resp_fy.status == 200
            wb_fy = load_workbook(BytesIO(resp_fy.read()))

        ws_fy = wb_fy["For You Opportunities"]
        assert ws_fy.freeze_panes == "A2"
        assert ws_fy.auto_filter.ref == "A1:N2"
        headers_fy = [ws_fy.cell(row=1, column=c).value for c in range(1, 15)]
        assert headers_fy == list(TENDERS_EXPORT_COLUMNS_FOR_YOU)
        assert ws_fy.cell(row=2, column=10).value == 92
        assert ws_fy.cell(row=2, column=11).value == "Must File"
        assert ws_fy.cell(row=2, column=12).value == "Title/Scope: GIS, Survey [Climate Risk & AI/GIS]"
        assert ws_fy.cell(row=2, column=13).value == "EMD: ₹1,00,000 | MSE / EMD Exemption"
        assert ws_fy.cell(row=2, column=14).hyperlink is not None
    finally:
        server.shutdown()
        server.server_close()


def test_scoring_blocks_buyer_name_false_positives_and_penalizes_noise():
    from scrapers.briefing import DEFAULT_PROFILE, clean_tender_title, match_and_verdict
    from services.ai_analyzer import compute_deep_fit_score

    # 1) Repeated GeM comma-separated title deduplication
    raw_gem_title = "GIS related Survey Services - LUMPSUM; As per tender, GIS related Survey Services - LUMPSUM; As per tender"
    assert clean_tender_title(raw_gem_title) == "GIS related Survey Services - LUMPSUM; As per tender"

    # 2) Goods Transport Service & Sweeper from Ministry of Environment must NOT match Must File (80+)
    for noise_title in (
        "Goods Transport Service - LCV Truck Hiring",
        "Hiring of Sweeper and Sanitation Service - Manpower",
    ):
        tender_obj = {
            "id": "noise-1",
            "title": noise_title,
            "authority": "Ministry of Environment Forest and Climate Change",
            "state": "Uttar Pradesh",
            "category": "Services",
            "value": 2_000_000,
        }
        res = compute_deep_fit_score(tender_obj, [], DEFAULT_PROFILE)
        assert res["fit_score"] < 45
        assert res["recommendation_tier"] == "LOW_FIT"
        assert not any(k.lower() in {"environment", "climate", "climate action"} for k in res["matched_keywords"])
        assert any("penalty" in g.lower() for g in res["eligibility_gaps"])

        mv = match_and_verdict(tender_obj, DEFAULT_PROFILE)
        assert mv["score"] < 45

    # 3) Explicit consultancy/GIS scope overrides noise word when legitimately paired
    legit_gis = {
        "id": "legit-1",
        "title": "GIS Mapping and EIA Study with Field Vehicle Hiring Support",
        "authority": "Ministry of Environment Forest and Climate Change",
        "state": "Uttar Pradesh",
        "category": "Consultancy",
        "value": 3_500_000,
    }
    res_legit = compute_deep_fit_score(legit_gis, [], DEFAULT_PROFILE)
    assert res_legit["fit_score"] >= 70
    assert "GIS" in res_legit["matched_keywords"]


def test_ai_qa_score_consistency_structured_bullets_and_on_demand_pdf(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)

    store = TenderStore(tmp_path / "data")
    now = datetime.now(IST)
    cid = CanonicalTender.make_canonical_id("gem_browser", "GEM/2026/B/999001")
    t = CanonicalTender(
        canonical_id=cid,
        identity=TenderIdentity(
            source="gem_browser",
            source_portal="https://bidplus.gem.gov.in",
            source_tender_id="GEM/2026/B/999001",
            tender_number="GEM/2026/B/999001",
        ),
        procurement=ProcurementInfo(
            title="GIS related Survey Services - LUMPSUM; As per tender, GIS related Survey Services - LUMPSUM; As per tender",
            category="Consultancy",
        ),
        organization=OrganizationInfo(authority="Ministry of Defence"),
        geography={"state": "Uttar Pradesh"},
        financial=FinancialInfo(estimated_value=9_000_000.0, emd_amount=180_000.0, tender_fee=0.0),
        dates={"bid_submission_end": datetime(2027, 1, 4, 17, 0, tzinfo=IST)},
        documents=[
            TenderDocument(
                title="GeM Bid PDF",
                type="nit",
                source_url="https://bidplus.gem.gov.in/showbidDocument/999001",
            )
        ],
        status="active",
        provenance=ProvenanceInfo(
            official_source_url="https://bidplus.gem.gov.in/showbidDocument/999001",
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

    def fake_pdf_fetch(url: str):
        return b"%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF", url, "application/pdf"

    monkeypatch.setattr(
        "services.ai_analyzer.extract_pdf_pages",
        lambda raw, doc_name="doc.pdf": [
            {
                "doc": doc_name,
                "page": 1,
                "text": (
                    "Scope of Work: DGPS and GIS topographic survey with deliverables in SHP, DWG, and GEO-TIFF.\n"
                    "Minimum Annual Turnover required: Rs. 1.50 Crore. Past Experience: 3 years.\n"
                    "MSME bidders with Udyam Registration are exempted from EMD."
                ),
            }
        ],
    )

    qa_elig = analyze_tender(
        cid,
        question="Are we eligible based on EHM's profile?",
        root=tmp_path,
        data_dir=tmp_path / "data",
        fetcher=fake_pdf_fetch,
    )
    assert qa_elig.fit_score == qa_elig.ehm_fit_verdict.score
    assert f"{qa_elig.fit_score}%" in (qa_elig.answer_to_question or "")
    assert "**Verdict / Direct Answer**" in (qa_elig.answer_to_question or "")
    assert "**Key Extracted Details**" in (qa_elig.answer_to_question or "")
    assert "**Actionable Next Step**" in (qa_elig.answer_to_question or "")
    assert "04 Jan 2027, 05:00 PM IST" in (qa_elig.answer_to_question or "")
    assert "2027-01-04T17:00" not in (qa_elig.answer_to_question or "")
    # On-demand extraction cached PDF chunks and grounded citations in Page 1
    assert (tmp_path / "data" / "indexes" / "chunks" / f"{cid}.json.gz").exists()
    assert any(c.page == 1 for c in qa_elig.citations)

    qa_scope = analyze_tender(
        cid,
        question="Summarize scope & key deliverables",
        root=tmp_path,
        data_dir=tmp_path / "data",
    )
    scope_ans = qa_scope.answer_to_question or ""
    assert scope_ans.count("GIS related Survey Services - LUMPSUM; As per tender") <= 2
    assert "SHP, DWG, GEO-TIFF" in scope_ans or "GIS" in scope_ans

    # Also verify /api/ai/ask HTTP alias honors fit_score override consistently
    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=tmp_path / "data", require_auth=False)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/ai/ask",
            data=json.dumps({"tender_id": cid, "question": "Are we eligible?", "fit_score": 89, "recommendation": "Must File"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        assert payload["fit_score"] == 89
        assert payload["ehm_fit_verdict"]["score"] == 89
        assert "89%" in payload["answer_to_question"]
    finally:
        server.shutdown()
        server.server_close()


def test_password_gate_zero_loopholes(tmp_path: Path):
    import http.cookiejar
    import urllib.error

    pub_data = tmp_path / "apps" / "web" / "public" / "data"
    pub_data.mkdir(parents=True, exist_ok=True)
    (pub_data / "secret.json").write_text('{"secret": true}', encoding="utf-8")

    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=tmp_path / "data")
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # Unauthenticated status & health succeed; protected API & /data return 401
        with urllib.request.urlopen(f"{base}/api/health") as r:
            assert r.status == 200
        with urllib.request.urlopen(f"{base}/api/auth/status") as r:
            assert json.loads(r.read().decode()) == {"authenticated": False}

        for protected_path in (
            "/api/tenders",
            "/api/for-you",
            "/api/profile",
            "/data/secret.json",
            "//data/secret.json",
        ):
            try:
                urllib.request.urlopen(f"{base}{protected_path}")
                raise AssertionError(f"Expected 401 on {protected_path}")
            except urllib.error.HTTPError as exc:
                assert exc.code == 401

        for method in ("POST", "DELETE"):
            req = urllib.request.Request(f"{base}/api/bids/123", data=b"{}", method=method)
            try:
                urllib.request.urlopen(req)
                raise AssertionError(f"Expected 401 on {method}")
            except urllib.error.HTTPError as exc:
                assert exc.code == 401

        # Wrong password -> 401
        bad_req = urllib.request.Request(
            f"{base}/api/auth/unlock",
            data=json.dumps({"password": "wrong-password"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            urllib.request.urlopen(bad_req)
            raise AssertionError("Expected 401 for wrong password")
        except urllib.error.HTTPError as exc:
            assert exc.code == 401
            assert "Incorrect password" in exc.read().decode()

        # Valid EHM@123 unlock sets HttpOnly SameSite=Lax session cookie (no Max-Age / Expires)
        cj = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
        good_req = urllib.request.Request(
            f"{base}/api/auth/unlock",
            data=json.dumps({"password": "EHM@123"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with opener.open(good_req) as r:
            assert r.status == 200
            set_cookie = r.headers.get("Set-Cookie") or ""
            assert "HttpOnly" in set_cookie
            assert "SameSite=Lax" in set_cookie
            assert "Max-Age" not in set_cookie and "Expires" not in set_cookie
            assert json.loads(r.read().decode()) == {"authenticated": True}

        with opener.open(f"{base}/api/auth/status") as r:
            assert json.loads(r.read().decode()) == {"authenticated": True}
        with opener.open(f"{base}/api/profile") as r:
            assert r.status == 200
        with opener.open(f"{base}/data/secret.json") as r:
            assert r.status == 200

        # Logout clears cookie and locks endpoints again
        with opener.open(urllib.request.Request(f"{base}/api/auth/logout", data=b"{}", method="POST")) as r:
            assert "Max-Age=0" in (r.headers.get("Set-Cookie") or "")
            assert json.loads(r.read().decode()) == {"authenticated": False}

        try:
            opener.open(f"{base}/api/profile")
            raise AssertionError("Expected 401 after logout")
        except urllib.error.HTTPError as exc:
            assert exc.code == 401

        # Rate limit after 10 failed attempts within 5 minutes
        for idx in range(10):
            try:
                urllib.request.urlopen(
                    urllib.request.Request(
                        f"{base}/api/auth/unlock",
                        data=json.dumps({"password": f"bad-{idx}"}).encode(),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                )
            except urllib.error.HTTPError as exc:
                assert exc.code == 401
        try:
            urllib.request.urlopen(
                urllib.request.Request(
                    f"{base}/api/auth/unlock",
                    data=json.dumps({"password": "bad-11"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
            )
            raise AssertionError("Expected 429 on 11th failed attempt")
        except urllib.error.HTTPError as exc:
            assert exc.code == 429
    finally:
        server.shutdown()
        server.server_close()


def test_search_word_boundary_and_match_modes(tmp_path: Path):
    """Searching 'tiles' must never return 'tires' or 'textiles', and must support AND/OR chips cleanly."""
    import gzip

    from services.tender_index import TenderIndexStore

    data_dir = tmp_path / "data"
    idx_dir = data_dir / "indexes"
    idx_dir.mkdir(parents=True, exist_ok=True)
    rows = [
        {
            "id": "tile-1",
            "title": "Supply and Fixing of Ceramic Wall Tiles and Vitrified Flooring",
            "authority": "PWD Lucknow",
            "state": "Uttar Pradesh",
            "category": "Works",
            "status": "active",
            "source": "up_browser",
            "closing_at": "2027-02-01T17:00:00+05:30",
            "published_at": "2026-12-20T10:00:00+05:30",
        },
        {
            "id": "tile-2",
            "title": "Providing Vitrified Floor Tile in Government Hospital",
            "authority": "CPWD",
            "state": "Delhi",
            "category": "Works",
            "status": "active",
            "source": "central_browser",
            "closing_at": "2027-02-05T17:00:00+05:30",
            "published_at": "2026-12-21T10:00:00+05:30",
        },
        {
            "id": "tire-1",
            "title": "Purchase of Tires and Tubes for Heavy Transport Vehicles",
            "authority": "State Transport",
            "state": "Uttar Pradesh",
            "category": "Goods",
            "status": "active",
            "source": "gem_browser",
            "closing_at": "2027-02-02T17:00:00+05:30",
            "published_at": "2026-12-19T10:00:00+05:30",
        },
        {
            "id": "textile-1",
            "title": "Procurement of Cotton Textiles and Uniforms",
            "authority": "Directorate of Stores",
            "state": "Delhi",
            "category": "Goods",
            "status": "active",
            "source": "gem_browser",
            "closing_at": "2027-02-03T17:00:00+05:30",
            "published_at": "2026-12-18T10:00:00+05:30",
        },
    ]
    (idx_dir / "search-docs.json.gz").write_bytes(gzip.compress(json.dumps(rows).encode("utf-8")))
    store = TenderIndexStore(root=tmp_path, data_dir=data_dir)

    res_tiles = store.query_tenders(q="tiles")
    ids_tiles = {x["id"] for x in res_tiles["items"]}
    assert ids_tiles == {"tile-1", "tile-2"}
    assert "tire-1" not in ids_tiles
    assert "textile-1" not in ids_tiles

    res_none = store.query_tenders(q="xyznonexistent")
    assert res_none["total"] == 0
    assert res_none["items"] == []

    res_and = store.query_tenders(keywords=["tile", "flooring"], match_mode="AND")
    assert [x["id"] for x in res_and["items"]] == ["tile-1"]

    res_or = store.query_tenders(keywords=["tile", "tires"], match_mode="OR")
    assert {x["id"] for x in res_or["items"]} == {"tile-1", "tile-2", "tire-1"}


def _build_synthetic_pdf_bytes(text: str) -> bytes:
    """Create a valid minimal single-page PDF readable by pypdf without external binaries."""
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 11 Tf 40 720 Td ({safe}) Tj ET".encode("latin-1")
    objs = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
        b"4 0 obj << /Length " + str(len(stream)).encode("ascii") + b" >> stream\n" + stream + b"\nendstream endobj\n",
        b"5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(f"trailer << /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii"))
    return bytes(out)


def test_three_tier_decomposer_and_synonyms(tmp_path: Path):
    """Tier A short queries ('developing a pipeline', 'STP'), Tier B long SIDBI REOI paste, and state aliases."""
    import gzip

    from services.query_decomposer import decompose_query
    from services.tender_index import TenderIndexStore

    d_short = decompose_query("developing a pipeline")
    assert d_short.tier == "short"
    assert d_short.meaningful_terms == ["developing", "pipeline"]
    assert d_short.phrase_boost_re is not None

    d_long = decompose_query(
        "Request for Expressions of Interest (REOI) Selection of Consultants for "
        "Technical Assistance Programme on Climate Adaptation Investments by "
        "Small Industries Development Bank of India (SIDBI) GEM/2026/B/999001"
    )
    assert d_long.tier == "long"
    labels = [c.label for c in d_long.chips]
    assert len(labels) <= 4
    assert "GEM/2026/B/999001" in labels
    assert "SIDBI" in labels
    assert any("Technical Assistance" in lbl for lbl in labels)

    data_dir = tmp_path / "data"
    idx_dir = data_dir / "indexes"
    idx_dir.mkdir(parents=True, exist_ok=True)
    rows = [
        {
            "id": "pipe-1",
            "title": "Developing a Data Pipeline for Real-Time Flood Forecasting",
            "authority": "NRSC",
            "state": "Orissa",
            "category": "IT",
            "status": "active",
            "source": "central_browser",
        },
        {
            "id": "stp-1",
            "title": "Design and Construction of 20 MLD Sewage Treatment Plant with Operation and Maintenance",
            "authority": "UP Jal Nigam",
            "state": "Uttar Pradesh",
            "category": "Works",
            "status": "active",
            "source": "up_browser",
        },
        {
            "id": "sidbi-1",
            "title": "Consultancy for Technical Assistance Programme on Climate Adaptation Investments",
            "authority": "Small Industries Development Bank of India",
            "state": "Delhi",
            "category": "Consultancy",
            "status": "active",
            "source": "niua_tenders",
        },
    ]
    (idx_dir / "search-docs.json.gz").write_bytes(gzip.compress(json.dumps(rows).encode("utf-8")))
    store = TenderIndexStore(root=tmp_path, data_dir=data_dir)

    res_pipe = store.query_tenders(q="developing a pipeline")
    assert [x["id"] for x in res_pipe["items"]] == ["pipe-1"]

    res_stp = store.query_tenders(q="STP")
    assert [x["id"] for x in res_stp["items"]] == ["stp-1"]

    res_state = store.query_tenders(state="Odisha")
    assert [x["id"] for x in res_state["items"]] == ["pipe-1"]

    res_sidbi = store.query_tenders(
        q="Selection of Consultants for Technical Assistance Programme on Climate Adaptation Investments by Small Industries Development Bank of India (SIDBI)",
        match_mode="AND",
    )
    assert [x["id"] for x in res_sidbi["items"]] == ["sidbi-1"]


def test_per_tender_eligibility_isolation_and_pdf_upload(tmp_path: Path):
    """Uploading an NIT PDF extracts EMD/Turnover/Experience strictly onto that tender_id with zero bleed."""
    import gzip

    from services.ai_analyzer import DEFAULT_PROFILE, analyze_offline
    from services.http_api import create_server
    from services.tender_index import TenderIndexStore

    data_dir = tmp_path / "data"
    idx_dir = data_dir / "indexes"
    idx_dir.mkdir(parents=True, exist_ok=True)
    rows = [
        {
            "id": "iso-t1",
            "title": "Waterbody Rejuvenation and Lake Restoration Works",
            "authority": "State Water Dept",
            "state": "Odisha",
            "category": "Consultancy",
            "status": "active",
            "source": "osdma_tenders",
        },
        {
            "id": "iso-t2",
            "title": "Canteen Services and Housekeeping Manpower Contract",
            "authority": "Ministry of Environment",
            "state": "Uttar Pradesh",
            "category": "Services",
            "status": "active",
            "source": "gem_browser",
        },
        {
            "id": "iso-t3",
            "title": "Supply of Carbon brushes and Electrical Spares",
            "authority": "NHPC",
            "state": "Uttarakhand",
            "category": "Goods",
            "status": "active",
            "source": "nhpc_tenders",
        },
    ]
    (idx_dir / "search-docs.json.gz").write_bytes(gzip.compress(json.dumps(rows).encode("utf-8")))
    TenderIndexStore(root=tmp_path, data_dir=data_dir).ensure_fresh()

    # Noise / 0-keyword tenders capped <= 45% LOW_FIT
    a_canteen = analyze_offline(rows[1], [], DEFAULT_PROFILE)
    a_carbon = analyze_offline(rows[2], [], DEFAULT_PROFILE)
    assert a_canteen.fit_score <= 45 and a_canteen.recommendation_tier == "LOW_FIT"
    assert a_carbon.fit_score <= 45 and a_carbon.recommendation_tier == "LOW_FIT"

    pdf_bytes = _build_synthetic_pdf_bytes(
        "Notice Inviting Tender EMD: Rs. 50 Lakhs. Minimum average annual turnover Rs. 2.5 Crore. "
        "Bidder must have 5 years of experience in similar works. MSME Startup exemption applicable."
    )

    server = create_server(host="127.0.0.1", port=0, root=tmp_path, data_dir=data_dir, require_auth=False)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{server.server_port}"
        up_req = urllib.request.Request(
            f"{base}/api/tenders/iso-t1/upload-pdf",
            data=pdf_bytes,
            headers={"Content-Type": "application/pdf", "X-Filename": "sample-nit.pdf"},
            method="POST",
        )
        with urllib.request.urlopen(up_req) as r:
            up_res = json.loads(r.read().decode())
        assert up_res["ok"] is True
        assert up_res["tender_id"] == "iso-t1"
        assert up_res["emd_amount"] == 5_000_000
        assert "2.5 Crore" in up_res["turnover"]
        assert "5 years" in up_res["experience"]
        assert up_res["msme_flag"] is True

        # Verify tender-2 remains completely isolated and unpolluted
        with urllib.request.urlopen(f"{base}/api/tenders/iso-t2/eligibility") as r2:
            e2 = json.loads(r2.read().decode())
        assert e2["tender_id"] == "iso-t2"
        assert e2["emd"] == "Refer NIT Document"
        assert e2["turnover"] == "Refer NIT Document"
        assert e2["experience"] == "Refer NIT Document"
    finally:
        server.shutdown()
        server.server_close()
