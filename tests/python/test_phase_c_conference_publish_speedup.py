"""Phase C-1 speedup & cold-replay compatibility tests for publish-conference.py,
pdf_author_extract_batch.py, and conference_publication_figure_crop_batch.py."""

import hashlib
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import fitz

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))


def load_publisher():
    spec = importlib.util.spec_from_file_location('phase_c1_publish_conference', ROOT / 'scripts/publish-conference.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


M = load_publisher()


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def make_author_pdf(title: str, authors: str, affiliation: str) -> bytes:
    doc = fitz.open()
    page = doc.new_page(width=600, height=800)
    page.insert_text((72, 72), title, fontsize=15)
    page.insert_text((72, 108), authors, fontsize=11)
    page.insert_text((72, 130), affiliation, fontsize=10)
    page.insert_text((72, 180), 'Abstract', fontsize=12)
    page.insert_text((72, 200), 'This paper investigates synthetic deterministic extraction.', fontsize=10)
    raw = doc.tobytes()
    doc.close()
    return raw


def make_figure_pdf(title: str, authors: list[str], captions: list[tuple[int, str]]) -> bytes:
    doc = fitz.open()
    for idx, (fig_num, caption) in enumerate(captions):
        page = doc.new_page(width=600, height=800)
        if idx == 0:
            page.insert_text((100, 55), title, fontsize=12)
            page.insert_text((120, 82), ', '.join(authors), fontsize=10)
        page.draw_rect(fitz.Rect(60, 160, 540, 260))
        page.insert_text((60, 285), caption, fontsize=9)
    raw = doc.tobytes()
    doc.close()
    return raw


class PhaseC1AnchoredFindManifestTest(unittest.TestCase):
    def test_anchored_lookup_skips_assets_and_respects_depth_and_security(self):
        with tempfile.TemporaryDirectory(prefix='phase-c1-manifest-') as tmp:
            root = Path(tmp).resolve()
            run_id = '11111111-1111-4111-8111-111111111111'
            other_id = '22222222-2222-4222-8222-222222222222'
            sha_target = 'a' * 64
            sha_assets = 'b' * 64
            sha_deep = 'c' * 64
            sha_sym = 'd' * 64

            # Target at depth 2 under run_id (registry/impl/manifest.json)
            target_dir = root / run_id / 'reg1' / 'impl1'
            target_dir.mkdir(parents=True)
            (target_dir / 'manifest.json').write_text(json.dumps({'manifestSha256': sha_target}), encoding='utf-8')

            # Decoy inside assets/ MUST be skipped even if it duplicates sha_target
            assets_dir = target_dir / 'assets' / 'static'
            assets_dir.mkdir(parents=True)
            (assets_dir / 'manifest.json').write_text(json.dumps({'manifestSha256': sha_target}), encoding='utf-8')
            (target_dir / 'assets' / 'manifest.json').write_text(json.dumps({'manifestSha256': sha_assets}), encoding='utf-8')

            # Depth > 3 decoy skipped when max_depth=3
            deep_dir = root / run_id / 'a' / 'b' / 'c' / 'd'
            deep_dir.mkdir(parents=True)
            (deep_dir / 'manifest.json').write_text(json.dumps({'manifestSha256': sha_deep}), encoding='utf-8')

            # Symlinked manifest skipped
            real_outside = root / 'outside.json'
            real_outside.write_text(json.dumps({'manifestSha256': sha_sym}), encoding='utf-8')
            sym_dir = root / run_id / 'symholder'
            sym_dir.mkdir(parents=True)
            (sym_dir / 'manifest.json').symlink_to(real_outside)

            # Unrelated execution dir with duplicate sha_target must NOT interfere with anchored search
            unrelated_dir = root / other_id / 'impl1'
            unrelated_dir.mkdir(parents=True)
            (unrelated_dir / 'manifest.json').write_text(json.dumps({'manifestSha256': sha_target}), encoding='utf-8')

            found = M.find_manifest(root / run_id, sha_target, 'paper-1', max_depth=3)
            self.assertEqual(found, target_dir / 'manifest.json')

            for missing_sha in (sha_assets, sha_deep, sha_sym):
                with self.assertRaisesRegex(M.ConferencePublicationError, 'matches=0'):
                    M.find_manifest(root / run_id, missing_sha, 'paper-1', max_depth=3)

            # Duplicate inside the same anchored execution MUST still be rejected
            dup_dir = root / run_id / 'reg2' / 'impl2'
            dup_dir.mkdir(parents=True)
            (dup_dir / 'manifest.json').write_text(json.dumps({'manifestSha256': sha_target}), encoding='utf-8')
            M._MANIFEST_INDEX.clear()
            with self.assertRaisesRegex(M.ConferencePublicationError, 'matches=2'):
                M.find_manifest(root / run_id, sha_target, 'paper-1', max_depth=3)

            # Symlinked root rejected
            sym_root = root / 'sym-root'
            sym_root.symlink_to(root / run_id)
            with self.assertRaisesRegex(M.ConferencePublicationError, '根目录不存在或不安全'):
                M.find_manifest(sym_root, sha_target, 'paper-1', max_depth=3)


class PhaseC1StreamingExportBaselineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='phase-c1-export-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': os.devnull,
            'GIT_AUTHOR_NAME': 'Fixture',
            'GIT_AUTHOR_EMAIL': 'fixture@example.invalid',
            'GIT_COMMITTER_NAME': 'Fixture',
            'GIT_COMMITTER_EMAIL': 'fixture@example.invalid',
        }
        self.repo = self.root / 'repo'
        subprocess.run(['git', 'init', '-b', 'main', str(self.repo)], env=self.env, check=True, capture_output=True)
        for k, v in (('user.name', 'Fixture'), ('user.email', 'fixture@example.invalid'), ('commit.gpgsign', 'false')):
            subprocess.run(['git', '-C', str(self.repo), 'config', k, v], env=self.env, check=True, capture_output=True)
        (self.repo / 'a' / 'b').mkdir(parents=True)
        (self.repo / 'a' / 'b' / 'hello.txt').write_bytes(b'hello world\n')
        (self.repo / 'bin.dat').write_bytes(b'\x89PNG\x00\x01\x02' * 1024)
        subprocess.run(['git', '-C', str(self.repo), 'add', '.'], env=self.env, check=True, capture_output=True)
        subprocess.run(['git', '-C', str(self.repo), 'commit', '-m', 'init'], env=self.env, check=True, capture_output=True)
        self.base = subprocess.run(
            ['git', '-C', str(self.repo), 'rev-parse', 'HEAD'],
            env=self.env, check=True, capture_output=True, text=True,
        ).stdout.strip()

    def test_streaming_export_skips_transient_fsync_and_preserves_bytes_and_modes(self):
        dest = self.root / 'out'
        dest.mkdir()
        with mock.patch.object(M.os, 'fsync', side_effect=AssertionError('transient export must not fsync')):
            M.export_baseline(self.repo, self.base, dest)
        self.assertEqual((dest / 'a' / 'b' / 'hello.txt').read_bytes(), b'hello world\n')
        self.assertEqual((dest / 'bin.dat').read_bytes(), b'\x89PNG\x00\x01\x02' * 1024)
        self.assertEqual(stat.S_IMODE((dest / 'a' / 'b' / 'hello.txt').lstat().st_mode), 0o644)
        self.assertTrue((dest / '.git' / 'objects' / 'info' / 'alternates').is_file())

    def test_streaming_export_rejects_traversal_absolute_symlink_and_hardlink_archives(self):
        def build_tar(configure):
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode='w') as tf:
                configure(tf)
            return buf.getvalue()

        def add_reg(tf, name, data=b'x'):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))

        def add_sym(tf, name, target):
            info = tarfile.TarInfo(name)
            info.type = tarfile.SYMTYPE
            info.linkname = target
            tf.addfile(info)

        def add_hard(tf, name, target):
            info = tarfile.TarInfo(name)
            info.type = tarfile.LNKTYPE
            info.linkname = target
            tf.addfile(info)

        cases = [
            ('traversal', lambda tf: add_reg(tf, '../escape.txt')),
            ('absolute', lambda tf: add_reg(tf, '/tmp/escape.txt')),
            ('symlink', lambda tf: add_sym(tf, 'link', '/etc/passwd')),
            ('hardlink', lambda tf: (add_reg(tf, 'a.txt'), add_hard(tf, 'b.txt', 'a.txt'))),
        ]
        real_git = M.git
        for label, configure in cases:
            with self.subTest(case=label):
                tar_bytes = build_tar(configure)
                dest = self.root / f'bad-{label}'
                dest.mkdir()

                def fake_git(repo, *args, **kwargs):
                    if args[:2] == ('archive', '--format=tar') and kwargs.get('stream_handler'):
                        kwargs['stream_handler'](io.BytesIO(tar_bytes))
                        return subprocess.CompletedProcess(['git'], 0, b'', b'')
                    return real_git(repo, *args, **kwargs)

                with mock.patch.object(M, 'git', side_effect=fake_git):
                    with self.assertRaisesRegex(M.ConferencePublicationError, '不安全归档路径/链接'):
                        M.export_baseline(self.repo, self.base, dest)

    def test_streaming_export_checks_nonzero_git_archive_exit(self):
        dest = self.root / 'bad-exit'
        dest.mkdir()
        real_git = M.git

        def fail_archive(repo, *args, **kwargs):
            if args and args[0] == 'archive' and kwargs.get('stream_handler'):
                # Invoke git with an invalid flag via real stream_handler plumbing
                return real_git(repo, 'archive', '--format=tar', '0' * 40, stream_handler=kwargs['stream_handler'])
            return real_git(repo, *args, **kwargs)

        with mock.patch.object(M, 'git', side_effect=fail_archive):
            with self.assertRaises(M.ConferencePublicationError):
                M.export_baseline(self.repo, self.base, dest)

    def test_streaming_export_drains_trailing_tar_padding_bytes(self):
        dest = self.root / 'trailing-pad'
        dest.mkdir()
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode='w') as tf:
            data = b'padded\n'
            info = tarfile.TarInfo('padded.txt')
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        padded_stream = io.BytesIO(buf.getvalue() + (b'\x00' * 4096))
        real_git = M.git

        def fake_git(repo, *args, **kwargs):
            if args[:2] == ('archive', '--format=tar') and kwargs.get('stream_handler'):
                kwargs['stream_handler'](padded_stream)
                return subprocess.CompletedProcess(['git'], 0, b'', b'')
            return real_git(repo, *args, **kwargs)

        with mock.patch.object(M, 'git', side_effect=fake_git):
            M.export_baseline(self.repo, self.base, dest)
        self.assertEqual((dest / 'padded.txt').read_bytes(), b'padded\n')
        self.assertEqual(padded_stream.read(), b'')


class PhaseC1BatchedGitVerificationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='phase-c1-git-batch-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.env = {
            **os.environ,
            'GIT_CONFIG_NOSYSTEM': '1',
            'GIT_CONFIG_GLOBAL': os.devnull,
            'GIT_AUTHOR_NAME': 'Fixture',
            'GIT_AUTHOR_EMAIL': 'fixture@example.invalid',
            'GIT_COMMITTER_NAME': 'Fixture',
            'GIT_COMMITTER_EMAIL': 'fixture@example.invalid',
        }
        self.repo = self.root / 'blog'
        self.remote = self.root / 'blog.git'
        subprocess.run(['git', 'init', '--bare', str(self.remote)], env=self.env, check=True, capture_output=True)
        subprocess.run(['git', 'init', '-b', 'main', str(self.repo)], env=self.env, check=True, capture_output=True)
        for k, v in (('user.name', 'Fixture'), ('user.email', 'fixture@example.invalid'), ('commit.gpgsign', 'false')):
            subprocess.run(['git', '-C', str(self.repo), 'config', k, v], env=self.env, check=True, capture_output=True)
        subprocess.run(['git', '-C', str(self.repo), 'remote', 'add', 'origin', str(self.remote)],
                       env=self.env, check=True, capture_output=True)
        self.records = []
        for idx in range(30):
            rel = f'content/posts/conference-p-{idx}.md'
            data = f'---\ntitle: P{idx}\n---\nbody {idx}\n'.encode('utf-8')
            target = self.repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            self.records.append({'path': rel, 'sourceSha256': sha(data), 'size': len(data)})
        subprocess.run(['git', '-C', str(self.repo), 'add', '.'], env=self.env, check=True, capture_output=True)
        subprocess.run(['git', '-C', str(self.repo), 'commit', '-m', 'batch'], env=self.env, check=True, capture_output=True)
        subprocess.run(['git', '-C', str(self.repo), 'push', 'origin', 'HEAD:main'], env=self.env, check=True, capture_output=True)
        self.head = subprocess.run(
            ['git', '-C', str(self.repo), 'rev-parse', 'HEAD'],
            env=self.env, check=True, capture_output=True, text=True,
        ).stdout.strip()

    def test_batched_verification_uses_constant_spawns_and_handles_missing_and_modes(self):
        with mock.patch.object(M, 'git', wraps=M.git) as git_spy:
            self.assertEqual(M.expected_delta(self.repo, self.head, self.records), set())
            # Only ONE ls-tree call (not 30!)
            ls_tree_calls = [c for c in git_spy.call_args_list if len(c.args) >= 2 and c.args[1] == 'ls-tree']
            self.assertEqual(len(ls_tree_calls), 1)

        # Missing object returns None cleanly in _batch_blob_sha256s
        shas = M._batch_blob_sha256s(self.repo, [f'{self.head}:content/posts/conference-p-0.md', '0' * 40])
        self.assertEqual(shas[f'{self.head}:content/posts/conference-p-0.md'], self.records[0]['sourceSha256'])
        self.assertIsNone(shas['0' * 40])

        # verify_blobs on both commit and index ('')
        M.verify_blobs(self.repo, self.head, self.records)
        M.verify_blobs(self.repo, '', self.records)
        bad_records = [*self.records, {'path': 'content/posts/missing.md', 'sourceSha256': 'a' * 64, 'size': 1}]
        with self.assertRaisesRegex(M.ConferencePublicationError, 'Git blob 不可读'):
            M.verify_blobs(self.repo, self.head, bad_records)
        with self.assertRaisesRegex(M.ConferencePublicationError, 'Git blob 不可读'):
            M.verify_blobs(self.repo, '', bad_records)

        # Executable mode 100755 must fail blob_matches & expected_delta
        exec_rel = 'content/posts/conference-p-1.md'
        subprocess.run(['git', '-C', str(self.repo), 'update-index', '--chmod=+x', exec_rel],
                       env=self.env, check=True, capture_output=True)
        subprocess.run(['git', '-C', str(self.repo), 'commit', '-m', 'chmod'], env=self.env, check=True, capture_output=True)
        new_head = subprocess.run(
            ['git', '-C', str(self.repo), 'rev-parse', 'HEAD'],
            env=self.env, check=True, capture_output=True, text=True,
        ).stdout.strip()
        self.assertFalse(M.blob_matches(self.repo, new_head, self.records[1]))
        self.assertEqual(M.expected_delta(self.repo, new_head, self.records), {exec_rel})

    def test_batch_blob_sha256s_reports_writer_thread_error(self):
        class FailingStdin:
            def write(self, _data):
                raise BrokenPipeError('simulated stdin failure')

            def flush(self):
                pass

            def close(self):
                pass

        class FakeProc:
            def __init__(self):
                self.stdin = FailingStdin()
                self.stdout = io.BytesIO(b'')
                self.stderr = io.BytesIO(b'')
                self.returncode = 0

            def poll(self):
                return self.returncode

            def terminate(self):
                self.returncode = -15

            def kill(self):
                self.returncode = -9

            def wait(self, timeout=None):
                return self.returncode

        with mock.patch.object(subprocess, 'Popen', return_value=FakeProc()):
            with self.assertRaisesRegex(M.ConferencePublicationError, '输入写入失败.*simulated stdin failure'):
                M._batch_blob_sha256s(self.repo, ['0' * 40])


class PhaseC1ParallelAggregateReviewAndCliTest(unittest.TestCase):
    def test_parallel_aggregate_chunks_and_deterministic_failure_and_dynamic_image_concurrency(self):
        with tempfile.TemporaryDirectory(prefix='phase-c1-agg-review-') as tmp:
            root = Path(tmp).resolve()
            repo = root / 'blog'
            (repo / 'content' / 'posts').mkdir(parents=True)
            pub_root = root / 'pub'
            pub_root.mkdir()
            img_url = 'https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/eccv-2026/a1b2c3d4e5f6/figure-1.png'
            agg_rel = 'content/posts/conference-eccv-2026.md'
            agg_body = (
                '---\ntitle: "ECCV 2026 Summary"\ndate: 2026-12-09\ndraft: false\n---\n\n'
                '### 1. [Paper A](/posts/conference-eccv-2026-a/)\n正文一。\n\n'
                '### 2. [Paper B](/posts/conference-eccv-2026-b/)\n正文二。\n\n'
                '### 3. [Paper C](/posts/conference-eccv-2026-c/)\n正文三。\n\n'
                f'![图1]({img_url})\n'
            )
            (repo / agg_rel).write_text(agg_body, encoding='utf-8')
            agg_record = {'path': agg_rel, 'kind': 'aggregate', 'sourceSha256': sha(agg_body.encode())}

            barrier = threading.Barrier(3, timeout=5)
            seen_image_concurrency = []

            class FakePub:
                BLOG_REPO = str(repo)
                CONTENT_DIR = str(repo / 'content' / 'posts')

                @staticmethod
                def split_review_content(content, _chars):
                    return ['CHUNK_0', 'CHUNK_1', 'CHUNK_2']

                @staticmethod
                def get_blog_review_chunk_chars():
                    return 20000

                @staticmethod
                def _llm_review_post_chunk(chunk, title='', required=False, chunk_label='1/1', *, source_figure_note=''):
                    barrier.wait()
                    return True, [{'severity': 'info', 'description': f'ok:{chunk}'}], chunk

                @staticmethod
                def parse_markdown_images(content):
                    return [img_url]

                @staticmethod
                def multimodal_review_images(content, title='', required=False, *,
                                             image_concurrency=1,
                                             publication_figure_contexts=None,
                                             verified_paper_images=None,
                                             passed_image_registry=None):
                    seen_image_concurrency.append(image_concurrency)
                    return True, []

                @staticmethod
                def count_blocking_review_issues(issues):
                    return sum(1 for item in issues if item.get('severity') == 'error')

            with mock.patch.object(M, 'PUBLICATION_ROOT', pub_root), \
                    mock.patch.object(M, 'load_publish_to_blog', return_value=FakePub), \
                    mock.patch.object(M, 'content_review_protocol', return_value='e' * 64), \
                    mock.patch.dict(os.environ, {'PAPER_ANALYZER_MODEL': 'muse-spark-1.3-contributor'}):
                result = M.review_pages(repo, [agg_record], workers=4)
            self.assertEqual(result['status'], 'passed')
            # Exact chunk order preserved in issues
            self.assertEqual(
                [item['description'] for item in result['pages'][0]['issues']],
                ['ok:CHUNK_0', 'ok:CHUNK_1', 'ok:CHUNK_2'],
            )
            # Dynamic image_concurrency for aggregate with workers=4 is 4
            self.assertEqual(seen_image_concurrency, [4])

            # Deterministic lowest-index failure even when chunk 2 rejects faster than chunk 0
            pub_root2 = root / 'pub2'
            pub_root2.mkdir()
            fail_barrier = threading.Barrier(3, timeout=5)

            class FailingPub(FakePub):
                @staticmethod
                def _llm_review_post_chunk(chunk, title='', required=False, chunk_label='1/1', *, source_figure_note=''):
                    fail_barrier.wait()
                    if chunk == 'CHUNK_2':
                        return False, [{'severity': 'error', 'description': 'chunk2 fail'}], chunk
                    if chunk == 'CHUNK_0':
                        time.sleep(0.05)
                        return False, [{'severity': 'error', 'description': 'chunk0 fail'}], chunk
                    return True, [], chunk

            with mock.patch.object(M, 'PUBLICATION_ROOT', pub_root2), \
                    mock.patch.object(M, 'load_publish_to_blog', return_value=FailingPub), \
                    mock.patch.object(M, 'content_review_protocol', return_value='f' * 64), \
                    mock.patch.dict(os.environ, {'PAPER_ANALYZER_MODEL': 'muse-spark-1.3-contributor'}):
                with self.assertRaises(M.ConferencePublicationError):
                    M.review_pages(repo, [agg_record], workers=3)
            failures = list((pub_root2 / 'page-review-failures').glob('*.json'))
            self.assertEqual(len(failures), 1)
            saved_failure = json.loads(failures[0].read_text(encoding='utf-8'))
            self.assertEqual(saved_failure['chunkIndex'], 1)
            self.assertEqual(saved_failure['issues'][0]['description'], 'chunk0 fail')
            # Passing chunk 1 unit pass cache was still saved!
            unit_passes = list((pub_root2 / 'page-review-unit-passes').glob('*.json'))
            self.assertEqual(len(unit_passes), 1)
            self.assertEqual(json.loads(unit_passes[0].read_text(encoding='utf-8'))['index'], 1)

    def test_concurrency_and_image_concurrency_bounds_rejected(self):
        for bad in (0, -1, 33, True, '5'):
            with self.assertRaises(M.ConferencePublicationError):
                M._validate_bounded_concurrency(bad, label='--concurrency', low=1, high=32)
        for bad in (0, -2, 6, False, '4'):
            with self.assertRaises(M.ConferencePublicationError):
                M._validate_bounded_concurrency(bad, label='--image-concurrency', low=1, high=5)
        self.assertEqual(M._resolve_image_concurrency(3, 16, is_aggregate=False, phase_page_count=50), 3)
        self.assertEqual(M._resolve_image_concurrency(None, 1, is_aggregate=True, phase_page_count=1), 1)
        self.assertEqual(M._resolve_image_concurrency(None, 5, is_aggregate=True, phase_page_count=1), 5)
        self.assertEqual(M._resolve_image_concurrency(None, 16, is_aggregate=False, phase_page_count=100), 2)
        self.assertEqual(M._resolve_image_concurrency(None, 5, is_aggregate=False, phase_page_count=1), 4)

        # CLI argument validation rejects out-of-range and wrong action
        pid = '11111111-1111-4111-8111-111111111111'
        for bad_argv in (
            ['publish-conference.py', 'review', '--conference-id', 'eccv-2026', '--process-id', pid, '--concurrency', '33'],
            ['publish-conference.py', 'review', '--conference-id', 'eccv-2026', '--process-id', pid, '--image-concurrency', '6'],
            ['publish-conference.py', 'status', '--conference-id', 'eccv-2026', '--process-id', pid, '--concurrency', '4'],
            ['publish-conference.py', 'push', '--conference-id', 'eccv-2026', '--process-id', pid, '--image-concurrency', '3'],
        ):
            buf = io.StringIO()
            with mock.patch.object(sys, 'argv', bad_argv), \
                    mock.patch.object(M, 'require_external_runtime'), \
                    mock.patch.object(M, 'require_workspace_role'), \
                    mock.patch.object(M, 'load_project_env'), \
                    mock.patch('sys.stdout', buf):
                with self.assertRaises(SystemExit) as cm:
                    M.main()
                self.assertEqual(cm.exception.code, 1)


class PhaseC1HttpsSshEquivalenceTest(unittest.TestCase):
    def test_canonical_github_https_and_ssh_same_repo_equivalent_and_foreign_rejected(self):
        forms = [
            'https://github.com/nanless/audio-research-portal',
            'https://github.com/nanless/audio-research-portal.git',
            'git@github.com:nanless/audio-research-portal',
            'git@github.com:nanless/audio-research-portal.git',
            'ssh://git@github.com/nanless/audio-research-portal',
            'ssh://git@github.com/nanless/audio-research-portal.git',
            'ssh://git@github.com:443/nanless/audio-research-portal',
            'ssh://git@github.com:443/nanless/audio-research-portal.git',
        ]
        for current_url in forms:
            snap = {'remoteUrl': current_url, 'remoteIdentitySha256': sha(current_url.encode())}
            for saved_url in forms:
                self.assertTrue(
                    M.remote_identity_matches(snap, sha(saved_url.encode())),
                    f'{current_url} should match {saved_url}',
                )
            for forbidden in (
                'http://github.com/nanless/audio-research-portal.git',
                'https://user:pass@github.com/nanless/audio-research-portal.git',
                'ssh://other@github.com/nanless/audio-research-portal.git',
                'ssh://git@github.com:2222/nanless/audio-research-portal.git',
                'https://github.com/nanless/audio-research-portal.git.git',
                'git@github.com:nanless/audio-research-portal.git.git',
                'https://github.com/evil/audio-research-portal.git',
                'git@evil.example:nanless/audio-research-portal.git',
            ):
                self.assertFalse(
                    M.remote_identity_matches(snap, sha(forbidden.encode())),
                    f'{current_url} must reject {forbidden}',
                )
        self.assertIsNone(M._parse_canonical_github_slug('https://github.com/nanless/foo.git.git'))
        self.assertIsNone(M._parse_canonical_github_slug('git@github.com:nanless/foo.git.git'))

    def test_commit_exact_delta_accepts_equivalent_https_ssh_identity(self):
        with tempfile.TemporaryDirectory(prefix='phase-c1-commit-id-') as tmp:
            root = Path(tmp).resolve()
            env = {
                **os.environ,
                'GIT_CONFIG_NOSYSTEM': '1',
                'GIT_CONFIG_GLOBAL': os.devnull,
                'GIT_AUTHOR_NAME': 'Fixture',
                'GIT_AUTHOR_EMAIL': 'fixture@example.invalid',
                'GIT_COMMITTER_NAME': 'Fixture',
                'GIT_COMMITTER_EMAIL': 'fixture@example.invalid',
            }
            repo, remote = root / 'blog', root / 'blog.git'
            subprocess.run(['git', 'init', '--bare', str(remote)], env=env, check=True, capture_output=True)
            subprocess.run(['git', 'init', '-b', 'main', str(repo)], env=env, check=True, capture_output=True)
            for k, v in (('user.name', 'Fixture'), ('user.email', 'fixture@example.invalid'), ('commit.gpgsign', 'false')):
                subprocess.run(['git', '-C', str(repo), 'config', k, v], env=env, check=True, capture_output=True)
            (repo / 'README.md').write_text('base\n')
            subprocess.run(['git', '-C', str(repo), 'add', 'README.md'], env=env, check=True, capture_output=True)
            subprocess.run(['git', '-C', str(repo), 'commit', '-m', 'base'], env=env, check=True, capture_output=True)
            subprocess.run(['git', '-C', str(repo), 'remote', 'add', 'origin', str(remote)], env=env, check=True, capture_output=True)
            subprocess.run(['git', '-C', str(repo), 'push', 'origin', 'HEAD:main'], env=env, check=True, capture_output=True)
            base = subprocess.run(['git', '-C', str(repo), 'rev-parse', 'HEAD'], env=env, check=True, capture_output=True, text=True).stdout.strip()
            rel = 'content/posts/conference-p1.md'
            data = b'---\ntitle: P1\n---\nok\n'
            (repo / rel).parent.mkdir(parents=True, exist_ok=True)
            (repo / rel).write_bytes(data)
            records = [{'path': rel, 'sourceSha256': sha(data), 'size': len(data)}]
            https_identity = sha(b'https://github.com/nanless/audio-research-portal.git')
            ssh_url = 'git@github.com:nanless/audio-research-portal.git'
            real_snap = M.remote_snapshot

            def ssh_aliased_snap(r):
                s = real_snap(r)
                return {**s, 'remoteUrl': ssh_url, 'remoteIdentitySha256': sha(ssh_url.encode())}

            with mock.patch.object(M, 'remote_snapshot', side_effect=ssh_aliased_snap):
                res = M.commit_exact_delta(repo, records, base, base, https_identity, 'test')
            self.assertEqual(res['deltaPaths'], [rel])


class PhaseC1ParallelValidateGenerationTest(unittest.TestCase):
    def test_validate_generation_runs_author_and_figure_replay_concurrently_and_propagates_deterministically(self):
        cid = 'eccv-2026'
        pid = '11111111-1111-4111-8111-111111111111'
        with tempfile.TemporaryDirectory(prefix='phase-c1-valgen-') as tmp:
            root = Path(tmp).resolve()
            page = root / 'page.md'
            page.write_bytes(b'page')
            file_rec = {'kind': 'paper', 'paperId': 'p1', 'path': 'content/posts/p1.md',
                        'sourcePath': str(page), 'manifestSha256': '1' * 64,
                        'sourceSha256': sha(b'page'), 'size': 4}
            body = {
                'contract': 'conference-blog-generation-v1', 'version': 2,
                'conferenceId': cid, 'processId': pid,
                'completionReceiptSha256': '2' * 64, 'implementationSha256': '3' * 64,
                'baseHead': 'a' * 40, 'remoteMainBefore': 'a' * 40, 'remoteIdentitySha256': '4' * 64,
                'imageBaseHead': 'b' * 40, 'imageRemoteMainBefore': 'b' * 40, 'imageRemoteIdentitySha256': '5' * 64,
                'files': [file_rec], 'imageFiles': [],
                'figurePublicationView': {'contract': 'conference-publication-figure-view-v1'},
            }
            gen = {**body, 'generationSha256': M.stable(body)}
            bundle = {'completion': {'receiptSha256': '2' * 64}, 'files': [file_rec], 'imageFiles': []}

            barrier = threading.Barrier(2, timeout=5)

            def fake_process_bundle(_cid, _pid):
                barrier.wait()
                return bundle

            def fake_figure_node(_cid, _pid, **_kw):
                barrier.wait()
                return ({'manifestPath': '/abs/m.json', 'expectedGenerationSha256': 'e' * 64}, {'derivations': []})

            with mock.patch.object(M, 'load_generation', return_value=gen), \
                    mock.patch.object(M, 'validate_conference_tag_catalogs'), \
                    mock.patch.object(M, 'process_bundle', side_effect=fake_process_bundle), \
                    mock.patch.object(M, '_run_figure_crop_replay_node', side_effect=fake_figure_node), \
                    mock.patch('conference_publication_figure_view.materialize_view', return_value=bundle), \
                    mock.patch.object(M, 'transaction_snapshot', return_value={}), \
                    mock.patch.object(M, 'target_bytes', return_value=b'page'):
                out_gen, _, _ = M.validate_generation(cid, pid, root, root)
            self.assertEqual(out_gen['generationSha256'], gen['generationSha256'])

            # Deterministic precedence: process_bundle error wins even if figure replay fails first
            settled = []

            def slow_bundle_error(_cid, _pid):
                time.sleep(0.05)
                settled.append('bundle')
                raise M.ConferencePublicationError('author replay failed')

            def fast_figure_error(_cid, _pid, **_kw):
                settled.append('figure')
                raise M.ConferencePublicationError('figure replay failed')

            with mock.patch.object(M, 'load_generation', return_value=gen), \
                    mock.patch.object(M, 'validate_conference_tag_catalogs'), \
                    mock.patch.object(M, 'process_bundle', side_effect=slow_bundle_error), \
                    mock.patch.object(M, '_run_figure_crop_replay_node', side_effect=fast_figure_error):
                with self.assertRaisesRegex(M.ConferencePublicationError, 'author replay failed'):
                    M.validate_generation(cid, pid, root, root)
            self.assertEqual(set(settled), {'bundle', 'figure'})


class PhaseC1BatchAuthorAndFigureCropTest(unittest.TestCase):
    def test_pdf_author_extract_batch_matches_single_file_and_in_gate_fingerprint(self):
        import pdf_author_extract as single
        import pdf_author_extract_batch as batch

        # gate_fingerprint includes pdf_author_extract_batch.py and lib/reader-author-parser.js
        fp_src = Path(ROOT / 'scripts/publish-conference.py').read_text(encoding='utf-8')
        self.assertIn("'pdf_author_extract_batch.py'", fp_src)
        self.assertIn("'lib/reader-author-parser.js'", fp_src)

        with tempfile.TemporaryDirectory(prefix='phase-c1-author-batch-') as tmp:
            root = Path(tmp).resolve()
            pdfs = [
                ('p1.pdf', make_author_pdf('Paper One', 'Alice Smith, Bob Jones', 'Example University')),
                ('p2.pdf', make_author_pdf('Paper Two', 'Carol Lee, Dan Wu', 'Audio Research Institute')),
                ('p3.pdf', make_author_pdf('Paper Three', 'Eve Park', 'Speech Technology Lab')),
            ]
            tasks = []
            expected = []
            for idx, (name, raw) in enumerate(pdfs):
                p = root / name
                p.write_bytes(raw)
                p_sha = sha(raw)
                tasks.append({'pdfPath': str(p), 'expectedPdfSha256': p_sha})
                expected.append((p_sha, single.extract_pdf_page1_authors(raw, contract=single.CONTRACT_V2)))

            proc = subprocess.run(
                [sys.executable, str(ROOT / 'scripts/pdf_author_extract_batch.py')],
                input=json.dumps({'contract': single.CONTRACT_V2, 'maxWorkers': 2, 'tasks': tasks}).encode('utf-8'),
                capture_output=True, check=True, timeout=60,
            )
            payload = json.loads(proc.stdout.decode('utf-8'))
            self.assertEqual(len(payload['results']), len(pdfs))
            for idx, (exp_sha, exp_res) in enumerate(expected):
                row = payload['results'][idx]
                self.assertEqual(row['index'], idx)
                self.assertEqual(row['pdfSha256'], exp_sha)
                self.assertEqual(row['contract'], single.CONTRACT_V2)
                self.assertEqual(row['result'], exp_res)
                self.assertEqual(
                    json.dumps(row['result'], ensure_ascii=False, separators=(',', ':')),
                    json.dumps(exp_res, ensure_ascii=False, separators=(',', ':')),
                )

            # SHA mismatch rejected
            bad_tasks = [{'pdfPath': str(root / 'p1.pdf'), 'expectedPdfSha256': '0' * 64}]
            bad_proc = subprocess.run(
                [sys.executable, str(ROOT / 'scripts/pdf_author_extract_batch.py')],
                input=json.dumps({'tasks': bad_tasks}).encode('utf-8'),
                capture_output=True, timeout=30,
            )
            self.assertNotEqual(bad_proc.returncode, 0)
            self.assertIn(b'pdf_sha256_mismatch', bad_proc.stderr)

            # Symlink PDF rejected
            sym_pdf = root / 'sym.pdf'
            sym_pdf.symlink_to(root / 'p1.pdf')
            sym_proc = subprocess.run(
                [sys.executable, str(ROOT / 'scripts/pdf_author_extract_batch.py')],
                input=json.dumps({'tasks': [{'pdfPath': str(sym_pdf)}]}).encode('utf-8'),
                capture_output=True, timeout=30,
            )
            self.assertNotEqual(sym_proc.returncode, 0)

    def test_figure_crop_batch_reuses_clean_fitz_doc_and_closes_cleanly(self):
        import conference_publication_figure_crop as crop_single
        import conference_publication_figure_crop_batch as crop_batch

        title = 'Multi Figure Reuse Benchmark'
        authors = ['Alice Researcher', 'Bob Researcher']
        captions = [
            (1, 'Figure 1: Complete first synthetic vector diagram for reuse test.'),
            (2, 'Figure 2: Complete second synthetic vector diagram for reuse test.'),
        ]
        raw = make_figure_pdf(title, authors, captions)
        pdf_sha = sha(raw)
        with tempfile.TemporaryDirectory(prefix='phase-c1-crop-reuse-') as tmp:
            work_dir = Path(tmp).resolve()
            os.chmod(work_dir, 0o700)
            pdf_file = f'pdf-{pdf_sha}.pdf'
            p = work_dir / pdf_file
            p.write_bytes(raw)
            os.chmod(p, 0o600)

            cache = crop_batch._WorkerPdfCache(work_dir)
            try:
                tasks = [
                    {
                        'index': idx,
                        'completePage': True,
                        'pdfFile': pdf_file,
                        'pdfSha256': pdf_sha,
                        'figureNumber': fig_num,
                        'fullCaption': caption,
                        'title': title,
                        'authors': authors,
                    }
                    for idx, (fig_num, caption) in enumerate(captions)
                ]
                results = [crop_batch._execute_task_with_cache(work_dir, task, cache) for task in tasks]
                # Second complete-page task reused the clean opened fitz.Document!
                self.assertEqual(cache.doc_opens, 1)
                self.assertEqual(cache.doc_hits, 1)
                self.assertEqual(len(cache._clean_docs), 1)
            finally:
                cache.close_all()
            self.assertEqual(len(cache._clean_docs), 0)

            # Output PNGs and proofs match single-file derive_authenticated_complete_page byte-for-byte
            for idx, (fig_num, caption) in enumerate(captions):
                self.assertTrue(results[idx]['eligible'])
                px_batch = (work_dir / results[idx]['pngFile']).read_bytes()
                tok = crop_single._ALLOW_SOURCE_LINE_CAPTIONS.set(True)
                try:
                    px_single, proof_single = crop_single.derive_authenticated_complete_page(
                        pdf_bytes=raw, pdf_sha256=pdf_sha,
                        figure_number=fig_num, full_caption=caption,
                        title=title, authors=authors,
                    )
                finally:
                    crop_single._ALLOW_SOURCE_LINE_CAPTIONS.reset(tok)
                self.assertEqual(px_batch, px_single)
                self.assertEqual(results[idx]['proof'], proof_single)

            # Worker cap formula
            self.assertEqual(crop_batch._DEFAULT_WORKER_CAP, min(10, max(1, os.cpu_count() or 4)))

            # _TrackedDoc.load_page returns _TrackedPage and marks _dirty on image-preserving scans
            with fitz.open(stream=raw, filetype='pdf') as raw_doc:
                released = []
                tracked = crop_batch._TrackedDoc(raw_doc, released.append)
                pg = tracked.load_page(0)
                self.assertIsInstance(pg, crop_batch._TrackedPage)
                self.assertFalse(tracked._dirty)
                pg.get_image_info(xrefs=True, hashes=True)
                self.assertTrue(tracked._dirty)


if __name__ == '__main__':
    unittest.main()
