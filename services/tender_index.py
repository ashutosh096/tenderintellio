"""Thread-safe SQLite index synced automatically on search-docs.json.gz mtime changes."""

from __future__ import annotations

import gzip
import json
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

_CENTRAL_SOURCES = (
    "gem_browser",
    "gem_bids",
    "cppp_epublish",
    "central_browser",
    "defproc_browser",
    "niua_tenders",
    "nhai_tenders",
    "nhpc_tenders",
    "bee_browser",
    "niti_browser",
    "ndma_browser",
    "cgwb_browser",
)


def _search_blob(row: dict[str, Any], pdf_text: str = "") -> str:
    fields = (
        row.get("id"),
        row.get("title"),
        row.get("description"),
        row.get("authority"),
        row.get("tender_number"),
        row.get("ref"),
        row.get("state"),
        row.get("district"),
        row.get("city"),
        row.get("category"),
        row.get("ehm_category"),
        row.get("source"),
        " ".join(str(k) for k in (row.get("keywords") or []) if k),
        pdf_text[:8000] if pdf_text else "",
    )
    return " ".join(str(v) for v in fields if v).lower()


def _extract_pdf_text(data_dir: Path, row: dict[str, Any]) -> str:
    parts: list[str] = []
    chunks = row.get("evidence_chunks") or []
    if isinstance(chunks, list):
        for ch in chunks:
            if isinstance(ch, dict) and ch.get("text"):
                parts.append(str(ch["text"]))
    tid = str(row.get("id") or "")
    if not parts and tid:
        for cand in (
            data_dir / "extracted-text" / f"{tid}.json.gz",
            data_dir / "indexes" / "chunks" / f"{tid}.json.gz",
            data_dir / "extracted-text" / f"{tid}.json",
        ):
            if not cand.is_file():
                continue
            try:
                raw_bytes = cand.read_bytes()
                if cand.suffix == ".gz":
                    raw_bytes = gzip.decompress(raw_bytes)
                pages = json.loads(raw_bytes.decode("utf-8"))
                if isinstance(pages, list):
                    for pg in pages[:12]:
                        if isinstance(pg, dict) and pg.get("text"):
                            parts.append(str(pg["text"]))
                if parts:
                    break
            except Exception:  # noqa: BLE001
                pass
    joined = re.sub(r"\s+", " ", " ".join(parts)).strip()
    return joined[:24000]


def _root_variants(tok: str) -> list[str]:
    """Return safe singular/plural root forms without character-substitution fuzziness."""
    low = tok.strip().lower()
    if not low or not low.isalpha() or len(low) <= 2:
        return [low] if low else []
    out = [low]
    if re.search(r"(?:ches|shes|xes|zes|sses)$", low):
        out.append(low[:-2])
    elif low.endswith("ies") and len(low) >= 5:
        out.append(low[:-3] + "y")
    elif re.search(r"[^aeiou]y$", low) and len(low) >= 4:
        out.append(low[:-1] + "ies")
    elif low.endswith("s") and not re.search(r"(?:ss|is|us|ias)$", low) and len(low) >= 4:
        out.append(low[:-1])
    elif re.search(r"(?:ch|sh|x|z)$", low):
        out.append(low + "es")
    elif not low.endswith("s"):
        out.append(low + "s")
    return list(dict.fromkeys(v for v in out if v))


def _compile_term_regex(term: str) -> re.Pattern[str]:
    """Compile a case-insensitive whole-word boundary regex allowing only exact plural/root forms."""
    clean = term.strip()
    low = clean.lower()
    if re.fullmatch(r"[a-z]+", low):
        n = len(low)
        if n <= 2:
            pat = re.escape(low)
        elif re.search(r"(?:ches|shes|xes|zes|sses)$", low):
            pat = re.escape(low[:-2]) + r"(?:es)?"
        elif low.endswith("ies") and n >= 5:
            pat = re.escape(low[:-3]) + r"(?:y|ies)"
        elif re.search(r"[^aeiou]y$", low) and n >= 4:
            pat = re.escape(low[:-1]) + r"(?:y|ies)"
        elif low.endswith("s") and not re.search(r"(?:ss|is|us|ias)$", low) and n >= 4:
            pat = re.escape(low[:-1]) + r"s?"
        elif re.search(r"(?:ch|sh|x|z)$", low):
            pat = re.escape(low) + r"(?:es)?"
        elif not low.endswith("s"):
            pat = re.escape(low) + r"s?"
        else:
            pat = re.escape(low)
        return re.compile(rf"\b{pat}\b", re.IGNORECASE)
    escaped = re.escape(clean)
    return re.compile(rf"(?<![A-Za-z0-9]){escaped}(?![A-Za-z0-9])", re.IGNORECASE)


def _compile_keyword_groups(q: str, keywords: list[str] | None = None) -> list[list[re.Pattern[str]]]:
    """Build compiled regex groups for chips (`keywords`) or whitespace-split query `q`."""
    groups: list[list[re.Pattern[str]]] = []
    if keywords:
        for chip in keywords:
            parts = [p for p in re.split(r"\s+", chip.strip()) if p]
            if parts:
                groups.append([_compile_term_regex(p) for p in parts])
    if q.strip():
        for tok in q.strip().split():
            if tok.strip():
                groups.append([_compile_term_regex(tok.strip())])
    return groups


def _doc_matches_groups(text: str, groups: list[list[re.Pattern[str]]], match_mode: str) -> bool:
    if not groups:
        return True
    if match_mode.upper() == "OR":
        return any(all(rx.search(text) for rx in grp) for grp in groups)
    return all(all(rx.search(text) for rx in grp) for grp in groups)


def _fts_tokens(q: str) -> list[str]:
    return [tok for tok in re.findall(r"[A-Za-z0-9]{2,}", q.lower()) if tok not in {"and", "or", "not"}]


def _matched_fields_for_row(
    row: dict[str, Any],
    pdf_text: str,
    regexes: list[re.Pattern[str]],
    phrase: str,
) -> list[str]:
    labels: list[str] = []
    checks: list[tuple[str, str]] = [
        ("Title", str(row.get("title") or "")),
        ("Tender ID", str(row.get("tender_number") or "")),
        ("Ref No.", str(row.get("ref") or "")),
        ("Authority", str(row.get("authority") or "")),
        ("Description", str(row.get("description") or "")),
        ("Location", " ".join(str(v) for v in (row.get("state"), row.get("city"), row.get("district")) if v)),
        ("Portal", str(row.get("source") or "").replace("_", " ")),
        ("Keywords", " ".join(str(v) for v in (row.get("category"), row.get("ehm_category")) if v)),
        ("NIT PDF Text", pdf_text),
    ]
    phrase_rx = _compile_term_regex(phrase) if phrase and len(phrase) >= 3 and " " not in phrase else None
    for label, txt in checks:
        if not txt:
            continue
        low = txt.lower()
        if (phrase_rx and phrase_rx.search(txt)) or (phrase and " " in phrase and phrase in low) or any(rx.search(txt) for rx in regexes):
            labels.append(label)
    return labels


class TenderIndexStore:
    """Maintains an indexed SQLite mirror of search-docs.json.gz with mtime auto-reload."""

    def __init__(self, *, root: Path, data_dir: Path) -> None:
        self.root = root
        self.data_dir = data_dir
        self.db_path = data_dir / "tenders-index.sqlite"
        self._lock = threading.Lock()
        self._loaded_sig: tuple[Path, int, int] | None = None
        self._last_synced_at: str | None = None
        self._total_tenders: int = 0

    def _resolve_index_path(self) -> Path | None:
        candidates = (
            self.data_dir / "indexes" / "search-docs.json.gz",
            self.root / "apps" / "web" / "public" / "data" / "index" / "search-docs.json.gz",
        )
        for p in candidates:
            if p.exists():
                return p
        return None

    def _read_manifest_timestamp(self, index_path: Path) -> str | None:
        candidates = (
            index_path.parent / "manifest.json",
            self.data_dir / "indexes" / "manifest.json",
            self.root / "apps" / "web" / "public" / "data" / "index" / "manifest.json",
        )
        for m in candidates:
            if m.exists():
                try:
                    data = json.loads(m.read_text("utf-8"))
                    if isinstance(data.get("generated_at"), str):
                        return data["generated_at"]
                except Exception:  # noqa: BLE001
                    pass
        try:
            st = index_path.stat()
            return datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).astimezone().isoformat()
        except OSError:
            return None

    def ensure_fresh(self) -> tuple[int, str | None, int | None]:
        """Reload SQLite index automatically whenever search-docs.json.gz changes on disk."""
        with self._lock:
            index_path = self._resolve_index_path()
            if index_path is None:
                self._loaded_sig = None
                self._total_tenders = 0
                self._last_synced_at = None
                return 0, None, None

            st = index_path.stat()
            sig = (index_path, st.st_mtime_ns, st.st_size)
            if self._loaded_sig == sig and self.db_path.exists():
                conn = self._connect()
                try:
                    has_fts = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenders_fts'"
                    ).fetchone()
                finally:
                    conn.close()
                if has_fts:
                    return self._total_tenders, self._last_synced_at, st.st_mtime_ns

            rows_raw = json.loads(gzip.decompress(index_path.read_bytes()))
            rows = rows_raw if isinstance(rows_raw, list) else []
            self._rebuild_sqlite(rows)
            self._total_tenders = len(rows)
            self._last_synced_at = self._read_manifest_timestamp(index_path)
            self._loaded_sig = sig
            return self._total_tenders, self._last_synced_at, st.st_mtime_ns

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        return conn

    def _rebuild_sqlite(self, rows: list[dict[str, Any]]) -> None:
        tmp_path = self.db_path.with_suffix(".sqlite.tmp")
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        conn = sqlite3.connect(str(tmp_path), timeout=15.0)
        try:
            conn.execute(
                """
                CREATE TABLE tenders (
                    id TEXT PRIMARY KEY,
                    seq INTEGER NOT NULL,
                    title TEXT,
                    authority TEXT,
                    source TEXT,
                    state TEXT,
                    category TEXT,
                    ehm_category TEXT,
                    status TEXT,
                    value REAL,
                    closing_at TEXT,
                    published_at TEXT,
                    first_seen_at TEXT,
                    search_text TEXT NOT NULL,
                    pdf_text TEXT NOT NULL DEFAULT '',
                    raw_json TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE VIRTUAL TABLE tenders_fts USING fts5(
                    id UNINDEXED,
                    title,
                    tender_number,
                    ref,
                    description,
                    keywords,
                    authority,
                    category,
                    state,
                    source,
                    pdf_text,
                    tokenize='unicode61 remove_diacritics 2'
                )
                """
            )
            payload = []
            fts_payload = []
            for idx, r in enumerate(rows):
                if not isinstance(r, dict):
                    continue
                tid = str(r.get("id") or f"row-{idx}")
                pdf_txt = _extract_pdf_text(self.data_dir, r)
                kw_blob = " ".join(
                    str(x)
                    for x in ([r.get("category"), r.get("ehm_category")] + list(r.get("keywords") or []))
                    if x
                )
                payload.append(
                    (
                        tid,
                        idx,
                        r.get("title"),
                        r.get("authority"),
                        r.get("source"),
                        r.get("state"),
                        r.get("category"),
                        r.get("ehm_category"),
                        r.get("status"),
                        r.get("value") if isinstance(r.get("value"), (int, float)) else None,
                        r.get("closing_at"),
                        r.get("published_at"),
                        r.get("first_seen_at"),
                        _search_blob(r, pdf_txt),
                        pdf_txt,
                        json.dumps(r, ensure_ascii=False),
                    )
                )
                fts_payload.append(
                    (
                        tid,
                        str(r.get("title") or ""),
                        str(r.get("tender_number") or ""),
                        str(r.get("ref") or ""),
                        str(r.get("description") or ""),
                        kw_blob,
                        str(r.get("authority") or ""),
                        str(r.get("category") or ""),
                        " ".join(str(x) for x in (r.get("state"), r.get("city"), r.get("district")) if x),
                        str(r.get("source") or "").replace("_", " "),
                        pdf_txt,
                    )
                )
            conn.executemany(
                "INSERT OR REPLACE INTO tenders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                payload,
            )
            conn.executemany(
                "INSERT INTO tenders_fts(id, title, tender_number, ref, description, keywords, authority, category, state, source, pdf_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                fts_payload,
            )
            conn.execute("CREATE INDEX idx_tenders_source ON tenders(source)")
            conn.execute("CREATE INDEX idx_tenders_state ON tenders(state)")
            conn.execute("CREATE INDEX idx_tenders_status ON tenders(status)")
            conn.execute("CREATE INDEX idx_tenders_closing ON tenders(closing_at)")
            conn.execute("CREATE INDEX idx_tenders_published ON tenders(published_at)")
            conn.execute("CREATE INDEX idx_tenders_value ON tenders(value)")
            conn.commit()
        finally:
            conn.close()
        tmp_path.replace(self.db_path)

    def query_tenders(
        self,
        *,
        q: str = "",
        keywords: list[str] | None = None,
        match_mode: str = "AND",
        state: str = "",
        portal: str = "",
        category: str = "",
        sort: str = "",
        limit: int | None = None,
        offset: int = 0,
        profile: dict[str, Any] | None = None,
        scorer: Callable[[dict[str, Any], list[dict[str, Any]], dict[str, Any]], dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        total_indexed, last_synced_at, _ = self.ensure_fresh()
        if total_indexed == 0 or not self.db_path.exists():
            return {
                "total": 0,
                "limit": limit,
                "offset": max(0, offset),
                "last_synced_at": last_synced_at,
                "relaxed": False,
                "items": [],
            }

        clauses: list[str] = []
        params: list[Any] = []

        if portal.strip():
            portals = [p.strip() for p in portal.split(",") if p.strip()]
            if portals:
                placeholders = ",".join("?" for _ in portals)
                clauses.append(f"t.source IN ({placeholders})")
                params.extend(portals)

        if state.strip():
            st_val = state.strip()
            if st_val == "Central / Pan-India":
                ph = ",".join("?" for _ in _CENTRAL_SOURCES)
                clauses.append(
                    f"(t.state IS NULL OR t.state = '' OR LOWER(t.state) LIKE '%delhi%' OR LOWER(t.state) LIKE '%central%' OR t.source IN ({ph}))"
                )
                params.extend(_CENTRAL_SOURCES)
            else:
                clauses.append("LOWER(COALESCE(t.state, '')) = LOWER(?)")
                params.append(st_val)

        if category.strip():
            cat_val = category.strip()
            clauses.append(
                "(LOWER(COALESCE(t.category, '')) = LOWER(?) OR LOWER(COALESCE(t.ehm_category, '')) = LOWER(?) OR LOWER(COALESCE(t.category, '')) LIKE ?)"
            )
            params.extend([cat_val, cat_val, f"%{cat_val.lower()}%"])

        q_clean = q.strip()
        kw_list = [k.strip() for k in (keywords or []) if k and k.strip()]
        op_norm = "OR" if str(match_mode).strip().upper() == "OR" else "AND"
        regex_groups = _compile_keyword_groups(q_clean, kw_list)
        all_regexes = [rx for grp in regex_groups for rx in grp]
        raw_pieces = [*kw_list, *(q_clean.split() if q_clean else [])]
        tokens = _fts_tokens(" ".join(raw_pieces))
        safe_offset = max(0, offset)

        # FTS5 field-weighted search using exact root/plural terms (no fuzzy edits),
        # verified with strict whole-word boundary matching. Never pads with OR when match_mode=AND.
        if regex_groups:
            conn = self._connect()
            try:
                rows: list[sqlite3.Row] = []
                base_where = f"AND {' AND '.join(clauses)}" if clauses else ""
                if tokens:
                    group_fts: list[str] = []
                    for piece in raw_pieces:
                        ptoks = _fts_tokens(piece)
                        if not ptoks:
                            continue
                        sub_clauses = []
                        for tok in ptoks:
                            variants = _root_variants(tok)
                            if len(variants) > 1:
                                sub_clauses.append("(" + " OR ".join(f'"{v}"' for v in variants) + ")")
                            else:
                                sub_clauses.append(f'"{variants[0]}"')
                        group_fts.append("(" + " AND ".join(sub_clauses) + ")" if len(sub_clauses) > 1 else sub_clauses[0])

                    if group_fts:
                        joiner = " OR " if op_norm == "OR" else " AND "
                        match_expr = joiner.join(group_fts)
                        sql = (
                            "SELECT t.raw_json, t.pdf_text, "
                            "bm25(tenders_fts, 10.0, 12.0, 10.0, 5.0, 6.0, 4.0, 3.0, 2.5, 2.0, 1.5) AS fts_rank "
                            "FROM tenders_fts JOIN tenders t ON t.id = tenders_fts.id "
                            f"WHERE tenders_fts MATCH ? {base_where} "
                            "ORDER BY fts_rank ASC LIMIT 500"
                        )
                        rows = conn.execute(sql, [match_expr, *params]).fetchall()
                else:
                    # Punctuation / short-code fallback (e.g. exact symbol/ID without >=2 alnum tokens)
                    where_only = f"WHERE {' AND '.join(clauses)}" if clauses else ""
                    rows = conn.execute(
                        f"SELECT t.raw_json, t.pdf_text, -1.0 AS fts_rank FROM tenders t {where_only} LIMIT 500",
                        params,
                    ).fetchall()
            finally:
                conn.close()

            phrase = " ".join(raw_pieces).lower()
            ranked_records: list[tuple[float, dict[str, Any]]] = []
            max_bm25 = max((abs(float(r[2])) for r in rows), default=1.0) or 1.0
            for r in rows:
                item = json.loads(r[0])
                pdf_txt = str(r[1] or "")
                blob = f"{_search_blob(item)} {pdf_txt}".lower()
                if not _doc_matches_groups(blob, regex_groups, op_norm):
                    continue
                raw_rel = abs(float(r[2])) / max_bm25
                tid_val = str(item.get("tender_number") or "").lower()
                ref_val = str(item.get("ref") or "").lower()
                title_val = str(item.get("title") or "").lower()
                if phrase in (tid_val, ref_val, str(item.get("id") or "").lower()):
                    raw_rel += 1.5
                elif len(phrase) >= 4 and phrase in title_val:
                    raw_rel += 0.65
                elif all(rx.search(title_val) for rx in all_regexes):
                    raw_rel += 0.25

                rel_norm = min(100.0, round(raw_rel * 55.0, 1))
                fit_score = 0
                matched_kw: list[str] = []
                if profile is not None and scorer is not None:
                    chunks_arg = [{"text": pdf_txt}] if pdf_txt else []
                    scored = scorer(item, chunks_arg, profile)
                    fit_score = int(scored.get("fit_score") or 0)
                    matched_kw = list(scored.get("matched_keywords") or [])

                combined = round(0.65 * rel_norm + 0.35 * fit_score, 2) if scorer else rel_norm
                matched_fields = _matched_fields_for_row(item, pdf_txt, all_regexes, phrase)
                item["_search_match"] = {
                    "relevance_score": rel_norm,
                    "fit_score": fit_score,
                    "combined_score": combined,
                    "matched_fields": matched_fields,
                    "matched_keywords": matched_kw[:6],
                }
                ranked_records.append((combined, item))

            sort_key = sort.strip().lower()
            if sort_key == "closing":
                ranked_records.sort(key=lambda pair: (pair[1].get("closing_at") is None, str(pair[1].get("closing_at") or "9999")))
            elif sort_key == "newest":
                ranked_records.sort(key=lambda pair: str(pair[1].get("published_at") or ""), reverse=True)
            elif sort_key == "value":
                ranked_records.sort(key=lambda pair: float(pair[1].get("value") or -1), reverse=True)
            else:
                ranked_records.sort(key=lambda pair: pair[0], reverse=True)

            total = len(ranked_records)
            if limit is not None:
                eff_limit = max(1, min(500, int(limit)))
                sliced = [pair[1] for pair in ranked_records[safe_offset : safe_offset + eff_limit]]
            else:
                eff_limit = total
                sliced = [pair[1] for pair in ranked_records]
            return {
                "total": total,
                "limit": eff_limit,
                "offset": safe_offset,
                "last_synced_at": last_synced_at,
                "relaxed": False,
                "items": sliced,
            }

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""

        sort_key = sort.strip().lower()
        if sort_key == "closing":
            order_sql = "ORDER BY CASE WHEN t.closing_at IS NULL THEN 1 ELSE 0 END, t.closing_at ASC, t.seq ASC"
        elif sort_key == "newest":
            order_sql = "ORDER BY CASE WHEN t.published_at IS NULL THEN 1 ELSE 0 END, t.published_at DESC, t.seq ASC"
        elif sort_key == "value":
            order_sql = "ORDER BY CASE WHEN t.value IS NULL THEN 1 ELSE 0 END, t.value DESC, t.seq ASC"
        else:
            order_sql = "ORDER BY t.seq ASC"

        conn = self._connect()
        try:
            total = int(conn.execute(f"SELECT COUNT(*) FROM tenders t {where_sql}", params).fetchone()[0])
            if limit is not None:
                eff_limit = max(1, min(500, int(limit)))
                sql = f"SELECT t.raw_json FROM tenders t {where_sql} {order_sql} LIMIT ? OFFSET ?"
                rows = conn.execute(sql, [*params, eff_limit, safe_offset]).fetchall()
            else:
                eff_limit = total
                sql = f"SELECT t.raw_json FROM tenders t {where_sql} {order_sql}"
                rows = conn.execute(sql, params).fetchall()
        finally:
            conn.close()

        items = [json.loads(r[0]) for r in rows]
        return {
            "total": total,
            "limit": eff_limit,
            "offset": safe_offset,
            "last_synced_at": last_synced_at,
            "relaxed": False,
            "items": items,
        }

    def source_summary(self) -> dict[str, Any]:
        total_indexed, last_synced_at, index_mtime = self.ensure_fresh()
        counts: dict[str, int] = {}
        if total_indexed > 0 and self.db_path.exists():
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT source, COUNT(*) FROM tenders WHERE COALESCE(status, 'active') != 'closed' GROUP BY source"
                ).fetchall()
                counts = {str(r[0]): int(r[1]) for r in rows if r[0]}
            finally:
                conn.close()

        status_path = self.root / "status" / "sources.json"
        sources_meta: dict[str, Any] = {}
        status_generated_at: str | None = None
        if status_path.exists():
            try:
                snap = json.loads(status_path.read_text("utf-8"))
                sources_meta = snap.get("sources") or {}
                status_generated_at = snap.get("generated_at")
            except Exception:  # noqa: BLE001
                pass

        return {
            "ok": True,
            "total_tenders": total_indexed,
            "last_synced_at": last_synced_at or status_generated_at,
            "index_mtime": index_mtime,
            "counts": counts,
            "sources": sources_meta,
        }
