"""Thread-safe SQLite index synced automatically on search-docs.json.gz mtime changes."""

from __future__ import annotations

import gzip
import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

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


def _search_blob(row: dict[str, Any]) -> str:
    fields = (
        row.get("id"),
        row.get("title"),
        row.get("authority"),
        row.get("tender_number"),
        row.get("ref"),
        row.get("state"),
        row.get("district"),
        row.get("city"),
        row.get("category"),
        row.get("ehm_category"),
        row.get("source"),
    )
    return " ".join(str(v) for v in fields if v).lower()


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
                    raw_json TEXT NOT NULL
                )
                """
            )
            payload = [
                (
                    str(r.get("id") or f"row-{idx}"),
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
                    _search_blob(r),
                    json.dumps(r, ensure_ascii=False),
                )
                for idx, r in enumerate(rows)
                if isinstance(r, dict)
            ]
            conn.executemany(
                "INSERT OR REPLACE INTO tenders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                payload,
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
        state: str = "",
        portal: str = "",
        category: str = "",
        sort: str = "",
        limit: int | None = None,
        offset: int = 0,
    ) -> dict[str, Any]:
        total_indexed, last_synced_at, _ = self.ensure_fresh()
        if total_indexed == 0 or not self.db_path.exists():
            return {
                "total": 0,
                "limit": limit,
                "offset": max(0, offset),
                "last_synced_at": last_synced_at,
                "items": [],
            }

        clauses: list[str] = []
        params: list[Any] = []

        if portal.strip():
            portals = [p.strip() for p in portal.split(",") if p.strip()]
            if portals:
                placeholders = ",".join("?" for _ in portals)
                clauses.append(f"source IN ({placeholders})")
                params.extend(portals)

        if state.strip():
            st_val = state.strip()
            if st_val == "Central / Pan-India":
                ph = ",".join("?" for _ in _CENTRAL_SOURCES)
                clauses.append(
                    f"(state IS NULL OR state = '' OR LOWER(state) LIKE '%delhi%' OR LOWER(state) LIKE '%central%' OR source IN ({ph}))"
                )
                params.extend(_CENTRAL_SOURCES)
            else:
                clauses.append("LOWER(COALESCE(state, '')) = LOWER(?)")
                params.append(st_val)

        if category.strip():
            cat_val = category.strip()
            clauses.append(
                "(LOWER(COALESCE(category, '')) = LOWER(?) OR LOWER(COALESCE(ehm_category, '')) = LOWER(?) OR LOWER(COALESCE(category, '')) LIKE ?)"
            )
            params.extend([cat_val, cat_val, f"%{cat_val.lower()}%"])

        terms = [t.strip().lower() for t in q.split() if t.strip()]
        for term in terms:
            clauses.append("search_text LIKE ?")
            params.append(f"%{term}%")

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""

        sort_key = sort.strip().lower()
        if sort_key == "closing":
            order_sql = "ORDER BY CASE WHEN closing_at IS NULL THEN 1 ELSE 0 END, closing_at ASC, seq ASC"
        elif sort_key == "newest":
            order_sql = "ORDER BY CASE WHEN published_at IS NULL THEN 1 ELSE 0 END, published_at DESC, seq ASC"
        elif sort_key == "value":
            order_sql = "ORDER BY CASE WHEN value IS NULL THEN 1 ELSE 0 END, value DESC, seq ASC"
        else:
            order_sql = "ORDER BY seq ASC"

        safe_offset = max(0, offset)
        conn = self._connect()
        try:
            total = int(conn.execute(f"SELECT COUNT(*) FROM tenders {where_sql}", params).fetchone()[0])
            if limit is not None:
                eff_limit = max(1, min(500, int(limit)))
                sql = f"SELECT raw_json FROM tenders {where_sql} {order_sql} LIMIT ? OFFSET ?"
                rows = conn.execute(sql, [*params, eff_limit, safe_offset]).fetchall()
            else:
                eff_limit = total
                sql = f"SELECT raw_json FROM tenders {where_sql} {order_sql}"
                rows = conn.execute(sql, params).fetchall()
        finally:
            conn.close()

        items = [json.loads(r[0]) for r in rows]
        return {
            "total": total,
            "limit": eff_limit,
            "offset": safe_offset,
            "last_synced_at": last_synced_at,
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
