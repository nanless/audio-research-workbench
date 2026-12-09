#!/usr/bin/env python3
"""把一个已完成的会议流程作为独立的博客增量发布出去。"""

from project_env import load_project_env

import argparse
import hashlib
import inspect
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import io
import tarfile
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

from blog_repository_lock import assert_blog_lock_held, shared_blog_repository_lock
from blog_entry_loader import load_publish_to_blog
from conference_publication_figure_view import (matches_relocated_repo_path,
                                                relocate_path_within_root)
from publish_common import (PublishLLMUnavailable, run_bounded_llm_tasks, classify_review_failure,
                            unchanged_content_rejection_blocks_retry,
                            interpret_readonly_text_unit, with_llm_usage_context)
from project_env import VCS_CHILD_ENV_KEYS, build_child_process_env
from runtime_guard import require_external_runtime, require_workspace_role
from conference_publication_gate import (inspect_html, verify_publication_urls, validate_png, fetch_public,
                                         mechanical_gate_header, has_mechanical_gate_format, GATE_CONTRACT)
from tag_catalog_publication import validate_published_tag_catalog
from tag_presentation import (TAG_HIERARCHY_START, TAG_HIERARCHY_END,
                              mask_verified_tag_hierarchy_for_quality)
import protocol_codec as protocols


ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / 'data' / 'runtime'
PROCESS_ROOT = RUNTIME / 'conference-processes'
PAGE_ROOT = RUNTIME / 'conference-page-staging'
AGGREGATE_ROOT = RUNTIME / 'conference-aggregates'
PUBLICATION_ROOT = RUNTIME / 'conference-publications'
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
SHA_RE = re.compile(r'^[0-9a-f]{64}$')


class ConferencePublicationError(RuntimeError):
    pass


PORTAL_REPO_RENAME_PAIR = (
    'nanless/audio-paper-digest-blog',
    'nanless/audio-research-portal',
)


def _portal_rename_remote_url_aliases(remote_url):
    """仅接受 nanless/audio-paper-digest-blog <-> nanless/audio-research-portal 同协议同主机的精确别名。"""
    if not isinstance(remote_url, str) or not remote_url:
        return ()
    aliases = {remote_url}
    scp_match = re.fullmatch(r'((?:[^@/\s]+@)?[^:/\s]+:)([^/\s]+/[^/\s]+?)(\.git)?', remote_url)
    if scp_match:
        prefix, repo_slug, git_suffix = scp_match.groups()
        suffix = git_suffix or ''
        if repo_slug in PORTAL_REPO_RENAME_PAIR:
            other = (PORTAL_REPO_RENAME_PAIR[1] if repo_slug == PORTAL_REPO_RENAME_PAIR[0]
                     else PORTAL_REPO_RENAME_PAIR[0])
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
                other = (PORTAL_REPO_RENAME_PAIR[1] if repo_slug == PORTAL_REPO_RENAME_PAIR[0]
                         else PORTAL_REPO_RENAME_PAIR[0])
                aliases.add(remote_url[:-len(path)] + f'/{other}{suffix}')
    return tuple(aliases)


_GITHUB_SLUG_PART_RE = re.compile(r'^[A-Za-z0-9._-]+$')


def _parse_canonical_github_slug(remote_url):
    """提取规范 GitHub 仓库的 (owner, repo)；仅接受 github.com 的 HTTPS 或 SSH。"""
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
    if owner in {'.', '..'} or repo in {'.', '..'} or repo.lower().endswith('.git') \
            or not _GITHUB_SLUG_PART_RE.fullmatch(owner) or not _GITHUB_SLUG_PART_RE.fullmatch(repo):
        return None
    return f'{owner}/{repo}'


def _github_transport_url_aliases(remote_url):
    """同一 github.com owner/repo 在规范 HTTPS 与 SSH 传输形式之间视为等价。"""
    slug = _parse_canonical_github_slug(remote_url)
    if not slug:
        return ()
    return (
        f'https://github.com/{slug}',
        f'https://github.com/{slug}.git',
        f'git@github.com:{slug}',
        f'git@github.com:{slug}.git',
        f'ssh://git@github.com/{slug}',
        f'ssh://git@github.com/{slug}.git',
        f'ssh://git@github.com:443/{slug}',
        f'ssh://git@github.com:443/{slug}.git',
    )


def remote_identity_matches(snapshot, expected_identity):
    if not isinstance(snapshot, dict) or not isinstance(expected_identity, str):
        return False
    if snapshot.get('remoteIdentitySha256') == expected_identity:
        return True
    remote_url = snapshot.get('remoteUrl')
    for alias_url in (*_portal_rename_remote_url_aliases(remote_url),
                      *_github_transport_url_aliases(remote_url)):
        if sha_bytes(alias_url.encode('utf-8')) == expected_identity:
            return True
    return False


def resolve_runtime_source_path(recorded_path):
    relocated = relocate_path_within_root(recorded_path, RUNTIME)
    return relocated if relocated is not None else Path(recorded_path)


def records_match_relocated(saved_records, live_records):
    if saved_records == live_records:
        return True
    if not isinstance(saved_records, list) or not isinstance(live_records, list) \
            or len(saved_records) != len(live_records):
        return False
    for saved, live in zip(saved_records, live_records):
        if not isinstance(saved, dict) or not isinstance(live, dict) or set(saved) != set(live):
            return False
        for key in saved:
            if key == 'sourcePath':
                if not matches_relocated_repo_path(saved[key], live[key]):
                    return False
            elif saved[key] != live[key]:
                return False
    return True


@contextmanager
def shared_publication_repository_locks(repo, images, *, blog_owner, image_owner):
    """按固定顺序 (repo, images) 加锁，两路径指向同一仓库时避免自死锁。"""
    with shared_blog_repository_lock(repo, owner=blog_owner) as blog_lock:
        if Path(images).resolve() == Path(repo).resolve():
            yield (blog_lock,)
        else:
            with shared_blog_repository_lock(images, owner=image_owner) as image_lock:
                yield (blog_lock, image_lock)


def record_header(value, name, tag_field='contract'):
    if not protocols.has_valid_header(value, name, tag_field):
        raise ConferencePublicationError(f'{name} 的格式声明无效')
    return protocols.record_header(value[tag_field], name, value.get('schemaFingerprint'))


def record_format(value, name, tag_field='contract'):
    record_header(value, name, tag_field)
    return protocols.format(value[tag_field], name, value.get('schemaFingerprint'))


def current_header(name):
    return protocols.record_header(protocols.contract(name), name)


def has_transaction_header(value, name):
    # These specific transaction families originally stored an integer version
    # beside one shared contract. The selected family supplies its exact header;
    # this helper does not infer another family or alter the original record.
    if not isinstance(value, dict):
        return False
    field = 'contract' if value.get('contract') == protocols.contract(name) else 'version'
    return protocols.has_valid_header(value, name, field)


def transaction_format(value, name):
    field = 'contract' if isinstance(value, dict) and value.get('contract') == protocols.contract(name) else 'version'
    return record_format(value, name, field)


def external_image_generation(value):
    return transaction_format(value, 'conference-blog-generation') == 'external-images'


class ConferenceContentReviewFailure(ConferencePublicationError):
    """A saved page-level rejection; other pages may finish their normal pass."""
    def __init__(self, message, result):
        super().__init__(message)
        self.result = result


def stable(value):
    def normalize(item):
        if isinstance(item, list):
            return [normalize(child) for child in item]
        if isinstance(item, dict):
            return {key: normalize(item[key]) for key in sorted(item)}
        return item

    return hashlib.sha256(json.dumps(normalize(value), ensure_ascii=False,
                                     separators=(',', ':')).encode('utf-8')).hexdigest()


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


CONFERENCE_IMAGE_RE = re.compile(r'!\[[^\n]*?\]\(([^)\s]+)(?:\s+[^)]*)?\)')
IMAGE_REPO_DEFAULT = Path.home() / 'code' / 'github_repos' / 'audio-paper-digest-images'
IMAGE_BASE_URL = os.environ.get(
    'PAPER_DIGEST_IMAGE_BASE_URL',
    'https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main',
).rstrip('/')


def conference_asset_path_from_url(url):
    parsed = urlsplit(str(url))
    if parsed.scheme or parsed.netloc:
        base = urlsplit(IMAGE_BASE_URL)
        base_path = base.path.rstrip('/')
        if (parsed.scheme, parsed.netloc.lower()) != (base.scheme, (base.netloc or '').lower()) \
                or not parsed.path.startswith(f'{base_path}/'):
            return None
        relative = parsed.path[len(base_path) + 1:]
        parts = tuple(Path(relative).parts)
        if len(parts) != 3:
            return None
        return Path('static', 'images', 'conference', *parts).as_posix()
    parts = tuple(Path(parsed.path.lstrip('/')).parts)
    try:
        image_index = parts.index('images')
    except ValueError:
        return None
    if image_index + 3 >= len(parts) or parts[image_index + 1] != 'conference':
        return None
    return Path('static', *parts[image_index:]).as_posix()


def parse_json_bytes(data, filename):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ConferencePublicationError(f'JSON 存在重复键: {filename}: {key}')
            result[key] = value
        return result

    try:
        return json.loads(data.decode('utf-8'), object_pairs_hook=pairs)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ConferencePublicationError(f'JSON 无法安全读取: {filename}: {exc}') from exc


def read_json(filename):
    return parse_json_bytes(read_bytes(filename), filename)


def read_bytes(filename):
    filename = Path(filename)
    try:
        info = filename.lstat()
        if not filename.is_file() or filename.is_symlink() or info.st_nlink != 1:
            raise ConferencePublicationError(f'文件必须是普通单链接文件: {filename}')
        return filename.read_bytes()
    except FileNotFoundError as exc:
        raise ConferencePublicationError(f'缺少文件: {filename}') from exc


def write_exact(filename, data, mode=0o600, *, sync=True):
    filename = Path(filename)
    filename.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if filename.exists():
        if read_bytes(filename) != data:
            raise ConferencePublicationError(f'拒绝覆盖不同字节: {filename}')
        return False
    if not sync:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
        try:
            fd = os.open(filename, flags, mode)
        except FileExistsError:
            if read_bytes(filename) != data:
                raise ConferencePublicationError(f'并发写入产生不同字节: {filename}')
            return False
        try:
            os.fchmod(fd, mode)
            view = memoryview(data)
            written = 0
            while written < len(data):
                count = os.write(fd, view[written:])
                if count <= 0:
                    raise ConferencePublicationError(f'临时目标短写: {filename}')
                written += count
        finally:
            os.close(fd)
        return True
    # 先把完整内容写入临时 inode 并 fsync，再原子地链接到位。这样临时写入
    # 失败时最终凭证或 PNG 不会留下半成品；O_NOFOLLOW 与不覆盖的链接方式
    # 同时守住了可信边界。
    fd, temporary = tempfile.mkstemp(prefix=f'.{filename.name}.', dir=filename.parent)
    try:
        os.fchmod(fd, mode)
        try:
            with os.fdopen(fd, 'wb', closefd=False) as stream:
                stream.write(data)
                stream.flush()
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.link(temporary, filename)
        except FileExistsError:
            if read_bytes(filename) != data:
                raise ConferencePublicationError(f'并发写入产生不同字节: {filename}')
            return False
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        directory_fd = os.open(filename.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    return True


def _write_transient_stream(target, source_stream, *, mode=0o644):
    """向临时目录流式写入普通文件：保留 O_CREAT|O_EXCL|O_NOFOLLOW，跳过无意义 fsync。"""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(target, flags, mode)
    except FileExistsError as exc:
        raise ConferencePublicationError(f'Hugo 基线包含重复归档路径: {target.name}') from exc
    try:
        os.fchmod(fd, mode)
        while True:
            chunk = source_stream.read(262144)
            if not chunk:
                break
            view = memoryview(chunk)
            written = 0
            while written < len(chunk):
                count = os.write(fd, view[written:])
                if count <= 0:
                    raise ConferencePublicationError(f'Hugo 基线流式写入短写: {target.name}')
                written += count
    finally:
        os.close(fd)


def rewrite_unpublished_receipt(filename, data, label, invariant):
    """博客基线安全前移后，重新绑定尚未发布的凭证。"""
    filename = Path(filename)
    if not filename.exists():
        return write_exact(filename, data)
    if read_bytes(filename) == data:
        return False
    if (filename.parent / 'publish.json').exists():
        raise ConferencePublicationError(
            f'已发布会议凭证不可重签，拒绝覆盖不同字节: {filename}'
        )
    previous = read_json(filename)
    if not invariant(previous):
        raise ConferencePublicationError(
            f'{label} 与当前会议内容不一致，拒绝重签: {filename}'
        )
    previous_bytes = read_bytes(filename)
    archive = filename.with_name(
        f'{filename.stem}.superseded-{sha_bytes(previous_bytes)[:12]}{filename.suffix}'
    )
    write_exact(archive, previous_bytes)
    replace_exact(filename, data, mode=0o600)
    return True


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def safe_uuid(value, label):
    if not UUID_RE.fullmatch(value or ''):
        raise ConferencePublicationError(f'{label} 不是 UUID v4')
    return value


def safe_relative(value, label):
    path = Path(value or '')
    safe_parts = all(re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in path.parts)
    is_page = path.parts[:2] == ('content', 'posts') and len(path.parts) == 3 and path.suffix == '.md'
    is_asset = path.parts[:3] == ('static', 'images', 'conference') and len(path.parts) == 6 \
        and path.suffix == '.png' and re.fullmatch(r'[a-f0-9]{12}', path.parts[4] or '') \
        and re.fullmatch(r'figure-\d+\.png', path.parts[5] or '')
    is_sidecar = path.parts[:3] in {('static', 'data', 'papers'), ('static', 'client', 'papers')} and len(path.parts) == 6 \
        and re.fullmatch(r'\d{4}-\d{2}-\d{2}', path.parts[3]) \
        and re.fullmatch(r'conference-[a-f0-9]{24}', path.parts[4]) \
        and path.parts[5] in CONFERENCE_WORKBENCH_NAMES
    if path.is_absolute() or '..' in path.parts or not safe_parts \
            or not (is_page or is_asset or is_sidecar):
        raise ConferencePublicationError(f'{label} 不是安全的会议 Markdown/图片/研究导出路径: {value}')
    return path.as_posix()


def under(root, relative, label):
    root = Path(root).resolve(strict=True)
    target = root / relative
    cursor = root
    for part in Path(relative).parts:
        cursor = cursor / part
        if cursor.exists() and cursor.is_symlink():
            raise ConferencePublicationError(f'{label} 路径包含符号链接: {target}')
    if target.parent.resolve() != target.parent:
        raise ConferencePublicationError(f'{label} 父目录无法解析: {target}')
    return target


@lru_cache(maxsize=1)
def _git_process_runtime():
    # 缓存执行器模块，不缓存 Git 结果；不修改日更发布器的仓库或其它全局配置。
    return load_publish_to_blog()


def _drain_stream_bounded(stream, limit=65536):
    chunks = []
    remaining = limit
    try:
        while True:
            data = stream.read(4096)
            if not data:
                break
            if remaining > 0:
                chunks.append(data[:remaining])
                remaining -= len(data[:remaining])
    except OSError:
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass
    return b''.join(chunks)


def git(repo, *args, check=True, binary=False, stream_handler=None):
    env = build_child_process_env(allowed_keys=VCS_CHILD_ENV_KEYS)
    runtime = _git_process_runtime()
    kind = 'ARCHIVE' if args[0] == 'archive' else 'COMMIT' if args[0] == 'commit' else 'NETWORK' if args[0] in (
        'push', 'fetch', 'pull', 'clone', 'ls-remote') else 'LOCAL'
    timeout = runtime._bounded_positive_seconds(
        f'PD_GIT_{kind}_TIMEOUT_SECONDS', 180 if kind == 'ARCHIVE' else getattr(runtime, f'GIT_{kind}_TIMEOUT_SECONDS'),
        5 if kind == 'LOCAL' else 10, 300 if kind == 'LOCAL' else 900)
    command = ['git', '-C', str(repo), *args]
    if stream_handler is not None:
        timed_out = threading.Event()
        stderr_chunks = []
        try:
            proc = subprocess.Popen(
                command, cwd=ROOT, env=env,
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
        except (OSError, subprocess.SubprocessError):
            raise ConferencePublicationError('Git 子进程无法完整执行') from None

        def _kill_on_timeout():
            timed_out.set()
            try:
                proc.kill()
            except OSError:
                pass

        timer = threading.Timer(timeout, _kill_on_timeout)
        timer.daemon = True
        timer.start()
        stderr_thread = threading.Thread(
            target=lambda: stderr_chunks.append(_drain_stream_bounded(proc.stderr)),
            daemon=True,
        )
        stderr_thread.start()
        handler_error = None
        try:
            stream_handler(proc.stdout)
        except BaseException as exc:
            handler_error = exc
        finally:
            try:
                if proc.stdout is not None:
                    proc.stdout.close()
            except OSError:
                pass
            if handler_error is not None and proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    try:
                        proc.kill()
                    except OSError:
                        pass
                    proc.wait()
            else:
                try:
                    proc.wait(timeout=max(1, timeout))
                except subprocess.TimeoutExpired:
                    _kill_on_timeout()
                    proc.wait()
            timer.cancel()
            stderr_thread.join(timeout=5)
        if isinstance(handler_error, ConferencePublicationError):
            raise handler_error
        if timed_out.is_set() or type(proc.returncode) is not int or proc.returncode < 0:
            raise ConferencePublicationError('Git 子进程未完整正常退出（期限、信号或输出限制）')
        if check and proc.returncode != 0:
            raise ConferencePublicationError(f'Git {args[0]} 失败（exit {proc.returncode}）')
        if handler_error is not None:
            raise handler_error
        stderr_bytes = stderr_chunks[0] if stderr_chunks else b''
        stderr_out = stderr_bytes if binary else io.TextIOWrapper(io.BytesIO(stderr_bytes)).read()
        return subprocess.CompletedProcess(command, proc.returncode, b'' if binary else '', stderr_out)
    delays = (30, 60, 60, None) if args[0] == 'ls-remote' else (None,)
    for delay in delays:
        try:
            raw = runtime._run_bounded_subprocess(
                command, cwd=ROOT, env=env, timeout_seconds=timeout,
                text=False, check=False, max_output_bytes=(1024 if kind == 'ARCHIVE' else 128) * 1024 * 1024)
        except (OSError, subprocess.SubprocessError):
            raise ConferencePublicationError('Git 子进程无法完整执行') from None
        if delay is None or raw.returncode != 128 or raw.timed_out or raw.output_truncated \
                or b'SSL_ERROR_SYSCALL' not in raw.stderr:
            break
        print(f'[publish-conference] Git 远端查询连接中断，{delay}s 后重新核验。', file=sys.stderr, flush=True)
        time.sleep(delay)
    if raw.timed_out or raw.output_truncated or type(raw.returncode) is not int or raw.returncode < 0:
        raise ConferencePublicationError('Git 子进程未完整正常退出（期限、信号或输出限制）')
    def output(value):
        # 与 subprocess.run(text=True) 一样，严格 locale 解码并归一 CRLF/CR。
        return value if binary else io.TextIOWrapper(io.BytesIO(value)).read()
    result = subprocess.CompletedProcess(command, raw.returncode, output(raw.stdout), output(raw.stderr))
    if check and result.returncode != 0:
        # 远端 URL 和 Git stderr 里可能带凭据。
        raise ConferencePublicationError(f'Git {args[0]} 失败（exit {result.returncode}）')
    return result


def _tree_entries(repo, tree):
    """单次 git ls-tree -r -t -z 列出整棵树的 (mode, kind, oid) 映射。"""
    raw = git(repo, 'ls-tree', '-r', '-t', '-z', tree, binary=True).stdout
    entries = {}
    for item in raw.split(b'\0'):
        if not item:
            continue
        tab = item.find(b'\t')
        if tab < 0:
            raise ConferencePublicationError(f'Git ls-tree 记录格式非法: {tree}')
        meta = item[:tab].decode('ascii', 'strict').split(' ')
        if len(meta) != 3:
            raise ConferencePublicationError(f'Git ls-tree 元数据格式非法: {tree}')
        rel_path = item[tab + 1:].decode('utf-8', 'surrogateescape')
        entries[rel_path] = (meta[0], meta[1], meta[2])
    return entries


def _batch_blob_sha256s(repo, object_specs):
    """单次流式 git cat-file --batch 批量计算 blob SHA-256，不把大文件整批缓存在内存。"""
    unique_specs = []
    seen = set()
    for spec in object_specs:
        if not isinstance(spec, str) or not spec or '\n' in spec or '\r' in spec or '\0' in spec:
            raise ConferencePublicationError('Git cat-file 批量对象标识非法')
        if spec not in seen:
            seen.add(spec)
            unique_specs.append(spec)
    if not unique_specs:
        return {}
    env = build_child_process_env(allowed_keys=VCS_CHILD_ENV_KEYS)
    runtime = _git_process_runtime()
    timeout = runtime._bounded_positive_seconds(
        'PD_GIT_LOCAL_TIMEOUT_SECONDS', getattr(runtime, 'GIT_LOCAL_TIMEOUT_SECONDS', 30), 5, 300)
    command = ['git', '-C', str(repo), 'cat-file', '--batch']
    timed_out = threading.Event()
    stderr_chunks = []
    write_errors = []
    try:
        proc = subprocess.Popen(
            command, cwd=ROOT, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    except (OSError, subprocess.SubprocessError):
        raise ConferencePublicationError('Git cat-file --batch 子进程无法启动') from None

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
        target=lambda: stderr_chunks.append(_drain_stream_bounded(proc.stderr)),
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
                raise ConferencePublicationError('Git cat-file --batch 响应提前截断')
            trimmed = header[:-1]
            if trimmed.endswith(b' missing') or trimmed.endswith(b' ambiguous'):
                results[spec] = None
                continue
            parts = trimmed.split(b' ')
            if len(parts) != 3:
                raise ConferencePublicationError('Git cat-file --batch 响应头格式非法')
            _, obj_type, size_bytes = parts
            try:
                size = int(size_bytes)
            except ValueError as exc:
                raise ConferencePublicationError('Git cat-file --batch 对象长度非法') from exc
            if size < 0:
                raise ConferencePublicationError('Git cat-file --batch 对象长度非法')
            hasher = hashlib.sha256()
            remaining = size
            while remaining > 0:
                chunk = stdout.read(min(remaining, 262144))
                if not chunk:
                    raise ConferencePublicationError('Git cat-file --batch 对象正文提前截断')
                hasher.update(chunk)
                remaining -= len(chunk)
            trailer = stdout.read(1)
            if trailer != b'\n':
                raise ConferencePublicationError('Git cat-file --batch 对象尾换行缺失')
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
        raise ConferencePublicationError('Git 子进程未完整正常退出（期限、信号或输出限制）')
    if write_errors and (parse_error is None or '提前截断' in str(parse_error)):
        raise ConferencePublicationError(f'Git cat-file --batch 输入写入失败: {write_errors[0]}')
    if parse_error is not None:
        raise parse_error
    if proc.returncode != 0:
        raise ConferencePublicationError(f'Git cat-file 失败（exit {proc.returncode}）')
    return results


def _batch_blobs_match(repo, tree, records):
    """批量校验一组记录在目标 tree 中是否均为 100644 blob 且 SHA-256 一致。"""
    if not records:
        return {}
    entries = _tree_entries(repo, tree)
    candidate_oids = []
    for record in records:
        entry = entries.get(record['path'])
        if entry is not None and entry[0] == '100644' and entry[1] == 'blob':
            candidate_oids.append(entry[2])
    oid_shas = _batch_blob_sha256s(repo, candidate_oids)
    matched = {}
    for record in records:
        path = record['path']
        entry = entries.get(path)
        matched[path] = (
            entry is not None
            and entry[0] == '100644'
            and entry[1] == 'blob'
            and oid_shas.get(entry[2]) == record['sourceSha256']
        )
    return matched


def blob_sha(repo, revision, path):
    """对 Git 里的字节求哈希，不碰可能不一致的工作区文件（PNG 同样适用）。"""
    result = git(repo, 'show', f'{revision}:{path}', check=False, binary=True)
    if result.returncode:
        raise ConferencePublicationError(f'Git blob 不可读: {revision}:{path}')
    return sha_bytes(result.stdout)


def verify_blobs(repo, revision, records):
    if not records:
        return
    if revision == '':
        specs = [f':{record["path"]}' for record in records]
        shas = _batch_blob_sha256s(repo, specs)
        for record in records:
            actual = shas.get(f':{record["path"]}')
            if actual is None:
                raise ConferencePublicationError(f'Git blob 不可读: {revision}:{record["path"]}')
            if actual != record['sourceSha256']:
                raise ConferencePublicationError(
                    f'Git {revision} blob SHA 不一致: {record["path"]}，实际 {actual}，'
                    f'期望 {record["sourceSha256"]}')
        return
    entries = _tree_entries(repo, revision)
    oids = []
    for record in records:
        entry = entries.get(record['path'])
        if entry is None or entry[1] != 'blob':
            raise ConferencePublicationError(f'Git blob 不可读: {revision}:{record["path"]}')
        oids.append(entry[2])
    shas = _batch_blob_sha256s(repo, oids)
    for record in records:
        entry = entries[record['path']]
        actual = shas.get(entry[2])
        if actual is None:
            raise ConferencePublicationError(f'Git blob 不可读: {revision}:{record["path"]}')
        if actual != record['sourceSha256']:
            raise ConferencePublicationError(
                f'Git {revision} blob SHA 不一致: {record["path"]}，实际 {actual}，'
                f'期望 {record["sourceSha256"]}')


def verify_own_commit(repo, commit, base, records):
    delta = sorted(expected_delta(repo, base, records))
    if commit == base:
        if delta:
            raise ConferencePublicationError('提交仍为基线但存在待发布 delta')
    else:
        parents = git(repo, 'rev-list', '--parents', '-n', '1', commit).stdout.split()
        changed = git(repo, 'diff', '--name-only', base, commit).stdout.splitlines()
        if parents != [commit, base] or sorted(changed) != delta:
            raise ConferencePublicationError(
                f'恢复 commit 的 parent 或精确 delta 不匹配：parent={parents}，'
                f'期望 [{commit}, {base}]；diff 文件={sorted(changed)}，期望 {delta}')
    verify_blobs(repo, commit, records)


def commit_exact_delta(repo, records, base, remote_before, identity, message):
    snapshot = remote_snapshot(repo)
    if not remote_identity_matches(snapshot, identity):
        raise ConferencePublicationError('remote identity 漂移')
    head = snapshot['head']
    delta = sorted(expected_delta(repo, base, records))
    cached = git(repo, 'diff', '--cached', '--name-only').stdout.splitlines()
    if not set(cached).issubset(delta):
        raise ConferencePublicationError(f'已有非本次 staged 文件: {cached}')
    # 在 git add 悄悄替换之前，先把暂存区里的旧字节挡掉。
    verify_blobs(repo, '', [record for record in records if record['path'] in cached])
    if head != base:
        verify_own_commit(repo, head, base, records)
        if cached:
            raise ConferencePublicationError('已提交事务仍有 staged 修改')
    elif delta:
        if snapshot['remoteMain'] != remote_before or remote_before != base:
            raise ConferencePublicationError('未提交事务的远端基线漂移')
        git(repo, 'add', '--', *delta)
        staged = git(repo, 'diff', '--cached', '--name-only').stdout.splitlines()
        if sorted(staged) != delta:
            raise ConferencePublicationError(
                f'staged delta 与本次变更不一致：暂存区 {sorted(staged)}，期望 {delta}')
        verify_blobs(repo, '', records)
        git(repo, 'commit', '-m', message)
        head = git(repo, 'rev-parse', 'HEAD').stdout.strip().lower()
    verify_own_commit(repo, head, base, records)
    before_push = remote_snapshot(repo)
    if before_push['head'] != head or not remote_identity_matches(before_push, identity) \
            or before_push['remoteMain'] not in (remote_before, head):
        raise ConferencePublicationError('推送前远端或 HEAD 漂移')
    if before_push['remoteMain'] != head:
        git(repo, 'push', 'origin', 'HEAD:main')
    after = remote_snapshot(repo)
    if after['head'] != head or after['remoteMain'] != head \
            or not remote_identity_matches(after, identity):
        raise ConferencePublicationError('推送后远端 OID 或 identity 不匹配')
    verify_own_commit(repo, head, base, records)
    return {'commit': head, 'snapshot': after, 'deltaPaths': delta}


def blog_repo():
    raw = os.environ.get('PAPER_DIGEST_BLOG_REPO', '')
    if not raw:
        raise ConferencePublicationError('PAPER_DIGEST_BLOG_REPO 未配置')
    repo = Path(os.path.expanduser(raw)).resolve(strict=True)
    if not repo.is_dir():
        raise ConferencePublicationError(f'博客仓库不是目录: {repo}')
    if git(repo, 'rev-parse', '--is-inside-work-tree').stdout.strip() != 'true':
        raise ConferencePublicationError(f'博客仓库不是 Git worktree: {repo}')
    return repo


def image_repo():
    raw = os.environ.get('PAPER_DIGEST_IMAGE_REPO', str(IMAGE_REPO_DEFAULT))
    repo = Path(os.path.expanduser(raw)).resolve(strict=True)
    if not repo.is_dir():
        raise ConferencePublicationError(f'图片仓库不是目录: {repo}')
    if git(repo, 'rev-parse', '--is-inside-work-tree').stdout.strip() != 'true':
        raise ConferencePublicationError(f'图片仓库不是 Git worktree: {repo}')
    return repo


def safe_image_relative(value, label):
    path = Path(value or '')
    safe_parts = all(re.fullmatch(r'[A-Za-z0-9._-]+', part) for part in path.parts)
    valid = len(path.parts) == 3 and re.fullmatch(r'[a-z0-9-]+', path.parts[0] or '') \
        and re.fullmatch(r'[a-f0-9]{12}', path.parts[1] or '') \
        and re.fullmatch(r'figure-\d+\.png', path.parts[2] or '')
    if path.is_absolute() or '..' in path.parts or not safe_parts or not valid:
        raise ConferencePublicationError(f'{label} 不是安全的图片仓库路径: {value}')
    return path.as_posix()


def remote_snapshot(repo):
    branch = git(repo, 'branch', '--show-current').stdout.strip()
    head = git(repo, 'rev-parse', 'HEAD').stdout.strip().lower()
    push_urls = git(repo, 'remote', 'get-url', '--push', '--all', 'origin').stdout.splitlines()
    if len(push_urls) != 1 or not push_urls[0].strip():
        raise ConferencePublicationError('origin 必须只有一个 push URL，拒绝多目标发布')
    remote_url = push_urls[0].strip()
    # origin 的 fetch URL 可能不同。要查的是我们绑定身份的那个确切推送目标，
    # 而不是 fetch 远端（它可能已经领先）。
    remote = git(repo, 'ls-remote', '--', remote_url, 'refs/heads/main').stdout.strip().split()
    if branch != 'main' or not re.fullmatch(r'[0-9a-f]{40}', head) or not remote_url \
            or len(remote) != 2 or remote[1] != 'refs/heads/main':
        raise ConferencePublicationError('博客仓库必须位于 main 且有可验证的 origin/main')
    remote_oid = remote[0].lower()
    if not re.fullmatch(r'[0-9a-f]{40}', remote_oid):
        raise ConferencePublicationError('origin/main OID 非法')
    return {'branch': branch, 'head': head, 'remoteName': 'origin',
            'remoteUrl': remote_url, 'remoteMain': remote_oid,
            'remoteIdentitySha256': sha_bytes(remote_url.encode('utf-8'))}


def _validate_aggregate_tag_format(manifest):
    """在原汇总内容与完成记录核验后，检查版本及标签字段的保存格式。"""
    saved_format = record_format(manifest, 'conference-aggregate-staging')
    current = saved_format == 'tag-catalog'
    if not current and saved_format != 'taxonomy':
        raise ConferencePublicationError('会议汇总的保存格式不受支持')
    for old_key, new_key in (('taxonomy', 'tagMetadata'),
                             ('taxonomyHierarchy', 'tagHierarchy')):
        if old_key in manifest and new_key in manifest:
            raise ConferencePublicationError(
                f'会议汇总不能混用新旧标签字段。{old_key} 与 {new_key} 同时存在。')
        if (old_key if current else new_key) in manifest:
            raise ConferencePublicationError(
                f'会议汇总的标签字段与保存格式不一致。{saved_format} 时只允许 '
                f'{new_key if current else old_key}。')
        if current and new_key not in manifest:
            raise ConferencePublicationError(
                f'新版会议汇总缺少标签记录或层级字段。缺少 {new_key}。')
    if current and not isinstance(manifest['tagMetadata'], dict):
        raise ConferencePublicationError(
            f'新版会议汇总的标签记录格式无效。实际类型 '
            f'{type(manifest["tagMetadata"]).__name__}，期望 dict。')
    hierarchy_key = 'tagHierarchy' if current else 'taxonomyHierarchy'
    if hierarchy_key in manifest:
        hierarchy = manifest[hierarchy_key]
        if not isinstance(hierarchy, dict) \
                or record_format(hierarchy, 'conference-tag-hierarchy') != saved_format:
            actual = (hierarchy.get('contract') if isinstance(hierarchy, dict)
                      else type(hierarchy).__name__)
            raise ConferencePublicationError(
                f'会议汇总的标签层级保存格式不受支持。contract={actual!r}，期望 {saved_format!r}。')
    members = manifest.get('members')
    if current and not isinstance(members, list):
        raise ConferencePublicationError(
            f'新版会议汇总缺少成员列表。实际类型 {type(members).__name__}，期望 list。')
    for member in members if isinstance(members, list) else []:
        if not isinstance(member, dict):
            if current:
                raise ConferencePublicationError(
                    f'新版会议汇总的成员记录格式无效。实际类型 {type(member).__name__}，期望 dict。')
            continue
        old_key, new_key = 'taxonomyAssignmentSha256', 'tagAssignmentSha256'
        if old_key in member and new_key in member:
            raise ConferencePublicationError(
                f'会议汇总成员不能混用新旧标签字段。{old_key} 与 {new_key} 同时存在。')
        if (old_key if current else new_key) in member:
            raise ConferencePublicationError(
                f'会议汇总成员的标签字段与保存格式不一致。{saved_format} 时只允许 '
                f'{new_key if current else old_key}。')
        if current and new_key not in member:
            raise ConferencePublicationError(
                f'新版会议汇总成员缺少标签分配哈希字段。缺少 {new_key}。')
        if current and (not isinstance(member[new_key], str)
                        or not SHA_RE.fullmatch(member[new_key])):
            raise ConferencePublicationError(
                f'新版会议汇总成员的标签分配哈希格式无效。实际 {member[new_key]!r}，'
                f'期望 64 位小写十六进制。')


def _validate_paper_tag_format(manifest):
    """核对已绑定页面的保存格式，不代替标签分配文件的原字节核验。"""
    saved_format = record_format(manifest, 'conference-paper-page-staging')
    current = saved_format == 'tag-catalog'
    if not current and saved_format != 'taxonomy':
        raise ConferencePublicationError('会议论文页面的保存格式不受支持')
    for old_key, new_key in (('taxonomy', 'tagMetadata'),
                             ('taxonomyAssignmentFileSha256', 'tagAssignmentFileSha256')):
        if old_key in manifest and new_key in manifest:
            raise ConferencePublicationError(
                f'会议论文页面不能混用新旧标签字段。{old_key} 与 {new_key} 同时存在。')
        if (old_key if current else new_key) in manifest:
            raise ConferencePublicationError(
                f'会议论文页面的标签字段与保存格式不一致。{saved_format} 时只允许 '
                f'{new_key if current else old_key}。')
    if not current:
        assignment = manifest.get('taxonomy')
        if isinstance(assignment, dict) and ('contract' in assignment or 'version' in assignment):
            if record_format(assignment, 'conference-tag-assignment') != 'taxonomy':
                raise ConferencePublicationError(
                    f'旧版会议论文页面的标签分配记录格式版本无效。'
                    f'contract={assignment.get("contract")!r}, version={assignment.get("version")!r}，'
                    '期望原 taxonomy 分配记录。')
        return
    assignment = manifest.get('tagMetadata')
    assignment_file_sha = manifest.get('tagAssignmentFileSha256')
    if (not isinstance(assignment, dict)
            or record_format(assignment, 'conference-tag-assignment') != 'tag-catalog'):
        actual_contract = (assignment.get('contract') if isinstance(assignment, dict)
                           else type(assignment).__name__)
        actual_version = assignment.get('version') if isinstance(assignment, dict) else None
        raise ConferencePublicationError(
            f'会议论文页面的标签分配记录格式版本无效。contract={actual_contract!r}, '
            f'version={actual_version!r}，期望 tag-catalog 分配记录。')
    if not isinstance(assignment_file_sha, str) or not SHA_RE.fullmatch(assignment_file_sha):
        raise ConferencePublicationError(
            f'会议论文页面的标签分配文件哈希格式无效。实际 {assignment_file_sha!r}，'
            f'期望 64 位小写十六进制。')


def verify_process_author_sources(state, completion, *, source_file_sha256):
    module = load_publish_to_blog()
    inputs = {'runtimeRoot': str(RUNTIME), 'state': state, 'completion': completion,
              'sourceFileSha256': source_file_sha256}
    payload = json.dumps(inputs, ensure_ascii=False).encode('utf-8')
    if len(payload) > 64 * 1024 * 1024:
        raise ConferencePublicationError('会议作者来源核验输入超过上限')
    node = shutil.which('node')
    if not node:
        raise ConferencePublicationError('会议作者来源核验需要 Node.js')
    with tempfile.TemporaryFile() as source_file:
        source_file.write(payload)
        source_file.flush()
        source_file.seek(0)
        result = module._run_bounded_subprocess(
            [node, str(ROOT / 'scripts/lib/conference-publication-author-replay-cli.js'), str(source_file.fileno())],
            cwd=str(ROOT), env={**{key: value for key, value in os.environ.items()
                                  if key not in {'NODE_OPTIONS', 'NODE_PATH'}},
                                'VERIFY_PROJECT_DISABLE_FILE_LOGS': '1'},
            # One complete conference batch includes adopted Reader history/source replay.
            timeout_seconds=3600, max_output_bytes=2 * 1024 * 1024, pass_fds=(source_file.fileno(),),
        )
    diagnostics = (f'returncode={result.returncode}, timed_out={result.timed_out}, '
                   f'output_truncated={result.output_truncated}, '
                   f'stdout_utf8_bytes={len(result.stdout.encode())}, '
                   f'stderr_utf8_bytes={len(result.stderr.encode())}')
    errors = []
    for line in result.stderr.splitlines(keepends=True):
        if line.startswith('[conference-author-replay] '):
            print(line, end='', file=sys.stderr, flush=True)
        else:
            errors.append(line)
    if result.returncode != 0 or result.timed_out or result.output_truncated:
        raise ConferencePublicationError('会议作者来源只读重放未完整完成（' + diagnostics + '）：' + ''.join(errors)[-2000:])
    try:
        proof = json.loads(result.stdout)
    except (ValueError, TypeError) as error:
        raise ConferencePublicationError('会议作者来源核验响应无效（' + diagnostics + '）') from error
    if proof.get('verified') is not True or not isinstance(proof.get('papers'), list):
        raise ConferencePublicationError('会议作者来源核验失败')
    papers = {paper['paperId']: paper for paper in proof['papers']}
    if set(papers) != set(state['items']) or len(papers) != len(proof['papers']):
        raise ConferencePublicationError('会议作者来源没有完整覆盖论文集合')
    return papers


def validate_staged_authors(manifest, content, proof):
    if any(manifest.get(key) != proof[key] for key in
           ('analysisSha256', 'completionReceiptSha256', 'sourceSnapshotSha256', 'authors')):
        raise ConferencePublicationError('会议暂存页面作者或分析来源与已重放记录不一致')
    headings = list(re.finditer(r'^##\s+👥 作者与机构\s*$', content, flags=re.MULTILINE))
    if len(headings) != 1:
        raise ConferencePublicationError('会议页面必须恰好有一个完整作者机构区块')
    # 正式 renderer 的作者区块是首个二级标题；只接纳其标准纯 Markdown 前缀。
    # 不解析任意 Markdown/HTML：人工包装、代码围栏和 HTML 必须回到生成阶段修复。
    prefix = content[:headings[0].start()]
    frontmatter = re.match(r'\A---\r?\n[\s\S]*?\r?\n---(?:\r?\n|\Z)', prefix)
    if frontmatter is None:
        raise ConferencePublicationError('会议页面作者区块前必须有完整的标准 frontmatter')
    prefix = prefix[frontmatter.end():]
    try:
        if prefix.count(TAG_HIERARCHY_START) > 1 or prefix.count(TAG_HIERARCHY_END) > 1:
            raise ValueError('单篇作者区块前只能有一份多级分类展示')
        # 只在检查副本中遮蔽按当前目录逐字重放的共享分类块；原页不变。
        # 其他注释、坏边界或夹入的正文仍交给原有拒绝规则。
        prefix = mask_verified_tag_hierarchy_for_quality(prefix)
    except ValueError as error:
        raise ConferencePublicationError('会议页面作者前多级分类块无法核验：' + str(error)) from error
    if re.search(r'<(?:[!?]|/?[A-Za-z])', prefix) or re.search(r'^\s*(?:`{3,}|~{3,})', prefix, re.MULTILINE):
        raise ConferencePublicationError('会议页面作者区块前不可有 HTML 包装、代码或注释')
    if re.search(r'^##\s+', prefix, re.MULTILINE):
        raise ConferencePublicationError('会议页面作者区块必须是标准布局的首个二级标题')
    start = headings[0].end()
    following = re.search(r'^##\s+', content[start:], flags=re.MULTILINE)
    actual = content[start:start + following.start() if following else len(content)].strip()
    expected = load_publish_to_blog().sanitize_markdown_for_publish('\n'.join(
        f'- {author["name"]}：{"；".join(author["affiliations"])}' for author in proof['authors']
    )).strip()
    if actual != expected:
        raise ConferencePublicationError('会议页面可见作者机构与已重放来源不一致')


CONFERENCE_WORKBENCH_NAMES = {'citation.json', 'citation.bib', 'citation.ris', 'rethink-context.json'}


def validate_conference_workbench_assets(paper_id, manifest, text, asset_records, analysis):
    """Validate the complete source-bound export set before blog Git admission."""
    from markdown_hugo_gate import parse_frontmatter_content
    frontmatter, _ = parse_frontmatter_content('conference-workbench.md', text)
    records = [record for record in asset_records if record['path'].startswith(('static/data/papers/', 'static/client/papers/'))]
    if not records and frontmatter.get('paper_digest_workbench_contract') is None:
        return []  # Already sealed pages without exports remain readable.
    paper = analysis['papers'][0]
    date = str(manifest.get('date'))
    publisher = load_publish_to_blog()
    context_contract = publisher._page_context_contract(frontmatter)
    context_fingerprint = publisher._page_context_fingerprint(frontmatter)
    prefix = f'{publisher._sidecar_root_for_context(context_contract).as_posix()}/{date}/conference-{sha_bytes(paper_id.encode())[:24]}/'
    if len(records) != 4 or {record['path'][len(prefix):] for record in records
                            if record['path'].startswith(prefix)} != CONFERENCE_WORKBENCH_NAMES:
        raise ConferencePublicationError('会议研究工作区导出路径或四文件集合不完整')
    bound = frontmatter.get('paper_digest_sidecars')
    if not isinstance(bound, dict) or set(bound) != CONFERENCE_WORKBENCH_NAMES:
        raise ConferencePublicationError('会议研究工作区页面缺少精确四文件记录')
    expected_authors = [{'name': re.sub(r'\s+', ' ', author['name']).strip(),
                         'affiliations': [re.sub(r'\s+', ' ', value).strip() for value in author['affiliations']]}
                        for author in paper['apiReaderAuthors']['authors']]
    assignment = manifest.get('tagMetadata') or manifest.get('taxonomy') or {}
    concepts = {concept['id']: concept for concept in assignment.get('concepts', [])}
    try:
        parsed = dict(paper['parsed'])
        parsed['primaryTaskTag'] = '#' + concepts[assignment['primaryTaskId']]['preferredLabel']['zh']
        parsed['primaryMethodTag'] = '#' + concepts[assignment['primaryMethodId']]['preferredLabel']['zh']
        expected_bundle = publisher.build_verified_conference_workbench_bundle(
            paper, date, paper_id=paper_id, publication=manifest['publication'],
            reader_plan=paper['apiReaderPlan'], parsed=parsed,
            authors=paper['apiReaderAuthors']['authors'],context_contract=context_contract,
            context_schema_fingerprint=context_fingerprint)
    except (KeyError, ValueError, TypeError) as error:
        raise ConferencePublicationError('会议研究工作区不能从已认证分析重建') from error
    source = paper['sourceSha256']
    if frontmatter.get('paper_digest_workbench_source_kind') != 'conference' \
            or frontmatter.get('paper_digest_workbench_paper_id') != paper_id \
            or frontmatter.get('paper_digest_workbench_source_sha256') != source:
        raise ConferencePublicationError('会议研究工作区页面身份未绑定本篇已核验来源')
    for record in records:
        name = Path(record['path']).name
        source_path = resolve_runtime_source_path(record['sourcePath'])
        raw = read_bytes(source_path)
        expected_url = load_publish_to_blog()._researcher_public_url(Path(record['path']))
        if sha_bytes(raw) != record['sourceSha256'] or bound[name].get('sha256') != sha_bytes(raw) \
                or bound[name].get('url') != expected_url or len(raw) > 256 * 1024 \
                or not raw.endswith(b'\n') or b'\r' in raw \
                or expected_bundle['sidecars'].get(Path(record['path'])) != raw:
            raise ConferencePublicationError('会议研究工作区导出字节未绑定已审页面')
        if name.endswith('.json'):
            data = read_json(source_path)
            if data.get('paperId') != paper_id or data.get('sourceKind') != 'conference' \
                    or data.get('sourceSha256') != source or data.get('authors') != expected_authors \
                    or data.get('originalTitle') != re.sub(r'\s+', ' ', paper['title']).strip() \
                    or data.get('recordUrl') != manifest['publication']['recordUrl'] \
                    or data.get('pdfUrl') != manifest['publication']['pdfUrl'] \
                    or any(key.lower().startswith('arxiv') for key in data):
                raise ConferencePublicationError('会议研究工作区导出原文身份或作者不一致')
    return records


def process_bundle(conference_id, process_id):
    safe_uuid(process_id, 'processId')
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,80}', conference_id or ''):
        raise ConferencePublicationError('conferenceId 不安全')
    process_dir = PROCESS_ROOT / process_id
    state_file = process_dir / 'state.json'
    state_bytes = read_bytes(state_file)
    state = parse_json_bytes(state_bytes, state_file)
    if state.get('processId') != process_id or state.get('status') != 'complete' \
            or state.get('authority', {}).get('conferenceId') != conference_id:
        raise ConferencePublicationError('会议 process 尚未以 complete 状态闭合')
    items = state.get('items')
    if not isinstance(items, dict) or not items or any(item.get('status') != 'complete'
                                                       for item in items.values()):
        raise ConferencePublicationError('会议仍有未完成论文，拒绝发布')
    completion_file = process_dir / 'completion-receipt.json'
    completion_bytes = read_bytes(completion_file)
    completion = parse_json_bytes(completion_bytes, completion_file)
    completion_body = dict(completion)
    declared = completion_body.pop('receiptSha256', None)
    if not SHA_RE.fullmatch(str(declared or '')) or stable(completion_body) != declared \
            or completion.get('processId') != process_id \
            or completion.get('authority', {}).get('conferenceId') != conference_id \
            or state.get('completionReceiptSha256') != declared:
        raise ConferencePublicationError('completion receipt 与 process state 不闭合')

    author_proofs = verify_process_author_sources(state, completion, source_file_sha256={
        'state': sha_bytes(state_bytes), 'completion': sha_bytes(completion_bytes)})

    aggregate_proof = state.get('aggregate')
    if not isinstance(aggregate_proof, dict):
        raise ConferencePublicationError('会议缺少 aggregate proof')
    aggregate_path = find_manifest(AGGREGATE_ROOT / conference_id,
                                   aggregate_proof.get('manifestSha256'), 'aggregate', max_depth=3)
    aggregate_manifest = read_json(aggregate_path)
    aggregate_dir = aggregate_path.parent
    aggregate_md = aggregate_dir / 'aggregate.md'
    aggregate_bytes = read_bytes(aggregate_md)
    if aggregate_manifest.get('status') != 'complete' \
            or aggregate_manifest.get('conferenceId') != conference_id \
            or aggregate_manifest.get('aggregateId') != aggregate_proof.get('aggregateId') \
            or aggregate_manifest.get('pagePath') != aggregate_proof.get('pagePath') \
            or aggregate_manifest.get('markdownSha256') != sha_bytes(aggregate_bytes) \
            or aggregate_manifest.get('markdown') != aggregate_bytes.decode('utf-8') \
            or aggregate_manifest.get('markdownSha256') != aggregate_proof.get('markdownSha256') \
            or manifest_sha(aggregate_manifest) != aggregate_proof.get('manifestSha256'):
        raise ConferencePublicationError(
            'aggregate staging 与 completion proof 不一致：'
            'status/conferenceId/aggregateId/pagePath/markdownSha256/markdown/manifestSha256 至少一项不符')
    _validate_aggregate_tag_format(aggregate_manifest)
    aggregate_target = safe_relative(aggregate_manifest['pagePath'], 'aggregate pagePath')

    files = []
    image_files = []
    seen_targets = set()
    seen_image_targets = set()
    for paper_id, item in sorted(items.items()):
        proof = item.get('pageProof')
        if not isinstance(proof, dict):
            raise ConferencePublicationError(f'论文缺少 page proof: {paper_id}')
        run_id = item.get('analysisRunId')
        if run_id:
            safe_uuid(run_id, f'{paper_id} analysisRunId')
            manifest_root = under(PAGE_ROOT, run_id, f'{paper_id} staging')
            manifest_path = find_manifest(manifest_root, proof.get('manifestSha256'), paper_id, max_depth=3)
        else:
            manifest_path = find_manifest(PAGE_ROOT, proof.get('manifestSha256'), paper_id)
        manifest = read_json(manifest_path)
        page_path = safe_relative(manifest.get('pagePath'), f'{paper_id} pagePath')
        page_bytes = read_bytes(manifest_path.parent / 'page.md')
        if manifest.get('status') != 'complete' or manifest.get('paperId') != paper_id \
                or manifest.get('analysisExecutionId') != item.get('analysisRunId') \
                or manifest.get('contentSha256') != sha_bytes(page_bytes) \
                or manifest.get('contentSha256') != proof.get('contentSha256') \
                or manifest.get('manifestSha256') != proof.get('manifestSha256') \
                or manifest_sha(manifest) != proof.get('manifestSha256'):
            raise ConferencePublicationError(f'论文暂存记录与进程凭证不一致：{paper_id}')
        _validate_paper_tag_format(manifest)
        text = page_bytes.decode('utf-8')
        validate_staged_authors(manifest, text, author_proofs[paper_id])
        required = [f'paper_digest_paper_id: "{paper_id}"',
                    'paper_digest_source_kind: conference',
                    f'paper_digest_conference_id: "{conference_id}"']
        if not text.startswith('---\n') or any(marker not in text for marker in required) \
                or 'paper_digest_arxiv_id' in text or 'arxiv.org' in text.lower():
            raise ConferencePublicationError(f'论文页面身份或 arXiv 隔离门禁失败: {paper_id}')
        if page_path in seen_targets or page_path == aggregate_target:
            raise ConferencePublicationError(f'会议目标路径重复: {page_path}')
        seen_targets.add(page_path)
        files.append({'kind': 'paper', 'paperId': paper_id, 'path': page_path,
                      'sourcePath': str(manifest_path.parent / 'page.md'),
                      'manifestSha256': proof['manifestSha256'],
                      'sourceSha256': sha_bytes(page_bytes), 'size': len(page_bytes)})
        assets = manifest.get('assets') or []
        if not isinstance(assets, list):
            raise ConferencePublicationError(f'论文资产清单非法: {paper_id}')
        declared_asset_paths = set()
        workbench_assets = []
        for asset in assets:
            if not isinstance(asset, dict) or set(asset) != {'path', 'sha256', 'size'}:
                raise ConferencePublicationError(f'论文资产记录非法: {paper_id}')
            asset_path = safe_relative(asset.get('path'), f'{paper_id} asset path')
            asset_bytes = read_bytes(manifest_path.parent / 'assets' / asset_path)
            if asset.get('sha256') != sha_bytes(asset_bytes) or asset.get('size') != len(asset_bytes):
                raise ConferencePublicationError(f'论文资产与 staging 不一致: {paper_id} {asset_path}')
            if asset_path.startswith(('static/data/papers/', 'static/client/papers/')):
                if asset_path in seen_targets:
                    raise ConferencePublicationError(f'研究工作区目标路径重复: {asset_path}')
                seen_targets.add(asset_path)
                record = {'kind': 'sidecar', 'paperId': paper_id, 'path': asset_path,
                          'sourcePath': str(manifest_path.parent / 'assets' / asset_path),
                          'manifestSha256': proof['manifestSha256'],
                          'sourceSha256': sha_bytes(asset_bytes), 'size': len(asset_bytes)}
                workbench_assets.append(record)
                files.append(record)
                continue
            image_target = safe_image_relative('/'.join(Path(asset_path).parts[3:]),
                                               f'{paper_id} image asset path')
            if image_target in seen_image_targets:
                raise ConferencePublicationError(f'图片仓库目标路径重复: {image_target}')
            seen_image_targets.add(image_target)
            declared_asset_paths.add(asset_path)
            image_files.append({'kind': 'asset', 'paperId': paper_id, 'path': image_target,
                                'sourcePath': str(manifest_path.parent / 'assets' / asset_path),
                                'manifestSha256': proof['manifestSha256'],
                                'sourceSha256': sha_bytes(asset_bytes), 'size': len(asset_bytes)})

        if workbench_assets or 'paper_digest_workbench_contract:' in text:
            analysis_path = RUNTIME / 'conference-analysis-executions' / item['analysisRunId'] / 'analysis.json'
            analysis_bytes = read_bytes(analysis_path)
            if sha_bytes(analysis_bytes) != item['analysisProof']['analysisSha256']:
                raise ConferencePublicationError('会议研究工作区来源分析与完成凭证 SHA 不一致')
            validate_conference_workbench_assets(paper_id, manifest, text, workbench_assets,
                                                 json.loads(analysis_bytes))

        # 页面自身没问题，它引用的 PNG 却可能不在本次发布增量里。第一次 EACL
        # 发布就出过这事：Markdown 页面提交了，static/images/ 却没跟踪，
        # 结果每张插图都是打不开的线上 URL。所以在生成和推送之前，
        # 这里先把页面到资产的这条边收口。
        referenced_asset_paths = set()
        for url in CONFERENCE_IMAGE_RE.findall(text):
            asset_path = conference_asset_path_from_url(url)
            if asset_path is not None:
                referenced_asset_paths.add(asset_path)
            elif 'audio-paper-digest-images' in url or '/images/conference/' in url:
                raise ConferencePublicationError(
                    f'论文 Markdown 引用了非法会议图片 URL: {paper_id}: {url}'
                )
        missing_assets = sorted(referenced_asset_paths - declared_asset_paths)
        if missing_assets:
            raise ConferencePublicationError(
                f'论文 Markdown 引用了未进入 staging 的会议图片: {paper_id}: {missing_assets}'
            )

    aggregate_text = aggregate_bytes.decode('utf-8')
    if not aggregate_text.startswith('---\n') \
            or 'paper_digest_page_type: index' not in aggregate_text \
            or f'conference-{conference_id}' not in aggregate_text \
            or 'paper_digest_arxiv_id' in aggregate_text or 'arxiv.org' in aggregate_text.lower():
        raise ConferencePublicationError('会议汇总页面身份或 arXiv 隔离门禁失败')
    files.append({'kind': 'aggregate', 'paperId': None, 'path': aggregate_target,
                  'sourcePath': str(aggregate_md),
                  'manifestSha256': aggregate_proof['manifestSha256'],
                  'sourceSha256': sha_bytes(aggregate_bytes), 'size': len(aggregate_bytes)})
    return {'state': state, 'completion': completion, 'files': files,
            'imageFiles': image_files, 'aggregate': aggregate_manifest}


def manifest_sha(manifest):
    body = dict(manifest)
    declared = body.pop('manifestSha256', None)
    if not SHA_RE.fullmatch(str(declared or '')):
        raise ConferencePublicationError('manifestSha256 非法')
    return stable(body)


_MANIFEST_INDEX = {}
_MANIFEST_INDEX_LOCK = threading.Lock()


def _iter_manifest_files(root, max_depth=None):
    stack = [(root, 0)]
    while stack:
        current, depth = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            if entry.name == 'assets':
                                continue
                            if max_depth is None or depth < max_depth:
                                stack.append((Path(entry.path), depth + 1))
                        elif entry.name == 'manifest.json' and entry.is_file(follow_symlinks=False):
                            yield Path(entry.path)
                    except OSError:
                        continue
        except OSError:
            continue


def find_manifest(root, expected_sha, label, *, max_depth=None):
    if not SHA_RE.fullmatch(str(expected_sha or '')):
        raise ConferencePublicationError(f'{label} manifest SHA 非法')
    root = Path(root)
    try:
        root_info = root.lstat()
    except OSError as exc:
        raise ConferencePublicationError(f'{label} staging 根目录不存在或不安全: {root}') from exc
    if not stat.S_ISDIR(root_info.st_mode) or stat.S_ISLNK(root_info.st_mode):
        raise ConferencePublicationError(f'{label} staging 根目录不存在或不安全: {root}')
    key = (str(root), max_depth)
    with _MANIFEST_INDEX_LOCK:
        index = _MANIFEST_INDEX.get(key)
    if index is None:
        # 锚定到 executionId / conferenceId 子树并限制深度（跳过 assets/），
        # 逐文件检查 lstat/普通单链接文件并索引 manifestSha256 → 路径列表，
        # 保持唯一性与防符号链接语义不变。
        built = {}
        for filename in _iter_manifest_files(root, max_depth=max_depth):
            try:
                info = filename.lstat()
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    continue
                value = read_json(filename)
                sha = value.get('manifestSha256')
                if isinstance(sha, str):
                    built.setdefault(sha, []).append(filename)
            except (ConferencePublicationError, OSError):
                continue
        with _MANIFEST_INDEX_LOCK:
            _MANIFEST_INDEX[key] = built
            index = built
    matches = index.get(str(expected_sha), [])
    if len(matches) != 1:
        raise ConferencePublicationError(f'{label} manifest 未能唯一定位: {expected_sha}, matches={len(matches)}')
    match = matches[0]
    try:
        info = match.lstat()
    except OSError as exc:
        raise ConferencePublicationError(f'{label} manifest 无法核验: {match}') from exc
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ConferencePublicationError(f'{label} manifest 必须是普通单链接文件: {match}')
    return match


def publication_dir(conference_id, process_id):
    return PUBLICATION_ROOT / conference_id / process_id


def load_generation(conference_id, process_id):
    return read_json(publication_dir(conference_id, process_id) / 'generation.json')


def load_review(conference_id, process_id):
    return read_json(publication_dir(conference_id, process_id) / 'review.json')


def target_bytes(repo, record):
    return read_bytes(under(repo, record['path'], '博客目标'))


def replace_exact(filename, data, *, expected_sha256=None, mode=0o644):
    """原地替换一个已存在、且已核实为普通单链接文件的目标，并绑定显式权限位。

    这段写入不能改成公共的「临时文件 + rename」helper，它有独有的前置契约：
    - 目标必须已存在、是普通文件、不是符号链接、硬链接数为 1。`os.replace`
      作用于路径本身：目标是符号链接时替换掉的是链接，不是它指向的文件；
      公共 helper 没有这层校验，直接套用会改错文件。
    - 目标权限由调用方显式指定（博客目标默认 0644，内部凭证为 0600），
      不继承目标原权限位（公共 helper 默认继承）。
    - 写完后先 fsync 文件再 fsync 目录，保证替换后的目录项落盘。
    """
    filename = Path(filename)
    info = filename.lstat()
    if not filename.is_file() or filename.is_symlink() or info.st_nlink != 1:
        raise ConferencePublicationError(f'博客目标不是可替换的普通单链接文件: {filename}')
    def assert_expected_target():
        if expected_sha256 is None:
            return
        if not SHA_RE.fullmatch(str(expected_sha256)):
            raise ConferencePublicationError('原子替换缺少合法原SHA')
        current = filename.lstat()
        fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns', 'st_nlink', 'st_mode')
        if any(getattr(current, key) != getattr(info, key) for key in fields) \
                or stat.S_IMODE(current.st_mode) != mode \
                or sha_bytes(read_bytes(filename)) != expected_sha256:
            raise ConferencePublicationError(f'原子替换目标身份或原SHA漂移: {filename}')
    assert_expected_target()
    temporary = filename.with_name(f'.{filename.name}.{os.getpid()}.{secrets.token_hex(6)}.conference.tmp')
    if temporary.exists():
        raise ConferencePublicationError(f'博客目标临时文件已存在: {temporary}')
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(temporary, flags, mode)
    temporary_info = None
    try:
        temporary_info = os.fstat(fd)
        os.fchmod(fd, mode)
        written = 0
        while written < len(data):
            count = os.write(fd, data[written:])
            if count <= 0:
                raise ConferencePublicationError(f'博客目标短写: {filename}')
            written += count
        os.fsync(fd)
        os.close(fd)
        fd = -1
        assert_expected_target()
        os.replace(temporary, filename)
    finally:
        if fd >= 0:
            os.close(fd)
        if temporary_info is not None:
            try:
                leftover = temporary.lstat()
                if (leftover.st_dev, leftover.st_ino) == (temporary_info.st_dev, temporary_info.st_ino):
                    temporary.unlink(missing_ok=True)
            except FileNotFoundError:
                pass
    directory_fd = os.open(filename.parent, os.O_RDONLY)
    try:
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def write_generation_image(images, record, *, previous_record=None,
                           previous_generation_sha=None, archive_root=None):
    """仅 generate 在共享仓库锁内调用；原清单已由完整流程验证。"""
    relative = safe_image_relative(record.get('path'), '图片目标')
    target = under(images, relative, '图片仓库目标')
    data = read_bytes(resolve_runtime_source_path(record['sourcePath']))
    if sha_bytes(data) != record['sourceSha256'] or len(data) != record['size']:
        raise ConferencePublicationError(f'图片 staging 字节在生成期间漂移: {relative}')
    if not target.exists():
        return write_exact(target, data, mode=0o644)
    original = read_bytes(target)
    if original == data:
        return False
    if not previous_record or not archive_root \
            or not SHA_RE.fullmatch(str(previous_generation_sha or '')) \
            or record.get('kind') != 'asset' or not isinstance(record.get('paperId'), str) \
            or not record['paperId'] \
            or any(previous_record.get(key) != record.get(key) for key in ('path', 'kind', 'paperId')) \
            or not SHA_RE.fullmatch(str(previous_record.get('sourceSha256') or '')) \
            or sha_bytes(original) != previous_record['sourceSha256'] \
            or len(original) != previous_record.get('size'):
        raise ConferencePublicationError(f'图片不是同批原清单的完整受控字节，拒绝覆盖: {relative}')
    backup = under(archive_root,
                   f'image-byte-history/{previous_generation_sha}/{previous_record["sourceSha256"]}.png',
                   '旧受控图片备份')
    write_exact(backup, original)
    replace_exact(target, data, expected_sha256=previous_record['sourceSha256'])
    return True


def can_replace_conference_target(target, data, conference_id, kind):
    if kind == 'asset':
        return False
    if kind == 'sidecar':
        target = Path(target)
        if target.name not in CONFERENCE_WORKBENCH_NAMES:
            return False
        try:
            citation = read_json(target.parent / 'citation.json')
            paper_id = citation['paperId']
            return (citation.get('sourceKind') == 'conference'
                    and re.fullmatch(r'conference:[a-z0-9-]+:\d{4}:[a-z0-9-]+:[A-Za-z0-9._-]+', paper_id) is not None
                    and target.parent.name == 'conference-' + sha_bytes(paper_id.encode())[:24]
                    and SHA_RE.fullmatch(str(citation.get('sourceSha256') or '')) is not None
                    and protocols.has_valid_header(citation, 'researcher-sidecars'))
        except (ConferencePublicationError, ValueError, KeyError, TypeError):
            return False
    try:
        text = read_bytes(target).decode('utf-8')
    except (UnicodeDecodeError, ConferencePublicationError):
        return False
    if 'paper_digest_pipeline_owned: true' not in text:
        return False
    if kind == 'paper':
        return f'paper_digest_conference_id: "{conference_id}"' in text
    return 'paper_digest_page_type: index' in text and f'conference-{conference_id}' in text


def changed_paths(repo, base, tree):
    return set(git(repo, 'diff', '--no-renames', '--name-only', '-z', base, tree).stdout.rstrip('\0').split('\0')) - {''}


def blob_matches(repo, tree, record):
    return _batch_blobs_match(repo, tree, [record]).get(record['path'], False)


def expected_delta(repo, base, records):
    matches = _batch_blobs_match(repo, base, records)
    return {record['path'] for record in records if not matches.get(record['path'], False)}


def verify_tree(repo, base, tree, records):
    actual_changed = changed_paths(repo, base, tree)
    want_delta = expected_delta(repo, base, records)
    if actual_changed != want_delta:
        raise ConferencePublicationError(
            f'Git tree 包含非本次精确 delta：实际 {sorted(actual_changed)}，'
            f'期望 {sorted(want_delta)}')
    matches = _batch_blobs_match(repo, tree, records)
    for record in records:
        if not matches.get(record['path'], False):
            raise ConferencePublicationError(
                f'Git tree 实际 blob/模式不匹配: {record["path"]}，期望 blob {record["sourceSha256"]} 且模式 100644')


def transaction_snapshot(repo, base, identity, records, new_source_sha=None):
    snapshot = remote_snapshot(repo)
    if not remote_identity_matches(snapshot, identity):
        raise ConferencePublicationError('发布 remote identity 漂移')
    head = snapshot['head']
    if head != base:
        parents = git(repo, 'rev-list', '--parents', '-n', '1', head).stdout.split()
        if parents != [head, base]:
            raise ConferencePublicationError('HEAD 不是基线或本次单一发布提交')
        verify_tree(repo, base, head, records)
    if snapshot['remoteMain'] not in {base, head}:
        raise ConferencePublicationError('远端存在非本次发布 delta')
    return snapshot


def rebase_target_changes(repository, base, current, paths, label):
    """逐个检查中间的每个提交，合并父提交和回退也算在内。"""
    touched = set()
    raw = git(repository, 'log', '--format=', '--raw', '--no-abbrev',
              '--no-renames', '-m', '-z', f'{base}..{current}').stdout.split('\0')
    index = 0
    while index < len(raw):
        header = raw[index].strip('\n')
        if not header:
            index += 1
            continue
        fields = header.split()
        if len(fields) != 5 or not fields[0].startswith(':') or index + 1 >= len(raw):
            raise ConferencePublicationError(f'{label}基线迁移 Git 变更记录非法')
        path = raw[index + 1]
        if path in paths:
            touched.add(path)
            old_mode, new_mode = fields[0][1:], fields[1]
            # 首次发布可能新增一个普通文件。可执行位、符号链接、目录模式，
            # 或者中间发生过删除，都不算可恢复的情况。
            if old_mode not in {'000000', '100644'} or new_mode != '100644':
                raise ConferencePublicationError(f'{label}目标在基线迁移期间发生模式变化: {path}')
        index += 2
    return touched


def validate_unpublished_rebase(repo, images, previous, snapshot, image_snapshot,
                                new_source_sha=None, new_image_source_sha=None):
    """允许 generate 在无关的 main 提交之上重新生成凭证，但绝不允许直接推送。

    已发布过的目标必须仍是 generation 记录的精确 blob。尚未发布的目标可以保留
    原基线 blob（或原本不存在），前提是中间没有提交碰过它，且工作区仍是精确
    字节。transaction_snapshot/push 仍沿用更严的精确发布规则。
    """
    if snapshot['head'] != snapshot['remoteMain'] \
            or image_snapshot['head'] != image_snapshot['remoteMain']:
        raise ConferencePublicationError('generation 基线迁移拒绝已有未同步本地/远端提交')
    for repository, current, base_key, identity_key, records, label, current_snapshot in (
            (repo, snapshot['head'], 'baseHead', 'remoteIdentitySha256',
             previous.get('files'), '博客', snapshot),
            (images, image_snapshot['head'], 'imageBaseHead', 'imageRemoteIdentitySha256',
             previous.get('imageFiles'), '图片', image_snapshot)):
        if not remote_identity_matches(current_snapshot, previous.get(identity_key)):
            raise ConferencePublicationError(f'旧 generation {label} remote identity 已漂移')
        base = previous.get(base_key)
        if not isinstance(base, str) or not re.fullmatch(r'[0-9a-f]{40}', base):
            raise ConferencePublicationError(f'旧 generation {label} 基线非法')
        remote_key = 'remoteMainBefore' if repository == repo else 'imageRemoteMainBefore'
        if previous.get(remote_key) != base:
            raise ConferencePublicationError(f'旧 generation {label} 基线未与原远端闭合')
        if git(repository, 'cat-file', '-e', f'{base}^{{commit}}', check=False).returncode:
            raise ConferencePublicationError(f'旧 generation {label} 基线在本地不存在')
        if not isinstance(records, list):
            raise ConferencePublicationError(f'旧 generation {label} 目标清单非法')
        by_path = {}
        for record in records:
            if not isinstance(record, dict) or not isinstance(record.get('path'), str) \
                    or not isinstance(record.get('sourceSha256'), str) \
                    or not SHA_RE.fullmatch(record['sourceSha256']):
                raise ConferencePublicationError(f'旧 generation {label} 目标记录非法')
            path = (safe_relative(record['path'], '博客目标') if repository == repo
                    else safe_image_relative(record['path'], '图片目标'))
            if path != record['path'] or path in by_path:
                raise ConferencePublicationError(f'旧 generation {label} 目标路径重复或不规范: {path}')
            by_path[path] = record
        if base != current:
            if git(repository, 'merge-base', '--is-ancestor', base, current,
                     check=False).returncode:
                raise ConferencePublicationError(f'旧 generation {label} 基线不是当前 HEAD 祖先')
            touched = rebase_target_changes(repository, base, current, set(by_path), label)
            touched_matches = _batch_blobs_match(repository, current, [by_path[p] for p in touched]) if touched else {}
            for path in touched:
                if not touched_matches.get(path, False):
                    # 有主放行：间涉提交虽改了 HEAD 字节，但工作区目标已回到本次
                    # staged 源字节（push 的精确 delta 提交将以工作区字节覆盖），
                    # 迁移未保留任何非本次权威内容 → 放行；否则照旧 fail-closed。
                    staged_sha = ((new_source_sha if repository == repo
                                   else new_image_source_sha) or {}).get(path)
                    owned = False
                    if staged_sha is not None:
                        try:
                            owned = sha_bytes(read_bytes(under(repository, path, f'{label}目标'))) == staged_sha
                        except ConferencePublicationError:
                            owned = False
                    if not owned:
                        raise ConferencePublicationError(f'{label}目标在基线迁移期间发生字节变化: {path}')
        base_entries = _tree_entries(repository, base)
        for path, record in by_path.items():
            entry = base_entries.get(path)
            if entry is not None and entry[:2] != ('100644', 'blob'):
                raise ConferencePublicationError(f'{label}旧基线目标模式非法: {path}')
            target = under(repository, path, f'{label}目标')
            data = read_bytes(target)
            if stat.S_IMODE(target.lstat().st_mode) != 0o644:
                raise ConferencePublicationError(f'{label}工作区目标模式漂移: {path}')
            if sha_bytes(data) != record['sourceSha256']:
                # 目标内容与旧记录不同，但恰等于本次暂存内容时允许继续；
                # 这可处理本次内容已写入目标后的恢复，新生成记录将保存本次内容的 SHA。
                # 其他内容变化仍拒绝，包括人工修改。
                staged_sha = ((new_source_sha if repository == repo
                               else new_image_source_sha) or {}).get(path)
                if staged_sha is None or sha_bytes(data) != staged_sha:
                    raise ConferencePublicationError(f'{label}工作区目标字节漂移: {path}')


def can_resume_existing_generation(repository, base, identity, records):
    """判断现有凭证是否还处于正常的重试形态。"""
    try:
        transaction_snapshot(repository, base, identity, records)
    except ConferencePublicationError:
        return False
    return True


def verify_index(repo, base, records, *, complete=False):
    tree = git(repo, 'write-tree').stdout.strip()
    by_path = {record['path']: record for record in records}
    staged = changed_paths(repo, 'HEAD', tree)
    if not staged <= set(by_path):
        raise ConferencePublicationError('暂存区包含非会议文件')
    if staged:
        matches = _batch_blobs_match(repo, tree, [by_path[path] for path in staged])
        for path in staged:
            if not matches.get(path, False):
                raise ConferencePublicationError(f'暂存区实际 blob/模式不匹配: {path}')
    if complete:
        verify_tree(repo, base, tree, records)
    return tree


def commit_delta(repo, records, base, identity, message):
    snapshot = transaction_snapshot(repo, base, identity, records)
    for record in records:
        if sha_bytes(target_bytes(repo, record)) != record['sourceSha256']:
            raise ConferencePublicationError(f'工作区目标字节漂移: {record["path"]}')
    verify_index(repo, base, records)
    if snapshot['head'] == base and expected_delta(repo, base, records):
        git(repo, 'add', '--', *(record['path'] for record in records))
        verify_index(repo, base, records, complete=True)
        git(repo, 'commit', '-m', message)
    after = transaction_snapshot(repo, base, identity, records)
    verify_tree(repo, base, after['head'], records)
    return after['head']


def push_delta(repo, records, base, identity, commit):
    before = transaction_snapshot(repo, base, identity, records)
    if before['head'] != commit:
        raise ConferencePublicationError('推送前 HEAD 漂移')
    verify_tree(repo, base, commit, records)
    if before['remoteMain'] != commit:
        # 推送已经核验过的 OID，不推可变的 HEAD 引用。
        git(repo, 'push', 'origin', f'{commit}:refs/heads/main')
    after = transaction_snapshot(repo, base, identity, records)
    if after['remoteMain'] != commit or after['head'] != commit:
        raise ConferencePublicationError('推送后远端 OID 未闭合')
    return after


def publish_image_delta(repo, records, conference_id):
    """资产是完整集合；增量只取相对已保存基线的差异部分。"""
    with shared_blog_repository_lock(repo, owner=f'conference-images:{conference_id}'):
        snapshot = remote_snapshot(repo)
        identity = snapshot['remoteIdentitySha256']
        key = stable({'repo': str(repo.resolve()), 'remote': identity,
                      'conference': conference_id, 'files': [
                          {'path': r['path'], 'sha256': r['sourceSha256']} for r in records]})
        journal = PUBLICATION_ROOT / 'image-transactions' / f'{key}.json'
        if journal.exists():
            transaction = read_json(journal)
        else:
            if snapshot['head'] != snapshot['remoteMain']:
                raise ConferencePublicationError('图片仓库存在未绑定本事务的本地提交')
            transaction = {'baseHead': snapshot['head'], 'remoteMainBefore': snapshot['remoteMain'],
                           'remoteIdentitySha256': identity, 'key': key}
            write_exact(journal, json_bytes(transaction))
        if transaction.get('key') != key or transaction.get('remoteIdentitySha256') != identity:
            raise ConferencePublicationError('图片事务身份不匹配')
        for record in records:
            if sha_bytes(read_bytes(under(repo, record['path'], '图片目标'))) != record['sourceSha256']:
                raise ConferencePublicationError(f'图片目标 SHA 不一致: {record["path"]}')
        # 已发布过的资产集合，可以不受之后无关远端提交的影响。
        if snapshot['head'] == snapshot['remoteMain'] and not expected_delta(repo, snapshot['head'], records):
            cached = git(repo, 'diff', '--cached', '--name-only').stdout.splitlines()
            if cached:
                raise ConferencePublicationError('图片复用时存在 staged 修改')
            verify_blobs(repo, snapshot['head'], records)
            return {'commit': snapshot['head'], 'snapshot': snapshot, 'deltaPaths': []}
        return commit_exact_delta(repo, records, transaction['baseHead'],
                                  transaction['remoteMainBefore'], identity,
                                  f'发布 {conference_id} 会议论文图片')


def validate_conference_tag_catalogs(repo, files):
    """Only original staged page bytes may select a required catalog version."""
    from markdown_hugo_gate import parse_frontmatter_content
    versions = set()
    for record in files:
        if record.get('kind') not in {'paper', 'aggregate'}:
            continue
        raw = read_bytes(resolve_runtime_source_path(record['sourcePath']))
        if sha_bytes(raw) != record['sourceSha256']:
            raise ConferencePublicationError('标签核验前会议暂存页面字节与发布清单不一致。')
        try:
            metadata, _ = parse_frontmatter_content(record['path'], raw.decode('utf-8'))
        except (ValueError, UnicodeError) as error:
            raise ConferencePublicationError(f'会议页面标签元数据无法核验：{error}') from error
        prefixes = [prefix for prefix in ('paper_digest_tags_', 'paper_digest_taxonomy_')
                    if any(str(key).startswith(prefix) for key in metadata)]
        if len(prefixes) != 1:
            raise ConferencePublicationError('会议页面缺少唯一标签字段前缀，或混用了新旧标签字段。')
        prefix = prefixes[0]
        sha = metadata.get(prefix + 'registry_sha256')
        version = metadata.get(prefix + 'registry_version')
        if not isinstance(sha, str) or not SHA_RE.fullmatch(sha) \
                or not isinstance(version, str) or not version.strip():
            raise ConferencePublicationError('会议页面缺少有效的原标签词表版本或 SHA。')
        versions.add((sha, version))
    if not versions:
        raise ConferencePublicationError('会议发布清单缺少可核验的论文标签词表。')
    try:
        return [validate_published_tag_catalog(repo, sha, version)
                for sha, version in sorted(versions)]
    except ValueError as error:
        raise ConferencePublicationError(str(error)) from error



def _run_figure_crop_replay_node(conference_id, process_id, *,
                                   selection=None, expected=None, replay=False):
    """Run read-only Node figure crop derivation/replay without depending on Python bundle state."""
    if expected is not None:
        if not protocols.has_valid_header(expected, 'conference-publication-figure-view'):
            raise ConferencePublicationError('出版图片视图声明非法')
        selection = {'manifestPath': expected.get('manifestPath'),
                     'expectedGenerationSha256': expected.get('baseGenerationSha256')}
    if not isinstance(selection, dict) or set(selection) != {'manifestPath', 'expectedGenerationSha256'} \
            or not Path(str(selection['manifestPath'])).is_absolute() \
            or not SHA_RE.fullmatch(str(selection['expectedGenerationSha256'] or '')):
        raise ConferencePublicationError('出版图片派生须绑定绝对清单与原 generation SHA')
    payload = {'runtimeRoot': str(RUNTIME), 'conferenceId': conference_id,
               'processId': process_id, **selection}
    if replay:
        payload['expectedDerivation'] = expected['nodeDerivation']
    encoded = json_bytes(payload)
    if len(encoded) > 16 * 1024 * 1024:
        raise ConferencePublicationError('出版图片冷重放输入超过上限')
    node = shutil.which('node')
    if not node:
        raise ConferencePublicationError('出版图片冷重放需要 Node.js')
    module = load_publish_to_blog()
    started = time.monotonic()
    with tempfile.TemporaryFile() as source_file:
        source_file.write(encoded); source_file.flush(); source_file.seek(0)
        result = module._run_bounded_subprocess(
            [node, str(ROOT / 'scripts/lib/conference-publication-figure-crop-replay-cli.js'),
             str(source_file.fileno())], cwd=str(ROOT),
            env={**{key: value for key, value in os.environ.items()
                    if key not in {'NODE_OPTIONS', 'NODE_PATH'}},
                 'VERIFY_PROJECT_DISABLE_FILE_LOGS': '1'},
            # Full authenticated batches include source replay and thousands
            # of PDF figures; the 1,118-figure batch exceeds ten minutes.
            timeout_seconds=3600, max_output_bytes=16 * 1024 * 1024,
            pass_fds=(source_file.fileno(),))
    print(f'[conference-figure-replay] elapsedMs={round((time.monotonic() - started) * 1000)}',
          file=sys.stderr, flush=True)
    if result.returncode != 0 or result.timed_out or result.output_truncated:
        raise ConferencePublicationError('出版图片未通过真实 Node 来源冷重放：' + str(result.stderr[-2000:]))
    try:
        outcome = json.loads(result.stdout)
    except (ValueError, TypeError) as error:
        raise ConferencePublicationError('出版图片视图重建失败：' + str(error)) from error
    return selection, outcome


def _publication_figure_view_bundle(bundle, conference_id, process_id, *,
                                    selection=None, expected=None, replay=False,
                                    precomputed_outcome=None):
    """Only called after ordinary process_bundle has authenticated all raw bytes."""
    if selection is None and expected is None:
        return bundle
    from conference_publication_figure_view import materialize_view, FigureViewRejected
    if precomputed_outcome is not None:
        selection, outcome = precomputed_outcome
    else:
        selection, outcome = _run_figure_crop_replay_node(
            conference_id, process_id, selection=selection, expected=expected, replay=replay)
    module = load_publish_to_blog()
    try:
        # Node returns the complete authority-bound derivation, not an arbitrary
        # self-hashed JSON file selected by Python.
        return materialize_view(bundle, outcome, root=ROOT, conference_id=conference_id,
            process_id=process_id, manifest_path=selection['manifestPath'],
            parse_images=module.parse_markdown_images, read_bytes=read_bytes,
            write_exact=write_exact, expected_declaration=expected, replay=replay)
    except (ValueError, KeyError, TypeError, FigureViewRejected) as error:
        raise ConferencePublicationError('出版图片视图重建失败：' + str(error)) from error


_REAL_PUBLICATION_FIGURE_VIEW_BUNDLE = _publication_figure_view_bundle


def require_publication_figure_view_ready(generation):
    declaration = generation.get('figurePublicationView')
    if declaration is None:
        return
    node = declaration.get('nodeDerivation', {})
    if node.get('status') != 'complete' or node.get('blocked') != [] \
            or node.get('unresolvedRoutes') != [] or node.get('publicationPassed') is not False:
        raise ConferencePublicationError('出版图片仍有未解决问题；已保存逐页审查，但拒绝封最终凭证或推送')

def warn_if_conference_missing_from_directory(repo, conference_id):
    """generate 阶段软提示：若博客仓存在 data/conference-directory.json 且未登记当前会议 ID，向 stderr 发出警告。"""
    directory_path = Path(repo) / 'data' / 'conference-directory.json'
    if not directory_path.is_file():
        return False
    try:
        raw = json.loads(directory_path.read_text(encoding='utf-8'))
    except Exception as exc:
        print(
            f'[publish-conference] WARNING: 无法解析 {directory_path}（{exc}），请核对 {conference_id} 是否已登记。',
            file=sys.stderr,
        )
        return True
    known_ids = set()
    entries = None
    if isinstance(raw, list):
        entries = raw
    elif isinstance(raw, dict):
        if isinstance(raw.get('conferences'), list):
            entries = raw['conferences']
        elif isinstance(raw.get('items'), list):
            entries = raw['items']
        else:
            known_ids.update(str(key).strip() for key in raw.keys() if str(key).strip())
            entries = [val for val in raw.values() if isinstance(val, dict)]
    if isinstance(entries, list):
        for item in entries:
            if isinstance(item, str) and item.strip():
                known_ids.add(item.strip())
            elif isinstance(item, dict):
                for field in ('id', 'conferenceId', 'slug'):
                    value = item.get(field)
                    if isinstance(value, str) and value.strip():
                        known_ids.add(value.strip())
    if conference_id not in known_ids:
        print(
            f'[publish-conference] WARNING: 会议 {conference_id} 尚未登记在 {directory_path}，'
            '请同步补充会议目录条目以便前端导航展示。',
            file=sys.stderr,
        )
        return True
    return False


def generate(conference_id, process_id, *, figure_crop_manifest=None, figure_crop_base_sha=None):
    repo, images = blog_repo(), image_repo()
    with shared_publication_repository_locks(
            repo, images,
            blog_owner=f'conference-generate:{conference_id}',
            image_owner=f'conference-generate-images:{conference_id}'):
        if (publication_dir(conference_id, process_id) / 'publish.json').exists():
            # 格式升级不能成为重新生成已发布内容的理由。
            result = publication_state(conference_id, process_id)
            print(json.dumps(result, ensure_ascii=False))
            return result
        warn_if_conference_missing_from_directory(repo, conference_id)
        bundle = process_bundle(conference_id, process_id)
        # Raw source/stage/science qualification always precedes any projection.
        existing = publication_dir(conference_id, process_id) / 'generation.json'
        existing_record = read_json(existing) if existing.exists() else None
        existing_completion_matches = (
            isinstance(existing_record, dict)
            and existing_record.get('completionReceiptSha256') == bundle['completion']['receiptSha256']
        )
        expected_view = (
            existing_record.get('figurePublicationView')
            if existing_completion_matches else None
        )
        if figure_crop_manifest is not None:
            bundle = _publication_figure_view_bundle(bundle, conference_id, process_id,
                selection={'manifestPath': str(Path(figure_crop_manifest).resolve()),
                           'expectedGenerationSha256': figure_crop_base_sha})
        elif expected_view is not None:
            bundle = _publication_figure_view_bundle(bundle, conference_id, process_id,
                                                     expected=expected_view, replay=True)
        elif figure_crop_base_sha is not None:
            raise ConferencePublicationError('原 generation SHA 必须配合显式出版裁切清单')
        snapshot = remote_snapshot(repo)
        files = sorted(bundle['files'], key=lambda item: item['path'])
        image_files = sorted(bundle['imageFiles'], key=lambda item: item['path'])
        validate_conference_tag_catalogs(repo, files)
        existing = publication_dir(conference_id, process_id) / 'generation.json'
        image_snapshot = remote_snapshot(images)
        rebased = False
        previous_source_sha = {}
        previous_images = {}
        previous_generation_sha = None
        if existing.exists() and external_image_generation(read_json(existing)):
            previous_record = read_json(existing)
            check_self_hash(previous_record, 'generationSha256')
            if not has_transaction_header(previous_record, 'conference-blog-generation') \
                    or previous_record.get('conferenceId') != conference_id \
                    or previous_record.get('processId') != process_id:
                raise ConferencePublicationError('旧 generation 不属于当前会议和完整流程')
            implementation_changed = previous_record.get('implementationSha256') != gate_fingerprint()
            needs_rebase = (
                not can_resume_existing_generation(
                    repo, previous_record.get('baseHead'),
                    previous_record.get('remoteIdentitySha256'), previous_record.get('files') or [])
                or not can_resume_existing_generation(
                    images, previous_record.get('imageBaseHead'),
                    previous_record.get('imageRemoteIdentitySha256'), previous_record.get('imageFiles') or []))
            if needs_rebase:
                validate_unpublished_rebase(repo, images, previous_record, snapshot, image_snapshot,
                                            new_source_sha={item['path']: item['sourceSha256']
                                                            for item in files},
                                            new_image_source_sha={item['path']: item['sourceSha256']
                                                                  for item in image_files})
                previous = previous_record
                rebased = True
            else:
                previous, _, _ = validate_generation(
                    conference_id, process_id, repo, images,
                    allow_owned_target_drift=implementation_changed,
                    new_image_source_sha={item['path']: item['sourceSha256']
                                          for item in image_files},
                    new_source_sha={item['path']: item['sourceSha256']
                                    for item in files},
                    # Current process_bundle above has already replayed the new
                    # completion. A renderer migration intentionally replaces the
                    # old completion/page proofs, while preserving this process.
                    verify_author_sources=False,
                )
            view_changed = previous.get('figurePublicationView') != bundle.get('figurePublicationView')
            same_implementation = previous.get('implementationSha256') == gate_fingerprint()
            completion_changed = previous['completionReceiptSha256'] != bundle['completion']['receiptSha256']
            if same_implementation and not completion_changed and not view_changed and (previous['files'] != files
                    or previous['imageFiles'] != image_files):
                raise ConferencePublicationError('同一 process 的发布内容已变化')
            # 暂存 Markdown 对应当前渲染器和发布规则。渲染器或检查器一变，就必须
            # 把同一批已完成论文重新产出，review 才不会去审过期的 Markdown。
            # 更早的 v2 凭证没有这个指纹，因此会有意走一次重新生成。
            if same_implementation and not completion_changed and not view_changed and not rebased:
                print(json.dumps({'status': 'already-generated', 'conferenceId': conference_id}))
                return
            current_by_path = {record['path']: record for record in files}
            old_pages = {record['path']: (record.get('kind'), record.get('paperId'))
                         for record in previous['files']
                         if record.get('kind') in {'paper', 'aggregate'}}
            new_pages = {record['path']: (record.get('kind'), record.get('paperId'))
                         for record in files if record.get('kind') in {'paper', 'aggregate'}}
            if old_pages != new_pages:
                raise ConferencePublicationError('同一会议流程的旧生成与当前暂存页面完整成员不一致')
            for record in previous['files']:
                path = safe_relative(record.get('path'), '旧生成目标')
                current = current_by_path.get(path)
                if current and (record.get('kind'), record.get('paperId')) == \
                        (current.get('kind'), current.get('paperId')):
                    previous_source_sha[path] = record['sourceSha256']
            previous_generation_sha = previous['generationSha256']
            current_images = {record['path']: record for record in image_files}
            for record in previous['imageFiles']:
                path = safe_image_relative(record.get('path'), '旧生成图片')
                current = current_images.get(path)
                if current and record.get('kind') == current.get('kind') == 'asset' \
                        and record.get('paperId') == current.get('paperId'):
                    previous_images[path] = record
        if snapshot['head'] != snapshot['remoteMain'] or image_snapshot['head'] != image_snapshot['remoteMain']:
            raise ConferencePublicationError('generate 拒绝已有未同步本地/远端提交')
        verify_index(repo, snapshot['head'], files)
        verify_index(images, image_snapshot['head'], image_files)
        dirty = set(git(repo, 'diff', '--name-only', '-z').stdout.rstrip('\0').split('\0')) - {''}
        if dirty & {record['path'] for record in files}:
            # 中断的生成可能已经把精确字节写到位了。
            for record in files:
                if record['path'] in dirty:
                    actual_sha = sha_bytes(target_bytes(repo, record))
                    if actual_sha not in {record['sourceSha256'], previous_source_sha.get(record['path'])}:
                        raise ConferencePublicationError(f'会议目标存在人工修改: {record["path"]}')
        for record in files:
            target = under(repo, record['path'], '博客目标')
            data = read_bytes(resolve_runtime_source_path(record['sourcePath']))
            if sha_bytes(data) != record['sourceSha256']:
                raise ConferencePublicationError(f'staging 字节在生成期间漂移: {record["path"]}')
            if target.exists() and read_bytes(target) != data:
                if not can_replace_conference_target(target, data, conference_id, record['kind']):
                    raise ConferencePublicationError(f'博客已有非本会议流水线内容，拒绝覆盖: {record["path"]}')
                replace_exact(target, data)
            if not target.exists():
                write_exact(target, data, mode=0o644)
        for record in image_files:
            write_generation_image(images, record, previous_record=previous_images.get(record['path']),
                                   previous_generation_sha=previous_generation_sha,
                                   archive_root=publication_dir(conference_id, process_id))
        body = {**current_header('conference-blog-generation'),
                'conferenceId': conference_id, 'processId': process_id,
                'completionReceiptSha256': bundle['completion']['receiptSha256'],
                'implementationSha256': gate_fingerprint(),
                'baseHead': snapshot['head'], 'remoteMainBefore': snapshot['remoteMain'],
                'remoteName': snapshot['remoteName'],
                'remoteIdentitySha256': snapshot['remoteIdentitySha256'],
                'files': files, 'imageFiles': image_files,
                **({'figurePublicationView': bundle['figurePublicationView']}
                   if bundle.get('figurePublicationView') is not None else {}),
                'imageBaseHead': image_snapshot['head'],
                'imageRemoteMainBefore': image_snapshot['remoteMain'],
                'imageRemoteIdentitySha256': image_snapshot['remoteIdentitySha256']}
        generation = {**body, 'generationSha256': stable(body)}
        rewrite_unpublished_receipt(
            publication_dir(conference_id, process_id) / 'generation.json',
            json_bytes(generation), 'generation receipt',
            lambda previous: (
                has_transaction_header(previous, 'conference-blog-generation')
                and previous.get('conferenceId') == conference_id
                and previous.get('processId') == process_id
                # process_bundle() 已经认证过当前这个完整流程和每一份暂存字节。
                # 因此只要同一个流程是确定性地迁移过来的（哪怕只是展示内容
                # 变了），未发布的凭证就可以被替换。
            )
        )
        print(json.dumps({'status': 'generated', 'conferenceId': conference_id,
                          'processId': process_id, 'files': len(files),
                          'generationSha256': generation['generationSha256']}, ensure_ascii=False))


def publication_record_identities(records, *, images=False):
    """保留控制审查范围的记录类型与归属，不能只比路径和字节。"""
    if not isinstance(records, list):
        raise ConferencePublicationError('会议发布记录集合必须为数组')
    identities = {}
    fields = ('kind', 'paperId', 'sourceSha256', 'size', 'manifestSha256')
    for record in records:
        if not isinstance(record, dict):
            raise ConferencePublicationError('会议发布记录必须为对象')
        path = (safe_image_relative(record.get('path'), '发布图片') if images
                else safe_relative(record.get('path'), '发布文件'))
        if path in identities:
            raise ConferencePublicationError(f'会议发布记录存在重复路径: {path}')
        identities[path] = tuple(record.get(field) for field in fields)
    return identities


def validate_generation(conference_id, process_id, repo, images, *,
                        allow_owned_target_drift=False, allow_committed=False,
                        new_image_source_sha=None, new_source_sha=None, verify_author_sources=True):
    generation = load_generation(conference_id, process_id)
    body = dict(generation)
    declared = body.pop('generationSha256', None)
    if not has_transaction_header(generation, 'conference-blog-generation') \
            or declared != stable(body) or generation.get('conferenceId') != conference_id \
            or generation.get('processId') != process_id:
        raise ConferencePublicationError(
            f'generation receipt 无效：contract={generation.get("contract")!r}，'
            f'version={generation.get("version")!r}，自哈希 {"通过" if declared == stable(body) else "不符"}，'
            f'conferenceId={generation.get("conferenceId")!r}，processId={generation.get("processId")!r}')
    if generation['baseHead'] != generation['remoteMainBefore'] \
            or generation['imageBaseHead'] != generation['imageRemoteMainBefore']:
        raise ConferencePublicationError('generation 基线未与远端闭合')
    saved_files = publication_record_identities(generation.get('files'))
    saved_images = publication_record_identities(generation.get('imageFiles'), images=True)
    # New review/push operations must not silently hide an unknown catalog.
    # Historical committed receipts remain readable under their saved gate.
    if external_image_generation(generation) and (not allow_committed
            or generation.get('implementationSha256') == gate_fingerprint()):
        validate_conference_tag_catalogs(repo, generation['files'])
    if verify_author_sources:
        figure_view = generation.get('figurePublicationView')
        if figure_view is not None and not external_image_generation(generation):
            raise ConferencePublicationError('出版图片视图只支持真实外部图片 v2 generation')
        if figure_view is not None and _publication_figure_view_bundle is _REAL_PUBLICATION_FIGURE_VIEW_BUNDLE:
            with ThreadPoolExecutor(max_workers=2, thread_name_prefix='conference-validate-replay') as pool:
                future_bundle = pool.submit(process_bundle, conference_id, process_id)
                future_figure = pool.submit(
                    _run_figure_crop_replay_node, conference_id, process_id,
                    expected=figure_view, replay=True,
                )
                bundle_exc = future_bundle.exception()
                figure_exc = future_figure.exception()
                if bundle_exc is not None:
                    raise bundle_exc
                if figure_exc is not None:
                    raise figure_exc
                bundle = future_bundle.result()
                precomputed = future_figure.result()
            bundle = _publication_figure_view_bundle(
                bundle, conference_id, process_id,
                expected=figure_view, replay=True,
                precomputed_outcome=precomputed,
            )
            if not records_match_relocated(generation.get('files'), bundle['files']) \
                    or not records_match_relocated(generation.get('imageFiles'), bundle['imageFiles']):
                raise ConferencePublicationError('出版图片视图逐记录重算与 generation 不一致')
        else:
            bundle = process_bundle(conference_id, process_id)
            if figure_view is not None:
                bundle = _publication_figure_view_bundle(bundle, conference_id, process_id,
                    expected=figure_view, replay=True)
                if not records_match_relocated(generation.get('files'), bundle['files']) \
                        or not records_match_relocated(generation.get('imageFiles'), bundle['imageFiles']):
                    raise ConferencePublicationError('出版图片视图逐记录重算与 generation 不一致')
        if generation.get('completionReceiptSha256') != bundle['completion']['receiptSha256'] \
                or saved_files != publication_record_identities(bundle['files']) \
                or saved_images != publication_record_identities(bundle['imageFiles'], images=True):
            raise ConferencePublicationError('会议 generation 与当前已核验来源和暂存页面不一致')
    if allow_committed:
        snapshot = remote_snapshot(repo)
        if not remote_identity_matches(snapshot, generation['remoteIdentitySha256']) \
                or generation['remoteMainBefore'] != generation['baseHead']:
            raise ConferencePublicationError('博客 HEAD 或远端 main 在会议发布期间发生漂移')
        if snapshot['head'] != generation['baseHead']:
            verify_own_commit(repo, snapshot['head'], generation['baseHead'], generation['files'])
            if snapshot['remoteMain'] not in (generation['remoteMainBefore'], snapshot['head']):
                raise ConferencePublicationError('恢复发布时远端 main 漂移')
        elif snapshot['remoteMain'] != generation['remoteMainBefore']:
            raise ConferencePublicationError('博客 HEAD 或远端 main 在会议发布期间发生漂移')
    else:
        snapshot = transaction_snapshot(repo, generation['baseHead'],
                                        generation['remoteIdentitySha256'], generation['files'],
                                        new_source_sha=new_source_sha)
    for record in generation.get('files', []):
        data = target_bytes(repo, record)
        if sha_bytes(data) != record['sourceSha256']:
            # 有主字节等值放行：目标恰等于本次生成的 staged 源字节（权威源已落位，
            # 中断恢复/经审修复场景）→ 放行，新 generation 将以源字节刷新记录。
            staged_sha = (new_source_sha or {}).get(record['path'])
            if staged_sha is not None and sha_bytes(data) == staged_sha:
                continue
            if not allow_owned_target_drift or not can_replace_conference_target(
                    under(repo, record['path'], '博客目标'), data,
                    conference_id, record['kind']):
                raise ConferencePublicationError(f'博客目标字节与 generation 不一致: {record["path"]}')
    image_files = generation.get('imageFiles')
    if not isinstance(image_files, list):
        raise ConferencePublicationError('generation 缺少图片仓库文件清单')
    image_snapshot = transaction_snapshot(images, generation['imageBaseHead'],
                                          generation['imageRemoteIdentitySha256'], image_files,
                                          new_source_sha=new_image_source_sha)
    for record in image_files:
        data = target_bytes(images, record)
        if sha_bytes(data) != record['sourceSha256']:
            # 目标图片与旧记录不同，但恰等于本次暂存图片时允许继续；
            # 新生成记录将保存本次图片的 SHA。其他内容变化仍拒绝。
            # 图片没有正文标记，不能根据 kind 判断是否属于本次内容，只比较内容 SHA。
            staged_sha = (new_image_source_sha or {}).get(record['path'])
            if not staged_sha or sha_bytes(data) != staged_sha:
                raise ConferencePublicationError(f'图片仓库目标字节与 generation 不一致: {record["path"]}')
    return generation, snapshot, image_snapshot


def gate_fingerprint():
    dependencies = {name: sha_bytes(read_bytes(ROOT / 'scripts' / name)) for name in
                   ('publish-conference.py', 'conference_publication_gate.py',
                    'markdown_hugo_gate.py', 'conference-page-render.py',
                    'publication_local_replay.py', 'publication_replay_policy.json',
                    'paper_reader_presentation.py', 'lib/python-json-packet-bridge.js',
                    'lib/reader-resource-claims-replay-cli.js',
                    'publish_common.py', 'analysis_sections.py', 'tag_stage_record.py',
                    'tag_presentation.py', 'tag_catalog_publication.py', 'tag_catalog.py',
                    'conference_publication_figure_view.py', 'conference_publication_figure_crop.py',
                    'conference_publication_figure_crop_batch.py',
                    'pdf_author_extract_batch.py', 'lib/reader-author-parser.js',
                    'reader_pdf_page_geometry.py', 'conference_publication_figure_view_replay.py',
                    'lib/conference-publication-figure-crop.js',
                    'lib/conference-publication-figure-crop-replay-cli.js',
                    'lib/conference-publication-author-replay-cli.js',
                    'lib/conference-publication-author-source.js',
                    'lib/conference-publication-maintenance-pool.js', 'lib/publish-node-replay-worker.js',
                    'publish-to-blog.py',
                    'lib/conference-reader-publication-evidence.js',
                    'lib/conference-retained-source-replay.js',
                    'lib/conference-reader-review-maintenance.js',
                    'lib/conference-reader-review-maintenance-evidence.js',
                    'protocol_codec.py', 'lib/protocol-codec.js', 'lib/strict-json.js',
                    'reader_record_format.py', 'lib/reader-record-format.js',
                    'lib/reader-stage-protocols.js', 'lib/reader-legacy-records.json',
                    'lib/reader-identity-format.js',
                    'original_file_evidence.py', 'git_file_bytes.py',
                    'lib/original-file-evidence.js', 'lib/git-file-bytes.js')}
    dependencies['config/original-file-evidence.json'] = sha_bytes(read_bytes(ROOT / 'config' / 'original-file-evidence.json'))
    from protocol_codec import server_catalog_paths
    for catalog in server_catalog_paths(ROOT / 'config' / 'protocols'):
        dependencies[f'config/protocols/{catalog.name}'] = sha_bytes(read_bytes(catalog))
    return stable(dependencies)


def publication_page_files(generation):
    """返回可渲染的页面记录，排除旧式内联图片资产。"""
    return [record for record in generation['files']
            if record.get('kind') not in {'asset', 'sidecar'}]


def publication_image_files(generation):
    """把 v1 的博客本地资产整理成 v2 外部图片记录的形态。"""
    image_files = generation.get('imageFiles')
    if isinstance(image_files, list):
        return image_files
    prefix = 'static/images/conference/'
    return [{**record, 'path': record['path'][len(prefix):]}
            for record in generation['files']
            if record.get('kind') == 'asset' and record.get('path', '').startswith(prefix)]


def has_image_repository_proof(generation):
    return isinstance(generation.get('imageFiles'), list) \
        and bool(generation.get('imageRemoteIdentitySha256'))


def export_baseline(repo, base, destination, *, _ancestors=()):
    """导出某个提交的精确目录树，并递归重放本地 gitlink 指向的 OID。

    不做 checkout、不更新子模块、不 fetch，也不读已跟踪的工作区文件。
    对外集成接口：export_baseline(repo, commit_oid, empty_temp_dir)。
    """
    repo, destination = Path(repo), Path(destination)
    if destination.is_symlink() or not destination.is_dir():
        raise ConferencePublicationError('Hugo 基线导出目标目录不安全')
    identity = (str(repo.resolve()), base)
    if identity in _ancestors or len(_ancestors) >= 8:
        raise ConferencePublicationError('Hugo submodule 递归超限/循环')
    if git(repo, 'cat-file', '-e', f'{base}^{{commit}}', check=False).returncode:
        raise ConferencePublicationError(f'Hugo 本地缺少固定提交 {base}；不会自动联网拉取')

    def _safe_mkdirs(root_dir, relative_parts):
        cursor = root_dir
        for part in relative_parts:
            cursor = cursor / part
            if cursor.is_symlink():
                raise ConferencePublicationError('Hugo 基线包含不安全归档路径/链接')
            if not cursor.exists():
                cursor.mkdir(mode=0o755)
            elif not cursor.is_dir():
                raise ConferencePublicationError('Hugo 基线归档目录冲突')
        return cursor

    def _extract_archive(stdout):
        try:
            with tarfile.open(fileobj=stdout, mode='r|') as archive:
                for member in archive:
                    raw_name = member.name
                    if not isinstance(raw_name, str) or not raw_name or '\x00' in raw_name \
                            or raw_name.startswith('/') or raw_name.startswith('\\'):
                        raise ConferencePublicationError('Hugo 基线包含不安全归档路径/链接')
                    relative = Path(raw_name)
                    if relative.is_absolute() or '..' in relative.parts \
                            or member.issym() or member.islnk() \
                            or not (member.isdir() or member.isreg()):
                        raise ConferencePublicationError('Hugo 基线包含不安全归档路径/链接')
                    if member.isdir():
                        if relative.parts:
                            _safe_mkdirs(destination, relative.parts)
                    else:
                        if not relative.parts:
                            raise ConferencePublicationError('Hugo 基线包含不安全归档路径/链接')
                        parent_dir = _safe_mkdirs(destination, relative.parts[:-1])
                        target = parent_dir / relative.parts[-1]
                        source = archive.extractfile(member)
                        if source is None:
                            raise ConferencePublicationError('Hugo 基线归档成员不可读')
                        with source:
                            _write_transient_stream(target, source, mode=0o644)
            # 读尽 tar 尾部填充字节，避免提前关闭 stdout 触发 git archive SIGPIPE 竞态。
            while stdout.read(65536):
                pass
        except tarfile.TarError as exc:
            raise ConferencePublicationError('Hugo 基线归档流读取失败') from exc

    git(repo, 'archive', '--format=tar', base, stream_handler=_extract_archive)
    entries = git(repo, 'ls-tree', '-r', '-z', base).stdout.split('\0')
    for entry in filter(None, entries):
        metadata, relative = entry.split('\t', 1)
        mode, kind, oid = metadata.split()
        if mode != '160000':
            continue
        if kind != 'commit' or Path(relative).is_absolute() or '..' in Path(relative).parts:
            raise ConferencePublicationError('Hugo gitlink 路径/对象类型不安全')
        submodule = under(repo, relative, 'Hugo submodule')
        if not submodule.is_dir():
            raise ConferencePublicationError(f'Hugo 本地 submodule 未初始化: {relative}；不会联网拉取')
        top = git(submodule, 'rev-parse', '--show-toplevel', check=False)
        if top.returncode or Path(top.stdout.strip()).resolve() != submodule.resolve():
            raise ConferencePublicationError(f'Hugo submodule 缺少独立本地 Git 对象库: {relative}')
        target = destination / relative
        target.mkdir(parents=True, exist_ok=True)
        export_baseline(submodule, oid, target, _ancestors=(*_ancestors, identity))
    if not _ancestors:
        # 即使基于归档构建，enableGitInfo 也需要历史。给 Hugo 一个游离的临时
        # 仓库，只借用原始对象库。不 checkout、不更新索引、不新建提交，
        # 也不写源仓库。
        common = Path(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.strip())
        git(destination, 'init', '-q')
        write_exact(destination / '.git/objects/info/alternates',
                    (str(common / 'objects') + '\n').encode(), sync=False)
        git(destination, '-c', 'core.logAllRefUpdates=false', 'update-ref', '--no-deref', 'HEAD', base)


# 供队列与 review 调用方使用的显式集成别名。
export_review_tree = export_baseline


def run_hugo(repo, generation, *, minify=True):
    hugo = shutil.which('hugo')
    if not hugo:
        raise ConferencePublicationError('review 需要 Hugo')
    with tempfile.TemporaryDirectory(prefix='conference-hugo-') as directory:
        root = Path(directory)
        source, output = root / 'source', root / 'public'
        source.mkdir()
        image_files = publication_image_files(generation)
        export_baseline(repo, generation['baseHead'], source)
        for record in generation['files']:
            tree = generation.get('renderTree')
            data = (git(repo, 'show', f'{tree}:{record["path"]}', binary=True).stdout
                    if tree else target_bytes(repo, record))
            if sha_bytes(data) != record['sourceSha256']:
                raise ConferencePublicationError('Hugo overlay 字节漂移')
            target = under(source, record['path'], 'Hugo overlay')
            if target.exists():
                replace_exact(target, data)
            else:
                write_exact(target, data, mode=0o644, sync=False)
        # 与日更相同，只构建当批内容；完整固定提交仍保留在 source/content，
        # 供站点模板逐字读取历史分类证明。不能删除旧页或混入未审工作区内容。
        content = root / 'staged-content'
        posts = content / 'posts'
        posts.mkdir(parents=True)
        for record in publication_page_files(generation):
            write_exact(posts / Path(record['path']).name,
                        read_bytes(source / record['path']), mode=0o644, sync=False)
        for record in image_files:
            tree = generation.get('renderImageTree')
            data = (git(image_repo(), 'show', f'{tree}:{record["path"]}', binary=True).stdout
                    if tree else read_bytes(resolve_runtime_source_path(record['sourcePath'])))
            if sha_bytes(data) != record['sourceSha256']:
                raise ConferencePublicationError('Hugo Figure 字节漂移')
            try:
                validate_png(data)
            except (ValueError, OSError) as exc:
                raise ConferencePublicationError('Hugo Figure 无法解码为 PNG') from exc
        env = build_child_process_env(allowed_keys=VCS_CHILD_ENV_KEYS)
        hugo_cmd = [hugo, '--source', str(source), '--destination', str(output),
                    '--contentDir', str(content), '--noBuildLock',
                    '--cacheDir', str(root / 'cache'), '--environment', 'production', '--quiet']
        if minify:
            # 生产站点（build-site.js）启用 --minify，本地审核必须使用相同输出模式，
            # 避免标签区跨标签换行被压缩导致线上 pageIdentitySha256 漂移。
            hugo_cmd.append('--minify')
        try:
            result = subprocess.run(
                hugo_cmd,
                cwd=source, env=env, capture_output=True, text=True, timeout=300, check=False)
        except (subprocess.TimeoutExpired, OSError) as exc:
            raise ConferencePublicationError('Hugo gate 构建超时或无法执行（请在隔离目录检查 Hugo 诊断）') from exc
        if result.returncode:
            raise ConferencePublicationError('Hugo gate 构建失败（请在隔离目录检查 Hugo 诊断）')
        pages = []
        for record in publication_page_files(generation):
            rendered = output / 'posts' / Path(record['path']).stem / 'index.html'
            markdown = read_bytes(source / record['path']).decode('utf-8')
            try:
                page = inspect_html(markdown, read_bytes(rendered).decode('utf-8'),
                                    image_files, IMAGE_BASE_URL)
            except ValueError as exc:
                raise ConferencePublicationError(f'{record["path"]}: {exc}') from exc
            pages.append({'path': record['path'], 'sourceSha256': record['sourceSha256'], **page})
        try:
            version_proc = subprocess.run([hugo, 'version'], env=env, capture_output=True,
                                          text=True, timeout=30, check=True)
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError, OSError) as exc:
            raise ConferencePublicationError('无法获取 Hugo 版本信息') from exc
        return {'status': 'passed', **mechanical_gate_header(), 'pages': pages,
                'implementationSha256': gate_fingerprint(),
                'hugoVersion': version_proc.stdout.strip()[:300]}


def blog_runtime_present(repo):
    """判断目标检出目录里是否有 review 所需的 Hugo 输入。"""
    repo = Path(repo)
    config = any((repo / name).is_file() for name in ('hugo.yaml', 'hugo.yml', 'hugo.toml', 'hugo.json'))
    render_tree = any((repo / name).is_dir() for name in ('layouts', 'assets', 'themes'))
    return config and render_tree


def content_review_protocol(module):
    """内容审查协议指纹。算不出来就照原样抛出，不替换成任何替代协议。

    这里曾经在异常时把指纹换成 `conference-review-fixture-no-runtime-v1`，
    让「没有 Hugo 运行时」的仓库也能产出一份自洽的通过凭证。指纹代表的是
    审查代码、模型和 Hugo 运行时的真实组合；它算不出来的时候，任何替代值
    都只是让凭证看起来成立，等于给未做的审查盖章。
    """
    return stable({'publisher': module.review_protocol_fingerprint(),
                   'conferencePublisherSha256': sha_bytes(read_bytes(Path(__file__)))})


def require_content_review_runtime(repo):
    """没有 Hugo 运行时的检出目录不能做内容审查，也不能出通过凭证。

    正文与图片审查都建立在真实渲染结果上：没有 Hugo 配置或模板，就没有
    可审查的 HTML，也没有可绑定的审查协议。这条路径过去会跳过全部审查并
    伪造一份 passed 凭证，现在直接停下。
    """
    if blog_runtime_present(repo):
        return
    raise ConferencePublicationError(
        f'review 需要博客仓库里的 Hugo 运行时（hugo.yaml/hugo.yml/hugo.toml/hugo.json '
        f'任一，加 layouts/assets/themes 任一），当前检出目录没有: {repo}')


def raise_content_review_failure(record, digest, protocol, stage, findings, message, **details):
    """把失败结论留档供排查，绝不当成可复用的通过证据。

    保留被审页面的身份和具体问题，但不存页面或分块内容、建议替换文本、
    提示词和图片字节。记录按内容寻址，本身不可变；同样的失败重复记录是安全的。
    """
    body = {**current_header('conference-page-content-review-failure'),
            'path': safe_relative(record['path'], 'review 失败页面'),
            'sha256': digest, 'paperId': record.get('paperId'),
            'passed': False, 'stage': stage, 'protocol': protocol,
            'issues': findings, 'completed': True,
            'failureKind': classify_review_failure(findings) or 'content', **details}
    failure_sha = stable(body)
    target = PUBLICATION_ROOT / 'page-review-failures' / f'{failure_sha}.json'
    write_exact(target, json_bytes({**body, 'failureSha256': failure_sha}))
    result = {**body, 'failureSha256': failure_sha, 'message': message}
    raise ConferenceContentReviewFailure(f'{message}；失败原因记录: {target}', result)


def text_review_unit_pass(record, page_sha, index, chunk_sha, *, issues=None, protocol=None):
    """Keep immutable passing chunks bound to the entire original page."""
    identity = {'path': safe_relative(record['path'], 'review 页面'),
                'pageSha256': page_sha, 'unit': 'text', 'index': index,
                'inputSha256': chunk_sha}
    target = PUBLICATION_ROOT / 'page-review-unit-passes' / f'{stable(identity)}.json'
    if issues is None:
        if not target.exists():
            return None
        saved = read_json(target)
        body = dict(saved)
        declared = body.pop('resultSha256', None)
        if declared != stable(body) or not protocols.has_valid_header(saved, 'conference-page-review-unit-pass') \
                or any(saved.get(key) != value for key, value in identity.items()) \
                or saved.get('passed') is not True or not isinstance(saved.get('issues'), list):
            raise ConferencePublicationError(f'正文分块 review 缓存损坏: {identity["path"]}')
        return saved
    body = {**current_header('conference-page-review-unit-pass'), **identity,
            'passed': True, 'issues': issues, 'protocol': protocol}
    saved = {**body, 'resultSha256': stable(body)}
    write_exact(target, json_bytes(saved))
    return saved


def _content_review_failure_index():
    """Read immutable rejection evidence once per batch, never cache permission."""
    index = {}
    directory = PUBLICATION_ROOT / 'page-review-failures'
    if not directory.exists():
        return index
    if directory.is_symlink() or not directory.is_dir():
        raise ConferencePublicationError('内容审查失败目录不安全')
    for filename in sorted(directory.glob('*.json')):
        saved = read_json(filename)
        if not isinstance(saved, dict):
            raise ConferencePublicationError('内容审查失败记录不是对象')
        body = dict(saved)
        declared = body.pop('failureSha256', None)
        if declared != stable(body) or filename.stem != declared \
                or not protocols.has_valid_header(saved, 'conference-page-content-review-failure') \
                or saved.get('passed') is not False \
                or not SHA_RE.fullmatch(str(saved.get('sha256') or '')) \
                or not isinstance(saved.get('issues'), list) \
                or saved.get('completed', True) is not True \
                or saved.get('failureKind') not in (None, 'content', 'transient'):
            raise ConferencePublicationError(f'内容审查失败记录身份或 SHA 损坏: {filename}')
        relative = safe_relative(saved.get('path'), 'review 失败页面')
        index.setdefault((relative, saved['sha256']), []).append((saved, filename))
    return index


_AUDIT_RULE = 'eccv2026-4648-table5-evaluation-domain'
_AUDIT_PAPER = 'conference:eccv:2026:conference-paper-id:eccv2026-4648'
_AUDIT_SENTENCE = '论文在掩膜评测下用同一指标比较两者，原文已给出联合训练偏低而渐进训练更高的成组写法。'
_AUDIT_TABLE = '\n\n| Setting # | CIoU@0.3 |\n| --- | --- |\n| (c) | 41.84% |\n| Ours | 53.27% |'
_AUDIT_CAPTION = 'Table 5: Ablation study on VGGSound-Duet.'
_SOURCE_AUDIT_AUTHORITY = object()
_AUDIT_PDF_MAX_BYTES = 64 * 1024 * 1024
_AUDIT_BATCH_CONTRACT = 'conference-source-audit-batch-v1'
_AUDIT_RULE_4833 = 'eccv2026-4833-table2-split-model-row'
_AUDIT_RULE_4882 = 'eccv2026-4882-tables4-and6-merged-cells'
_AUDIT_RULE_2618 = 'emnlp2026-main2618-table8-misaligned-columns'
_AUDIT_RULE_1272 = 'emnlp2026-findings1272-density-count-unit'
_AUDIT_RULE_91 = 'emnlp2026-findings91-table2-evidence-conditions'
_AUDIT_RULE_3374_IMAGE = 'eccv2026-3374-figure3-truncated-table-overlap'
_AUDIT_RULE_2199_IMAGE = 'emnlp2026-findings2199-figure4-truncated-column-headings'
_AUDIT_IMAGE_CROPS = {
    _AUDIT_RULE_3374_IMAGE: {
        'ordinal': 2, 'printed': 3, 'pdfPage': 13,
        'sha256': 'f03c0e36805ccafaa7a973a641ba7217aa096d7e3cdccb05f70094dae11c3853',
        'caption': 'Fig. 3: Qualitative comparison on single-person text-to-motion',
    },
    _AUDIT_RULE_2199_IMAGE: {
        'ordinal': 3, 'printed': 4, 'pdfPage': 9,
        'sha256': 'fafeed2aeb395577bbea972736dd980274af422786109b57c6f75b7297c57044',
        'caption': 'Figure 4: Representative qualitative comparisons',
    },
}
_AUDIT_PAPERS_BY_RULE = {
    _AUDIT_RULE_3374_IMAGE: 'conference:eccv:2026:conference-paper-id:eccv2026-3374',
    _AUDIT_RULE_2199_IMAGE: 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.2199',
    _AUDIT_RULE: _AUDIT_PAPER,
    _AUDIT_RULE_4833: 'conference:eccv:2026:conference-paper-id:eccv2026-4833',
    _AUDIT_RULE_4882: 'conference:eccv:2026:conference-paper-id:eccv2026-4882',
    _AUDIT_RULE_2618: 'conference:emnlp:2026:conference-paper-id:2026.emnlp-main.2618',
    _AUDIT_RULE_1272: 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.1272',
    _AUDIT_RULE_91: 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.91',
}
_AUDIT_PROSE_ANCHORS = {
    _AUDIT_RULE_3374_IMAGE: ('原论文 Figure 3：Qualitative comparison on single-person text-to-motion.',),
    _AUDIT_RULE_2199_IMAGE: ('原论文 Figure 4：Representative qualitative comparisons with compact, truncated model-generated scene descriptions…',),
    _AUDIT_RULE_1272: ('统计感知单元字符在整体中的占比',),
}
_AUDIT_MARKDOWN_ANCHORS = {
    _AUDIT_RULE_91: (
        '| Bias Type | PercI- PercA | PercI- PropA | PercA | PropI- PropI- PropA |\n'
        '| --- | --- | --- | --- | --- |\n'
        '| BIAS_IMAGE | 56.2 | 50.0 | 33.0 | 24.0 |',
    ),
    _AUDIT_RULE_2618: (
        '|  | Instruction Following Moshi | Instruction Following PP | Turn-Taking Naturalness PP-DG Moshi |'
        '  | Turn-Taking Naturalness PP | Turn-Taking Naturalness PP-DG |\n'
        '| --- | --- | --- | --- | --- | --- | --- |\n'
        '|  | 1.44 | 2.96 | 3.40 | 3.09 | 3.37 | 3.75 |',
    ),
    _AUDIT_RULE_4833: (
        '|  | 67.1 | 72.9 | 80.2 | 66.8 65.0 70.4 |\n| Omni-RRM-7B (sft+rl) |  |  |  |  |',
    ),
    _AUDIT_RULE_4882: (
        '| mapping contextual Score-Representation NDCG | Kendall | Pair-ACC | Top-1 ACC |\n'
        '| --- | --- | --- | --- |\n'
        '| Scalar Regression 0.8843 judgments into rigid | 0.1628 | 58.84 | 19.41 |\n'
        '| Score as Text-CE 0.8817 bounds or discrete tokens | 0.1141 | 56.19 | 27.03 |\n'
        '| Score as Text-KL 0.8787 induces severe drop. | 0.1324 | 56.94 | 22.44 |\n'
        '| Scalar Ranking 0.9353 | 0.4515 | 71.07 | 55.80 |',
        '| Reward NDCG | MRR | Kendall | Pair ACC (%) |\n'
        '| --- | --- | --- | --- |\n'
        '| PFT-baseline 0.9353 | 0.7316 | 0.4515 | 71.16 |\n'
        '| Pair Reward 0.9396 (+0.5%) | 0.7584 (+3.7%) | 0.4700 (+4.1%) | 71.70 (+0.8%) |\n'
        '| List Reward 0.9339 (-0.2%) | 0.7371 (+0.8%) | 0.4267 (-5.5%) | 70.34 (-1.2%) |\n'
        '| Dual Rewards 0.9435 (+0.9%) 0.7674 (+4.9%) 0.4899 (+8.5%) 72.38 (+1.7%) |  |  |  |',
    ),
}
_AUDIT_FINDINGS = {
    _AUDIT_RULE_2199_IMAGE: (
        '独立封存 PDF 来源审查：当前 Figure 4 的裁切顶部切穿五个横向列名，从 Uni-MoE-2.0 到 Ground Truth。'
        '封存 PDF 第 9 页上这些标签标明各列所用模型与最右真值列，属于该图的比较依据。须以完整原页显示，'
        '或保留原图的全部列名和原图注。',),
    _AUDIT_RULE_3374_IMAGE: (
        '独立封存 PDF 来源审查：当前出版裁切的图像顶部包含上方表格被截断的残留，'
        '可以读到 Pred、Btw 和 0.423 等表格项。它们位于封存 PDF 第 13 页 Figure 3 上方，'
        '不属于动作序列与原图图注。须以完整原页显示，或确保裁切不再带入截断表格。',),
    _AUDIT_RULE_91: (
        '独立封存 PDF 来源审查：PDF 第 7 页 Table 2 的四列依次为 PercI-PercA、PercI-PropA、'
        'PropI-PercA 和 PropI-PropA。解读表把第三列开头移入第四列，造成条件错配。'
        'Qwen2.5 的 BIAS_IMAGE 四列为 56.2、50.0、33.0、24.0，'
        'Gemma4 为 63.1、57.3、53.4、46.5，须保持各数值与原条件的对应。',),
    _AUDIT_RULE_2618: (
        '独立封存 PDF 来源审查：PDF 第 9 页 Table 8 依次列出 Instruction Following 与 '
        'Turn-Taking Naturalness，各组内均为 Moshi、PP、PP-DG。新稿第 4、5 格错合表头，'
        '还将 TEA 名称与其 1.44、2.96、3.40、3.09、3.37、3.75 六项均值拆行。须逐项恢复原表归属。',),
    _AUDIT_RULE_1272: (
        '独立封存 PDF 来源审查：PDF 第 2 页及第 5 页公式 (5) 均以词元为单位计算感知密度。'
        '分子是感知词元数，分母是完整推理链词元数。新稿“统计感知单元字符在整体中的占比”'
        '将词元改成了字符，须按原定义修正。',),
    _AUDIT_RULE: ('独立封存 PDF 来源审查：Table 5 中设置 (c) 与 Ours 的 41.84% 和 53.27% '
                  '属于 VGGSound-Duet 边界框组的 CIoU@0.3。掩膜组对应 25.62 和 33.59，原正文混用了评测分组。',),
    _AUDIT_RULE_4833: (
        '独立封存 PDF 来源审查：PDF 第 10 页 Table 2 中，Omni-RRM-7B (sft+rl) 同一行的 '
        'VL-Reward、MM-RewardBench、ShareGPT-Video、Audio-HH、TA2T、Overall 依次是 '
        '67.1%、72.9%、80.2%、66.8%、65.0%、70.4%。解读表把模型名与数值拆成两行，'
        '并把最后三列合进同一单元格。须按原列恢复模型与六项数值的对应。',),
    _AUDIT_RULE_4882: (
        '独立封存 PDF 来源审查：PDF 第 13 页 Table 4 的列为 Score-Representation、NDCG、'
        'Kendall、Pair-ACC 和 Top-1 ACC。解读表把方法与 NDCG 值并入首格，还误收了邻近正文。'
        '原表的 Scalar Regression、Score as Text-CE、Score as Text-KL、Scalar Ranking 的 NDCG '
        '依次为 0.8843、0.8817、0.8787、0.9353，须恢复各行列归属。',
        '独立封存 PDF 来源审查：PDF 第 13 页 Table 6 的 Dual Rewards 在 NDCG、MRR、Kendall、'
        'Pair ACC (%) 四列依次为 0.9435 (+0.9%)、0.7674 (+4.9%)、0.4899 (+8.5%)、72.38 (+1.7%)。'
        '解读表把方法和这四项放入首格，须按原表逐列恢复。',
    ),
}

# Each rule names the physical page, printed caption, and the source regions
# containing the header and relevant rows. A row can span two print baselines.
_AUDIT_PDF_TABLES = {
    _AUDIT_RULE_91: (
        (7, 2, 'Table 2: Modality bias distribution averaged over all',
         (98, 145, 176, 205, 235, 276),
         ((71, 85, ('Bias Type', 'PercI- PercA', 'PercI- PropA', 'PropI- PercA', 'PropI- PropA')),
          (97, 101, ('BIAS_IMAGE', '56.2', '50.0', '33.0', '24.0')),
          (142, 146.5, ('BIAS_IMAGE', '63.1', '57.3', '53.4', '46.5'))),
         ('PercI-', 'PropI-', 'PercA', 'PropA', 'Qwen2.5', 'Gemma4', '56.2', '50.0', '33.0', '24.0',
          '63.1', '57.3', '53.4', '46.5')),
    ),
    _AUDIT_RULE_2618: (
        (9, 8, 'Table 8: Multi-turn dialogue evaluation on a 5-point Likert',
         # Use a separate grouped-header check below. The six sublabels and
         # TEA means each have an unambiguous left-to-right physical position.
         (70, 95, 125, 150, 185, 215, 245, 276),
         ((149, 153, ('', 'Moshi', 'PP', 'PP-DG', 'Moshi', 'PP', 'PP-DG')),
          (165, 172, ('TEA', '1.44', '2.96', '3.40', '3.09', '3.37', '3.75'))),
         ('Instruction Following', 'Turn-Taking Naturalness', 'Moshi', 'PP-DG',
          'TEA', '1.44', '2.96', '3.40', '3.09', '3.37', '3.75')),
    ),
    _AUDIT_RULE_4833: (
        (10, 2, 'Table 2: Main results on multi-modal preference benchmarks.',
         (130, 226, 264, 327, 379, 415, 447, 484),
         ((205, 220, ('Model', 'VL- Reward', 'MM- RewardBench', 'ShareGPT- Video', 'Audio- HH', 'TA2T', 'Overall')),
          (506, 514, ('Omni-RRM-7B (sft+rl)', '67.1', '72.9', '80.2', '66.8', '65.0', '70.4'))),
         ('Omni-RRM-7B (sft+rl)', '67.1', '72.9', '80.2', '66.8', '65.0', '70.4')),
    ),
    _AUDIT_RULE_4882: (
        (13, 4, 'Table 4: Ablation on score representation strategies.',
         (257, 342, 369, 398, 436, 478),
         ((261, 264, ('Score-Representation', 'NDCG', 'Kendall', 'Pair-ACC', 'Top-1 ACC')),
          (273, 275, ('Scalar Regression', '0.8843', '0.1628', '58.84', '19.41')),
          (283, 286, ('Score as Text-CE', '0.8817', '0.1141', '56.19', '27.03')),
          (294, 296, ('Score as Text-KL', '0.8787', '0.1324', '56.94', '22.44')),
          (304, 307, ('Scalar Ranking', '0.9353', '0.4515', '71.07', '55.80'))), ()),
        (13, 6, 'Table 6: Ablation study of different reward functions',
         (257, 302, 345, 388, 431, 479),
         ((511, 514, ('Reward', 'NDCG', 'MRR', 'Kendall', 'Pair ACC (%)')),
          (555, 560, ('Dual Rewards', '0.9435 (+0.9%)', '0.7674 (+4.9%)', '0.4899 (+8.5%)', '72.38 (+1.7%)'))),
         ('Dual Rewards', '0.9435', '(+0.9%)', '0.7674', '(+4.9%)', '0.4899', '(+8.5%)', '72.38', '(+1.7%)')),
    ),
}


class _VerifiedSourceAudit:
    def __init__(self, proof, authority, pins=()):
        if authority is not _SOURCE_AUDIT_AUTHORITY:
            raise ConferencePublicationError('独立来源审查必须经过真实封存来源核验')
        self.proof_bytes = json_bytes(proof)
        self.pins = tuple(pins)

    def assert_unchanged(self):
        from git_file_bytes import read_regular_bytes
        try:
            if any(sha_bytes(read_regular_bytes(filename, **limits)) != pinned
                   for filename, pinned, limits in self.pins):
                raise ValueError('已核验字节改变')
        except (ValueError, OSError) as error:
            raise ConferencePublicationError('独立来源审查原证据在落盘前发生变化') from error


def _audit_excerpt(raw, span, label):
    if not isinstance(span, dict) or set(span) != {'start', 'end', 'sha256'}:
        raise ConferencePublicationError(f'{label}字节范围不正确')
    start, end = span['start'], span['end']
    if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(raw) or end - start > 4096:
        raise ConferencePublicationError(f'{label}字节范围不正确')
    excerpt = raw[start:end]
    if sha_bytes(excerpt) != span['sha256']:
        raise ConferencePublicationError(f'{label}原字节 SHA 不符')
    try:
        return excerpt.decode('utf-8')
    except UnicodeError as error:
        raise ConferencePublicationError(f'{label}不是完整 UTF-8 字节') from error


def _audit_pdf_table5(pdf):
    import fitz
    with fitz.open(stream=pdf, filetype='pdf') as document:
        captions = [(page.number, rect) for page in document for rect in page.search_for(_AUDIT_CAPTION)]
        if len(captions) != 1:
            raise ConferencePublicationError('认证 PDF 缺少唯一 Table 5 标题')
        index, caption = captions[0]
        page = document[index]
        words = [word for word in page.get_text('words') if caption.y1 < word[1] < caption.y1 + 85]

        def only(matches):
            if len(matches) != 1:
                raise ConferencePublicationError('认证 PDF 的 Table 5 行列未能唯一对应')
            return matches[0]

        mask = only([word for word in words if word[4] == 'VGGSound-DuetMask'])
        bbox = only([word for word in words if word[4] == '(BBox-based)'])
        metrics = [only([word for word in words if word[4] == label])
                   for label in ('CIoU@0.3(%)', 'CIoU@0.3')]
        if not bbox[0] < metrics[0][2] < mask[0] < metrics[1][2] or any(
                not bbox[1] < metric[1] < bbox[1] + 18 for metric in metrics):
            raise ConferencePublicationError('认证 PDF 的 Table 5 指标与分组未对应')
        rows = {}
        for label in ('(c)', 'Ours'):
            row = only([word for word in words if word[4] == label and word[2] < bbox[0]])
            cells = [only([word for word in words if abs(word[1] - row[1]) < 1
                           and metric[0] <= (word[0] + word[2]) / 2 <= metric[2]
                           and re.fullmatch(r'\d+\.\d+', word[4])])[4] for metric in metrics]
            rows[label] = {'bbox': cells[0], 'mask': cells[1]}
        if rows != {'(c)': {'bbox': '41.84', 'mask': '25.62'}, 'Ours': {'bbox': '53.27', 'mask': '33.59'}}:
            raise ConferencePublicationError('认证 PDF 的 Table 5 已核数值与事实审查不一致')
        return {'pdfPage': index + 1, 'table': 5, 'metric': 'CIoU@0.3', 'rows': rows}


def _audit_pdf_tables(pdf, rule, excerpts):
    import fitz
    proofs = []
    tables = _AUDIT_PDF_TABLES[rule]
    if len(excerpts) != len(tables):
        raise ConferencePublicationError('来源审查须绑定每张原表的独立逐字引文')
    with fitz.open(stream=pdf, filetype='pdf') as document:
        for (number, table, caption, bounds, expected_rows, tokens), excerpt in zip(tables, excerpts):
            label = f'PDF 第 {number} 页 Table {table}'
            caption_below = rule == _AUDIT_RULE_91
            has_caption = caption in excerpt if caption_below else excerpt.startswith(caption)
            if not has_caption or not all(token in excerpt for token in tokens):
                raise ConferencePublicationError(f'{label} 封存逐字引文缺少原表标题或数据')
            if not tokens and any(' '.join(cells) not in ' '.join(excerpt.split()) for _, _, cells in expected_rows):
                raise ConferencePublicationError(f'{label} 封存逐字引文缺少完整原表行')
            captions = [(page.number, rect) for page in document for rect in page.search_for(caption)]
            if len(captions) != 1 or captions[0][0] != number - 1:
                raise ConferencePublicationError(f'{label} 的印刷表标题未能唯一定位')
            caption_rect = captions[0][1]
            if (caption_below and caption_rect.y0 <= expected_rows[-1][1]) or (
                    not caption_below and caption_rect.y1 >= expected_rows[0][0]):
                raise ConferencePublicationError(f'{label} 的印刷表标题未能唯一定位')
            words = document[number - 1].get_text('words')
            grouped_header = None
            if rule == _AUDIT_RULE_2618:
                headers = []
                for left, right, expected in (
                        (96, 185, 'Instruction Following'), (185, 276, 'Turn-Taking Naturalness')):
                    cells = sorted((word for word in words
                                    if left <= word[0] < right and 135 <= word[1] <= 140),
                                   key=lambda word: word[0])
                    if ' '.join(word[4] for word in cells) != expected:
                        raise ConferencePublicationError(f'{label} 的两组指标表头未通过核对')
                    headers.append({'text': expected, 'wordBboxes': [
                        [round(coord, 3) for coord in word[:4]] for word in cells]})
                grouped_header = headers
            rows = []
            for top, bottom, expectations in expected_rows:
                row = []
                for left, right, expected in zip(bounds, bounds[1:], expectations):
                    matched = [word for word in words if left <= word[0] < right and top <= word[1] <= bottom]
                    matched.sort(key=lambda word: word[0] if table == 6 else (round(word[1]), word[0]))
                    seen = ' '.join(word[4] for word in matched)
                    if seen != expected:
                        raise ConferencePublicationError(f'{label} 的行列坐标或原值未通过核对：{expected}')
                    row.append({'text': seen, 'wordBboxes': [[round(coord, 3) for coord in word[:4]] for word in matched]})
                rows.append(row)
            proof = {'pdfPage': number, 'table': table, 'caption': caption,
                     'captionBbox': [round(coord, 3) for coord in captions[0][1]], 'rows': rows}
            if grouped_header is not None:
                proof['groupedHeader'] = grouped_header
            proofs.append(proof)
    return proofs


def _audit_cropped_image(generation, paper_id, page_body, pdf, rule, excerpts):
    import fitz
    from git_file_bytes import read_regular_bytes
    from publish_common import parse_markdown_images

    crop_spec = _AUDIT_IMAGE_CROPS[rule]
    label = f'{rule} 来源审查'
    if len(excerpts) != 1 or crop_spec['caption'].partition(': ')[2] not in excerpts[0]:
        raise ConferencePublicationError(f'{label} 缺少同篇已封存图片图注')
    view = generation.get('figurePublicationView') or {}
    matches = [item for item in view.get('nodeDerivation', {}).get('derivations', [])
               if item.get('paperId') == paper_id and item.get('figureOrdinal') == crop_spec['ordinal']
               and item.get('sha256') == crop_spec['sha256']]
    if len(matches) != 1:
        raise ConferencePublicationError(f'{label} 未命中所登记的裁切图像字节')
    item = matches[0]
    target = item.get('reviewTarget', {})
    frames = [asset for asset in generation.get('imageFiles', [])
              if asset.get('path') == item.get('newImagePath') and asset.get('paperId') == paper_id
              and asset.get('sourceSha256') == item['sha256']]
    images = parse_markdown_images(page_body)
    if len(frames) != 1 or sum(image['url'] == item.get('newUrl') for image in images) != 1 \
            or target.get('displayMode') != 'source-pdf-figure-crop' \
            or target.get('targetPrintedFigureNumber') != crop_spec['printed'] \
            or target.get('pdfPage') != crop_spec['pdfPage'] or target.get('originalPdfSha256') != sha_bytes(pdf):
        raise ConferencePublicationError(f'{label} 未绑定实际页面的认证裁切图')
    image_file = resolve_runtime_source_path(frames[0]['sourcePath'])
    proof_file = resolve_runtime_source_path(item['proofPath'])
    dirname = publication_dir(generation['conferenceId'], generation['processId']) / 'figure-crop-derivations'
    if not image_file.is_relative_to(dirname) or not proof_file.is_relative_to(dirname):
        raise ConferencePublicationError(f'{label} 裁切材料在固定目录之外')
    png = read_regular_bytes(image_file, limit=_AUDIT_PDF_MAX_BYTES)
    attached = read_regular_bytes(proof_file, limit=_AUDIT_PDF_MAX_BYTES)
    crop_proof = parse_json_bytes(attached, proof_file)
    check_self_hash(crop_proof, 'proofSha256')
    if sha_bytes(png) != item['sha256'] or len(png) != frames[0]['size'] \
            or crop_proof['proofSha256'] != item['proofSha256'] \
            or crop_proof.get('originalPdfSha256') != sha_bytes(pdf):
        raise ConferencePublicationError(f'{label} 裁切实物或派生证明字节不一致')
    crop = crop_proof['geometryProof']['geometry']['cropBox']
    with fitz.open(stream=pdf, filetype='pdf') as document:
        page = document[crop_spec['pdfPage'] - 1]
        caption = page.search_for(crop_spec['caption'])
        if len(caption) != 1 or not crop[1] + 100 < caption[0].y0 < crop[3]:
            raise ConferencePublicationError(f'{label} 裁切与原页图注坐标不符')
        if rule == _AUDIT_RULE_3374_IMAGE:
            table_words = [word for word in page.get_text('words') if word[4] in {'Pred', '0.423'}
                           and crop[0] <= word[0] < crop[2] and crop[1] <= word[1] < crop[1] + 9]
            if sorted(word[4] for word in table_words) != ['0.423', 'Pred']:
                raise ConferencePublicationError(f'{label} 原页未能证明所登记的顶部表格残片')
            geometry = {'retainedTableWords': [{'text': word[4], 'bbox': list(word[:4])} for word in table_words]}
        else:
            geometry = {'clippedColumnHeadings': _audit_emnlp2199_column_headings(page, crop, label)}
    figure_evidence = {
        'pdfPage': crop_spec['pdfPage'], 'figureNumber': crop_spec['printed'], 'pngSha256': item['sha256'],
        'cropProofSha256': item['proofSha256'], 'cropBox': crop, **geometry,
    }
    return figure_evidence, [(image_file, png), (proof_file, attached)]


def _audit_emnlp2199_column_headings(page, crop, label):
    headings = []
    for text in ('Uni-MoE-2.0', 'Ming-flash-omni', 'Qwen-3', 'Gemini-2.5-flash', 'Ground Truth'):
        matches = [box for box in page.search_for(text)
                   if crop[0] <= box.x0 < box.x1 <= crop[2] and box.y0 < crop[1] < box.y1]
        if len(matches) != 1 or (headings and headings[-1]['bbox'][2] >= matches[0].x0):
            raise ConferencePublicationError(f'{label} 原页未能证明裁切线切穿完整的五个列名')
        headings.append({'text': text, 'bbox': list(matches[0])})
    return headings


def _audit_pdf_density_units(pdf, excerpts):
    import fitz
    phrase = 'ratio of perception tokens'
    if len(excerpts) != 1 or phrase not in excerpts[0]:
        raise ConferencePublicationError('感知密度须绑定封存正文中词元定义的逐字引文')
    targets = (
        (2, phrase), (5, '4.2 Perception Density Reward'), (5, 'if token'),
        (5, 'to a perception unit and 0 otherwise'), (5, 'Perception Density Ratio'),
    )
    matches = []
    with fitz.open(stream=pdf, filetype='pdf') as document:
        for number, target in targets:
            boxes = document[number - 1].search_for(target) if len(document) >= number else []
            if not boxes:
                raise ConferencePublicationError('认证 PDF 缺少预期位置的词元计数定义')
            matches.append({'pdfPage': number, 'quote': target,
                            'wordBboxes': [[round(coord, 3) for coord in box] for box in boxes]})
    return matches


def _audit_visible_table_anchors(content, anchors):
    from publish_common import mask_protected_markdown_table_regions

    visible = mask_protected_markdown_table_regions(content)
    return all(content.count(anchor) == 1 and re.search(r'^' + re.escape(anchor) + r'$', visible, re.M)
               for anchor in anchors)


def _audit_merged_table_signature(markdown):
    from itertools import groupby

    rows = markdown.splitlines()
    if len(rows) < 3 or not re.fullmatch(r'\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+', rows[1]):
        return None
    signature = []
    for row in (rows[0], *rows[2:]):
        if not row.startswith('|') or not row.endswith('|'):
            return None
        cells = tuple(text for text, _ in groupby(cell.strip() for cell in row[1:-1].split('|')))
        signature.append(cells[:-1] if cells[-1:] == ('',) else cells)
    return signature


def _audit_matches_registered_tables(rule, claims):
    anchors = _AUDIT_MARKDOWN_ANCHORS.get(rule)
    if not anchors or not isinstance(claims, (tuple, list)) or len(claims) != len(anchors) \
            or not all(isinstance(claim, str) for claim in claims):
        return False
    if tuple(claims) == anchors:
        return True
    # Table extraction can repeat one merged cell across its underlying columns.
    # The source audit still requires the exact erroneous labels and values in
    # the same rows. Exact visible claim bytes and original PDF replay follow.
    return rule == _AUDIT_RULE_4882 and all(
        _audit_merged_table_signature(claim) == _audit_merged_table_signature(anchor)
        for claim, anchor in zip(claims, anchors))


def _audit_matches_registered_claims(rule, claims):
    if rule in _AUDIT_PROSE_ANCHORS:
        return isinstance(claims, (tuple, list)) and tuple(claims) == _AUDIT_PROSE_ANCHORS[rule]
    return _audit_matches_registered_tables(rule, claims)


def _audit_visible_claims(rule, content, claims):
    if rule not in _AUDIT_PROSE_ANCHORS:
        return _audit_visible_table_anchors(content, claims)
    from publish_common import mask_protected_markdown_table_regions, markdown_inline_code_ranges

    visible = mask_protected_markdown_table_regions(content)
    protected = markdown_inline_code_ranges(visible)
    for claim in claims:
        position = visible.find(claim)
        if content.count(claim) != 1 or position < 0 or any(
                start < position + len(claim) and end > position for start, end in protected):
            return False
    return True


def load_source_audit(filename, generation):
    """Read approved assertions after the normal process bundle is verified."""
    from git_file_bytes import read_regular_bytes

    conference_id, process_id = generation['conferenceId'], generation['processId']
    expected = publication_dir(conference_id, process_id) / f"source-audit-{generation['generationSha256']}.json"
    file = Path(filename)
    if file != expected or not file.is_absolute():
        raise ConferencePublicationError('来源审查清单须位于当前会议发布目录并以真实 generation SHA 命名')
    try:
        info = file.lstat()
        if stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536:
            raise ValueError('需要有大小上限的 0600 清单')
        raw = read_regular_bytes(file)
        manifest = parse_json_bytes(raw, file)
        now = file.lstat()
        if stat.S_IMODE(now.st_mode) != 0o600 or (now.st_dev, now.st_ino, now.st_ctime_ns) != (info.st_dev, info.st_ino, info.st_ctime_ns):
            raise ValueError('来源审查清单在读取期间改变')
    except (OSError, ValueError) as error:
        raise ConferencePublicationError('来源审查清单必须是真实、私有的固定路径：' + str(error)) from error
    identity = {key: generation[key] for key in ('conferenceId', 'processId', 'generationSha256')}
    if not isinstance(manifest, dict) or conference_id not in {'eccv-2026', 'emnlp-2026'} \
            or any(manifest.get(key) != value for key, value in identity.items()):
        raise ConferencePublicationError('来源审查清单格式、规则或 generation 身份不一致')
    batch = manifest.get('contract') == _AUDIT_BATCH_CONTRACT
    if batch:
        entries = manifest.get('assertions')
        if set(manifest) != {*identity, 'contract', 'assertions'} or not isinstance(entries, list) \
                or not 1 <= len(entries) <= len(_AUDIT_MARKDOWN_ANCHORS) + len(_AUDIT_PROSE_ANCHORS) \
                or any(not isinstance(entry, dict) for entry in entries):
            raise ConferencePublicationError('来源审查批清单格式不一致')
    else:
        if manifest.get('contract') != 'conference-source-audit-v1':
            raise ConferencePublicationError('来源审查清单格式、规则或 generation 身份不一致')
        entries = [{key: value for key, value in manifest.items() if key not in {*identity, 'contract'}}]
    string_fields = {'rule', 'paperId', 'pagePath', 'pageSha256', 'analysisExecutionId', 'analysisSha256',
                     'readerArticleSha256', 'sourceSnapshotSha256', 'sourceTextSha256', 'pdfSha256'}
    span_fields = {'claims', 'excerpts'} if batch else {'claim', 'excerpt'}
    rules = {**_AUDIT_MARKDOWN_ANCHORS, **_AUDIT_PROSE_ANCHORS} if batch else {_AUDIT_RULE: None}
    for entry in entries:
        if set(entry) != string_fields | span_fields or any(not isinstance(entry[key], str) for key in string_fields) \
                or entry['rule'] not in rules or entry['paperId'] != _AUDIT_PAPERS_BY_RULE[entry['rule']] \
                or not entry['paperId'].startswith(f"conference:{conference_id.rsplit('-', 1)[0]}:2026:"):
            raise ConferencePublicationError('来源审查清单格式、规则或 generation 身份不一致')
        if batch:
            count = len(rules[entry['rule']])
            if any(not isinstance(entry[key], list) or len(entry[key]) != count for key in span_fields):
                raise ConferencePublicationError('来源审查每条规则的正文与原表引文必须完整')
    if len({entry['paperId'] for entry in entries}) != len(entries):
        raise ConferencePublicationError('来源审查批清单不能重复绑定单篇')
    generation_file = expected.parent / 'generation.json'
    generation_bytes = read_regular_bytes(generation_file)
    if parse_json_bytes(generation_bytes, generation_file) != generation:
        raise ConferencePublicationError('来源审查 generation 原字节已改变')
    state_file = PROCESS_ROOT / process_id / 'state.json'
    state_bytes = read_regular_bytes(state_file)
    state = parse_json_bytes(state_bytes, state_file)
    check_self_hash(state, 'stateSha256')
    shared = [(file, raw), (generation_file, generation_bytes), (state_file, state_bytes)]
    verified = tuple(_load_source_audit_entry({**identity, 'contract': manifest['contract'], **entry},
                                             generation, state, shared) for entry in entries)
    return verified if batch else verified[0]


def _load_source_audit_entry(audit, generation, state, shared):
    from git_file_bytes import read_regular_bytes
    from markdown_hugo_gate import parse_frontmatter_content

    paper_id, rule = audit['paperId'], audit['rule']
    pages = [row for row in generation['files'] if row.get('kind') == 'paper' and row.get('paperId') == paper_id]
    if len(pages) != 1 or pages[0]['path'] != audit['pagePath'] or pages[0]['sourceSha256'] != audit['pageSha256']:
        raise ConferencePublicationError('来源审查没有绑定唯一真实页面')
    item = state.get('items', {}).get(paper_id, {})
    execution_id = safe_uuid(audit['analysisExecutionId'], '来源审查执行 ID')
    analysis_proof, source_proof = item.get('analysisProof', {}), item.get('sourceProof', {})
    if state.get('status') != 'complete' or state.get('completionReceiptSha256') != generation['completionReceiptSha256'] \
            or item.get('analysisRunId') != execution_id or item.get('status') != 'complete' \
            or any(audit[key] != analysis_proof.get(key) for key in ('analysisSha256', 'sourceSnapshotSha256')) \
            or audit['sourceTextSha256'] != source_proof.get('textSha256') or audit['pdfSha256'] != source_proof.get('pdfSha256'):
        raise ConferencePublicationError('来源审查与已完成的分析或来源凭证不一致')
    execution_root = under(RUNTIME, f'conference-analysis-executions/{execution_id}', '来源审查原执行')
    analysis_bytes = read_regular_bytes(execution_root / 'analysis.json')
    source_bytes = read_regular_bytes(execution_root / 'source.json')
    run_bytes = read_regular_bytes(execution_root / 'run.json')
    run = parse_json_bytes(run_bytes, execution_root / 'run.json')
    source = parse_json_bytes(source_bytes, execution_root / 'source.json')
    canonical = parse_json_bytes(analysis_bytes, execution_root / 'analysis.json')
    paper = canonical['papers'][0]
    reader = paper['apiReaderArticle'].encode('utf-8')
    text = source['sourceDetails']['text'].encode('utf-8')
    binding = source['sourceSnapshotBinding']['sourceBinding']
    if sha_bytes(analysis_bytes) != audit['analysisSha256'] or sha_bytes(source_bytes) != run.get('sourceFileSha256') \
            or run.get('completionReceipt', {}).get('receiptSha256') != analysis_proof.get('completionReceiptSha256') \
            or canonical.get('paperId') != paper_id or canonical.get('status') != 'complete' \
            or source.get('sourceSnapshotSha256') != audit['sourceSnapshotSha256'] \
            or stable(source['sourceSnapshotBinding']) != audit['sourceSnapshotSha256'] \
            or audit['readerArticleSha256'] != sha_bytes(reader) or audit['readerArticleSha256'] != paper.get('apiReaderArticleSha256') \
            or audit['sourceTextSha256'] != sha_bytes(text) or binding.get('textSha256') != audit['sourceTextSha256'] \
            or binding.get('pdfSha256') != audit['pdfSha256']:
        raise ConferencePublicationError('来源审查的原分析、原全文或封存 PDF 字节有变化')
    filename = paper_id.rsplit(':', 1)[-1] + '.pdf'
    pdf_file = under(RUNTIME, f"official-conference-acquisitions/{audit['conferenceId']}/pdfs/{filename}", '来源审查官方 PDF')
    pdf_limits = {'limit': _AUDIT_PDF_MAX_BYTES} if rule != _AUDIT_RULE else {}
    pdf = read_regular_bytes(pdf_file, **pdf_limits)
    if sha_bytes(pdf) != audit['pdfSha256']:
        raise ConferencePublicationError('来源审查的官方 PDF 与认证封存哈希不同')
    proof = {**audit, 'manifestFileSha256': sha_bytes(shared[0][1]), 'generationFileSha256': sha_bytes(shared[1][1]),
             'stateSha256': state['stateSha256'], 'sourceFileSha256': sha_bytes(source_bytes),
             'reviewerKind': 'independent-pdf-source-audit'}
    inputs = [*shared, (pdf_file, pdf),
              (execution_root / 'analysis.json', analysis_bytes), (execution_root / 'run.json', run_bytes),
              (execution_root / 'source.json', source_bytes)]
    if rule == _AUDIT_RULE:
        claim = _audit_excerpt(reader, audit['claim'], '待核原句')
        excerpt = _audit_excerpt(text, audit['excerpt'], '封存证据')
        table_context = (claim + _AUDIT_TABLE).encode()
        if claim != _AUDIT_SENTENCE or reader.count(claim.encode()) != 1 or reader.count(table_context) != 1 \
                or not excerpt.startswith(_AUDIT_CAPTION) \
                or not all(token in excerpt for token in ('(BBox-based)', 'VGGSound-DuetMask', '41.84', '53.27', '25.62', '33.59')):
            raise ConferencePublicationError('来源审查并非已登记的原句及完整 Table 5 引文')
        proof.update(claimText=claim, claimTableContextSha256=sha_bytes(table_context), tableEvidence=_audit_pdf_table5(pdf))
    else:
        claims = tuple(_audit_excerpt(reader, span, '待核正文表格') for span in audit['claims'])
        excerpts = [_audit_excerpt(text, span, '原表封存证据') for span in audit['excerpts']]
        if not _audit_matches_registered_claims(rule, claims) or not _audit_visible_claims(rule, reader.decode(), claims):
            raise ConferencePublicationError('来源审查与正式 Reader 的原表错误字节不一致')
        page_file = resolve_runtime_source_path(pages[0]['sourcePath'])
        page_bytes = read_regular_bytes(page_file)
        _, page_body = parse_frontmatter_content(pages[0]['path'], page_bytes.decode())
        if sha_bytes(page_bytes) != audit['pageSha256'] or not _audit_visible_claims(rule, page_body, claims):
            raise ConferencePublicationError('来源审查未命中当批发布页的原表错误字节')
        inputs.append((page_file, page_bytes))
        proof['claimTexts'] = list(claims)
        if rule in _AUDIT_IMAGE_CROPS:
            proof['figureEvidence'], image_inputs = _audit_cropped_image(
                generation, paper_id, page_body, pdf, rule, excerpts)
            inputs.extend(image_inputs)
        elif rule in _AUDIT_PROSE_ANCHORS:
            proof['definitionEvidence'] = _audit_pdf_density_units(pdf, excerpts)
        else:
            proof['tableEvidence'] = _audit_pdf_tables(pdf, rule, excerpts)
    return _VerifiedSourceAudit({**proof, 'auditSha256': stable(proof)}, _SOURCE_AUDIT_AUTHORITY,
                                [(filename, sha_bytes(raw), pdf_limits if filename == pdf_file else {})
                                 for filename, raw in inputs])


def _source_audit_stage(rule):
    return 'image' if rule in _AUDIT_IMAGE_CROPS else 'text'


def saved_source_audit_failure(index, record, *, generation_sha256=None, protocol=None):
    paper_id = record.get('paperId')
    if paper_id not in _AUDIT_PAPERS_BY_RULE.values():
        return None
    previous = None
    for failure, _ in index.get((record['path'], record['sourceSha256']), []):
        audit = failure.get('sourceAudit')
        if audit is None:
            continue
        body = {key: value for key, value in audit.items() if key != 'auditSha256'} if isinstance(audit, dict) else {}
        if not body or stable(body) != audit.get('auditSha256') or not isinstance(audit.get('rule'), str) \
                or _AUDIT_PAPERS_BY_RULE.get(audit['rule']) != paper_id \
                or audit.get('paperId') != paper_id or failure.get('paperId') != paper_id \
                or audit.get('pagePath') != record['path'] or audit.get('pageSha256') != record['sourceSha256'] \
                or audit.get('reviewerKind') != 'independent-pdf-source-audit' \
                or failure.get('stage') != _source_audit_stage(audit['rule']) \
                or (audit['rule'] != _AUDIT_RULE and (audit.get('contract') != _AUDIT_BATCH_CONTRACT
                    or not _audit_matches_registered_claims(audit['rule'], audit.get('claimTexts')))):
            raise ConferencePublicationError('独立会议来源审查失败凭证身份不一致')
        if (not generation_sha256 or audit.get('generationSha256') == generation_sha256) \
                and (not protocol or failure.get('protocol') == protocol):
            return failure
        previous = failure
    return previous


def _conference_source_figure_note(frontmatter, body):
    structure = str((frontmatter or {}).get('paper_digest_conference_structure') or '').strip()
    has_conf_images = bool(re.search(r'/images/conference/[^)\s]+/figure-\d+\.png', str(body or '')))
    if not has_conf_images and structure not in {
        'pdf-visual-quote-evidence-v1', 'pdf-visual-tables-v2', 'replayable-pdf-layout-v1',
    }:
        return ''
    return (
        '来源图注说明：本页论文原图来自官方会议 PDF 原页像素裁切，送审位置「图片 K」对应正文中'
        '该图出现的顺序，不要求与印刷编号 Figure M 或 DOM 序号机械相等。'
    )


def _conference_aggregate_text_scopes(chunks):
    """为分块开头沿用最近的论文标题，避免把相邻论文的陈述相互比较。"""
    heading = re.compile(r'^### ([1-9]\d*)\. \[.+\]\(/posts/conference-[^ )]+/\)\s*$', re.MULTILINE)
    previous = None
    notes = []
    for chunk in chunks:
        entries = list(heading.finditer(chunk))
        note = (
            '会议汇总按「### N. [论文题目]」分隔。每条核心摘要、评分理由、开源资源仅归属'
            '紧邻的上方编号标题。跨栏目矛盾须在同一论文条目内核实，不能将相邻论文混为一篇。'
        )
        if previous is not None and (not entries or chunk[:entries[0].start()].strip()):
            note += f'本分块第一个编号标题之前的内容延续论文 {previous}；若本块无编号标题，全文延续该论文。'
        if entries:
            previous = entries[-1].group(1)
        notes.append(note)
    return notes


def _validate_bounded_concurrency(value, *, label, low, high):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ConferencePublicationError(f'{label} 必须是 {low}–{high} 的整数')
    return value


def _resolve_image_concurrency(explicit_image_concurrency, workers, *, is_aggregate, phase_page_count):
    if explicit_image_concurrency is not None:
        return _validate_bounded_concurrency(
            explicit_image_concurrency, label='image_concurrency', low=1, high=5)
    raw_env = os.environ.get('PD_BLOG_REVIEW_IMAGE_CONCURRENCY', '').strip()
    if raw_env:
        try:
            return max(1, min(int(raw_env), 5))
        except ValueError:
            pass
    if workers <= 1:
        return 1
    if is_aggregate:
        return min(5, workers)
    effective_pages = max(1, min(workers, max(1, phase_page_count)))
    if effective_pages <= 4:
        return 4
    return max(2, min(4, 16 // effective_pages))


def review_pages(repo, records, workers=None, *, image_concurrency=None,
                 figure_review_contexts=None, source_audit=None, generation_sha256=None):
    """只复用「路径 + 字节」都通过的证据；确定性检查每次都要重跑。

    只补派已完成任务空出的并发位置；运行级账号错误立即停止新任务。
    在途页面仍可保存自己的通过记录，然后将原错误交回调用方。
    """
    from markdown_hugo_gate import parse_frontmatter_content, validate_markdown_format_gate
    if workers is not None:
        workers = _validate_bounded_concurrency(workers, label='concurrency', low=1, high=32)
    else:
        try:
            workers = int(os.environ.get('PD_BLOG_REVIEW_CONCURRENCY', '5').strip() or '5')
        except (TypeError, ValueError):
            workers = 5
        workers = max(1, min(int(workers), 32))
    if image_concurrency is not None:
        image_concurrency = _validate_bounded_concurrency(
            image_concurrency, label='image_concurrency', low=1, high=5)
    audits_by_page = {}
    if source_audit is not None:
        audits = source_audit if isinstance(source_audit, tuple) else (source_audit,)
        if not audits or any(not isinstance(audit, _VerifiedSourceAudit) for audit in audits):
            raise ConferencePublicationError('独立来源审查必须经过真实封存来源核验')
        for audit in audits:
            proof = json.loads(audit.proof_bytes)
            path = proof['pagePath']
            if (generation_sha256 and proof.get('generationSha256') != generation_sha256) \
                    or path in audits_by_page or sum(record.get('path') == path for record in records) != 1:
                raise ConferencePublicationError('独立来源审查未命中整批唯一目标')
            audits_by_page[path] = (audit, proof)
    module = load_publish_to_blog()
    module.BLOG_REPO = str(repo)
    module.CONTENT_DIR = str(repo / 'content' / 'posts')
    protocol = content_review_protocol(module)
    failures_by_page = _content_review_failure_index()
    chunk_fn = getattr(module, '_llm_review_post_chunk', None)
    img_fn = getattr(module, 'multimodal_review_images', None)
    chunk_sig = inspect.signature(chunk_fn).parameters if callable(chunk_fn) else {}
    img_sig = inspect.signature(img_fn).parameters if callable(img_fn) else {}
    chunk_accepts_source_note = 'source_figure_note' in chunk_sig
    img_accepts_passed_registry = 'passed_image_registry' in img_sig
    img_accepts_verified_images = 'verified_paper_images' in img_sig
    img_accepts_image_concurrency = 'image_concurrency' in img_sig
    passed_images_lock = threading.Lock()
    zero_warning_paper_images = {}
    ordered_records = sorted(enumerate(records), key=lambda pair: (pair[1].get('kind') == 'aggregate', pair[0]))
    non_aggregate_pairs = [pair for pair in ordered_records if pair[1].get('kind') != 'aggregate']
    aggregate_pairs = [pair for pair in ordered_records if pair[1].get('kind') == 'aggregate']
    paper_phase_count = len(non_aggregate_pairs)

    # 会议页支持与日更一致的 1–32 并发范围，每页自行保存内容审查记录，并跨页复用零警告已审图片。
    def _review_one(record):
        relative = safe_relative(record['path'], 'review 页面')
        raw = target_bytes(repo, record)
        digest = sha_bytes(raw)
        if digest != record['sourceSha256']:
            raise ConferencePublicationError(f'review 页面 SHA 漂移: {relative}')
        content = raw.decode('utf-8')
        frontmatter, body = parse_frontmatter_content(relative, content)
        issues = validate_markdown_format_gate(relative, frontmatter, body)
        if issues:
            raise_content_review_failure(record, digest, protocol, 'markdown', issues,
                f'Markdown gate 失败: {relative}: {issues}')
        if relative in audits_by_page:
            verified, proof = audits_by_page[relative]
            rule = proof['rule']
            if record.get('paperId') != proof['paperId'] or digest != proof['pageSha256']:
                raise ConferencePublicationError('独立来源审查未命中同一页面字节')
            if rule == _AUDIT_RULE:
                table_context = proof['claimText'] + _AUDIT_TABLE
                matches = content.count(table_context) == 1 \
                    and sha_bytes(table_context.encode()) == proof['claimTableContextSha256']
            else:
                claims = proof.get('claimTexts')
                matches = _audit_matches_registered_claims(rule, claims) and _audit_visible_claims(rule, body, claims)
            if not matches:
                raise ConferencePublicationError('独立来源审查未命中同一页面的唯一原句')
            verified.assert_unchanged()
            findings = [{'severity': 'error', 'description': message} for message in _AUDIT_FINDINGS[rule]]
            raise_content_review_failure(record, digest, protocol, _source_audit_stage(rule), findings,
                f'独立 PDF 来源审查拒稿: {relative}', sourceAudit=proof)
        previous_audit = saved_source_audit_failure(failures_by_page, record,
                                                     generation_sha256=generation_sha256, protocol=protocol)
        if previous_audit:
            message = f'同一页面字节仍有独立 PDF 来源拒稿: {relative}'
            if previous_audit.get('protocol') != protocol or (generation_sha256
                    and previous_audit['sourceAudit'].get('generationSha256') != generation_sha256):
                raise ConferencePublicationError(message + '；须以当前发布批次重新复核来源审查清单')
            raise ConferenceContentReviewFailure(message, {**previous_audit, 'message': message})
        key = stable({'path': relative, 'sha256': digest})
        cache = PUBLICATION_ROOT / 'page-review-passes' / f'{key}.json'
        if cache.exists():
            result = read_json(cache)
            signed = dict(result)
            declared = signed.pop('resultSha256', None)
            if declared != stable(signed) or result.get('path') != relative \
                    or result.get('sha256') != digest or result.get('passed') is not True \
                    or not protocols.has_valid_header(result, 'conference-page-content-review'):
                raise ConferencePublicationError(f'页面 review 缓存损坏: {relative}')
            return result
        if not os.environ.get('PAPER_ANALYZER_MODEL', '').strip():
            raise ConferencePublicationError('内容和多模态 review 必须配置模型，不能跳过')
        title = frontmatter.get('title', relative)
        source_figure_note = _conference_source_figure_note(frontmatter, body)
        chunks = module.split_review_content(content, module.get_blog_review_chunk_chars())
        if not chunks:
            raise_content_review_failure(record, digest, protocol, 'text', [],
                f'没有可审查正文: {relative}')
        saved_units = [text_review_unit_pass(record, digest, index,
                       sha_bytes(chunk.encode('utf-8')))
                       for index, chunk in enumerate(chunks)]
        for previous, failure_path in failures_by_page.get((relative, digest), []):
            if unchanged_content_rejection_blocks_retry(
                same_input=True, completed=previous.get('completed', True),
                failure_kind=classify_review_failure(previous['issues']) or 'content',
                previous_protocol=previous.get('protocol'), current_protocol=protocol,
            ):
                message = ('同一字节的内容拒稿须先修正页面或变更有效审查协议；'
                           f'失败原因记录: {failure_path}')
                raise ConferenceContentReviewFailure(message, {**previous, 'message': message})
        is_aggregate = record.get('kind') == 'aggregate'
        aggregate_scopes = _conference_aggregate_text_scopes(chunks) if is_aggregate else None
        chunk_findings_by_index = {}
        pending_chunks = []
        for index, chunk in enumerate(chunks):
            saved_unit = saved_units[index]
            if saved_unit is not None:
                chunk_findings_by_index[index] = saved_unit['issues']
            else:
                pending_chunks.append((index, chunk, sha_bytes(chunk.encode('utf-8'))))

        def _run_text_chunk(entry, cancel_event=None):
            index, chunk, chunk_sha = entry
            if cancel_event is not None and cancel_event.is_set():
                return None
            chunk_kwargs = {'required': True, 'chunk_label': f'{index + 1}/{len(chunks)}'}
            if chunk_accepts_source_note:
                scope = aggregate_scopes[index] if aggregate_scopes else ''
                text_context = '\n'.join(filter(None, (source_figure_note, scope)))
                if text_context:
                    chunk_kwargs['source_figure_note'] = text_context
            with with_llm_usage_context({
                'stage': 'publish.text',
                'paperId': record.get('paperId') or relative,
                'workflow': 'conference',
            }):
                passed, findings, proposed = interpret_readonly_text_unit(chunk,
                    module._llm_review_post_chunk(chunk, title, **chunk_kwargs))
            if passed is not True or proposed != chunk:
                if cancel_event is not None:
                    cancel_event.set()
                return {'ok': False, 'index': index, 'findings': findings,
                        'message': f'正文语义 review 未通过或建议修改: {relative}',
                        'details': {'chunkIndex': index + 1, 'chunkCount': len(chunks),
                                    'proposedChanged': proposed != chunk}}
            if module.count_blocking_review_issues(findings):
                if cancel_event is not None:
                    cancel_event.set()
                return {'ok': False, 'index': index, 'findings': findings,
                        'message': f'正文分块 review 存在阻断问题: {relative}',
                        'details': {'chunkIndex': index + 1, 'chunkCount': len(chunks)}}
            if sha_bytes(target_bytes(repo, record)) != digest:
                raise ConferencePublicationError(f'只读 review 期间页面变化: {relative}')
            text_review_unit_pass(record, digest, index, chunk_sha, issues=findings, protocol=protocol)
            return {'ok': True, 'index': index, 'findings': findings}

        if is_aggregate and len(pending_chunks) > 1 and workers > 1:
            chunk_failed = threading.Event()
            chunk_outcomes = run_bounded_llm_tasks(
                pending_chunks,
                lambda item: _run_text_chunk(item, cancel_event=chunk_failed),
                workers,
            )
            if len(chunk_outcomes) != len(pending_chunks):
                raise ConferencePublicationError(f'汇总正文分块审查返回集合不完整: {relative}')
            failed_outcomes = [outcome for outcome in chunk_outcomes
                               if isinstance(outcome, dict) and not outcome.get('ok')]
            if failed_outcomes:
                first_failure = min(failed_outcomes, key=lambda item: item['index'])
                raise_content_review_failure(
                    record, digest, protocol, 'text', first_failure['findings'],
                    first_failure['message'], **first_failure['details'])
            for outcome in chunk_outcomes:
                if not isinstance(outcome, dict) or not outcome.get('ok'):
                    raise ConferencePublicationError(f'汇总正文分块审查结果缺失: {relative}')
                chunk_findings_by_index[outcome['index']] = outcome['findings']
        else:
            for entry in pending_chunks:
                outcome = _run_text_chunk(entry)
                if not outcome['ok']:
                    raise_content_review_failure(
                        record, digest, protocol, 'text', outcome['findings'],
                        outcome['message'], **outcome['details'])
                chunk_findings_by_index[outcome['index']] = outcome['findings']

        found = []
        for index in range(len(chunks)):
            found.extend(chunk_findings_by_index[index])
        matches = module.parse_markdown_images(content)
        if matches:
            from conference_publication_figure_view import review_contexts_for_page
            selected_contexts = (review_contexts_for_page(
                figure_review_contexts, record, content, module.parse_markdown_images)
                if figure_review_contexts else {})
            clean_passed_images = {}
            img_kwargs = {'required': True}
            if selected_contexts:
                img_kwargs['publication_figure_contexts'] = selected_contexts
            if img_accepts_passed_registry:
                img_kwargs['passed_image_registry'] = clean_passed_images
            if img_accepts_verified_images:
                with passed_images_lock:
                    known_images = dict(zero_warning_paper_images)
                if known_images:
                    img_kwargs['verified_paper_images'] = known_images
            if img_accepts_image_concurrency:
                img_kwargs['image_concurrency'] = _resolve_image_concurrency(
                    image_concurrency, workers,
                    is_aggregate=is_aggregate,
                    phase_page_count=1 if is_aggregate else paper_phase_count,
                )
            with with_llm_usage_context({
                'stage': 'publish.figure',
                'paperId': record.get('paperId') or relative,
                'workflow': 'conference',
            }):
                passed, findings = module.multimodal_review_images(content, title, **img_kwargs)
            if passed is not True:
                raise_content_review_failure(
                    record, digest, protocol, 'image', findings,
                    f'图片多模态 review 未通过: {relative}', imageCount=len(matches))
            if not findings and clean_passed_images:
                with passed_images_lock:
                    zero_warning_paper_images.update(clean_passed_images)
            found.extend(findings)
        if module.count_blocking_review_issues(found):
            raise_content_review_failure(
                record, digest, protocol, 'blocking-issues', found,
                f'内容 review 存在阻断问题: {relative}')
        result = {**current_header('conference-page-content-review'), 'path': relative,
                  'sha256': digest, 'passed': True, 'issues': found,
                  'imageCount': len(matches), 'protocol': protocol}
        result['resultSha256'] = stable(result)
        if sha_bytes(target_bytes(repo, record)) != digest:
            raise ConferencePublicationError(f'只读 review 期间页面变化: {relative}')
        write_exact(cache, json_bytes(result))
        return result

    def _collect_page(record):
        for delay in (45, 60, None):
            try:
                return _review_one(record)
            except ConferenceContentReviewFailure as rejected:
                return rejected.result
            except PublishLLMUnavailable as error:
                # The review client has already applied its normal transport
                # retries. Give a short-lived SSL outage time to clear before
                # retrying only this page through its existing caches.
                if delay is None or '<urlopen error [SSL: UNEXPECTED_EOF_WHILE_READING]' not in str(error):
                    raise
                print(f'[publish-conference] 页面审查连接中断，{delay}s 后续审该页。', file=sys.stderr, flush=True)
                time.sleep(delay)

    # Only explicit, durably recorded content rejections are collected. Provider,
    # storage, changed bytes and corrupt receipts still escape the worker and
    # stop new dispatch while already-started reviews settle and save passes.
    # Review paper pages BEFORE aggregate pages so zero-warning passed images
    # populate verified_paper_images for aggregate deduplication.
    # Restore original generation order before receipts/full-batch SHA construction.
    indexed_results = {}
    for phase_pairs in (non_aggregate_pairs, aggregate_pairs):
        if not phase_pairs:
            continue
        phase_scheduled = [record for _, record in phase_pairs]
        phase_results = run_bounded_llm_tasks(phase_scheduled, _collect_page, workers)
        if len(phase_results) != len(phase_scheduled):
            raise ConferencePublicationError('会议逐页审查返回集合不完整')
        for (index, _), result in zip(phase_pairs, phase_results):
            indexed_results[index] = result
    results = [indexed_results[index] for index in range(len(records))]
    failures = [result for result in results if result.get('passed') is not True]
    if failures:
        body = {**current_header('conference-page-content-review-batch-failure'),
                'status': 'blocked', 'protocol': protocol, 'pages': results}
        digest = stable(body)
        write_exact(PUBLICATION_ROOT / 'page-review-batch-failures' / f'{digest}.json',
                    json_bytes({**body, 'batchSha256': digest}))
        raise ConferencePublicationError('；'.join(result['message'] for result in failures)
            + f'；整批正常审查已结束，仍有 {len(failures)} 页拒稿，失败原因记录: {digest}')
    return {'status': 'passed', 'protocol': protocol, 'pages': results}


def review(conference_id, process_id, *, source_audit_manifest=None,
           workers=None, image_concurrency=None):
    if workers is not None:
        _validate_bounded_concurrency(workers, label='concurrency', low=1, high=32)
    if image_concurrency is not None:
        _validate_bounded_concurrency(image_concurrency, label='image_concurrency', low=1, high=5)
    repo, images = blog_repo(), image_repo()
    with shared_publication_repository_locks(
            repo, images,
            blog_owner=f'conference-review:{conference_id}',
            image_owner=f'conference-review-images:{conference_id}'):
        if (publication_dir(conference_id, process_id) / 'publish.json').exists():
            if source_audit_manifest:
                raise ConferencePublicationError('独立来源审查只允许未发布会议')
            result = publication_state(conference_id, process_id)
            print(json.dumps(result, ensure_ascii=False))
            return result
        _, receipt = _review_generation_locked(
            conference_id, process_id, repo, images,
            source_audit_manifest=source_audit_manifest,
            workers=workers, image_concurrency=image_concurrency,
        )
        print(json.dumps({'status': 'reviewed', 'reviewSha256': receipt['reviewSha256']}))


def _snapshot_review_source_pins(conference_id, process_id, generation):
    """Capture physical SHA-256 pins for the closing review fence.

    Returns None if canonical process/runtime files are absent (e.g. unit tests
    with mocked process_bundle) or unreadable, ensuring the caller either
    rejects mid-review drift or falls back to full validate_generation().
    """
    gen_file = publication_dir(conference_id, process_id) / 'generation.json'
    process_dir = PROCESS_ROOT / process_id
    state_file = process_dir / 'state.json'
    completion_file = process_dir / 'completion-receipt.json'
    if not (gen_file.exists() and state_file.exists() and completion_file.exists()):
        return None
    try:
        gen_sha = sha_bytes(read_bytes(gen_file))
        state_bytes = read_bytes(state_file)
        state_sha = sha_bytes(state_bytes)
        completion_sha = sha_bytes(read_bytes(completion_file))
        state_obj = parse_json_bytes(state_bytes, state_file)
        maint_dir = process_dir / 'review-reader-maintenance'
        maint_entries = []
        if maint_dir.exists():
            if maint_dir.is_symlink() or not maint_dir.is_dir():
                return None
            for entry in sorted(maint_dir.iterdir(), key=lambda item: item.name):
                if entry.is_symlink() or not entry.is_dir():
                    return None
                batch_files = {}
                for name in ('manifest.json', 'adoption.json', 'adoption-after-state.json',
                             'registration.json', 'registered-state.json', 'baseline-state.json',
                             'generation.json', 'review-batch.json'):
                    candidate = entry / name
                    if candidate.exists():
                        batch_files[name] = sha_bytes(read_bytes(candidate))
                windows_dir = entry / 'windows'
                window_entries = []
                if windows_dir.exists():
                    if windows_dir.is_symlink() or not windows_dir.is_dir():
                        return None
                    for win in sorted(windows_dir.iterdir(), key=lambda item: item.name):
                        if win.is_symlink() or not win.is_dir():
                            return None
                        win_files = {}
                        for wname in ('manifest.json', 'registration.json', 'baseline-progress.json'):
                            wfile = win / wname
                            if wfile.exists():
                                win_files[wname] = sha_bytes(read_bytes(wfile))
                        window_entries.append((win.name, win_files))
                maint_entries.append((entry.name, batch_files, window_entries))
        source_paths = set()
        for record in list(generation.get('files') or []) + list(generation.get('imageFiles') or []):
            recorded = record.get('sourcePath') if isinstance(record, dict) else None
            if recorded:
                resolved = resolve_runtime_source_path(recorded)
                source_paths.add((str(resolved), sha_bytes(read_bytes(resolved))))
        view = generation.get('figurePublicationView')
        if isinstance(view, dict):
            if view.get('manifestPath'):
                mpath = resolve_runtime_source_path(view['manifestPath'])
                source_paths.add((str(mpath), sha_bytes(read_bytes(mpath))))
            for record in list(view.get('rawFiles') or []) + list(view.get('rawImageFiles') or []):
                recorded = record.get('sourcePath') if isinstance(record, dict) else None
                if recorded:
                    resolved = resolve_runtime_source_path(recorded)
                    source_paths.add((str(resolved), sha_bytes(read_bytes(resolved))))
            node = view.get('nodeDerivation')
            if isinstance(node, dict):
                for item in node.get('derivations') or []:
                    if not isinstance(item, dict):
                        continue
                    for field in ('proofPath', 'derivedSourcePath'):
                        recorded = item.get(field)
                        if recorded:
                            resolved = resolve_runtime_source_path(recorded)
                            source_paths.add((str(resolved), sha_bytes(read_bytes(resolved))))
        exec_root = RUNTIME / 'conference-analysis-executions'
        items = state_obj.get('items') if isinstance(state_obj, dict) else None
        if isinstance(items, dict):
            for paper_id in sorted(items):
                item = items[paper_id]
                run_id = item.get('analysisRunId') if isinstance(item, dict) else None
                if isinstance(run_id, str) and run_id:
                    for fname in ('analysis.json', 'run.json', 'source.json'):
                        fpath = exec_root / run_id / fname
                        if not fpath.exists():
                            return None
                        source_paths.add((str(fpath), sha_bytes(read_bytes(fpath))))
        return {
            'generation.json': gen_sha,
            'state.json': state_sha,
            'completion-receipt.json': completion_sha,
            'gateFingerprint': gate_fingerprint(),
            'maintenance': maint_entries,
            'sources': sorted(source_paths),
        }
    except (ConferencePublicationError, OSError):
        return None


def _review_generation_locked(conference_id, process_id, repo, images, *,
                              source_audit_manifest=None, allow_committed=True,
                              workers=None, image_concurrency=None):
    generation, blog_snapshot, image_snapshot = validate_generation(
        conference_id, process_id, repo, images, allow_committed=allow_committed)
    entry_source_pins = _snapshot_review_source_pins(conference_id, process_id, generation)
    audit = load_source_audit(source_audit_manifest, generation) if source_audit_manifest else None
    require_content_review_runtime(repo)
    # 先运行免费的本地 Markdown 门禁并把阻断页落盘为正式失败记录（便于定向重分析），
    # 再跑本地 Hugo 渲染门禁与付费语义/多模态审查。整个 review 对博客和图片仓库均只读。
    from markdown_hugo_gate import parse_frontmatter_content, validate_markdown_format_gate
    module = load_publish_to_blog()
    protocol = content_review_protocol(module)
    md_results = []
    md_failures = []
    for record in publication_page_files(generation):
        relative = safe_relative(record['path'], 'review 页面')
        raw = target_bytes(repo, record)
        digest = sha_bytes(raw)
        if digest != record['sourceSha256']:
            raise ConferencePublicationError(f'review 页面 SHA 漂移: {relative}')
        content = raw.decode('utf-8')
        frontmatter, body = parse_frontmatter_content(relative, content)
        issues = validate_markdown_format_gate(relative, frontmatter, body)
        if issues:
            try:
                raise_content_review_failure(
                    record, digest, protocol, 'markdown', issues,
                    f'Markdown gate 失败: {relative}: {issues}')
            except ConferenceContentReviewFailure as rejected:
                md_failures.append(rejected.result)
                md_results.append(rejected.result)
        else:
            md_results.append({'path': relative, 'sha256': digest, 'passed': True})
    if md_failures:
        batch_body = {**current_header('conference-page-content-review-batch-failure'),
                      'status': 'blocked', 'protocol': protocol, 'pages': md_results}
        batch_digest = stable(batch_body)
        write_exact(PUBLICATION_ROOT / 'page-review-batch-failures' / f'{batch_digest}.json',
                    json_bytes({**batch_body, 'batchSha256': batch_digest}))
        raise ConferencePublicationError('；'.join(item['message'] for item in md_failures)
            + f'；Markdown 门禁阻断 {len(md_failures)} 页，失败原因记录: {batch_digest}')
    hugo = run_hugo(repo, generation)
    from conference_publication_figure_view import review_contexts_from_generation
    content_review = review_pages(repo, publication_page_files(generation),
        workers=workers,
        **({'image_concurrency': image_concurrency} if image_concurrency is not None else {}),
        figure_review_contexts=review_contexts_from_generation(generation),
        generation_sha256=generation.get('generationSha256'),
        **({'source_audit': audit} if audit else {}))
    if content_review.get('status') != 'passed':
        raise ConferencePublicationError('会议页面语义 review 未通过')
    exit_source_pins = (
        _snapshot_review_source_pins(conference_id, process_id, generation)
        if entry_source_pins is not None else None
    )
    if entry_source_pins is not None and exit_source_pins == entry_source_pins:
        final_generation, final_blog_snapshot, final_image_snapshot = validate_generation(
            conference_id, process_id, repo, images,
            allow_committed=allow_committed, verify_author_sources=False)
    else:
        if entry_source_pins is not None:
            raise ConferencePublicationError(
                '会议 generation、process 状态、维护记录或来源快照在审查期间改变，请重新 review')
        final_generation, final_blog_snapshot, final_image_snapshot = validate_generation(
            conference_id, process_id, repo, images, allow_committed=allow_committed)
    if (final_generation, final_blog_snapshot, final_image_snapshot) != (
            generation, blog_snapshot, image_snapshot):
        raise ConferencePublicationError('会议 generation 或发布仓库快照在审查期间改变，请重新 review')
    require_publication_figure_view_ready(generation)
    legacy_generation = not external_image_generation(generation)
    body = {**current_header('conference-blog-mechanical-review' if legacy_generation else 'conference-blog-review'),
            'conferenceId': conference_id, 'processId': process_id,
            'generationSha256': generation['generationSha256'],
            'baseHead': generation['baseHead'], 'remoteMainBefore': generation['remoteMainBefore'],
            'files': generation['files'], 'imageFiles': generation['imageFiles'],
            'imageBaseHead': generation['imageBaseHead'],
            'imageRemoteMainBefore': generation['imageRemoteMainBefore'],
            'hugo': hugo, **({'contentReview': content_review} if not legacy_generation else {})}
    receipt = {**body, 'reviewSha256': stable(body)}
    rewrite_unpublished_receipt(
        publication_dir(conference_id, process_id) / 'review.json',
        json_bytes(receipt), 'review receipt',
        lambda previous: previous.get('conferenceId') == conference_id
        and previous.get('processId') == process_id)
    return final_generation, receipt


def validate_review(generation, receipt, *, current=True):
    body = dict(receipt)
    declared = body.pop('reviewSha256', None)
    gate = receipt.get('hugo') or {}
    legacy = not external_image_generation(generation)
    if not has_transaction_header(receipt, 'conference-blog-mechanical-review' if legacy else 'conference-blog-review') \
            or declared != stable(body) \
            or any(receipt.get(key) != generation.get(key) for key in
                   ('conferenceId', 'processId', 'baseHead', 'files', 'imageFiles')) \
            or receipt.get('generationSha256') != generation['generationSha256'] \
            or gate.get('status') != 'passed' \
            or (not legacy and (not has_mechanical_gate_format(gate)
                                or (current and gate.get('implementationSha256') != gate_fingerprint()))):
        raise ConferencePublicationError('review receipt 无效或门禁实现变化，请重新 review')
    pages = gate.get('pages')
    page_files = publication_page_files(generation)
    if not legacy and (pages is None or not isinstance(pages, list) or len(pages) != len(page_files) \
            or {(p.get('path'), p.get('sourceSha256')) for p in pages} != {
                (r['path'], r['sourceSha256']) for r in page_files}):
        raise ConferencePublicationError('review HTML 页面集合不闭合')
    audited = [page for page in page_files if page.get('paperId') in _AUDIT_PAPERS_BY_RULE.values()]
    if current and audited:
        failures_by_page = _content_review_failure_index()
        if any(saved_source_audit_failure(failures_by_page, page) for page in audited):
            raise ConferencePublicationError('当前页面仍有独立 PDF 来源拒稿，须修正文后重新审查')
    if legacy:
        return
    content = receipt.get('contentReview')
    if content is None:
        # v2 凭证的含义中途变过：早期版本写 version 2 但不写 contentReview，
        # 当时的 validate_review 也不要求它。那些已发布凭证的自哈希、
        # files/imageFiles、generationSha256 和 HTML 检查的页面集合都对得上，
        # 是当时程序按原规则生成的记录——但它们只证明 HTML 检查通过，
        # 没有做过正文与图片审查。所以只对已发布凭证（current=False）按旧格式
        # 识别；待推送的凭证照旧必须带一份通过的 contentReview。
        if current or 'schemaFingerprint' in receipt:
            raise ConferencePublicationError('会议页面语义 review 凭证缺失，必须重新 review')
        return
    if not isinstance(content, dict) or content.get('status') != 'passed':
        raise ConferencePublicationError('会议页面语义 review 凭证无效')
    reviewed = content.get('pages')
    if [(p.get('path'), p.get('sha256'), p.get('passed')) for p in reviewed or []] != [
            (r['path'], r['sourceSha256'], True) for r in publication_page_files(generation)]:
        raise ConferencePublicationError('逐页内容 review 与 generation 不一致')
    protocol = content.get('protocol')
    if current:
        if protocol != content_review_protocol(load_publish_to_blog()):
            raise ConferencePublicationError('会议页面语义 review 凭证无效')
    elif not isinstance(protocol, str) or not protocol:
        # 已发布凭证的协议指纹绑定的是当时的审查代码、模型和 Hugo 运行时，
        # 当前发布器已经算不出那个值。拿当前哈希去比，会让每一次发布器改动
        # 都把已发布的会议判成无效，等于把历史凭证绑死在最新代码上。
        # 历史批次保留原协议；跨协议复用的逐页原通过凭证在下方独立核验，
        # 页面与 generation 的绑定仍由上面的逐页核对保证。
        raise ConferencePublicationError('会议页面语义 review 协议字段不闭合')
    for page in reviewed:
        if page.get('protocol') == protocol:
            continue  # Preserve the original same-protocol v2 receipt format.
        original = dict(page)
        declared = original.pop('resultSha256', None)
        key = stable({'path': safe_relative(page['path'], '原通过页面'), 'sha256': page['sha256']})
        cache = PUBLICATION_ROOT / 'page-review-passes' / f'{key}.json'
        if not SHA_RE.fullmatch(str(protocol or '')) \
                or not SHA_RE.fullmatch(str(page.get('protocol') or '')) \
                or not protocols.has_valid_header(page, 'conference-page-content-review') \
                or not SHA_RE.fullmatch(str(declared or '')) or declared != stable(original) \
                or not cache.exists() or read_json(cache) != page:
            raise ConferencePublicationError('会议页面复用的原通过凭证或独立审查协议字段不闭合')


def conference_sidecar_urls(pages, generation):
    records = [record for record in generation.get('files', []) if record.get('kind') == 'sidecar']
    if not records:
        return []
    prefixes = set()
    for page in pages:
        parsed = urlsplit(str(page.get('url') or ''))
        if parsed.scheme not in {'https', 'http'} or not parsed.netloc or '/posts/' not in parsed.path:
            raise ConferencePublicationError('会议研究工作区公开地址缺少有效的已审页面路径')
        base_path = parsed.path.split('/posts/', 1)[0].rstrip('/')
        prefixes.add((parsed.scheme, parsed.netloc, base_path))
    if len(prefixes) != 1:
        raise ConferencePublicationError('会议研究工作区公开地址缺少唯一已审页面站点')
    scheme, hostname, base_path = next(iter(prefixes))
    urls = []
    for record in records:
        rel = Path(record['path'])
        if not rel.parts or rel.parts[0] != 'static':
            raise ConferencePublicationError(f'会议研究工作区文件路径非法: {record["path"]}')
        public_relative = Path(*rel.parts[1:]).as_posix()
        urls.append((f'{scheme}://{hostname}{base_path}/{public_relative}', record))
    return urls


def verify_conference_publication_urls(pages, image_records, generation):
    result = verify_publication_urls(pages, image_records, IMAGE_BASE_URL)
    if result.get('status') != 'passed':
        return result
    checks = list(result.get('checks', []))
    def check_sidecar(item):
        url, record = item
        observed = fetch_public(url)
        if observed['url'] != url or sha_bytes(observed['body']) != record['sourceSha256'] \
                or len(observed['body']) != record['size']:
            raise ConferencePublicationError('会议研究工作区线上地址或实际字节与已审文件不一致')
        return {'url': url, 'sha256': sha_bytes(observed['body']), 'kind': 'sidecar'}
    urls = conference_sidecar_urls(pages, generation)
    if urls:
        with ThreadPoolExecutor(max_workers=4, thread_name_prefix='conference-sidecar-verify') as pool:
            checks.extend(pool.map(check_sidecar, urls))
    return {**result, 'checks': checks}


def remote_identities_equivalent(actual_identity, expected_identity, *, repo=None):
    if not isinstance(actual_identity, str) or not isinstance(expected_identity, str):
        return False
    if actual_identity == expected_identity:
        return True
    try:
        snapshot = remote_snapshot(repo or blog_repo())
    except Exception:
        return False
    return remote_identity_matches(snapshot, actual_identity) and remote_identity_matches(snapshot, expected_identity)


def push_commit_receipt_path(conference_id, process_id):
    return publication_dir(conference_id, process_id) / 'push-commit.json'


def validate_push_commit_receipt(conference_id, process_id, generation, receipt, pushed, *, repo=None, images=None):
    if not isinstance(pushed, dict):
        raise ConferencePublicationError('push-commit receipt 格式无效')
    check_self_hash(pushed, 'pushCommitSha256')
    commit = pushed.get('publicationCommit')
    image_commit = pushed.get('imagePublicationCommit')
    if pushed.get('contract') != 'conference-blog-push-commit' or pushed.get('version') != 1 \
            or pushed.get('conferenceId') != conference_id or pushed.get('processId') != process_id \
            or pushed.get('generationSha256') != generation['generationSha256'] \
            or pushed.get('reviewSha256') != receipt['reviewSha256'] \
            or pushed.get('baseHead') != generation['baseHead'] \
            or pushed.get('imageBaseHead') != generation['imageBaseHead'] \
            or pushed.get('files') != generation['files'] \
            or pushed.get('imageFiles') != generation['imageFiles'] \
            or not re.fullmatch(r'[0-9a-f]{40}', str(commit or '')) \
            or not re.fullmatch(r'[0-9a-f]{40}', str(image_commit or '')) \
            or pushed.get('remoteVerifiedOid') != commit \
            or pushed.get('imageRemoteVerifiedOid') != image_commit \
            or not remote_identities_equivalent(pushed.get('remoteIdentitySha256'), generation['remoteIdentitySha256'], repo=repo) \
            or not remote_identities_equivalent(pushed.get('imageRemoteIdentitySha256'), generation['imageRemoteIdentitySha256'], repo=images or image_repo()):
        raise ConferencePublicationError('push-commit receipt 与 generation/review 不闭合')
    return pushed


def write_push_commit_receipt(conference_id, process_id, generation, receipt, commit, image_commit,
                              remote, image_remote, *, repo=None, images=None):
    path = push_commit_receipt_path(conference_id, process_id)
    if path.exists():
        existing = read_json(path)
        validate_push_commit_receipt(
            conference_id, process_id, generation, receipt, existing, repo=repo, images=images)
        if existing.get('publicationCommit') != commit or existing.get('imagePublicationCommit') != image_commit:
            raise ConferencePublicationError('已存在绑定不同提交的 push-commit receipt')
        return existing
    body = {
        'contract': 'conference-blog-push-commit',
        'version': 1,
        'conferenceId': conference_id,
        'processId': process_id,
        'generationSha256': generation['generationSha256'],
        'reviewSha256': receipt['reviewSha256'],
        'publicationCommit': commit,
        'imagePublicationCommit': image_commit,
        'remoteName': 'origin',
        'remoteVerifiedOid': remote['remoteMain'],
        'imageRemoteVerifiedOid': image_remote['remoteMain'],
        'baseHead': generation['baseHead'],
        'imageBaseHead': generation['imageBaseHead'],
        'files': generation['files'],
        'imageFiles': generation['imageFiles'],
        'remoteIdentitySha256': remote['remoteIdentitySha256'],
        'imageRemoteIdentitySha256': image_remote['remoteIdentitySha256'],
        'pushedAt': datetime.now(timezone.utc).isoformat(),
    }
    payload = {**body, 'pushCommitSha256': stable(body)}
    write_exact(path, json_bytes(payload))
    return payload


def _bridge_unminified_review_pages(repo, generation, reviewed_pages, commit, image_commit):
    """兼容 --minify 对齐前已推送的历史 review receipt。

    仅当同一已提交 commit 在无 --minify 下逐页复现原 review receipt 的
    projectionSha256 与 pageIdentitySha256，且开启 --minify 后可见正文与公式计数完全
    不变时，才返回该 commit 在 --minify 下的页面投影供线上 GET 验收。"""
    if not commit or not reviewed_pages or not any('pageIdentitySha256' in p for p in reviewed_pages):
        return None
    render_generation = {**generation, 'baseHead': commit, 'renderTree': commit,
                         'renderImageTree': image_commit}
    plain_pages = run_hugo(repo, render_generation, minify=False)['pages']
    minified_pages = run_hugo(repo, render_generation, minify=True)['pages']
    if len(plain_pages) != len(reviewed_pages) or len(minified_pages) != len(reviewed_pages):
        return None
    for reviewed, plain, minified in zip(reviewed_pages, plain_pages, minified_pages):
        if any(reviewed.get(k) != plain.get(k)
               for k in ('path', 'sourceSha256', 'url', 'projectionSha256', 'pageIdentitySha256', 'formulaCount')):
            return None
        if any(reviewed.get(k) != minified.get(k)
               for k in ('path', 'sourceSha256', 'url', 'projectionSha256', 'formulaCount')):
            return None
        if minified.get('pageIdentitySha256') == reviewed.get('pageIdentitySha256'):
            return None
    return minified_pages


def _bridge_descendant_template_review_pages(repo, generation, reviewed_pages, commit, image_commit):
    """当远端 main 后继提交仅升级站内展示模板且逐字节保留本批全部已审文件时，
    按远端 main 重新运行完整本地 Hugo 机械门禁并用于线上实际 HTML 验收。"""
    if not commit or not reviewed_pages:
        return None
    try:
        remote_main = git(repo, 'rev-parse', 'origin/main').stdout.strip()
    except Exception:
        return None
    if not remote_main or remote_main == commit:
        return None
    try:
        ancestor = subprocess.run(
            ['git', '-C', str(repo), 'merge-base', '--is-ancestor', commit, remote_main],
            capture_output=True, text=True, timeout=30,
        )
    except Exception:
        return None
    if ancestor.returncode != 0:
        return None
    try:
        verify_published_tree(repo, remote_main, generation['remoteIdentitySha256'], generation['files'])
        descendant_pages = run_hugo(
            repo,
            {**generation, 'baseHead': remote_main, 'renderTree': remote_main, 'renderImageTree': image_commit},
            minify=True,
        )['pages']
    except Exception:
        return None
    if len(descendant_pages) != len(reviewed_pages):
        return None
    for reviewed, descendant in zip(reviewed_pages, descendant_pages):
        if any(reviewed.get(k) != descendant.get(k)
               for k in ('path', 'sourceSha256', 'url', 'formulaCount')):
            return None
    return descendant_pages


def verify_reviewed_publication_urls(repo, pages, image_records, generation, commit, image_commit):
    try:
        return verify_conference_publication_urls(pages, image_records, generation)
    except ValueError as exc:
        msg = str(exc)
        if '线上标题、H1或多级研究分类与已审HTML不一致' in msg:
            bridged = _bridge_unminified_review_pages(repo, generation, pages, commit, image_commit)
            if bridged:
                return verify_conference_publication_urls(bridged, image_records, generation)
        if '线上正文/图片/表格/公式未匹配已审 HTML' in msg or '线上标题、H1或多级研究分类与已审HTML不一致' in msg:
            descendant = _bridge_descendant_template_review_pages(repo, generation, pages, commit, image_commit)
            if descendant:
                return verify_conference_publication_urls(descendant, image_records, generation)
        raise


def accept_publication(conference_id, process_id, generation, receipt, commit, image_commit, remote):
    """只有实际部署的字节通过 GET 验收之后，才签完成凭证。"""
    existing = publication_dir(conference_id, process_id) / 'publish.json'
    if existing.exists():
        published = read_json(existing)
        validate_publication(generation, receipt, published, commit, image_commit)
        return published
    try:
        acceptance = verify_reviewed_publication_urls(
            blog_repo(), receipt['hugo']['pages'], generation['imageFiles'], generation, commit, image_commit)
    except Exception as exc:
        # 绝不把传输层异常文本写出去：重定向地址和代理里可能带密钥。
        raise ConferencePublicationError('远端已推送，但实际 URL 验收未通过；可重试 verify') from exc
    verify_published_tree(blog_repo(), commit, generation['remoteIdentitySha256'], generation['files'])
    verify_published_tree(image_repo(), image_commit, generation['imageRemoteIdentitySha256'], generation['imageFiles'])
    body = {**current_header('conference-blog-publish'),
            'conferenceId': conference_id, 'processId': process_id,
            'generationSha256': generation['generationSha256'],
            'reviewSha256': receipt['reviewSha256'], 'publicationCommit': commit,
            'imagePublicationCommit': image_commit, 'remoteName': 'origin',
            'remoteVerifiedOid': remote['remoteMain'],
            'remoteIdentitySha256': remote['remoteIdentitySha256'],
            'files': generation['files'], 'urlAcceptance': acceptance}
    published = {**body, 'publishSha256': stable(body)}
    validate_publication(generation, receipt, published, commit, image_commit)
    write_exact(existing, json_bytes(published))
    return published


def validate_publication(generation, review_receipt, published, commit, image_commit):
    body = dict(published)
    declared = body.pop('publishSha256', None)
    acceptance = published.get('urlAcceptance') or {}
    expected_urls = {p['url'] for p in review_receipt['hugo']['pages']} | {
        f'{IMAGE_BASE_URL}/{r["path"]}' for r in generation['imageFiles']} | {
        url for url, _ in conference_sidecar_urls(review_receipt['hugo']['pages'], generation)}
    if declared != stable(body) or not has_transaction_header(published, 'conference-blog-publish') or published.get('publicationCommit') != commit \
            or published.get('generationSha256') != generation['generationSha256'] \
            or published.get('reviewSha256') != review_receipt['reviewSha256'] \
            or published.get('imagePublicationCommit') != image_commit \
            or published.get('remoteVerifiedOid') != commit \
            or not remote_identities_equivalent(published.get('remoteIdentitySha256'), generation['remoteIdentitySha256']) \
            or acceptance.get('status') != 'passed' or not has_mechanical_gate_format(acceptance) \
            or {c.get('url') for c in acceptance.get('checks', [])} != expected_urls:
        raise ConferencePublicationError('发布 receipt 或线上验收集合无效')


def check_self_hash(value, field):
    body = dict(value)
    declared = body.pop(field, None)
    if not SHA_RE.fullmatch(str(declared or '')) or declared != stable(body):
        raise ConferencePublicationError(f'{field} 无效')


def verify_published_tree(repo, commit, identity, records):
    snapshot = remote_snapshot(repo)
    if not remote_identity_matches(snapshot, identity):
        raise ConferencePublicationError('已发布仓库 remote identity 变化')
    if not re.fullmatch(r'[0-9a-f]{40}', str(commit or '')) \
            or git(repo, 'merge-base', '--is-ancestor', commit, snapshot['remoteMain'], check=False).returncode:
        raise ConferencePublicationError('已发布提交不是当前远端 main 的可验证祖先')
    commit_matches = _batch_blobs_match(repo, commit, records)
    remote_matches = (
        commit_matches if snapshot['remoteMain'] == commit
        else _batch_blobs_match(repo, snapshot['remoteMain'], records)
    )
    for record in records:
        if not commit_matches.get(record['path'], False) or not remote_matches.get(record['path'], False):
            raise ConferencePublicationError(f'已发布目标在当前远端发生字节变化: {record["path"]}')
    return snapshot


def online_attempts(directory):
    root = directory / 'url-acceptances'
    if not root.exists():
        return []
    if not root.is_dir() or root.is_symlink():
        raise ConferencePublicationError('线上再验收目录不安全')
    return sorted(root.glob('attempt-????????.intent.json'))


def fresh_online_acceptance(directory, repo, images, generation, published, mechanical, commit, image_commit):
    """每次显式 verify 都开一次可留档的尝试，绝不复用旧的 GET 结果。"""
    image_files = publication_image_files(generation)
    # 仅在分配序号与写入 intent 期间持仓库锁，发起在线 HTTP GET 前必须释放锁。
    with shared_publication_repository_locks(
            repo, images,
            blog_owner='conference-online-reverify',
            image_owner='conference-online-reverify-images'):
        attempts = online_attempts(directory)
        number = int(attempts[-1].name.split('.')[0].split('-')[1]) + 1 if attempts else 1
        if number > 99999999:
            raise ConferencePublicationError('线上再验收序号超限')
        intent_path = directory / 'url-acceptances' / f'attempt-{number:08d}.intent.json'
        body = {**current_header('conference-online-acceptance-attempt'), 'attempt': number,
                'publishSha256': published['publishSha256'], 'mechanicalSha256': stable(mechanical),
                'startedAt': datetime.now(timezone.utc).isoformat(), 'status': 'pending'}
        intent = {**body, 'intentSha256': stable(body)}
        write_exact(intent_path, json_bytes(intent))
    failure = None
    try:
        acceptance = verify_reviewed_publication_urls(
            repo, mechanical['pages'], image_files, generation, commit, image_commit)
        expected_urls = {p['url'] for p in mechanical['pages']} | {
            f'{IMAGE_BASE_URL}/{r["path"]}' for r in image_files} | {
            url for url, _ in conference_sidecar_urls(mechanical['pages'], generation)}
        if acceptance.get('status') != 'passed' or not has_mechanical_gate_format(acceptance) \
                or {c.get('url') for c in acceptance.get('checks', [])} != expected_urls:
            raise ConferencePublicationError('线上再验收集合不闭合')
        verify_published_tree(repo, commit, generation['remoteIdentitySha256'], generation['files'])
        if has_image_repository_proof(generation):
            verify_published_tree(images, image_commit, generation['imageRemoteIdentitySha256'], image_files)
    except Exception as exc:
        failure = exc
        # 不保存本次核验失败的异常文本，因为其中可能含密钥。
        acceptance = {'status': 'failed', 'errorCode': 'online_verification_failed'}
    result_body = {**current_header('conference-online-acceptance-result'),
                   'intentSha256': intent['intentSha256'], 'publishSha256': published['publishSha256'],
                   'checkedAt': datetime.now(timezone.utc).isoformat(), 'urlAcceptance': acceptance}
    write_exact(intent_path.with_name(f'attempt-{number:08d}.result.json'),
                json_bytes({**result_body, 'acceptanceSha256': stable(result_body)}))
    if failure is not None:
        raise ConferencePublicationError('最新在线 GET 验收失败，已保存独立失败凭证；原 publish 保持不变') from failure


def apply_online_snapshot(directory, published, mechanical, result, *, fresh=False):
    """状态报告如实反映已存证据，包括最近一次失败或未完成的尝试。"""
    evidence = {'mode': 'fresh_get' if fresh else 'historical_snapshot',
                'status': 'passed', 'receiptPath': str(directory / 'publish.json')}
    attempts = online_attempts(directory)
    if attempts:
        intent_path = attempts[-1]
        intent = read_json(intent_path)
        check_self_hash(intent, 'intentSha256')
        if not protocols.has_valid_header(intent, 'conference-online-acceptance-attempt') \
                or intent.get('publishSha256') != published['publishSha256'] \
                or intent.get('mechanicalSha256') != stable(mechanical):
            raise ConferencePublicationError('最新线上验收 intent 与发布不闭合')
        result_path = intent_path.with_name(intent_path.name.replace('.intent.json', '.result.json'))
        evidence.update(status='pending', receiptPath=str(intent_path), checkedAt=intent['startedAt'])
        if result_path.exists():
            latest = read_json(result_path)
            check_self_hash(latest, 'acceptanceSha256')
            if not protocols.has_valid_header(latest, 'conference-online-acceptance-result') \
                    or latest.get('publishSha256') != published['publishSha256'] \
                    or latest.get('intentSha256') != intent['intentSha256'] \
                    or latest.get('urlAcceptance', {}).get('status') not in {'passed', 'failed'}:
                raise ConferencePublicationError('最新线上验收 result 与 intent 不闭合')
            evidence.update(status=latest['urlAcceptance']['status'], receiptPath=str(result_path),
                            checkedAt=latest['checkedAt'])
    result['onlineUrlEvidence'] = evidence
    result['layers']['onlineUrls'] = evidence['status']
    if evidence['status'] != 'passed':
        result.update(status='verification_failed' if evidence['status'] == 'failed' else 'verification_pending',
                      complete=False, nextAction='verify')
    return result


def published_state(conference_id, process_id, repo, images, result, *, verify_urls=False):
    directory = publication_dir(conference_id, process_id)
    generation, receipt = load_generation(conference_id, process_id), load_review(conference_id, process_id)
    image_files = publication_image_files(generation)
    page_files = publication_page_files(generation)
    published = read_json(directory / 'publish.json')
    for value, key in ((generation, 'generationSha256'), (receipt, 'reviewSha256'), (published, 'publishSha256')):
        check_self_hash(value, key)
        if value.get('conferenceId') != conference_id or value.get('processId') != process_id:
            raise ConferencePublicationError('旧发布凭证会议身份不一致')
    if not has_transaction_header(generation, 'conference-blog-generation') \
            or not has_transaction_header(receipt, 'conference-blog-review' if external_image_generation(generation) else 'conference-blog-mechanical-review') \
            or not (has_transaction_header(published, 'conference-blog-publish') or has_transaction_header(published, 'conference-blog-commit')) \
            or published.get('generationSha256') != generation['generationSha256'] \
            or receipt.get('generationSha256') != generation['generationSha256'] \
            or published.get('reviewSha256') != receipt['reviewSha256'] \
            or published.get('files') != generation['files'] or receipt.get('files') != generation['files'] \
            or receipt.get('imageFiles', 0) != generation.get('imageFiles', 0):
        raise ConferencePublicationError(
            '旧发布凭证链不闭合：contract/版本、generationSha256、reviewSha256、'
            'files 或 imageFiles 至少一项不符')
    commit = published.get('publicationCommit')
    image_commit = published.get('imagePublicationCommit') or generation.get('imagePublicationCommit')
    verify_published_tree(repo, commit, generation['remoteIdentitySha256'], generation['files'])
    if has_image_repository_proof(generation):
        verify_published_tree(images, image_commit, generation['imageRemoteIdentitySha256'], image_files)
    result.update(publicationCommit=commit, imagePublicationCommit=image_commit,
                  processingRequired=False, nextAction='verify')
    result['layers']['remoteOid'] = 'passed'
    if has_transaction_header(published, 'conference-blog-publish'):
        validate_review(generation, receipt, current=False)
        if external_image_generation(generation) and (receipt.get('contentReview') or {}).get('status') == 'passed':
            result['layers']['semanticReview'] = 'passed'
        validate_publication(generation, receipt, published, commit, image_commit)
        result['layers'].update(htmlMechanical='passed', onlineUrls='passed')
        result.update(status='complete', complete=True, nextAction=None)
        if verify_urls:
            fresh_online_acceptance(directory, repo, images, generation, published, receipt['hugo'], commit, image_commit)
        return apply_online_snapshot(directory, published, receipt['hugo'], result, fresh=verify_urls)
    if not has_transaction_header(published, 'conference-blog-commit'):
        raise ConferencePublicationError('不支持的 publication receipt 版本')
    # v1 的字节一律不动。重新核验另出一份只追加的证明。
    result['status'] = 'legacy_unverified'
    new_proof_path = directory / 'verification.json'
    original_proof_path = directory / 'verification-v2.json'
    existing_proofs = [item for item in (new_proof_path, original_proof_path) if os.path.lexists(item)]
    if len(existing_proofs) > 1:
        raise ConferencePublicationError('有两份旧发布再验收凭证，不能选择其中一份跳过另一份')
    had_legacy_proof = bool(existing_proofs)
    proof_path = existing_proofs[0] if had_legacy_proof else new_proof_path
    if not had_legacy_proof and verify_urls:
        with shared_publication_repository_locks(
                repo, images,
                blog_owner=f'conference-legacy-verify:{conference_id}',
                image_owner=f'conference-legacy-verify-images:{conference_id}'):
            render_generation = {**generation, 'baseHead': commit, 'renderTree': commit,
                                 'renderImageTree': image_commit}
            mechanical = run_hugo(repo, render_generation)
        try:
            acceptance = verify_conference_publication_urls(mechanical['pages'], image_files, generation)
        except Exception as exc:
            raise ConferencePublicationError('legacy 实际 URL 验收未通过；旧发布凭证保持不变') from exc
        verify_published_tree(repo, commit, generation['remoteIdentitySha256'], generation['files'])
        if has_image_repository_proof(generation):
            verify_published_tree(images, image_commit, generation['imageRemoteIdentitySha256'], image_files)
        body = {**current_header('conference-legacy-publication-verification'),
                'publishSha256': published['publishSha256'], 'hugo': mechanical, 'urlAcceptance': acceptance}
        write_exact(proof_path, json_bytes({**body, 'verificationSha256': stable(body)}))
    if os.path.lexists(proof_path):
        proof = read_json(proof_path)
        check_self_hash(proof, 'verificationSha256')
        acceptance = proof.get('urlAcceptance') or {}
        mechanical = proof.get('hugo') or {}
        urls = {p['url'] for p in mechanical.get('pages', [])} | {
            f'{IMAGE_BASE_URL}/{r["path"]}' for r in image_files} | {
                url for url, _ in conference_sidecar_urls(mechanical['pages'], generation)}
        if not protocols.has_valid_header(proof, 'conference-legacy-publication-verification') \
                or proof.get('publishSha256') != published['publishSha256'] \
                or not has_mechanical_gate_format(mechanical) or mechanical.get('status') != 'passed' \
                or {(p.get('path'), p.get('sourceSha256')) for p in mechanical.get('pages', [])} != {
                    (r['path'], r['sourceSha256']) for r in page_files} \
                or acceptance.get('status') != 'passed' or not has_mechanical_gate_format(acceptance) \
                or {c.get('url') for c in acceptance.get('checks', [])} != urls:
            raise ConferencePublicationError('legacy 再验收凭证不闭合')
        result['layers'].update(htmlMechanical='passed', onlineUrls='passed')
        result.update(status='complete', complete=True, nextAction=None, legacyReverified=True)
        if had_legacy_proof and verify_urls:
            fresh_online_acceptance(directory, repo, images, generation, published, mechanical, commit, image_commit)
        result = apply_online_snapshot(directory, published, mechanical, result, fresh=verify_urls)
        if not online_attempts(directory):
            result['onlineUrlEvidence']['receiptPath'] = str(proof_path)
    return result


def publication_state(conference_id, process_id, *, verify_urls=False):
    """队列接口：verify 只写验收记录；status 不提交、不推送、不写文件。"""
    repo, images = blog_repo(), image_repo()
    layers = {'htmlMechanical': 'pending', 'remoteOid': 'pending', 'onlineUrls': 'pending',
              'semanticReview': 'not_performed', 'visualInspection': 'not_performed',
              'mathBrowserExecution': 'not_performed'}
    result = {**current_header('conference-publication-status'), 'conferenceId': conference_id,
              'processId': process_id, 'status': 'pending', 'complete': False,
              'processingRequired': False, 'nextAction': 'generate',
              'onlineUrlEvidence': {'mode': 'fresh_get' if verify_urls else 'historical_snapshot', 'status': 'pending'},
              'completionScope': 'mechanical-html+remote-oid+online-urls', 'layers': layers}
    if (publication_dir(conference_id, process_id) / 'publish.json').exists():
        return published_state(conference_id, process_id, repo, images, result, verify_urls=verify_urls)
    if not (publication_dir(conference_id, process_id) / 'generation.json').exists():
        return result
    push_receipt_file = push_commit_receipt_path(conference_id, process_id)
    if push_receipt_file.exists():
        # 已在持锁期间落盘 push-commit.json：即使解锁后 origin/main 前进，也通过祖先提交与 blob 核验完成验收，绝不卡死。
        generation = load_generation(conference_id, process_id)
        receipt = load_review(conference_id, process_id)
        check_self_hash(generation, 'generationSha256')
        check_self_hash(receipt, 'reviewSha256')
        validate_review(generation, receipt, current=False)
        pushed = read_json(push_receipt_file)
        validate_push_commit_receipt(
            conference_id, process_id, generation, receipt, pushed, repo=repo, images=images)
        commit = pushed['publicationCommit']
        image_commit = pushed['imagePublicationCommit']
        verify_own_commit(repo, commit, generation['baseHead'], generation['files'])
        verify_own_commit(images, image_commit, generation['imageBaseHead'], generation['imageFiles'])
        verify_published_tree(repo, commit, generation['remoteIdentitySha256'], generation['files'])
        verify_published_tree(images, image_commit, generation['imageRemoteIdentitySha256'], generation['imageFiles'])
        if external_image_generation(generation) and (receipt.get('contentReview') or {}).get('status') == 'passed':
            layers['semanticReview'] = 'passed'
        layers['htmlMechanical'] = 'passed'
        layers['remoteOid'] = 'passed'
        result.update(publicationCommit=commit, imagePublicationCommit=image_commit, nextAction='verify')
        existing = publication_dir(conference_id, process_id) / 'publish.json'
        if verify_urls:
            require_publication_figure_view_ready(generation)
            # 在线 URL 核验不持共享仓库锁。
            accept_publication(
                conference_id, process_id, generation, receipt, commit, image_commit,
                {'remoteMain': commit, 'remoteIdentitySha256': pushed['remoteIdentitySha256']},
            )
        if existing.exists():
            published = read_json(existing)
            validate_publication(generation, receipt, published, commit, image_commit)
            layers['onlineUrls'] = 'passed'
            result.update(status='complete', complete=True, nextAction=None,
                          publicationCommit=commit, imagePublicationCommit=image_commit)
            result['onlineUrlEvidence'].update(status='passed', receiptPath=str(existing))
        return result
    generation, snapshot, image_snapshot = validate_generation(conference_id, process_id, repo, images, verify_author_sources=False)
    if not (publication_dir(conference_id, process_id) / 'review.json').exists():
        result['nextAction'] = 'review'
        return result
    receipt = load_review(conference_id, process_id)
    validate_review(generation, receipt)
    if external_image_generation(generation) and (receipt.get('contentReview') or {}).get('status') == 'passed':
        layers['semanticReview'] = 'passed'
    layers['htmlMechanical'] = 'passed'
    result['nextAction'] = 'push'
    # 精确字节必须已提交，并且存在于每个实际推送的远端。
    for repository, current, base, records in (
            (repo, snapshot, generation['baseHead'], generation['files']),
            (images, image_snapshot, generation['imageBaseHead'], generation['imageFiles'])):
        if current['head'] != current['remoteMain']:
            return result
        try:
            verify_tree(repository, base, current['head'], records)
        except ConferencePublicationError:
            return result
    layers['remoteOid'] = 'passed'
    result['nextAction'] = 'verify'
    existing = publication_dir(conference_id, process_id) / 'publish.json'
    if verify_urls:
        # 仅在本地仓库快照校验期间持锁；长耗时在线 HTTP GET 核验前先释放锁。
        with shared_publication_repository_locks(
                repo, images,
                blog_owner=f'conference-verify:{conference_id}',
                image_owner=f'conference-verify-images:{conference_id}'):
            generation, current, current_images = validate_generation(conference_id, process_id, repo, images)
            require_publication_figure_view_ready(generation)
            if current != snapshot or current_images != image_snapshot:
                raise ConferencePublicationError('verify 期间远端状态变化，请重试')
        accept_publication(conference_id, process_id, generation, receipt,
                           snapshot['head'], image_snapshot['head'], snapshot)
    if existing.exists():
        published = read_json(existing)
        validate_publication(generation, receipt, published, snapshot['head'], image_snapshot['head'])
        layers['onlineUrls'] = 'passed'
        result.update(status='complete', complete=True, nextAction=None, publicationCommit=snapshot['head'],
                      imagePublicationCommit=image_snapshot['head'])
        result['onlineUrlEvidence'].update(status='passed', receiptPath=str(existing))
    return result


def status(conference_id, process_id):
    result = publication_state(conference_id, process_id)
    print(json.dumps(result, ensure_ascii=False))
    return result


def verify(conference_id, process_id):
    result = publication_state(conference_id, process_id, verify_urls=True)
    print(json.dumps(result, ensure_ascii=False))
    return result


def _is_github_pages_portal_remote(repo):
    try:
        remote_url = git(repo, 'remote', 'get-url', 'origin').stdout.strip().lower()
    except Exception:
        return False
    return 'github.com' in remote_url and any(slug in remote_url for slug in PORTAL_REPO_RENAME_PAIR)


def _non_transient_pages_deploy_issue(metadata):
    """识别 GitHub Pages 观察元数据中不应继续盲目轮询的永久/限流错误。"""
    if not isinstance(metadata, dict):
        return None
    issues = metadata.get('issues') or []
    requests = metadata.get('requests') or []
    http_statuses = {
        req.get('httpStatus') for req in requests
        if isinstance(req, dict) and isinstance(req.get('httpStatus'), int)
    }
    permanent_reasons = {'workflow_missing', 'source_identity', 'connect_failed', 'tls_failed'}
    for issue in issues:
        if isinstance(issue, dict):
            reason = str(issue.get('reason') or issue.get('code') or '').strip()
            issue_status = issue.get('httpStatus') if isinstance(issue.get('httpStatus'), int) else issue.get('status')
        else:
            reason = str(issue or '').strip()
            issue_status = None
        if reason in permanent_reasons:
            return reason
        if reason == 'http_status':
            statuses = http_statuses | ({issue_status} if isinstance(issue_status, int) else set())
            if statuses & {403, 429}:
                code = 429 if 429 in statuses else 403
                return f'http_status:{code}'
    return None


def wait_for_pages_deploy(repo, commit_oid, *, timeout_seconds=None, poll_interval_seconds=None,
                          collect_metadata=None, conference_id=None, process_id=None):
    """等待 GitHub Pages 工作流部署完成后再执行线上 URL 验收；本地测试远端自动跳过。"""
    if not _is_github_pages_portal_remote(repo):
        return {'status': 'skipped_non_github_remote', 'commit': commit_oid}
    if timeout_seconds is None:
        try:
            timeout_seconds = max(1, int(os.environ.get('PD_PAGES_DEPLOY_TIMEOUT_SECONDS', '600').strip() or '600'))
        except ValueError:
            timeout_seconds = 600
    if poll_interval_seconds is None:
        try:
            poll_interval_seconds = max(1, int(os.environ.get('PD_PAGES_DEPLOY_POLL_SECONDS', '20').strip() or '20'))
        except ValueError:
            poll_interval_seconds = 20
    if collect_metadata is None:
        from github_pages_deployment import collect_github_pages_metadata as collect_metadata
    deadline = time.monotonic() + timeout_seconds
    last_metadata = None
    while True:
        metadata = collect_metadata(commit_oid)
        last_metadata = metadata
        outcome = (metadata or {}).get('metadataOutcome')
        if outcome == 'success':
            return {'status': 'deployed', 'commit': commit_oid, 'metadata': metadata}
        if outcome == 'failure':
            raise ConferencePublicationError(
                f'GitHub Pages 部署失败（commit={commit_oid}）：{(metadata or {}).get("issues")}'
            )
        if outcome not in ('success', 'failure', 'pending'):
            permanent_reason = _non_transient_pages_deploy_issue(metadata)
            if permanent_reason:
                verify_hint = (
                    f'npm run conference:publish:verify -- --conference-id {conference_id} --process-id {process_id}'
                    if conference_id and process_id
                    else 'npm run conference:publish:verify -- --conference-id <CONFERENCE_ID> --process-id <PROCESS_ID>'
                )
                raise ConferencePublicationError(
                    f'GitHub Pages 部署状态检查遇到不可重试错误（{permanent_reason}，commit={commit_oid}）；'
                    f'远端推送已完成，请稍后运行：{verify_hint}'
                )
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ConferencePublicationError(
                f'等待 GitHub Pages 部署超时（{timeout_seconds}s，commit={commit_oid}，lastStatus={(last_metadata or {}).get("status")}）'
            )
        time.sleep(min(poll_interval_seconds, remaining))


def push(conference_id, process_id, *, dry_run=False, wait_deploy=True,
         review_first=False, source_audit_manifest=None,
         workers=None, image_concurrency=None):
    if review_first and dry_run:
        raise ConferencePublicationError('--review-first 不能与 --dry-run 同用')
    if source_audit_manifest and not review_first:
        raise ConferencePublicationError('推送的独立来源审查清单须配合 --review-first')
    if workers is not None:
        _validate_bounded_concurrency(workers, label='concurrency', low=1, high=32)
    if image_concurrency is not None:
        _validate_bounded_concurrency(image_concurrency, label='image_concurrency', low=1, high=5)
    repo, images = blog_repo(), image_repo()
    published_file = publication_dir(conference_id, process_id) / 'publish.json'
    if published_file.exists():
        # 再次运行 push 时只读取已发布状态；只有显式 verify 才重新发起线上 GET。
        return status(conference_id, process_id)
    push_receipt_file = push_commit_receipt_path(conference_id, process_id)
    if not dry_run and push_receipt_file.exists():
        # 已在持锁期间完成 Git 推送并落盘 push-commit.json；直接核验祖先与 blob 后继续等待部署与线上验收。
        generation = load_generation(conference_id, process_id)
        receipt = load_review(conference_id, process_id)
        check_self_hash(generation, 'generationSha256')
        check_self_hash(receipt, 'reviewSha256')
        validate_review(generation, receipt, current=False)
        pushed = read_json(push_receipt_file)
        validate_push_commit_receipt(
            conference_id, process_id, generation, receipt, pushed, repo=repo, images=images)
        commit = pushed['publicationCommit']
        image_commit = pushed['imagePublicationCommit']
        verify_own_commit(repo, commit, generation['baseHead'], generation['files'])
        verify_own_commit(images, image_commit, generation['imageBaseHead'], generation['imageFiles'])
        verify_published_tree(repo, commit, generation['remoteIdentitySha256'], generation['files'])
        verify_published_tree(images, image_commit, generation['imageRemoteIdentitySha256'], generation['imageFiles'])
        require_publication_figure_view_ready(generation)
        if wait_deploy:
            wait_for_pages_deploy(repo, commit, conference_id=conference_id, process_id=process_id)
        accept_publication(
            conference_id, process_id, generation, receipt, commit, image_commit,
            {'remoteMain': commit, 'remoteIdentitySha256': pushed['remoteIdentitySha256']},
        )
        print(json.dumps({'status': 'complete', 'complete': True, 'publicationCommit': commit,
                          'completionScope': 'mechanical-html+remote-oid+online-urls',
                          'semanticReview': 'passed', 'visualInspection': 'not_performed'}))
        return
    with shared_publication_repository_locks(
            repo, images,
            blog_owner=f'conference-push:{conference_id}',
            image_owner=f'conference-images:{conference_id}') as locks:
        closing_review = None
        if review_first:
            if published_file.exists() or push_receipt_file.exists():
                raise ConferencePublicationError('等待共享锁时会议已推送，请按现有发布凭证续做核验')
            generation, closing_review = _review_generation_locked(
                conference_id, process_id, repo, images,
                source_audit_manifest=source_audit_manifest, allow_committed=False,
                workers=workers, image_concurrency=image_concurrency)
            # 审查的末次核验已使用推送门禁。持同一锁继续，重读封存的审查凭证。
            for lock_path in locks:
                assert_blog_lock_held(lock_path, require_active=True)
        else:
            generation, _, _ = validate_generation(conference_id, process_id, repo, images)
        require_publication_figure_view_ready(generation)
        receipt = load_review(conference_id, process_id)
        if closing_review is not None and receipt != closing_review:
            raise ConferencePublicationError('本轮会议 review 凭证在推送前改变')
        validate_review(generation, receipt)
        if dry_run:
            verify_index(repo, generation['baseHead'], generation['files'])
            verify_index(images, generation['imageBaseHead'], generation['imageFiles'])
            result = {
                'status': 'dry-run',
                'dryRun': True,
                'conferenceId': conference_id,
                'processId': process_id,
                'generationSha256': generation['generationSha256'],
                'reviewSha256': receipt['reviewSha256'],
                'blogFiles': [record['path'] for record in generation['files']],
                'imageFiles': [record['path'] for record in generation['imageFiles']],
            }
            print(json.dumps(result, ensure_ascii=False))
            return result
        # 对已经暂存的旧 generation，保留历史上的 v1 事务约定。
        # 新的 v2 generation 一律走下面更严格的 URL 验收路径。
        if not external_image_generation(generation):
            image_commit = commit_delta(
                images, generation['imageFiles'], generation['imageBaseHead'],
                generation['imageRemoteIdentitySha256'], f'发布 {conference_id} 会议图片')
            push_delta(images, generation['imageFiles'], generation['imageBaseHead'],
                       generation['imageRemoteIdentitySha256'], image_commit)
            commit = commit_delta(repo, generation['files'], generation['baseHead'],
                                  generation['remoteIdentitySha256'], f'发布 {conference_id} 会议论文及汇总')
            remote = push_delta(repo, generation['files'], generation['baseHead'],
                                generation['remoteIdentitySha256'], commit)
            existing = publication_dir(conference_id, process_id) / 'publish.json'
            body = {**current_header('conference-blog-commit'),
                    'conferenceId': conference_id, 'processId': process_id,
                    'generationSha256': generation['generationSha256'],
                    'reviewSha256': receipt['reviewSha256'], 'publicationCommit': commit,
                    'imagePublicationCommit': image_commit, 'remoteName': 'origin',
                    'remoteVerifiedOid': remote['remoteMain'],
                    'remoteIdentitySha256': remote['remoteIdentitySha256'],
                    'files': generation['files']}
            write_exact(existing, json_bytes({**body, 'publishSha256': stable(body)}))
            print(json.dumps({'status': 'pushed', 'conferenceId': conference_id,
                              'processId': process_id, 'publicationCommit': commit,
                              'remoteVerifiedOid': remote['remoteMain']}, ensure_ascii=False))
            return
        # 动远端之前，两个索引都要先校验。
        verify_index(repo, generation['baseHead'], generation['files'])
        verify_index(images, generation['imageBaseHead'], generation['imageFiles'])
        image_commit = commit_delta(
            images, generation['imageFiles'], generation['imageBaseHead'],
            generation['imageRemoteIdentitySha256'], f'发布 {conference_id} 会议图片')
        image_remote = push_delta(images, generation['imageFiles'], generation['imageBaseHead'],
                                  generation['imageRemoteIdentitySha256'], image_commit)
        commit = commit_delta(repo, generation['files'], generation['baseHead'],
                              generation['remoteIdentitySha256'], f'发布 {conference_id} 会议论文及汇总')
        remote = push_delta(repo, generation['files'], generation['baseHead'],
                            generation['remoteIdentitySha256'], commit)
        # 在释放共享仓库锁之前，原子落盘 push-commit.json，避免后续等待部署超时且 origin/main 前进时卡死。
        write_push_commit_receipt(
            conference_id, process_id, generation, receipt, commit, image_commit,
            remote, image_remote, repo=repo, images=images)
    # Git 提交、推送与远端 OID 核验均已落定，先释放仓库锁再等待 Pages 部署与线上 URL 验收。
    if wait_deploy:
        wait_for_pages_deploy(repo, commit, conference_id=conference_id, process_id=process_id)
    accept_publication(conference_id, process_id, generation, receipt, commit, image_commit, remote)
    print(json.dumps({'status': 'complete', 'complete': True, 'publicationCommit': commit,
                      'completionScope': 'mechanical-html+remote-oid+online-urls',
                      'semanticReview': 'passed', 'visualInspection': 'not_performed'}))


def main():
    require_external_runtime('publish-conference.py')
    require_workspace_role('daily')
    load_project_env()
    global IMAGE_BASE_URL
    IMAGE_BASE_URL = os.environ.get(
        'PAPER_DIGEST_IMAGE_BASE_URL',
        'https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main').rstrip('/')
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('generate', 'review', 'push', 'status', 'verify'))
    parser.add_argument('--conference-id', required=True)
    parser.add_argument('--process-id', required=True)
    parser.add_argument('--figure-crop-manifest')
    parser.add_argument('--figure-crop-base-sha')
    parser.add_argument('--source-audit-manifest')
    parser.add_argument('--concurrency', type=int)
    parser.add_argument('--image-concurrency', type=int)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--review-first', action='store_true')
    parser.add_argument('--no-wait-deploy', action='store_true')
    args = parser.parse_args()
    try:
        safe_uuid(args.process_id, 'processId')
        if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,80}', args.conference_id):
            raise ConferencePublicationError('conferenceId 不安全')
        if args.action != 'generate' and (args.figure_crop_manifest or args.figure_crop_base_sha):
            raise ConferencePublicationError('出版裁切清单只允许 generate；review/push 从 generation 冷重放')
        if args.action != 'review' and not (args.action == 'push' and args.review_first) and args.source_audit_manifest:
            raise ConferencePublicationError('独立来源审查清单需要 review 或 push --review-first')
        if args.action != 'review' and not (args.action == 'push' and args.review_first) and (
                args.concurrency is not None or args.image_concurrency is not None):
            raise ConferencePublicationError('--concurrency 与 --image-concurrency 仅支持 review 或 push --review-first')
        if args.concurrency is not None:
            _validate_bounded_concurrency(args.concurrency, label='--concurrency', low=1, high=32)
        if args.image_concurrency is not None:
            _validate_bounded_concurrency(args.image_concurrency, label='--image-concurrency', low=1, high=5)
        if args.action != 'push' and (args.dry_run or args.review_first or args.no_wait_deploy):
            raise ConferencePublicationError('--dry-run、--review-first 与 --no-wait-deploy 仅支持 push 动作')
        if args.action == 'generate':
            result = generate(args.conference_id, args.process_id,
                figure_crop_manifest=args.figure_crop_manifest, figure_crop_base_sha=args.figure_crop_base_sha)
        elif args.action == 'push':
            result = push(args.conference_id, args.process_id,
                          dry_run=args.dry_run, wait_deploy=not args.no_wait_deploy,
                          review_first=args.review_first, source_audit_manifest=args.source_audit_manifest,
                          workers=args.concurrency, image_concurrency=args.image_concurrency)
        elif args.action == 'review':
            result = review(args.conference_id, args.process_id,
                            source_audit_manifest=args.source_audit_manifest,
                            workers=args.concurrency, image_concurrency=args.image_concurrency)
        else:
            result = {'status': status, 'verify': verify}[args.action](
                args.conference_id, args.process_id)
        if args.action == 'verify' and not result['complete']:
            raise SystemExit(2)
    except ConferencePublicationError as exc:
        print(json.dumps({'status': 'blocked', 'complete': False, 'processingRequired': False,
                          'nextAction': 'inspect', 'error': str(exc)}, ensure_ascii=False), flush=True)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
