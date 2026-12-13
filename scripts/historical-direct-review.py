#!/usr/bin/env python3
"""检查单批历史页面的正文及图片，保留进度以便失败后继续。"""

import argparse
import concurrent.futures
import errno
import hashlib
import http.client
import inspect
import json
import os
import re
import secrets
import shutil
import ssl
import stat
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
from pathlib import Path

from blog_entry_loader import load_publish_to_blog
from runtime_guard import require_external_runtime
import publish_common
from publish_common import (classify_review_failure,
                            unchanged_content_rejection_blocks_retry,
                            interpret_readonly_text_unit,
                            run_bounded_llm_tasks)

from protocol_codec import declared_schema, has_valid_header, is_current_header, record_header
from publication_activation import read as read_publication_file, write as write_publication_file

CONTRACT = 'historical-direct-semantic-review'
CHECKPOINT_CONTRACT = CONTRACT + '-checkpoint'
PROTOCOL_CONTRACT = CONTRACT + '-protocol'
REQUEST_CONTRACT = CONTRACT + '-request'
PROGRESS_CONTRACT = CONTRACT + '-progress'
CACHE_PROOFS_CONTRACT = CONTRACT + '-cache-proofs'
MAX_HISTORY_REVIEW_CONCURRENCY = 32
TRANSIENT_SSL_RETRY_MAX_ATTEMPTS = 3
TRANSIENT_SSL_RETRY_BASE_DELAY = 0.5
_TRANSIENT_SSL_EOF_RE = re.compile(
    r'eof occurred in violation of protocol|ssleoferror|unexpected eof while reading'
    r'|connection reset by peer|remotedisconnected|broken pipe',
    re.IGNORECASE,
)
SHA_RE = re.compile(r'^[a-f0-9]{64}$')


def current_header(family):
    return record_header(family, family)


def saved_header(value, family):
    if not has_valid_header(value, family):
        raise ValueError(f'页面内容审查格式不受支持：{family}')
    return record_header(value['contract'], family, value.get('schemaFingerprint'))


def stable(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':')).encode()).hexdigest()


def _lstat_or_none(path):
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None


def _assert_no_symlink_components(root, target_path, label, *, must_exist=False, expect_file=True):
    """逐段使用 lstat 校验 root 到 target_path 的每一级路径，拒绝任何符号链接（含悬空符号链接）和越界路径。"""
    root_path = Path(root)
    target = Path(target_path)
    try:
        rel = target.relative_to(root_path)
    except ValueError as exc:
        raise ValueError(f'{label} 超出允许目录：{target_path}') from exc
    if not rel.parts or any(part in ('', '.', '..') for part in rel.parts):
        raise ValueError(f'{label} 路径非法：{target_path}')
    root_st = _lstat_or_none(root_path)
    if root_st is None:
        if must_exist:
            raise ValueError(f'{label} 根目录不存在：{root_path}')
        return target, None
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise ValueError(f'{label} 根目录不允许符号链接或非目录：{root_path}')
    cursor = root_path
    last_idx = len(rel.parts) - 1
    st = None
    for idx, part in enumerate(rel.parts):
        cursor = cursor / part
        st = _lstat_or_none(cursor)
        if st is None:
            if must_exist:
                raise ValueError(f'{label} 不存在：{cursor}')
            return cursor, None
        if stat.S_ISLNK(st.st_mode):
            raise ValueError(f'{label} 不允许符号链接：{cursor}')
        if idx < last_idx:
            if not stat.S_ISDIR(st.st_mode):
                raise ValueError(f'{label} 中间路径不是目录：{cursor}')
        elif expect_file:
            if not stat.S_ISREG(st.st_mode):
                raise ValueError(f'{label} 不是普通文件：{cursor}')
            if st.st_nlink != 1:
                raise ValueError(f'{label} 不允许硬链接：{cursor}')
        else:
            if not stat.S_ISDIR(st.st_mode):
                raise ValueError(f'{label} 不是目录：{cursor}')
    return cursor, st


def _probe_safe_checkpoint_file(root, candidate, label):
    """严格探测检查点文件：若任意路径段（含分片目录）或文件本身为符号链接（含悬空符号链接）或非常规文件则立即失败关闭。"""
    _, st = _assert_no_symlink_components(root, candidate, label, must_exist=False, expect_file=True)
    return st is not None


def _read_regular_bytes_nofollow(path, label, *, root=None):
    """以 O_NOFOLLOW 打开普通文件并校验 fstat(S_ISREG, st_nlink==1)，防止符号链接绕过。"""
    target = Path(path)
    if root is not None:
        _assert_no_symlink_components(root, target, label, must_exist=True, expect_file=True)
    st_before = _lstat_or_none(target)
    if st_before is None:
        raise ValueError(f'{label} 不存在：{target}')
    if stat.S_ISLNK(st_before.st_mode):
        raise ValueError(f'{label} 不允许符号链接：{target}')
    if not stat.S_ISREG(st_before.st_mode):
        raise ValueError(f'{label} 不是普通文件：{target}')
    if st_before.st_nlink != 1:
        raise ValueError(f'{label} 不允许硬链接：{target}')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(target, flags)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EMLINK):
            raise ValueError(f'{label} 不允许符号链接：{target}') from exc
        raise
    try:
        st_open = os.fstat(fd)
        if not stat.S_ISREG(st_open.st_mode):
            raise ValueError(f'{label} 不是普通文件：{target}')
        if st_open.st_nlink != 1:
            raise ValueError(f'{label} 不允许硬链接：{target}')
        if (st_open.st_dev, st_open.st_ino) != (st_before.st_dev, st_before.st_ino):
            raise ValueError(f'{label} 在读取期间文件身份发生变化：{target}')
        chunks = []
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                break
            chunks.append(chunk)
        st_after = os.fstat(fd)
        if (st_after.st_dev, st_after.st_ino) != (st_open.st_dev, st_open.st_ino) or st_after.st_nlink != 1:
            raise ValueError(f'{label} 在读取期间发生变化：{target}')
        return b''.join(chunks)
    finally:
        os.close(fd)


def _read_regular_json_nofollow(path, label, *, root=None):
    raw = _read_regular_bytes_nofollow(path, label, root=root)
    value = json.loads(raw.decode('utf-8'))
    if not isinstance(value, dict):
        raise ValueError(f'JSON 文件的顶层必须是对象： {path}')
    return value


def read_json(path):
    return _read_regular_json_nofollow(path, f'JSON 文件 {path}')


def _ensure_safe_parent_dir(target, *, dir_mode=0o700, safe_root=None):
    """逐段创建/校验写入目标的父目录，拒绝任何符号链接（含悬空符号链接）或非目录。"""
    parent = target.parent
    if safe_root is not None:
        root_path = Path(safe_root)
        try:
            rel_parent = parent.relative_to(root_path)
        except ValueError as exc:
            raise ValueError(f'写入目标超出允许根目录：{target}') from exc
        root_st = _lstat_or_none(root_path)
        if root_st is None:
            root_path.mkdir(parents=True, exist_ok=True, mode=dir_mode)
            root_st = _lstat_or_none(root_path)
        if root_st is None or stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
            raise ValueError(f'写入根目录不允许符号链接或非目录：{root_path}')
        cursor = root_path
        for part in rel_parent.parts:
            if part in ('', '.', '..'):
                raise ValueError(f'写入目标父目录路径非法：{target}')
            cursor = cursor / part
            st = _lstat_or_none(cursor)
            if st is None:
                try:
                    os.mkdir(cursor, dir_mode)
                except FileExistsError:
                    pass
                st = _lstat_or_none(cursor)
            if st is None or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                raise ValueError(f'写入目标父目录不允许符号链接或非目录：{cursor}')
    else:
        st = _lstat_or_none(parent)
        if st is None:
            parent.mkdir(parents=True, exist_ok=True, mode=dir_mode)
            st = _lstat_or_none(parent)
        if st is None or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise ValueError(f'写入目标父目录不允许符号链接或非目录：{parent}')


def atomic_json(path, value, *, dir_mode=0o700, safe_root=None):
    """原子写检查点 JSON：逐段拒绝符号链接 + dir_fd 绑定 + 临时文件 + fsync + 改名。

    dir_mode 默认 0700，仅用于新建的直接父目录，并受 umask 限制；
    缺失的更高层父目录使用默认创建权限，已有目录不改权限。
    这里保留专用保存函数：检查点文件固定以 0600 独占创建，
    不直接沿用 path_config.atomic_write_json 的文件权限处理。
    """
    target = Path(path)
    _ensure_safe_parent_dir(target, dir_mode=dir_mode, safe_root=safe_root)
    existing_target = _lstat_or_none(target)
    if existing_target is not None:
        if stat.S_ISLNK(existing_target.st_mode):
            raise ValueError(f'检查点目标不允许符号链接：{target}')
        if not stat.S_ISREG(existing_target.st_mode) or existing_target.st_nlink != 1:
            raise ValueError(f'检查点目标不是独立普通文件：{target}')
    dir_flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_DIRECTORY', 0)
    try:
        directory_fd = os.open(target.parent, dir_flags)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EMLINK):
            raise ValueError(f'检查点父目录不允许符号链接或非目录：{target.parent}') from exc
        raise
    raw = (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode()
    tmp_name = f'.{target.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp'
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = -1
    temporary_info = None
    try:
        dir_stat = os.fstat(directory_fd)
        if not stat.S_ISDIR(dir_stat.st_mode):
            raise ValueError(f'检查点父目录不是目录：{target.parent}')
        fd = os.open(tmp_name, flags, 0o600, dir_fd=directory_fd)
        temporary_info = os.fstat(fd)
        os.fchmod(fd, 0o600)
        written = 0
        while written < len(raw):
            count = os.write(fd, raw[written:])
            if count <= 0:
                raise OSError(f'短写检查点文件：{target}')
            written += count
        os.fsync(fd)
        os.close(fd)
        fd = -1
        try:
            dest_st = os.lstat(target.name, dir_fd=directory_fd)
        except FileNotFoundError:
            dest_st = None
        if dest_st is not None:
            if stat.S_ISLNK(dest_st.st_mode):
                raise ValueError(f'检查点目标不允许符号链接：{target}')
            if not stat.S_ISREG(dest_st.st_mode) or dest_st.st_nlink != 1:
                raise ValueError(f'检查点目标不是独立普通文件：{target}')
        os.replace(tmp_name, target.name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
        os.fsync(directory_fd)
    finally:
        if fd >= 0:
            os.close(fd)
        if temporary_info is not None:
            try:
                leftover = os.lstat(tmp_name, dir_fd=directory_fd)
                if (leftover.st_dev, leftover.st_ino) == (temporary_info.st_dev, temporary_info.st_ino):
                    os.unlink(tmp_name, dir_fd=directory_fd)
            except FileNotFoundError:
                pass
        os.close(directory_fd)


def blocking(issues):
    return any(str(item.get('severity', '')).lower() == 'error'
               for item in issues if isinstance(item, dict))


def checkpoint_path(root, page_key, unit, index, input_sha=None):
    material = f'{page_key}\0{unit}\0{index}'
    if input_sha is not None:
        material += f'\0{input_sha}'
    identity = hashlib.sha256(material.encode()).hexdigest()
    return Path(root) / f'{identity}.json'


def review_protocol_key(protocol):
    """提取审查协议的规范键值，供跨 replan 共享缓存寻址使用。"""
    if isinstance(protocol, str) and protocol.strip():
        return protocol.strip()
    if isinstance(protocol, dict):
        proto_sha = protocol.get('protocolSha256')
        if isinstance(proto_sha, str) and SHA_RE.fullmatch(proto_sha):
            return proto_sha
        return stable(protocol)
    return stable(protocol)


def shared_checkpoint_sha(relative_path, input_sha, protocol, *, unit='page', index=0):
    """按规范 (relativePath, pageSha256, reviewProtocol) 计算共享缓存内容寻址 SHA。"""
    key_obj = {
        'relativePath': str(relative_path),
        'pageSha256': str(input_sha),
        'reviewProtocol': review_protocol_key(protocol),
    }
    if unit != 'page' or index != 0:
        key_obj['unit'] = str(unit)
        key_obj['index'] = int(index)
    return stable(key_obj)


def shared_checkpoint_path(shared_root, relative_path, input_sha, protocol, *, unit='page', index=0):
    """返回 2-hex 分片的共享检查点路径：<shared_root>/<sha[:2]>/<sha>.json。"""
    digest = shared_checkpoint_sha(relative_path, input_sha, protocol, unit=unit, index=index)
    return Path(shared_root) / digest[:2] / f'{digest}.json'


def _validate_safe_directory(directory, label, *, create=False):
    raw = str(directory or '')
    if not raw or not os.path.isabs(raw):
        raise ValueError(f'{label} 必须是绝对路径：{directory}')
    target = Path(os.path.normpath(raw))
    cursor = Path(target.anchor)
    for part in target.parts[1:]:
        cursor = cursor / part
        if cursor.is_symlink():
            raise ValueError(f'{label} 不允许包含符号链接：{cursor}')
        if cursor.exists():
            if not cursor.is_dir():
                raise ValueError(f'{label} 路径段不是目录：{cursor}')
        elif create:
            cursor.mkdir(mode=0o700, exist_ok=True)
            if cursor.is_symlink() or not cursor.is_dir():
                raise ValueError(f'{label} 创建后不是普通目录：{cursor}')
        else:
            raise ValueError(f'{label} 目录不存在：{cursor}')
    return target.resolve(strict=True)


def _sanitize_clean_passed_images(mapping, *, strict=False):
    if mapping is None:
        return {}
    if not isinstance(mapping, dict):
        if strict:
            raise ValueError('检查点中的 cleanPassedImages 必须是对象')
        return {}
    clean = {}
    for url, digest in mapping.items():
        if isinstance(url, str) and url.strip() and isinstance(digest, str) and SHA_RE.fullmatch(digest):
            clean[url] = digest
        elif strict:
            raise ValueError('检查点中的 cleanPassedImages 含无效图片 URL 或 SHA')
    return clean


def _build_attempt_index(checkpoint_root):
    """单次 O(N) 扫描收集已有失败尝试记录，消除平铺目录上的 O(N^2) glob。"""
    index = {}
    root = Path(checkpoint_root)
    if not root.is_dir():
        return index
    try:
        with os.scandir(root) as entries:
            for entry in entries:
                name = entry.name
                marker = '.attempt-'
                pos = name.find(marker)
                if pos <= 0 or not name.endswith('.json'):
                    continue
                stem = name[:pos]
                num_str = name[pos + len(marker):-5]
                if not num_str.isdigit():
                    continue
                index.setdefault(stem, []).append((int(num_str), Path(entry.path)))
    except FileNotFoundError:
        return index
    for items in index.values():
        items.sort(key=lambda pair: pair[0])
    return index


def _is_transient_ssl_eof_error(exc):
    """识别可重试的瞬时 SSL EOF / 连接重置异常；绝不重试运行级（scope='run'）故障。"""
    seen = set()
    queue = [exc]
    matched = False
    while queue:
        item = queue.pop(0)
        if item is None or id(item) in seen:
            continue
        seen.add(id(item))
        if getattr(item, 'scope', None) == 'run':
            return False
        if isinstance(item, (ssl.SSLEOFError, ConnectionResetError, BrokenPipeError, http.client.RemoteDisconnected)):
            matched = True
        elif isinstance(item, (ssl.SSLError, OSError, urllib.error.URLError, RuntimeError)):
            if _TRANSIENT_SSL_EOF_RE.search(str(item)):
                matched = True
        for attr in ('__cause__', '__context__', 'reason'):
            nested = getattr(item, attr, None)
            if isinstance(nested, BaseException):
                queue.append(nested)
    return matched


def _is_transient_ssl_eof_result(result):
    """当底层审查器捕获 SSL EOF 并返回基础设施失败结果时，也支持有限退避重试。"""
    if not isinstance(result, dict) or result.get('passed') is not False:
        return False
    issues = result.get('issues')
    if not isinstance(issues, list) or not issues:
        return False
    blocking_issues = [item for item in issues
                       if isinstance(item, dict) and str(item.get('severity', '')).lower() == 'error']
    if not blocking_issues:
        return False
    has_ssl_signal = False
    for item in blocking_issues:
        issue_type = str(item.get('type') or '').lower()
        if issue_type not in ('', 'infrastructure', 'transport', 'network'):
            return False
        if _TRANSIENT_SSL_EOF_RE.search(str(item.get('description') or '')):
            has_ssl_signal = True
    return has_ssl_signal


def _call_with_transient_ssl_retry(fn, *, max_attempts=None, base_delay=None, sleep_fn=None):
    attempts = TRANSIENT_SSL_RETRY_MAX_ATTEMPTS if max_attempts is None else max(1, int(max_attempts))
    delay_base = TRANSIENT_SSL_RETRY_BASE_DELAY if base_delay is None else float(base_delay)
    sleeper = time.sleep if sleep_fn is None else sleep_fn
    last_result = None
    for attempt in range(attempts):
        try:
            result = fn()
        except Exception as exc:
            if attempt < attempts - 1 and _is_transient_ssl_eof_error(exc):
                sleeper(min(delay_base * (2 ** attempt), 8.0))
                continue
            raise
        if attempt < attempts - 1 and _is_transient_ssl_eof_result(result):
            last_result = result
            sleeper(min(delay_base * (2 ** attempt), 8.0))
            continue
        return result
    return last_result


def _validate_passed_checkpoint(candidate, value, *, identity, unit, index, input_sha,
                                expected_protocol_key=None):
    body = dict(value)
    declared = body.pop('checkpointSha256', None)
    if (not has_valid_header(value, CHECKPOINT_CONTRACT)
            or value.get('identity') != identity or value.get('unit') != unit
            or value.get('index') != index
            or not isinstance(value.get('inputSha256'), str)
            or not isinstance(value.get('protocol'), dict)
            or not isinstance(value.get('result'), dict)
            or declared != stable(body)):
        raise ValueError(f'正文或图片审查检查点的格式、身份或 SHA 不符： {candidate}')
    if expected_protocol_key is not None and review_protocol_key(value['protocol']) != expected_protocol_key:
        raise ValueError(f'共享审查检查点的协议键不符： {candidate}')
    if 'cleanPassedImages' in value:
        _sanitize_clean_passed_images(value.get('cleanPassedImages'), strict=True)
    if value.get('inputSha256') == input_sha and value['result'].get('passed') is True:
        return declared
    if value.get('inputSha256') == input_sha:
        raise ValueError('正式审查检查点只能保存通过结果')
    return None


def checkpoint(root, identity, unit, index, input_sha, protocol, runner, *,
               shared_checkpoint_root=None, attempt_index=None, attempt_index_lock=None,
               clean_images_out=None, clean_images_in=None):
    target = checkpoint_path(root, identity, unit, index, input_sha)
    legacy = checkpoint_path(root, identity, unit, index)
    shared_target = (
        shared_checkpoint_path(shared_checkpoint_root, identity, input_sha, protocol, unit=unit, index=index)
        if shared_checkpoint_root is not None else None
    )
    proto_key = review_protocol_key(protocol) if shared_target is not None else None
    for candidate in (target, legacy):
        if not _probe_safe_checkpoint_file(root, candidate, '本地审查检查点'):
            continue
        value = _read_regular_json_nofollow(candidate, '本地审查检查点', root=root)
        declared = _validate_passed_checkpoint(
            candidate, value, identity=identity, unit=unit, index=index, input_sha=input_sha,
        )
        if declared is not None:
            if candidate == legacy and shared_target is None and not _probe_safe_checkpoint_file(root, target, '本地审查检查点'):
                atomic_json(target, value, safe_root=root)
            clean_map = _sanitize_clean_passed_images(value.get('cleanPassedImages'), strict=True)
            if clean_images_out is not None and clean_map and not value['result'].get('issues'):
                clean_images_out.update(clean_map)
            if (shared_target is not None
                    and not _probe_safe_checkpoint_file(shared_checkpoint_root, shared_target, '共享审查检查点')
                    and review_protocol_key(value['protocol']) == proto_key):
                shared_body = {
                    **current_header(CHECKPOINT_CONTRACT),
                    'identity': identity, 'unit': unit, 'index': index,
                    'inputSha256': input_sha, 'protocol': value['protocol'],
                    'result': value['result'],
                    'sharedCacheKey': shared_target.stem,
                    **({'cleanPassedImages': clean_map} if clean_map else {}),
                }
                atomic_json(
                    shared_target,
                    {**shared_body, 'checkpointSha256': stable(shared_body)},
                    safe_root=shared_checkpoint_root,
                )
            return value['result']
    if shared_target is not None and _probe_safe_checkpoint_file(shared_checkpoint_root, shared_target, '共享审查检查点'):
        value = _read_regular_json_nofollow(shared_target, '共享审查检查点', root=shared_checkpoint_root)
        declared = _validate_passed_checkpoint(
            shared_target, value, identity=identity, unit=unit, index=index, input_sha=input_sha,
            expected_protocol_key=proto_key,
        )
        if declared is not None:
            clean_map = _sanitize_clean_passed_images(value.get('cleanPassedImages'), strict=True)
            if clean_images_out is not None and clean_map and not value['result'].get('issues'):
                clean_images_out.update(clean_map)
            return value['result']
    attempt_prefix = f'{target.stem}.attempt-'
    # Keep every original failure; a content rejection cannot buy another
    # response for unchanged input under the same or unknown protocol.
    attempt_numbers = []
    if attempt_index is not None:
        if attempt_index_lock is not None:
            with attempt_index_lock:
                indexed_attempts = list(attempt_index.get(target.stem, ()))
        else:
            indexed_attempts = list(attempt_index.get(target.stem, ()))
        attempt_candidates = indexed_attempts
    else:
        attempt_candidates = []
        for candidate in target.parent.glob(f'{attempt_prefix}*.json') if target.parent.exists() else []:
            match = re.fullmatch(re.escape(attempt_prefix) + r'(\d+)\.json', candidate.name)
            if match:
                attempt_candidates.append((int(match.group(1)), candidate))
        attempt_candidates.sort(key=lambda pair: pair[0])
    for attempt_num, candidate in attempt_candidates:
        attempt_numbers.append(attempt_num)
        saved = _read_regular_json_nofollow(candidate, '失败审查记录', root=root)
        body = dict(saved)
        declared = body.pop('checkpointSha256', None)
        if (not has_valid_header(saved, CHECKPOINT_CONTRACT)
                or saved.get('identity') != identity or saved.get('unit') != unit
                or saved.get('index') != index or saved.get('inputSha256') != input_sha
                or declared != stable(body) or not isinstance(saved.get('protocol'), dict)
                or not isinstance(saved.get('result'), dict)
                or saved['result'].get('passed') is not False
                or not isinstance(saved['result'].get('issues'), list)):
            raise ValueError(f'失败审查记录的身份或 SHA 损坏： {candidate}')
        if unchanged_content_rejection_blocks_retry(
                same_input=True, completed=True,
                failure_kind=classify_review_failure(saved['result']['issues']) or 'content',
                previous_protocol=saved['protocol'].get('protocolSha256'),
                current_protocol=protocol.get('protocolSha256')):
            return saved['result']
    run_error = None
    try:
        import publication_review_trace as review_trace
        with review_trace.collect() as trace:
            result = runner()
        if trace and isinstance(result, dict):
            result = {**result, 'reviewEvidence': review_trace.summary(trace)}
    except Exception as exc:
        if getattr(exc, 'scope', None) == 'run':
            run_error = exc
        result = {'passed': False, 'issues': [{
            'severity': 'error', 'type': 'infrastructure',
            'description': f'页面审查执行失败： {type(exc).__name__}: {str(exc)[:500]}'
        }]}
    issues = result.get('issues') if isinstance(result, dict) else None
    if not isinstance(issues, list) or not isinstance(result.get('passed'), bool):
        result = {'passed': False, 'issues': [{
            'severity': 'error', 'type': 'protocol',
            'description': '页面审查结果缺少有效的 issues 列表或 passed 布尔值'
        }]}
    if blocking(result['issues']):
        result['passed'] = False
    if result['passed'] is False and not blocking(result['issues']):
        result['issues'].append({'severity': 'error', 'type': 'protocol',
                                 'description': '页面审查未通过，但结果没有列出阻断问题'})
    clean_map = (
        _sanitize_clean_passed_images(clean_images_in)
        if result['passed'] is True and not result['issues'] else {}
    )
    body = {**current_header(CHECKPOINT_CONTRACT), 'identity': identity,
            'unit': unit, 'index': index, 'inputSha256': input_sha,
            'protocol': protocol, 'result': result,
            **({'cleanPassedImages': clean_map} if clean_map else {})}
    if result['passed'] is True:
        if shared_target is not None:
            shared_body = {**body, 'sharedCacheKey': shared_target.stem}
            atomic_json(
                shared_target,
                {**shared_body, 'checkpointSha256': stable(shared_body)},
                safe_root=shared_checkpoint_root,
            )
        else:
            checkpoint_record = {**body, 'checkpointSha256': stable(body)}
            atomic_json(target, checkpoint_record, safe_root=root)
    else:
        checkpoint_record = {**body, 'checkpointSha256': stable(body)}
        next_num = max(attempt_numbers, default=0) + 1
        attempt_path = target.with_name(f'{attempt_prefix}{next_num:03d}.json')
        if _probe_safe_checkpoint_file(root, attempt_path, '失败审查记录'):
            if _read_regular_json_nofollow(attempt_path, '失败审查记录', root=root) != checkpoint_record:
                raise ValueError('已有同序号失败记录与本次失败记录不同')
        else:
            atomic_json(attempt_path, checkpoint_record, safe_root=root)
        if attempt_index is not None:
            if attempt_index_lock is not None:
                with attempt_index_lock:
                    bucket = attempt_index.setdefault(target.stem, [])
                    if not any(n == next_num for n, _ in bucket):
                        bucket.append((next_num, attempt_path))
                        bucket.sort(key=lambda pair: pair[0])
            else:
                bucket = attempt_index.setdefault(target.stem, [])
                if not any(n == next_num for n, _ in bucket):
                    bucket.append((next_num, attempt_path))
                    bucket.sort(key=lambda pair: pair[0])
    if run_error is not None:
        raise run_error
    return result


def _fn_accepts_kwarg(fn, name):
    if not callable(fn):
        return False
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    return name in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())


def _is_summary_page(staged_repo, page):
    relative = str(page.get('path') or '')
    paper_id = str(page.get('paperId') or '')
    if paper_id.startswith('index:'):
        return True
    basename = Path(relative).name
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}\.md', basename):
        return True
    if re.fullmatch(r'conference-[a-z0-9-]+\.md', basename):
        return True
    if not staged_repo:
        return False
    try:
        staged_root = Path(staged_repo).resolve(strict=True)
        rel_path = Path(relative)
        if not rel_path.is_absolute() and '..' not in rel_path.parts and rel_path.parts:
            raw = _read_regular_bytes_nofollow(staged_root / rel_path, '待审页面', root=staged_root)
            head = raw[:4096].decode('utf-8', errors='ignore')
            if re.search(r'^paper_digest_page_type:\s*["\']?(?:index|conference)["\']?\s*$', head, re.MULTILINE):
                return True
    except OSError:
        pass
    return False


def _record_cache_proof(cache_hit_proofs, cache_proofs_lock, entry):
    if cache_hit_proofs is None:
        return
    if cache_proofs_lock is not None:
        with cache_proofs_lock:
            cache_hit_proofs.append(entry)
    else:
        cache_hit_proofs.append(entry)


def _validate_page_checkpoint_result(candidate, value, relative, actual_sha, expected_protocol_key=None):
    body = dict(value)
    declared = body.pop('checkpointSha256', None)
    result = value.get('result')
    if (not has_valid_header(value, CHECKPOINT_CONTRACT) or value.get('unit') != 'page'
            or value.get('identity') != relative
            or not isinstance(value.get('inputSha256'), str)
            or not isinstance(value.get('protocol'), dict)
            or not isinstance(result, dict)
            or declared != stable(body)):
        raise ValueError(f'页面审查检查点的格式、身份或 SHA 不符： {candidate}')
    if expected_protocol_key is not None and review_protocol_key(value['protocol']) != expected_protocol_key:
        raise ValueError(f'共享页面审查检查点的协议键不符： {candidate}')
    if 'cleanPassedImages' in value:
        _sanitize_clean_passed_images(value.get('cleanPassedImages'), strict=True)
    if value.get('inputSha256') == actual_sha and result.get('passed') is True:
        if result.get('path') != relative or result.get('sha256') != actual_sha:
            raise ValueError(f'页面审查检查点结果路径或 SHA 不符： {candidate}')
        res_body = {k: v for k, v in result.items() if k != 'resultSha256'}
        if not isinstance(result.get('resultSha256'), str) or result.get('resultSha256') != stable(res_body):
            raise ValueError(f'页面审查检查点结果自校验 SHA 不符： {candidate}')
        return declared
    return None


def review_page(module, page, staged_repo, checkpoint_root, protocol, *,
                zero_warning_paper_images=None, passed_images_lock=None, is_summary=False,
                shared_checkpoint_root=None, chunk_concurrency=1,
                cache_hit_proofs=None, cache_proofs_lock=None,
                attempt_index=None, attempt_index_lock=None):
    if attempt_index is not None and attempt_index_lock is None:
        attempt_index_lock = threading.Lock()
    relative = page['path']
    rel_path = Path(relative)
    if rel_path.is_absolute() or '..' in rel_path.parts or not rel_path.parts:
        raise ValueError('待审页面路径必须为包内相对路径')
    staged_root = Path(staged_repo).resolve(strict=True)
    target_candidate = staged_root / rel_path
    _assert_no_symlink_components(staged_root, target_candidate, '待审页面', must_exist=True, expect_file=True)
    target = target_candidate.resolve(strict=True)
    if target == staged_root or not target.is_relative_to(staged_root):
        raise ValueError('待审页面路径超出临时博客目录')
    raw = _read_regular_bytes_nofollow(target_candidate, '待审页面', root=staged_root)
    actual_sha = hashlib.sha256(raw).hexdigest()
    if actual_sha != page['sha256']:
        raise ValueError(f'待审页面 SHA 与请求记录不同： {relative}')

    def _restore_clean_images(clean_map, page_result):
        if (not is_summary and clean_map and zero_warning_paper_images is not None
                and page_result.get('passed') is True and not page_result.get('issues')):
            if passed_images_lock is not None:
                with passed_images_lock:
                    zero_warning_paper_images.update(clean_map)
            else:
                zero_warning_paper_images.update(clean_map)

    page_checkpoint = checkpoint_path(checkpoint_root, relative, 'page', 0, actual_sha)
    legacy_page_checkpoint = checkpoint_path(checkpoint_root, relative, 'page', 0)
    shared_page_cp = (
        shared_checkpoint_path(shared_checkpoint_root, relative, actual_sha, protocol, unit='page', index=0)
        if shared_checkpoint_root is not None else None
    )
    proto_key = review_protocol_key(protocol) if shared_page_cp is not None else None

    for candidate in (page_checkpoint, legacy_page_checkpoint):
        if not _probe_safe_checkpoint_file(checkpoint_root, candidate, '本地页面审查检查点'):
            continue
        value = _read_regular_json_nofollow(candidate, '本地页面审查检查点', root=checkpoint_root)
        declared = _validate_page_checkpoint_result(candidate, value, relative, actual_sha)
        if declared is not None:
            if (candidate == legacy_page_checkpoint
                    and shared_page_cp is None
                    and not _probe_safe_checkpoint_file(checkpoint_root, page_checkpoint, '本地页面审查检查点')):
                atomic_json(page_checkpoint, value, safe_root=checkpoint_root)
            clean_map = _sanitize_clean_passed_images(value.get('cleanPassedImages'), strict=True)
            _restore_clean_images(clean_map, value['result'])
            if (shared_page_cp is not None
                    and not _probe_safe_checkpoint_file(shared_checkpoint_root, shared_page_cp, '共享页面审查检查点')
                    and review_protocol_key(value['protocol']) == proto_key):
                shared_body = {
                    **current_header(CHECKPOINT_CONTRACT),
                    'identity': relative, 'unit': 'page', 'index': 0,
                    'inputSha256': actual_sha, 'protocol': value['protocol'],
                    'result': value['result'], 'sharedCacheKey': shared_page_cp.stem,
                    **({'cleanPassedImages': clean_map} if clean_map else {}),
                }
                atomic_json(
                    shared_page_cp,
                    {**shared_body, 'checkpointSha256': stable(shared_body)},
                    safe_root=shared_checkpoint_root,
                )
            _record_cache_proof(cache_hit_proofs, cache_proofs_lock, {
                'path': relative,
                'sha256': actual_sha,
                'source': 'local-checkpoint',
                'checkpointSha256': declared,
                'originProtocolSha256': value['protocol'].get('protocolSha256'),
                'resultSha256': value['result']['resultSha256'],
                'cleanPassedImageCount': len(clean_map),
                'cleanPassedImagesSha256': stable(clean_map),
            })
            return value['result']

    if shared_page_cp is not None and _probe_safe_checkpoint_file(shared_checkpoint_root, shared_page_cp, '共享页面审查检查点'):
        value = _read_regular_json_nofollow(shared_page_cp, '共享页面审查检查点', root=shared_checkpoint_root)
        declared = _validate_page_checkpoint_result(
            shared_page_cp, value, relative, actual_sha, expected_protocol_key=proto_key,
        )
        if declared is not None:
            clean_map = _sanitize_clean_passed_images(value.get('cleanPassedImages'), strict=True)
            _restore_clean_images(clean_map, value['result'])
            _record_cache_proof(cache_hit_proofs, cache_proofs_lock, {
                'path': relative,
                'sha256': actual_sha,
                'source': 'shared-cache',
                'sharedCacheKey': shared_page_cp.stem,
                'shard': shared_page_cp.parent.name,
                'checkpointSha256': declared,
                'originProtocolSha256': value['protocol'].get('protocolSha256'),
                'resultSha256': value['result']['resultSha256'],
                'cleanPassedImageCount': len(clean_map),
                'cleanPassedImagesSha256': stable(clean_map),
                'cleanPassedImages': clean_map,
            })
            return value['result']

    content = raw.decode('utf-8')
    title_match = re.search(r'^title:\s*["\']?(.*?)["\']?\s*$', content, re.MULTILINE)
    title = title_match.group(1) if title_match else relative
    protocol_chunk_chars = (protocol.get('budgets') or {}).get('chunkChars') if isinstance(protocol, dict) else None
    if isinstance(protocol_chunk_chars, int) and not isinstance(protocol_chunk_chars, bool) and 4000 <= protocol_chunk_chars <= 24000:
        chunk_limit = protocol_chunk_chars
    else:
        chunk_limit = module.get_blog_review_chunk_chars()
    page_identity = str(page.get('paperId') or relative)
    source_figure_note = page.get('sourceFigureNote')
    page_paper = page.get('paper')
    publication_figure_contexts = page.get('publicationFigureContexts')
    verified_paper_images = page.get('verifiedPaperImages')
    chunk_fn = getattr(module, '_llm_review_post_chunk', None)
    img_fn = getattr(module, 'multimodal_review_images', None)
    chunk_accepts_source_note = _fn_accepts_kwarg(chunk_fn, 'source_figure_note')
    img_accepts_paper = _fn_accepts_kwarg(img_fn, 'paper')
    img_accepts_pub_contexts = _fn_accepts_kwarg(img_fn, 'publication_figure_contexts')
    img_accepts_passed_registry = _fn_accepts_kwarg(img_fn, 'passed_image_registry')
    img_accepts_verified_images = _fn_accepts_kwarg(img_fn, 'verified_paper_images')
    from publication_review_context import contexts, text_identity
    chunks = module.split_review_content(content, chunk_limit)
    notes = ['\n'.join(filter(None, (source_figure_note, extra))) for extra in contexts(chunks)]

    def review_one_chunk(entry):
        index, chunk = entry
        chunk_sha = text_identity(chunk, title, index, len(chunks), notes[index])

        def run_text_chunk():
            chunk_kwargs = {
                'required': True,
                'chunk_label': f'{index + 1}/{len(chunks)}',
            }
            if chunk_accepts_source_note and notes[index]:
                chunk_kwargs['source_figure_note'] = notes[index]

            def invoke():
                with publish_common.with_llm_usage_context({
                    'stage': 'publish.text',
                    'paperId': page_identity,
                    'workflow': 'history',
                }):
                    return dict(zip(
                        ('passed', 'issues'),
                        interpret_readonly_text_unit(
                            chunk,
                            module._llm_review_post_chunk(chunk, title, **chunk_kwargs),
                        )[:2],
                    ))

            return _call_with_transient_ssl_retry(invoke)

        return checkpoint(
            checkpoint_root, relative, 'text', index, chunk_sha, protocol,
            run_text_chunk,
            shared_checkpoint_root=shared_checkpoint_root,
            attempt_index=attempt_index,
            attempt_index_lock=attempt_index_lock,
        )

    effective_chunk_workers = (
        min(max(1, int(chunk_concurrency)), len(chunks))
        if is_summary and len(chunks) > 1 and int(chunk_concurrency) > 1
        else 1
    )

    def _run_all_text_chunks():
        if effective_chunk_workers > 1:
            return run_bounded_llm_tasks(
                list(enumerate(chunks)),
                review_one_chunk,
                effective_chunk_workers,
            )
        return [review_one_chunk((index, chunk)) for index, chunk in enumerate(chunks)]

    image_matches = module.parse_markdown_images(content)
    # 审查器拿到的是全文，不只是图片链接。周围说法变了，
    # 就不能沿用对旧解释的结论。
    image_input_sha = stable({'pageSha256': actual_sha,
                             'images': [{'alt': item['alt'], 'url': item['url']}
                                        for item in image_matches]})
    page_clean_images = {}
    if image_matches:
        captured_clean_images = {}

        def run_image_review():
            def invoke():
                clean_passed_images = {}
                image_kwargs = {'required': True, 'image_concurrency': 2}
                if img_accepts_paper and isinstance(page_paper, dict):
                    image_kwargs['paper'] = page_paper
                if img_accepts_pub_contexts and isinstance(publication_figure_contexts, dict):
                    image_kwargs['publication_figure_contexts'] = publication_figure_contexts
                if not is_summary and img_accepts_passed_registry:
                    image_kwargs['passed_image_registry'] = clean_passed_images
                known_verified = {}
                if is_summary and zero_warning_paper_images is not None:
                    if passed_images_lock is not None:
                        with passed_images_lock:
                            known_verified.update(zero_warning_paper_images)
                    else:
                        known_verified.update(zero_warning_paper_images)
                if isinstance(verified_paper_images, dict):
                    known_verified.update(verified_paper_images)
                if known_verified and img_accepts_verified_images:
                    image_kwargs['verified_paper_images'] = known_verified
                with publish_common.with_llm_usage_context({
                    'stage': 'publish.figure',
                    'paperId': page_identity,
                    'workflow': 'history',
                }):
                    img_passed, img_issues = module.multimodal_review_images(content, title, **image_kwargs)
                outcome = {'passed': img_passed, 'issues': img_issues}
                if not is_summary and img_passed is True and not img_issues and clean_passed_images:
                    captured_clean_images.clear()
                    captured_clean_images.update(_sanitize_clean_passed_images(clean_passed_images))
                else:
                    captured_clean_images.clear()
                return outcome

            return _call_with_transient_ssl_retry(invoke)

        restored_from_img_cp = {}

        def _run_image_checkpoint():
            return checkpoint(
                checkpoint_root, relative, 'images', 0, image_input_sha, protocol,
                run_image_review,
                shared_checkpoint_root=shared_checkpoint_root,
                attempt_index=attempt_index,
                attempt_index_lock=attempt_index_lock,
                clean_images_out=restored_from_img_cp,
                clean_images_in=captured_clean_images,
            )

        # 文本审查与多模态图片审查均只读不可变字节且检查点路径按 kind ('text' vs 'images') 隔离，
        # 共享全局 LLM 并发闸门并行执行可显著缩短单页墙钟。
        import contextvars as _contextvars
        text_ctx = _contextvars.copy_context()
        image_ctx = _contextvars.copy_context()
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as page_pair_pool:
            text_future = page_pair_pool.submit(text_ctx.run, _run_all_text_chunks)
            image_future = page_pair_pool.submit(image_ctx.run, _run_image_checkpoint)
            text_exc = None
            image_exc = None
            try:
                chunk_results = text_future.result()
            except BaseException as exc:
                text_exc = exc
            try:
                image_result = image_future.result()
            except BaseException as exc:
                image_exc = exc
            if text_exc is not None or image_exc is not None:
                if text_exc is not None and not isinstance(text_exc, Exception):
                    raise text_exc
                if image_exc is not None and not isinstance(image_exc, Exception):
                    raise image_exc
                if getattr(text_exc, 'scope', None) == 'run':
                    raise text_exc
                if getattr(image_exc, 'scope', None) == 'run':
                    raise image_exc
                raise (text_exc or image_exc)

        if not is_summary and image_result.get('passed') is True and not image_result.get('issues'):
            page_clean_images = _sanitize_clean_passed_images(captured_clean_images or restored_from_img_cp)
            if page_clean_images and zero_warning_paper_images is not None:
                if passed_images_lock is not None:
                    with passed_images_lock:
                        zero_warning_paper_images.update(page_clean_images)
                else:
                    zero_warning_paper_images.update(page_clean_images)
    else:
        chunk_results = _run_all_text_chunks()
        image_result = {'passed': True, 'issues': []}
    issues = [issue for result in [*chunk_results, image_result]
              for issue in result.get('issues', [])]
    result = {'path': relative, 'sha256': actual_sha, 'textChunks': len(chunks),
              'imageCount': len(image_matches), 'imageReviewMode':
              ('multimodal' if image_matches else 'not-required'),
              'passed': not blocking(issues) and all(item['passed'] for item in chunk_results)
                        and image_result['passed'], 'issues': issues}
    traces = [unit.get('reviewEvidence') for unit in [*chunk_results, image_result] if unit.get('reviewEvidence')]
    if traces:
        result['reviewEvidence'] = traces
    result['resultSha256'] = stable(result)
    if result['passed']:
        persisted_clean = page_clean_images if (not is_summary and not issues and page_clean_images) else {}
        body = {**current_header(CHECKPOINT_CONTRACT), 'identity': relative,
                'unit': 'page', 'index': 0, 'inputSha256': actual_sha,
                'protocol': protocol, 'result': result,
                **({'cleanPassedImages': persisted_clean} if persisted_clean else {})}
        if shared_page_cp is not None:
            shared_body = {**body, 'sharedCacheKey': shared_page_cp.stem}
            cp_sha = stable(shared_body)
            atomic_json(shared_page_cp, {**shared_body, 'checkpointSha256': cp_sha}, safe_root=shared_checkpoint_root)
            _record_cache_proof(cache_hit_proofs, cache_proofs_lock, {
                'path': relative,
                'sha256': actual_sha,
                'source': 'fresh',
                'sharedCacheKey': shared_page_cp.stem,
                'shard': shared_page_cp.parent.name,
                'checkpointSha256': cp_sha,
                'originProtocolSha256': protocol.get('protocolSha256') if isinstance(protocol, dict) else None,
                'resultSha256': result['resultSha256'],
                'cleanPassedImageCount': len(persisted_clean),
                'cleanPassedImagesSha256': stable(persisted_clean),
            })
        else:
            cp_sha = stable(body)
            atomic_json(page_checkpoint, {**body, 'checkpointSha256': cp_sha}, safe_root=checkpoint_root)
            _record_cache_proof(cache_hit_proofs, cache_proofs_lock, {
                'path': relative,
                'sha256': actual_sha,
                'source': 'fresh',
                'checkpointSha256': cp_sha,
                'originProtocolSha256': protocol.get('protocolSha256') if isinstance(protocol, dict) else None,
                'resultSha256': result['resultSha256'],
                'cleanPassedImageCount': len(persisted_clean),
                'cleanPassedImagesSha256': stable(persisted_clean),
            })
    return result


def validate_semantic_protocol(value):
    header = saved_header(value, PROTOCOL_CONTRACT)
    expected = {*header, 'model', 'secondaryModel', 'endpointSha256',
                'implementationSha256', 'promptSha256', 'textReview', 'imageReview',
                'budgets', 'protocolSha256'}
    budget_fields = {'chunkChars', 'maxTokens', 'timeoutSeconds', 'maxRetries',
                     'temperature', 'imageMaxBytes', 'pageConcurrency'}
    if (set(value) != expected or not isinstance(value.get('model'), str)
            or not isinstance(value.get('secondaryModel'), str)
            or any(not SHA_RE.fullmatch(str(value.get(field, ''))) for field in
                   ('endpointSha256', 'implementationSha256', 'promptSha256'))
            or not isinstance(value.get('budgets'), dict)
            or set(value['budgets']) != budget_fields):
        raise ValueError('页面内容审查规则的格式、版本、模型或预算字段无效')
    if 'schemaFingerprint' in header:
        schema = declared_schema(value['contract'], PROTOCOL_CONTRACT, value['schemaFingerprint'])
        if any(value[field] != schema[field] for field in ('textReview', 'imageReview')):
            raise ValueError('页面内容审查方式与结构声明不一致')
    body = dict(value)
    declared = body.pop('protocolSha256')
    if declared != stable(body):
        raise ValueError('页面内容审查规则的自校验 SHA 不符')
    budgets = value['budgets']
    def _is_int(v):
        return isinstance(v, int) and not isinstance(v, bool)
    if (not _is_int(budgets['chunkChars']) or not 4000 <= budgets['chunkChars'] <= 24000
            or not _is_int(budgets['maxTokens']) or not 1000 <= budgets['maxTokens'] <= 32000
            or not _is_int(budgets['timeoutSeconds']) or not 30 <= budgets['timeoutSeconds'] <= 600
            or budgets['maxRetries'] != 5
            or budgets['temperature'] != 0.1 or budgets['imageMaxBytes'] != 8 * 1024 * 1024
            or not _is_int(budgets['pageConcurrency'])
            or not 1 <= budgets['pageConcurrency'] <= MAX_HISTORY_REVIEW_CONCURRENCY):
        raise ValueError('页面内容审查的分块长度、输出预算、超时、重试、温度、图片大小或并发设置无效')
    return value


def review_pages_bounded(module, pages, staged, checkpoints, protocol, concurrency, *,
                         shared_checkpoint_root=None, cache_hit_proofs=None,
                         cache_proofs_lock=None):
    """别把整个历史一次排完，先让服务故障有机会暴露；单篇先审、汇总后审以复用零警告图片结果。"""
    results = []
    paper_pages = [page for page in pages if not _is_summary_page(staged, page)]
    summary_pages = [page for page in pages if _is_summary_page(staged, page)]
    passed_images_lock = threading.Lock()
    zero_warning_paper_images = {}
    attempt_index = _build_attempt_index(checkpoints) if checkpoints is not None else None
    attempt_index_lock = threading.Lock()
    total_pages = len(pages)

    def run_phase(phase_pages, *, is_summary):
        if not phase_pages:
            return
        page_workers = min(concurrency, len(phase_pages))
        chunk_workers = max(1, concurrency // max(1, page_workers)) if is_summary else 1
        remaining = iter(phase_pages)
        with concurrent.futures.ThreadPoolExecutor(max_workers=page_workers) as executor:
            def submit_next():
                page = next(remaining, None)
                if page is None:
                    return None
                kwargs = {
                    'zero_warning_paper_images': zero_warning_paper_images,
                    'passed_images_lock': passed_images_lock,
                    'is_summary': is_summary,
                }
                if shared_checkpoint_root is not None:
                    kwargs['shared_checkpoint_root'] = shared_checkpoint_root
                if chunk_workers > 1:
                    kwargs['chunk_concurrency'] = chunk_workers
                if cache_hit_proofs is not None:
                    kwargs['cache_hit_proofs'] = cache_hit_proofs
                    kwargs['cache_proofs_lock'] = cache_proofs_lock
                if attempt_index is not None:
                    kwargs['attempt_index'] = attempt_index
                    kwargs['attempt_index_lock'] = attempt_index_lock
                return executor.submit(
                    review_page,
                    module,
                    page,
                    staged,
                    checkpoints,
                    protocol,
                    **kwargs,
                )

            pending = {future for _ in range(min(page_workers, len(phase_pages)))
                       if (future := submit_next()) is not None}
            while pending:
                done, pending = concurrent.futures.wait(pending,
                    return_when=concurrent.futures.FIRST_COMPLETED)
                # 先看完所有已出结果再补新任务。遇到致命错误，
                # 执行器关闭时只等已经开工的页面。
                completed = [future.result() for future in done]
                for result in completed:
                    results.append(result)
                    print(json.dumps({
                        **current_header(PROGRESS_CONTRACT),
                        'completed': len(results), 'total': total_pages,
                        'path': result['path'],
                        'outcome': 'passed' if result['passed'] else 'blocked',
                    }, ensure_ascii=False, separators=(',', ':')), file=sys.stderr, flush=True)
                for _ in done:
                    future = submit_next()
                    if future is not None:
                        pending.add(future)

    run_phase(paper_pages, is_summary=False)
    run_phase(summary_pages, is_summary=True)
    return results


def _extract_referenced_local_static_paths(bundle_root, pages):
    """提取待审 Markdown 中引用的本地静态图片路径（相对于 static/）。"""
    rel_paths = set()
    img_re = re.compile(r'!\[[^\]]*\]\(([^)\s]+)\)')
    for page in pages:
        md_file = bundle_root / page['path']
        try:
            text = _read_regular_bytes_nofollow(md_file, '待审页面', root=bundle_root).decode('utf-8')
        except OSError:
            continue
        for match in img_re.finditer(text):
            url = match.group(1).strip()
            if not url or url.startswith(('https://', 'http://', 'data:')):
                continue
            parsed = urllib.parse.urlsplit(url)
            raw_path = urllib.parse.unquote(parsed.path or '')
            marker = '/images/'
            idx = raw_path.find(marker)
            if idx == -1:
                continue
            rel = 'images/' + raw_path[idx + len(marker):].lstrip('/')
            if not rel or '..' in Path(rel).parts or '\\' in rel:
                continue
            rel_paths.add(rel)
    return sorted(rel_paths)


def _prepare_review_static_overlay(blog_repo, bundle_root, pages, temporary_dir):
    """仅当页面引用了 bundle 中不存在但 blog_repo/static 中存在的旧本地图时，按需复制这些具体图片，绝不整库复制 1.6 GB。"""
    referenced = _extract_referenced_local_static_paths(bundle_root, pages)
    missing_from_bundle = []
    for rel in referenced:
        bundle_candidate = (bundle_root / 'static' / rel)
        if _probe_safe_checkpoint_file(bundle_root, bundle_candidate, '生成包静态资源'):
            continue
        repo_candidate = (blog_repo / 'static' / rel)
        if _probe_safe_checkpoint_file(blog_repo, repo_candidate, '博客静态图片'):
            missing_from_bundle.append(rel)
    if not missing_from_bundle:
        return bundle_root
    overlay = Path(temporary_dir) / 'review-static-overlay'
    overlay_static = overlay / 'static'
    overlay_static.mkdir(parents=True, exist_ok=True)
    # 先复制 bundle 内已有的 static 资源（仅本批文件），再补充被引用的旧静态图。
    bundle_static = bundle_root / 'static'
    if bundle_static.is_symlink():
        raise ValueError(f'生成包静态资源目录不允许符号链接：{bundle_static}')
    if bundle_static.is_dir():
        for src in bundle_static.rglob('*'):
            if src.is_symlink():
                raise ValueError(f'生成包静态资源不允许符号链接：{src}')
            if src.is_file():
                raw_asset = _read_regular_bytes_nofollow(src, '生成包静态资源', root=bundle_root)
                dst = overlay_static / src.relative_to(bundle_static)
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(raw_asset)
    repo_static_root = blog_repo / 'static'
    for rel in missing_from_bundle:
        src = repo_static_root / rel
        raw_asset = _read_regular_bytes_nofollow(src, '博客静态图片', root=blog_repo)
        dst = overlay_static / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(raw_asset)
    return overlay.resolve(strict=True)


def run(request_path, output_path, checkpoint_root, concurrency, *, shared_checkpoint_root=None):
    request = read_json(request_path)
    header = saved_header(request, REQUEST_CONTRACT)
    expected = {*header, 'publicationId', 'generationSha256',
                'reviewProtocolFingerprint', 'semanticProtocol', 'blogRepo',
                'bundleRoot', 'files', 'fileSetSha256'}
    if (set(request) != expected or not SHA_RE.fullmatch(request['generationSha256'])
            or not SHA_RE.fullmatch(request['reviewProtocolFingerprint'])
            or stable(request['files']) != request['fileSetSha256']):
        raise ValueError('页面内容审查请求的字段、格式、版本或 SHA 无效')
    validate_semantic_protocol(request['semanticProtocol'])
    if is_current_header(request, REQUEST_CONTRACT) != is_current_header(request['semanticProtocol'], PROTOCOL_CONTRACT):
        raise ValueError('审查请求与规则不属于同一记录格式')
    if request['semanticProtocol']['budgets']['pageConcurrency'] != concurrency:
        raise ValueError('页面审查并发数与请求中已绑定的规则不同')
    blog_repo_raw = Path(request['blogRepo'])
    bundle_root_raw = Path(request['bundleRoot'])
    if blog_repo_raw.is_symlink() or bundle_root_raw.is_symlink():
        raise ValueError('博客目录或页面生成目录不允许是符号链接')
    blog_repo = blog_repo_raw.resolve(strict=True)
    bundle_root = bundle_root_raw.resolve(strict=True)
    output = Path(output_path).resolve()
    checkpoints = Path(checkpoint_root).resolve()
    transaction_root = Path(request_path).resolve().parent
    if not str(output).startswith(str(transaction_root) + os.sep) \
            or not str(checkpoints).startswith(str(transaction_root) + os.sep):
        raise ValueError('审查结果或检查点目录超出本次发布目录')
    shared_root = (
        _validate_safe_directory(shared_checkpoint_root, '共享历史审查缓存目录', create=True)
        if shared_checkpoint_root is not None else None
    )
    for item in request['files']:
        rel_path = Path(item['path'])
        if rel_path.is_absolute() or '..' in rel_path.parts or not rel_path.parts:
            raise ValueError('待审文件路径必须为包内相对路径')
        source_candidate = bundle_root / rel_path
        _assert_no_symlink_components(bundle_root, source_candidate, '待审文件', must_exist=True, expect_file=True)
        source = source_candidate.resolve(strict=True)
        if source == bundle_root or not source.is_relative_to(bundle_root):
            raise ValueError('待审文件路径超出本次页面生成目录')
        raw = _read_regular_bytes_nofollow(source_candidate, '待审文件', root=bundle_root)
        if hashlib.sha256(raw).hexdigest() != item['sha256']:
            raise ValueError(f'待审文件 SHA 与请求记录不同： {item["path"]}')
    pages = [item for item in request['files'] if item['path'].endswith('.md')]
    cache_hit_proofs = []
    cache_proofs_lock = threading.Lock()
    with tempfile.TemporaryDirectory(prefix='historical-direct-semantic-review-') as temporary:
        # 直读 generation/bundle，彻底消除 1.6 GB 全量博客仓库 copytree；
        # 仅当 Markdown 引用到 bundle 外的既有本地静态图时按需挂载只读静态覆盖。
        review_blog_repo = _prepare_review_static_overlay(blog_repo, bundle_root, pages, temporary)
        module = load_publish_to_blog()
        module.BLOG_REPO = str(review_blog_repo)
        module.CONTENT_DIR = str(bundle_root / 'content' / 'posts')
        results = review_pages_bounded(
            module, pages, bundle_root, checkpoints,
            request['semanticProtocol'], concurrency,
            shared_checkpoint_root=shared_root,
            cache_hit_proofs=cache_hit_proofs,
            cache_proofs_lock=cache_proofs_lock,
        )
    results.sort(key=lambda item: item['path'])
    passed_all = bool(results) and all(item['passed'] for item in results)
    cache_proofs_summary = None
    cache_proofs_doc = None
    if shared_root is not None and passed_all:
        sorted_proofs = sorted(cache_hit_proofs, key=lambda item: item['path'])
        proofs_body = {
            'contract': CACHE_PROOFS_CONTRACT,
            'version': 1,
            'publicationId': request['publicationId'],
            'generationSha256': request['generationSha256'],
            'reviewProtocolFingerprint': request['reviewProtocolFingerprint'],
            'protocolSha256': review_protocol_key(request['semanticProtocol']),
            'proofs': sorted_proofs,
            'proofSetSha256': stable(sorted_proofs),
        }
        cache_proofs_sha = stable(proofs_body)
        cache_proofs_doc = {**proofs_body, 'cacheProofsSha256': cache_proofs_sha}
        cache_proofs_summary = {
            'proofsFile': 'semantic-review-cache-proofs.json',
            'cacheProofsSha256': cache_proofs_sha,
            'sharedCacheHits': sum(1 for item in sorted_proofs if item.get('source') == 'shared-cache'),
            'localCheckpointHits': sum(1 for item in sorted_proofs if item.get('source') == 'local-checkpoint'),
            'freshReviews': sum(1 for item in sorted_proofs if item.get('source') == 'fresh'),
        }
    body = {**current_header(CONTRACT), 'publicationId': request['publicationId'],
            'generationSha256': request['generationSha256'],
            'reviewProtocolFingerprint': request['reviewProtocolFingerprint'],
            'semanticProtocol': request['semanticProtocol'], 'results': results,
            'resultSetSha256': stable(results), 'passed': passed_all,
            **({'cacheProofs': cache_proofs_summary} if cache_proofs_summary is not None else {})}
    receipt = {**body, 'semanticReviewSha256': stable(body)}
    if receipt['passed']:
        if cache_proofs_doc is not None:
            proofs_path = transaction_root / 'semantic-review-cache-proofs.json'
            atomic_json(proofs_path, cache_proofs_doc, safe_root=transaction_root)
        if output.exists():
            previous = read_publication_file(output)
            value = json.loads(previous.decode('utf-8'))
            saved_header(value, CONTRACT)
            if value != receipt:
                if not is_current_header(value, CONTRACT):
                    original_sha = hashlib.sha256(previous).hexdigest()
                    archive = output.parent / 'original-formats' / f'{output.name}-{original_sha}.json'
                    write_publication_file(archive, previous)
                    if read_publication_file(output) != previous:
                        raise ValueError('原页面审查凭证在保全后发生变化')
                atomic_json(output, receipt, safe_root=transaction_root)
        else:
            atomic_json(output, receipt, safe_root=transaction_root)
    return receipt


def main(argv=None):
    require_external_runtime('historical-direct-review.py')
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('--request', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--checkpoint-dir', required=True)
    parser.add_argument('--shared-checkpoint-dir', default=None)
    parser.add_argument('--concurrency', required=True, type=int)
    args = parser.parse_args(argv)
    if not 1 <= args.concurrency <= MAX_HISTORY_REVIEW_CONCURRENCY:
        parser.error(f'--concurrency 必须为 1 到 {MAX_HISTORY_REVIEW_CONCURRENCY}')
    if args.shared_checkpoint_dir:
        result = run(args.request, args.output, args.checkpoint_dir, args.concurrency,
                     shared_checkpoint_root=args.shared_checkpoint_dir)
    else:
        result = run(args.request, args.output, args.checkpoint_dir, args.concurrency)
    print(json.dumps({'status': 'passed' if result['passed'] else 'blocked',
                      'semanticReviewSha256': result['semanticReviewSha256'],
                      'pages': len(result['results'])}, ensure_ascii=False))
    if not result['passed']:
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
