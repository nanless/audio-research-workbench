import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))

from conference_publication_gate import Page, inspect_html  # noqa: E402
from markdown_hugo_gate import math_and_emphasis_issues  # noqa: E402


class ConferencePublicationGateStartEndTagTest(unittest.TestCase):
    def test_self_closing_katex_tags_do_not_corrupt_subsequent_code_masking(self):
        # Regression test for smc-2026 aggregate: KaTeX SSR emits self-closing
        # <path .../> and <mspace .../>. Page.handle_startendtag must NOT append
        # duplicate </path> or </mspace> tags that break ClosedFormatNodes and
        # unmask literal `$` inside subsequent <code> blocks.
        html_doc = (
            '<!doctype html><html><head><title>T</title>'
            '<link rel="canonical" href="https://example.com/p/"/></head><body>'
            '<h1>T</h1>'
            '<div class="post-content">'
            '<p><span class="katex"><span class="katex-mathml">'
            '<math><mrow><mi>x</mi><mspace width="0.2em"/></mrow></math>'
            '</span><span class="katex-html"><svg><path d="M0 0L1 1"/></svg></span>'
            '</span></p>'
            '<p>示例命令 <code>d1 $ note "c3 e3" # s "superpiano"</code> 可正常运行。</p>'
            '</div></body></html>'
        )
        page = Page(html_doc)
        body_html = ''.join(page.body_html)
        self.assertNotIn('</path>', body_html)
        self.assertNotIn('</mspace>', body_html)
        issues = math_and_emphasis_issues(body_html, 'HTML', rendered_html=True)
        self.assertEqual(issues, [])

    def test_bare_dollar_outside_code_after_self_closing_svg_still_fails(self):
        html_doc = (
            '<!doctype html><html><head><title>T</title>'
            '<link rel="canonical" href="https://example.com/p/"/></head><body>'
            '<h1>T</h1>'
            '<div class="post-content">'
            '<p><svg><path d="M0 0L1 1"/></svg></p>'
            '<p>此处遗漏未转义的裸数学公式 $x + y = z$ 应报错。</p>'
            '</div></body></html>'
        )
        page = Page(html_doc)
        body_html = ''.join(page.body_html)
        issues = math_and_emphasis_issues(body_html, 'HTML', rendered_html=True)
        self.assertTrue(any('$' in msg for msg in issues), f'Expected bare $ issue, got: {issues}')

    def test_katex_healed_unicode_norm_apostrophe_and_fullwidth_comma_pass(self):
        # Regression test matching audio-research-portal render_katex_formula.html:
        # Unicode U+2016 (‖ -> \|), U+2019 (’ -> '), and U+FF0C (， -> ,) healed
        # during KaTeX SSR error fallback must match source inline formulas.
        md = (
            '---\n'
            'title: "Test"\n'
            'date: 2026-12-14\n'
            '---\n\n'
            r'距离 \(‖VAD_{r}−VAD_{target}‖\)、隐状态 \(h’_t\)、相似度 \(sim(f_{c}(x)，y_{x})≥τ\)、编辑分 \(S_{edit}（d）＝2／（1＋\exp(\gamma \cdot d)）；a－b\) 与比例 \(\rho = 75%\)。'
            '\n'
        )
        html_doc = (
            '<!doctype html><html><head><title>Test</title>'
            '<link rel="canonical" href="https://example.com/posts/test/"/>'
            '<link rel="stylesheet" href="https://example.com/css/katex.min.css"/></head><body>'
            '<h1>Test</h1>'
            '<div class="post-content"><p>'
            '距离 <span class="katex"><span class="katex-mathml"><math>'
            r'<semantics><annotation encoding="application/x-tex">\| VAD_{r}−VAD_{target} \|</annotation></semantics>'
            '</math></span><span class="katex-html">x</span></span>、'
            '隐状态 <span class="katex"><span class="katex-mathml"><math>'
            '<semantics><annotation encoding="application/x-tex">h\'_t</annotation></semantics>'
            '</math></span><span class="katex-html">x</span></span>、'
            '相似度 <span class="katex"><span class="katex-mathml"><math>'
            r'<semantics><annotation encoding="application/x-tex">sim(f_{c}(x), y_{x})≥τ</annotation></semantics>'
            '</math></span><span class="katex-html">x</span></span>、'
            '编辑分 <span class="katex"><span class="katex-mathml"><math>'
            r'<semantics><annotation encoding="application/x-tex">S_{edit}(d)=2/(1+\exp(\gamma \cdot d));a-b</annotation></semantics>'
            '</math></span><span class="katex-html">x</span></span> 与'
            '比例 <span class="katex"><span class="katex-mathml"><math>'
            r'<semantics><annotation encoding="application/x-tex">\rho = 75\%</annotation></semantics>'
            '</math></span><span class="katex-html">x</span></span>。'
            '</p></div></body></html>'
        )
        inspect_html(md, html_doc, [], 'https://example.com/images')

    def test_katex_healed_enumeration_comma_in_inline_formula_pass(self):
        md = (
            '---\n'
            'title: "Test"\n'
            'date: 2026-12-14\n'
            '---\n\n'
            r'子图横轴 \(k=2、4\) 时两条曲线重合。'
            '\n'
        )
        html_doc = (
            '<!doctype html><html><head><title>Test</title>'
            '<link rel="canonical" href="https://example.com/posts/test/"/>'
            '<link rel="stylesheet" href="https://example.com/css/katex.min.css"/></head><body>'
            '<h1>Test</h1>'
            '<div class="post-content"><p>'
            '子图横轴 <span class="katex"><span class="katex-mathml"><math>'
            r'<semantics><annotation encoding="application/x-tex">k=2,4</annotation></semantics>'
            '</math></span><span class="katex-html">x</span></span> 时两条曲线重合。'
            '</p></div></body></html>'
        )
        inspect_html(md, html_doc, [], 'https://example.com/images')

    def test_katex_mutated_formula_still_fails(self):
        md = (
            '---\n'
            'title: "Test"\n'
            'date: 2026-12-14\n'
            '---\n\n'
            r'距离 \(‖VAD_{r}−VAD_{target}‖\)。'
            '\n'
        )
        html_doc = (
            '<!doctype html><html><head><title>Test</title>'
            '<link rel="canonical" href="https://example.com/posts/test/"/>'
            '<link rel="stylesheet" href="https://example.com/css/katex.min.css"/></head><body>'
            '<h1>Test</h1>'
            '<div class="post-content"><p>'
            '距离 <span class="katex"><span class="katex-mathml"><math>'
            r'<semantics><annotation encoding="application/x-tex">\| OTHER \|</annotation></semantics>'
            '</math></span></span>。'
            '</p></div></body></html>'
        )
        with self.assertRaisesRegex(ValueError, 'HTML 公式内容丢失/被 Markdown 改写'):
            inspect_html(md, html_doc, [], 'https://example.com/images')


if __name__ == '__main__':
    unittest.main()
