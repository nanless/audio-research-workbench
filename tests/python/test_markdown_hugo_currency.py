import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from markdown_hugo_gate import (
    format_gate_is_current_api_reader,
    markdown_table_count,
    mask_rendered_symbolic_table_cells,
    math_and_emphasis_issues,
    validate_hugo_rendered_html_gate,
)
from publish_common import (
    PublishDataValidationError,
    escape_residual_prose_dollars,
    fix_latex_delimiters,
    publish_table_currency_spans,
    sanitize_markdown_for_publish,
)


class MarkdownCurrencyGateTest(unittest.TestCase):
    def test_summary_cjk_latin_spacing_is_display_only(self):
        from publish_common import normalize_cjk_latin_spacing
        # 中文与技术词连写补空格；正常英文与已有空格不重复。
        self.assertEqual(normalize_cjk_latin_spacing('论文Figure 3展示了方法'),
                         '论文 Figure 3 展示了方法')
        self.assertEqual(normalize_cjk_latin_spacing('纯英文 Figure 3 正常'), '纯英文 Figure 3 正常')
        # 表格行与代码段保持原样。
        self.assertEqual(normalize_cjk_latin_spacing('| 论文Figure | 表格 |'), '| 论文Figure | 表格 |')
        self.assertEqual(normalize_cjk_latin_spacing('`论文Figure` 代码'), '`论文Figure` 代码')

    def test_author_affiliation_display_cleanup_is_narrow(self):
        from publish_common import clean_author_affiliation_display
        self.assertEqual(clean_author_affiliation_display('Sony Group Corporation[4pt] Project page:'),
                         'Sony Group Corporation')
        # 正常机构与含普通方括号的机构保持原样。
        self.assertEqual(clean_author_affiliation_display('The University of Texas at Dallas'),
                         'The University of Texas at Dallas')
        self.assertEqual(clean_author_affiliation_display('Institute [AI] Lab'), 'Institute [AI] Lab')
        self.assertEqual(clean_author_affiliation_display('Meta {FAIR}'), 'Meta {FAIR}')

    def test_bare_markup_angles_are_escaped_only_in_prose(self):
        from publish_common import escape_bare_markup_angles
        # 正文伪标签（含跨行吞正文的 <t）转 &lt;，显示仍是 <。
        self.assertEqual(escape_bare_markup_angles('记 y¯<t 为 t 时刻前的前缀。'),
                         '记 y¯&lt;t 为 t 时刻前的前缀。')
        # 允许的内联标签保持不变。
        self.assertEqual(escape_bare_markup_angles('保留 <br> 与 <sub>x</sub>'),
                         '保留 <br> 与 <sub>x</sub>')
        # 表格行、代码与公式保持原样。
        self.assertEqual(escape_bare_markup_angles('| <t | 表格 |'), '| <t | 表格 |')
        self.assertEqual(escape_bare_markup_angles('`<t>` 代码'), '`<t>` 代码')
        self.assertEqual(escape_bare_markup_angles('公式 \\(x<y\\) 保持'), '公式 \\(x<y\\) 保持')

    def test_rendered_html_table_cell_dollars_are_verified_by_table_sources(self):
        # 表格单元格文本由表格来源核验逐格负责，渲染闸不把单元格里的 $ 当正文公式。
        for html_text in ('<table><tr><td>$0.39</td><td>$0.28 ↓0.11</td></tr></table>',
                          '<table><tr><th>Efficiency, KV-Cache &amp; API Cost Cost ($)↓</th></tr></table>'):
            self.assertEqual(math_and_emphasis_issues(html_text, '样本', rendered_html=True), [])
        # 正文里的裸 $ 仍然拒绝；成对数学仍要求 \(...\)。
        for html_text in ('<p>$0.2</p>', '<p>$x_i$</p>',
                          '<table><tr><td><span>$5</span></td></tr></table>'):
            self.assertNotEqual(math_and_emphasis_issues(html_text, '样本', rendered_html=True), [])

    def test_residual_prose_dollars_are_escaped_and_pass_the_hugo_gate(self):
        # 正文货币统一写成 USD 文本：Markdown 与渲染后 HTML 都不含裸 $，显示不含歧义。
        self.assertEqual(escape_residual_prose_dollars(fix_latex_delimiters('US$12,000 覆盖')), 'USD 12,000 覆盖')
        self.assertEqual(escape_residual_prose_dollars('共 $5 与 $12,000'), '共 USD 5 与 USD 12,000')
        self.assertEqual(escape_residual_prose_dollars('Cost ($) 为 0.28 美元'), 'Cost (USD) 为 0.28 美元')
        # 正确配对的公式仍按现有规则转成 \(...\)，不会被转义破坏。
        self.assertEqual(escape_residual_prose_dollars(fix_latex_delimiters('$x_i$ 公式')), '\\(x_i\\) 公式')
        # 已转义的美元符号同样改成 USD；代码段保持原样。
        self.assertEqual(escape_residual_prose_dollars('已转义 \\$5'), '已转义 USD 5')
        self.assertEqual(escape_residual_prose_dollars('`code $x$` 与 US$3'), '`code $x$` 与 USD 3')
        for case in ['构建此次评测共花费约 US$12,000，覆盖任务设计与标注。',
                     '正确性由 `$C_{\\tau}(\\hat{y})$`$ 判定。']:
            self.assertNotEqual(math_and_emphasis_issues(case, '样本'), [])
            fixed = escape_residual_prose_dollars(fix_latex_delimiters(case))
            self.assertEqual(math_and_emphasis_issues(fixed, '样本'), [])
            rendered = '<p>' + re.sub(r'`([^`\n]*)`', r'<code>\1</code>', fixed) + '</p>'
            self.assertEqual(math_and_emphasis_issues(rendered, '样本', rendered_html=True), [])

    def test_html_currency_waiver_does_not_leak_into_neighboring_prose_or_math(self):
        table = '<table><tr><td>$0.2</td><td>$1.0/1000</td></tr></table>'
        self.assertTrue(math_and_emphasis_issues(table + '<p>$x$</p>', 'Reader', rendered_html=True))
        self.assertTrue(math_and_emphasis_issues(table + '<p>$0.2</p>', 'Reader', rendered_html=True))

    def test_rendered_symbolic_table_cells_are_not_residual_markdown(self):
        html = ('<table><tr><td>*******___</td><td>_*____****</td></tr></table>'
                '<p>ordinary **broken marker</p>')
        masked = mask_rendered_symbolic_table_cells(html)
        self.assertNotIn('*******___', masked)
        self.assertNotIn('_*____****', masked)
        self.assertIn('**broken marker', masked)

    def test_rendered_statistical_significance_stars_are_data(self):
        html = ('<table><tr><td>W = 2749, p = 0.00908**</td>'
                '<td>p &lt; 2.2e-16***</td><td>0.709**</td><td>-0.412***</td></tr></table>'
                '<p>效应量 d = 0.58 达 ** 阈值。</p>')
        masked = mask_rendered_symbolic_table_cells(html)
        self.assertNotIn('0.00908**', masked)
        self.assertNotIn('2.2e-16***', masked)
        self.assertNotIn('0.709**', masked)
        self.assertNotIn('-0.412***', masked)
        self.assertNotIn('达 ** 阈值', masked)
        self.assertIn('STATISTICAL_SIGNIFICANCE_STARS', masked)
        self.assertEqual(math_and_emphasis_issues(masked, 'Reader', rendered_html=True), [])

        md = ('| r | p |\n| --- | --- |\n| 0.709** | .004 |\n\n'
              '统计量 d = 0.58 达 ** 阈值。\n')
        self.assertEqual(math_and_emphasis_issues(md, 'Reader', rendered_html=False), [])

        # Negative controls: genuinely unpaired bold markers MUST still fail.
        self.assertTrue(math_and_emphasis_issues('正文出现 **未闭合加粗', 'Reader', rendered_html=False))
        self.assertTrue(math_and_emphasis_issues('| **0.709 | .004 |', 'Reader', rendered_html=False))
        bad_html = mask_rendered_symbolic_table_cells('<p>正文出现 **未闭合加粗</p>')
        self.assertTrue(math_and_emphasis_issues(bad_html, 'Reader', rendered_html=True))

    def test_public_html_gate_uses_cell_adapter_on_complete_reader_page(self):
        table = '<table><tr><th>翻译成本</th><th>验证成本</th></tr><tr><td>$0.2</td><td>$1.0/1000</td></tr></table>'
        page = '<!doctype html><html><head><title>Actual Reader</title></head><body><article><div class="post-content"><h3>调用成本</h3>' + table + '</div></article></body></html>'
        with tempfile.TemporaryDirectory() as root:
            output = Path(root)
            target = output / 'posts' / 'reader' / 'index.html'
            target.parent.mkdir(parents=True)
            target.write_text(page, encoding='utf-8')
            artifact = {'path': 'reader.md', 'frontmatter': {
                'title': 'Actual Reader', 'paper_digest_api_reader_contract': 'beginner-researcher-v3'},
                'body': '| 翻译 | 验证 |\n| --- | --- |\n| $0.2 | $1.0/1000 |'}
            self.assertEqual(validate_hugo_rendered_html_gate(output, [artifact]), [])
            target.write_text(page.replace('</div>', '<p>$5+2$</p></div>'), encoding='utf-8')
            self.assertTrue(any('裸 $' in issue for issue in validate_hugo_rendered_html_gate(output, [artifact])))


class MarkdownTableCountTest(unittest.TestCase):
    """markdown_table_count 必须按 Goldmark 语义把连续管道行算作同一张表。"""

    def test_one_block_with_repeated_separators_counts_once(self):
        text = (
            '| a | b |\n| --- | --- |\n| 1 | 2 |\n'
            '| --- | --- |\n| 3 | 4 |\n\n之后的段落'
        )
        self.assertEqual(markdown_table_count(text), 1)

    def test_two_separated_blocks_count_two(self):
        text = (
            '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n'
            '| x | y | z |\n| :--- | :--- | :--- |\n| 7 | 8 | 9 |'
        )
        self.assertEqual(markdown_table_count(text), 2)

    def test_two_dash_style_separators_do_not_count(self):
        # `:--` 不是合法 Markdown 分隔符（需 ≥3 连字符），不得计入
        text = '| a | b |\n| :-- | :-- |\n| 1 | 2 |\n纯文本'
        self.assertEqual(markdown_table_count(text), 0)

    def test_pipe_rows_without_separator_count_zero(self):
        text = '| a | b |\n| 1 | 2 |\n纯文本'
        self.assertEqual(markdown_table_count(text), 0)

    def test_block_at_end_of_text_still_counts(self):
        text = '| a |\n| --- |\n| 1 |'
        self.assertEqual(markdown_table_count(text), 1)

    def test_empty_and_none_are_zero(self):
        self.assertEqual(markdown_table_count(''), 0)
        self.assertEqual(markdown_table_count(None), 0)


class MarkdownImageAltDiagnosticContextTest(unittest.TestCase):
    def test_actual_payne_both_alt_brackets_pass_without_published_byte_changes(self):
        from publish_common import parse_markdown_images
        from markdown_hugo_gate import _mask_literal_markdown_image_alt_brackets
        raw = '[![原论文 Figure 1：f0 contour for broad focus declarative FALL: \\!\\[e me](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-1.png)](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-1.png)\n\n*论文图 1。原论文 Figure 1：“f0 contour for broad focus declarative FALL: [e me”。*\n\n[![原论文 Figure 2：f0 contour for broad focus declarative RISE: \\!\\[mi sto](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-2.png)](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-2.png)\n\n*论文图 2。原论文 Figure 2：“f0 contour for broad focus declarative RISE: [mi sto”。*'
        before = raw.encode()
        images = parse_markdown_images(raw)
        self.assertEqual(len(images), 2)
        self.assertEqual(math_and_emphasis_issues(raw, 'actual-Payne'), [])
        diagnostic = _mask_literal_markdown_image_alt_brackets(raw)
        self.assertNotEqual(diagnostic, raw)
        self.assertEqual(raw.encode(), before)
        self.assertEqual(parse_markdown_images(raw), images)
        self.assertEqual(_mask_literal_markdown_image_alt_brackets(diagnostic), diagnostic)
        self.assertEqual(sanitize_markdown_for_publish(raw), raw)

    def test_only_valid_alt_bracket_escapes_get_formula_pairing_context(self):
        from markdown_hugo_gate import _mask_literal_markdown_image_alt_brackets
        from publish_common import parse_markdown_images, PublishDataValidationError
        image = '![原论文 Figure 1：literal ' + chr(92) + '[e](https://example.org/a.png)'
        for defect in (chr(92) + '[正文未闭合', chr(92) + '(正文未闭合', '正文$50', '正文**未闭合'):
            raw = image + '\n\n' + defect
            self.assertTrue(math_and_emphasis_issues(raw, 'outside-ALT'))
            self.assertTrue(_mask_literal_markdown_image_alt_brackets(raw).endswith(defect))
        for raw in ('![坏图 ' + chr(92) + '[未闭合',
                    image + '\n\n![坏图 ' + chr(92) + '[未闭合',
                    chr(92) + '![转义不是图片 ' + chr(92) + '[e](https://example.org/a.png)',
                    '![合法ALT](https://example.org/' + chr(92) + '[bad.png)'):
            self.assertEqual(_mask_literal_markdown_image_alt_brackets(raw), raw)
            self.assertTrue(math_and_emphasis_issues(raw, 'not-a-literal-ALT-exception'))
        with self.assertRaises(PublishDataValidationError):
            parse_markdown_images('![坏图 ' + chr(92) + '[未闭合')
        self.assertTrue(math_and_emphasis_issues('![ALT $50](https://example.org/a.png)', 'dollars-remain-strict'))
        self.assertTrue(math_and_emphasis_issues('![ALT ' + chr(92) + '(x](https://example.org/a.png)', 'parentheses-remain-strict'))
        html = '<img alt="caption ' + chr(92) + '[x" src="https://example.org/a.png">'
        self.assertTrue(math_and_emphasis_issues(html, 'HTML-unchanged', rendered_html=True))

    def test_alt_slash_parity_and_closed_code_use_same_strict_scanner(self):
        from markdown_hugo_gate import _mask_literal_markdown_image_alt_brackets
        from publish_common import parse_markdown_images
        for n in range(1, 5):
            slashes = chr(92) * n
            raw = '![原论文 Figure 1：' + slashes + '[e' + slashes + ']](https://example.org/a.png)'
            self.assertEqual(len(parse_markdown_images(raw)), 1)
            diagnostic = _mask_literal_markdown_image_alt_brackets(raw)
            self.assertEqual(diagnostic == raw, n % 2 == 0)
            self.assertEqual(math_and_emphasis_issues(raw, 'escape-parity'), [])
        for raw in ('`![代码 ' + chr(92) + '[未闭合`',
                    '```text\n![代码 ' + chr(92) + '[未闭合\n```'):
            self.assertEqual(math_and_emphasis_issues(raw, 'closed-code'), [])
        self.assertTrue(math_and_emphasis_issues('`未闭合代码 ' + chr(92) + '[未闭合', 'unclosed-code'))

    def test_real_hugo_keeps_actual_payne_images_and_literal_summary_visible(self):
        import shutil
        import subprocess
        from html.parser import HTMLParser
        from publish_common import escape_html_like_tags, parse_markdown_images
        if not shutil.which('hugo'):
            self.skipTest('Hugo not installed')
        raw = '[![原论文 Figure 1：f0 contour for broad focus declarative FALL: \\!\\[e me](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-1.png)](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-1.png)\n\n*论文图 1。原论文 Figure 1：“f0 contour for broad focus declarative FALL: [e me”。*\n\n[![原论文 Figure 2：f0 contour for broad focus declarative RISE: \\!\\[mi sto](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-2.png)](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/1b5b0e9c4c67/figure-2.png)\n\n*论文图 2。原论文 Figure 2：“f0 contour for broad focus declarative RISE: [mi sto”。*'
        self.assertEqual(math_and_emphasis_issues(raw, 'actual-Payne'), [])
        summary = '保留填充词与<unk>的转写与交叉复核'
        body = raw + '\n\n' + escape_html_like_tags(summary)
        class Visible(HTMLParser):
            def __init__(self):
                super().__init__(convert_charrefs=True)
                self.images, self.text = [], []
            def handle_starttag(self, tag, attrs):
                if tag == 'img':
                    values = dict(attrs)
                    self.images.append((values.get('src'), values.get('alt')))
            def handle_data(self, data):
                self.text.append(data)
        with tempfile.TemporaryDirectory(prefix='pd-alt-diagnostic-only-') as temporary:
            root = Path(temporary)
            (root / 'content').mkdir()
            (root / 'layouts/_default').mkdir(parents=True)
            (root / 'hugo.toml').write_text('baseURL="https://example.invalid/"\n[markup.goldmark.renderer]\nunsafe=true\n')
            (root / 'layouts/_default/single.html').write_text('<html><body><article>{{ .Content }}</article></body></html>')
            (root / 'content/reader.md').write_text('---\ntitle: Reader\n---\n' + body)
            output = root / 'public'
            subprocess.run(['hugo', '--source', str(root), '--destination', str(output), '--quiet'], check=True, capture_output=True)
            rendered = (output / 'reader/index.html').read_text()
        visible = Visible(); visible.feed(rendered); visible.close()
        self.assertEqual([url for url, _alt in visible.images], [r['url'] for r in parse_markdown_images(raw)])
        self.assertEqual([alt for _url, alt in visible.images], [
            '原论文 Figure 1：f0 contour for broad focus declarative FALL: ![e me',
            '原论文 Figure 2：f0 contour for broad focus declarative RISE: ![mi sto'])
        self.assertIn('<unk>', ''.join(visible.text))
        self.assertEqual(math_and_emphasis_issues(rendered, 'actual-Hugo', rendered_html=True), [])
        self.assertIn(raw, body)
