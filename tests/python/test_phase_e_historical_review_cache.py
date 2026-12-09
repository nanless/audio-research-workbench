import hashlib
import http.client
import importlib.util
import json
import os
import shutil
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'scripts'
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from project_env_isolation import restore_environment_after  # noqa: E402
import blog_repository_lock as lock_mod  # noqa: E402

REVIEW_SCRIPT = SCRIPTS / 'historical-direct-review.py'
SPEC = importlib.util.spec_from_file_location('phase_e_historical_direct_review', REVIEW_SCRIPT)
REVIEW = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REVIEW)


def _make_protocol(model='mock-model', concurrency=4, chunk_chars=8000):
    settings = REVIEW.declared_schema(REVIEW.PROTOCOL_CONTRACT, REVIEW.PROTOCOL_CONTRACT)
    body = {
        **REVIEW.current_header(REVIEW.PROTOCOL_CONTRACT),
        'model': model,
        'secondaryModel': '',
        'endpointSha256': 'a' * 64,
        'implementationSha256': 'b' * 64,
        'promptSha256': 'c' * 64,
        'textReview': settings['textReview'],
        'imageReview': settings['imageReview'],
        'budgets': {
            'chunkChars': chunk_chars,
            'maxTokens': 4000,
            'timeoutSeconds': 120,
            'maxRetries': 5,
            'temperature': 0.1,
            'imageMaxBytes': 8 * 1024 * 1024,
            'pageConcurrency': concurrency,
        },
    }
    return {**body, 'protocolSha256': REVIEW.stable(body)}


def _write_request(tx_dir, blog_dir, bundle_dir, files, protocol, pub_id, gen_sha='c' * 64):
    tx_dir.mkdir(parents=True, exist_ok=True)
    request = {
        **REVIEW.current_header(REVIEW.REQUEST_CONTRACT),
        'publicationId': pub_id,
        'generationSha256': gen_sha,
        'reviewProtocolFingerprint': 'd' * 64,
        'semanticProtocol': protocol,
        'blogRepo': str(blog_dir),
        'bundleRoot': str(bundle_dir),
        'files': files,
        'fileSetSha256': REVIEW.stable(files),
    }
    req_path = tx_dir / 'semantic-review-request.json'
    req_path.write_text(json.dumps(request, ensure_ascii=False, indent=2), encoding='utf-8')
    return req_path


class PhaseEHistoricalReviewCacheTests(unittest.TestCase):
    def test_sharded_shared_cache_reuses_across_replans_and_embeds_self_contained_proofs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            blog = root / 'blog'
            (blog / 'content' / 'posts').mkdir(parents=True)
            (blog / 'content' / 'posts' / 'unrelated-old.md').write_text('do not copy 1.6GB', encoding='utf-8')
            shared_dir = root / 'shared-checkpoints'

            rel = 'content/posts/2026-01-01-paper.md'
            content = '---\ntitle: "Paper One"\npaper_digest_page_type: paper\n---\n\n正文第一段。\n正文第二段。\n'
            page_sha = hashlib.sha256(content.encode('utf-8')).hexdigest()

            def setup_tx(name, pub_id, gen_sha):
                tx = root / name
                bundle = tx / 'generation' / 'bundle'
                md = bundle / rel
                md.parent.mkdir(parents=True, exist_ok=True)
                md.write_text(content, encoding='utf-8')
                files = [{'path': rel, 'sha256': page_sha, 'paperId': 'arxiv:2601.00001'}]
                return tx, bundle, files, pub_id, gen_sha

            protocol = _make_protocol(model='muse-spark-1.3-contributor', concurrency=4)

            class CountingPublisher:
                def __init__(self, fail_on_call=False):
                    self.calls = 0
                    self.fail_on_call = fail_on_call

                @staticmethod
                def get_blog_review_chunk_chars():
                    return 8000

                @staticmethod
                def split_review_content(text, _limit):
                    mid = len(text) // 2
                    return [text[:mid], text[mid:]]

                def _llm_review_post_chunk(self, chunk, _title, **_kw):
                    self.calls += 1
                    if self.fail_on_call:
                        raise AssertionError('shared cache hit must not invoke LLM')
                    return True, [], chunk

                @staticmethod
                def parse_markdown_images(_text):
                    return []

            # Publication 1: fresh pass writes 2-hex sharded shared checkpoint & self-contained proofs
            tx1, bundle1, files1, pub1, gen1 = setup_tx('tx1', '11111111-1111-4111-8111-111111111111', '1' * 64)
            req1 = _write_request(tx1, blog, bundle1, files1, protocol, pub1, gen1)
            pub_first = CountingPublisher(fail_on_call=False)
            with mock.patch.object(REVIEW, 'load_publish_to_blog', return_value=pub_first), \
                    mock.patch.object(shutil, 'copytree', side_effect=AssertionError('must not copytree blog_repo')):
                res1 = REVIEW.run(req1, tx1 / 'semantic-review.json', tx1 / 'semantic-review-checkpoints', 4,
                                  shared_checkpoint_root=shared_dir)
            self.assertTrue(res1['passed'])
            self.assertEqual(pub_first.calls, 2)
            self.assertEqual(res1['cacheProofs']['freshReviews'], 1)
            self.assertEqual(res1['cacheProofs']['sharedCacheHits'], 0)

            expected_shared_cp = REVIEW.shared_checkpoint_path(shared_dir, rel, page_sha, protocol)
            self.assertTrue(expected_shared_cp.is_file())
            self.assertEqual(len(expected_shared_cp.parent.name), 2)
            self.assertEqual(expected_shared_cp.parent.name, expected_shared_cp.stem[:2])

            # Publication 2 (replan): hits shared cache with 0 LLM calls and embeds immutable hit proof
            tx2, bundle2, files2, pub2, gen2 = setup_tx('tx2', '22222222-2222-4222-8222-222222222222', '2' * 64)
            req2 = _write_request(tx2, blog, bundle2, files2, protocol, pub2, gen2)
            pub_second = CountingPublisher(fail_on_call=True)
            with mock.patch.object(REVIEW, 'load_publish_to_blog', return_value=pub_second), \
                    mock.patch.object(shutil, 'copytree', side_effect=AssertionError('must not copytree blog_repo')):
                res2 = REVIEW.run(req2, tx2 / 'semantic-review.json', tx2 / 'semantic-review-checkpoints', 4,
                                  shared_checkpoint_root=shared_dir)
            self.assertTrue(res2['passed'])
            self.assertEqual(pub_second.calls, 0)
            self.assertEqual(res2['cacheProofs']['sharedCacheHits'], 1)
            self.assertEqual(res2['cacheProofs']['freshReviews'], 0)

            # Delete shared cache completely: tx2 proof ledger stays 100% self-contained & verifiable
            shutil.rmtree(shared_dir)
            proofs_doc = json.loads((tx2 / 'semantic-review-cache-proofs.json').read_text(encoding='utf-8'))
            self.assertEqual(proofs_doc['contract'], REVIEW.CACHE_PROOFS_CONTRACT)
            self.assertEqual(proofs_doc['publicationId'], pub2)
            self.assertEqual(proofs_doc['proofs'][0]['source'], 'shared-cache')
            self.assertEqual(proofs_doc['proofs'][0]['shard'], expected_shared_cp.parent.name)
            self.assertEqual(proofs_doc['proofs'][0]['sharedCacheKey'], expected_shared_cp.stem)
            body = {k: v for k, v in proofs_doc.items() if k != 'cacheProofsSha256'}
            self.assertEqual(proofs_doc['cacheProofsSha256'], REVIEW.stable(body))
            self.assertEqual(proofs_doc['cacheProofsSha256'], res2['cacheProofs']['cacheProofsSha256'])

            # Negative: changing reviewProtocol forces cache miss (different canonical key)
            protocol_v2 = _make_protocol(model='changed-model', concurrency=4)
            self.assertNotEqual(
                REVIEW.shared_checkpoint_sha(rel, page_sha, protocol),
                REVIEW.shared_checkpoint_sha(rel, page_sha, protocol_v2),
            )

            # Negative: tampered shared checkpoint fails closed
            tx3, bundle3, files3, pub3, gen3 = setup_tx('tx3', '33333333-3333-4333-8333-333333333333', '3' * 64)
            req3 = _write_request(tx3, blog, bundle3, files3, protocol, pub3, gen3)
            tampered_cp = REVIEW.shared_checkpoint_path(shared_dir, rel, page_sha, protocol)
            tampered_cp.parent.mkdir(parents=True, exist_ok=True)
            tampered_cp.write_text(json.dumps({'corrupted': True}), encoding='utf-8')
            with mock.patch.object(REVIEW, 'load_publish_to_blog', return_value=CountingPublisher(fail_on_call=True)):
                with self.assertRaises(ValueError):
                    REVIEW.run(req3, tx3 / 'semantic-review.json', tx3 / 'semantic-review-checkpoints', 4,
                               shared_checkpoint_root=shared_dir)

            # Negative: symlink shared_checkpoint_root is rejected
            link_dir = root / 'symlink-cache'
            link_dir.symlink_to(root / 'tx1')
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.run(req3, tx3 / 'semantic-review.json', tx3 / 'semantic-review-checkpoints', 4,
                           shared_checkpoint_root=link_dir)

    def test_shared_cache_hit_restores_zero_warning_paper_images_for_summary_dedup(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            blog = root / 'blog'
            blog.mkdir()
            shared_dir = root / 'shared-checkpoints'

            clean_url = 'https://example.org/fig-clean.png'
            clean_sha = 'a' * 64
            warn_url = 'https://example.org/fig-warn.png'
            warn_sha = 'b' * 64

            p1_rel = 'content/posts/2026-08-08-paper-clean.md'
            p2_rel = 'content/posts/2026-08-08-paper-warn.md'
            sum_rel = 'content/posts/2026-08-08.md'

            p1_md = f'---\ntitle: "Clean Paper"\npaper_digest_page_type: paper\n---\n![Clean]({clean_url})\n'
            p2_md = f'---\ntitle: "Warn Paper"\npaper_digest_page_type: paper\n---\n![Warn]({warn_url})\n'
            sum_md_v1 = f'---\ntitle: "Summary v1"\npaper_digest_page_type: index\n---\n![Clean]({clean_url})\n![Warn]({warn_url})\n'
            sum_md_v2 = f'---\ntitle: "Summary v2"\npaper_digest_page_type: index\n---\n更新导语。\n![Clean]({clean_url})\n![Warn]({warn_url})\n'

            protocol = _make_protocol(concurrency=2)

            class ImageDedupPublisher:
                def __init__(self, forbid_paper_calls=False):
                    self.forbid_paper_calls = forbid_paper_calls
                    self.text_calls = []
                    self.image_calls = []
                    self.seen_verified_by_title = {}

                @staticmethod
                def get_blog_review_chunk_chars():
                    return 20000

                @staticmethod
                def split_review_content(text, _limit):
                    return [text]

                def _llm_review_post_chunk(self, chunk, title, **_kw):
                    if self.forbid_paper_calls and 'Paper' in title:
                        raise AssertionError(f'cached paper page must not re-run text review: {title}')
                    self.text_calls.append(title)
                    return True, [], chunk

                @staticmethod
                def parse_markdown_images(text):
                    found = []
                    if clean_url in text:
                        found.append({'alt': 'Clean', 'url': clean_url})
                    if warn_url in text:
                        found.append({'alt': 'Warn', 'url': warn_url})
                    return found

                def multimodal_review_images(self, _content, title, **kwargs):
                    if self.forbid_paper_calls and 'Paper' in title:
                        raise AssertionError(f'cached paper page must not re-run image review: {title}')
                    self.image_calls.append(title)
                    self.seen_verified_by_title[title] = dict(kwargs.get('verified_paper_images') or {})
                    reg = kwargs.get('passed_image_registry')
                    if title == 'Clean Paper':
                        if reg is not None:
                            reg[clean_url] = clean_sha
                        return True, []
                    if title == 'Warn Paper':
                        if reg is not None:
                            reg[warn_url] = warn_sha
                        return True, [{'severity': 'warning', 'description': 'minor caption nuance'}]
                    return True, []

            # Pass 1: fresh review populates shared cache (including cleanPassedImages ONLY for 0-warning paper)
            tx1 = root / 'tx1'
            bundle1 = tx1 / 'generation' / 'bundle'
            for rel, txt in ((p1_rel, p1_md), (p2_rel, p2_md), (sum_rel, sum_md_v1)):
                dst = bundle1 / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_text(txt, encoding='utf-8')
            files1 = [
                {'path': sum_rel, 'sha256': hashlib.sha256(sum_md_v1.encode()).hexdigest(), 'paperId': 'index:2026-08-08'},
                {'path': p1_rel, 'sha256': hashlib.sha256(p1_md.encode()).hexdigest(), 'paperId': 'arxiv:2608.00001'},
                {'path': p2_rel, 'sha256': hashlib.sha256(p2_md.encode()).hexdigest(), 'paperId': 'arxiv:2608.00002'},
            ]
            req1 = _write_request(tx1, blog, bundle1, files1, protocol, '11111111-1111-4111-8111-111111111111', '1' * 64)
            pub1 = ImageDedupPublisher(forbid_paper_calls=False)
            with mock.patch.object(REVIEW, 'load_publish_to_blog', return_value=pub1):
                res1 = REVIEW.run(req1, tx1 / 'semantic-review.json', tx1 / 'cp', 2, shared_checkpoint_root=shared_dir)
            self.assertTrue(res1['passed'])
            self.assertEqual(pub1.seen_verified_by_title['Summary v1'], {clean_url: clean_sha})

            # Pass 2: brand-new publication where both papers HIT shared cache and summary v2 runs fresh!
            tx2 = root / 'tx2'
            bundle2 = tx2 / 'generation' / 'bundle'
            for rel, txt in ((p1_rel, p1_md), (p2_rel, p2_md), (sum_rel, sum_md_v2)):
                dst = bundle2 / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_text(txt, encoding='utf-8')
            files2 = [
                {'path': sum_rel, 'sha256': hashlib.sha256(sum_md_v2.encode()).hexdigest(), 'paperId': 'index:2026-08-08'},
                {'path': p1_rel, 'sha256': hashlib.sha256(p1_md.encode()).hexdigest(), 'paperId': 'arxiv:2608.00001'},
                {'path': p2_rel, 'sha256': hashlib.sha256(p2_md.encode()).hexdigest(), 'paperId': 'arxiv:2608.00002'},
            ]
            req2 = _write_request(tx2, blog, bundle2, files2, protocol, '22222222-2222-4222-8222-222222222222', '2' * 64)
            pub2 = ImageDedupPublisher(forbid_paper_calls=True)
            with mock.patch.object(REVIEW, 'load_publish_to_blog', return_value=pub2):
                res2 = REVIEW.run(req2, tx2 / 'semantic-review.json', tx2 / 'cp', 2, shared_checkpoint_root=shared_dir)
            self.assertTrue(res2['passed'])
            self.assertEqual(res2['cacheProofs']['sharedCacheHits'], 2)
            self.assertEqual(res2['cacheProofs']['freshReviews'], 1)
            self.assertEqual(pub2.text_calls, ['Summary v2'])
            self.assertEqual(pub2.image_calls, ['Summary v2'])
            # Restored clean image from cached paper 1 MUST reach Summary v2; warning paper 2 MUST NOT!
            self.assertEqual(pub2.seen_verified_by_title['Summary v2'], {clean_url: clean_sha})

    def test_on_demand_static_overlay_avoids_full_blog_copy_while_serving_legacy_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            blog = root / 'blog'
            (blog / 'content' / 'posts').mkdir(parents=True)
            (blog / 'content' / 'posts' / 'huge-unrelated.md').write_text('x' * 4096, encoding='utf-8')
            legacy_img = blog / 'static' / 'images' / 'papers' / 'legacy-fig.png'
            legacy_img.parent.mkdir(parents=True)
            legacy_img.write_bytes(b'\x89PNG\r\n\x1a\nlegacy')

            tx = root / 'tx'
            bundle = tx / 'generation' / 'bundle'
            rel = 'content/posts/2026-08-08-paper.md'
            md = '---\ntitle: "Legacy Img"\n---\n![Old](/audio-research-portal/images/papers/legacy-fig.png)\n'
            (bundle / rel).parent.mkdir(parents=True)
            (bundle / rel).write_text(md, encoding='utf-8')
            files = [{'path': rel, 'sha256': hashlib.sha256(md.encode()).hexdigest()}]
            protocol = _make_protocol(concurrency=2)
            req = _write_request(tx, blog, bundle, files, protocol, '44444444-4444-4444-8444-444444444444', '4' * 64)

            observed = {}

            class InspectingPublisher:
                BLOG_REPO = ''
                CONTENT_DIR = ''

                @staticmethod
                def get_blog_review_chunk_chars():
                    return 20000

                @staticmethod
                def split_review_content(text, _limit):
                    return [text]

                @staticmethod
                def _llm_review_post_chunk(chunk, _title, **_kw):
                    return True, [], chunk

                @staticmethod
                def parse_markdown_images(_text):
                    return [{'alt': 'Old', 'url': '/audio-research-portal/images/papers/legacy-fig.png'}]

                def multimodal_review_images(self, _content, _title, **_kw):
                    repo_path = Path(self.BLOG_REPO)
                    observed['has_legacy_img'] = (repo_path / 'static' / 'images' / 'papers' / 'legacy-fig.png').is_file()
                    observed['copied_unrelated_post'] = (repo_path / 'content' / 'posts' / 'huge-unrelated.md').exists()
                    return True, []

            pub = InspectingPublisher()
            with mock.patch.object(REVIEW, 'load_publish_to_blog', return_value=pub), \
                    mock.patch.object(shutil, 'copytree', side_effect=AssertionError('must never copytree blog_repo')):
                res = REVIEW.run(req, tx / 'semantic-review.json', tx / 'cp', 2)
            self.assertTrue(res['passed'])
            self.assertTrue(observed['has_legacy_img'])
            self.assertFalse(observed['copied_unrelated_post'])

    def test_concurrency_cap_32_and_aggregate_chunk_concurrency(self):
        proto32 = _make_protocol(concurrency=32)
        self.assertEqual(REVIEW.validate_semantic_protocol(proto32)['budgets']['pageConcurrency'], 32)
        proto33 = _make_protocol(concurrency=33)
        with self.assertRaises(ValueError):
            REVIEW.validate_semantic_protocol(proto33)

        with mock.patch.object(REVIEW, 'require_external_runtime'), \
                mock.patch.object(REVIEW, 'run', return_value={
                    'passed': True, 'semanticReviewSha256': 'a' * 64, 'results': []
                }) as runner:
            rc = REVIEW.main(['--request', '/tmp/r.json', '--output', '/tmp/o.json',
                              '--checkpoint-dir', '/tmp/cp', '--shared-checkpoint-dir', '/tmp/shared',
                              '--concurrency', '32'])
            self.assertEqual(rc, 0)
            runner.assert_called_once_with('/tmp/r.json', '/tmp/o.json', '/tmp/cp', 32,
                                           shared_checkpoint_root='/tmp/shared')

        # Bounded chunk-level concurrency on large aggregate page
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            sum_rel = 'content/posts/conference-icassp-2026.md'
            chunks_src = [f'Section {i}: {"body " * 20}\n' for i in range(6)]
            md = '---\ntitle: "ICASSP 2026"\npaper_digest_page_type: index\n---\n' + ''.join(chunks_src)
            (root / sum_rel).parent.mkdir(parents=True)
            (root / sum_rel).write_text(md, encoding='utf-8')
            page = {
                'path': sum_rel,
                'sha256': hashlib.sha256(md.encode()).hexdigest(),
                'paperId': 'index:conference:icassp-2026',
            }

            inflight = {'cur': 0, 'peak': 0}
            lock = threading.Lock()
            barrier = threading.Barrier(2, timeout=2.0)

            class ParallelChunkPublisher:
                @staticmethod
                def get_blog_review_chunk_chars():
                    return 20000

                @staticmethod
                def split_review_content(_text, _limit):
                    return list(chunks_src)

                @staticmethod
                def _llm_review_post_chunk(chunk, _title, **kwargs):
                    with lock:
                        inflight['cur'] += 1
                        inflight['peak'] = max(inflight['peak'], inflight['cur'])
                    try:
                        try:
                            barrier.wait()
                        except threading.BrokenBarrierError:
                            pass
                        time.sleep(0.02)
                        return True, [], chunk
                    finally:
                        with lock:
                            inflight['cur'] -= 1

                @staticmethod
                def parse_markdown_images(_text):
                    return []

            results = REVIEW.review_pages_bounded(
                ParallelChunkPublisher(), [page], root, root / 'cp', _make_protocol(concurrency=4), 4
            )
            self.assertEqual(len(results), 1)
            self.assertTrue(results[0]['passed'])
            self.assertEqual(results[0]['textChunks'], 6)
            self.assertGreaterEqual(inflight['peak'], 2)
            self.assertLessEqual(inflight['peak'], 4)

    def test_transient_ssl_eof_retry_succeeds_and_never_retries_run_or_content_errors(self):
        sleeps = []

        # 1) SSLEOFError twice then success
        calls = {'n': 0}

        def flaky_ssl():
            calls['n'] += 1
            if calls['n'] == 1:
                raise ssl.SSLEOFError('EOF occurred in violation of protocol (_ssl.c:2406)')
            if calls['n'] == 2:
                raise urllib.error.URLError(http.client.RemoteDisconnected('Remote end closed connection'))
            return {'passed': True, 'issues': []}

        res = REVIEW._call_with_transient_ssl_retry(flaky_ssl, max_attempts=3, base_delay=0.1, sleep_fn=sleeps.append)
        self.assertTrue(res['passed'])
        self.assertEqual(calls['n'], 3)
        self.assertEqual(sleeps, [0.1, 0.2])

        # 2) Infrastructure result dict containing SSL EOF message retries and recovers
        sleeps.clear()
        res_calls = {'n': 0}

        def flaky_result():
            res_calls['n'] += 1
            if res_calls['n'] == 1:
                return {'passed': False, 'issues': [{
                    'severity': 'error', 'type': 'infrastructure',
                    'description': 'HTTPS request failed: SSLEOFError EOF occurred in violation of protocol'
                }]}
            return {'passed': True, 'issues': []}

        res2 = REVIEW._call_with_transient_ssl_retry(flaky_result, max_attempts=3, base_delay=0.05, sleep_fn=sleeps.append)
        self.assertTrue(res2['passed'])
        self.assertEqual(res_calls['n'], 2)
        self.assertEqual(sleeps, [0.05])

        # 3) Negative: run-level error MUST NOT be retried even if wrapped with SSL text
        sleeps.clear()
        run_calls = {'n': 0}

        def run_err():
            run_calls['n'] += 1
            exc = RuntimeError('SSLEOFError run-level abort')
            exc.scope = 'run'
            raise exc

        with self.assertRaises(RuntimeError):
            REVIEW._call_with_transient_ssl_retry(run_err, max_attempts=3, base_delay=0.05, sleep_fn=sleeps.append)
        self.assertEqual(run_calls['n'], 1)
        self.assertEqual(sleeps, [])

        # 4) Negative: content rejection MUST NOT be retried
        sleeps.clear()
        content_calls = {'n': 0}

        def content_reject():
            content_calls['n'] += 1
            return {'passed': False, 'issues': [{
                'severity': 'error', 'type': 'content',
                'description': 'SSLEOFError mentioned in prose is a factual mismatch'
            }]}

        res3 = REVIEW._call_with_transient_ssl_retry(content_reject, max_attempts=3, base_delay=0.05, sleep_fn=sleeps.append)
        self.assertFalse(res3['passed'])
        self.assertEqual(content_calls['n'], 1)
        self.assertEqual(sleeps, [])

    def test_blog_repository_lock_hold_mode_heartbeat_stdin_eof_sigterm_and_tamper(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp).resolve() / 'blog'
            repo.mkdir()
            subprocess.run(['git', 'init', '-q', str(repo)], check=True)
            lock_dir = lock_mod.shared_lock_root(repo) / lock_mod.LOCK_NAME

            # 1) --hold acquires lock with bootTime/pidStartTime, renews heartbeat, blocks contender, releases on stdin EOF
            ready1 = Path(tmp) / 'ready1.json'
            done1 = Path(tmp) / 'done1.json'
            proc1 = subprocess.Popen(
                [sys.executable, str(SCRIPTS / 'blog_repository_lock.py'),
                 '--hold', '--blog-repo', str(repo), '--owner', 'phase-e-eof-test',
                 '--timeout', '2', '--stale', '0.15',
                 '--ready-file', str(ready1), '--done-file', str(done1)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            try:
                first_line = proc1.stdout.readline().decode('utf-8').strip()
                acquired = json.loads(first_line)
                self.assertEqual(acquired['status'], 'acquired')
                self.assertEqual(acquired['owner'], 'phase-e-eof-test')
                self.assertTrue(acquired.get('pidStartTime'))
                if sys.platform == 'darwin' or sys.platform.startswith('linux'):
                    self.assertIsInstance(acquired.get('bootTime'), int)
                initial_owner = json.loads((lock_dir / 'owner.json').read_text(encoding='utf-8'))
                initial_ino = (lock_dir / 'owner.json').stat().st_ino

                # Wait > stale/3 so heartbeat renews owner.json inode & heartbeatAt
                time.sleep(0.18)
                renewed_owner = json.loads((lock_dir / 'owner.json').read_text(encoding='utf-8'))
                renewed_ino = (lock_dir / 'owner.json').stat().st_ino
                self.assertNotEqual(renewed_ino, initial_ino)
                self.assertNotEqual(renewed_owner['heartbeatAt'], initial_owner['heartbeatAt'])
                self.assertEqual(renewed_owner['token'], initial_owner['token'])

                # Contender must fail with TimeoutError (exit code 3)
                contender = subprocess.run(
                    [sys.executable, str(SCRIPTS / 'blog_repository_lock.py'),
                     '--hold', '--blog-repo', str(repo), '--owner', 'contender', '--timeout', '0.1'],
                    input='', capture_output=True, text=True, timeout=5,
                )
                self.assertEqual(contender.returncode, 3)
                self.assertIn('TimeoutError', contender.stdout)

                # Close stdin -> helper detects EOF, releases cleanly, exits 0
                proc1.stdin.close()
                rc1 = proc1.wait(timeout=5)
                self.assertEqual(rc1, 0, proc1.stderr.read().decode('utf-8'))
                done_payload = json.loads(done1.read_text(encoding='utf-8'))
                self.assertEqual(done_payload['status'], 'released')
                self.assertFalse(lock_dir.exists())
            finally:
                if proc1.poll() is None:
                    proc1.kill()
                    proc1.wait(timeout=5)

            # 2) --hold releases cleanly on SIGTERM
            proc2 = subprocess.Popen(
                [sys.executable, str(SCRIPTS / 'blog_repository_lock.py'),
                 '--hold', '--blog-repo', str(repo), '--owner', 'phase-e-sigterm-test',
                 '--timeout', '2', '--stale', '60'],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            try:
                line2 = json.loads(proc2.stdout.readline().decode('utf-8').strip())
                self.assertEqual(line2['status'], 'acquired')
                self.assertTrue(lock_dir.is_dir())
                proc2.send_signal(signal.SIGTERM)
                rc2 = proc2.wait(timeout=5)
                self.assertEqual(rc2, 0)
                self.assertFalse(lock_dir.exists())
            finally:
                if proc2.poll() is None:
                    proc2.kill()
                    proc2.wait(timeout=5)

            # 3) Negative: tampering owner.json (same bytes, new inode) fails closed on release & preserves lock
            done3 = Path(tmp) / 'done3.json'
            proc3 = subprocess.Popen(
                [sys.executable, str(SCRIPTS / 'blog_repository_lock.py'),
                 '--hold', '--blog-repo', str(repo), '--owner', 'phase-e-tamper-test',
                 '--timeout', '2', '--stale', '60', '--done-file', str(done3)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            try:
                line3 = json.loads(proc3.stdout.readline().decode('utf-8').strip())
                self.assertEqual(line3['status'], 'acquired')
                owner_path = lock_dir / 'owner.json'
                replacement = lock_dir / 'replacement'
                replacement.write_bytes(owner_path.read_bytes())
                replacement.chmod(0o600)
                os.replace(replacement, owner_path)
                proc3.stdin.close()
                rc3 = proc3.wait(timeout=5)
                self.assertEqual(rc3, 2)
                done3_payload = json.loads(done3.read_text(encoding='utf-8'))
                self.assertEqual(done3_payload['status'], 'error')
                self.assertIn('文件身份发生变化', done3_payload['message'])
                self.assertTrue(owner_path.is_file())
            finally:
                if proc3.poll() is None:
                    proc3.kill()
                    proc3.wait(timeout=5)

    def test_shared_cache_rejects_symlinked_shard_dir_and_live_or_dangling_cache_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            rel = 'content/posts/2026-08-01-sym.md'
            md = '---\ntitle: "Symlink Security"\n---\nClean body.\n'
            page_sha = hashlib.sha256(md.encode()).hexdigest()
            proto = _make_protocol(concurrency=2)

            bundle = root / 'bundle'
            (bundle / rel).parent.mkdir(parents=True)
            (bundle / rel).write_text(md, encoding='utf-8')
            page = {'path': rel, 'sha256': page_sha, 'paperId': 'arxiv:2608.00001'}

            class PassPub:
                @staticmethod
                def get_blog_review_chunk_chars():
                    return 20000

                @staticmethod
                def split_review_content(text, _limit):
                    return [text]

                @staticmethod
                def _llm_review_post_chunk(chunk, _title, **kwargs):
                    return True, [], chunk

                @staticmethod
                def parse_markdown_images(_text):
                    return []

            # First produce a valid checkpoint file in an external staging dir for live-symlink attacks
            decoy_dir = root / 'decoy_shared'
            decoy_dir.mkdir()
            REVIEW.review_page(PassPub(), page, bundle, root / 'cp_seed', proto, shared_checkpoint_root=decoy_dir)
            valid_shared_cp = REVIEW.shared_checkpoint_path(decoy_dir, rel, page_sha, proto, unit='page', index=0)
            self.assertTrue(valid_shared_cp.is_file())
            shard_name = valid_shared_cp.parent.name
            file_name = valid_shared_cp.name

            # 1a) Symlinked <sha[:2]> shard dir -> live target MUST fail closed on read/write
            shared_1a = root / 'shared_1a'
            shared_1a.mkdir()
            (shared_1a / shard_name).symlink_to(valid_shared_cp.parent)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.review_page(PassPub(), page, bundle, root / 'cp_1a', proto, shared_checkpoint_root=shared_1a)

            # 1b) Dangling symlinked <sha[:2]> shard dir MUST fail closed (never mkdir through symlink)
            shared_1b = root / 'shared_1b'
            shared_1b.mkdir()
            (shared_1b / shard_name).symlink_to(root / 'nonexistent_target_dir')
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.review_page(PassPub(), page, bundle, root / 'cp_1b', proto, shared_checkpoint_root=shared_1b)

            # 1c) Live symlinked <sha>.json cache file MUST fail closed (never follow symlink)
            shared_1c = root / 'shared_1c'
            (shared_1c / shard_name).mkdir(parents=True)
            (shared_1c / shard_name / file_name).symlink_to(valid_shared_cp)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.review_page(PassPub(), page, bundle, root / 'cp_1c', proto, shared_checkpoint_root=shared_1c)

            # 1d) Dangling symlinked <sha>.json cache file MUST fail closed (never silently miss or overwrite)
            shared_1d = root / 'shared_1d'
            (shared_1d / shard_name).mkdir(parents=True)
            dangling_target = root / 'dangling_written.json'
            (shared_1d / shard_name / file_name).symlink_to(dangling_target)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.review_page(PassPub(), page, bundle, root / 'cp_1d', proto, shared_checkpoint_root=shared_1d)
            self.assertFalse(dangling_target.exists())

            # 1e) Direct unit checkpoint() with dangling symlink MUST fail closed too
            shared_1e = root / 'shared_1e'
            unit_cp = REVIEW.shared_checkpoint_path(shared_1e, rel, page_sha, proto, unit='text', index=0)
            unit_cp.parent.mkdir(parents=True)
            unit_cp.symlink_to(root / 'missing_unit_cp.json')
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.checkpoint(
                    root / 'cp_1e', rel, 'text', 0, page_sha, proto,
                    lambda: {'passed': True, 'issues': []},
                    shared_checkpoint_root=shared_1e,
                )

            # 1f) Hardlinked <sha>.json cache file (st_nlink > 1) MUST fail closed
            shared_1f = root / 'shared_1f'
            (shared_1f / shard_name).mkdir(parents=True)
            os.link(valid_shared_cp, shared_1f / shard_name / file_name)
            with self.assertRaisesRegex(ValueError, '硬链接'):
                REVIEW.review_page(PassPub(), page, bundle, root / 'cp_1f', proto, shared_checkpoint_root=shared_1f)

    def test_bundle_rejects_internal_and_external_symlinks_on_run_and_review_page(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            blog_repo = root / 'blog'
            (blog_repo / 'content/posts').mkdir(parents=True)
            proto = _make_protocol(concurrency=2)
            md = '---\ntitle: "Real Page"\n---\nBody.\n'
            md_sha = hashlib.sha256(md.encode()).hexdigest()

            class DummyPub:
                @staticmethod
                def get_blog_review_chunk_chars():
                    return 20000

                @staticmethod
                def split_review_content(text, _limit):
                    return [text]

                @staticmethod
                def _llm_review_post_chunk(chunk, _title, **kwargs):
                    return True, [], chunk

                @staticmethod
                def parse_markdown_images(_text):
                    return []

            def build_request(tx_dir, bundle_dir, rel_path):
                files = [{'path': rel_path, 'sha256': md_sha, 'paperId': 'arxiv:2608.00001'}]
                req = {
                    **REVIEW.current_header(REVIEW.REQUEST_CONTRACT),
                    'publicationId': '11111111-1111-4111-8111-111111111111',
                    'generationSha256': 'a' * 64,
                    'reviewProtocolFingerprint': 'b' * 64,
                    'semanticProtocol': proto,
                    'blogRepo': str(blog_repo),
                    'bundleRoot': str(bundle_dir),
                    'files': files,
                    'fileSetSha256': REVIEW.stable(files),
                }
                tx_dir.mkdir(parents=True, exist_ok=True)
                req_path = tx_dir / 'semantic-review-request.json'
                req_path.write_text(json.dumps(req), encoding='utf-8')
                return req_path

            # 2a) Internal symlink inside bundle_root (points to another real file inside bundle_root!)
            bundle_2a = root / 'bundle_2a'
            (bundle_2a / 'content/posts').mkdir(parents=True)
            real_target = bundle_2a / 'content/posts/real.md'
            real_target.write_text(md, encoding='utf-8')
            sym_rel = 'content/posts/sym.md'
            (bundle_2a / sym_rel).symlink_to(real_target)
            req_2a = build_request(root / 'tx_2a', bundle_2a, sym_rel)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.run(req_2a, root / 'tx_2a/semantic-review.json', root / 'tx_2a/cp', 2)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.review_page(DummyPub(), {'path': sym_rel, 'sha256': md_sha}, bundle_2a, root / 'tx_2a/cp', proto)

            # 2b) Intermediate symlink directory inside bundle_root (points to another dir inside bundle_root!)
            bundle_2b = root / 'bundle_2b'
            (bundle_2b / 'real_posts').mkdir(parents=True)
            (bundle_2b / 'real_posts/page.md').write_text(md, encoding='utf-8')
            (bundle_2b / 'content').mkdir(parents=True)
            (bundle_2b / 'content/posts').symlink_to(bundle_2b / 'real_posts')
            rel_2b = 'content/posts/page.md'
            req_2b = build_request(root / 'tx_2b', bundle_2b, rel_2b)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.run(req_2b, root / 'tx_2b/semantic-review.json', root / 'tx_2b/cp', 2)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.review_page(DummyPub(), {'path': rel_2b, 'sha256': md_sha}, bundle_2b, root / 'tx_2b/cp', proto)

            # 2c) External symlink inside bundle_root pointing outside bundle_root
            outside_file = root / 'outside.md'
            outside_file.write_text(md, encoding='utf-8')
            bundle_2c = root / 'bundle_2c'
            (bundle_2c / 'content/posts').mkdir(parents=True)
            rel_2c = 'content/posts/ext.md'
            (bundle_2c / rel_2c).symlink_to(outside_file)
            req_2c = build_request(root / 'tx_2c', bundle_2c, rel_2c)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                REVIEW.run(req_2c, root / 'tx_2c/semantic-review.json', root / 'tx_2c/cp', 2)


if __name__ == '__main__':
    unittest.main()
