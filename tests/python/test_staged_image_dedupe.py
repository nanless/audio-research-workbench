"""Exercise staging deduplication on independent, manifest-bound files."""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import protocol_codec  # noqa: E402
import staged_image_dedupe as dedupe  # noqa: E402
from staged_image_dedupe import run  # noqa: E402

CONTRACT = 'conference-paper-page-staging'


def png(size, color=0):
    """Make a valid 1x1 grayscale PNG of exactly the requested byte length."""
    def chunk(kind, data):
        return (struct.pack('>I', len(data)) + kind + data
                + struct.pack('>I', zlib.crc32(kind + data)))

    header = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 0, 0, 0, 0))
    tail = chunk(b'IDAT', zlib.compress(bytes([0, color]))) + chunk(b'IEND', b'')
    padding = size - len(header) - len(tail) - 12
    return header + chunk(b'paDd', os.urandom(padding)) + tail


class StagedImageDedupeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / 'conference-page-staging'
        self.content = png(65536)
        self.index = 0

    def stage(self, data=None, mode=0o600, *, header=None):
        if data is None:
            data = self.content
        self.index += 1
        page = self.root / str(uuid.uuid4()) / ('a' * 64) / ('b' * 64)
        relative = 'static/images/conference/eccv-2026/e4f2e5d12a03/figure-1.png'
        image = page / 'assets' / relative
        image.parent.mkdir(parents=True)
        image.write_bytes(data)
        image.chmod(mode)
        stamp = 1700000000000000000 + self.index * 1000000000
        os.utime(image, ns=(stamp, stamp))
        manifest = page / 'manifest.json'
        if header is None:
            header = protocol_codec.record_header(CONTRACT, CONTRACT)
        manifest.write_text(json.dumps({
            **header,
            'status': 'complete',
            'assets': [{'path': relative, 'size': len(data),
                        'sha256': hashlib.sha256(data).hexdigest()}],
        }), encoding='utf-8')
        manifest.chmod(0o600)
        return image, manifest

    @staticmethod
    def snapshot(path):
        info = path.lstat()
        return (info.st_ino, info.st_mode, info.st_nlink, info.st_mtime_ns, path.read_bytes())

    def test_preview_counts_only_redundant_bytes_and_changes_nothing(self):
        pages = [self.stage() for _ in range(3)]
        pages.append(self.stage(png(65536, 255)))
        before = {p: self.snapshot(p) for pair in pages for p in pair}
        result = run(self.root)
        self.assertEqual(result['scanned'], 4)
        self.assertEqual(result['candidates'], 2)
        self.assertEqual(result['bytes'], 2 * len(self.content))
        self.assertEqual(result['replaced'], 0)
        self.assertEqual(before, {p: self.snapshot(p) for p in before})

    def test_no_candidates_below_threshold_or_across_modes(self):
        small = png(65535)
        self.stage(small)
        self.stage(small)
        self.stage()
        self.stage(mode=0o644)
        result = run(self.root)
        for field in ('candidates', 'replaced', 'bytes'):
            self.assertEqual(result[field], 0)

    def reject(self):
        with self.assertRaises((ValueError, OSError)):
            run(self.root)

    def test_current_and_both_historical_headers_share_candidates(self):
        self.stage()
        for version in (1, 2):
            self.stage(header={'contract': f'{CONTRACT}-v{version}', 'version': version})
        result = run(self.root)
        self.assertEqual(result['scanned'], 3)
        self.assertEqual(result['candidates'], 2)
        self.assertEqual(result['bytes'], 2 * len(self.content))

    def test_unknown_or_mixed_header_is_rejected(self):
        _, manifest = self.stage()
        record = json.loads(manifest.read_text(encoding='utf-8'))
        body = {key: record[key] for key in ('status', 'assets')}
        for header in ({'contract': f'{CONTRACT}-v99', 'version': 99},
                       {'contract': CONTRACT, 'schemaFingerprint': '0' * 64},
                       {'contract': CONTRACT},
                       {'contract': f'{CONTRACT}-v1', 'version': 2}):
            with self.subTest(header=header):
                manifest.write_text(json.dumps({**header, **body}), encoding='utf-8')
                with self.assertRaises(ValueError):
                    run(self.root)

    def test_legacy_manifests_without_assets_are_skipped(self):
        for version in (1, 2):
            page = self.root / str(uuid.uuid4()) / ('a' * 64) / ('b' * 64)
            page.mkdir(parents=True)
            (page / 'manifest.json').write_text(json.dumps({
                'contract': f'{CONTRACT}-v{version}', 'version': version, 'status': 'complete',
            }), encoding='utf-8')
        self.stage()
        self.stage()
        result = run(self.root)
        self.assertEqual(result['scanned'], 2)
        self.assertEqual(result['candidates'], 1)

    def test_large_client_and_legacy_data_citations_are_excluded_without_skipping_images(self):
        data = json.dumps({'title': 'x' * 65536}).encode()
        for area in ('client', 'data'):
            rel = f'static/{area}/papers/2026-09-07/conference-' + 'a' * 24 + '/citation.json'
            header = {'contract': f'{CONTRACT}-v1', 'version': 1} if area == 'data' else None
            _, manifest = self.stage(header=header)
            citation = manifest.parent / 'assets' / rel
            citation.parent.mkdir(parents=True)
            citation.write_bytes(data)
            citation.chmod(0o600)
            record = json.loads(manifest.read_text(encoding='utf-8'))
            record['assets'].insert(0, {'path': rel, 'size': len(data),
                                        'sha256': hashlib.sha256(data).hexdigest()})
            manifest.write_text(json.dumps(record), encoding='utf-8')
        result = run(self.root)
        self.assertEqual(result['scanned'], 2)
        self.assertEqual(result['candidates'], 1)
        self.assertEqual(result['bytes'], len(self.content))

    def test_rejects_unsafe_names_even_if_the_file_exists(self):
        self.stage()
        image, manifest = self.stage()
        assets = manifest.parent / 'assets'
        original = image.relative_to(assets).as_posix()
        record = json.loads(manifest.read_text(encoding='utf-8'))
        for rel in (str(image), original.replace('/conference/', '/conference/./'),
                    original.replace('/conference/', '/conference//'),
                    'static/images/private/figure.png', original + '.exe'):
            with self.subTest(rel=rel):
                other = assets / rel
                if other != image:
                    other.parent.mkdir(parents=True, exist_ok=True)
                    other.write_bytes(self.content)
                    other.chmod(0o600)
                record['assets'][0]['path'] = rel
                manifest.write_text(json.dumps(record), encoding='utf-8')
                with self.assertRaises(ValueError):
                    run(self.root)

    def test_duplicate_manifest_entry_is_not_a_second_image(self):
        _, manifest = self.stage()
        record = json.loads(manifest.read_text(encoding='utf-8'))
        record['assets'] *= 2
        manifest.write_text(json.dumps(record), encoding='utf-8')
        self.reject()

    def test_rejects_nonpositive_limit(self):
        self.stage()
        for limit in (0, -1):
            with self.subTest(limit=limit), self.assertRaises(ValueError):
                run(self.root, limit=limit)

    def test_same_size_corruption(self):
        self.stage()
        image, _ = self.stage()
        image.write_bytes(png(len(self.content), 255))
        self.reject()

    def test_wrong_size_even_when_digest_matches(self):
        self.stage()
        _, manifest = self.stage()
        record = json.loads(manifest.read_text(encoding='utf-8'))
        record['assets'][0]['size'] += 1
        manifest.write_text(json.dumps(record), encoding='utf-8')
        self.reject()

    def test_symlink_to_valid_image(self):
        self.stage()
        image, _ = self.stage()
        outside = self.base / 'elsewhere.png'
        image.rename(outside)
        image.symlink_to(outside)
        self.reject()

    def test_symlink_in_asset_directory_chain(self):
        self.stage()
        image, _ = self.stage()
        outside = self.base / 'elsewhere'
        image.parent.rename(outside)
        image.parent.symlink_to(outside, target_is_directory=True)
        self.reject()

    def test_multiple_links(self):
        self.stage()
        image, _ = self.stage()
        os.link(image, self.base / 'alias.png')
        self.reject()

    def test_traversal_to_existing_identical_file(self):
        self.stage()
        image, manifest = self.stage()
        image.rename(manifest.parent / 'outside.png')
        record = json.loads(manifest.read_text(encoding='utf-8'))
        record['assets'][0]['path'] = '../outside.png'
        manifest.write_text(json.dumps(record), encoding='utf-8')
        self.reject()

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS clonefile')
    def test_preview_excludes_existing_native_clone(self):
        donor, _ = self.stage()
        target, _ = self.stage()
        target.unlink()
        clone = ctypes.CDLL(None, use_errno=True).clonefile
        clone.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
        clone.restype = ctypes.c_int
        if clone(os.fsencode(donor), os.fsencode(target), 0):
            self.fail(os.strerror(ctypes.get_errno()))
        result = run(self.root)
        self.assertEqual(result['candidates'], 0)
        self.assertEqual(result['bytes'], 0)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_manifest_drift_after_planning_aborts_before_replacement(self):
        pages = sorted([self.stage(), self.stage()])
        before = {p: self.snapshot(p) for p, _ in pages}
        manifest = pages[1][1]
        changed = manifest.read_bytes() + b'\n'
        with self.assertRaises(ValueError):
            run(self.root, apply=True, fence=lambda: manifest.write_bytes(changed))
        self.assertEqual(manifest.read_bytes(), changed)
        self.assertEqual(before, {p: self.snapshot(p) for p in before})

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_donor_drift_preserves_concurrent_edit_and_original_target(self):
        (donor, _), (target, _) = sorted([self.stage(), self.stage()])
        before = self.snapshot(target)
        edit = png(len(self.content), 42)
        with self.assertRaises(ValueError):
            run(self.root, apply=True, fence=lambda: donor.write_bytes(edit))
        self.assertEqual(donor.read_bytes(), edit)
        self.assertEqual(self.snapshot(target), before)

    def pending_for(self, path):
        image = next(item for item in dedupe.images(self.root) if item.path == path)
        return self.root / '.stage-locks' / dedupe.pending_name(image)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_interrupt_after_native_swap_restores_original_inode_and_retries(self):
        pages = sorted([self.stage(), self.stage()])
        before = {p: self.snapshot(p) for pair in pages for p in pair}
        target = pages[1][0]
        original_read = dedupe.read

        def interrupt_installed_read(path, *args, **kwargs):
            if path == target and path.lstat().st_ino != before[target][0]:
                raise KeyboardInterrupt
            return original_read(path, *args, **kwargs)

        with patch.object(dedupe, 'read', interrupt_installed_read):
            with self.assertRaises(KeyboardInterrupt):
                run(self.root, apply=True)
        self.assertEqual(before, {p: self.snapshot(p) for p in before})
        pending = self.pending_for(target)
        saved = self.snapshot(pending)
        self.assertEqual(run(self.root)['pending'], 1)
        self.assertEqual(self.snapshot(pending), saved)
        self.assertEqual(run(self.root, apply=True)['replaced'], 1)
        self.assertFalse(pending.exists())
        self.assertEqual(run(self.root)['candidates'], 0)
        self.assertEqual(self.snapshot(target)[1:], before[target][1:])

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_interrupted_cleanup_recovers_even_when_pair_is_already_shared(self):
        donor, target = sorted(self.stage()[0] for _ in range(2))
        pending = self.pending_for(target)
        original = self.snapshot(target)
        unlink = os.unlink

        def interrupt_cleanup(name, *args, **kwargs):
            if os.fsdecode(name) == pending.name:
                raise KeyboardInterrupt
            return unlink(name, *args, **kwargs)

        with patch.object(os, 'unlink', interrupt_cleanup), self.assertRaises(KeyboardInterrupt):
            run(self.root, apply=True)
        self.assertEqual(self.snapshot(pending), original)
        self.assertEqual(dedupe.clone_id(target), dedupe.clone_id(donor))
        installed = self.snapshot(target)
        self.assertNotEqual(installed[0], original[0])
        self.assertEqual(run(self.root, apply=True)['replaced'], 0)
        self.assertFalse(pending.exists())
        self.assertEqual(self.snapshot(target), installed)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_unknown_pending_blocks_cleanup_of_known_pending(self):
        image, _ = self.stage()
        pending = self.pending_for(image)
        pending.parent.mkdir(mode=0o700)
        unknown = pending.with_name('.image-' + '0' * 64 + '-' + pending.name.split('-')[-1])
        for p in (pending, unknown):
            p.write_bytes(self.content)
            p.chmod(0o600)
        before = {p: self.snapshot(p) for p in (pending, unknown, image)}
        with self.assertRaises(ValueError):
            run(self.root, apply=True)
        self.assertEqual(before, {p: self.snapshot(p) for p in before})

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_recovery_preserves_changed_pending_and_live_file(self):
        image, _ = self.stage()
        pending = self.pending_for(image)
        pending.parent.mkdir(mode=0o700)
        pending.write_bytes(png(len(self.content), 71))
        pending.chmod(0o600)
        before = {p: self.snapshot(p) for p in (image, pending)}
        with self.assertRaises(ValueError):
            run(self.root, apply=True)
        self.assertEqual(before, {p: self.snapshot(p) for p in before})

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_lost_donor_page_lock_prevents_native_exchange(self):
        pages = sorted([self.stage(), self.stage()])
        before = {p: self.snapshot(p) for pair in pages for p in pair}
        pending = self.pending_for(pages[1][0])
        locks = [pending.parent / ('-'.join(m.parent.relative_to(self.root).parts) + '.lock')
                 for _, m in pages]
        moved = self.base / 'lost-donor.lock'

        def lose_lock_after_clone():
            if pending.exists() and not moved.exists():
                for lock in locks:
                    self.assertTrue((lock / 'owner.json').is_file())
                locks[0].rename(moved)

        with patch.object(dedupe.LIB, 'renameatx_np', wraps=dedupe.LIB.renameatx_np) as exchange:
            with self.assertRaises((ValueError, OSError, RuntimeError)):
                run(self.root, apply=True, fence=lose_lock_after_clone)
            exchange.assert_not_called()
        self.assertTrue(moved.is_dir())
        self.assertEqual(before, {p: self.snapshot(p) for p in before})
        self.assertEqual(pending.read_bytes(), self.content)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_recovery_rechecks_pending_identity_after_content_verification(self):
        image, _ = self.stage()
        pending = self.pending_for(image)
        pending.parent.mkdir(mode=0o700)
        pending.write_bytes(self.content)
        pending.chmod(0o600)
        original = self.snapshot(image)
        changed = png(len(self.content), 84)
        read = dedupe.read

        def change_after_read(path, *args, **kwargs):
            result = read(path, *args, **kwargs)
            if path == pending:
                pending.write_bytes(changed)
            return result

        with patch.object(dedupe, 'read', change_after_read), self.assertRaises(ValueError):
            run(self.root, apply=True)
        self.assertEqual(pending.read_bytes(), changed)
        self.assertEqual(self.snapshot(image), original)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_limit_bounds_actual_replacements(self):
        images = []
        for data in (self.content, png(65537, 64)):
            images.extend(self.stage(data)[0] for _ in range(2))
        before = {p: self.snapshot(p) for p in images}
        result = run(self.root, apply=True, limit=1)
        self.assertEqual(result['replaced'], 1)
        self.assertEqual(result['scanned'], 4)
        self.assertEqual(result['candidates'], 2)
        self.assertEqual(result['bytes'], 65536 + 65537)
        after = {p: self.snapshot(p) for p in images}
        self.assertEqual(sum(before[p][0] != after[p][0] for p in images), 1)
        for p in images:
            self.assertEqual(after[p][1:], before[p][1:])
        self.assertEqual(run(self.root, apply=True, limit=1)['replaced'], 1)
        self.assertEqual(run(self.root)['candidates'], 0)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_apply_preserves_files_and_skips_shared_pair(self):
        pages = [self.stage(), self.stage()]
        images = [p for p, _ in pages]
        before = {p: self.snapshot(p) for p in images}
        manifests = {m: self.snapshot(m) for _, m in pages}
        result = run(self.root, apply=True)
        self.assertEqual(result['replaced'], 1)
        self.assertEqual(result['candidates'], 1)
        self.assertEqual(result['bytes'], len(self.content))
        after = {p: self.snapshot(p) for p in images}
        self.assertEqual(sum(before[p][0] != after[p][0] for p in images), 1)
        self.assertNotEqual(after[images[0]][0], after[images[1]][0])
        for p in images:
            self.assertEqual(after[p][1:], before[p][1:])
        again = run(self.root, apply=True)
        for field in ('candidates', 'replaced', 'bytes'):
            self.assertEqual(again[field], 0)
        self.assertEqual(after, {p: self.snapshot(p) for p in images})
        self.assertEqual(manifests, {m: self.snapshot(m) for m in manifests})
        images[0].write_bytes(png(65536, 128))
        self.assertEqual(images[1].read_bytes(), self.content)

    def test_page_locks_accepts_same_holder_heartbeat_renewal(self):
        import path_config

        _, manifest = self.stage()
        page = manifest.parent
        locks = self.root / '.stage-locks'
        locks.mkdir(mode=0o700)
        lock = locks / ('-'.join(page.relative_to(self.root).parts) + '.lock')
        with dedupe.page_locks(locks, {page}, fence=None) as check:
            original = path_config._lock_snapshot(lock)
            renewed = path_config._lock_renew(original)
            self.assertNotEqual(original['owner']['bytes'], renewed['owner']['bytes'])
            self.assertEqual(original['owner']['record']['token'], renewed['owner']['record']['token'])
            check()
        self.assertFalse(lock.exists())

    def test_operation_fence_stops_on_new_operation_lock_after_scan(self):
        self.stage()
        self.stage()
        processes = self.base / dedupe.RUNTIME_PATHS['runtimeEntries']['conferenceProcesses']
        operation = processes / str(uuid.uuid4()) / '.operation.lock'
        operation.parent.mkdir(parents=True)
        with patch.object(dedupe, 'RUNTIME_DIR', self.base), \
                patch.object(dedupe, 'assert_blog_lock_held') as blog_check, \
                patch.object(dedupe, 'time') as clock:
            clock.monotonic.return_value = 100.0
            dedupe.require_idle()
            blog_check.assert_called_once_with(require_active=True)
            check = dedupe.operation_fence()
            self.assertEqual(run(self.root)['candidates'], 1)
            operation.mkdir()
            with self.assertRaises(RuntimeError):
                check()
            self.assertTrue(operation.is_dir())

            operation.rmdir()
            check()
            operation.mkdir()
            clock.monotonic.return_value += 3
            with self.assertRaises(RuntimeError):
                check()
            self.assertTrue(operation.is_dir())

    def test_lock_follows_scan_and_new_pending_stops_operation(self):
        from contextlib import contextmanager
        a, _ = self.stage()
        b, _ = self.stage()
        original = self.snapshot(a), self.snapshot(b)
        order = []
        def scan(root):
            order.append('scan')
            yield from enumerate_images(root)
        @contextmanager
        def writer():
            order.append('lock')
            locks = self.root / '.stage-locks'
            locks.mkdir()
            (locks / '.image-unexpected.pending').write_bytes(b'new')
            yield
        enumerate_images = dedupe.images
        with patch.object(dedupe, 'images', scan), patch.object(dedupe.sys, 'platform', 'darwin'), \
                patch.object(dedupe, 'clone_id', return_value=None), self.assertRaises(ValueError):
            run(self.root, apply=True, writer=writer)
        self.assertEqual(order, ['scan', 'lock'])
        self.assertEqual(original, (self.snapshot(a), self.snapshot(b)))

    @unittest.skipUnless(sys.platform == 'darwin', 'requires native macOS copy-on-write')
    def test_bounded_scan_reports_partial_and_full_preview_is_unchanged(self):
        from contextlib import nullcontext
        for _ in range(6):
            self.stage()
        preview = run(self.root, limit=1)
        self.assertEqual((preview['scanned'], preview['candidates']), (6, 5))
        result = run(self.root, apply=True, limit=1, writer=nullcontext, bounded_scan=True)
        self.assertFalse(result['scanComplete'])
        self.assertEqual((result['scanned'], result['replaced']), (2, 1))
        self.assertEqual(run(self.root)['candidates'], 4)

    def test_partial_scan_never_silently_changes_preview(self):
        self.stage()
        with self.assertRaisesRegex(ValueError, '分段扫描'):
            run(self.root, bounded_scan=True, limit=1)
