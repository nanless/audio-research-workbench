#!/usr/bin/env python3
"""对已暂存的一篇会议 PDF 做文本与视觉审计抽取，产物不再改动；这是它的命令行入口。"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from git_file_bytes import read_git_blob
from runtime_guard import require_external_runtime
from conference_extractor import (
    ConferenceExtractionError,
    DEFAULT_STAGING_SOURCE_DIR,
    MAX_DERIVED_BYTES, MAX_MANIFEST_BYTES, SAFE_JSON_NAME,
    _open_root, _read_regular_single_link, _safe_name, _stable_hash, _strict_json_object,
    parse_args,
    run_extraction,
    verify_extraction,
)
from conference_layout_extractor import (
    RECEIPT_ENHANCED_CONTRACT,
    run_extraction_enhanced,
    verify_extraction_enhanced,
)


def _normalize_extractor_profile(raw_value, source_label):
    normalized = str(raw_value or "").strip().lower()
    if normalized in ("enhanced", "v2"):
        return "enhanced"
    if normalized in ("legacy", "v1"):
        return "legacy"
    raise ConferenceExtractionError(
        f"unsupported {source_label}: {raw_value!r} (expected enhanced or legacy)"
    )


def _split_wrapper_flags(argv):
    extractor = None
    explicit_source_root = None
    remaining = []
    index = 0
    is_verify = "--verify" in argv
    while index < len(argv):
        arg = argv[index]
        if arg == "--extractor":
            if index + 1 >= len(argv):
                raise ConferenceExtractionError("missing value for --extractor (expected enhanced or legacy)")
            extractor = _normalize_extractor_profile(argv[index + 1], "--extractor value")
            index += 2
            continue
        if arg.startswith("--extractor="):
            extractor = _normalize_extractor_profile(arg.split("=", 1)[1], "--extractor value")
            index += 1
            continue
        if not is_verify and arg == "--source-root":
            if index + 1 >= len(argv):
                raise ConferenceExtractionError("missing value for --source-root")
            raw_root = argv[index + 1]
            if not Path(raw_root).is_absolute():
                raise ConferenceExtractionError("--source-root must be an absolute path")
            explicit_source_root = Path(raw_root)
            index += 2
            continue
        remaining.append(arg)
        index += 1
    return extractor, explicit_source_root, remaining


# ca3888a3 的五个固定 Git 对象只供 --verify。凭证不能提供路径或选择任意代码。
_PRE_AUTHOR_REGEX_SHA256 = "d8d413f0af932b31429c442f8023507c5486086cd604333415ab8cba801d04a4"
_PRE_AUTHOR_REGEX_BLOBS = {
    "conference_layout_extractor.py": "b545ecc86e3e93fe67ea198f080aeaafe7db98aa",
    "conference_extractor.py": "0ba8d459253d310e4d36faabed5642af1b83cf6e",
    "pdf_figure_table_extract.py": "d854208c8e4acec04cb6a5d7c1b9553a0aaad551",
    "pdf_author_extract.py": "6bcbd0d81499aba88620262736ac2e95462275db",
    "figure_crop_quality_gate.py": "edab770a5047ead5231fa42ed33e93a2805c7481",
}
_PRE_STDOUT_QUIET_SHA256 = "62cc122590dcba549b538542010601993a7eb18ec093c28e36454bc0142b2548"
_PRE_STDOUT_QUIET_BLOBS = {
    **_PRE_AUTHOR_REGEX_BLOBS,
    "pdf_author_extract.py": "735c553270d760773042a8f02c80ec05c9d8ee04",
}
_PINNED_ENHANCED_REPLAYS = {
    _PRE_AUTHOR_REGEX_SHA256: _PRE_AUTHOR_REGEX_BLOBS,
    _PRE_STDOUT_QUIET_SHA256: _PRE_STDOUT_QUIET_BLOBS,
}


def _read_routing_receipt(manifest_name, source_root):
    root = Path(source_root or DEFAULT_STAGING_SOURCE_DIR)
    fd = _open_root(root)
    try:
        name = _safe_name(manifest_name, SAFE_JSON_NAME, "manifest name")
        request = _strict_json_object(_read_regular_single_link(fd, name, MAX_MANIFEST_BYTES, "manifest"), "manifest")
        outputs = request.get("outputs")
        receipt_name = _safe_name(outputs.get("receiptFile") if isinstance(outputs, dict) else None,
                                  SAFE_JSON_NAME, "receipt name")
        raw = _read_regular_single_link(fd, receipt_name, MAX_DERIVED_BYTES, "receipt")
        return _strict_json_object(raw, "receipt")
    finally:
        os.close(fd)


def _verify_enhanced(name, receipt, *, source_root):
    root = Path(source_root or DEFAULT_STAGING_SOURCE_DIR)
    extractor = receipt.get("extractor")
    implementation = extractor.get("implementationSha256") if isinstance(extractor, dict) else None
    pinned_blobs = _PINNED_ENHANCED_REPLAYS.get(implementation)
    if pinned_blobs is None:
        return verify_extraction_enhanced(name, source_root=root)
    deps = extractor.get("dependencySha256s")
    if (receipt.get("contract") != RECEIPT_ENHANCED_CONTRACT or not isinstance(deps, dict)
            or deps.keys() != pinned_blobs.keys() or _stable_hash(deps) != implementation):
        raise ConferenceExtractionError("旧版增强提取器依赖摘要不匹配")
    scripts = Path(__file__).resolve().parent
    # 独立解释器避免复用当前进程已导入的新版作者提取器。旧版核验仍逐字节复算全部产物。
    with tempfile.TemporaryDirectory(prefix="conference-pinned-replay-") as tmp:
        pinned = Path(tmp).resolve(strict=True)
        try:
            for filename, oid in pinned_blobs.items():
                (pinned / filename).write_bytes(read_git_blob(scripts.parent, oid, deps[filename]))
        except ValueError as error:
            raise ConferenceExtractionError("旧版增强提取器 Git 证据缺失或不匹配") from error
        code = (
            "import json, sys\nfrom pathlib import Path\n"
            "sys.path[:0] = sys.argv[1:3]\n"
            "from conference_layout_extractor import verify_extraction_enhanced\n"
            "print(json.dumps(verify_extraction_enhanced(sys.argv[3], source_root=Path(sys.argv[4]))))"
        )
        result = subprocess.run([sys.executable, "-I", "-B", "-c", code, str(pinned), str(scripts), name, str(root)],
                                capture_output=True, text=True)
        if result.returncode:
            detail = result.stderr.strip().splitlines()[-1:] or [f"exit {result.returncode}"]
            raise ConferenceExtractionError(f"旧版增强提取器逐字节重放失败，{detail[0][:400]}")
        return json.loads(result.stdout)


def _resolve_extractor_profile(explicit_extractor, mode, receipt):
    if explicit_extractor is not None:
        return explicit_extractor
    if mode == "verify":
        return "enhanced" if receipt.get("contract") == RECEIPT_ENHANCED_CONTRACT else "legacy"
    profile_env = os.environ.get("PD_CONFERENCE_EXTRACTOR_PROFILE", "").strip().lower()
    if profile_env:
        if profile_env not in ("enhanced", "legacy"):
            raise ConferenceExtractionError(
                f"unsupported PD_CONFERENCE_EXTRACTOR_PROFILE: {profile_env!r} (expected enhanced or legacy)"
            )
        return profile_env
    legacy_env = os.environ.get("PD_CONFERENCE_EXTRACTOR_VERSION", "").strip().lower()
    if legacy_env:
        return _normalize_extractor_profile(legacy_env, "PD_CONFERENCE_EXTRACTOR_VERSION")
    return "enhanced"


def main(argv=None):
    # 先挡掉沙箱内的直接调用，连命令行参数都还没解析。下面那次按模式区分的
    # 检查保留直接入口的角色要求，同时允许已经过角色校验的流程做固定版本只读重放。
    require_external_runtime("conference-extraction-replay")
    explicit_extractor, explicit_source_root, remaining = _split_wrapper_flags(list(sys.argv[1:] if argv is None else argv))
    mode, manifest_name, source_root = parse_args(remaining)
    if explicit_source_root is not None:
        source_root = explicit_source_root
    # 校验模式也用作已过角色校验的 Node 生产流程内部的固定版本只读重放。
    # apply 和 dry-run 的直接角色要求不变；新会议 npm 包装层显式启用会议模式并核 daily，
    # 旧历史调用仍受自己的角色检查，不能从注释推导跨角色权限。
    require_external_runtime(
        "conference-extract.py" if mode != "verify" else "conference-extraction-replay"
    )
    receipt = _read_routing_receipt(manifest_name, source_root) if mode == "verify" else None
    extractor_profile = _resolve_extractor_profile(explicit_extractor, mode, receipt)
    if extractor_profile == "enhanced":
        result = (_verify_enhanced(manifest_name, receipt, source_root=source_root)
                  if mode == "verify"
                  else run_extraction_enhanced(manifest_name, apply=mode == "apply", source_root=source_root))
    else:
        result = (verify_extraction(manifest_name, source_root=source_root)
                  if mode == "verify"
                  else run_extraction(manifest_name, apply=mode == "apply", source_root=source_root))
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    return result


if __name__ == "__main__":
    try:
        main()
    except ConferenceExtractionError as exc:
        print(f"[conference-extract] {exc}", file=sys.stderr)
        raise SystemExit(1)
