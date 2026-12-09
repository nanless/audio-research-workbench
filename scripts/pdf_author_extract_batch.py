#!/usr/bin/env python3
"""Bounded parallel batch runner for deterministic PDF page-1 author extraction.

Imports the exact unchanged pdf_author_extract module inside isolated worker
processes so every extracted result is byte-for-byte identical to single-file
pdf_author_extract.py invocations. Accepts a bounded JSON batch on stdin and
never performs network or model requests.
"""

from __future__ import annotations

from concurrent.futures import ProcessPoolExecutor
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import re
import sys

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from pdf_author_extract import (  # noqa: E402
    CONTRACT_V1,
    CONTRACT_V2,
    CONTRACT_V3,
    extract_pdf_page1_authors,
    read_pdf_file,
)
from runtime_guard import require_external_runtime  # noqa: E402

_SHA_RE = re.compile(r"^[a-f0-9]{64}$")
_MAX_STDIN_BYTES = 32 * 1024 * 1024
_MAX_TASKS = 10000
_MAX_WORKERS_HARD = 10
_CONTRACT_ALIASES = {
    CONTRACT_V1: CONTRACT_V1,
    "v1": CONTRACT_V1,
    CONTRACT_V2: CONTRACT_V2,
    "v2": CONTRACT_V2,
    CONTRACT_V3: CONTRACT_V3,
    "v3": CONTRACT_V3,
}


def _normalize_contract(value: str | None) -> str:
    if value is None or value == "":
        return CONTRACT_V2
    if not isinstance(value, str) or value not in _CONTRACT_ALIASES:
        raise ValueError(f"Unsupported PDF page-1 author contract: {value}")
    return _CONTRACT_ALIASES[value]


def _extract_one(index: int, pdf_path_str: str, expected_sha: str | None, contract: str) -> dict:
    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    pdf_bytes = read_pdf_file(Path(pdf_path_str))
    pdf_sha = hashlib.sha256(pdf_bytes).hexdigest()
    if expected_sha is not None and pdf_sha != expected_sha:
        raise ValueError(f"pdf_sha256_mismatch:{index}")
    # Mirror reader-author-parser.js extractPdfPage1AuthorsSync synthetic <256B guard.
    if len(pdf_bytes) < 256:
        result = None
    else:
        result = extract_pdf_page1_authors(pdf_bytes, contract=contract)
    return {
        "index": index,
        "pdfSha256": pdf_sha,
        "contract": contract,
        "result": result,
    }


def _extract_chunk(chunk: list[tuple[int, str, str | None, str]]) -> list[dict]:
    return [_extract_one(index, pdf_path, expected_sha, contract) for index, pdf_path, expected_sha, contract in chunk]


def _parse_request(raw: bytes) -> tuple[list[tuple[int, str, str | None, str]], int]:
    if not raw or len(raw) > _MAX_STDIN_BYTES:
        raise ValueError("batch_stdin_size_invalid")
    payload = json.loads(raw.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("batch_payload_must_be_object")
    unknown_top = set(payload) - {"tasks", "contract", "maxWorkers"}
    if unknown_top or "tasks" not in payload:
        raise ValueError("unexpected_batch_request_fields")
    default_contract = _normalize_contract(payload.get("contract"))
    default_cap = min(_MAX_WORKERS_HARD, max(1, os.cpu_count() or 4))
    max_workers = payload.get("maxWorkers", default_cap)
    if type(max_workers) is not int or not (1 <= max_workers <= _MAX_WORKERS_HARD):
        raise ValueError("invalid_max_workers")
    raw_tasks = payload["tasks"]
    if not isinstance(raw_tasks, list) or not (1 <= len(raw_tasks) <= _MAX_TASKS):
        raise ValueError("invalid_batch_tasks")
    normalized: list[tuple[int, str, str | None, str]] = []
    for index, task in enumerate(raw_tasks):
        if not isinstance(task, dict):
            raise ValueError(f"invalid_batch_task_{index}")
        unknown_task = set(task) - {"pdfPath", "expectedPdfSha256", "contract"}
        if unknown_task or "pdfPath" not in task:
            raise ValueError(f"invalid_batch_task_{index}")
        pdf_path = task["pdfPath"]
        if not isinstance(pdf_path, str) or "\x00" in pdf_path or not os.path.isabs(pdf_path):
            raise ValueError(f"invalid_batch_pdf_path_{index}")
        expected_sha = task.get("expectedPdfSha256")
        if expected_sha is not None and (not isinstance(expected_sha, str) or not _SHA_RE.fullmatch(expected_sha)):
            raise ValueError(f"invalid_batch_pdf_sha_{index}")
        contract = _normalize_contract(task.get("contract", default_contract))
        normalized.append((index, pdf_path, expected_sha, contract))
    workers = min(default_cap, max_workers, len(normalized))
    return normalized, workers


def run_batch(tasks: list[tuple[int, str, str | None, str]], workers: int) -> list[dict]:
    if workers <= 1 or len(tasks) <= 2:
        results = _extract_chunk(tasks)
    else:
        chunks: list[list[tuple[int, str, str | None, str]]] = [[] for _ in range(workers)]
        for pos, entry in enumerate(tasks):
            chunks[pos % workers].append(entry)
        non_empty = [chunk for chunk in chunks if chunk]
        mp_context = multiprocessing.get_context("spawn")
        with ProcessPoolExecutor(max_workers=len(non_empty), mp_context=mp_context) as pool:
            futures = [pool.submit(_extract_chunk, chunk) for chunk in non_empty]
            gathered = [item for future in futures for item in future.result()]
        gathered.sort(key=lambda item: item["index"])
        results = gathered
    if len(results) != len(tasks) or any(item.get("index") != idx for idx, item in enumerate(results)):
        raise ValueError("batch_results_incomplete")
    return results


def main() -> None:
    require_external_runtime(Path(__file__).name)
    try:
        raw = sys.stdin.buffer.read(_MAX_STDIN_BYTES + 1)
        tasks, workers = _parse_request(raw)
        results = run_batch(tasks, workers)
        sys.stdout.write(json.dumps({"results": results}, ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        sys.stderr.write(str(error)[:2000] + "\n")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
