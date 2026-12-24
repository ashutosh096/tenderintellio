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

from services.query_decomposer import (
    decompose_query,
    doc_matches_decomposed,
    normalize_query_text,
)

_STATE_ALIAS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("odisha", "orissa"),
    ("uttarakhand", "uttaranchal"),
    ("puducherry", "pondicherry"),
    ("bengaluru", "bangalore"),
    ("gurugram", "gurgaon"),
    ("mumbai", "bombay"),
    ("chennai", "madras"),
    ("kolkata", "calcutta"),
    ("jammu and kashmir", "j&k", "jammu & kashmir"),
    ("delhi", "new delhi"),
)


def _state_variants(state_val: str) -> list[str]:
    low = re.sub(r"\s+", " ", state_val.replace("&", " and ").strip().lower())
    raw_low = state_val.strip().lower()
    variants = {raw_low, low}
    for grp in _STATE_ALIAS_GROUPS:
        if low in grp or raw_low in grp:
            variants.update(grp)
    return sorted(v for v in variants if v)

_CENTRAL_SOURCES = (
    "gem_browser",
    "gem_bids",
    "cppp_epublish",
    "central_browser",
    "defproc_browser",
    "niua_tenders",
    "nmcg_tenders",
    "worldbank_india",
    "afd_india",
    "nhai_tenders",
    "nhpc_tenders",
    "bee_browser",
    "niti_browser",
    "ndma_browser",
    "cgwb_browser",
)

_GENERIC_REF_VALUES = {"", "unknown", "na", "n/a", "nil", "none", "tender", "notdisclosed"}
_GENERIC_URL_ENDINGS = (
    "/all-bids",
    "/bidlists",
    "/nicgep/app",
    "/epublish/app",
    "/eprocure/app",
    "/tenders",
    "/tenders/",
)


def apply_emd_value_fallback(doc: dict[str, Any]) -> dict[str, Any]:
    """Compute estimated_value_inr = emd_inr * 50 when contract value is missing/zero."""
    raw_val = doc.get("value")
    raw_emd = doc.get("emd")
    has_val = isinstance(raw_val, (int, float)) and float(raw_val) > 0
    if not has_val and isinstance(raw_emd, (int, float)) and float(raw_emd) > 0:
        doc["value"] = round(float(raw_emd) * 50.0, 2)
        doc["value_estimated_from_emd"] = True
    return doc


def _doc_richness(doc: dict[str, Any]) -> tuple[int, int, str]:
    score = 0
    if isinstance(doc.get("value"), (int, float)) and float(doc["value"]) > 0 and not doc.get("value_estimated_from_emd"):
        score += 3
    if isinstance(doc.get("emd"), (int, float)) and float(doc["emd"]) > 0:
        score += 2
    if doc.get("documents"):
        score += 3
    if doc.get("evidence_chunks"):
        score += 4
    if doc.get("extracted_eligibility"):
        score += 2
    if doc.get("description"):
        score += 1
    if doc.get("closing_at"):
        score += 1
    src = str(doc.get("source") or "")
    # Prefer primary direct sources over state CPPP mirrors on ties
    tier = 2 if src in ("gem_browser", "gem_bids", "worldbank_india", "nmcg_tenders", "afd_india", "cppp_epublish") else 1
    return (score, tier, str(doc.get("first_seen_at") or ""))


def _dedupe_keys_for_doc(doc: dict[str, Any]) -> list[str]:
    keys: list[str] = []
    closing_day = str(doc.get("closing_at") or "")[:10]
    if closing_day:
        for fld in ("ref", "tender_number"):
            raw = str(doc.get(fld) or "").strip()
            norm = re.sub(r"[^a-z0-9]+", "", raw.lower())
            if len(norm) >= 6 and norm not in _GENERIC_REF_VALUES:
                keys.append(f"ref:{norm}|{closing_day}")
    raw_url = str(doc.get("url") or "").split("#", 1)[0].strip().rstrip("/").lower()
    if (
        raw_url
        and "example." not in raw_url
        and not any(raw_url.endswith(suffix.rstrip("/")) for suffix in _GENERIC_URL_ENDINGS)
        and "page=" not in raw_url
    ):
        keys.append(f"url:{raw_url}")
    return keys


def deduplicate_index_docs(docs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate overlapping mirrors across portals using ref+closing_date or canonical URL."""
    deduped: list[dict[str, Any]] = []
    key_to_indices: dict[str, list[int]] = {}

    for raw in docs:
        if not isinstance(raw, dict):
            continue
        doc = apply_emd_value_fallback(dict(raw))
        src = str(doc.get("source") or "")
        keys = _dedupe_keys_for_doc(doc)
        match_idx: int | None = None
        for k in keys:
            for cand_idx in key_to_indices.get(k, ()):
                # Only collapse records across distinct overlapping portals (never collapse distinct same-portal IDs)
                if str(deduped[cand_idx].get("source") or "") != src:
                    match_idx = cand_idx
                    break
            if match_idx is not None:
                break

        if match_idx is None:
            idx = len(deduped)
            deduped.append(doc)
            for k in keys:
                key_to_indices.setdefault(k, []).append(idx)
            continue

        cur = deduped[match_idx]
        if _doc_richness(doc) > _doc_richness(cur):
            primary, secondary = doc, cur
        else:
            primary, secondary = cur, doc

        # Preserve cross-portal provenance without inflating counts
        seen_list = list(primary.get("also_seen_on") or [])
        for alt in [secondary, *(secondary.get("also_seen_on") or [])]:
            alt_src = alt.get("source")
            if alt_src and alt_src != primary.get("source") and not any(x.get("source") == alt_src for x in seen_list):
                seen_list.append({
                    "source": alt_src,
                    "url": alt.get("url"),
                    "tender_number": alt.get("tender_number") or alt.get("ref"),
                })
        if seen_list:
            primary["also_seen_on"] = seen_list

        for fill_key in ("description", "authority", "state", "closing_at", "published_at", "emd", "fee", "ref", "tender_number"):
            if not primary.get(fill_key) and secondary.get(fill_key):
                primary[fill_key] = secondary[fill_key]
        if (not primary.get("value") or primary.get("value_estimated_from_emd")) and secondary.get("value") and not secondary.get("value_estimated_from_emd"):
            primary["value"] = secondary["value"]
            primary.pop("value_estimated_from_emd", None)
        if not primary.get("documents") and secondary.get("documents"):
            primary["documents"] = secondary["documents"]
        if not primary.get("evidence_chunks") and secondary.get("evidence_chunks"):
            primary["evidence_chunks"] = secondary["evidence_chunks"]
        if not primary.get("extracted_eligibility") and secondary.get("extracted_eligibility"):
            primary["extracted_eligibility"] = secondary["extracted_eligibility"]
        apply_emd_value_fallback(primary)
        deduped[match_idx] = primary
        for k in keys:
            lst = key_to_indices.setdefault(k, [])
            if match_idx not in lst:
                lst.append(match_idx)

    return deduped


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
    for label, txt in checks:
        if not txt:
            continue
        norm_txt = normalize_query_text(txt)
        if any(rx.search(norm_txt) for rx in regexes):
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
            rows = deduplicate_index_docs(rows_raw) if isinstance(rows_raw, list) else []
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
                st_alts = _state_variants(st_val)
                ph = ",".join("?" for _ in st_alts)
                clauses.append(f"LOWER(COALESCE(t.state, '')) IN ({ph})")
                params.extend(st_alts)

        if category.strip():
            cat_val = category.strip()
            clauses.append(
                "(LOWER(COALESCE(t.category, '')) = LOWER(?) OR LOWER(COALESCE(t.ehm_category, '')) = LOWER(?) OR LOWER(COALESCE(t.category, '')) LIKE ?)"
            )
            params.extend([cat_val, cat_val, f"%{cat_val.lower()}%"])

        q_clean = q.strip()
        kw_list = [k.strip() for k in (keywords or []) if k and k.strip()]
        op_norm = "OR" if str(match_mode).strip().upper() == "OR" else "AND"
        decomposed = decompose_query(q_clean, explicit_chips=kw_list)
        all_regexes = [rx for grp in decomposed.alt_groups for rx in grp]
        safe_offset = max(0, offset)

        # FTS5 field-weighted search using Tier A / Tier B decomposed phrases + bi-directional synonyms,
        # verified strictly with whole-word boundary matching. Never pads with OR when match_mode=AND.
        if decomposed.alt_groups:
            conn = self._connect()
            effective_op = op_norm
            try:
                rows: list[sqlite3.Row] = []
                base_where = f"AND {' AND '.join(clauses)}" if clauses else ""
                if decomposed.fts_clauses:
                    joiner = " OR " if op_norm == "OR" else " AND "
                    match_expr = joiner.join(decomposed.fts_clauses)
                    sql = (
                        "SELECT t.raw_json, t.pdf_text, "
                        "bm25(tenders_fts, 10.0, 12.0, 10.0, 5.0, 6.0, 4.0, 3.0, 2.5, 2.0, 1.5) AS fts_rank "
                        "FROM tenders_fts JOIN tenders t ON t.id = tenders_fts.id "
                        f"WHERE tenders_fts MATCH ? {base_where} "
                        "ORDER BY fts_rank ASC LIMIT 500"
                    )
                    rows = conn.execute(sql, [match_expr, *params]).fetchall()
                    # For short 2-4 word natural queries (NOT explicit manual chips), if co-occurrence AND
                    # has 0 matches in the corpus, match any meaningful whole-word term cleanly (ranking co-occurring highest).
                    if (
                        not rows
                        and op_norm == "AND"
                        and decomposed.tier == "short"
                        and not kw_list
                        and len(decomposed.fts_clauses) >= 2
                    ):
                        effective_op = "OR"
                        rows = conn.execute(
                            "SELECT t.raw_json, t.pdf_text, "
                            "bm25(tenders_fts, 10.0, 12.0, 10.0, 5.0, 6.0, 4.0, 3.0, 2.5, 2.0, 1.5) AS fts_rank "
                            "FROM tenders_fts JOIN tenders t ON t.id = tenders_fts.id "
                            f"WHERE tenders_fts MATCH ? {base_where} "
                            "ORDER BY fts_rank ASC LIMIT 500",
                            [" OR ".join(decomposed.fts_clauses), *params],
                        ).fetchall()
                else:
                    where_only = f"WHERE {' AND '.join(clauses)}" if clauses else ""
                    rows = conn.execute(
                        f"SELECT t.raw_json, t.pdf_text, -1.0 AS fts_rank FROM tenders t {where_only} LIMIT 500",
                        params,
                    ).fetchall()
            finally:
                conn.close()

            phrase = (decomposed.normalized or " ".join(c.label for c in decomposed.chips)).lower()
            ranked_records: list[tuple[float, dict[str, Any]]] = []
            max_bm25 = max((abs(float(r[2])) for r in rows), default=1.0) or 1.0
            for r in rows:
                item = json.loads(r[0])
                pdf_txt = str(r[1] or "")
                blob = normalize_query_text(f"{_search_blob(item)} {pdf_txt}").lower()
                if not doc_matches_decomposed(blob, decomposed, effective_op):
                    continue
                raw_rel = abs(float(r[2])) / max_bm25
                tid_val = str(item.get("tender_number") or "").lower()
                ref_val = str(item.get("ref") or "").lower()
                title_val = normalize_query_text(str(item.get("title") or "")).lower()
                if phrase and phrase in (tid_val, ref_val, str(item.get("id") or "").lower()):
                    raw_rel += 1.8
                elif decomposed.phrase_boost_re and decomposed.phrase_boost_re.search(title_val):
                    raw_rel += 1.2
                elif len(phrase) >= 4 and phrase in title_val:
                    raw_rel += 0.85
                elif all(any(rx.search(title_val) for rx in grp) for grp in decomposed.alt_groups):
                    raw_rel += 0.45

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
                "decomposed_chips": [
                    {"label": c.label, "aliases": c.aliases, "kind": c.kind}
                    for c in decomposed.chips
                ]
                if decomposed.tier == "long"
                else [],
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

    def get_tender_row(self, tender_id: str) -> tuple[dict[str, Any], str] | None:
        """Fetch raw JSON and indexed PDF text strictly for one exact tender_id."""
        total_indexed, _, _ = self.ensure_fresh()
        if total_indexed == 0 or not self.db_path.exists():
            return None
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT raw_json, pdf_text FROM tenders WHERE id = ? LIMIT 1",
                (tender_id,),
            ).fetchone()
            if row is None:
                return None
            return json.loads(row[0]), str(row[1] or "")
        finally:
            conn.close()

    def invalidate_cache(self) -> None:
        with self._lock:
            self._loaded_sig = None

    def upsert_live_tender(self, doc: dict[str, Any], *, pdf_text: str = "") -> dict[str, Any]:
        """Insert or replace one live-fetched / uploaded tender across index JSON & SQLite."""
        self.ensure_fresh()
        cleaned = apply_emd_value_fallback(dict(doc))
        tid = str(cleaned["id"])
        # 1) Update canonical gzipped index list in data/indexes & apps/web/public/data/index
        for idx_path in (
            self.data_dir / "indexes" / "search-docs.json.gz",
            self.root / "apps" / "web" / "public" / "data" / "index" / "search-docs.json.gz",
            self.root / "apps" / "web" / "dist" / "data" / "index" / "search-docs.json.gz",
        ):
            if not idx_path.parent.exists():
                continue
            existing_rows: list[dict[str, Any]] = []
            if idx_path.exists():
                try:
                    loaded = json.loads(gzip.decompress(idx_path.read_bytes()))
                    if isinstance(loaded, list):
                        existing_rows = [r for r in loaded if isinstance(r, dict) and r.get("id") != tid]
                except Exception:  # noqa: BLE001
                    existing_rows = []
            slim_row = {
                k: v
                for k, v in cleaned.items()
                if k not in ("changes", "documents", "evidence_chunks", "ai", "award", "portal", "fee", "pre_bid_meeting_at", "opening_at", "last_seen_at", "description", "extracted_eligibility")
            }
            existing_rows.insert(0, slim_row)
            idx_path.write_bytes(gzip.compress(json.dumps(existing_rows, ensure_ascii=False).encode("utf-8"), mtime=0))

        # 2) Write detail shard across data/details, public/data/details, and dist/data/details
        prefix = tid[:2]
        for shard_dir in (
            self.data_dir / "details",
            self.root / "apps" / "web" / "public" / "data" / "details",
            self.root / "apps" / "web" / "dist" / "data" / "details",
        ):
            if not shard_dir.exists() and shard_dir != self.data_dir / "details":
                continue
            shard_dir.mkdir(parents=True, exist_ok=True)
            shard_file = shard_dir / f"{prefix}.json"
            shard_obj: dict[str, Any] = {}
            if shard_file.exists():
                try:
                    shard_obj = json.loads(shard_file.read_text("utf-8"))
                except Exception:  # noqa: BLE001
                    shard_obj = {}
            shard_obj[tid] = cleaned
            shard_file.write_text(json.dumps(shard_obj, ensure_ascii=False), encoding="utf-8")

        # 3) Upsert directly into live SQLite + FTS5 without waiting for full rebuild
        resolved_pdf = pdf_text or _extract_pdf_text(self.data_dir, cleaned)
        kw_blob = " ".join(
            str(x)
            for x in ([cleaned.get("category"), cleaned.get("ehm_category")] + list(cleaned.get("keywords") or []))
            if x
        )
        with self._lock:
            if not self.db_path.exists():
                self._rebuild_sqlite([cleaned])
            else:
                conn = self._connect()
                try:
                    conn.execute("DELETE FROM tenders_fts WHERE id = ?", (tid,))
                    conn.execute("DELETE FROM tenders WHERE id = ?", (tid,))
                    conn.execute(
                        "INSERT OR REPLACE INTO tenders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (
                            tid,
                            0,
                            cleaned.get("title"),
                            cleaned.get("authority"),
                            cleaned.get("source"),
                            cleaned.get("state"),
                            cleaned.get("category"),
                            cleaned.get("ehm_category"),
                            cleaned.get("status"),
                            cleaned.get("value") if isinstance(cleaned.get("value"), (int, float)) else None,
                            cleaned.get("closing_at"),
                            cleaned.get("published_at"),
                            cleaned.get("first_seen_at"),
                            _search_blob(cleaned, resolved_pdf),
                            resolved_pdf,
                            json.dumps(cleaned, ensure_ascii=False),
                        ),
                    )
                    conn.execute(
                        "INSERT INTO tenders_fts(id, title, tender_number, ref, description, keywords, authority, category, state, source, pdf_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        (
                            tid,
                            str(cleaned.get("title") or ""),
                            str(cleaned.get("tender_number") or ""),
                            str(cleaned.get("ref") or ""),
                            str(cleaned.get("description") or ""),
                            kw_blob,
                            str(cleaned.get("authority") or ""),
                            str(cleaned.get("category") or ""),
                            " ".join(str(x) for x in (cleaned.get("state"), cleaned.get("city"), cleaned.get("district")) if x),
                            str(cleaned.get("source") or "").replace("_", " "),
                            resolved_pdf,
                        ),
                    )
                    conn.commit()
                finally:
                    conn.close()
            index_path = self._resolve_index_path()
            if index_path is not None and index_path.exists():
                st = index_path.stat()
                self._loaded_sig = (index_path, st.st_mtime_ns, st.st_size)
                self._total_tenders = max(self._total_tenders, 1)
        return cleaned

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
