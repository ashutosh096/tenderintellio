"""Unit tests for daily morning briefing generation and verdict classification."""

from __future__ import annotations

import gzip
import json
from datetime import datetime, timedelta
from pathlib import Path

from scrapers.briefing import classify_ehm_category, generate_daily_brief
from scrapers.core.dates import IST


def test_generate_daily_brief_outputs_md_and_json(tmp_path: Path):
    now = datetime.now(IST)
    docs = [
        {
            "id": "a1" * 12,
            "title": "Climate Change & GIS Watershed Assessment Consultancy",
            "authority": "NIUA",
            "source": "niua_tenders",
            "portal": "https://niua.in/tenders",
            "tender_number": "2026_NIUA_1001_1",
            "ref": "NIUA/RFP/01",
            "category": "Consultancy",
            "value": 5_000_000.0,
            "emd": 100_000.0,
            "closing_at": (now + timedelta(days=10)).isoformat(),
            "first_seen_at": (now - timedelta(hours=2)).isoformat(),
            "status": "active",
            "url": "https://niua.in/t1.pdf",
        },
        {
            "id": "b2" * 12,
            "title": "General Office Stationery Supply",
            "authority": "CGWB",
            "source": "cgwb_browser",
            "portal": "https://cgwb.gov.in",
            "tender_number": None,
            "ref": "CGWB/2026/02",
            "category": "Goods",
            "value": None,
            "emd": None,
            "closing_at": (now + timedelta(days=8)).isoformat(),
            "first_seen_at": (now - timedelta(days=3)).isoformat(),
            "status": "active",
            "url": "https://cgwb.gov.in/t2",
        },
    ]

    index_path = tmp_path / "data/indexes/search-docs.json.gz"
    index_path.parent.mkdir(parents=True)
    index_path.write_bytes(gzip.compress(json.dumps(docs).encode("utf-8")))

    profile_path = tmp_path / "data/company-profile.json"
    profile_path.write_text(
        json.dumps(
            {
                "companyName": "EHM Consultancy",
                "industries": ["climate", "environment"],
                "productCategories": ["GIS"],
                "services": ["consultancy"],
                "preferredStates": [],
                "msme": True,
                "startup": True,
                "pastProjectKeywords": ["climate", "GIS", "watershed", "consultancy"],
            }
        ),
        "utf-8",
    )

    md_out = tmp_path / "data/briefings/latest-brief.md"
    json_out = tmp_path / "apps/web/public/data/briefing.json"

    payload = generate_daily_brief(
        search_docs_path=index_path,
        details_dir=tmp_path / "data/details",
        profile_path=profile_path,
        markdown_out=md_out,
        json_out=json_out,
        now=now,
    )

    assert payload["summary"]["total_active_tenders"] == 2
    assert payload["summary"]["active_portals"] == 2
    assert payload["summary"]["new_last_24h"] == 1
    assert payload["summary"]["bid_count"] == 1
    assert payload["bid_matches"][0]["tender_id"] == "2026_NIUA_1001_1"
    assert payload["bid_matches"][0]["dashboard_url"].endswith(f"/tender/{'a1' * 12}")
    assert md_out.exists() and "EHM Consultancy" in md_out.read_text("utf-8")
    assert json_out.exists() and json.loads(json_out.read_text("utf-8"))["summary"]["bid_count"] == 1
    assert classify_ehm_category(title="Geophysical Borehole & Aquifer Survey", source="cgwb_browser") == "Geophysical & Hydrogeological Survey"
    assert classify_ehm_category(title="ESG Carbon & Energy Efficiency Audit", source="bee_browser") == "Sustainability & ESG"
    assert classify_ehm_category(title="Workshop & Capacity Building Program", source="ndma_browser") == "Training & Capacity Building"
