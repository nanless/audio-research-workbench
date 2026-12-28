"""Literal display projections bind exact escaped source, never scientific facts."""
import html
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
from publish_common import (escape_technical_notation_asterisks, escape_statistical_significance_stars,
                            escape_literal_source_figure_caption_dollars, sanitize_markdown_for_publish,
                            extract_markdown_tables)
from markdown_hugo_gate import mask_source_bound_literal_asterisks, math_and_emphasis_issues


class PublicationLiteralDisplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixture = json.loads((ROOT / 'tests/fixtures/publication-literal-display-20261023.json').read_text())

    def test_actual_five_kern_paragraphs_exact_idempotent(self):
        raw = self.fixture['kern']['excerpt']
        self.assertEqual(raw.count('**kern'), 5)
        fixed = escape_technical_notation_asterisks(raw)
        self.assertEqual(fixed, raw.replace('**kern', r'\*\*kern'))
        self.assertEqual(escape_technical_notation_asterisks(fixed), fixed)
        rendered = ''.join('<p>' + html.escape(p.replace(r'\*', '*')) + '</p>' for p in fixed.split('\n\n'))
        masked = mask_source_bound_literal_asterisks(rendered, {'body': fixed})
        self.assertNotIn('**', masked)
        self.assertFalse(math_and_emphasis_issues(masked, 'actual', rendered_html=True))

    def test_kern_code_math_yaml_urls_and_real_emphasis_unchanged(self):
        for text in ['`**kern`', '```text\n**kern\n```', r'\(**kern\)', r'\[**kern\]',
                     'https://example.test/**kern', '**kern**', 'a**kern', '**kernx', '***kern',
                     '---\nname: "**kern"\n---\n']:
            with self.subTest(text=text):
                self.assertEqual(escape_technical_notation_asterisks(text), text)

    def test_complete_kern_emphasis_preserved_without_borrowing_later_opener(self):
        for raw in ['这是 **kern 格式**。', '**kern 文件表示法**可用于乐谱。',
                    '这是 **kern 格式\n跨行说明**。', '这是 **kern 的 *斜体* 格式**。']:
            with self.subTest(raw=raw):
                self.assertEqual(escape_technical_notation_asterisks(raw), raw)
        raw = '这是裸 **kern，随后有 **真正加粗**。'
        fixed = escape_technical_notation_asterisks(raw)
        self.assertEqual(fixed, raw.replace('**kern', r'\*\*kern'))
        self.assertEqual(escape_technical_notation_asterisks(fixed), fixed)

    def test_terminal_nested_emphasis_closing_keeps_exact_text(self):
        for raw in ['这是 **kern 的 *斜体***。', '**kern 的 *斜体***。',
                    '这是 **kern 格式\n以及 *斜体***。']:
            with self.subTest(raw=raw):
                self.assertEqual(escape_technical_notation_asterisks(raw), raw)
                self.assertEqual(escape_technical_notation_asterisks(
                    escape_technical_notation_asterisks(raw)), raw)
                self.assertEqual(sanitize_markdown_for_publish(raw), raw)
                self.assertEqual(sanitize_markdown_for_publish(sanitize_markdown_for_publish(raw)), raw)

    def test_terminal_emphasis_does_not_borrow_or_cross_paragraph(self):
        for raw in ['这是裸 **kern，随后有 **真正的 *斜体***。',
                    '这是 **kern 的\n\n*斜体***。', '这是 **kern 的 *未闭合。',
                    '这是 **kern 的 *斜体*。']:
            with self.subTest(raw=raw):
                expected = raw.replace('**kern', r'\*\*kern')
                self.assertEqual(escape_technical_notation_asterisks(raw), expected)
                self.assertEqual(escape_technical_notation_asterisks(expected), expected)

    def test_hugo_goldmark_terminal_emphasis_has_actual_strong_em(self):
        hugo = shutil.which('hugo')
        if not hugo:
            if os.environ.get('REQUIRE_HUGO_INTEGRATION_TESTS') == '1' or os.environ.get('PD_REQUIRE_HUGO_TESTS') == '1':
                self.fail('real Hugo is required')
            self.skipTest('real Hugo is unavailable')
        raw = '这是 **kern 的 *斜体***。'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'content').mkdir()
            (root / 'layouts/_default').mkdir(parents=True)
            (root / 'hugo.toml').write_text('baseURL = "https://example.test/"\n', encoding='utf-8')
            (root / 'layouts/_default/single.html').write_text('{{ .Content }}', encoding='utf-8')
            for name, body in [('before', raw), ('after', sanitize_markdown_for_publish(raw))]:
                (root / f'content/{name}.md').write_text('---\ntitle: "Local emphasis fixture"\n---\n\n' + body, encoding='utf-8')
            completed = subprocess.run([hugo, '--source', str(root), '--destination', str(root / 'public'),
                                        '--cacheDir', str(root / 'cache'), '--quiet'],
                                       capture_output=True, text=True, timeout=30)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            expected = '<p>这是 <strong>kern 的 <em>斜体</em></strong>。</p>'
            for name in ['before', 'after']:
                self.assertEqual((root / f'public/{name}/index.html').read_text(encoding='utf-8').strip(), expected)

    def test_actual_three_ci_cells_exact_values_and_idempotence(self):
        raw = self.fixture['ci']['excerpt']
        fixed = escape_statistical_significance_stars(raw)
        self.assertEqual(fixed, raw.replace('***', r'\*\*\*'))
        self.assertEqual(escape_statistical_significance_stars(fixed), fixed)
        cells = [r[1] for r in extract_markdown_tables(fixed)[0]['rows']]
        rendered = '<table><tbody>' + ''.join('<tr><td>' + c.replace(r'\*', '*') + '</td></tr>' for c in cells) + '</tbody></table>'
        self.assertNotIn('**', mask_source_bound_literal_asterisks(rendered, {'body': fixed}))
        pm_raw = '| Model | Female F1 |\n| --- | --- |\n| WavLM | 83.12 ± 9.36 *** |\n| RF | 61.16% ± 3.39% ** |\n'
        pm_fixed = escape_statistical_significance_stars(pm_raw)
        self.assertEqual(
            pm_fixed,
            '| Model | Female F1 |\n| --- | --- |\n| WavLM | 83.12 ± 9.36 \\*\\*\\* |\n| RF | 61.16% ± 3.39% \\*\\* |\n',
        )
        self.assertEqual(escape_statistical_significance_stars(pm_fixed), pm_fixed)
        pm_html = '<table><tbody><tr><td>WavLM</td><td>83.12 ± 9.36 ***</td></tr><tr><td>RF</td><td>61.16% ± 3.39% **</td></tr></tbody></table>'
        self.assertNotIn('**', mask_source_bound_literal_asterisks(pm_html, {'body': pm_fixed}))

    def test_ci_only_complete_real_table_cells(self):
        for text in ['| a | 72.3% [67.2, 77.1]% *** |',
                     '| a | 83.12 ± 9.36 *** |',
                     '| A | B |\n| --- | --- |\n| a | 72.3% [67.2, 77.1]% **** |',
                     '| A | B |\n| --- | --- |\n| a | 83.12 ± 9.36 **** |',
                     '| A | B |\n| --- | --- |\n| a | **bold** |',
                     '| A | B |\n| --- | --- |\n| a | 72.3% [67.2, 77.1] *** |',
                     '```text\n' + self.fixture['ci']['excerpt'] + '\n```']:
            with self.subTest(text=text):
                self.assertEqual(escape_statistical_significance_stars(text), text)

    def test_actual_caption_optional_single_colon_preserves_all_other_bytes(self):
        raw = self.fixture['caption']['excerpt']
        fixed = escape_literal_source_figure_caption_dollars(raw)
        self.assertEqual(raw.count('$'), 3)
        self.assertEqual(fixed, raw.replace('$', r'\$'))
        self.assertEqual(escape_literal_source_figure_caption_dollars(fixed), fixed)
        for wrong in [raw.replace('Fig. 3:：“', 'Fig. 3::：“'), raw.replace('Fig. 3:：“', 'Fig. 8:：“')]:
            # A rejected first pair cannot borrow the later Figure 5 pair.
            actual = escape_literal_source_figure_caption_dollars(wrong)
            self.assertIn('at k=$10', actual.split('*论文图 5。')[0])

    def test_html_kern_requires_source_complete_visible_plain_exact_paragraph(self):
        source = r'重建为 \*\*kern 的完整小节。'
        good = '<p>重建为 **kern 的完整小节。</p>'
        self.assertNotIn('**', mask_source_bound_literal_asterisks(good, {'body': source}))
        for body, rendered in [(source.replace('\\', ''), good), (source, good.replace('完整', '错误')),
                               (source, good + good), (source, '<div hidden>' + good + '</div>'),
                               (source, '<svg>' + good + '</svg>'), (source, '<math>' + good + '</math>'),
                               (source, good.replace('<p>', '<p title="x">')),
                               (source, good.replace('**kern', '<span>**kern</span>')),
                               (source, good.replace('**kern', '**kern<!--x-->')),
                               ('```\n' + source + '\n```', good), ('`' + source + '`', good),
                               (source, good.replace('</p>', '<br/></p>'))]:
            with self.subTest(body=body, rendered=rendered):
                self.assertIn('**', mask_source_bound_literal_asterisks(rendered, {'body': body}))

    def test_html_ci_requires_exact_escaped_cell_real_table_and_count(self):
        source = escape_statistical_significance_stars(self.fixture['ci']['excerpt'])
        cell = '72.3% [67.2, 77.1]% ***'
        good = '<table><tr><td>' + cell + '</td></tr></table>'
        self.assertNotIn('**', mask_source_bound_literal_asterisks(good, {'body': source}))
        for body, rendered in [(source.replace('\\', ''), good), (source, good.replace('72.3', '72.4')),
                               (source, good + good), (source, '<p>' + cell + '</p>'),
                               (source, '<td>' + cell + '</td>'), (source, '<tr><td>' + cell + '</td></tr>'),
                               (source, good.replace('<td>', '<td hidden>')),
                               (source, good.replace('***', '<span>***</span>')),
                               (source, good.replace('***', '***<!--x-->'))]:
            with self.subTest(body=body, rendered=rendered):
                self.assertIn('**', mask_source_bound_literal_asterisks(rendered, {'body': body}))

    def test_html_escaped_parenthetical_footnote_requires_exact_source_cell(self):
        source = '| Architecture | Evidence |\n| --- | --- |\n| Architecture(\\*\\*) A1 | note |'
        good = ('<table><tr><td>Architecture(**) A1</td><td>note</td></tr></table>')
        masked = mask_source_bound_literal_asterisks(good, {'body': source})
        self.assertNotIn('**', masked)
        self.assertFalse(math_and_emphasis_issues(masked, 'actual', rendered_html=True))
        for body, rendered in [
            (source.replace('\\', ''), good),
            (source, good.replace('A1', 'A2')),
            (source, good + good),
            (source, '<p>Architecture(**) A1</p>'),
            (source, good.replace('(**)', '(** other)')),
            (source.replace(r'(\*\*)', r'(\*\*) **bold**'), good),
            (source, good.replace('<td>Architecture(**) A1</td>', '<td>Architecture(**) A1<!--x--></td>')),
        ]:
            with self.subTest(body=body, rendered=rendered):
                self.assertIn('**', mask_source_bound_literal_asterisks(rendered, {'body': body}))

    def test_html_escaped_parenthetical_footnote_in_table_header_is_source_bound(self):
        source = '| Architecture(\\*\\*) A1 | note |\n| --- | --- |\n| x | y |'
        good = ('<table><thead><tr><th>Architecture(**) A1</th><th>note</th></tr></thead>'
                '<tbody><tr><td>x</td><td>y</td></tr></tbody></table>')
        masked = mask_source_bound_literal_asterisks(good, {'body': source})
        self.assertNotIn('**', masked)
        self.assertFalse(math_and_emphasis_issues(masked, 'actual', rendered_html=True))
        for body, rendered in [
            (source.replace('\\', ''), good),
            (source, good.replace('A1', 'A2')),
            (source, good + good),
            (source, '<p>Architecture(**) A1</p>'),
            (source, good.replace('(**)', '(** other)')),
            (source, good.replace('<th>Architecture(**) A1</th>', '<th>Architecture(**) A1<!--x--></th>')),
        ]:
            with self.subTest(body=body, rendered=rendered):
                self.assertIn('**', mask_source_bound_literal_asterisks(rendered, {'body': body}))

    def test_unknown_and_unclosed_emphasis_still_rejected(self):
        body = r'重建为 \*\*kern 的完整小节。'
        rendered = '<p>重建为 **kern 的完整小节。</p><p>**坏的加粗</p>'
        masked = mask_source_bound_literal_asterisks(rendered, {'body': body})
        self.assertIn('**坏', masked)
        self.assertTrue(math_and_emphasis_issues(masked, 'bad', rendered_html=True))
        self.assertIn('**other', mask_source_bound_literal_asterisks('<p>**other</p>', {'body': r'\*\*other'}))

    def test_multiple_bare_kern_tokens_in_same_paragraph_do_not_pair_into_broken_bold(self):
        # Item 9 (ISMIR 2026 ismir2026-60 / ismir2026-72 / conference-ismir-2026.md):
        # 同一段出现多个紧贴中文标点的 **kern 时，后一个 **kern 的开头不得与前一个配成假粗体对；
        # 真实加粗（**kernel** / **kern** / **kern 格式**）保持不变，且 sanitize_markdown_for_publish 严格幂等。
        from markdown_hugo_gate import validate_markdown_format_gate
        from publish_common import sanitize_markdown_for_publish

        cases = [
            '识别沿卷积或 Transformer 编码器-解码器直接生成线性化 MusicXML（Linearized MusicXML, LMX）或 **kern 符号序列，**kern 预测经 music21 转为 MusicXML，LMX 增 30 个词而 **kern 增 2,298 个词。',
            '合成侧 LMXE 保留 13,240 张，**kern 保留 12,505 张，ABC 保留 10,434 张。扫描侧 LMXE 保留 11,304 张，**kern 保留 10,691 张，ABC 保留 8,850 张。**kern 约损失 5%。',
        ]
        for raw in cases:
            with self.subTest(raw=raw[:32]):
                once = sanitize_markdown_for_publish(raw)
                twice = sanitize_markdown_for_publish(once)
                self.assertEqual(once, twice)
                self.assertNotIn('**kern', once)
                self.assertEqual(once.count(r'\*\*kern'), raw.count('**kern'))
                self.assertEqual(validate_markdown_format_gate('kern-test.md', {'title': 't', 'date': '2026-12-15'}, once), [])

        # 反例：真实加粗 **kernel**、**kern** 与 **kern 格式** 不得被破坏
        for real_bold in ['这是 **kernel** 说明。', '这是 **kern** 说明。', '这是 **kern 格式**。']:
            with self.subTest(real_bold=real_bold):
                self.assertEqual(escape_technical_notation_asterisks(real_bold), real_bold)

        # 会议汇总摘要（paper_reader_presentation.resolve_reader_decision_display）也必须同步转义 **kern
        import types
        import paper_reader_presentation as prp
        raw_summary = '**核心思路：** 输出 LMX 或 **kern 符号序列，**kern 预测转为 MusicXML。'
        fake_pub = types.SimpleNamespace(
            render_verified_reader_resources=lambda resources, paper=None: '',
            render_verified_reader_scoring_notes=lambda paper, parsed=None: '',
            _validated_detailed_core_summary=lambda paper, parsed, source_text=None: raw_summary,
        )
        decision = prp.resolve_reader_decision_display(
            fake_pub, {}, plan={}, resources=[], parsed={}, source_text=None
        )
        self.assertNotIn('**kern', decision['summary'])
        self.assertEqual(decision['summary'].count(r'\*\*kern'), 2)
        self.assertEqual(sanitize_markdown_for_publish(decision['summary']), decision['summary'])

    def test_rendered_html_gate_exempts_literal_humdrum_kern_across_rich_html_while_rejecting_stray_bold(self):
        from markdown_hugo_gate import validate_hugo_rendered_html_gate

        rich_html_body = (
            '<p><strong>核心思路与方法架构：</strong>映射为 **kern 词元序列，'
            '含 <code>&lt;COC&gt;</code> 与 <code>&lt;COR&gt;</code>。</p>'
            '<p><img alt="原论文 Figure 1：One measure encoded in **kern and ABC" '
            'src="https://example.test/fig-1.png" /></p>'
            '<ul><li><strong>训练与评测数据</strong>：词表为 3,718 个 **kern 符号加 '
            '<code>&lt;COC&gt;</code>。</li></ul>'
            '<table><thead><tr><th>Fold</th><th>**kern SER</th><th>**kern CER</th></tr></thead>'
            '<tbody><tr><td>1</td><td>**kern</td><td>50.85%</td></tr></tbody></table>'
            '<p>LMX 或 **kern 符号序列，**kern 预测转为 MusicXML，且 **kern 轨道更稀疏。</p>'
        )
        source_md = (
            '**核心思路与方法架构：** 映射为 \\*\\*kern 词元序列，含 `<COC>` 与 `<COR>`。\n\n'
            '![原论文 Figure 1：One measure encoded in \\*\\*kern and ABC](https://example.test/fig-1.png)\n\n'
            '- **训练与评测数据**：词表为 3,718 个 \\*\\*kern 符号加 `<COC>`。\n\n'
            '| Fold | \\*\\*kern SER | \\*\\*kern CER |\n'
            '| --- | --- | --- |\n'
            '| 1 | \\*\\*kern | 50.85% |\n\n'
            'LMX 或 \\*\\*kern 符号序列，\\*\\*kern 预测转为 MusicXML，且 \\*\\*kern 轨道更稀疏。\n'
        )
        with tempfile.TemporaryDirectory(prefix='pd-kern-gate-') as tmp:
            out_dir = Path(tmp)
            page_dir = out_dir / 'posts' / 'kern-rich-html'
            page_dir.mkdir(parents=True)
            (page_dir / 'index.html').write_text(
                f'<html><head><title>Kern Rich HTML</title></head>'
                f'<body><div class="post-content">{rich_html_body}</div></body></html>',
                encoding='utf-8',
            )
            artifact = {
                'path': '/tmp/kern-rich-html.md',
                'frontmatter': {
                    'title': 'Kern Rich HTML',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': source_md,
            }
            self.assertEqual(validate_hugo_rendered_html_gate(out_dir, [artifact]), [])

            # 反例：真实残留 **foo、未配对 **、**kern**、***kern、**kernel、a**kern 均须继续拦截
            for bad_label, bad_snippet in (
                ('stray-foo', '<p>残留 **foo 标记</p>'),
                ('unpaired-bold', '<p>前面 **未闭合加粗</p>'),
                ('unrendered-kern-bold', '<p>未渲染的 **kern** 粗体</p>'),
                ('triple-star-kern', '<p>异常 ***kern 标记</p>'),
                ('kern-prefix-word', '<p>未闭合 **kernel 词</p>'),
                ('glued-prefix-kern', '<p>粘连 a**kern 词</p>'),
            ):
                with self.subTest(bad_label=bad_label):
                    (page_dir / 'index.html').write_text(
                        f'<html><head><title>Kern Rich HTML</title></head>'
                        f'<body><div class="post-content">{rich_html_body}{bad_snippet}</div></body></html>',
                        encoding='utf-8',
                    )
                    issues = validate_hugo_rendered_html_gate(out_dir, [artifact])
                    self.assertTrue(
                        any('残留 Markdown 加粗标记' in item or '未配对' in item for item in issues),
                        (bad_label, issues),
                    )

        # 反例：Markdown 原文（rendered_html=False）中未转义的裸 **kern 仍必须被拦截
        raw_md_issues = math_and_emphasis_issues('输出为 **kern 序列。', 'raw.md', rendered_html=False)
        self.assertTrue(any('未配对' in item for item in raw_md_issues), raw_md_issues)

    def test_humdrum_cdata_and_narrow_spine_tokens_escaped_and_exempted_while_generic_words_stay_strict(self):
        from markdown_hugo_gate import validate_hugo_rendered_html_gate, validate_markdown_format_gate
        from publish_common import sanitize_markdown_for_publish

        # 正例（acmmm2026-3835653）：同段出现 **kern 与 **cdata（含已转义 **kern 配未转义 **cdata，
        # 以及两个裸脊柱名紧邻标点出现时均不得互配为假粗体），且完全幂等。
        raw_both = '第三步合并旋律与和弦事件并按时间切片生成 **kern 与 **cdata 双列，另附 **recip、**dynam 与 **mxhm。'
        raw_mixed = r'第三步合并旋律与和弦事件并按时间切片生成 \*\*kern 与 **cdata 双列，无新事件列以点号占位。'
        raw_punct = '同步生成 **kern、**cdata 与 **ekern 双脊柱输出。'
        for raw, expected_tokens in (
            (raw_both, ('kern', 'cdata', 'recip', 'dynam', 'mxhm')),
            (raw_mixed, ('kern', 'cdata')),
            (raw_punct, ('kern', 'cdata', 'ekern')),
        ):
            with self.subTest(raw=raw[:28]):
                once = sanitize_markdown_for_publish(raw)
                twice = sanitize_markdown_for_publish(once)
                self.assertEqual(once, twice)
                for tok in expected_tokens:
                    self.assertNotIn(f'**{tok}', once)
                    self.assertIn(rf'\*\*{tok}', once)
                self.assertEqual(
                    validate_markdown_format_gate('cdata-test.md', {'title': 't', 'date': '2026-12-15'}, once),
                    [],
                )

        # 正例：纯文本段落经 mask_source_bound_literal_asterisks 逐段绑定豁免
        escaped_p = r'第三步合并旋律与和弦事件并按时间切片生成 \*\*kern 与 \*\*cdata 双列。'
        rendered_p = '<p>第三步合并旋律与和弦事件并按时间切片生成 **kern 与 **cdata 双列。</p>'
        self.assertNotIn('**', mask_source_bound_literal_asterisks(rendered_p, {'body': escaped_p}))

        # 正例：富 HTML（<strong>/<code>/<li>/<th>/<td>/img alt）渲染后的 **cdata 与 **kern 均通过 Hugo HTML 门禁
        rich_html = (
            '<p><strong>核心思路：</strong>经四步转换生成 **kern 与 **cdata 双列，'
            '以 <code>.</code> 占位。</p>'
            '<p><img alt="原论文 Figure 2：Joint **kern and **cdata representation" '
            'src="https://example.test/fig-2.png" /></p>'
            '<ul><li><strong>训练数据</strong>：输出 **kern 与 **cdata 脊柱。</li></ul>'
            '<table><thead><tr><th>Spine</th><th>**kern SER</th><th>**cdata SER</th></tr></thead>'
            '<tbody><tr><td>Word</td><td>38.62</td><td>22.28</td></tr></tbody></table>'
        )
        source_md = (
            '**核心思路：** 经四步转换生成 \\*\\*kern 与 \\*\\*cdata 双列，以 `.` 占位。\n\n'
            '![原论文 Figure 2：Joint \\*\\*kern and \\*\\*cdata representation](https://example.test/fig-2.png)\n\n'
            '- **训练数据**：输出 \\*\\*kern 与 \\*\\*cdata 脊柱。\n\n'
            '| Spine | \\*\\*kern SER | \\*\\*cdata SER |\n'
            '| --- | --- | --- |\n'
            '| Word | 38.62 | 22.28 |\n'
        )
        with tempfile.TemporaryDirectory(prefix='pd-cdata-gate-') as tmp:
            out_dir = Path(tmp)
            page_dir = out_dir / 'posts' / 'cdata-rich-html'
            page_dir.mkdir(parents=True)
            (page_dir / 'index.html').write_text(
                f'<html><head><title>Cdata Rich HTML</title></head>'
                f'<body><div class="post-content">{rich_html}</div></body></html>',
                encoding='utf-8',
            )
            artifact = {
                'path': '/tmp/cdata-rich-html.md',
                'frontmatter': {
                    'title': 'Cdata Rich HTML',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': source_md,
            }
            self.assertEqual(validate_hugo_rendered_html_gate(out_dir, [artifact]), [])

            # 反例：常见英文/音频词（**text/**pitch/**midi/**harm/**foo）与畸形 **cdata 均须严格拦截
            for bad_label, bad_snippet in (
                ('generic-text', '<p>未闭合 **text 段落</p>'),
                ('generic-pitch', '<p>未闭合 **pitch 曲线</p>'),
                ('generic-midi', '<p>未闭合 **midi 音符</p>'),
                ('generic-harm', '<p>未闭合 **harm 词</p>'),
                ('stray-foo', '<p>残留 **foo 标记</p>'),
                ('unrendered-cdata-bold', '<p>未渲染的 **cdata** 粗体</p>'),
                ('triple-star-cdata', '<p>异常 ***cdata 标记</p>'),
                ('cdata-prefix-word', '<p>未闭合 **cdatax 词</p>'),
                ('glued-prefix-cdata', '<p>粘连 a**cdata 词</p>'),
            ):
                with self.subTest(bad_label=bad_label):
                    (page_dir / 'index.html').write_text(
                        f'<html><head><title>Cdata Rich HTML</title></head>'
                        f'<body><div class="post-content">{rich_html}{bad_snippet}</div></body></html>',
                        encoding='utf-8',
                    )
                    issues = validate_hugo_rendered_html_gate(out_dir, [artifact])
                    self.assertTrue(
                        any('残留 Markdown 加粗标记' in item or '未配对' in item for item in issues),
                        (bad_label, issues),
                    )

        # 反例：真实加粗、代码、公式、URL、YAML frontmatter 与非白名单词元在 sanitizer 中保持原样
        for unchanged in (
            '这是 **cdata** 说明。',
            '这是 **cdata 格式**。',
            '`**cdata`',
            '```text\n**cdata\n```',
            r'\(**cdata\)',
            'https://example.test/**cdata',
            '---\nname: "**cdata"\n---\n',
            'a**cdata',
            '**cdatax',
            '***cdata',
            '这是未闭合 **text 示例。',
            '这是未闭合 **pitch 示例。',
            '这是未闭合 **midi 示例。',
            '这是未闭合 **foo 示例。',
        ):
            with self.subTest(unchanged=unchanged):
                self.assertEqual(escape_technical_notation_asterisks(unchanged), unchanged)

        # 反例：Markdown 原文（rendered_html=False）中未转义的裸 **cdata 仍必须被门禁拦截
        raw_cdata_issues = math_and_emphasis_issues('生成 **cdata 双列。', 'raw.md', rendered_html=False)
        self.assertTrue(any('未配对' in item for item in raw_cdata_issues), raw_cdata_issues)


if __name__ == '__main__':
    unittest.main()
