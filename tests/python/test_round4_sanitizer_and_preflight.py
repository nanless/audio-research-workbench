import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import blog_formula_tex_display
import conference_publication_gate as conf_gate
import publish_common


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Round4SanitizerAndPreflightTests(unittest.TestCase):
    def test_python_tex_symbols_loaded_from_shared_config(self):
        cfg = json.loads((REPO_ROOT / 'config' / 'reader-tex-symbols.json').read_text(encoding='utf-8'))
        self.assertEqual(blog_formula_tex_display._READER_TEX_SYMBOLS, cfg['symbols'])

    def test_normalize_inline_bold_inner_spacing_fixes_prose_and_preserves_code_math_tables_and_escapes(self):
        sample = (
            '结论显示 ** 关键提升 ** 与 ** 鲁棒性** 在噪声下成立。\n'
            '行内代码 `** keep **` 与公式 \\(** x **\\) 不变。\n'
            '```code``` 同行内三反引号不应开启未闭合围栏，下一行必须仍生效：\n'
            '后续 ** 仍然修复 ** 生效。\n'
            '转义标记 \\** foo ** 保持原样，纯空白 **   ** 保持原样，***粗斜体*** 与 **** 不变。\n'
            '    ** indented code **\n'
            '| 方法 | ** 指标 ** |\n'
            '| --- | --- |\n'
            '```markdown\n'
            '** fenced **\n'
            '```\n'
        )
        out = publish_common.normalize_inline_bold_inner_spacing(sample)
        self.assertIn('结论显示 **关键提升** 与 **鲁棒性** 在噪声下成立。', out)
        self.assertIn('后续 **仍然修复** 生效。', out)
        self.assertIn('转义标记 \\** foo ** 保持原样，纯空白 **   ** 保持原样，***粗斜体*** 与 **** 不变。', out)
        self.assertIn('    ** indented code **', out)
        self.assertIn('`** keep **`', out)
        self.assertIn('\\(** x **\\)', out)
        self.assertIn('| 方法 | ** 指标 ** |', out)
        self.assertIn('```markdown\n** fenced **\n```', out)
        # Idempotent
        self.assertEqual(publish_common.normalize_inline_bold_inner_spacing(out), out)

    def test_sanitize_markdown_preserves_significance_stars_and_kern_before_inline_bold_cleanup(self):
        sample = (
            '---\n'
            'title: "** keep frontmatter **"\n'
            '---\n\n'
            '实验一 p = 0.009** 显著优于基线，实验二 p = 0.004** 亦然。\n'
            '显著性检验 p = 0.009**，对照 p = 0.004**。\n'
            '数据集采用 **kern 编码与 **kern 衍生格式，同时 ** 关键结论 ** 应清理空格。\n'
        )
        out = publish_common.sanitize_markdown_for_publish(sample)
        self.assertIn('title: "** keep frontmatter **"', out)
        # Unescaped significance stars followed by prose text must NOT be merged into bogus bold
        self.assertIn('p = 0.009** 显著优于基线，实验二 p = 0.004** 亦然。', out)
        # Punctuation-terminated p-values are escaped by escape_statistical_significance_stars
        self.assertIn(r'p = 0.009\*\*，对照 p = 0.004\*\*。', out)
        self.assertIn(r'\*\*kern 编码与 \*\*kern 衍生格式', out)
        self.assertIn('**关键结论**', out)

    def test_sanitize_markdown_projects_bounded_triple_star_annotations_before_cjk_punctuation(self):
        from markdown_hugo_gate import validate_markdown_format_gate

        sample = (
            '---\n'
            'title: "t"\n'
            'date: 2026-12-19\n'
            '---\n\n'
            '每对上方横线均标注 ***，图注对应配对 \\(t\\) 检验的 \\(p\\lt 0.01\\)。\n'
            '括号（***）、句末 ***。与逗号 ***, 后继续。\n'
            '行内代码 `***，` 保持原样，真实未闭合加粗 **不能放行。\n'
        )
        out = publish_common.sanitize_markdown_for_publish(sample)
        self.assertIn('均标注 ∗∗∗，图注', out)
        self.assertIn('括号（∗∗∗）', out)
        self.assertIn('句末 ∗∗∗。', out)
        self.assertIn('逗号 ∗∗∗, 后继续', out)
        self.assertIn('`***，`', out)
        # 反例：真实未闭合加粗仍被门禁拦截，不因星号投影而放行。
        issues = validate_markdown_format_gate('t.md', {'title': 't', 'date': '2026-12-19'}, out)
        self.assertTrue(any('未配对' in item for item in issues), issues)
        good = publish_common.sanitize_markdown_for_publish('均标注 ***，其余 \\(t\\)。')
        self.assertEqual(
            validate_markdown_format_gate('t.md', {'title': 't', 'date': '2026-12-19'}, good), [])

    def test_sanitize_katex_unsupported_commands_preserves_frontmatter_and_code_blocks(self):
        sample = (
            '---\n'
            'title: "\\\\upphi and \\\\sg in frontmatter"\n'
            '---\n\n'
            '正文公式 \\(\\upphi + \\sg(x) + \\CrossAttn(Q,K)\\)，以及 \\((A,⊥,A,B)\\) 与 \\(1-p_{j}(⊥)\\)。\n'
            '纯中文正文中的 ⊥ 不应改写，行内代码 `\\upphi \\sg \\Softmax \\((A,⊥)\\)` 不可改。\n'
            '```latex\n'
            '\\uptheta + \\GELU(x) + ⊥\n'
            '```\n'
        )
        out = publish_common.sanitize_katex_unsupported_commands(sample)
        self.assertIn('title: "\\\\upphi and \\\\sg in frontmatter"', out)
        self.assertIn('\\(\\phi + \\operatorname{sg}(x) + \\operatorname{CrossAttn}(Q,K)\\)', out)
        self.assertIn('\\((A,\\bot,A,B)\\) 与 \\(1-p_{j}(\\bot)\\)', out)
        self.assertIn('纯中文正文中的 ⊥ 不应改写', out)
        self.assertIn('`\\upphi \\sg \\Softmax \\((A,⊥)\\)`', out)
        self.assertIn('```latex\n\\uptheta + \\GELU(x) + ⊥\n```', out)

    def test_sanitize_katex_projects_unicode_daggers_only_inside_math(self):
        sample = (
            '---\n'
            'title: "dagger † 标题保持原样"\n'
            '---\n\n'
            '正文：估计 \\(c\u0302=G_Q^{†}r\\)、伪逆 \\(G_Q^{†}\\) 与 \\(\\Psi=(J_1U_s)^{†}(J_2U_s)\\)。\n'
            '双匕首 \\(A^{‡}\\) 与行内代码 `\\(G_Q^{†}\\)` 区分开。\n'
            '正文中的字面 † 与 ‡ 不是数学，保持原样；独立行 \\(x † y\\) 的符号在数学内。\n'
            '```latex\n\\(G_Q^{†}\\) 与 \\(A^{‡}\\)\n```\n'
        )
        out = publish_common.sanitize_katex_unsupported_commands(sample)
        # 正例：数学定界符内的 Unicode 匕首投影为 KaTeX 支持的 TeX 命令。
        self.assertIn('\\(c\u0302=G_Q^{\\dagger}r\\)', out)
        self.assertIn('\\(G_Q^{\\dagger}\\)', out)
        self.assertIn('\\(\\Psi=(J_1U_s)^{\\dagger}(J_2U_s)\\)', out)
        self.assertIn('\\(A^{\\ddagger}\\)', out)
        self.assertIn('\\(x \\dagger y\\)', out)
        # 反例：标题、正文、行内代码、围栏代码块中的 †/‡ 原字节保持不变。
        self.assertIn('title: "dagger † 标题保持原样"', out)
        self.assertIn('正文中的字面 † 与 ‡ 不是数学，保持原样', out)
        self.assertIn('`\\(G_Q^{†}\\)`', out)
        self.assertIn('```latex\n\\(G_Q^{†}\\) 与 \\(A^{‡}\\)\n```', out)
        # 幂等且通过既有 Markdown 门禁。
        self.assertEqual(publish_common.sanitize_katex_unsupported_commands(out), out)
        from markdown_hugo_gate import validate_markdown_format_gate
        self.assertEqual(
            validate_markdown_format_gate('dagger.md', {'title': 't', 'date': '2026-12-21'}, out), [])

    def test_sanitize_katex_projects_unicode_tilde_and_hat_y_only_inside_math(self):
        sample = (
            '---\n'
            'title: "tilde ỹ hat ŷ 标题保持原样"\n'
            '---\n\n'
            '正文：状态 \\(ỹ_r\\) 与观测 \\(ŷ_v\\)，转移 \\(z=ỹ_r+σε\\)、差 \\(ỹ_v-z\\)。\n'
            '正文中的字面 ỹ 与 ŷ 不是数学，保持原样；行内代码 `\\(ỹ_r\\)` 也不改。\n'
            '```latex\n\\(ỹ_r\\) 与 \\(ŷ_v\\)\n```\n'
        )
        out = publish_common.sanitize_katex_unsupported_commands(sample)
        # 正例：数学定界符内的预组合 Unicode y tilde/y hat 投影为 KaTeX 支持的 TeX。
        self.assertIn('\\(\\tilde{y}_r\\)', out)
        self.assertIn('\\(\\hat{y}_v\\)', out)
        self.assertIn('\\(z=\\tilde{y}_r+σε\\)', out)
        self.assertIn('\\(\\tilde{y}_v-z\\)', out)
        # 反例：标题、正文、行内代码、围栏代码块中的原 Unicode 字节不变。
        self.assertIn('title: "tilde ỹ hat ŷ 标题保持原样"', out)
        self.assertIn('正文中的字面 ỹ 与 ŷ 不是数学，保持原样', out)
        self.assertIn('`\\(ỹ_r\\)`', out)
        self.assertIn('```latex\n\\(ỹ_r\\) 与 \\(ŷ_v\\)\n```', out)
        # 幂等且通过既有 Markdown 门禁，避免 151716 的 5 处 math-fallback。
        self.assertEqual(publish_common.sanitize_katex_unsupported_commands(out), out)
        from markdown_hugo_gate import validate_markdown_format_gate
        self.assertEqual(
            validate_markdown_format_gate('tilde-hat.md', {'title': 't', 'date': '2026-12-27'}, out), [])

    def test_sanitize_katex_normalizes_fullwidth_math_punctuation_and_escaped_stars_only_inside_math(self):
        from markdown_hugo_gate import validate_markdown_format_gate

        sample = (
            '---\n'
            'title: "全角（测试）与 \\(［0，1］\\) 标题不变"\n'
            '---\n\n'
            '连续参数先归一化到 \\(［0，1］\\) 再重映射到 \\(［-1，1］\\)，显式锚定取 \\(s_{S} ＜ s_{T}\\)。\n'
            '标记规则为 \\(* p \\le 0.05\\)、\\(*\\* p \\le 0.01\\)、\\(*\\*\\* p \\lt  0.001\\)，'
            '全角测试 \\(（a，b）＞ c ＝ d ＋ e － f ： g ； h\\)。\n'
            '\\[\\begin{aligned}a + b \\\\* c ＜ d\\end{aligned}\\]\n'
            '$$［0，1］$$\n'
            '中文正文里的［方括号］、（括号）、，逗号、＜小于＞、＝等号与字面 \\* 均不得改动；\n'
            '行内代码 `\\(［0，1］\\) \\(*\\* p \\le 0.01\\)` 不可改。\n'
            '```latex\n'
            '\\(［0，1］\\) \\(s_{S} ＜ s_{T}\\) \\(*\\* p \\le 0.01\\)\n'
            '```\n'
        )
        out = publish_common.sanitize_katex_unsupported_commands(sample)
        # 幂等性
        self.assertEqual(publish_common.sanitize_katex_unsupported_commands(out), out)
        # Frontmatter 保持不变
        self.assertIn('title: "全角（测试）与 \\(［0，1］\\) 标题不变"', out)
        # 数学定界符内全角标点与 \* 归一化为 ASCII
        self.assertIn(r'归一化到 \([0,1]\) 再重映射到 \([-1,1]\)，显式锚定取 \(s_{S} < s_{T}\)。', out)
        self.assertIn(r'标记规则为 \(* p \le 0.05\)、\(** p \le 0.01\)、\(*** p \lt  0.001\)', out)
        self.assertIn(r'\((a,b)> c = d + e - f : g ; h\)', out)
        self.assertIn('$$[0,1]$$', out)
        # 保留 LaTeX 禁止分页换行命令 \\*，不误拆为 \* 或 *
        self.assertIn(r'\[\begin{aligned}a + b \\* c < d\end{aligned}\]', out)
        # 数学外的中文标点、字面 \*、行内代码与围栏代码块保持原样
        self.assertIn('中文正文里的［方括号］、（括号）、，逗号、＜小于＞、＝等号与字面 \\* 均不得改动；', out)
        self.assertIn('`\\(［0，1］\\) \\(*\\* p \\le 0.01\\)`', out)
        self.assertIn('```latex\n\\(［0，1］\\) \\(s_{S} ＜ s_{T}\\) \\(*\\* p \\le 0.01\\)\n```', out)

        # 经由 sanitize_markdown_for_publish 后，\(*** p \lt 0.001\) 不得被误改为 ∗∗∗，且单次 \(** p \le 0.01\) 亦通过格式闸
        single_star_body = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(
                r'仅单一显著性阈值：\(*\* p \le 0.01\)，以及三星期望：\(*\*\* p \lt 0.001\)。'
            )
        )
        self.assertIn(r'\(** p \le 0.01\)', single_star_body)
        self.assertIn(r'\(*** p \lt 0.001\)', single_star_body)
        self.assertEqual(
            validate_markdown_format_gate('stars.md', {'title': 't', 'date': '2026-12-15'}, single_star_body),
            [],
        )
        # 单个 \(** p \le 0.01\) 亦不得误报未配对 **；但数学外真实未闭合 ** 仍必须报错
        only_one = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(r'阈值：\(*\* p \le 0.01\)。')
        )
        self.assertEqual(
            validate_markdown_format_gate('one.md', {'title': 't', 'date': '2026-12-15'}, only_one),
            [],
        )
        bad_unclosed = only_one + '\n\n正文存在 **未闭合加粗。'
        bad_issues = validate_markdown_format_gate('bad.md', {'title': 't', 'date': '2026-12-15'}, bad_unclosed)
        self.assertTrue(any('未配对' in item for item in bad_issues), bad_issues)

    def test_conference_inspect_html_enforces_math_fallback_for_new_dates_and_masks_non_currency_dollars(self):
        import protocol_codec as protocols
        author_contract = protocols.contract('api-reader-author-identity')
        author_fp = protocols.schema_fingerprint('api-reader-author-identity')
        md = (
            '---\n'
            'title: "Shell $PATH Audio Tool"\n'
            'date: 2026-12-10\n'
            f'paper_digest_api_reader_author_identity_contract: "{author_contract}"\n'
            f'paper_digest_api_reader_author_identity_schema_fingerprint: "{author_fp}"\n'
            f'paper_digest_api_reader_author_identity_sha256: "{"a" * 64}"\n'
            'paper_digest_api_reader_author_count: 1\n'
            'paper_digest_authors: [{"name": "Alice", "affiliations": ["$Lab"]}]\n'
            '---\n\n'
            '# 📄 Shell \\$PATH Audio Tool\n\n'
            '## 👥 作者与机构\n\n'
            '- Alice：\\$Lab\n\n'
            '## 🧭 深度解读\n\n'
            '正文引用了环境变量 \\$FOO 的配置，以及公式 \\(x + y\\)。\n'
        )
        html_ok = (
            '<html><head><title>Shell PATH Audio Tool</title>'
            '<link rel="canonical" href="https://nanless.github.io/audio-research-portal/posts/test/">'
            '<link rel="stylesheet" href="/katex.min.css"></head>'
            '<body><div class="post-content">'
            '<h1>📄 Shell $PATH Audio Tool</h1>'
            '<h2>👥 作者与机构</h2><ul><li>Alice：$Lab</li></ul>'
            '<h2>🧭 深度解读</h2>'
            '<p>正文引用了环境变量 $FOO 的配置，以及公式 <span class="katex">x + y</span>。</p>'
            '</div></body></html>'
        )
        # Non-currency $PATH / $Lab / $FOO MUST pass via source-bound title/author/prose dollar masks
        conf_gate.inspect_html(md, html_ok, [], 'https://img.example.com')

        # With math-fallback on a post dated >= 2026-11-26, inspect_html MUST reject!
        html_fallback = html_ok.replace(
            '<span class="katex">x + y</span>',
            '<code class="math-fallback">x + y</code>',
        )
        with self.assertRaises(ValueError):
            conf_gate.inspect_html(md, html_fallback, [], 'https://img.example.com')

    def test_review_blog_preflight_crop_gate_blocks_bad_crop_and_exempts_whole_pdf_and_official_html_and_catches_parse_error(self):
        review_blog = _load_module('review_blog_r4', SCRIPTS_DIR / 'review-blog.py')
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir) / 'blog'
            papers_dir = repo / 'static' / 'images' / 'papers' / '2612.00001'
            papers_dir.mkdir(parents=True, exist_ok=True)
            cropped_img = papers_dir / 'figure-1-0123456789abcdef.png'
            whole_pdf_img = papers_dir / 'figure-2-fedcba9876543210.png'
            official_html_img = papers_dir / 'figure-3-1111222233334444.png'
            for p in (cropped_img, whole_pdf_img, official_html_img):
                p.write_bytes(b'\x89PNG\r\n\x1a\nfake')

            page = repo / 'content' / 'posts' / '2026-12-13-paper.md'
            page.parent.mkdir(parents=True, exist_ok=True)
            content = (
                '![图 1](/audio-research-portal/images/papers/2612.00001/figure-1-0123456789abcdef.png)\n\n'
                '> **图片来源：** 原论文 PDF 第 3 页 Figure 1（出版显示裁切）\n\n'
                '![图 2](/audio-research-portal/images/papers/2612.00001/figure-2-fedcba9876543210.png)\n\n'
                '> **图片来源：** 原论文 PDF 第 4 页，本文讨论 Figure 2（完整原页）\n\n'
                '![图 3](/audio-research-portal/images/papers/2612.00001/figure-3-1111222233334444.png)\n'
            )
            page.write_text(content, encoding='utf-8')

            class FakeValidationError(Exception):
                pass

            class FakeModule:
                BASE_PATH = '/audio-research-portal'
                PublishDataValidationError = FakeValidationError

                @staticmethod
                def parse_markdown_images(text):
                    return [
                        {'alt': '图 1', 'url': '/audio-research-portal/images/papers/2612.00001/figure-1-0123456789abcdef.png'},
                        {'alt': '图 2', 'url': '/audio-research-portal/images/papers/2612.00001/figure-2-fedcba9876543210.png'},
                        {'alt': '图 3', 'url': '/audio-research-portal/images/papers/2612.00001/figure-3-1111222233334444.png'},
                    ]

            paper = {
                'arxivId': '2612.00001',
                'apiReaderFigures': [
                    {
                        'ordinal': 1,
                        'assetFilename': 'figure-1-0123456789abcdef.png',
                        'kind': 'pdf_crop',
                        'url': 'https://arxiv.org/pdf/2612.00001#pd-pdf-figure-1',
                    },
                    {
                        'ordinal': 3,
                        'assetFilename': 'figure-3-1111222233334444.png',
                        'url': 'https://arxiv.org/html/2612.00001v1/x3.png',
                    },
                ],
            }

            import figure_crop_quality_gate
            with mock.patch.object(
                figure_crop_quality_gate,
                'assess_figure_crop_edge_quality',
                return_value={'ok': False, 'reasons': ['顶部边缘疑似截断']},
            ) as mock_assess:
                issues = review_blog._preflight_local_figure_crop_issues(
                    FakeModule, repo, page, None, paper
                )
            # Only figure-1 (cropped) should be assessed and flagged; figure-2 (whole PDF page)
            # and figure-3 (locally cached official arXiv HTML figure) MUST be skipped!
            self.assertEqual(mock_assess.call_count, 1)
            self.assertEqual(len(issues), 1)
            self.assertIn('figure-1-0123456789abcdef.png', issues[0])

            # Malformed image markdown raising PublishDataValidationError must be collected as an issue, not crash
            class BadImageModule(FakeModule):
                @staticmethod
                def parse_markdown_images(text):
                    raise FakeValidationError('图片语法损坏')

            err_issues = review_blog._preflight_local_figure_crop_issues(
                BadImageModule, repo, page, content, paper
            )
            self.assertEqual(err_issues, ['2026-12-13-paper.md: 图片语法损坏'])

    def test_generation_template_fingerprint_tracks_reader_tex_symbols_json(self):
        src = (SCRIPTS_DIR / 'publish-to-blog.py').read_text(encoding='utf-8')
        self.assertIn("'config/reader-tex-symbols.json'", src)


if __name__ == '__main__':
    unittest.main()
