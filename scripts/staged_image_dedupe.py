"""核对会议页面暂存清单，用 APFS 写时复制合并相同图片的数据块。"""

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import time
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import dataclass

from blog_repository_lock import assert_blog_lock_held, shared_blog_repository_lock
from path_config import (RUNTIME_DIR, RUNTIME_PATHS, file_lock,
                         _lock_snapshot, _lock_snapshot_same_holder)
from protocol_codec import has_valid_header
from runtime_guard import require_external_runtime

ROOT = RUNTIME_DIR / RUNTIME_PATHS['runtimeEntries']['conferencePageStaging']
HEX = re.compile('[0-9a-f]{64}')
UUID = re.compile('[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}')
IMAGE = re.compile(r'static/images/conference/(?:[\w-]+/)+[\w.-]+\.(?:png|webp|jpe?g|svg)', re.ASCII)
MIN_SIZE = 64 * 1024
MAX_SIZE = 64 * 1024 * 1024
LIB = ctypes.CDLL(None, use_errno=True)


def require(ok, path):
    if not ok:
        raise ValueError(f'暂存文件或身份不符合预期，已停止：{path}')


def native(result, path):
    if result:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(path))


def clone_id(path):
    if sys.platform != 'darwin':
        return None
    # sys/attr.h: ATTR_CMN_RETURNED_ATTRS + ATTR_CMNEXT_CLONEID，
    # FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED。无法读取时停止，不猜测共享关系。
    attrs = struct.pack('=HH5I', 5, 0, 0x80000000, 0, 0, 0, 0x100)
    buf = ctypes.create_string_buffer(64)
    native(LIB.getattrlist(os.fsencode(path), attrs, buf, len(buf), 0x21), path)
    length, _, _, _, _, flags, identity = struct.unpack_from('=6IQ', buf)
    require(length == 32 and flags == 0x100 and identity, path)
    return identity


def stamp(s):
    return (s.st_dev, s.st_ino, s.st_size, s.st_mode, s.st_uid, s.st_gid,
            s.st_mtime_ns, s.st_ctime_ns, s.st_nlink, getattr(s, 'st_flags', 0))


def read(path, expected=None):
    require(path.resolve(strict=True) == path, path)
    initial = path.lstat()
    require(stat.S_ISREG(initial.st_mode) and initial.st_nlink == 1
            and initial.st_size <= MAX_SIZE and (expected is None or stamp(initial) == expected), path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        require(stamp(os.fstat(f.fileno())) == stamp(initial), path)
        data = f.read(initial.st_size + 1)
        require(len(data) == initial.st_size and stamp(path.lstat()) == stamp(initial), path)
    return data, initial


@dataclass(frozen=True)
class Image:
    path: Path
    state: tuple
    digest: str
    manifest: Path
    manifest_state: tuple
    clone: int | None


def images(root):
    for manifest in sorted(root.glob('*/*/*/manifest.json')):
        parts = manifest.relative_to(root).parts
        if not UUID.fullmatch(parts[0]) or not all(HEX.fullmatch(s) for s in parts[1:3]):
            continue
        raw, info = read(manifest)
        record = json.loads(raw)
        if record.get('status') != 'complete':
            continue
        require(has_valid_header(record, 'conference-paper-page-staging'), manifest)
        seen = set()
        if 'assets' not in record:
            require(not os.path.lexists(manifest.parent / 'assets'), manifest)
        for asset in record.get('assets', []):
            rel = asset['path']
            if re.fullmatch(r'static/(?:client|data)/papers/[0-9-]+/conference-[0-9a-f]+/(?:citation\.(?:bib|ris|json)|rethink-context\.json)', rel):
                continue
            require(IMAGE.fullmatch(rel) and rel not in seen, manifest)
            seen.add(rel)
            require(type(asset['size']) is int and asset['size'] >= 0, manifest)
            if asset['size'] < MIN_SIZE:
                continue
            path = manifest.parent / 'assets' / rel
            data, s = read(path)
            digest = hashlib.sha256(data).hexdigest()
            require(s.st_size == asset['size'] and digest == asset['sha256'], path)
            yield Image(path, stamp(s), digest, manifest, stamp(info), clone_id(path))


def verify(image):
    require(stamp(image.manifest.lstat()) == image.manifest_state, image.manifest)
    data, s = read(image.path, image.state)
    require(hashlib.sha256(data).hexdigest() == image.digest, image.path)
    return data, s


@contextmanager
def directory(path):
    require(path.resolve(strict=True) == path, path)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require(os.path.samestat(os.fstat(fd), path.lstat()), path)
        yield fd
    finally:
        os.close(fd)


@contextmanager
def page_locks(locks, pages, fence):
    with ExitStack() as stack:
        owners = {}
        for page in sorted(pages):
            key = '-'.join(page.relative_to(locks.parent).parts)
            stack.enter_context(file_lock(locks / key, timeout_seconds=1))
            lock = locks / (key + '.lock')
            owners[lock] = _lock_snapshot(lock)

        def check():
            if fence:
                fence()
            for path, snapshot in owners.items():
                require(_lock_snapshot_same_holder(_lock_snapshot(path), snapshot), path)

        check()
        yield check


def pending_name(image):
    # 临时节点在页面树之外。文件名绑定目标路径与清单声明的图片摘要。
    key = hashlib.sha256(os.fsencode(image.path)).hexdigest()
    return f'.image-{key}-{image.digest}.pending'


def recover(locks, image, check):
    tmp = locks / pending_name(image)
    data, live = verify(image)
    old, saved = read(tmp)
    require(data == old and saved.st_uid == live.st_uid and saved.st_mode == live.st_mode
            and saved.st_gid == live.st_gid and saved.st_ino != live.st_ino, tmp)
    check()
    with directory(locks) as fd:
        require(stamp(image.manifest.lstat()) == image.manifest_state
                and stamp(image.path.lstat()) == image.state
                and stamp(os.stat(tmp.name, dir_fd=fd, follow_symlinks=False)) == stamp(saved), tmp)
        os.unlink(tmp.name, dir_fd=fd)
        os.fsync(fd)


def replace(donor, target, locks, check):
    data, original = verify(target)
    source, donor_stat = verify(donor)
    require(data == source, target.path)
    name = os.fsencode(target.path.name)
    tmp = locks / pending_name(target)
    pending = os.fsencode(tmp.name)
    with directory(target.path.parent) as fd, directory(locks) as scratch:
        def at(parent, entry):
            return os.stat(entry, dir_fd=parent, follow_symlinks=False)

        def exchange():
            # RENAME_SWAP 保留旧节点，回读成功后才移除它。
            native(LIB.renameatx_np(scratch, pending, fd, name, 2), target.path)

        with directory(donor.path.parent) as src_fd:
            native(LIB.clonefileat(src_fd, os.fsencode(donor.path.name), scratch, pending, 1), donor.path)
        created = at(scratch, pending)
        require(stat.S_ISREG(created.st_mode) and created.st_nlink == 1
                and created.st_ino not in (original.st_ino, donor_stat.st_ino), tmp)
        os.utime(pending, ns=(original.st_atime_ns, original.st_mtime_ns),
                 dir_fd=scratch, follow_symlinks=False)
        copied, s = read(tmp)
        require(copied == data and s.st_ino == created.st_ino and clone_id(tmp) == donor.clone
                and stamp(s)[2:7] == stamp(original)[2:7], tmp)
        check()
        require(stamp(at(fd, name)) == target.state and stamp(at(scratch, pending)) == stamp(s)
                and stamp(target.manifest.lstat()) == target.manifest_state
                and stamp(donor.manifest.lstat()) == donor.manifest_state
                and stamp(donor.path.lstat()) == donor.state, target.path)
        exchange()
        try:
            installed, now = read(target.path)
            require(installed == data and os.path.samestat(now, created)
                    and stamp(now)[2:7] == stamp(original)[2:7], target.path)
            old, saved = read(tmp)
            require(os.path.samestat(saved, original) and old == data, tmp)
            os.fsync(fd)
            os.fsync(scratch)
            check()
            require(stamp(at(fd, name)) == stamp(now) and stamp(at(scratch, pending)) == stamp(saved), tmp)
        except BaseException:
            check()
            if (os.path.samestat(at(fd, name), created)
                    and os.path.samestat(at(scratch, pending), original)
                    and read(tmp)[0] == data):
                exchange()
            raise
        os.unlink(pending, dir_fd=scratch)
        os.fsync(scratch)


def require_idle():
    processes = RUNTIME_DIR / RUNTIME_PATHS['runtimeEntries']['conferenceProcesses']
    if any(processes.glob('*/.operation.lock')):
        raise RuntimeError('会议处理锁存在，停止暂存图片去重')
    assert_blog_lock_held(require_active=True)


def operation_fence():
    # 扫描可能耗时数分钟，扫描后和批量写入期间定期复查会议任务。
    # 每次交换仍在各自的页面锁内执行，逐次校验博客锁与页面锁。
    deadline = 0

    def check():
        nonlocal deadline
        if time.monotonic() >= deadline:
            require_idle()
            deadline = time.monotonic() + 2
        else:
            assert_blog_lock_held(require_active=True)

    return check


def pending_snapshot(locks):
    if not os.path.lexists(locks):
        return {}
    require(locks.resolve(strict=True) == locks and locks.is_dir(), locks)
    return {p.name: stamp(p.lstat()) for p in locks.glob('.image-*.pending')}


def run(root, *, apply=False, limit=None, fence=None, writer=nullcontext, bounded_scan=False):
    root = Path(root).absolute()
    require(root.resolve(strict=True) == root and root.is_dir(), root)
    if apply and sys.platform != 'darwin':
        raise RuntimeError('写入仅支持 macOS APFS')
    if limit is not None and limit < 1:
        raise ValueError('limit 必须是正整数')
    if bounded_scan and (not apply or limit is None):
        raise ValueError('分段扫描必须同时指定 --apply 和 --limit')
    started = time.monotonic()
    counts = dict(scanned=0, candidates=0, replaced=0, bytes=0, scanComplete=True)
    locks = root / '.stage-locks'
    initial_pending = pending_snapshot(locks)
    pending = set(initial_pending)
    recovery = []
    donors = {}
    plans = {}
    for image in images(root):
        counts['scanned'] += 1
        if pending and pending_name(image) in pending:
            pending.remove(pending_name(image))
            recovery.append(image)
        device, _, size, mode, uid, gid, _, _, _, flags = image.state
        if flags or uid != os.getuid():
            continue
        key = (image.digest, size, device, mode, uid, gid)
        donor = donors.setdefault(key, image)
        if image is donor or (image.clone is not None and image.clone == donor.clone):
            continue
        counts['candidates'] += 1
        counts['bytes'] += size
        if apply and (limit is None or counts['candidates'] <= limit):
            plans.setdefault(image.manifest.parent, []).append((donor, image))
        if bounded_scan and counts['candidates'] >= limit and not pending:
            # 只读预览仍扫全量。存在未定位的恢复记录时不得提前截止。
            counts['scanComplete'] = False
            break
    counts['scanMs'] = round((time.monotonic() - started) * 1000, 3)
    require(not pending, locks)
    counts['pending'] = len(recovery)
    counts['lockedMs'] = 0
    if not apply or not (plans or recovery):
        return counts
    with writer():
        acquired = time.monotonic()
        require(root.resolve(strict=True) == root and root.is_dir(), root)
        require(pending_snapshot(locks) == initial_pending, locks)
        # 每个候选仍在页面锁内重核清单身份及两份原图字节。
        locks.mkdir(mode=0o700, exist_ok=True)
        require(locks.resolve(strict=True) == locks, locks)
        for image in recovery:
            with page_locks(locks, {image.manifest.parent}, fence) as check:
                recover(locks, image, check)
        for page, pairs in plans.items():
            # 与 conference-postprocess.js 使用相同的页面锁，按稳定顺序锁定来源和目标。
            pages = {page, *(donor.manifest.parent for donor, _ in pairs)}
            with page_locks(locks, pages, fence) as check:
                for donor, target in pairs:
                    replace(donor, target, locks, check)
                    counts['replaced'] += 1
                    if counts['replaced'] % 5000 == 0:
                        print(f"已核验并替换 {counts['replaced']} 份图片", file=sys.stderr, flush=True)
        counts['lockedMs'] = round((time.monotonic() - acquired) * 1000, 3)
    return counts


def main():
    require_external_runtime('staged_image_dedupe.py')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--limit', type=int)
    parser.add_argument('--bounded-scan', action='store_true', help='达到替换上限后提前停止扫描，计数仅覆盖已扫描项')
    args = parser.parse_args()
    if args.bounded_scan and (not args.apply or not args.limit):
        parser.error('--bounded-scan 要求 --apply 和正整数 --limit')
    if args.apply:
        from project_env import load_project_env
        env = load_project_env()
        @contextmanager
        def writer():
            with shared_blog_repository_lock(Path(env['PAPER_DIGEST_BLOG_REPO']).expanduser(),
                                             owner='conference-image-dedupe', timeout_seconds=2):
                require_idle()
                yield

        result = run(ROOT, apply=True, limit=args.limit, fence=operation_fence(), writer=writer,
                     bounded_scan=args.bounded_scan)
    else:
        result = run(ROOT, limit=args.limit)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
