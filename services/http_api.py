"""Zero-dependency local HTTP API server for AI Analysis & Tender Q&A."""

from __future__ import annotations

import json
import logging
import mimetypes
import re
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from services.ai_analyzer import (
    active_llm_provider,
    analyze_tender,
    compute_deep_fit_score,
    fetch_or_load_tender_pdf,
    load_ehm_profile,
    load_ehm_profiles_bundle,
    save_ehm_profile,
    save_ehm_profiles_bundle,
)
from services.bid_store import (
    add_tracked_company,
    delete_bid_record,
    load_bid_records,
    load_tracked_companies,
    search_companies,
    upsert_bid_record,
)
from services.excel_export import (
    build_starred_filename,
    build_tenders_excel_filename,
    generate_starred_tenders_workbook,
    generate_tenders_excel_workbook,
)
from services.tender_index import TenderIndexStore

log = logging.getLogger("opentender.http_api")

_ANALYZE_RE = re.compile(r"^/api/tenders/([^/]+)/analyze/?$")
_ASK_RE = re.compile(r"^/api/tenders/([^/]+)/ask/?$")
_PDF_RE = re.compile(r"^/api/tenders/([^/]+)/pdf/?$")
_BID_ITEM_RE = re.compile(r"^/api/bids/([^/]+)/?$")
_PROFILE_ITEM_RE = re.compile(r"^/api/profiles/([^/]+)/?$")


def make_handler(*, root: Path, data_dir: Path) -> type[BaseHTTPRequestHandler]:
    """Create a request handler bound to the workspace root and data directory."""
    index_store = TenderIndexStore(root=root, data_dir=data_dir)
    public_dir = (root / "apps" / "web" / "public").resolve()
    dist_dir = (root / "apps" / "web" / "dist").resolve()

    def _guess_mime(file_path: Path) -> str:
        if file_path.name.endswith(".json.gz"):
            return "application/gzip"
        if file_path.suffix == ".js":
            return "application/javascript; charset=utf-8"
        if file_path.suffix == ".css":
            return "text/css; charset=utf-8"
        if file_path.suffix == ".svg":
            return "image/svg+xml"
        if file_path.suffix == ".pdf":
            return "application/pdf"
        guessed, _ = mimetypes.guess_type(str(file_path))
        return guessed or "application/octet-stream"

    class AIHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send_json(self, status: int, payload: Any) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()
            self.wfile.write(raw)

        def _send_static_file(self, file_path: Path) -> None:
            raw = file_path.read_bytes()
            mime = _guess_mime(file_path)
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(raw)))
            if file_path.suffix in (".json", ".gz", ".html"):
                self.send_header("Cache-Control", "no-cache")
            else:
                self.send_header("Cache-Control", "public, max-age=3600")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            if length > 1024 * 1024:
                raise ValueError("Request body too large")
            raw = self.rfile.read(length)
            if not raw.strip():
                return {}
            parsed = json.loads(raw.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else {}

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_DELETE(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            m_bid = _BID_ITEM_RE.match(path)
            if m_bid:
                bid_id = unquote(m_bid.group(1))
                updated = delete_bid_record(data_dir, bid_id)
                self._send_json(200, {"ok": True, "bids": updated})
                return
            m_prof = _PROFILE_ITEM_RE.match(path)
            if m_prof:
                prof_id = unquote(m_prof.group(1))
                res = save_ehm_profiles_bundle(data_dir, {"action": "delete", "profile_id": prof_id})
                self._send_json(200, res)
                return
            self._send_json(404, {"error": "Not found"})

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            if path in ("/api/health", "/health"):
                llm = active_llm_provider(root)
                total_tenders, last_synced_at, index_mtime = index_store.ensure_fresh()
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "llm" if llm else "offline",
                        "provider": llm[0] if llm else "offline",
                        "total_tenders": total_tenders,
                        "last_synced_at": last_synced_at,
                        "index_mtime": index_mtime,
                    },
                )
                return
            if path in ("/api/tenders", "/api/tenders/", "/api/search", "/api/search/"):
                qs = parse_qs(parsed.query)
                limit_raw = (qs.get("limit") or [None])[0]
                offset_raw = (qs.get("offset") or ["0"])[0]
                try:
                    limit_val = int(limit_raw) if limit_raw not in (None, "") else None
                    offset_val = max(0, int(offset_raw))
                except ValueError:
                    self._send_json(400, {"error": "Invalid pagination parameter"})
                    return
                q_str = (qs.get("q") or [""])[0]
                active_prof = load_ehm_profile(data_dir) if q_str.strip() else None
                res = index_store.query_tenders(
                    q=q_str,
                    state=(qs.get("state") or [""])[0],
                    portal=(qs.get("portal") or qs.get("source") or [""])[0],
                    category=(qs.get("category") or [""])[0],
                    sort=(qs.get("sort") or [""])[0],
                    limit=limit_val,
                    offset=offset_val,
                    profile=active_prof,
                    scorer=compute_deep_fit_score if active_prof is not None else None,
                )
                self._send_json(200, res)
                return
            if path in ("/api/sources", "/api/sources/"):
                self._send_json(200, index_store.source_summary())
                return
            if path in ("/api/for-you", "/api/for-you/"):
                qs = parse_qs(parsed.query)
                try:
                    limit_val = max(1, min(200, int((qs.get("limit") or ["20"])[0])))
                except ValueError:
                    limit_val = 20
                include_closed = (qs.get("include_closed") or ["false"])[0].lower() in ("1", "true", "yes")
                tier_filter = (qs.get("tier") or ["ALL"])[0].upper()
                profile = load_ehm_profile(data_dir)
                all_res = index_store.query_tenders(limit=None, offset=0)
                now_iso = datetime.now(timezone.utc)
                scored_items: list[dict[str, Any]] = []
                must_count = 0
                may_count = 0
                for row in all_res.get("items") or []:
                    closing = row.get("closing_at")
                    is_closed = str(row.get("status") or "").lower() == "closed"
                    if not is_closed and isinstance(closing, str) and closing:
                        try:
                            is_closed = datetime.fromisoformat(closing.replace("Z", "+00:00")) <= now_iso
                        except ValueError:
                            pass
                    if is_closed and not include_closed:
                        continue
                    deep = compute_deep_fit_score(row, [], profile)
                    tier = deep["recommendation_tier"]
                    if tier == "MUST_FILE":
                        must_count += 1
                    elif tier == "MAY_FILE":
                        may_count += 1
                    if tier_filter in ("MUST_FILE", "MAY_FILE", "LOW_FIT") and tier != tier_filter:
                        continue
                    scored_items.append(
                        {
                            "id": row.get("id"),
                            "title": row.get("title"),
                            "authority": row.get("authority"),
                            "source": row.get("source"),
                            "state": row.get("state"),
                            "closing_at": row.get("closing_at"),
                            "fit_score": deep["fit_score"],
                            "recommendation_tier": tier,
                            "matched_keywords": deep["matched_keywords"],
                            "eligibility_gaps": deep["eligibility_gaps"][:3],
                        }
                    )
                scored_items.sort(
                    key=lambda x: (x["fit_score"], len(x["matched_keywords"])),
                    reverse=True,
                )
                self._send_json(
                    200,
                    {
                        "active_profile": {
                            "id": profile.get("id"),
                            "companyName": profile.get("companyName"),
                            "industry_sector": profile.get("industry_sector"),
                            "keywords": (profile.get("verticals_and_keywords") or {}).get("keywords") or [],
                            "excluded_keywords": profile.get("excluded_keywords") or [],
                        },
                        "total_evaluated": len(scored_items),
                        "must_file_count": must_count,
                        "may_file_count": may_count,
                        "items": scored_items[:limit_val],
                    },
                )
                return
            if path in ("/api/profile", "/api/profile/"):
                self._send_json(200, load_ehm_profile(data_dir))
                return
            if path in ("/api/profiles", "/api/profiles/"):
                self._send_json(200, load_ehm_profiles_bundle(data_dir))
                return
            if path in ("/api/bids", "/api/bids/"):
                self._send_json(200, {"bids": load_bid_records(data_dir)})
                return
            if path in ("/api/companies", "/api/companies/"):
                self._send_json(200, {"companies": load_tracked_companies(data_dir)})
                return
            if path in ("/api/companies/search", "/api/companies/search/"):
                qs = parse_qs(parsed.query)
                q = (qs.get("q") or [""])[0]
                self._send_json(
                    200,
                    {"query": q, "lookup_mode": "local_plus_awards", "results": search_companies(data_dir, q)},
                )
                return
            m_pdf = _PDF_RE.match(path)
            if m_pdf:
                tid = unquote(m_pdf.group(1))
                qs = parse_qs(parsed.query)
                idx_raw = (qs.get("index") or ["0"])[0]
                url_param = (qs.get("url") or [None])[0]
                try:
                    idx = max(0, int(idx_raw))
                except ValueError:
                    self._send_json(400, {"error": "Invalid document index"})
                    return
                try:
                    raw, fname = fetch_or_load_tender_pdf(
                        tid, index=idx, url=url_param, root=root, data_dir=data_dir
                    )
                except PermissionError as exc:
                    self._send_json(403, {"error": str(exc)})
                    return
                except FileNotFoundError as exc:
                    self._send_json(404, {"error": str(exc)})
                    return
                except Exception as exc:  # noqa: BLE001
                    self._send_json(502, {"error": f"Could not stream PDF: {exc}"})
                    return

                safe_fname = re.sub(r'[^A-Za-z0-9._-]+', "_", fname) or "document.pdf"
                self.send_response(200)
                self.send_header("Content-Type", "application/pdf")
                self.send_header("Content-Disposition", f'inline; filename="{safe_fname}"')
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "public, max-age=3600")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(raw)
                return
            if not path.startswith("/api/"):
                rel = path.lstrip("/") or "index.html"
                for base in (public_dir, dist_dir):
                    if not base.exists():
                        continue
                    candidate = (base / rel).resolve()
                    if candidate.is_relative_to(base) and candidate.is_file():
                        self._send_static_file(candidate)
                        return
                index_html = dist_dir / "index.html"
                if index_html.is_file():
                    self._send_static_file(index_html)
                    return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path in ("/api/profile", "/api/profile/"):
                try:
                    body = self._read_json_body()
                    saved = save_ehm_profile(data_dir, body)
                except Exception as exc:  # noqa: BLE001
                    self._send_json(400, {"error": f"Invalid profile payload: {exc}"})
                    return
                self._send_json(200, {"ok": True, "profile": saved})
                return
            if path in ("/api/profiles", "/api/profiles/"):
                try:
                    body = self._read_json_body()
                    saved_bundle = save_ehm_profiles_bundle(data_dir, body)
                except Exception as exc:  # noqa: BLE001
                    self._send_json(400, {"error": f"Invalid profiles payload: {exc}"})
                    return
                self._send_json(200, saved_bundle)
                return
            if path in ("/api/bids", "/api/bids/"):
                try:
                    body = self._read_json_body()
                    saved_bid, all_bids = upsert_bid_record(data_dir, body)
                except Exception as exc:  # noqa: BLE001
                    self._send_json(400, {"error": f"Invalid bid payload: {exc}"})
                    return
                self._send_json(200, {"ok": True, "bid": saved_bid, "bids": all_bids})
                return
            if path in ("/api/companies", "/api/companies/"):
                try:
                    body = self._read_json_body()
                    saved_comp, all_comps = add_tracked_company(data_dir, body)
                except Exception as exc:  # noqa: BLE001
                    self._send_json(400, {"error": f"Invalid company payload: {exc}"})
                    return
                self._send_json(200, {"ok": True, "company": saved_comp, "companies": all_comps})
                return
            if path in ("/api/export/starred-excel", "/api/export/starred-excel/"):
                try:
                    body = self._read_json_body()
                except Exception as exc:  # noqa: BLE001
                    self._send_json(400, {"error": f"Invalid export payload: {exc}"})
                    return
                tenders_raw = body.get("tenders") or body.get("rows") or []
                if not isinstance(tenders_raw, list):
                    self._send_json(400, {"error": "'tenders' must be a list"})
                    return
                company_name = str(
                    body.get("company_name") or body.get("companyName") or "EHM Consultancy Private Limited"
                ).strip() or "EHM Consultancy Private Limited"
                xlsx_bytes = generate_starred_tenders_workbook(tenders_raw, company_name=company_name)
                fname = build_starred_filename(company_name)
                self.send_response(200)
                self.send_header(
                    "Content-Type",
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                )
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.send_header("Content-Length", str(len(xlsx_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(xlsx_bytes)
                return
            if path in ("/api/export/tenders-excel", "/api/export/tenders-excel/"):
                try:
                    body = self._read_json_body()
                except Exception as exc:  # noqa: BLE001
                    self._send_json(400, {"error": f"Invalid export payload: {exc}"})
                    return
                tenders_raw = body.get("tenders") or body.get("rows") or []
                if not isinstance(tenders_raw, list):
                    self._send_json(400, {"error": "'tenders' must be a list"})
                    return
                include_fit = bool(body.get("include_fit") or body.get("includeFit"))
                source_view = str(body.get("source_view") or body.get("sourceView") or ("for_you" if include_fit else "discover"))
                xlsx_bytes = generate_tenders_excel_workbook(tenders_raw, include_fit=include_fit)
                fname = build_tenders_excel_filename(source_view=source_view, count=len(tenders_raw))
                self.send_response(200)
                self.send_header(
                    "Content-Type",
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                )
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.send_header("Content-Length", str(len(xlsx_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(xlsx_bytes)
                return

            m_analyze = _ANALYZE_RE.match(path)
            m_ask = _ASK_RE.match(path)
            is_ai_ask_alias = path in ("/api/ai/ask", "/api/ai/ask/")
            if not m_analyze and not m_ask and not is_ai_ask_alias:
                self._send_json(404, {"error": "Not found"})
                return

            try:
                body = self._read_json_body()
            except Exception as exc:  # noqa: BLE001
                self._send_json(400, {"error": f"Invalid JSON body: {exc}"})
                return

            profile = body.get("profile") if isinstance(body.get("profile"), dict) else None
            fit_override = body.get("fit_score") if isinstance(body.get("fit_score"), (int, float)) else None
            rec_override = str(body.get("recommendation")) if body.get("recommendation") else None
            if m_analyze:
                tid = unquote(m_analyze.group(1))
                try:
                    result = analyze_tender(
                        tid,
                        root=root,
                        data_dir=data_dir,
                        profile_override=profile,
                        fit_score_override=int(round(fit_override)) if fit_override is not None else None,
                        recommendation_override=rec_override,
                    )
                except FileNotFoundError:
                    self._send_json(404, {"error": f"Tender not found: {tid}"})
                    return
                self._send_json(200, result.model_dump(mode="json"))
                return

            tid = unquote(m_ask.group(1)) if m_ask else str(body.get("tender_id") or "").strip()
            if not tid:
                self._send_json(400, {"error": "Provide a valid tender_id"})
                return
            question = str(body.get("question") or "").strip()
            if not question:
                self._send_json(400, {"error": "Provide a non-empty question"})
                return
            try:
                result = analyze_tender(
                    tid,
                    question=question,
                    root=root,
                    data_dir=data_dir,
                    profile_override=profile,
                    fit_score_override=int(round(fit_override)) if fit_override is not None else None,
                    recommendation_override=rec_override,
                )
            except FileNotFoundError:
                self._send_json(404, {"error": f"Tender not found: {tid}"})
                return
            self._send_json(200, result.model_dump(mode="json"))

        def log_message(self, format: str, *args: object) -> None:
            log.info(format, *args)

    return AIHandler


def create_server(*, host: str = "0.0.0.0", port: int = 8000, root: Path, data_dir: Path) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), make_handler(root=root, data_dir=data_dir))


def serve(*, host: str = "0.0.0.0", port: int = 8000, root: Path, data_dir: Path) -> None:
    server = create_server(host=host, port=port, root=root, data_dir=data_dir)
    log.info("OpenTender local AI API listening on http://%s:%s", host, port)
    try:
        server.serve_forever()
    finally:
        server.server_close()
