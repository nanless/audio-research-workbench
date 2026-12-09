#!/usr/bin/env python3
"""blog-review-help 语义文本拒稿与图片拒稿精准修复路由单测。"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts' / 'lib'))

from error_guidance import write_review_help  # noqa: E402


class BlogReviewHelpRoutingTests(unittest.TestCase):
    def _run_help(self, payload, filename='blog-review-failure-2026-12-09.json'):
        with tempfile.TemporaryDirectory(prefix='review-help-routing-') as tmp:
            failure_path = Path(tmp) / filename
            help_path = Path(tmp) / 'blog-review-help-2026-12-09.json'
            failure_path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
            entries = write_review_help(failure_path, help_path)
            saved = json.loads(help_path.read_text(encoding='utf-8'))
            return entries, saved

    def test_daily_semantic_text_rejection_routes_to_signed_corrections_and_display_workflow(self):
        entries, saved = self._run_help({
            'batchDate': '2026-12-09',
            'files': [{
                'path': 'content/posts/2026-12-09-2612.01234.md',
                'sha256': 'a' * 64,
                'stage': 'text',
                'issues': [{
                    'severity': 'error',
                    'type': 'model_content',
                    'description': '正文将基准对比提升幅度写为 3.2%，但原文实验节为 2.3%，且结论方向颠倒。',
                }],
            }],
        })
        self.assertEqual(saved['contract'], 'blog-review-help-v1')
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry['route'], 'semantic-text-correction')
        self.assertIn('--reader-signed-corrections', entry['howToFix'])
        self.assertIn('PD_PUBLISH_DISPLAY_CORRECTIONS_FILE', entry['howToFix'])
        self.assertNotIn('保存本次完整 stdout/stderr', entry['howToFix'])
        joined_cmds = '\n'.join(entry['commands'])
        self.assertIn('npm run batch -- --reader-signed-corrections', joined_cmds)
        self.assertIn('npm run blog:generate -- --date 2026-12-09', joined_cmds)
        self.assertIn('npm run blog:review -- --date 2026-12-09', joined_cmds)
        self.assertEqual(entry['docRef'], 'docs/reader-explicit-retry.md#已签稿的事实修正')

    def test_daily_figure_geometry_rejection_routes_to_authenticated_pdf_full_page_derivation(self):
        entries, _ = self._run_help({
            'batchDate': '2026-12-09',
            'files': [{
                'path': 'content/posts/2026-12-09-2612.05678.md',
                'sha256': 'b' * 64,
                'stage': 'image',
                'issues': [{
                    'severity': 'error',
                    'type': 'model_content',
                    'description': '论文图 2（Figure 3）底部子图被裁切截断，图例文字不完整。',
                }],
            }],
        })
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry['route'], 'figure-pdf-page-derivation')
        self.assertIn('认证 PDF 完整原页派生', entry['howToFix'])
        self.assertIn('PD_PUBLISH_FIGURE_PAGE_VIEW_FILE', entry['howToFix'])
        self.assertNotIn('保存本次完整 stdout/stderr', entry['howToFix'])
        joined_cmds = '\n'.join(entry['commands'])
        self.assertIn('PD_PUBLISH_FIGURE_PAGE_VIEW_FILE=', joined_cmds)
        self.assertIn('npm run blog:generate -- --date 2026-12-09', joined_cmds)
        self.assertIn('npm run blog:review -- --date 2026-12-09', joined_cmds)
        self.assertEqual(entry['docRef'], 'docs/reader-writing.md#公式和图片帮助解释')

    def test_daily_figure_prose_mismatch_routes_to_signed_and_display_correction(self):
        entries, _ = self._run_help({
            'batchDate': '2026-12-09',
            'files': [{
                'path': 'content/posts/2026-12-09-2612.09999.md',
                'sha256': 'c' * 64,
                'stage': 'image',
                'issues': [{
                    'severity': 'error',
                    'type': 'model_content',
                    'description': '图 1 的正文说明把绿色曲线归属为基线模型，与原图图例相反。',
                }],
            }],
        })
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry['route'], 'figure-prose-correction')
        self.assertIn('--reader-signed-corrections', entry['howToFix'])
        self.assertIn('PD_PUBLISH_DISPLAY_CORRECTIONS_FILE', entry['howToFix'])
        self.assertTrue(any('--reader-signed-corrections' in cmd for cmd in entry['commands']))

    def test_conference_rejections_route_to_standard_conference_clis(self):
        entries, _ = self._run_help({
            'files': [
                {
                    'path': 'content/posts/conference-eccv-2026-3459.md',
                    'paperId': 'conference:eccv:2026:conference-paper-id:eccv2026-3459',
                    'sha256': 'd' * 64,
                    'stage': 'image',
                    'issues': [{
                        'severity': 'error',
                        'type': 'model_content',
                        'description': 'Figure 3 上半部分被裁切截断。',
                    }],
                },
                {
                    'path': 'content/posts/conference-eccv-2026-3560.md',
                    'paperId': 'conference:eccv:2026:conference-paper-id:eccv2026-3560',
                    'sha256': 'e' * 64,
                    'stage': 'text',
                    'issues': [{
                        'severity': 'error',
                        'type': 'model_content',
                        'description': '正文把方法组合名称写错。',
                    }],
                },
            ],
        })
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]['route'], 'figure-pdf-page-derivation')
        self.assertIn('npm run conference:figures:bind', '\n'.join(entries[0]['commands']))
        self.assertEqual(entries[1]['route'], 'semantic-text-correction')
        self.assertIn('npm run conference:maintenance:prepare', '\n'.join(entries[1]['commands']))

    def test_existing_specialized_rules_remain_unchanged(self):
        entries, _ = self._run_help({
            'batchDate': '2026-12-09',
            'files': [{
                'path': 'content/posts/2026-12-09-2612.00001.md',
                'sha256': 'f' * 64,
                'issues': [{'severity': 'error', 'description': '表格单元格存在疑似粘连复写'}],
            }],
        })
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['route'], 'reader-table-adhesion')
        self.assertEqual(entries[0]['docRef'], 'docs/reader-writing.md')


if __name__ == '__main__':
    unittest.main()
