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
    mask_source_bound_escaped_prose_dollars,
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
        # 正常机构与含普通方括号或尾逗号的机构保持原样（无匹配替换时不 strip）。
        self.assertEqual(clean_author_affiliation_display('The University of Texas at Dallas'),
                         'The University of Texas at Dallas')
        self.assertEqual(clean_author_affiliation_display('Institute [AI] Lab'), 'Institute [AI] Lab')
        self.assertEqual(clean_author_affiliation_display('Meta {FAIR}'), 'Meta {FAIR}')
        self.assertEqual(clean_author_affiliation_display('University of Bristol{alice, bob, carol,'),
                         'University of Bristol{alice, bob, carol,')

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
        # 合法的单一货币格与货币单位表头（含 &amp; 实体）在真实 <table><tr><td>/<th> 中放行。
        for html_text in (
            '<table><tr><td>$0.39</td><td>$0.28 ↓0.11</td></tr></table>',
            '<table><tr><th>Efficiency, KV-Cache &amp; API Cost Cost ($)↓</th></tr></table>',
            '<article><p>价格见表。</p><table><thead><tr><th>$0.2</th><th>成本</th></tr></thead>'
            '<tbody><tr><td> $0.2 </td><td>\n$1.0/1000\n</td></tr></tbody></table></article>',
        ):
            self.assertEqual(math_and_emphasis_issues(html_text, '样本', rendered_html=True), [])
        # 非货币格、成对公式、嵌套标签、注释与脱离 <table><tr> 的 td/th 一律拒绝。
        for html_text in (
            '<p>$0.2</p>',
            '<p>$x_i$</p>',
            '<table><tr><td><span>$5</span></td></tr></table>',
            '<table><tr><td>$5$</td></tr></table>',
            '<table><tr><td>$5+2$</td></tr></table>',
            '<table><tr><td>$5x</td></tr></table>',
            '<table><tr><td>$0.2 and $1.0</td></tr></table>',
            '<table><tr><td>$0.2<!-- note --></td></tr></table>',
            '<table><tr><td>$0.2 &amp; $1.0</td></tr></table>',
            '<td>$0.2</td>',
            '<table><td>$0.2</td></table>',
            '<!-- <table><tr><td>$0.2</td></tr></table> -->',
        ):
            with self.subTest(html_text=html_text):
                self.assertNotEqual(math_and_emphasis_issues(html_text, '样本', rendered_html=True), [])

    def test_residual_prose_dollars_are_escaped_and_pass_the_hugo_gate(self):
        # 残余非公式 $ 转义成 \$，保留原语义（绝不盲目替换成 USD），已转义 \$ 与代码/URL/表格/frontmatter/合法公式不变。
        self.assertEqual(escape_residual_prose_dollars(fix_latex_delimiters('US$12,000 覆盖')), r'US\$12,000 覆盖')
        self.assertEqual(escape_residual_prose_dollars('共 $5 与 $12,000'), r'共 \$5 与 \$12,000')
        self.assertEqual(escape_residual_prose_dollars('Cost ($) 为 0.28 美元'), r'Cost (\$) 为 0.28 美元')
        # 正确配对的公式保持原样（直调或经 fix_latex_delimiters 都不被破坏）。
        self.assertEqual(escape_residual_prose_dollars(fix_latex_delimiters('$x_i$ 公式')), r'\(x_i\) 公式')
        self.assertEqual(escape_residual_prose_dollars('$x_i$ 公式'), '$x_i$ 公式')
        self.assertEqual(escape_residual_prose_dollars('$$E=mc^2$$ 与 $5'), r'$$E=mc^2$$ 与 \$5')
        self.assertEqual(escape_residual_prose_dollars('价格 $5 与 $x_i$ 公式'), r'价格 \$5 与 $x_i$ 公式')
        # 已转义 \$ 原样保留；双反斜杠 \\$ 按反斜杠奇偶转义为 \\\$；幂等。
        self.assertEqual(escape_residual_prose_dollars(r'已转义 \$5'), r'已转义 \$5')
        self.assertEqual(escape_residual_prose_dollars(r'双反斜杠 \\$5'), r'双反斜杠 \\\$5')
        self.assertEqual(escape_residual_prose_dollars(r'三反斜杠 \\\$5'), r'三反斜杠 \\\$5')
        # frontmatter、行内代码、围栏代码块、URL 与表格行保持原样。
        self.assertEqual(escape_residual_prose_dollars('`code $x$` 与 US$3'), r'`code $x$` 与 US\$3')
        self.assertEqual(escape_residual_prose_dollars('https://example.org/p?x=$5 与 $9'),
                         r'https://example.org/p?x=$5 与 \$9')
        self.assertEqual(escape_residual_prose_dollars('```text\nUS$12,000\n```\nUS$5'),
                         '```text\nUS$12,000\n```\nUS\\$5')
        self.assertEqual(escape_residual_prose_dollars('| $0.2 | Cost ($) |\n| --- | --- |\n| 1 | 2 |'),
                         '| $0.2 | Cost ($) |\n| --- | --- |\n| 1 | 2 |')
        with_fm = '---\npaper_digest_original_title: "$S^3$-Bench"\n---\nUS$12,000 与 \\$5\n'
        self.assertEqual(escape_residual_prose_dollars(with_fm),
                         '---\npaper_digest_original_title: "$S^3$-Bench"\n---\nUS\\$12,000 与 \\$5\n')
        for case in ['构建此次评测共花费约 US$12,000，覆盖任务设计与标注。',
                     '正确性由 `$C_{\\tau}(\\hat{y})$`$ 判定。']:
            self.assertNotEqual(math_and_emphasis_issues(case, '样本'), [])
            fixed = escape_residual_prose_dollars(fix_latex_delimiters(case))
            self.assertNotIn('USD', fixed)
            self.assertEqual(escape_residual_prose_dollars(fixed), fixed)
            self.assertEqual(math_and_emphasis_issues(fixed, '样本'), [])

        # CommonMark：反引号围栏的 info string 不能含反引号，```$x$``` 是行内代码而非未闭合围栏。
        self.assertEqual(
            escape_residual_prose_dollars('```$x$```\nUS$5 与 $10'),
            '```$x$```\nUS\\$5 与 \\$10',
        )
        # 中文连词与范围符号紧贴数字金额时不得误把 $5与$ 吃成行内公式，保留后续 $x$；真公式 $5-2$/$5-x$ 不变。
        for raw, expected in (
            ('定价 $5与$x$', r'定价 \$5与$x$'),
            ('价格 $5和$x$', r'价格 \$5和$x$'),
            ('成本 $5至$x$', r'成本 \$5至$x$'),
            ('成本 $5到$x$', r'成本 \$5到$x$'),
            ('成本 $5-$x$', r'成本 \$5-$x$'),
            ('成本 $5–$x$', r'成本 \$5–$x$'),
            ('成本 $5~$x$', r'成本 \$5~$x$'),
            ('成本 $5-10与$x$', r'成本 \$5-10与$x$'),
            ('公式 $5-2$ 与 $5-x$', '公式 $5-2$ 与 $5-x$'),
        ):
            with self.subTest(raw=raw):
                self.assertEqual(escape_residual_prose_dollars(raw), expected)

    def test_review_and_fix_post_escapes_standalone_residual_dollars_without_mutating_frontmatter(self):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_publish_to_blog import publish_to_blog as publisher

        for body_raw, body_expected in (
            ('构建此次评测共花费约 US$12,000，覆盖任务设计与标注。\n',
             '构建此次评测共花费约 US\\$12,000，覆盖任务设计与标注。\n'),
            ('正确性由 `$C_{\\tau}(\\hat{y})$`$ 判定。\n',
             '正确性由 `$C_{\\tau}(\\hat{y})$`\\$ 判定。\n'),
        ):
            md = '---\npaper_digest_original_title: "$S^3$-Bench"\n---\n' + body_raw
            with tempfile.TemporaryDirectory(prefix='pd-review-dollar-') as tmp:
                post_path = Path(tmp) / 'post.md'
                post_path.write_text(md, encoding='utf-8')
                fixed, issues = publisher.review_and_fix_post(str(post_path))
                reviewed = post_path.read_text(encoding='utf-8')
                self.assertTrue(fixed, (body_raw, issues))
                self.assertTrue(any('美元' in item for item in issues), issues)
                self.assertIn('paper_digest_original_title: "$S^3$-Bench"', reviewed)
                self.assertIn(body_expected, reviewed)
                # 第二遍必须幂等，不重复修改。
                fixed_again, issues_again = publisher.review_and_fix_post(str(post_path))
                self.assertFalse(fixed_again)
                self.assertEqual(issues_again, [])

    def test_source_bound_escaped_prose_dollar_mask_rejects_unescaped_spoofed_and_duplicated(self):
        # 显式转义 \$ 授权精确一对一文本节点。
        src_us = '构建此次评测共花费约 US\\$12,000，覆盖任务设计与标注。\n'
        html_us = '<p>构建此次评测共花费约 US$12,000，覆盖任务设计与标注。</p>'
        masked = mask_source_bound_escaped_prose_dollars(html_us, {'body': src_us})
        self.assertEqual(math_and_emphasis_issues(masked, 'HTML', rendered_html=True), [])

        # 代码段紧邻游离 \$ 必须绑定对应 <code> 内容。
        src_code = '正确性由 `$C_{\\tau}(\\hat{y})$`\\$ 判定。\n'
        html_code = '<p>正确性由 <code>$C_{\\tau}(\\hat{y})$</code>$ 判定。</p>'
        masked_code = mask_source_bound_escaped_prose_dollars(html_code, {'body': src_code})
        self.assertEqual(math_and_emphasis_issues(masked_code, 'HTML', rendered_html=True), [])
        # 脱离 <code> 的伪造 <p>$ 判定。</p> 不得放行。
        spoof_after_code = '<p>$ 判定。</p>'
        self.assertEqual(mask_source_bound_escaped_prose_dollars(spoof_after_code, {'body': src_code}), spoof_after_code)
        self.assertTrue(math_and_emphasis_issues(spoof_after_code, 'HTML', rendered_html=True))

        # 负面用例：未转义 $、偶数反斜杠 \\$、混入未转义 $、重复注入、隐藏/代码/注释/表格来源均拒绝。
        for bad_source, bad_html in (
            ('构建此次评测共花费约 US$12,000，覆盖任务设计与标注。\n', html_us),
            ('构建此次评测共花费约 US\\\\$12,000，覆盖任务设计与标注。\n', html_us),
            ('构建此次评测共花费约 US\\$12,000 与 $5。\n', '<p>构建此次评测共花费约 US$12,000 与 $5。</p>'),
            ('```text\n' + src_us + '```\n', html_us),
            ('<!-- ' + src_us.strip() + ' -->\n', html_us),
            ('<div hidden>\n' + src_us + '</div>\n', html_us),
            ('| ' + src_us.strip() + ' |\n| --- |\n| 1 |\n', html_us),
            (src_us, html_us + html_us),
            (src_us, '<p>构建此次评测共花费约 US$12,000，覆盖任务设计与标注。</p><p>$x$</p>'),
            (src_us, '<table><tr><td>构建此次评测共花费约 US$12,000，覆盖任务设计与标注。</td></tr></table>'),
        ):
            with self.subTest(bad_source=bad_source[:40], bad_html=bad_html[:40]):
                result = mask_source_bound_escaped_prose_dollars(bad_html, {'body': bad_source})
                self.assertTrue(math_and_emphasis_issues(result, 'HTML', rendered_html=True))

    def test_real_hugo_escaped_residual_prose_dollars_pass_and_unescaped_fails(self):
        import shutil
        import subprocess
        if not shutil.which('hugo'):
            self.skipTest('Hugo not installed')
        raw_body = (
            '构建此次评测共花费约 US$12,000，覆盖任务设计与标注。\n\n'
            '正确性由 `$C_{\\tau}(\\hat{y})$`$ 判定。\n\n'
            '- 预算约 **US$5,000**，公式为 $x_i$。\n'
        )
        sanitized_body = sanitize_markdown_for_publish(raw_body)
        self.assertIn(r'US\$12,000', sanitized_body)
        self.assertIn(r'`$C_{\tau}(\hat{y})$`\$', sanitized_body)
        self.assertIn(r'**US\$5,000**', sanitized_body)
        self.assertIn(r'\(x_i\)', sanitized_body)
        self.assertNotIn('USD', sanitized_body)
        self.assertEqual(math_and_emphasis_issues(sanitized_body, 'Markdown'), [])

        with tempfile.TemporaryDirectory(prefix='pd-hugo-prose-dollar-') as tmp:
            root = Path(tmp)
            (root / 'content/posts').mkdir(parents=True)
            (root / 'layouts/_default').mkdir(parents=True)
            (root / 'hugo.toml').write_text(
                'baseURL = "https://example.invalid/"\n'
                '[markup.goldmark.extensions.passthrough]\n'
                'enable = true\n'
                '[markup.goldmark.extensions.passthrough.delimiters]\n'
                'inline = [["\\\\(", "\\\\)"]]\n'
                'block = [["\\\\[", "\\\\]"]]\n',
                encoding='utf-8',
            )
            (root / 'layouts/_default/single.html').write_text(
                '<!doctype html><html><head><title>{{ .Title }}</title></head>'
                '<body><article><div class="post-content">{{ .Content }}</div></article></body></html>',
                encoding='utf-8',
            )
            (root / 'content/posts/escaped-prose.md').write_text(
                '---\ntitle: "Escaped Prose Dollars"\ndate: 2026-12-09\n---\n\n' + sanitized_body,
                encoding='utf-8',
            )
            unescaped_body = '构建此次评测共花费约 US$12,000，未转义正文美元。\n'
            (root / 'content/posts/unescaped-prose.md').write_text(
                '---\ntitle: "Unescaped Prose Dollars"\ndate: 2026-12-09\n---\n\n' + unescaped_body,
                encoding='utf-8',
            )
            subprocess.run(
                ['hugo', '--source', str(root), '--destination', str(root / 'public'), '--quiet'],
                check=True, capture_output=True, text=True, timeout=30,
            )
            escaped_html = (root / 'public/posts/escaped-prose/index.html').read_text(encoding='utf-8')
            self.assertIn('US$12,000', escaped_html)
            self.assertIn('<code>$C_{\\tau}(\\hat{y})$</code>$ 判定。', escaped_html)
            self.assertIn('<strong>US$5,000</strong>', escaped_html)
            escaped_artifact = {
                'path': 'posts/escaped-prose.md',
                'frontmatter': {
                    'title': 'Escaped Prose Dollars',
                    'date': '2026-12-09',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': sanitized_body,
            }
            self.assertEqual(validate_hugo_rendered_html_gate(root / 'public', [escaped_artifact]), [])

            # 未在源码中转义的裸正文 $ 经真实 Hugo 渲染后必须被 HTML 门禁拦截。
            unescaped_artifact = {
                'path': 'posts/unescaped-prose.md',
                'frontmatter': {
                    'title': 'Unescaped Prose Dollars',
                    'date': '2026-12-09',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': unescaped_body,
            }
            unescaped_issues = validate_hugo_rendered_html_gate(root / 'public', [unescaped_artifact])
            self.assertTrue(any('裸 $' in item for item in unescaped_issues), unescaped_issues)

    def test_real_04173_separate_currency_cells_pass_without_byte_changes(self):
        table = ('| 尝试次数 | 1000 例翻译成本 | 1000 例验证成本 | 单接受例成本 | 平均规则数 |\n'
                 '| --- | --- | --- | --- | --- |\n'
                 '| 10 | $0.2 | $1.0/1000 | $0.003344 /trace | 1.9 |')
        self.assertEqual([table[a:b] for a, b in publish_table_currency_spans(table)],
                         ['$0.2', '$1.0/1000', '$0.003344 /trace'])
        self.assertEqual(sanitize_markdown_for_publish(table), table)
        self.assertEqual(math_and_emphasis_issues(table, 'Reader'), [])

    def test_prose_usd_and_chinese_currency_rules_remain_intact(self):
        self.assertEqual(
            sanitize_markdown_for_publish('官方方案价格为 $100-200 USD，普通手柄价格为 $60–80 USD。'),
            '官方方案价格为 100–200 美元，普通手柄价格为 60–80 美元。',
        )
        self.assertEqual(
            sanitize_markdown_for_publish('均值项目成本为$113.54，高于中位数成本$93.80。'),
            '均值项目成本为113.54 美元，高于中位数成本93.80 美元。',
        )
        self.assertEqual(
            sanitize_markdown_for_publish('而树莓派 5 4 GB 裸板即标价 $110 且仍需另配这些部件。'),
            '而树莓派 5 4 GB 裸板即标价 110 美元且仍需另配这些部件。',
        )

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
