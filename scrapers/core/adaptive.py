"""Adaptive batch sizing (20 -> 15 -> 10 -> 5 -> 2), early-stop deduplication, and async concurrency."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, TypeVar

ADAPTIVE_BATCH_SIZES: tuple[int, ...] = (20, 15, 10, 5, 2)
EARLY_STOP_CONSECUTIVE_KNOWN = 3

T = TypeVar("T")


def _extract_item_id(item: Any) -> str:
    if hasattr(item, "canonical_id"):
        return str(item.canonical_id)
    if isinstance(item, dict):
        return str(item.get("canonical_id") or item.get("id") or "")
    return str(item)


@dataclass
class AdaptiveBatchResult:
    items: list[Any] = field(default_factory=list)
    batch_history: list[int] = field(default_factory=list)
    early_stopped: bool = False
    errors: list[str] = field(default_factory=list)


def apply_early_stop(
    items: Iterable[Any],
    *,
    known_ids: set[str] | None = None,
    max_items: int | None = None,
    consecutive_known_stop: int = EARLY_STOP_CONSECUTIVE_KNOWN,
) -> tuple[list[Any], bool]:
    """Keep new/updated items until ``consecutive_known_stop`` already-indexed IDs appear in a row."""
    out: list[Any] = []
    seen_local: set[str] = set()
    consecutive = 0
    early_stopped = False

    for item in items:
        cid = _extract_item_id(item)
        if cid and cid in seen_local:
            continue
        if cid:
            seen_local.add(cid)

        if known_ids and cid in known_ids:
            consecutive += 1
            if consecutive >= consecutive_known_stop:
                early_stopped = True
                break
        else:
            consecutive = 0
            out.append(item)

        if max_items is not None and len(out) >= max_items:
            break

    return out, early_stopped


def run_adaptive_batches(
    fetch_batch_fn: Callable[[int, int], list[Any]],
    *,
    batch_sizes: tuple[int, ...] = ADAPTIVE_BATCH_SIZES,
    known_ids: set[str] | None = None,
    max_items: int | None = None,
    consecutive_known_stop: int = EARLY_STOP_CONSECUTIVE_KNOWN,
    max_batches: int = 25,
) -> AdaptiveBatchResult:
    """Fetch batches starting at 20 and step down (20 -> 15 -> 10 -> 5 -> 2) on short/failed calls."""
    sizes = batch_sizes or ADAPTIVE_BATCH_SIZES
    size_idx = 0
    offset = 0
    collected: list[Any] = []
    seen_ids: set[str] = set()
    history: list[int] = []
    errors: list[str] = []
    consecutive_known = 0
    early_stopped = False

    for _ in range(max_batches):
        if max_items is not None and len(collected) >= max_items:
            break
        cur_size = sizes[size_idx]
        if max_items is not None:
            cur_size = min(cur_size, max(1, max_items - len(collected)))
        history.append(cur_size)

        try:
            batch = fetch_batch_fn(offset, cur_size)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"batch_size={cur_size} offset={offset}: {type(exc).__name__}: {exc}")
            if size_idx + 1 < len(sizes):
                size_idx += 1
                continue
            break

        if not batch:
            if size_idx + 1 < len(sizes):
                size_idx += 1
                continue
            break

        for item in batch:
            cid = _extract_item_id(item)
            if cid and cid in seen_ids:
                continue
            if cid:
                seen_ids.add(cid)

            if known_ids and cid in known_ids:
                consecutive_known += 1
                if consecutive_known >= consecutive_known_stop:
                    early_stopped = True
                    break
            else:
                consecutive_known = 0
                collected.append(item)

            if max_items is not None and len(collected) >= max_items:
                break

        if early_stopped or (max_items is not None and len(collected) >= max_items):
            break

        offset += len(batch)
        if len(batch) < cur_size:
            if size_idx + 1 < len(sizes):
                size_idx += 1
            else:
                break

    return AdaptiveBatchResult(
        items=collected,
        batch_history=history,
        early_stopped=early_stopped,
        errors=errors,
    )


async def fetch_portals_concurrently(
    tasks: list[tuple[str, Any]],
    runner_fn: Callable[[Any], T],
    *,
    concurrency: int = 5,
    max_per_host: int = 1,
) -> list[T]:
    """Run ``runner_fn`` concurrently across portals bounded by global & per-host semaphores."""
    global_sem = asyncio.Semaphore(max(1, concurrency))
    host_sems: dict[str, asyncio.Semaphore] = {}
    per_host_cap = max(1, min(2, max_per_host))

    async def _run_one(host: str, payload: Any) -> T:
        hsem = host_sems.setdefault(host, asyncio.Semaphore(per_host_cap))
        async with global_sem:
            async with hsem:
                return await asyncio.to_thread(runner_fn, payload)

    return list(await asyncio.gather(*(_run_one(host, payload) for host, payload in tasks)))
