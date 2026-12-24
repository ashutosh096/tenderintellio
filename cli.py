"""`opentender` CLI (spec #84).

Commands
  sources        list configured sources + statuses
  health         run portal healthchecks
  fetch          discover/crawl sources (--all | source id)
  validate       validate stored dataset against canonical schema
  dedupe         run Level-3 similarity pass over stored data
  ai queue|run|status   manage budgeted AI enrichment
  build-index    generate frontend datasets + evidence chunks
  digest         deterministic daily briefing (markdown)
  stats          dataset statistics
"""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
from datetime import datetime
from pathlib import Path

from urllib.parse import unquote

import typer

logging.basicConfig(
    level=os.environ.get("OPEN_TENDER_LOG", "INFO"),
    format="%(asctime)s %(name)s %(levelname)s %(message)s",
)

ROOT = Path(os.environ.get("OPEN_TENDER_ROOT", Path(__file__).resolve().parent))
DATA_DIR = ROOT / "data"
STATUS_DIR = ROOT / "status"

app = typer.Typer(help="OpenTender India - open tender intelligence pipeline", no_args_is_help=True)
ai_app = typer.Typer(help="AI enrichment commands")
app.add_typer(ai_app, name="ai")


def _store():
    from scrapers.core.store import TenderStore

    return TenderStore(DATA_DIR)


def _health_tracker():
    from scrapers.core.health import SourceHealthTracker
    from scrapers.core.registry import load_configs

    # status/sources.json is committed (only rewritten on real changes); the public copy
    # for the site is always fresh and travels via the site-data artifact.
    return SourceHealthTracker(STATUS_DIR / "sources.json", public_file=DATA_DIR / "public" / "status-sources.json",
                               configs=load_configs())


# --------------------------------------------------------------------------- sources


@app.command()
def sources() -> None:
    """List every configured source and its declared status."""
    from scrapers.core.registry import load_configs

    cfgs = load_configs()
    if not cfgs:
        typer.echo("No sources configured.")
        raise typer.Exit(1)
    widths = (26, 10, 12, 46)
    typer.echo(f"{'SOURCE':<{widths[0]}} {'FAMILY':<{widths[1]}} {'STATUS':<{widths[2]}} NAME")
    for c in cfgs:
        enabled = "" if c.enabled else " [disabled]"
        typer.echo(
            f"{c.id:<{widths[0]}} {c.family:<{widths[1]}} {c.declared_status:<{widths[2]}} "
            f"{c.name}{enabled}"
        )


@app.command()
def health(source: str | None = typer.Argument(None)) -> None:
    """Run portal healthchecks (smoke tests)."""
    from scrapers.core.registry import build_adapter, load_configs

    tracker = _health_tracker()
    failures = attempted = 0
    for cfg in load_configs():
        if source and cfg.id != source:
            continue
        adapter = build_adapter(cfg)
        if adapter is None:
            typer.secho(f"{cfg.id}: skipped ({cfg.declared_status if cfg.enabled else 'DISABLED'})", fg=typer.colors.YELLOW)
            continue
        attempted += 1
        try:
            result = adapter.healthcheck()
        except Exception as exc:
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}", "latency_ms": None,
                      "checked_at": datetime.now().astimezone().isoformat()}
        finally:
            adapter.close()
        color = typer.colors.GREEN if result["ok"] else typer.colors.RED
        if not result["ok"]:
            failures += 1
        rec = tracker._data.setdefault(cfg.id, {"history": [], "discovered_baseline": [], "status": cfg.declared_status})
        rec["last_healthcheck"] = result
        typer.secho(
            f"{cfg.id}: {'OK' if result['ok'] else 'FAIL'} ({result['latency_ms']}ms)"
            + (f" - {result['error']}" if result.get("error") else ""),
            fg=color,
        )
    if not attempted:
        typer.echo("No enabled source matched the request.")
        raise typer.Exit(2)
    tracker.write()
    raise typer.Exit(1 if failures else 0)


# --------------------------------------------------------------------------- fetch


def _fetch_single_portal(task: tuple[Any, Any, set[str] | None, int | None]):
    """Run one adapter safely inside asyncio.to_thread with adaptive step-down & early-stop."""
    import inspect
    from scrapers.core.adaptive import ADAPTIVE_BATCH_SIZES, apply_early_stop

    cfg, adapter, known_ids, limit = task
    started = datetime.now()
    outcome = error = None
    try:
        sig = inspect.signature(adapter.fetch_outcome)
        params = sig.parameters
        if "max_items" in params and "known_ids" in params:
            # Adaptive cascade 20 -> 15 -> 10 -> 5 -> 2 on timeout/rejection when capped
            step_caps = [s for s in ADAPTIVE_BATCH_SIZES if limit is None or s <= limit] or [limit or 20]
            if limit is not None and limit not in step_caps:
                step_caps.insert(0, limit)
            for idx, cap in enumerate(step_caps):
                try:
                    cand = adapter.fetch_outcome(
                        max_items=cap if limit is not None else None,
                        known_ids=known_ids or None,
                    )
                    if cand.tenders or not cand.errors or idx == len(step_caps) - 1:
                        outcome = cand
                        break
                except Exception as exc:  # noqa: BLE001
                    if idx == len(step_caps) - 1:
                        raise exc
            assert outcome is not None
        else:
            outcome = adapter.fetch_outcome()
            if outcome and outcome.tenders and (limit is not None or known_ids):
                outcome.tenders, early_stopped = apply_early_stop(
                    outcome.tenders,
                    known_ids=known_ids or None,
                    max_items=limit,
                )
                if early_stopped:
                    outcome.notes.append("early-stop after 3 consecutive already-indexed tenders")
    except Exception as exc:  # noqa: BLE001 - failure isolation per source
        error = exc
    finally:
        try:
            adapter.close()
        except Exception:  # noqa: BLE001
            logging.getLogger("opentender.fetch").exception("closing adapter %s", cfg.id)
    return cfg, adapter, outcome, error, int((datetime.now() - started).total_seconds() * 1000)


@app.command()
def fetch(
    source: str | None = typer.Argument(None, help="source id, or omit with --all"),
    all_sources: bool = typer.Option(False, "--all"),
    limit: int | None = typer.Option(None, min=1, help="max tenders persisted per source (testing)"),
    mode: str = typer.Option(
        "incremental",
        "--mode",
        help="Sync mode: 'incremental' (newest 5 pages + early-stop) or 'full' (up to 200 pages / no early-stop).",
    ),
    concurrency: int = typer.Option(
        5,
        "--concurrency",
        "--workers",
        min=1,
        help="Concurrent portals via asyncio.Semaphore (one host is serialized).",
    ),
) -> None:
    """Fetch new/updated tenders concurrently with adaptive batching and sync mode."""
    import asyncio
    from urllib.parse import urlparse

    from scrapers.core.adaptive import fetch_portals_concurrently
    from scrapers.core.registry import build_adapter, load_configs

    if not source and not all_sources:
        typer.echo("Pass a source id or --all")
        raise typer.Exit(2)
    mode_norm = mode.strip().lower()
    if mode_norm not in ("incremental", "full"):
        typer.echo("Invalid --mode: choose 'incremental' or 'full'")
        raise typer.Exit(2)
    store = _store()
    tracker = _health_tracker()
    known_ids = None if mode_norm == "full" else set(store._state.keys())
    totals = {"fetched": 0, "new": 0, "changed": 0}
    summary: dict[str, str] = {}
    order: list[str] = []
    tasks: list[tuple[str, tuple[Any, Any, set[str] | None, int | None]]] = []
    for cfg in load_configs():
        if source and cfg.id != source:
            continue
        adapter = build_adapter(cfg)
        if adapter is None:
            typer.secho(f"{cfg.id}: skipped ({cfg.declared_status if cfg.enabled else 'DISABLED'})", fg=typer.colors.YELLOW)
            continue
        if mode_norm == "full":
            if hasattr(adapter, "max_pages"):
                adapter.max_pages = 200
            if hasattr(adapter, "max_orgs"):
                adapter.max_orgs = 200
            if hasattr(adapter, "days_ahead"):
                adapter.days_ahead = max(int(getattr(adapter, "days_ahead", 45)), 90)
            if hasattr(adapter, "max_pages_per_day"):
                adapter.max_pages_per_day = max(int(getattr(adapter, "max_pages_per_day", 4)), 25)
        else:
            if hasattr(adapter, "max_pages"):
                adapter.max_pages = min(int(getattr(adapter, "max_pages", 5)), 5)
        order.append(cfg.id)
        host = urlparse(cfg.base_url).hostname or cfg.id
        tasks.append((host, (cfg, adapter, known_ids, limit)))
    if not order:
        typer.echo("No enabled source matched the request.")
        raise typer.Exit(2)

    portal_results = asyncio.run(
        fetch_portals_concurrently(
            tasks,
            _fetch_single_portal,
            concurrency=concurrency,
            max_per_host=1,
        )
    )
    for cfg, adapter, outcome, error, latency_ms in portal_results:
        typer.echo(f"[{cfg.id}] fetched")
        discovered = new = changed = 0
        ok = True
        issue = None
        captcha_hit = False
        try:
            if error is not None:
                raise error
            if limit:
                outcome.tenders = outcome.tenders[:limit]
            for tender in outcome.tenders:
                merged, changes, is_new = store.upsert(tender)
                discovered += 1
                if is_new:
                    new += 1
                elif changes:
                    changed += 1
            for err in outcome.errors:
                typer.secho(f"  error: {err}", fg=typer.colors.RED)
            ok = outcome.ok
            if not ok:
                issue = next(iter(outcome.errors or outcome.notes), "Source returned incomplete data")
            for note in outcome.notes:
                typer.echo(f"  note: {note}")
            captcha_hit = outcome.captcha_hit
            if outcome.captcha_hit:
                typer.secho("  CAPTCHA encountered - stopped politely", fg=typer.colors.YELLOW)
        except Exception as exc:  # noqa: BLE001 - failure isolation per source
            ok = False
            issue = f"{type(exc).__name__}: {exc}"
            typer.secho(f"  FATAL: {type(exc).__name__}: {exc}", fg=typer.colors.RED)
        network_failure = bool(re.search(r"\b(?:HTTP [45]\d\d|ConnectError|ConnectTimeout|ReadTimeout|NetworkError|RemoteProtocolError|certificate verify failed)\b", issue or "", re.I))
        degraded = tracker.record(
            cfg.id,
            ok=ok,
            issue=issue,
            discovered=discovered,
            new_tenders=new,
            changed_tenders=changed,
            http_errors=int(network_failure),
            parser_errors=int(not ok and not network_failure and not captcha_hit),
            captcha_hit=captcha_hit,
            latency_ms=latency_ms,
            parser_version=outcome.tenders[0].provenance.parser_version if outcome and outcome.tenders else None,
        )
        if degraded:
            typer.secho("  ⚠ anomaly detected → DEGRADED", fg=typer.colors.YELLOW)
        typer.echo(f"[{cfg.id}] discovered={discovered} new={new} changed={changed}")
        summary[cfg.id] = f"| {cfg.id} | {'✅' if ok and not degraded else '⚠️'} | {discovered} | {new} | {changed} |"
        totals["fetched"] += discovered
        totals["new"] += new
        totals["changed"] += changed
    store.commit_state()
    tracker.write()
    typer.echo(f"TOTAL fetched={totals['fetched']} new={totals['new']} changed={totals['changed']}")
    _job_summary(
        ["## Ingestion", "", "| source | ok | discovered | new | changed |", "|---|---|---|---|---|",
         *(summary[c] for c in order),
         "", f"**Total:** {totals['fetched']} fetched, {totals['new']} new, {totals['changed']} changed"]
    )
    exit_code = 0
    if totals["fetched"] == 0:
        # every source failing at once is an outage or a parser break, never a quiet success
        typer.secho("no tenders fetched from any source", fg=typer.colors.RED)
        exit_code = 3
    raise typer.Exit(exit_code)


@app.command("fetch-browser")
def fetch_browser(
    source: str = typer.Argument(
        ...,
        help="Browser source id (gem_browser, up_browser, central_browser, defproc_browser, bee_browser, niti_browser, ndma_browser, cgwb_browser)",
    ),
    limit: int = typer.Option(10, min=1, help="Max tenders persisted"),
    profile_dir: Path = typer.Option(
        DATA_DIR / "browser-profile",
        help="Persistent Chrome user-data directory",
    ),
    headed: bool = typer.Option(
        False,
        "--headed",
        help="Open a visible Chrome window for manual verification (default: silent headless).",
    ),
) -> None:
    """Fetch public listings via system Chrome (headless by default; --headed for manual debug)."""
    from scrapers.browser_session import run_browser_fetch

    store = _store()
    tenders = run_browser_fetch(
        source,
        limit=limit,
        user_data_dir=profile_dir,
        headless=not headed,
        known_ids=set(store._state.keys()),
    )
    discovered = new = changed = 0
    for tender in tenders:
        _, changes, is_new = store.upsert(tender)
        discovered += 1
        if is_new:
            new += 1
        elif changes:
            changed += 1
    store.commit_state()
    typer.echo(f"[{source}] discovered={discovered} new={new} changed={changed}")
    if discovered == 0:
        typer.secho(f"no tenders extracted from {source}", fg=typer.colors.YELLOW)
        raise typer.Exit(3)


@app.command("extract-pdfs")
def extract_pdfs(
    limit: int = typer.Option(20, min=1, help="Max tenders whose PDFs are downloaded & parsed."),
    max_docs: int = typer.Option(3, min=1, help="Max PDFs processed per tender."),
    pdfs_dir: Path = typer.Option(
        ROOT / "apps" / "web" / "public" / "data" / "pdfs",
        help="Directory where cached PDFs are saved for the web app.",
    ),
    ehm_only: bool = typer.Option(
        False,
        "--ehm-only",
        help="Restrict PDF extraction to EHM-relevant or starred tenders.",
    ),
    min_fit_score: int = typer.Option(
        60,
        min=0,
        max=100,
        help="Minimum EHM fit score when --ehm-only is active.",
    ),
) -> None:
    """Download tender PDFs locally and extract financial, eligibility, and date criteria."""
    from scrapers.pdf_extractor import extract_pdfs_for_store

    store = _store()
    stats = extract_pdfs_for_store(
        store,
        pdfs_dir=pdfs_dir,
        cache_path=DATA_DIR / "pdf-cache.json",
        limit=limit,
        max_docs_per_tender=max_docs,
        ehm_only=ehm_only,
        min_fit_score=min_fit_score,
        profile_path=DATA_DIR / "company-profile.json",
    )
    typer.echo(
        f"extract-pdfs: processed={stats['processed']} downloaded={stats['downloaded']} "
        f"extracted={stats['extracted']} updated={stats['updated']} skipped={stats['skipped']}"
    )


def _job_summary(lines: list[str]) -> None:
    """Append Markdown to the GitHub Actions job summary when running in CI."""
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")


# --------------------------------------------------------------------------- quality


@app.command()
def validate() -> None:
    """Validate every stored tender against the canonical JSON schema."""
    import jsonschema

    schema = json.loads((Path(__file__).resolve().parent / "packages/schema/canonical_tender.schema.json").read_text("utf-8"))
    # compile once: jsonschema.validate() re-checks the schema on every call,
    # which made this step take most of an hour at ~60k tenders
    validator_cls = jsonschema.validators.validator_for(schema)
    validator_cls.check_schema(schema)
    validator = validator_cls(schema, format_checker=validator_cls.FORMAT_CHECKER)
    store = _store()
    bad = total = 0
    for cid in list(store._state):
        path = store._tender_path(cid)
        total += 1
        try:
            record = json.loads(gzip.decompress(path.read_bytes()))
        except (OSError, EOFError, ValueError) as exc:
            bad += 1
            typer.secho(f"INVALID {cid}: {exc}", fg=typer.colors.RED)
            continue
        error = jsonschema.exceptions.best_match(validator.iter_errors(record))
        if error is not None:
            bad += 1
            typer.secho(f"INVALID {cid}: {error.message[:140]}", fg=typer.colors.RED)
    typer.echo(f"validated {total} tenders, {bad} invalid")
    raise typer.Exit(1 if bad else 0)


@app.command()
def dedupe() -> None:
    """Level-3 cross-source duplicate grouping over stored data."""
    from scrapers.core.dedupe import deduplicate

    store = _store()
    tenders = []
    for cid in list(store._state):
        t = store.existing(cid)
        if t is not None:
            tenders.append(t)
    _, report = deduplicate(tenders)
    for t in tenders:
        if t.possible_duplicate_group:
            store.upsert(t)
    store.commit_state()
    typer.echo(json.dumps(report.as_dict(), indent=1))


@app.command()
def parse(file: Path = typer.Argument(..., exists=True), tender_id: str | None = None) -> None:  # noqa: B008
    """Parse a downloaded document (PDF/XLSX) to extracted text preview."""
    from scrapers.core.parsers.documents import extract_text, save_extracted_pages

    result = extract_text(file)
    if tender_id is not None:
        if not re.fullmatch("[a-f0-9]{24}", tender_id) or _store().existing(tender_id) is None:
            raise typer.BadParameter("Choose a canonical ID from the tender store")
        readable = [p for p in result.get("pages") or [] if p["text"].strip()]
        if not readable:
            raise typer.BadParameter("Choose a document with readable pages or worksheets")
        path = DATA_DIR / "extracted-text" / f"{tender_id}.json.gz"
        pages = json.loads(gzip.decompress(path.read_bytes())) if path.exists() else []
        retained = [p for p in pages if p.get("doc") != file.name]
        save_extracted_pages(DATA_DIR, tender_id, retained + [dict(p, doc=file.name) for p in readable])
    typer.echo(json.dumps(result, ensure_ascii=False, indent=1)[:4000])


@app.command()
def stats() -> None:
    """Dataset statistics."""
    store = _store()
    by_source: dict[str, int] = {}
    by_status: dict[str, int] = {}
    values = []
    closing_soon = 0
    now = datetime.now().astimezone()
    for cid in list(store._state):
        t = store.existing(cid)
        if t is None:
            continue
        by_source[t.identity.source] = by_source.get(t.identity.source, 0) + 1
        by_status[t.status] = by_status.get(t.status, 0) + 1
        if t.financial.estimated_value:
            values.append(t.financial.estimated_value)
        if (
            t.dates.bid_submission_end
            and t.status == "active"
            and 0 <= (t.dates.bid_submission_end - now).days <= 7
        ):
            closing_soon += 1
    payload = {
        "generated_at": now.isoformat(),
        "total": sum(by_source.values()) or 0,
        "by_source": by_source,
        "by_status": by_status,
        "closing_within_7_days": closing_soon,
        "value_known": len(values),
        "value_total_inr": sum(values) if values else 0,
    }
    typer.echo(json.dumps(payload, indent=1))


# --------------------------------------------------------------------------- AI


@ai_app.command("queue")
def ai_queue(
    reason: str = typer.Option("historical", help="new|changed|closing_soon|historical"),
    limit: int = typer.Option(50),
    task: str = typer.Option("tender_summary"),
) -> None:
    """Enqueue pending tenders for AI enrichment."""
    from opentender_ai.queue import AIQueue

    store = _store()
    queue = AIQueue(DATA_DIR / "ai-queue.jsonl")
    added = 0
    for cid in list(store._state):
        if added >= limit:
            break
        rec = store._state[cid]
        value = rec.get("value")
        is_recent = bool(rec.get("last_seen_at"))
        if reason == "closing_soon":
            closing = rec.get("closing_at")
            if not closing:
                continue
        if queue.enqueue(task, cid, reason=reason, payload_hash=rec.get("content_hash", ""), value=value):
            added += 1
        del is_recent
    queue.persist_pending()
    typer.echo(f"enqueued {added}; {json.dumps(queue.status())}")


@ai_app.command("run")
def ai_run(max_tasks: int = typer.Option(20), reserve_for_interactive: bool = typer.Option(True)) -> None:
    """Process the AI queue within today's request budget."""
    from opentender_ai.budget import AIBudgetManager
    from opentender_ai.cache import AICache
    from opentender_ai.provider import OpenRouterProvider, available
    from opentender_ai.queue import AIQueue
    from opentender_ai.tasks import AITaskRunner

    if not available():
        typer.secho("OPENROUTER_API_KEY not set - AI disabled; pipeline continues without it.", fg=typer.colors.YELLOW)
        raise typer.Exit(0)
    max_per_day = int(os.environ.get("MAX_AI_REQUESTS_PER_DAY", "40"))
    budget = AIBudgetManager(STATUS_DIR / "ai-budget.json", max_requests_per_day=max_per_day)
    cache = AICache(DATA_DIR / "ai-cache")
    provider = OpenRouterProvider()
    runner = AITaskRunner(provider=provider, cache=cache, budget=budget)
    queue = AIQueue(DATA_DIR / "ai-queue.jsonl")
    store = _store()
    done = failed = 0
    processed_ids: set[str] = set()
    while done + failed < max_tasks:
        item = queue.pop_next()
        if item is None:
            break
        tender = store.existing(item.canonical_id)
        if tender is None:
            queue.mark_done(item)
            continue
        meta = {
            "title": tender.procurement.title,
            "authority": tender.organization.authority,
            "state": tender.geography.state,
            "value_inr": tender.financial.estimated_value,
            "emd_inr": tender.financial.emd_amount,
            "tender_fee": tender.financial.tender_fee,
            "closing_at": str(tender.dates.bid_submission_end),
            "category": tender.procurement.category,
            "source": tender.identity.source,
            "official_url": tender.provenance.official_source_url,
        }
        chunks = _evidence_chunks(tender.canonical_id)
        result = runner.run_task(
            item.task,
            tender_meta=meta,
            chunks=chunks,
            payload_fingerprint=tender.provenance.content_hash,
            reserved=(item.priority_name == "user_requested"),
        )
        if result.ok:
            out_path = DATA_DIR / "hot" / ".ai" / f"{item.canonical_id}.{item.task}.json"
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(result.output, ensure_ascii=False), "utf-8")
            queue.mark_done(item)
            done += 1
            typer.echo(f"ok {item.task} {item.canonical_id} ({result.model}, cache={'hit' if result.from_cache else 'miss'})")
        else:
            failed += 1
            typer.secho(f"fail {item.task} {item.canonical_id}: {result.error}", fg=typer.colors.RED)
            if result.error and "budget" in result.error.lower():
                queue.push_back(item)
                break
            # malformed output twice: drop after recording
            queue.mark_done(item)
        processed_ids.add(item.canonical_id)
    queue.persist_pending()
    budget.persist()
    typer.echo(f"AI run complete: done={done} failed={failed}; budget={json.dumps(budget.snapshot())}")


@ai_app.command("status")
def ai_status() -> None:
    from opentender_ai.queue import AIQueue

    queue = AIQueue(DATA_DIR / "ai-queue.jsonl")
    budget_file = STATUS_DIR / "ai-budget.json"
    budget = json.loads(budget_file.read_text("utf-8")) if budget_file.exists() else {}
    typer.echo(json.dumps({"queue": queue.status(), "budget": budget}, indent=1))


def _evidence_chunks(canonical_id: str):
    from opentender_ai.tasks import EvidenceChunk

    chunks_file = DATA_DIR / "indexes" / "chunks" / f"{canonical_id}.json.gz"
    out = []
    if chunks_file.exists():
        raw = json.loads(gzip.decompress(chunks_file.read_bytes()))
        for ch in raw[:12]:
            out.append(EvidenceChunk(document_title=ch["doc"], page=ch.get("page"), text=ch["text"]))
    return out


# --------------------------------------------------------------------------- index & feeds


@app.command("collect-evidence")
def collect_documents(limit: int = typer.Option(10, min=1)) -> None:
    """Collect linked public GeM PDFs and prepare page-cited evidence."""
    from scrapers.core.evidence import collect_evidence

    store = _store()
    attempted, collected = collect_evidence(store, limit)
    chunks = _build_chunk_indexes(store)
    typer.echo(f"Collected {collected}/{attempted} documents, indexed {chunks} chunks")


@app.command("email-alerts")
def email_alerts(subscriptions: Path = typer.Argument(..., exists=True), send: bool = False) -> None:  # noqa: B008
    """Preview opted-in email digests, or deliver with --send and operator-configured SMTP."""
    from opentender_services.alerts import dispatch

    messages, count = dispatch(DATA_DIR, subscriptions, send=send)
    typer.echo(f"{'Delivered' if send else 'Preview'}: {messages} digests, {count} matches")


@app.command("serve-api")
def serve_api(host: str = "0.0.0.0", port: int = 8000) -> None:
    """Serve the local AI Analysis & Tender API on port 8000."""
    try:
        import uvicorn
        from opentender_services.api import application

        typer.echo(f"Starting FastAPI OpenTender API on http://{host}:{port}")
        uvicorn.run(application(DATA_DIR), host=host, port=port)
    except ImportError:
        from services.http_api import serve

        typer.echo(f"Starting OpenTender local AI API on http://{host}:{port}")
        serve(host=host, port=port, root=ROOT, data_dir=DATA_DIR)


@app.command("publisher-key")
def publisher_key(name: str = typer.Argument(...)) -> None:
    """Issue a private-sector publisher a bearer key for its organisation (services extra)."""
    from opentender_services.api import issue_key

    if not name.strip():
        raise typer.BadParameter("Provide an organisation name")
    typer.echo(issue_key(DATA_DIR, name.strip()))


@app.command("revoke-publisher-keys")
def revoke_publisher_keys(name: str = typer.Argument(...)) -> None:
    """Revoke every publishing key previously issued for this organisation."""
    from opentender_services.api import revoke_keys

    typer.echo(f"Revoked {revoke_keys(DATA_DIR, name.strip())} keys")


@app.command("serve-mcp")
def serve_mcp() -> None:
    """Start a read-only MCP server on stdio for this local index (services extra)."""
    from opentender_services.mcp_server import serve

    serve(DATA_DIR)


@app.command("india-awards")
def india_awards(pages: int = typer.Option(3, min=1, max=20)) -> None:
    """Refresh and backfill World Bank-financed contracts awarded in India."""
    from scrapers.adapters.world_bank import write_indian_awards

    count = write_indian_awards(DATA_DIR / "public" / "india-awards.json", pages=pages)
    typer.echo(f"Indexed {count} World Bank contract awards in India")


@app.command("global-notices")
def global_notices(pages: int = typer.Option(5, min=1, max=20)) -> None:
    """Refresh the separate World Bank notices and awards dataset."""
    from scrapers.adapters.world_bank import write_notices

    count = write_notices(DATA_DIR / "public" / "world-bank.json", pages=pages)
    typer.echo(f"Published {count} World Bank notices")


@app.command("build-index")
def build_index(
    retention_days: int = typer.Option(90, help="Drop tenders that closed more than N days ago from the frontend index."),
    max_drop: float = typer.Option(0.5, help="Refuse to publish if the index shrinks by more than this fraction."),
    force: bool = typer.Option(False, help="Publish even when the quality gate fails."),
    exclude_expired: bool = typer.Option(False, "--exclude-expired", help="Exclude tenders whose closing_at is strictly in the past."),
) -> None:
    """Generate frontend datasets + evidence chunk indexes + feeds."""
    from scrapers.pdf_extractor import sync_cached_pdfs_to_extracted_text

    store = _store()
    sync_cached_pdfs_to_extracted_text(
        store,
        pdfs_dir=ROOT / "apps" / "web" / "public" / "data" / "pdfs",
        data_dir=DATA_DIR,
    )
    chunk_map = _build_chunk_map(store)
    n_chunks = sum(len(v) for v in chunk_map.values())
    count, previous = _write_search_docs(
        store,
        retention_days=retention_days,
        max_drop=max_drop,
        force=force,
        exclude_expired=exclude_expired,
        chunks_by_id=chunk_map,
    )
    manifest = store.export_hot_shards(DATA_DIR / "index")
    _job_summary(["## Index", "", f"{count} tenders published (previous: {previous if previous is not None else 'n/a'})"])
    _write_digest(store)
    typer.echo(f"index built: {count} searchable tenders, {manifest['total_tenders']} in store, {n_chunks} evidence chunks")


def _portal_timestamp(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat(timespec="auto" if value.second or value.microsecond else "minutes")


def _write_search_docs(
    store,
    *,
    retention_days: int,
    max_drop: float,
    force: bool,
    exclude_expired: bool = False,
    chunks_by_id: dict[str, list[dict]] | None = None,
) -> tuple[int, int | None]:
    from scrapers.briefing import classify_ehm_category
    from scrapers.core.geo import infer_geography
    from scrapers.pdf_extractor import classify_document_category, load_pdf_cache

    out_dir = DATA_DIR / "indexes"
    out_dir.mkdir(parents=True, exist_ok=True)
    meta_path = out_dir / "search-docs.meta.json"
    previous = None
    if meta_path.exists():
        try:
            previous = int(json.loads(meta_path.read_text("utf-8"))["count"])
        except (ValueError, KeyError, TypeError):
            previous = None
    now = datetime.now().astimezone()
    horizon = now.timestamp() - retention_days * 86400
    pdf_cache = load_pdf_cache(DATA_DIR / "pdf-cache.json")
    docs = []
    for cid in sorted(store._state):
        rec = store.existing(cid)
        if rec is None:
            continue
        closing = rec.dates.bid_submission_end
        if exclude_expired and closing is not None and closing < now:
            continue
        if closing is not None and closing.timestamp() < horizon:
            continue  # long closed: kept in the store/archive, not shipped to browsers
        status = rec.status
        if status == "active" and closing is not None and closing < now:
            status = "closed"  # sources only re-list open tenders, so derive it here
        ai_summary = _load_ai_artifact(cid, "tender_summary")
        eligibility = _load_ai_artifact(cid, "eligibility_extraction") or _load_ai_artifact(cid, "summary")
        risk = _load_ai_artifact(cid, "risk_analysis")
        cached_docs = pdf_cache.get(cid, {})
        serialized_docs = []
        for d in rec.documents:
            dd = d.model_dump(mode="json")
            meta = cached_docs.get(d.source_url, {})
            if meta.get("local_url"):
                dd["local_url"] = meta["local_url"]
            dd["category"] = meta.get("category") or classify_document_category(d.title, d.type, d.source_url)
            serialized_docs.append(dd)
        extracted_elig = rec.eligibility.model_dump(mode="json")
        has_extracted_elig = any(extracted_elig.values())
        doc = {
            "id": cid,
            "title": rec.procurement.title,
            "description": rec.procurement.description,
            "authority": rec.organization.authority,
            "state": rec.geography.state,
            "city": rec.geography.city,
            "category": rec.procurement.category,
            "ehm_category": classify_ehm_category(
                title=rec.procurement.title,
                category=rec.procurement.category,
                description=rec.procurement.description,
                authority=rec.organization.authority,
                source=rec.identity.source,
            ),
            "type": rec.procurement.procurement_type,
            "value": rec.financial.estimated_value,
            "emd": rec.financial.emd_amount,
            "fee": rec.financial.tender_fee,
            "published_at": _portal_timestamp(rec.dates.published_at),
            "closing_at": _portal_timestamp(closing),
            "pre_bid_meeting_at": _portal_timestamp(rec.dates.pre_bid_meeting_at),
            "opening_at": _portal_timestamp(rec.dates.bid_opening_at),
            "status": status,
            "source": rec.identity.source,
            "portal": rec.identity.source_portal,
            "ref": rec.identity.reference_number,
            # GePNIC keys records by their public Tender ID (e.g. 2026_LSGD_875715_6); expose it so
            # users can search for it. Provisional keys ("hash:", "bid:") are internal only.
            "tender_number": unquote(rec.identity.tender_number)
            if rec.identity.tender_number
            else (None if rec.identity.source_tender_id.startswith(("hash:", "bid:")) else unquote(rec.identity.source_tender_id)),
            "url": rec.provenance.official_source_url,
            "first_seen_at": rec.provenance.first_seen_at.isoformat(),
            "last_seen_at": store.last_seen_at(cid) or rec.provenance.last_seen_at.isoformat(),
            "documents": serialized_docs,
            "evidence_chunks": (chunks_by_id or {}).get(cid, []),
            "extracted_eligibility": extracted_elig if has_extracted_elig else None,
            "corrigenda_count": len(rec.corrigenda),
            "changes": store._state[cid].get("changes", []),
            "award": rec.award.model_dump(mode="json") if rec.award else None,
            "ai": {
                "summary": ai_summary,
                "eligibility": eligibility,
                "risk": risk,
            },
        }
        if rec.geography.district:
            doc["district"] = rec.geography.district
        if not rec.geography.state:
            # central/PSU/GeM sources carry no state: infer it deterministically (never overrides an adapter)
            tag = infer_geography(rec)
            if tag is not None:
                doc["state"] = tag.state
                doc["state_inferred"] = True
                if tag.district and not rec.geography.district:
                    doc["district"] = tag.district
        docs.append(doc)
    # cross-portal dedupe + EMD 2% estimated value fallback before sharding
    from services.tender_index import deduplicate_index_docs

    docs = deduplicate_index_docs(docs)
    # quality gate (spec 8/46): never overwrite a good dataset with an empty or collapsed one
    collapsed = previous is not None and previous > 0 and len(docs) < previous * (1 - max_drop)
    if not force and (not docs or collapsed):
        typer.secho(
            f"quality gate failed: {len(docs)} tenders (previous {previous}); keeping the published index",
            fg=typer.colors.RED,
        )
        raise typer.Exit(4)
    _write_detail_shards(docs, DATA_DIR / "details")
    slim = []
    for d in docs:
        item = {k: v for k, v in d.items() if k not in DETAIL_FIELDS}
        # The list displays discovery times to the minute. Atom uses the full instant.
        if not item["city"]:
            del item["city"]
        item["first_seen_at"] = datetime.fromisoformat(d["first_seen_at"]).isoformat(timespec="minutes")
        slim.append(item)
    blob = gzip.compress(json.dumps(slim, ensure_ascii=False).encode("utf-8"), mtime=0)
    (out_dir / "search-docs.json.gz").write_bytes(blob)
    metadata = {"count": len(docs), "sha256": hashlib.sha256(blob).hexdigest()}
    (out_dir / "search-docs.meta.json").write_text(json.dumps(metadata, indent=1), "utf-8")
    manifest = {
        "generated_at": now.isoformat(), "total_tenders": len(docs), "stored_tenders": len(store._state),
        "sources_in_index": len({row["source"] for row in docs}),
        "tenders_with_estimates": sum(row["value"] is not None for row in docs),
        "file": "search-docs.json.gz", "sha256": metadata["sha256"],
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=1), "utf-8")
    _write_feeds(docs, DATA_DIR / "feeds")
    try:
        from services.tender_index import TenderIndexStore

        TenderIndexStore(root=ROOT, data_dir=DATA_DIR).ensure_fresh()
    except Exception as exc:  # noqa: BLE001
        log.warning("sqlite index sync skipped: %s", exc)
    return len(docs), previous


# Fields only the tender page needs. They ship in 256 small shards keyed by the
# first two hex chars of the id, so the list every visitor downloads stays slim
# at ~60k tenders (spec 37: no gigantic homepage dataset).
DETAIL_FIELDS = (
    "changes",
    "documents",
    "evidence_chunks",
    "ai",
    "award",
    "portal",
    "fee",
    "pre_bid_meeting_at",
    "opening_at",
    "last_seen_at",
    "description",
    "extracted_eligibility",
)


def _write_detail_shards(docs: list[dict], out_dir: Path) -> None:
    import shutil

    shutil.rmtree(out_dir, ignore_errors=True)  # ids that left the index must not linger
    out_dir.mkdir(parents=True, exist_ok=True)
    shards: dict[str, dict[str, dict]] = {}
    for d in docs:
        shards.setdefault(d["id"][:2].lower(), {})[d["id"]] = {k: d.get(k) for k in DETAIL_FIELDS}
    for key, payload in shards.items():
        blob = gzip.compress(json.dumps(payload, ensure_ascii=False).encode("utf-8"), mtime=0)
        (out_dir / f"{key}.json.gz").write_bytes(blob)


# --------------------------------------------------------------------------- atom feeds (spec #22)

FEED_LIMIT = 200
_ATOM_NS = "http://www.w3.org/2005/Atom"
_XML_BAD = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def _xml_text(value) -> str:
    """Strip characters XML 1.0 cannot carry; escaping itself is done by ElementTree."""
    return _XML_BAD.sub("", str(value))


def _atom_feed(title: str, feed_id: str, docs: list[dict]) -> bytes:
    import xml.etree.ElementTree as ET

    ET.register_namespace("", _ATOM_NS)
    feed = ET.Element(f"{{{_ATOM_NS}}}feed")

    def add(parent, tag, text=None, **attrs):
        el = ET.SubElement(parent, f"{{{_ATOM_NS}}}{tag}", {k: _xml_text(v) for k, v in attrs.items()})
        if text is not None:
            el.text = _xml_text(text)
        return el

    add(feed, "title", title)
    add(feed, "id", f"urn:opentender-india:feed:{feed_id}")
    add(feed, "updated", max((d["first_seen_at"] for d in docs), default="1970-01-01T00:00:00+00:00"))
    for d in docs:
        entry = add(feed, "entry")
        add(entry, "title", d.get("title") or "Untitled tender")
        add(entry, "id", f"urn:opentender-india:tender:{d['id']}")
        add(entry, "updated", d.get("last_seen_at") or d["first_seen_at"])
        add(entry, "published", d["first_seen_at"])
        url = d.get("url") or ""
        if url.startswith(("http://", "https://")):  # never emit javascript:/data: links from scraped text
            add(entry, "link", rel="alternate", href=url)
        add(entry, "author").append(_name_el(d.get("authority") or d.get("portal") or "Unknown authority"))
        parts = [
            f"Authority: {d.get('authority') or 'n/a'}",
            f"Closing: {d.get('closing_at') or 'n/a'}",
            f"Tender number: {d.get('tender_number') or 'n/a'}",
            f"Official link: {url or 'n/a'}",
        ]
        add(entry, "summary", "\n".join(parts), type="text")
    ET.indent(feed)
    return ET.tostring(feed, encoding="utf-8", xml_declaration=True)


def _name_el(text: str):
    import xml.etree.ElementTree as ET

    el = ET.Element(f"{{{_ATOM_NS}}}name")
    el.text = _xml_text(text)
    return el


def _write_feeds(docs: list[dict], out_dir: Path) -> None:
    """data/feeds/all.xml, source-<id>.xml, state-<slug>.xml and index.json (newest first)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in list(out_dir.glob("*.xml")) + list(out_dir.glob("index.json")):
        old.unlink()  # feeds for sources/states that vanished must not linger
    newest = sorted(docs, key=lambda d: (d["first_seen_at"], d["id"]), reverse=True)
    groups: list[tuple[str, str, list[dict]]] = [("OpenTender India - all tenders", "all", newest)]
    by_source: dict[str, list[dict]] = {}
    by_state: dict[str, list[dict]] = {}
    for d in newest:
        if d.get("source"):
            by_source.setdefault(d["source"], []).append(d)
        if d.get("state"):
            by_state.setdefault(d["state"], []).append(d)
    for src in sorted(by_source):
        groups.append((f"OpenTender India - source {src}", f"source-{_slug(src)}", by_source[src]))
    seen: set[str] = set()
    for state in sorted(by_state):
        slug = _slug(state)
        if not slug or slug in seen:
            continue
        seen.add(slug)
        groups.append((f"OpenTender India - {state}", f"state-{slug}", by_state[state]))
    index = []
    for title, name, items in groups:
        (out_dir / f"{name}.xml").write_bytes(_atom_feed(title, name, items[:FEED_LIMIT]))
        index.append({"title": title, "path": f"feeds/{name}.xml"})
    (out_dir / "index.json").write_text(json.dumps(index, indent=1, ensure_ascii=False), "utf-8")


def _load_ai_artifact(cid: str, task: str):
    p = DATA_DIR / "hot" / ".ai" / f"{cid}.{task}.json"
    if p.exists():
        try:
            return json.loads(p.read_text("utf-8"))
        except Exception:  # noqa: BLE001
            return None
    return None


def _build_chunk_map(store) -> dict[str, list[dict]]:
    """Deterministic page-preserving chunks of extracted document text (spec #25)."""
    from scrapers.core.parsers.documents import chunk_extracted_text

    out_dir = DATA_DIR / "indexes" / "chunks"
    out_dir.mkdir(parents=True, exist_ok=True)
    chunk_map: dict[str, list[dict]] = {}
    text_dir = DATA_DIR / "extracted-text"
    if not text_dir.exists():
        return chunk_map
    for cid in sorted(store._state):
        tfile = text_dir / f"{cid}.json.gz"
        if not tfile.exists():
            continue
        try:
            pages = json.loads(gzip.decompress(tfile.read_bytes()))
        except Exception:  # noqa: BLE001, S112
            continue
        chunks = chunk_extracted_text(pages)
        if chunks:
            blob = gzip.compress(json.dumps(chunks, ensure_ascii=False).encode("utf-8"), mtime=0)
            (out_dir / f"{cid}.json.gz").write_bytes(blob)
            chunk_map[cid] = chunks
    return chunk_map


def _build_chunk_indexes(store) -> int:
    return sum(len(chunks) for chunks in _build_chunk_map(store).values())


def _write_digest(store) -> None:
    """Deterministic daily digest (spec #32): verified numbers only, no AI."""
    now = datetime.now().astimezone()
    lines = [
        "# OpenTender India — Daily Digest",
        "",
        f"_Generated {now.strftime('%d %b %Y %H:%M IST')} from verified portal data._",
        "",
    ]
    sections = [
        ("New Today", lambda r: r["rec"].provenance.first_seen_at.date() == now.date()),
        ("Closing Soon (7 days)", lambda r: r["rec"].status == "active" and r["rec"].dates.bid_submission_end is not None and 0 <= (r["rec"].dates.bid_submission_end - now).days <= 7),
    ]
    all_records = [(store.existing(cid), ) for cid in sorted(store._state)]
    all_records = [{"rec": pair[0]} for pair in all_records if pair[0] is not None]
    for title, pred in sections:
        items = [r for r in all_records if pred(r)]
        lines.append(f"## {title} ({len(items)})")
        lines.append("")
        for r in sorted(items, key=lambda x: x["rec"].financial.estimated_value or 0, reverse=True)[:15]:
            rec = r["rec"]
            value = f"₹{rec.financial.estimated_value / 1e7:.2f} Cr" if rec.financial.estimated_value else "value not disclosed"
            close = rec.dates.bid_submission_end.strftime("%d %b %H:%M") if rec.dates.bid_submission_end else "—"
            lines.append(f"- [{rec.procurement.title or 'Untitled'}]({rec.provenance.official_source_url}) — {rec.organization.authority or ''} — {value} — closes {close}")
        if not items:
            lines.append("- none")
        lines.append("")
    feeds_dir = STATUS_DIR / "feeds"
    feeds_dir.mkdir(parents=True, exist_ok=True)
    target = feeds_dir / "daily-digest.md"
    text = "\n".join(lines)
    if target.exists():
        # the "_Generated ..._" stamp alone must not turn a no-op run into a commit
        strip = lambda t: "\n".join(x for x in t.splitlines() if not x.startswith("_Generated "))  # noqa: E731
        if strip(target.read_text("utf-8")) == strip(text):
            return
    target.write_text(text, "utf-8")


@app.command()
def version() -> None:
    from scrapers import __version__

    typer.echo(f"opentender-india {__version__}")


@app.command("cleanup")
def cleanup(
    expired_grace_days: int = typer.Option(
        90,
        min=0,
        help="Prune cached PDF files for tenders closed more than N days ago (default 90 days); closed tenders stay in store.",
    ),
    prune_store: bool = typer.Option(
        False,
        help="Explicitly delete old tenders from raw TenderStore (disabled by default to preserve all closed tenders).",
    ),
    pdfs_dir: Path | None = typer.Option(None, help="Directory holding cached tender PDF folders."),
    details_dir: Path | None = typer.Option(None, help="Public details shard directory to prune."),
) -> None:
    """Clean orphaned detail shards & aged PDF caches while preserving closed tenders in TenderStore."""
    from scrapers.pdf_extractor import cleanup_expired_storage

    store = _store()
    resolved_pdfs = pdfs_dir or (ROOT / "apps" / "web" / "public" / "data" / "pdfs")
    resolved_details = [details_dir] if details_dir else [
        ROOT / "apps" / "web" / "public" / "data" / "details",
        DATA_DIR / "details",
    ]
    stats = cleanup_expired_storage(
        store,
        pdfs_dir=resolved_pdfs,
        cache_path=DATA_DIR / "pdf-cache.json",
        details_dirs=resolved_details,
        search_docs_paths=[
            DATA_DIR / "indexes" / "search-docs.json.gz",
            ROOT / "apps" / "web" / "public" / "data" / "index" / "search-docs.json.gz",
        ],
        expired_grace_days=expired_grace_days,
        prune_store=prune_store,
        extra_pdfs_dirs=[DATA_DIR / "documents"],
    )
    typer.echo(
        f"cleanup: pruned_store_tenders={stats['pruned_store_tenders']} "
        f"removed_pdf_dirs={stats['removed_pdf_dirs']} "
        f"pruned_cache_entries={stats['pruned_cache_entries']} "
        f"removed_shards={stats['removed_shards']} "
        f"pruned_shard_records={stats['pruned_shard_records']}"
    )


@app.command("daily-brief")
def daily_brief(
    profile: Path | None = typer.Option(None, help="Path to CompanyProfile JSON file."),
    index_file: Path | None = typer.Option(None, help="Path to search-docs.json.gz."),
    base_url: str = typer.Option("http://localhost:5173", help="Base dashboard URL for deep links."),
    top_n: int = typer.Option(10, min=1, max=50, help="Max BID and REVIEW entries in the brief."),
) -> None:
    """Generate data/briefings/latest-brief.md and apps/web/public/data/briefing.json."""
    from scrapers.briefing import generate_daily_brief

    idx = index_file or (DATA_DIR / "indexes" / "search-docs.json.gz")
    if not idx.exists():
        alt = ROOT / "apps" / "web" / "public" / "data" / "index" / "search-docs.json.gz"
        if alt.exists():
            idx = alt
    details_dir = DATA_DIR / "details"
    if not details_dir.exists():
        details_dir = ROOT / "apps" / "web" / "public" / "data" / "details"
    md_out = DATA_DIR / "briefings" / "latest-brief.md"
    json_out = ROOT / "apps" / "web" / "public" / "data" / "briefing.json"

    try:
        payload = generate_daily_brief(
            search_docs_path=idx,
            details_dir=details_dir,
            profile_path=profile or (DATA_DIR / "company-profile.json"),
            markdown_out=md_out,
            json_out=json_out,
            base_url=base_url,
            top_n=top_n,
        )
    except FileNotFoundError as exc:
        typer.secho(str(exc), fg=typer.colors.RED)
        raise typer.Exit(1) from exc

    s = payload["summary"]
    typer.echo(
        f"daily-brief: active={s['total_active_tenders']} portals={s['active_portals']} "
        f"new_24h={s['new_last_24h']} bid={s['bid_count']} review={s['review_count']} -> {md_out}"
    )


@app.command()
def archive(
    older_than_days: int = typer.Option(180, help="Archive closed tenders not seen in N days."),
    compact: bool = typer.Option(True, help="Write gzip partitions by source/year/month."),
) -> None:
    """Move stale closed tenders from hot storage into compressed archives."""
    import gzip as _gzip
    from collections import defaultdict

    store = _store()
    now = datetime.now().astimezone()
    cutoff = now.timestamp() - older_than_days * 86400
    archived: dict[str, list[dict]] = defaultdict(list)
    removed = 0
    for cid in list(store._state):
        rec = store._state[cid]
        last_seen = rec.get("closing_at") or ""
        try:
            ts = datetime.fromisoformat(last_seen).timestamp() if last_seen else 0
        except ValueError:
            continue
        # stored status can stay "active" after a tender leaves the listings, so go by the deadline
        if not ts or ts > cutoff:
            continue
        tender = store.existing(cid)
        if tender is None:
            continue
        key = f"{tender.identity.source}/{ts and datetime.fromtimestamp(ts, tz=now.tzinfo).strftime('%Y/%m')}"
        archived[key].append(json.loads(tender.model_dump_json()))
        path = store._tender_path(cid)
        if path.exists():
            path.unlink()
        del store._state[cid]
        removed += 1
    if compact and archived:
        for key, records in sorted(archived.items()):
            out = ROOT / "archive" / f"{key.replace('/', '_')}.json.gz"
            out.parent.mkdir(parents=True, exist_ok=True)
            if out.exists():  # partitions accumulate across runs; never overwrite earlier records
                merged = {r["canonical_id"]: r for r in json.loads(_gzip.decompress(out.read_bytes()))}
                merged.update({r["canonical_id"]: r for r in records})
                records = list(merged.values())
            blob = _gzip.compress(json.dumps(records, ensure_ascii=False).encode(), mtime=0)
            out.write_bytes(blob)
    store.commit_state()
    typer.echo(f"archived {removed} tenders into {len(archived)} partition(s)")


def app_main() -> None:
    app()


if __name__ == "__main__":
    app_main()
