import hashlib
import importlib.util
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Round3ReviewParallelismTests(unittest.TestCase):
    def test_daily_single_paper_runs_text_and_image_review_concurrently(self):
        blog = _load_module('publish_to_blog_r3', SCRIPTS_DIR / 'publish-to-blog.py')
        with tempfile.TemporaryDirectory() as tmpdir:
            date_str = '2026-12-13'
            slug = 'test-paper'
            page = Path(tmpdir) / f'{date_str}-{slug}.md'
            content = (
                '---\ntitle: "Test Paper"\ndate: 2026-12-13\n---\n\n'
                '## 导读\n\n![图 1](https://example.test/fig1.png)\n'
            )
            page.write_text(content, encoding='utf-8')
            sha = blog._sha256_file(str(page))

            barrier = threading.Barrier(2, timeout=3.0)
            overlap_ok = []

            def fake_text_review(text, title, **kwargs):
                barrier.wait()
                overlap_ok.append('text')
                return True, [], text

            def fake_image_review(text, title, passed_image_registry=None, **kwargs):
                barrier.wait()
                overlap_ok.append('image')
                if isinstance(passed_image_registry, dict):
                    passed_image_registry['https://example.test/fig1.png'] = 'sha-clean'
                return True, []

            paper = {'title': 'Test Paper', 'arxivId': '2612.00001'}
            expected_path = os.path.realpath(str(page))
            with mock.patch.object(blog, 'review_and_fix_post', return_value=(False, [])), \
                 mock.patch.object(blog, 'llm_review_post', side_effect=fake_text_review), \
                 mock.patch.object(blog, 'multimodal_review_images', new=fake_image_review):
                res = blog._review_single_paper((
                    '2612.00001',
                    slug,
                    date_str,
                    'Test Paper',
                    False,
                    tmpdir,
                    paper,
                    {'sha256': sha, 'path': expected_path, 'content': content},
                ))
            self.assertEqual(sorted(overlap_ok), ['image', 'text'], 'text and image review must execute concurrently')
            self.assertEqual(res[3], 0, 'blocking_count must be 0')
            self.assertEqual(res[9], {'https://example.test/fig1.png': 'sha-clean'})

    def test_historical_review_page_runs_text_and_image_review_concurrently(self):
        hist = _load_module('historical_direct_review_r3', SCRIPTS_DIR / 'historical-direct-review.py')
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir) / 'repo'
            cp_root = Path(tmpdir) / 'cp'
            cp_root.mkdir(parents=True, exist_ok=True)
            post = repo / 'content' / 'posts' / '2026-12-13-test.md'
            post.parent.mkdir(parents=True, exist_ok=True)
            content = (
                '---\n'
                'title: "Hist Paper"\n'
                'date: 2026-12-13\n'
                'tags: ["语音识别"]\n'
                '---\n\n'
                '## 导读\n\n正文内容。\n\n![图 1](https://example.test/h1.png)\n'
            )
            post.write_text(content, encoding='utf-8')
            sha = hashlib.sha256(post.read_bytes()).hexdigest()

            barrier = threading.Barrier(2, timeout=3.0)
            overlap_ok = []

            class FakeBlogModule:
                def get_blog_review_chunk_chars(self): return 20000
                def split_review_content(self, text, limit): return [text]
                def review_chunk_contexts(self, chunks): return ['']
                def parse_markdown_images(self, text): return [{'alt': '图 1', 'url': 'https://example.test/h1.png'}]
                def _llm_review_post_chunk(self, chunk, title, **kwargs):
                    barrier.wait()
                    overlap_ok.append('text')
                    return True, [], chunk
                def multimodal_review_images(self, text, title, **kwargs):
                    barrier.wait()
                    overlap_ok.append('image')
                    return True, []

            result = hist.review_page(
                FakeBlogModule(),
                {'path': 'content/posts/2026-12-13-test.md', 'sha256': sha, 'kind': 'paper'},
                repo,
                cp_root,
                'proto-v1',
            )
            self.assertEqual(sorted(overlap_ok), ['image', 'text'], 'historical text and image review must execute concurrently')
            self.assertTrue(result['passed'])


if __name__ == '__main__':
    unittest.main()
