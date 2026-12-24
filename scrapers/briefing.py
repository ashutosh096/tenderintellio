"""Daily morning briefing & executive summary generator (deterministic)."""

from __future__ import annotations

import gzip
import json
import re
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from scrapers.core.dates import IST

_WS = re.compile(r"\s+")
_SYSTEM_ID_RE = re.compile(r"^(?:\d{4}_[A-Za-z0-9]+_\d+_\d+|GEM/\d{4}/[A-Za-z]+/\d+)$", re.I)

NOISE_EXCLUSION_RE = re.compile(
    r"\b(?:sweeper|sanitation\s+service\s*[-–—]?\s*manpower|housekeeping|security\s+guard|"
    r"goods\s+transport\s+service|lcv\s+truck|vehicle\s+hiring|catering|canteen(?:\s+services?)?|"
    r"structure\s+painting|25\s*hp\s+motor(?:\s+repair)?|water\s*proofing|plumbing|"
    r"carbon\s+brush(?:es)?|carbon\s+paper|activated\s+carbon\s+filter)\b",
    re.I,
)
CONSULTANCY_OVERRIDE_RE = re.compile(
    r"\b(?:dpr|pmc|eia|gis|consultancy|audit|study)\b",
    re.I,
)


def clean_tender_title(raw: str | None, fallback: str = "") -> str:
    """Collapse repeated comma-separated phrases commonly emitted in GeM bid titles."""
    if not raw:
        return fallback
    text = _WS.sub(" ", str(raw)).strip()
    if not text:
        return fallback
    parts = [p.strip() for p in re.split(r"\s*,\s*", text) if p.strip()]
    if len(parts) <= 1:
        return text

    def _norm(s: str) -> str:
        s_clean = re.sub(r"\.\.\.$", "", s).lower()
        return re.sub(r"[^a-z0-9]+", " ", s_clean).strip()

    kept: list[str] = []
    seen_norm: list[str] = []
    for part in parts:
        n = _norm(part)
        if not n:
            continue
        is_trunc_repeat = part.endswith("...") and len(n) >= 10 and any(prev.startswith(n) for prev in seen_norm)
        is_dup = any(prev == n or (len(n) >= 18 and prev.startswith(n)) for prev in seen_norm)
        if is_dup or is_trunc_repeat:
            continue
        seen_norm.append(n)
        kept.append(part)
    return ", ".join(kept) if kept else text

EHM_DEFAULT_KEYWORDS: list[str] = [
    "Sewage Treatment Plant",
    "Biodiversity",
    "Biodiversity Assessment",
    "Waterbody Rejuvenation",
    "Waterbody Restoration",
    "GIS",
    "Geophysical Assessment",
    "Solar Plant",
    "Sustainability",
    "Climate Action",
    "Smart Water Management",
    "Hydrogeology",
    "Ground Gravity Magnetic Survey",
    "DGPS",
    "Environmental Impact Assessment",
    "Watershed",
    "ESG",
]

DEFAULT_PROFILE: dict[str, Any] = {
    "id": "ehm-consultancy-pvt-ltd",
    "companyName": "EHM Consultancy Private Limited",
    "headquarters": "Kanpur, Uttar Pradesh",
    "entity_type": "Private Limited",
    "profile_version": 2,
    "years_in_operation": 8,
    "yearsInBusiness": 8,
    "avg_annual_turnover_lakhs": 250,
    "turnover": 25_000_000,
    "msme_udyam": True,
    "dpiit_startup": True,
    "msme": True,
    "startup": True,
    "must_file_threshold": 80,
    "may_file_threshold": 60,
    "verticals_and_keywords": {
        "verticals": [
            "Sustainability & ESG",
            "Water & Environmental Management",
            "Climate Risk & AI/GIS",
            "Geophysical & Hydrogeological Survey",
            "Urban Planning & Infrastructure",
            "Training & Capacity Building",
        ],
        "keywords": list(EHM_DEFAULT_KEYWORDS),
    },
    "industries": ["environment", "climate", "water", "urban", "agriculture", "disaster management"],
    "productCategories": ["GIS", "software", "monitoring", "analytical"],
    "services": ["consultancy", "impact assessment", "study", "DPR", "EIA", "survey", "mobility plan"],
    "completed_projects": [
        {
            "title": "Hiring of Agency for Achieving Climate Action Targets (CSJMU Kanpur)",
            "domain": "Sustainability & ESG",
            "value_lakhs": 5,
        },
        {
            "title": "Centralized Smart Water Management System (Higher Education Dept. UP)",
            "domain": "Water & Environmental Management",
            "value_lakhs": 0,
        },
        {
            "title": "Ground Gravity Magnetic Surveys along with DGPS (Geological Survey of India)",
            "domain": "Geophysical & Hydrogeological Survey",
            "value_lakhs": 0,
        },
    ],
    "certifications": ["PAN", "GSTIN", "ISO 9001", "ISO 14001", "ISO 27001"],
    "key_experts": [
        "Environmental Engineer",
        "GIS & Remote Sensing Analyst",
        "Hydrogeologist",
        "ESG Auditor",
        "Urban Planner",
        "Data Scientist",
    ],
    "preferred_locations": ["Pan-India", "Uttar Pradesh", "Central Ministries"],
    "preferredStates": [],
    "ticket_size_range": {"min_lakhs": 5, "max_lakhs": 500, "max_emd_lakhs": 15},
    "minContractSize": 500_000,
    "maxContractSize": 50_000_000,
    "jv_consortium_open": True,
    "jv_consortium_notes": "Open to Joint Venture / Consortium partnerships on multi-disciplinary or high-value tenders.",
    "pastProjectKeywords": list(EHM_DEFAULT_KEYWORDS),
}

EHM_CATEGORIES: tuple[str, ...] = (
    "Sustainability & ESG",
    "Water & Environmental Management",
    "Climate Risk & AI/GIS",
    "Geophysical & Hydrogeological Survey",
    "Urban Planning & Infrastructure",
    "Training & Capacity Building",
    "General / Other",
)

_EHM_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "Geophysical & Hydrogeological Survey",
        re.compile(
            r"\b(?:geophysical|hydrogeolog(?:ical|y)|ground\s*water|groundwater|ert|resistivity|"
            r"bore\s*hole|borehole|aquifer|cgwb|soil\s+survey|geotechnical|piezometer|meris|icp-ms|hydrograph|seismic)\b",
            re.I,
        ),
    ),
    (
        "Water & Environmental Management",
        re.compile(
            r"\b(?:stp|sewage|wastewater|waste\s*water|water\s*body|waterbody|river|lake|rejuvenation|"
            r"eia|environmental\s+(?:audit|impact|management|clearance|monitoring)|environment|biodiversity|"
            r"pollution|solid\s+waste|waste\s+management|sanitation|effluent|water\s+supply|drinking\s+water|"
            r"wetland|drainage|forestry|ecology)\b",
            re.I,
        ),
    ),
    (
        "Sustainability & ESG",
        re.compile(
            r"\b(?:esg|sustainab(?:ility|le)|green\s+audit|carbon\s+(?:footprint|credit|audit|accounting|emission|trading|neutral|offset)|low\s+carbon|net\s*zero|sdg|energy\s+efficiency|"
            r"energy\s+conservation|adeetie|solar|renewable|clean\s+energy|ghg|emissions?|decarboni[sz]ation)\b",
            re.I,
        ),
    ),
    (
        "Climate Risk & AI/GIS",
        re.compile(
            r"\b(?:climate\s+risk|climate\s+change|climate|disaster|flood|drought|gis|arcgis|remote\s+sensing|"
            r"satellite|artificial\s+intelligence|analytics|machine\s+learning|weather|agro-?met|agromet|"
            r"early\s+warning|cyclone|landslide|heatwave|scada|emergency\s+response|aapda|apda)\b",
            re.I,
        ),
    ),
    (
        "Training & Capacity Building",
        re.compile(
            r"\b(?:training|workshop|capacity\s+building|awareness|iec|tot|seminar|conference|"
            r"orientation|outreach|media\s+campaign|skilling|curriculum)\b",
            re.I,
        ),
    ),
    (
        "Urban Planning & Infrastructure",
        re.compile(
            r"\b(?:urban\s+planning|urban|mobility|transit|smart\s+city|master\s+plan|municipal|niua|dpr|"
            r"town\s+planning|highway|expressway|road|bridge|building|civil\s+work|infrastructure|housing|"
            r"metro|transport|renovation|construction|repair)\b",
            re.I,
        ),
    ),
)


def classify_ehm_category(
    *,
    title: str | None = None,
    category: str | None = None,
    description: str | None = None,
    authority: str | None = None,
    source: str | None = None,
) -> str:
    """Deterministically map a tender into one of EHM Consultancy's 6 service verticals."""
    core_text = _WS.sub(" ", " ".join(p for p in (title, category, description) if p)).strip()
    if core_text:
        for label, pat in _EHM_RULES:
            if pat.search(core_text):
                return label

    src = (source or "").lower()
    auth = (authority or "").lower()
    if src == "bee_browser" or "bureau of energy efficiency" in auth:
        return "Sustainability & ESG"
    if src == "cgwb_browser" or "central ground water board" in auth:
        return "Geophysical & Hydrogeological Survey"
    if src in {"niua_tenders", "nhai_tenders"} or "urban affairs" in auth or "highways authority" in auth:
        return "Urban Planning & Infrastructure"
    if src in {"ndma_browser", "usdma_tenders", "asdma_tenders", "osdma_tenders"} or "disaster management" in auth:
        return "Climate Risk & AI/GIS"
    return "General / Other"


def load_company_profile(profile_path: Path | None) -> dict[str, Any]:
    """Load a CompanyProfile JSON file (single profile, multi-profile bundle, or Workspace export) with safe defaults."""
    if profile_path is not None and profile_path.exists():
        try:
            raw = json.loads(profile_path.read_text("utf-8"))
            if isinstance(raw, dict):
                if isinstance(raw.get("profiles"), list) and raw["profiles"]:
                    active_id = str(raw.get("active_profile_id") or "")
                    selected = next(
                        (p for p in raw["profiles"] if isinstance(p, dict) and str(p.get("id") or "") == active_id),
                        None,
                    )
                    if selected is None:
                        selected = next((p for p in raw["profiles"] if isinstance(p, dict)), None)
                    if selected is not None:
                        raw = selected
                elif isinstance(raw.get("profile"), dict):
                    raw = raw["profile"]
                elif isinstance(raw.get("companyProfile"), dict):
                    raw = raw["companyProfile"]
                merged = dict(DEFAULT_PROFILE)
                merged.update({k: v for k, v in raw.items() if v is not None})
                return merged
        except Exception:  # noqa: BLE001
            pass
    return dict(DEFAULT_PROFILE)


def format_inr_compact(amount: float | int | None) -> str:
    if amount is None:
        return "Not disclosed"
    val = float(amount)
    if val >= 1e7:
        return f"Rs. {val / 1e7:.2f} Cr"
    if val >= 1e5:
        return f"Rs. {val / 1e5:.2f} L"
    if val >= 1e3:
        return f"Rs. {val / 1e3:.1f} K"
    return f"Rs. {int(round(val)):,}"


def _clean_ident(value: str | None) -> str | None:
    if not value:
        return None
    val = unquote(value) if "%" in value else value
    return val.strip() or None


def _unique_terms(values: list[str] | None) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in values or []:
        clean = _WS.sub(" ", str(raw)).strip()
        key = clean.lower()
        if not clean or key in seen:
            continue
        seen.add(key)
        out.append(clean)
    return out


_PHRASE_SYNONYMS: dict[str, tuple[str, ...]] = {
    "sewage treatment plant": ("sewage treatment plant", "sewerage treatment plant", "stp"),
    "effluent treatment plant": ("effluent treatment plant", "etp"),
    "water treatment plant": ("water treatment plant", "wtp"),
    "waterbody rejuvenation": ("waterbody rejuvenation", "water body rejuvenation", "lake rejuvenation", "pond restoration", "river rejuvenation"),
    "waterbody restoration": ("waterbody restoration", "water body restoration", "lake rejuvenation", "pond restoration", "waterbody rejuvenation"),
    "environmental impact assessment": ("environmental impact assessment", "eia"),
    "detailed project report": ("detailed project report", "dpr"),
    "project management consultancy": ("project management consultancy", "project management consultant", "pmc"),
    "geophysical assessment": ("geophysical assessment", "geophysical survey", "hydrogeological survey", "ert survey"),
    "biodiversity assessment": ("biodiversity assessment", "bio-diversity assessment", "biodiversity study", "biodiversity survey"),
    "gis": ("gis", "geographic information system", "geographical information system", "remote sensing"),
    "gis assessment": ("gis assessment", "gis survey", "gis mapping", "remote sensing"),
    "smart water management": ("smart water management", "scada water management"),
}


def _contains_term(haystack: str, raw_term: str) -> bool:
    """Strict whole-word / contiguous-phrase match plus curated domain synonyms."""
    term = _WS.sub(" ", raw_term).strip().lower()
    if not term or not haystack:
        return False
    alts = _PHRASE_SYNONYMS.get(term, (term,))
    for cand in alts:
        words = [re.escape(w) for w in cand.split() if w]
        if not words:
            continue
        pat = r"\s+".join(words)
        if re.search(rf"(?<![a-z0-9]){pat}s?(?![a-z0-9])", haystack, re.I):
            return True
    return False


def _parse_dt(raw: str | None, fallback_tz) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=fallback_tz)
    except ValueError:
        return None


def _parse_inr_threshold(text: str | None) -> float | None:
    if not text:
        return None
    cr = re.search(r"(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d+)?)\s*(?:crores?|cr\.?)\b", text, re.I)
    if cr:
        return float(cr.group(1).replace(",", "")) * 1e7
    lk = re.search(r"(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d+)?)\s*(?:lakhs?|lac?s\.?)\b", text, re.I)
    if lk:
        return float(lk.group(1).replace(",", "")) * 1e5
    plain = re.search(r"(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)", text, re.I)
    if plain:
        return float(plain.group(1).replace(",", ""))
    return None


def _load_detail_map(docs: list[dict[str, Any]], details_dir: Path) -> dict[str, dict[str, Any]]:
    if not details_dir.exists():
        return {}
    needed_prefixes = {str(d.get("id", ""))[:2].lower() for d in docs if d.get("id")}
    out: dict[str, dict[str, Any]] = {}
    for prefix in sorted(p for p in needed_prefixes if p):
        shard = details_dir / f"{prefix}.json.gz"
        if not shard.exists():
            continue
        try:
            payload = json.loads(gzip.decompress(shard.read_bytes()))
            if isinstance(payload, dict):
                out.update(payload)
        except Exception:  # noqa: BLE001
            continue
    return out


def match_and_verdict(
    doc: dict[str, Any],
    profile: dict[str, Any],
    *,
    detail: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Match one tender against CompanyProfile (mirrors apps/web/src/lib/match.ts)."""
    ref_now = now or datetime.now(IST)
    detail = detail or {}
    ai_opp = (((doc.get("ai") or detail.get("ai") or {}).get("summary") or {}).get("opportunity") or {}).get("value")
    description = doc.get("description") or detail.get("description")
    clean_title = clean_tender_title(doc.get("title"))
    scope_haystack = " ".join(
        p for p in (clean_title, doc.get("category"), description, ai_opp) if p
    )
    scope_haystack = _WS.sub(" ", scope_haystack).lower()

    interest_terms = _unique_terms(
        list(profile.get("industries") or [])
        + list(profile.get("productCategories") or [])
        + list(profile.get("services") or [])
    )
    keyword_terms = _unique_terms(list(profile.get("pastProjectKeywords") or []))

    matched_interests = [t for t in interest_terms if _contains_term(scope_haystack, t)]
    matched_kw_terms = [t for t in keyword_terms if _contains_term(scope_haystack, t)]
    matched_keywords = _unique_terms(matched_kw_terms + matched_interests)

    interest_score = min(35, 25 + (len(matched_interests) - 1) * 5) if matched_interests else 0
    if matched_kw_terms:
        keyword_score = min(20, len(matched_kw_terms) * 7) if matched_interests else min(45, 25 + (len(matched_kw_terms) - 1) * 10)
    else:
        keyword_score = 0
    score: float = min(45, interest_score + keyword_score)

    reasons: list[str] = []
    if matched_kw_terms:
        reasons.append(f"Matched keywords: {', '.join(matched_kw_terms)}")
    if matched_interests:
        reasons.append(f"Matches interest: {', '.join(matched_interests)}")

    preferred_states = [str(s).strip().lower() for s in (profile.get("preferredStates") or []) if str(s).strip()]
    state_val = (doc.get("state") or "").strip()
    if not preferred_states:
        score += 10
    elif state_val and state_val.lower() in preferred_states:
        score += 20
        reasons.append(f"State: {state_val}")

    val = doc.get("value")
    if val is not None:
        min_c = profile.get("minContractSize") or 0
        max_c = profile.get("maxContractSize")
        if val >= min_c and (max_c is None or val <= max_c):
            score += 25
            reasons.append("Contract size fits range")

    if profile.get("msme") or profile.get("startup"):
        score += 7
        reasons.append("MSME/Startup exemption eligible")

    closing_dt = _parse_dt(doc.get("closing_at"), ref_now.tzinfo)
    if closing_dt is not None:
        days = (closing_dt - ref_now).total_seconds() / 86400
        if days >= 7:
            score += 10
        elif days >= 3:
            score += 5
            reasons.append("Deadline <7 days")
        elif days >= 0:
            reasons.append("Closes very soon")

    title_scope = " ".join(p for p in (clean_title, doc.get("category"), description) if p)
    noise_hit = bool(NOISE_EXCLUSION_RE.search(title_scope) and not CONSULTANCY_OVERRIDE_RE.search(scope_haystack))
    if noise_hit:
        score = min(44.0, max(0.0, score - 40.0))
        reasons.append("Excluded non-consultancy manpower/logistics/maintenance scope (-40 pts)")

    final_score = min(100, max(0, round(score)))
    ext_elig = doc.get("extracted_eligibility") or detail.get("extracted_eligibility") or {}
    req_turnover = _parse_inr_threshold(ext_elig.get("turnover_requirement_text"))
    msme_exempt = bool(re.search(r"msme|mse|startup", str(ext_elig.get("prequalification_text") or ""), re.I)) and bool(
        profile.get("msme") or profile.get("startup")
    )
    prof_turnover = profile.get("turnover")
    max_c = profile.get("maxContractSize")

    if req_turnover is not None and prof_turnover is not None and prof_turnover < req_turnover and not msme_exempt:
        verdict = "NO-BID"
        note = f"Turnover below extracted requirement ({format_inr_compact(req_turnover)})"
    elif val is not None and max_c is not None and val > max_c * 1.5:
        verdict = "NO-BID"
        note = f"Value exceeds max contract size ({format_inr_compact(max_c)})"
    elif final_score >= 55 and matched_keywords:
        verdict = "BID"
        note = f"Strong profile match ({final_score}%)"
    else:
        verdict = "REVIEW"
        note = f"Partial fit ({final_score}%) — review NIT scope"

    return {
        "score": final_score,
        "verdict": verdict,
        "note": note,
        "reasons": reasons,
        "matched_keywords": matched_keywords,
    }


def _brief_entry(doc: dict[str, Any], match: dict[str, Any], base_url: str) -> dict[str, Any]:
    cid = str(doc.get("id") or "")
    tn = _clean_ident(doc.get("tender_number"))
    ref = _clean_ident(doc.get("ref"))
    sys_id = tn if (tn and _SYSTEM_ID_RE.match(tn)) else (ref if (ref and _SYSTEM_ID_RE.match(ref)) else None)
    display_id = sys_id or tn or ref or cid
    closing_at = doc.get("closing_at")
    if closing_at:
        dt = _parse_dt(closing_at, IST)
        closing_display = dt.strftime("%d %b %Y, %I:%M %p") if dt else closing_at
    else:
        closing_display = "Open notice (no closing date)"
    portal = doc.get("portal") or doc.get("source") or "Unknown portal"
    if isinstance(portal, str) and portal.startswith("http"):
        portal_label = doc.get("source") or portal
    else:
        portal_label = portal

    return {
        "id": cid,
        "title": doc.get("title") or "Untitled tender",
        "source": doc.get("source"),
        "portal": portal_label,
        "authority": doc.get("authority") or portal_label,
        "ehm_category": doc.get("ehm_category") or classify_ehm_category(
            title=doc.get("title"),
            category=doc.get("category"),
            description=doc.get("description"),
            authority=doc.get("authority"),
            source=doc.get("source"),
        ),
        "tender_id": display_id,
        "system_tender_id": sys_id,
        "ref": ref,
        "value": doc.get("value"),
        "value_display": format_inr_compact(doc.get("value")),
        "emd": doc.get("emd"),
        "emd_display": format_inr_compact(doc.get("emd")),
        "closing_at": closing_at,
        "closing_display": closing_display,
        "status": doc.get("status"),
        "score": match["score"],
        "verdict": match["verdict"],
        "reasons": match["reasons"],
        "matched_keywords": match["matched_keywords"],
        "dashboard_url": f"{base_url.rstrip('/')}/tender/{cid}",
        "official_url": doc.get("url"),
    }


def _render_markdown(payload: dict[str, Any]) -> str:
    s = payload["summary"]
    lines = [
        f"# OpenTender Morning Briefing — {payload['company_name']}",
        "",
        f"_Generated {payload['generated_label']} · {s['total_active_tenders']} active tenders across {s['active_portals']} portals_",
        "",
        "## Executive Snapshot",
        f"- **Active tenders:** {s['total_active_tenders']} (across {s['active_portals']} portals; 14-portal pipeline configured)",
        f"- **New in last 24h:** {s['new_last_24h']}",
        f"- **Recommended BID:** {s['bid_count']}",
        f"- **Needs REVIEW:** {s['review_count']}",
        "",
        f"## Top BID Matches ({len(payload['bid_matches'])})",
        "",
    ]
    for i, item in enumerate(payload["bid_matches"], 1):
        lines.extend(
            [
                f"### {i}. {item['title']} ({item['score']}% · BID)",
                f"- **Portal:** {item['source']} | **Authority:** {item['authority']}",
                f"- **System Tender ID / Ref:** `{item['tender_id']}`"
                + (f" (Ref: `{item['ref']}`)" if item.get("ref") and item["ref"] != item["tender_id"] else ""),
                f"- **Est. Value:** {item['value_display']} | **EMD:** {item['emd_display']}",
                f"- **Closing Date:** {item['closing_display']}",
                f"- **Keywords:** {', '.join(item['matched_keywords']) or 'Domain match'}",
                f"- **Dashboard:** {item['dashboard_url']}",
                "",
            ]
        )
    if not payload["bid_matches"]:
        lines.extend(["_No BID-threshold matches today._", ""])

    lines.extend([f"## Top REVIEW Matches ({len(payload['review_matches'])})", ""])
    for i, item in enumerate(payload["review_matches"], 1):
        lines.extend(
            [
                f"### {i}. {item['title']} ({item['score']}% · REVIEW)",
                f"- **Portal:** {item['source']} | **ID:** `{item['tender_id']}`",
                f"- **Est. Value:** {item['value_display']} | **EMD:** {item['emd_display']} | **Closing:** {item['closing_display']}",
                f"- **Why:** {'; '.join(item['reasons']) or 'Review eligibility criteria'}",
                f"- **Dashboard:** {item['dashboard_url']}",
                "",
            ]
        )
    if not payload["review_matches"]:
        lines.extend(["_No REVIEW matches today._", ""])
    return "\n".join(lines).strip() + "\n"


def _render_whatsapp_digest(payload: dict[str, Any]) -> str:
    s = payload["summary"]
    lines = [
        f"*OpenTender Morning Briefing — {payload['company_name']}*",
        f"{payload['generated_label']}",
        f"Active: {s['total_active_tenders']} across {s['active_portals']} portals | New (24h): {s['new_last_24h']} | BID: {s['bid_count']} | REVIEW: {s['review_count']}",
        "",
    ]
    if payload["bid_matches"]:
        lines.append("*TOP BID MATCHES:*")
        for i, item in enumerate(payload["bid_matches"][:5], 1):
            lines.append(
                f"{i}. *{item['title']}*\n"
                f"   Portal: {item['source']} | ID: {item['tender_id']}\n"
                f"   Value: {item['value_display']} | EMD: {item['emd_display']} | Closes: {item['closing_display']}\n"
                f"   Link: {item['dashboard_url']}"
            )
        lines.append("")
    if payload["review_matches"]:
        lines.append("*WORTH REVIEWING:*")
        for i, item in enumerate(payload["review_matches"][:5], 1):
            lines.append(
                f"{i}. {item['title']} ({item['score']}%)\n"
                f"   Portal: {item['source']} | ID: {item['tender_id']} | Value: {item['value_display']} | Closes: {item['closing_display']}\n"
                f"   Link: {item['dashboard_url']}"
            )
    return "\n".join(lines).strip()


def generate_daily_brief(
    *,
    search_docs_path: Path,
    details_dir: Path,
    profile_path: Path | None,
    markdown_out: Path,
    json_out: Path,
    base_url: str = "http://localhost:5173",
    configured_portals: int = 14,
    top_n: int = 10,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Generate latest-brief.md and apps/web/public/data/briefing.json."""
    ref_now = now or datetime.now(IST)
    if not search_docs_path.exists():
        raise FileNotFoundError(f"Search index not found: {search_docs_path}")

    docs: list[dict[str, Any]] = json.loads(gzip.decompress(search_docs_path.read_bytes()))
    profile = load_company_profile(profile_path)
    details_map = _load_detail_map(docs, details_dir)

    active_docs: list[dict[str, Any]] = []
    for d in docs:
        status = d.get("status")
        closing_dt = _parse_dt(d.get("closing_at"), ref_now.tzinfo)
        if status == "closed" or (closing_dt is not None and closing_dt < ref_now):
            continue
        active_docs.append(d)

    cutoff_24h = ref_now - timedelta(hours=24)
    new_24h_docs = [
        d for d in active_docs if (_parse_dt(d.get("first_seen_at"), ref_now.tzinfo) or cutoff_24h - timedelta(seconds=1)) >= cutoff_24h
    ]

    bid_ranked: list[tuple[dict[str, Any], dict[str, Any]]] = []
    review_ranked: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for d in active_docs:
        m = match_and_verdict(d, profile, detail=details_map.get(str(d.get("id") or "")), now=ref_now)
        if m["verdict"] == "BID":
            bid_ranked.append((d, m))
        elif m["verdict"] == "REVIEW" and (m["matched_keywords"] or m["score"] >= 30):
            review_ranked.append((d, m))

    sort_key = lambda pair: (pair[1]["score"], len(pair[1]["matched_keywords"]), 1 if pair[0].get("value") else 0)
    bid_ranked.sort(key=sort_key, reverse=True)
    review_ranked.sort(key=sort_key, reverse=True)

    portals_breakdown: dict[str, int] = {}
    ehm_breakdown: dict[str, int] = {cat: 0 for cat in EHM_CATEGORIES}
    for d in active_docs:
        src = str(d.get("source") or "unknown")
        portals_breakdown[src] = portals_breakdown.get(src, 0) + 1
        cat = str(
            d.get("ehm_category")
            or classify_ehm_category(
                title=d.get("title"),
                category=d.get("category"),
                description=d.get("description"),
                authority=d.get("authority"),
                source=d.get("source"),
            )
        )
        ehm_breakdown[cat] = ehm_breakdown.get(cat, 0) + 1

    bid_matches = [_brief_entry(d, m, base_url) for d, m in bid_ranked[:top_n]]
    review_matches = [_brief_entry(d, m, base_url) for d, m in review_ranked[:top_n]]

    payload: dict[str, Any] = {
        "generated_at": ref_now.isoformat(),
        "generated_label": ref_now.strftime("%d %b %Y, %I:%M %p IST"),
        "company_name": profile.get("companyName") or "EHM Consultancy",
        "summary": {
            "total_active_tenders": len(active_docs),
            "active_portals": len(portals_breakdown),
            "configured_portals": configured_portals,
            "new_last_24h": len(new_24h_docs),
            "bid_count": len(bid_ranked),
            "review_count": len(review_ranked),
            "portals_breakdown": dict(sorted(portals_breakdown.items())),
            "by_ehm_category": ehm_breakdown,
        },
        "new_24h_tenders": [
            {
                "id": d.get("id"),
                "title": d.get("title"),
                "source": d.get("source"),
                "closing_at": d.get("closing_at"),
                "dashboard_url": f"{base_url.rstrip('/')}/tender/{d.get('id')}",
            }
            for d in new_24h_docs[:top_n]
        ],
        "bid_matches": bid_matches,
        "review_matches": review_matches,
    }
    payload["markdown"] = _render_markdown(payload)
    payload["whatsapp_text"] = _render_whatsapp_digest(payload)

    markdown_out.parent.mkdir(parents=True, exist_ok=True)
    markdown_out.write_text(payload["markdown"], "utf-8")
    json_out.parent.mkdir(parents=True, exist_ok=True)
    json_out.write_text(json.dumps(payload, indent=2, ensure_ascii=False), "utf-8")
    return payload
