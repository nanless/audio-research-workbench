import contextvars
import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import aggregate_page_renderer
import blog_git_publication
import git_publication_primitives
import markdown_hugo_gate
import paper_page_skeleton
import publication_review_engine
import publish_common


class Round5SharedCoresTests(unittest.TestCase):
    def test_git_publication_primitives_loads_shared_portal_aliases_and_preserves_daily_blog_git_publication(self):
        # Daily blog_git_publication.py exports must stay intact
        self.assertTrue(callable(getattr(blog_git_publication, 'validate_git_publish_branch', None)))
        self.assertTrue(callable(getattr(blog_git_publication, 'restore_git_publish_state', None)))

        cfg = json.loads((REPO_ROOT / 'config' / 'portal-remote-aliases.json').read_text(encoding='utf-8'))
        self.assertEqual(list(git_publication_primitives.PORTAL_REPO_RENAME_PAIR), cfg['renamePair'])

        https_aliases = git_publication_primitives.portal_rename_remote_url_aliases(
            'https://github.com/nanless/audio-paper-digest-blog.git'
        )
        self.assertIn('https://github.com/nanless/audio-research-portal.git', https_aliases)
        scp_aliases = git_publication_primitives.portal_rename_remote_url_aliases(
            'git@github.com:nanless/audio-research-portal.git'
        )
        self.assertIn('git@github.com:nanless/audio-paper-digest-blog.git', scp_aliases)

        self.assertEqual(
            git_publication_primitives.parse_canonical_github_slug('https://github.com/nanless/audio-research-portal.git'),
            'nanless/audio-research-portal',
        )
        self.assertEqual(
            git_publication_primitives.parse_canonical_github_slug('git@github.com:nanless/audio-research-portal'),
            'nanless/audio-research-portal',
        )
        self.assertIsNone(git_publication_primitives.parse_canonical_github_slug('https://evil.example.com/a/b.git'))

    def test_paper_page_skeleton_emits_rubric_version_and_sanitizes_katex_safely(self):
        lines = paper_page_skeleton.render_scoring_rubric_frontmatter_lines(
            {
                'scoringContract': 'scoring-audit-v2',
                'scoringSchemaFingerprint': 'a' * 64,
                'rubricVersion': 'type-aware-v2',
            },
            {'scoringRubricVersion': 'type-aware-v2'},
        )
        self.assertEqual(lines, [
            'paper_digest_scoring_contract: "scoring-audit-v2"',
            f'paper_digest_scoring_schema_fingerprint: "{"a" * 64}"',
            'paper_digest_scoring_rubric_version: "type-aware-v2"',
        ])

        md = '---\ntitle: "\\\\upphi"\n---\n\n正文公式 \\(\\upphi + \\sg(x)\\)，** 重点 **。'
        out = paper_page_skeleton.sanitize_rendered_body_for_publish(md, publish_common)
        self.assertIn('title: "\\\\upphi"', out)
        self.assertIn('\\(\\phi + \\operatorname{sg}(x)\\)', out)
        self.assertIn('**重点**', out)

    def test_aggregate_page_renderer_unifies_code_and_reproduction_badges_and_tiers(self):
        self.assertEqual(
            aggregate_page_renderer.resolve_resource_badges(has_code=False, has_reproduction=True, has_demo=True),
            ['开源代码', 'Demo'],
        )
        self.assertEqual(aggregate_page_renderer.classify_score_tier(8.7), '重点精读')
        self.assertEqual(aggregate_page_renderer.classify_score_tier(7.8), '推荐阅读')
        self.assertEqual(aggregate_page_renderer.classify_score_tier(6.9), '选读参考')
        self.assertEqual(aggregate_page_renderer.classify_score_tier(5.5), '快速浏览')
        self.assertEqual(aggregate_page_renderer.classify_score_tier(True), '待核验')
        self.assertEqual(aggregate_page_renderer.classify_score_tier(float('nan')), '待核验')
        row = aggregate_page_renderer.format_aggregate_spotlight_row(
            1, 'Paper | A', '/posts/a/', 8.6, primary_method='扩散模型', has_reproduction=True
        )
        self.assertIn('🥇', row)
        self.assertIn('Paper \\| A', row)
        self.assertIn('8.60（重点精读）', row)
        self.assertIn('开源代码', row)
        bool_row = aggregate_page_renderer.format_aggregate_spotlight_row(2, 'B', '/posts/b/', True)
        self.assertIn('—（待核验）', bool_row)

    def test_publication_review_engine_retries_transient_ssl_and_preserves_order_and_contextvars(self):
        calls = {'n': 0}

        def flaky():
            calls['n'] += 1
            if calls['n'] == 1:
                raise RuntimeError('<urlopen error [SSL: UNEXPECTED_EOF_WHILE_READING]>')
            return 'ok'

        slept = []
        result = publication_review_engine.run_with_transient_network_retry(
            flaky,
            retry_exc_types=(RuntimeError,),
            delays=(15, 45),
            sleep_fn=slept.append,
        )
        self.assertEqual(result, 'ok')
        self.assertEqual(slept, [15])

        # Non-transient error must NOT retry
        with self.assertRaises(ValueError):
            publication_review_engine.run_with_transient_network_retry(
                lambda: (_ for _ in ()).throw(ValueError('fatal')),
                retry_exc_types=(ValueError,),
                delays=(15,),
                sleep_fn=slept.append,
            )

        # Two-phase order: non-aggregate runs before aggregate, ContextVar propagates, original order restored
        var = contextvars.ContextVar('r5_test_var', default='unset')
        token = var.set('inherited-scope')
        seen_order = []
        try:
            items = [
                {'name': 'agg', 'agg': True},
                {'name': 'p1', 'agg': False},
                {'name': 'p2', 'agg': False},
            ]

            def review_one(item):
                seen_order.append(item['name'])
                return {'name': item['name'], 'ctx': var.get()}

            out = publication_review_engine.run_two_phase_review(
                items,
                lambda item: item['agg'],
                review_one,
                workers=2,
            )
        finally:
            var.reset(token)

        self.assertEqual([r['name'] for r in out], ['agg', 'p1', 'p2'])
        self.assertTrue(all(r['ctx'] == 'inherited-scope' for r in out))
        self.assertEqual(seen_order[-1], 'agg')

        # Executor length mismatch MUST raise configured error_cls (both short and extra)
        class CustomReviewError(RuntimeError):
            pass

        with self.assertRaises(CustomReviewError):
            publication_review_engine.run_two_phase_review(
                items,
                lambda item: item['agg'],
                lambda item: item,
                executor_fn=lambda batch, fn, workers: [],
                error_cls=CustomReviewError,
            )
        with self.assertRaises(CustomReviewError):
            publication_review_engine.run_two_phase_review(
                items,
                lambda item: item['agg'],
                lambda item: item,
                executor_fn=lambda batch, fn, workers: [fn(x) for x in batch] + [{'extra': True}],
                error_cls=CustomReviewError,
            )

        # Read-only SHA guard detects mutation
        with tempfile.TemporaryDirectory() as tmpdir:
            f = Path(tmpdir) / 'page.md'
            f.write_text('hello', encoding='utf-8')
            import hashlib
            digest = hashlib.sha256(b'hello').hexdigest()
            self.assertTrue(publication_review_engine.verify_readonly_file_hashes({f: digest}))
            f.write_text('mutated', encoding='utf-8')
            with self.assertRaises(RuntimeError):
                publication_review_engine.verify_readonly_file_hashes({f: digest})

    def test_markdown_hugo_gate_validate_markdown_batch(self):
        results = markdown_hugo_gate.validate_markdown_batch([
            {'path': 'content/posts/good.md', 'content': '---\ntitle: "Good"\n---\n\n正文 \\(a+b\\)。\n'},
            {'path': 'content/posts/bad.md', 'content': '---\ntitle: "Bad"\n---\n\n正文 $a+b$ 裸公式。\n'},
        ])
        self.assertEqual(len(results), 2)
        self.assertEqual(results[0]['issues'], [])
        self.assertTrue(len(results[1]['issues']) > 0)


if __name__ == '__main__':
    unittest.main()
