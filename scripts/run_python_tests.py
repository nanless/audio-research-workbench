#!/usr/bin/env python3
"""Stdlib-only parallel Python unittest runner with per-module process isolation.

Each discovered or explicitly specified test module executes in its own fresh
`python -m unittest <module>` subprocess so tests never leak `sys.modules`,
environment variables, or monkeypatches across modules.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import fnmatch
import math
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable


RAN_RE = re.compile(r"^Ran\s+(\d+)\s+tests?\s+in\s+([0-9.]+)s", re.MULTILINE)
SKIPPED_RE = re.compile(r"skipped=(\d+)")
DEFAULT_TIMEOUT_SECONDS = 480.0
# Modules with tight wall-clock (<0.1s–1.0s) ReDoS/perf assertions or tight
# subprocess kill-timing assertions run in a small serial tail bucket so
# parallel worker CPU contention never causes timing flakes.
SERIAL_TIMING_MODULES = frozenset({
    "test_markdown_hugo_gate_katex",
    "test_publish_node_replay_worker",
    "test_reader_author_source_replay",
    "test_wave14_1_arxiv_tex_extract",
    "test_wave4_publish_regressions",
})
ISOLATED_TEST_STRIP_PREFIXES = (
    "PAPER_ANALYZER_",
    "PAPER_DIGEST_",
    "WECHAT_",
    "FEISHU_",
    "XIAOHONGSHU_",
)
ISOLATED_TEST_STRIP_KEYS = frozenset({
    "PD_LLM_USAGE_SHARD_BY_DATE",
    "KIMI_API_KEY",
    "MIMO_API_KEY",
    "DEEPSEEK_API_KEY",
})
ISOLATED_TEST_PLACEHOLDER_ENV = {
    "PAPER_ANALYZER_ENDPOINT": "https://example.invalid/v1",
    "PAPER_ANALYZER_API_KEY": "test-placeholder-not-a-secret",
    "PAPER_ANALYZER_MODEL": "muse-spark-1.3-contributor",
    "PAPER_ANALYZER_SECONDARY_ENDPOINT": "https://example.invalid/v1",
    "PAPER_ANALYZER_SECONDARY_API_KEY": "test-secondary-placeholder-not-a-secret",
    "PAPER_ANALYZER_SECONDARY_MODEL": "muse-spark-1.3-contributor",
}


@dataclass(frozen=True)
class ModuleTarget:
    module: str
    suite_dir: str | None
    display: str


@dataclass(frozen=True)
class ModuleResult:
    target: ModuleTarget
    returncode: int | None
    signal_num: int | None
    timed_out: bool
    elapsed_seconds: float
    tests_run: int
    tests_skipped: int
    stdout: str
    stderr: str
    error_message: str | None = None

    @property
    def ok(self) -> bool:
        return not self.timed_out and self.error_message is None and self.returncode == 0


def default_worker_count() -> int:
    raw = os.environ.get("PD_PYTHON_TEST_WORKERS", "").strip()
    if raw:
        try:
            parsed = int(raw)
        except ValueError as exc:
            raise ValueError(f"PD_PYTHON_TEST_WORKERS 必须是正整数，实际: {raw!r}") from exc
        if parsed < 1 or parsed > 32:
            raise ValueError(f"PD_PYTHON_TEST_WORKERS 必须在 1..32 之间，实际: {parsed}")
        return parsed
    return min(6, max(2, os.cpu_count() or 2))


def default_timeout_seconds() -> float:
    raw = os.environ.get("PD_PYTHON_TEST_TIMEOUT", "").strip()
    if raw:
        try:
            parsed = float(raw)
        except ValueError as exc:
            raise ValueError(f"PD_PYTHON_TEST_TIMEOUT 必须是有限正数，实际: {raw!r}") from exc
        if not math.isfinite(parsed) or parsed <= 0:
            raise ValueError(f"PD_PYTHON_TEST_TIMEOUT 必须是有限正数，实际: {raw!r}")
        return parsed
    return DEFAULT_TIMEOUT_SECONDS


def _allowed_os_symlink_ancestors() -> set[Path]:
    allowed: set[Path] = set()
    candidates = [Path(tempfile.gettempdir()), Path("/tmp")]
    cwd_env = os.environ.get("PWD")
    if cwd_env:
        candidates.append(Path(cwd_env))
    for base in candidates:
        for anc in (base, *base.parents):
            if anc != anc.parent and anc.is_symlink():
                allowed.add(anc)
    return allowed


def _reject_symlink_before_resolve(raw_path: Path, message: str) -> None:
    if raw_path.is_symlink():
        raise FileNotFoundError(message)
    if raw_path.is_absolute():
        allowed_ancestors = _allowed_os_symlink_ancestors()
        for anc in raw_path.parents:
            if anc == anc.parent:
                break
            if anc.is_symlink() and anc not in allowed_ancestors:
                raise FileNotFoundError(message)
    else:
        for anc in raw_path.parents:
            if not anc.parts or anc == Path("."):
                break
            if anc.is_symlink():
                raise FileNotFoundError(message)


def discover_modules(directory: str | Path, pattern: str) -> list[ModuleTarget]:
    raw_dir = Path(directory)
    _reject_symlink_before_resolve(raw_dir, f"测试目录不存在或不是普通目录: {directory}")
    base = raw_dir.resolve()
    if not base.is_dir():
        raise FileNotFoundError(f"测试目录不存在或不是普通目录: {directory}")

    found: list[ModuleTarget] = []

    def walk(current: Path, package_parts: tuple[str, ...]) -> None:
        entries = sorted(current.iterdir(), key=lambda p: p.name)
        for entry in entries:
            if entry.is_symlink():
                continue
            if entry.name in {"__pycache__", ".pytest_cache"} or entry.name.startswith("."):
                continue
            if entry.is_dir():
                if (entry / "__init__.py").is_file() and not (entry / "__init__.py").is_symlink():
                    walk(entry, (*package_parts, entry.name))
                continue
            if not entry.is_file() or entry.suffix != ".py":
                continue
            if not fnmatch.fnmatch(entry.name, pattern):
                continue
            mod_name = ".".join((*package_parts, entry.stem))
            rel_display = str(Path(directory) / entry.relative_to(base))
            found.append(ModuleTarget(module=mod_name, suite_dir=str(base), display=rel_display))

    walk(base, ())
    return found


def dedupe_targets(targets: Iterable[ModuleTarget]) -> list[ModuleTarget]:
    deduped: list[ModuleTarget] = []
    seen: set[tuple[str, str | None]] = set()
    for target in targets:
        key = (target.module, target.suite_dir)
        if key not in seen:
            seen.add(key)
            deduped.append(target)
    return deduped


def resolve_explicit_targets(targets: Iterable[str], suite_dir: str | None) -> list[ModuleTarget]:
    resolved_suite: str | None = None
    if suite_dir:
        raw_suite = Path(suite_dir)
        _reject_symlink_before_resolve(raw_suite, f"测试套件目录不存在或不是普通目录: {suite_dir}")
        suite_path = raw_suite.resolve()
        if not suite_path.is_dir():
            raise FileNotFoundError(f"测试套件目录不存在或不是普通目录: {suite_dir}")
        resolved_suite = str(suite_path)
    result: list[ModuleTarget] = []
    seen: set[tuple[str, str | None]] = set()
    for raw in targets:
        item = raw.strip()
        if not item:
            raise ValueError("测试目标不能为空")
        if item.endswith(".py") or "/" in item or os.sep in item:
            raw_file = Path(item)
            _reject_symlink_before_resolve(raw_file, f"测试文件不存在或不是普通文件: {item}")
            file_path = raw_file.resolve()
            if not file_path.is_file():
                raise FileNotFoundError(f"测试文件不存在或不是普通文件: {item}")
            parent = str(file_path.parent)
            mod_name = file_path.stem
            key = (mod_name, parent)
            if key not in seen:
                seen.add(key)
                result.append(ModuleTarget(module=mod_name, suite_dir=parent, display=item))
        else:
            key = (item, resolved_suite)
            if key not in seen:
                seen.add(key)
                result.append(ModuleTarget(module=item, suite_dir=resolved_suite, display=item))
    return result


def parse_unittest_counts(stderr: str) -> tuple[int, int]:
    ran_matches = RAN_RE.findall(stderr or "")
    tests_run = sum(int(count) for count, _ in ran_matches)
    skipped = 0
    for line in (stderr or "").splitlines():
        if line.startswith(("OK", "FAILED")):
            match = SKIPPED_RE.search(line)
            if match:
                skipped += int(match.group(1))
    return tests_run, skipped


def _decode_stream(value: str | bytes | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value


def _build_isolated_child_env(project_root: Path, target_suite_dir: str | None) -> dict[str, str]:
    env: dict[str, str] = {}
    for key, value in os.environ.items():
        if key in ISOLATED_TEST_STRIP_KEYS:
            continue
        if any(key.startswith(prefix) for prefix in ISOLATED_TEST_STRIP_PREFIXES):
            continue
        env[key] = value
    env.update(ISOLATED_TEST_PLACEHOLDER_ENV)
    env["PD_TEST_ISOLATE_ENV"] = "1"
    env["PD_TEST_ISOLATE_ENV_FILE"] = str(project_root / ".env")
    env.setdefault("VERIFY_PROJECT_DISABLE_FILE_LOGS", "1")

    if target_suite_dir:
        existing_py = env.get("PYTHONPATH", "")
        parts = [p for p in existing_py.split(os.pathsep) if p]
        if target_suite_dir not in parts:
            parts.insert(0, target_suite_dir)
        env["PYTHONPATH"] = os.pathsep.join(parts)
    return env


def _run_module_task(task: tuple[ModuleTarget, str, float, bool]) -> ModuleResult:
    target, cwd, timeout_seconds, verbose = task
    project_root = Path(__file__).resolve().parent.parent
    env = _build_isolated_child_env(project_root, target.suite_dir)

    cmd = [sys.executable, "-m", "unittest"]
    if verbose:
        cmd.append("-v")
    cmd.append(target.module)

    started = time.monotonic()
    try:
        completed = subprocess.run(
            cmd,
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_seconds,
            check=False,
        )
        elapsed = time.monotonic() - started
        stdout = completed.stdout or ""
        stderr = completed.stderr or ""
        tests_run, tests_skipped = parse_unittest_counts(stderr)
        sig_num = -completed.returncode if completed.returncode < 0 else None
        return ModuleResult(
            target=target,
            returncode=completed.returncode,
            signal_num=sig_num,
            timed_out=False,
            elapsed_seconds=elapsed,
            tests_run=tests_run,
            tests_skipped=tests_skipped,
            stdout=stdout,
            stderr=stderr,
        )
    except subprocess.TimeoutExpired as exc:
        elapsed = time.monotonic() - started
        stdout = _decode_stream(exc.stdout)
        stderr = _decode_stream(exc.stderr)
        tests_run, tests_skipped = parse_unittest_counts(stderr)
        return ModuleResult(
            target=target,
            returncode=None,
            signal_num=None,
            timed_out=True,
            elapsed_seconds=elapsed,
            tests_run=tests_run,
            tests_skipped=tests_skipped,
            stdout=stdout,
            stderr=stderr,
            error_message=f"timed out after {timeout_seconds:.1f}s",
        )
    except Exception as exc:  # pragma: no cover - defensive spawn failure path
        elapsed = time.monotonic() - started
        return ModuleResult(
            target=target,
            returncode=None,
            signal_num=None,
            timed_out=False,
            elapsed_seconds=elapsed,
            tests_run=0,
            tests_skipped=0,
            stdout="",
            stderr="",
            error_message=f"{type(exc).__name__}: {exc}",
        )


def _format_failure_reason(result: ModuleResult) -> str:
    if result.timed_out:
        return result.error_message or "timed out"
    if result.error_message:
        return result.error_message
    if result.signal_num is not None:
        try:
            sig_name = signal.Signals(result.signal_num).name
        except ValueError:
            sig_name = f"SIG{result.signal_num}"
        return f"signal {sig_name} ({result.signal_num})"
    return f"exit {result.returncode}"


def run_modules(
    targets: list[ModuleTarget],
    *,
    workers: int,
    timeout_seconds: float,
    cwd: str | None = None,
    verbose: bool = False,
) -> tuple[list[ModuleResult], float]:
    unique_targets = dedupe_targets(targets)
    run_cwd = cwd or os.getcwd()
    effective_workers = max(1, min(workers, len(unique_targets))) if unique_targets else 1
    started = time.monotonic()
    if effective_workers == 1 or len(unique_targets) <= 1:
        tasks = [(target, run_cwd, timeout_seconds, verbose) for target in unique_targets]
        results = [_run_module_task(task) for task in tasks]
    else:
        parallel_targets = [t for t in unique_targets if t.module.split(".")[-1] not in SERIAL_TIMING_MODULES]
        serial_targets = [t for t in unique_targets if t.module.split(".")[-1] in SERIAL_TIMING_MODULES]
        results_by_key: dict[tuple[str, str | None], ModuleResult] = {}
        if parallel_targets:
            pool_workers = max(1, min(effective_workers, len(parallel_targets)))
            parallel_tasks = [(t, run_cwd, timeout_seconds, verbose) for t in parallel_targets]
            with concurrent.futures.ThreadPoolExecutor(max_workers=pool_workers) as executor:
                for res in executor.map(_run_module_task, parallel_tasks):
                    results_by_key[(res.target.module, res.target.suite_dir)] = res
        for target in serial_targets:
            res = _run_module_task((target, run_cwd, timeout_seconds, verbose))
            results_by_key[(res.target.module, res.target.suite_dir)] = res
        results = [results_by_key[(t.module, t.suite_dir)] for t in unique_targets]
    total_elapsed = time.monotonic() - started
    return results, total_elapsed


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="run_python_tests.py",
        description="Run Python unittest modules in parallel isolated subprocesses.",
    )
    parser.add_argument(
        "targets",
        nargs="*",
        help="Explicit Python test file paths or unittest module names.",
    )
    parser.add_argument(
        "--discover",
        nargs=2,
        metavar=("DIR", "PATTERN"),
        action="append",
        default=[],
        help="Discover test modules matching PATTERN inside DIR (repeatable).",
    )
    parser.add_argument(
        "--suite-dir",
        default=None,
        help="Optional directory prepended to PYTHONPATH for module-name targets.",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=None,
        help="Number of parallel unittest subprocess workers (default: min(6, max(2, cpu_count))).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=None,
        help="Per-module timeout in seconds (default: 300).",
    )
    parser.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Show per-module timings and verbose unittest output.",
    )
    args = parser.parse_args(argv)
    if args.workers is not None and (args.workers < 1 or args.workers > 32):
        parser.error("--workers 必须在 1..32 之间")
    if args.timeout is not None and (not math.isfinite(args.timeout) or args.timeout <= 0):
        parser.error("--timeout 必须是有限正数")
    if not args.targets and not args.discover:
        parser.error("必须提供至少一个测试目标或 --discover DIR PATTERN")
    return args


def main(argv: list[str] | None = None) -> int:
    sandbox = os.environ.get("CODEX_SANDBOX", "").strip()
    if sandbox:
        print(
            f"[run_python_tests] 必须在沙箱外运行（检测到 CODEX_SANDBOX={sandbox}）。",
            file=sys.stderr,
        )
        return 1

    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        workers = args.workers if args.workers is not None else default_worker_count()
        timeout_seconds = args.timeout if args.timeout is not None else default_timeout_seconds()
        targets: list[ModuleTarget] = []
        for directory, pattern in args.discover:
            targets.extend(discover_modules(directory, pattern))
        if args.targets:
            targets.extend(resolve_explicit_targets(args.targets, args.suite_dir))
        targets = dedupe_targets(targets)
    except (ValueError, FileNotFoundError) as exc:
        print(f"[run_python_tests] {exc}", file=sys.stderr)
        return 2

    if not targets:
        print("[run_python_tests] 未发现任何匹配的 Python 测试模块。", file=sys.stderr)
        return 1

    effective_workers = min(workers, len(targets))
    results, elapsed = run_modules(
        targets,
        workers=effective_workers,
        timeout_seconds=timeout_seconds,
        verbose=args.verbose,
    )

    total_tests = sum(r.tests_run for r in results)
    total_skipped = sum(r.tests_skipped for r in results)
    failed = [r for r in results if not r.ok]

    if args.verbose:
        for res in results:
            status = "OK" if res.ok else f"FAIL ({_format_failure_reason(res)})"
            print(
                f"  [{status}] {res.target.display}: {res.tests_run} tests in {res.elapsed_seconds:.2f}s",
                file=sys.stderr,
            )

    for res in failed:
        reason = _format_failure_reason(res)
        print(
            f"\n=== FAIL: {res.target.display} ({reason}, {res.elapsed_seconds:.2f}s) ===",
            file=sys.stderr,
        )
        if res.stdout.strip():
            print("--- stdout ---", file=sys.stderr)
            print(res.stdout.rstrip(), file=sys.stderr)
        if res.stderr.strip():
            print("--- stderr ---", file=sys.stderr)
            print(res.stderr.rstrip(), file=sys.stderr)

    skipped_note = f" (skipped={total_skipped})" if total_skipped else ""
    if failed:
        summary_failed = ", ".join(f"{r.target.module}: {_format_failure_reason(r)}" for r in failed[:10])
        more = f" ... (+{len(failed) - 10} more)" if len(failed) > 10 else ""
        print(
            f"[run_python_tests] {len(results)} modules, {total_tests} tests{skipped_note}, "
            f"{len(failed)} failed ({summary_failed}{more}) in {elapsed:.2f}s (workers={effective_workers}) — FAILED",
            file=sys.stderr,
        )
        return 1

    print(
        f"[run_python_tests] {len(results)} modules, {total_tests} tests{skipped_note} "
        f"in {elapsed:.2f}s (workers={effective_workers}) — OK",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
