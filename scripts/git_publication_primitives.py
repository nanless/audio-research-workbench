#!/usr/bin/env python3
"""Shared Git publication primitives for Daily / Conference / History Python workflows.

Provides:
- Portal repository rename alias resolution from config/portal-remote-aliases.json
- Canonical GitHub owner/repo slug parsing
- Bounded streaming `git cat-file --batch` blob SHA-256 verification
"""

from __future__ import annotations

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('git_publication_primitives.py')
    raise SystemExit('此模块只供博客发布脚本导入。')

import hashlib
import json
import re
import subprocess
import threading
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
_ALIASES_CONFIG_PATH = ROOT / 'config' / 'portal-remote-aliases.json'


def _load_portal_rename_pair():
    data = json.loads(_ALIASES_CONFIG_PATH.read_text(encoding='utf-8'))
    pair = data.get('renamePair') or []
    if len(pair) != 2 or not all(isinstance(item, str) and '/' in item for item in pair):
        return ('nanless/audio-paper-digest-blog', 'nanless/audio-research-portal')
    return (pair[0], pair[1])


PORTAL_REPO_RENAME_PAIR = _load_portal_rename_pair()
_GITHUB_SLUG_PART_RE = re.compile(r'^[A-Za-z0-9._-]+$')


def portal_rename_remote_url_aliases(remote_url):
    """仅接受 config/portal-remote-aliases.json 中声明的同协议同主机精确别名。"""
    if not isinstance(remote_url, str) or not remote_url:
        return ()
    aliases = {remote_url}
    scp_match = re.fullmatch(r'((?:[^@/\s]+@)?[^:/\s]+:)([^/\s]+/[^/\s]+?)(\.git)?', remote_url)
    if scp_match:
        prefix, repo_slug, git_suffix = scp_match.groups()
        suffix = git_suffix or ''
        if repo_slug in PORTAL_REPO_RENAME_PAIR:
            other = (
                PORTAL_REPO_RENAME_PAIR[1]
                if repo_slug == PORTAL_REPO_RENAME_PAIR[0]
                else PORTAL_REPO_RENAME_PAIR[0]
            )
            aliases.add(f'{prefix}{other}{suffix}')
        return tuple(aliases)
    parsed = urlsplit(remote_url)
    if parsed.scheme in {'https', 'http', 'ssh'} and parsed.netloc and not parsed.query and not parsed.fragment:
        path = parsed.path
        url_match = re.fullmatch(r'/([^/\s]+/[^/\s]+?)(\.git)?', path)
        if url_match:
            repo_slug, git_suffix = url_match.groups()
            suffix = git_suffix or ''
            if repo_slug in PORTAL_REPO_RENAME_PAIR:
                other = (
                    PORTAL_REPO_RENAME_PAIR[1]
                    if repo_slug == PORTAL_REPO_RENAME_PAIR[0]
                    else PORTAL_REPO_RENAME_PAIR[0]
                )
                aliases.add(remote_url[:-len(path)] + f'/{other}{suffix}')
    return tuple(aliases)


def parse_canonical_github_slug(remote_url):
    """提取规范 GitHub 仓库的 owner/repo；仅接受 github.com 的 HTTPS 或 SSH。"""
    if not isinstance(remote_url, str) or not remote_url:
        return None
    slug = None
    scp_match = re.fullmatch(r'git@([Gg][Ii][Tt][Hh][Uu][Bb]\.[Cc][Oo][Mm]):([^/\s]+)/([^/\s]+?)(\.git)?', remote_url)
    if scp_match:
        owner, repo = scp_match.group(2), scp_match.group(3)
        slug = (owner, repo)
    else:
        parsed = urlsplit(remote_url)
        if parsed.query or parsed.fragment or not parsed.netloc:
            return None
        host = (parsed.hostname or '').lower()
        if host != 'github.com':
            return None
        if parsed.scheme == 'https':
            if parsed.username is not None or parsed.password is not None or parsed.port is not None:
                return None
        elif parsed.scheme == 'ssh':
            if parsed.username != 'git' or parsed.password is not None or parsed.port not in (None, 443):
                return None
        else:
            return None
        path_match = re.fullmatch(r'/([^/\s]+)/([^/\s]+?)(\.git)?', parsed.path)
        if not path_match:
            return None
        slug = (path_match.group(1), path_match.group(2))
    owner, repo = slug
    if (
        owner in {'.', '..'}
        or repo in {'.', '..'}
        or repo.lower().endswith('.git')
        or not _GITHUB_SLUG_PART_RE.fullmatch(owner)
        or not _GITHUB_SLUG_PART_RE.fullmatch(repo)
    ):
        return None
    return f'{owner}/{repo}'


def _default_drain_stream(stream, limit=65536):
    if stream is None:
        return b''
    chunks = []
    remaining = limit
    while True:
        chunk = stream.read(4096)
        if not chunk:
            break
        if remaining > 0:
            chunks.append(chunk[:remaining])
            remaining -= len(chunk)
    return b''.join(chunks)


def batch_blob_sha256s(
    repo,
    object_specs,
    *,
    root=ROOT,
    env=None,
    timeout=30,
    error_cls=RuntimeError,
    drain_fn=None,
    popen_fn=None,
):
    """单次流式 git cat-file --batch 批量计算 blob SHA-256，不把大文件整批缓存在内存。"""
    unique_specs = []
    seen = set()
    for spec in object_specs:
        if not isinstance(spec, str) or not spec or '\n' in spec or '\r' in spec or '\0' in spec:
            raise error_cls('Git cat-file 批量对象标识非法')
        if spec not in seen:
            seen.add(spec)
            unique_specs.append(spec)
    if not unique_specs:
        return {}
    command = ['git', '-C', str(repo), 'cat-file', '--batch']
    timed_out = threading.Event()
    stderr_chunks = []
    write_errors = []
    drain = drain_fn or _default_drain_stream
    spawn = popen_fn or subprocess.Popen
    try:
        proc = spawn(
            command, cwd=root, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    except (OSError, subprocess.SubprocessError):
        raise error_cls('Git cat-file --batch 子进程无法启动') from None

    def _kill_on_timeout():
        timed_out.set()
        try:
            proc.kill()
        except OSError:
            pass

    def _write_specs():
        try:
            for spec in unique_specs:
                proc.stdin.write((spec + '\n').encode('utf-8'))
            proc.stdin.flush()
        except OSError as exc:
            write_errors.append(exc)
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    timer = threading.Timer(timeout, _kill_on_timeout)
    timer.daemon = True
    timer.start()
    writer_thread = threading.Thread(target=_write_specs, daemon=True)
    stderr_thread = threading.Thread(
        target=lambda: stderr_chunks.append(drain(proc.stderr)),
        daemon=True,
    )
    writer_thread.start()
    stderr_thread.start()
    results = {}
    parse_error = None
    terminated_by_parser = False
    try:
        stdout = proc.stdout
        for spec in unique_specs:
            header = stdout.readline()
            if not header or not header.endswith(b'\n'):
                raise error_cls('Git cat-file --batch 响应提前截断')
            trimmed = header[:-1]
            if trimmed.endswith(b' missing') or trimmed.endswith(b' ambiguous'):
                results[spec] = None
                continue
            parts = trimmed.split(b' ')
            if len(parts) != 3:
                raise error_cls('Git cat-file --batch 响应头格式非法')
            _, obj_type, size_bytes = parts
            try:
                size = int(size_bytes)
            except ValueError as exc:
                raise error_cls('Git cat-file --batch 对象长度非法') from exc
            if size < 0:
                raise error_cls('Git cat-file --batch 对象长度非法')
            hasher = hashlib.sha256()
            remaining = size
            while remaining > 0:
                chunk = stdout.read(min(remaining, 262144))
                if not chunk:
                    raise error_cls('Git cat-file --batch 对象正文提前截断')
                hasher.update(chunk)
                remaining -= len(chunk)
            trailer = stdout.read(1)
            if trailer != b'\n':
                raise error_cls('Git cat-file --batch 对象尾换行缺失')
            results[spec] = hasher.hexdigest() if obj_type == b'blob' else None
    except BaseException as exc:
        parse_error = exc
    finally:
        try:
            if proc.stdout is not None:
                proc.stdout.close()
        except OSError:
            pass
        if parse_error is not None and proc.poll() is None:
            terminated_by_parser = True
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=max(1, timeout))
        except subprocess.TimeoutExpired:
            _kill_on_timeout()
            proc.wait()
        timer.cancel()
        writer_thread.join(timeout=5)
        stderr_thread.join(timeout=5)
    if timed_out.is_set() or (not terminated_by_parser and (type(proc.returncode) is not int or proc.returncode < 0)):
        raise error_cls('Git 子进程未完整正常退出（期限、信号或输出限制）')
    if write_errors and (parse_error is None or '提前截断' in str(parse_error)):
        raise error_cls(f'Git cat-file --batch 输入写入失败: {write_errors[0]}')
    if parse_error is not None:
        raise parse_error
    if proc.returncode != 0:
        raise error_cls(f'Git cat-file 失败（exit {proc.returncode}）')
    return results


__all__ = [
    'PORTAL_REPO_RENAME_PAIR',
    'portal_rename_remote_url_aliases',
    'parse_canonical_github_slug',
    'batch_blob_sha256s',
]
