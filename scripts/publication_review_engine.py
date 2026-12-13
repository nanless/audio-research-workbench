#!/usr/bin/env python3
"""Shared read-only publication review engine primitives for Daily / Conference / History.

Consolidates:
- Transient SSL/EOF network retry wrapper for page-level reviews
- Read-only SHA-256 integrity verification (asserting zero byte mutation during review)
- Two-phase paper -> aggregate concurrent orchestration with contextvars propagation
"""

from __future__ import annotations

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('publication_review_engine.py')
    raise SystemExit('此模块只供博客只读审查脚本导入。')

import contextvars
import hashlib
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TRANSIENT_REVIEW_SSL_MARKERS = (
    '<urlopen error [SSL: UNEXPECTED_EOF_WHILE_READING]',
    'UNEXPECTED_EOF_WHILE_READING',
    'Remote end closed connection without response',
)


def is_transient_review_network_error(error):
    """Return True if an exception message matches transient SSL/EOF disconnect patterns."""
    message = str(error or '')
    return any(marker in message for marker in TRANSIENT_REVIEW_SSL_MARKERS)


def run_with_transient_network_retry(
    fn,
    *,
    retry_exc_types=(Exception,),
    delays=(45, 60),
    is_transient_fn=is_transient_review_network_error,
    on_retry=None,
    sleep_fn=time.sleep,
):
    """Execute `fn()` with bounded sleep-and-retry only on confirmed transient network errors."""
    schedule = list(delays) + [None]
    for delay in schedule:
        try:
            return fn()
        except retry_exc_types as exc:
            if delay is None or not is_transient_fn(exc):
                raise
            if callable(on_retry):
                on_retry(delay, exc)
            sleep_fn(delay)


def verify_readonly_file_hashes(expected_sha_by_path, *, error_cls=RuntimeError):
    """Verify every reviewed file retains its exact pre-review SHA-256 digest."""
    for file_path, expected_sha in expected_sha_by_path.items():
        path = Path(file_path)
        if not path.is_file():
            raise error_cls(f'只读审查期间文件消失: {path}')
        actual_sha = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual_sha != expected_sha:
            raise error_cls(f'只读审查期间文件字节发生变化: {path}')
    return True


def run_two_phase_review(
    items,
    is_aggregate_fn,
    review_fn,
    *,
    workers=1,
    executor_fn=None,
    error_cls=RuntimeError,
):
    """Review non-aggregate (paper) pages BEFORE aggregate pages, restoring original item order.

    Propagates `contextvars.copy_context()` to worker threads so shared ContextVars
    (e.g., review image cache & usage scope) remain visible across concurrent workers.
    """
    indexed_non_agg = []
    indexed_agg = []
    for index, item in enumerate(items):
        if is_aggregate_fn(item):
            indexed_agg.append((index, item))
        else:
            indexed_non_agg.append((index, item))

    indexed_results = {}
    max_workers = max(1, int(workers or 1))
    for phase_pairs in (indexed_non_agg, indexed_agg):
        if not phase_pairs:
            continue
        phase_items = [item for _, item in phase_pairs]
        if callable(executor_fn):
            phase_results = list(executor_fn(phase_items, review_fn, max_workers))
        elif max_workers == 1 or len(phase_items) <= 1:
            phase_results = [review_fn(item) for item in phase_items]
        else:
            with ThreadPoolExecutor(max_workers=min(max_workers, len(phase_items))) as pool:
                futures = [pool.submit(contextvars.copy_context().run, review_fn, item) for item in phase_items]
                phase_results = [future.result() for future in futures]
        if len(phase_results) != len(phase_items):
            raise error_cls(
                f'逐页审查返回集合不完整（期望 {len(phase_items)} 项，实际 {len(phase_results)} 项）'
            )
        for (index, _), result in zip(phase_pairs, phase_results):
            indexed_results[index] = result

    return [indexed_results[index] for index in range(len(items))]


__all__ = [
    'TRANSIENT_REVIEW_SSL_MARKERS',
    'is_transient_review_network_error',
    'run_with_transient_network_retry',
    'verify_readonly_file_hashes',
    'run_two_phase_review',
]
