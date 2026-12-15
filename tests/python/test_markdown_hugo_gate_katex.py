"""KaTeX SSR (`<span class="katex[-display]">`) & MathML (`<math>`) format-gate tests."""
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from html.parser import HTMLParser
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import markdown_hugo_gate as gate


KATEX_INLINE_DOLLAR = (
    '<span class="katex">'
    '<span class="katex-mathml">'
    '<math xmlns="http://www.w3.org/1998/Math/MathML">'
    '<semantics><mrow><mtext>$100</mtext></mrow>'
    '<annotation encoding="application/x-tex">\\text{\\$100}</annotation>'
    '</semantics></math></span>'
    '<span class="katex-html" aria-hidden="true">'
    '<span class="base">'
    '<span class="strut" style="height:0.8056em;vertical-align:-0.0556em;"></span>'
    '<span class="mord text"><span class="mord">$100</span></span>'
    '</span></span></span>'
)

KATEX_DISPLAY_DOLLAR_AND_SVG = (
    '<span class="katex-display">'
    '<span class="katex">'
    '<span class="katex-mathml">'
    '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">'
    '<semantics><mrow><mfrac><mrow><mtext>$50</mtext></mrow>'
    '<msup><mi>x</mi><mrow><mo>∗</mo><mo>∗</mo></mrow></msup></mfrac>'
    '<mspace width="0.1667em"/></mrow>'
    '<annotation encoding="application/x-tex">\\frac{\\text{\\$50}}{x^{**}}</annotation>'
    '</semantics></math></span>'
    '<span class="katex-html" aria-hidden="true">'
    '<span class="base">'
    '<span class="mord">$50</span>'
    '<span class="hide-tail"><svg xmlns="http://www.w3.org/2000/svg" width="10em" height="1em">'
    '<path d="M0 0 L10 10"/></svg></span>'
    '</span></span></span></span>'
)

STANDALONE_MATHML_DOLLAR = (
    '<math xmlns="http://www.w3.org/1998/Math/MathML">'
    '<semantics><mrow><mtext>$50</mtext><mo>+</mo><mi>x</mi></mrow>'
    '<annotation encoding="application/x-tex">\\text{\\$50} + x</annotation>'
    '</semantics></math>'
)


def _run_rendered_gate(body_html, markdown_body='正文说明。'):
    page = (
        '<!doctype html><html><head><title>KaTeX Reader</title></head>'
        '<body><article><div class="post-content">'
        f'{body_html}'
        '</div></article></body></html>'
    )
    with tempfile.TemporaryDirectory(prefix='pd-katex-gate-') as tmp:
        output = Path(tmp)
        target = output / 'posts' / 'katex-reader' / 'index.html'
        target.parent.mkdir(parents=True)
        target.write_text(page, encoding='utf-8')
        artifact = {
            'path': 'katex-reader.md',
            'frontmatter': {
                'title': 'KaTeX Reader',
                'paper_digest_api_reader_contract': 'beginner-researcher-v3',
            },
            'body': markdown_body,
        }
        return gate.validate_hugo_rendered_html_gate(output, [artifact])


class KaTeXRenderedHtmlGateTests(unittest.TestCase):
    def test_valid_katex_inline_display_and_mathml_pass_rendered_gate(self):
        single_quoted = (
            "<span class='katex'><span class='katex-html' aria-hidden='true'>"
            "<span class='base'><span class='mord'>$100</span></span></span></span>"
        )
        multi_class = (
            '<span class="math-inline katex extra">'
            '<span class="katex-html"><span class="mord">\\$100</span></span></span>'
        )
        body_html = (
            f'<p>行内公式 {KATEX_INLINE_DOLLAR}，单引号 {single_quoted}，多类 {multi_class}。</p>'
            f'{KATEX_DISPLAY_DOLLAR_AND_SVG}'
            f'<p>纯 MathML {STANDALONE_MATHML_DOLLAR}。</p>'
            '<p>降级代码 <code class="math-fallback">\\text{\\$100}</code>。</p>'
        )
        self.assertEqual(gate.math_and_emphasis_issues(body_html, 'HTML', rendered_html=True), [])
        self.assertEqual(_run_rendered_gate(body_html), [])
        # Masking must preserve exact byte length and line breaks.
        masked = gate.mask_closed_code_for_format_gate(body_html, rendered_html=True)
        self.assertEqual(len(masked), len(body_html))
        self.assertNotIn('$100', masked)
        self.assertNotIn('$50', masked)
        self.assertNotIn('**', masked)

    def test_bare_dollar_outside_katex_or_mathml_still_fails(self):
        for body_html in (
            f'<p>{KATEX_INLINE_DOLLAR} 以及裸价格 $100。</p>',
            f'<p>裸价格 $100 以及 {KATEX_INLINE_DOLLAR}。</p>',
            f'{KATEX_DISPLAY_DOLLAR_AND_SVG}<p>公式外裸美元 $100。</p>',
            f'<p>{STANDALONE_MATHML_DOLLAR} 外侧 $100。</p>',
            '<p>纯正文里的裸 $100。</p>',
        ):
            with self.subTest(body_html=body_html[:60]):
                issues = _run_rendered_gate(body_html)
                self.assertTrue(any('包含裸 $' in item for item in issues), issues)

    def test_unclosed_katex_and_math_fail_closed(self):
        adversarial = [
            '<p><span class="katex"><span>nested</span> $100</p>',
            '<p><span class="katex"><span>$100</span></p>',
            '<span class="katex"><span>$100</span>',
            '<span class="katex">$100',
            '<span class="katex-display"><span class="katex">$100</span>',
            '<span class="katex"/>$100',
            '<p><span class="katex"><span>ok</span><span/>$100</span></p>',
            '<p><math><mtext>$100</mtext></p>',
            '<math><mtext>$100</mtext>',
            '<math><math><mtext>$100</mtext></math> $200',
            '<p><span class="katex">$100</span extra></p>',
            '<p><span class="katex"><span>ok</span bad>$100</span></p>',
        ]
        for snippet in adversarial:
            with self.subTest(snippet=snippet):
                issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in issues), (snippet, issues))
                gate_issues = _run_rendered_gate(snippet)
                self.assertTrue(any('包含裸 $' in item for item in gate_issues), (snippet, gate_issues))

    def test_fake_classes_forbidden_nesting_and_escaped_markup_fail_closed(self):
        adversarial = [
            '<p><span class="my-katex-fake">$100</span></p>',
            '<p><span class="not-katex">$100</span></p>',
            '<p><span class="katex-display-fake">$100</span></p>',
            '<p><span class="katex-html">$100</span></p>',
            '<p><span class="katex" class="other">$100</span></p>',
            '<p><span class="katex"><p>$100</p></span></p>',
            '<p><span class="katex"><code>$50</code> $100</span></p>',
            '<p><math><code>$50</code></math></p>',
            '<p><math><p>$50</p></math></p>',
            '<script><span class="katex">$100</span></script>',
            '<script><math><mtext>$100</mtext></math></script>',
            '<p><span class="katex"><!-- comment -->$100</span></p>',
            '<p><!-- <span class="katex"> -->$100<!-- </span> --></p>',
            '<p>&lt;span class="katex"&gt;$100&lt;/span&gt;</p>',
            '<p><span data-note="class=&quot;katex&quot;">$100</span></p>',
            # Masking KaTeX inside a td must not manufacture a fake plain currency cell.
            '<table><tr><td>$0.2<span class="katex"><span class="katex-html"><span class="mord">x</span></span></span></td></tr></table>',
        ]
        for snippet in adversarial:
            with self.subTest(snippet=snippet):
                issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in issues), (snippet, issues))

    def test_katex_error_and_merror_are_never_masked_and_rejected_by_gate(self):
        for snippet, expected_marker in (
            ('<p><span class="katex-error" title="ParseError">$100</span></p>', 'katex-error'),
            ('<p><span class="katex"><span class="katex-error">$100</span></span></p>', 'katex-error'),
            ('<p><span class="KATEX-ERROR">$100</span></p>', 'katex-error'),
            ('<p><span class="katex"><span class="KaTeX-Error">$100</span></span></p>', 'katex-error'),
            ('<p><span class="katex-error" class="safe">$100</span></p>', 'katex-error'),
            ('<p><span class="safe" class="katex-error">$100</span></p>', 'katex-error'),
            ('<p><math><merror><mtext>$100</mtext></merror></math></p>', '<merror>'),
            ('<p><span class="katex"><math><merror><mtext>$100</mtext></merror></math></span></p>', '<merror>'),
        ):
            with self.subTest(snippet=snippet):
                math_issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in math_issues), (snippet, math_issues))
                self.assertTrue(
                    any('数学渲染包含错误' in item and expected_marker in item for item in math_issues),
                    (snippet, math_issues),
                )
                gate_issues = _run_rendered_gate(snippet)
                err_hits = [item for item in gate_issues if '数学渲染包含错误' in item and expected_marker in item]
                self.assertEqual(len(err_hits), 1, (snippet, gate_issues))
        # Even without a bare dollar, <merror> / katex-error (incl. uppercase, duplicate class,
        # and after unclosed <code>/<pre>) must fail both math_and_emphasis_issues AND rendered gate!
        for snippet, expected_marker in (
            ('<p><span class="katex-error">\\badcmd</span></p>', 'katex-error'),
            ('<p><span class="KATEX-ERROR">\\badcmd</span></p>', 'katex-error'),
            ('<p><span class="katex-error" class="safe">\\badcmd</span></p>', 'katex-error'),
            ('<p><math><merror><mtext>bad</mtext></merror></math></p>', '<merror>'),
            ('<p><code>unclosed<merror><mtext>bad</mtext></merror></p>', '<merror>'),
            ('<p><pre>unclosed<span class="katex-error">bad</span></p>', 'katex-error'),
            ('<p><code><merror>bad</merror></code></p>', '<merror>'),
        ):
            with self.subTest(plain_error=snippet):
                direct_issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(
                    any('数学渲染包含错误' in item and expected_marker in item for item in direct_issues),
                    (snippet, direct_issues),
                )
                gate_issues = _run_rendered_gate(snippet)
                err_hits = [item for item in gate_issues if '数学渲染包含错误' in item and expected_marker in item]
                self.assertEqual(len(err_hits), 1, (snippet, gate_issues))
        # Escaped literal examples inside <code> must not trigger false error reports.
        self.assertEqual(_run_rendered_gate('<p><code>&lt;merror&gt;</code></p>'), [])
        # Parser failure inside _rendered_math_error_issues must fail closed.
        with mock.patch.object(HTMLParser, 'feed', side_effect=RuntimeError('boom')):
            fail_closed = gate._rendered_math_error_issues('<p><merror>x</merror></p>', 'HTML')
            self.assertEqual(fail_closed, ['HTML Hugo HTML 数学渲染错误节点解析失败'])

    def test_r1_adversarial_cdata_outer_invalidation_svg_math_and_katex_payload(self):
        # Finding #2: <![CDATA[...]]> in ClosedFormatNodes and decl/pi/CDATA in CurrencyCells
        for snippet in (
            '<p><code><![CDATA[$100]]></code></p>',
            '<p><span class="katex"><span class="katex-html"><![CDATA[$100]]></span></span></p>',
            '<p><math><mtext><![CDATA[$100]]></mtext></math></p>',
            '<table><tr><td>$0.2<![CDATA[x]]></td></tr></table>',
            '<table><tr><td>$0.2<!DOCTYPE x></td></tr></table>',
            '<table><tr><td>$0.2<?pi?></td></tr></table>',
        ):
            with self.subTest(finding='cdata_decl_pi', snippet=snippet):
                issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in issues), (snippet, issues))

        # Finding #3: corrupted outer format container propagates downward, while sibling isolation holds
        for snippet in (
            '<pre><p>bad</p><code>$100</code></pre>',
            '<span class="katex-display"><p>bad</p><span class="katex"><span class="katex-html">$100</span></span></span>',
            '<span class="katex-display"><!-- c --><math><mtext>$100</mtext></math></span>',
            '<span class="katex-display"><span>ok</span bad><span class="katex"><span class="katex-html">$100</span></span></span>',
            '<span class="katex"><code>$100</code></span>',
        ):
            with self.subTest(finding='outer_invalidation', snippet=snippet):
                issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in issues), (snippet, issues))
        # Sibling isolation: a malformed non-ancestor sibling does not break a clean code sibling.
        self.assertEqual(
            gate.math_and_emphasis_issues('<p><i>x</i bad><code>$100</code></p>', 'HTML', rendered_html=True),
            [],
        )

        # Finding #5: <svg> is a forbidden ancestor for <math>
        for snippet in (
            '<svg><math><mtext>$100</mtext></math></svg>',
            '<svg><foreignObject><math><mtext>$100</mtext></math></foreignObject></svg>',
        ):
            with self.subTest(finding='svg_math', snippet=snippet):
                issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in issues), (snippet, issues))

        # Finding #7: bare <span class="katex"> without real KaTeX payload descendant is NEVER masked
        for snippet in (
            '<p><span class="katex">$100</span></p>',
            '<p><span class="katex">$100 **residual**</span></p>',
            '<p><span class="katex"><span>$100</span></span></p>',
            '<p><span class="katex katex-html">$100</span></p>',
            '<p><span class="katex-display"><span class="katex">$100</span></span></p>',
        ):
            with self.subTest(finding='katex_payload', snippet=snippet):
                issues = gate.math_and_emphasis_issues(snippet, 'HTML', rendered_html=True)
                self.assertTrue(any('包含裸 $' in item for item in issues), (snippet, issues))
        bare_bold = _run_rendered_gate('<p><span class="katex">$100 **residual**</span></p>')
        self.assertTrue(any('包含裸 $' in item for item in bare_bold), bare_bold)
        self.assertTrue(any('残留 Markdown 加粗标记' in item for item in bare_bold), bare_bold)

    def test_raw_markdown_mode_never_masks_katex_or_mathml_html(self):
        for raw_md in (
            KATEX_INLINE_DOLLAR,
            KATEX_DISPLAY_DOLLAR_AND_SVG,
            STANDALONE_MATHML_DOLLAR,
            '<span class="katex">$100</span>',
            '<math><mtext>$100</mtext></math>',
        ):
            with self.subTest(raw_md=raw_md[:50]):
                issues = gate.math_and_emphasis_issues(raw_md, 'Markdown', rendered_html=False)
                self.assertTrue(any('包含裸 $' in item for item in issues), (raw_md, issues))

    def test_linear_time_on_50000_nested_and_unclosed_katex_tags(self):
        unclosed = '<span class="katex">' * 50000 + '$100'
        t0 = time.monotonic()
        unclosed_issues = gate.math_and_emphasis_issues(unclosed, 'perf-unclosed', rendered_html=True)
        elapsed_unclosed = time.monotonic() - t0
        self.assertTrue(any('包含裸 $' in item for item in unclosed_issues), unclosed_issues)
        self.assertLess(elapsed_unclosed, 5.0, f'50k unclosed took {elapsed_unclosed:.2f}s')

        closed = (
            '<span class="katex">' * 50000
            + '<span class="katex-html"><span class="mord">$100</span></span>'
            + '</span>' * 50000
        )
        t1 = time.monotonic()
        closed_issues = gate.math_and_emphasis_issues(closed, 'perf-closed', rendered_html=True)
        elapsed_closed = time.monotonic() - t1
        self.assertEqual(closed_issues, [])
        self.assertLess(elapsed_closed, 5.0, f'50k closed took {elapsed_closed:.2f}s')

        unclosed_math = '<math>' * 50000 + '$100'
        t2 = time.monotonic()
        math_issues = gate.math_and_emphasis_issues(unclosed_math, 'perf-math', rendered_html=True)
        elapsed_math = time.monotonic() - t2
        self.assertTrue(any('包含裸 $' in item for item in math_issues), math_issues)
        self.assertLess(elapsed_math, 5.0, f'50k unclosed math took {elapsed_math:.2f}s')

    @unittest.skipUnless(shutil.which('hugo'), 'Hugo not installed')
    def test_real_hugo_katex_ssr_passes_rendered_html_gate_and_catches_bare_dollar(self):
        body = (
            '行内成本公式为 \\(\\text{\\$100} + \\sqrt{x}\\)。\n\n'
            '\\[\\frac{\\text{\\$50}}{x^{**}}\\]\n'
        )
        with tempfile.TemporaryDirectory(prefix='pd-real-hugo-katex-') as tmp:
            root = Path(tmp)
            (root / 'content/posts').mkdir(parents=True)
            (root / 'layouts/_default/_markup').mkdir(parents=True)
            (root / 'hugo.toml').write_text(
                r'''baseURL = "https://example.invalid/"
[markup.goldmark.extensions.passthrough]
enable = true
[markup.goldmark.extensions.passthrough.delimiters]
block = [['\[', '\]']]
inline = [['\(', '\)']]
''',
                encoding='utf-8',
            )
            (root / 'layouts/_default/single.html').write_text(
                '<!doctype html><html><head><title>{{ .Title }}</title></head>'
                '<body><article><div class="post-content">{{ .Content }}</div></article></body></html>',
                encoding='utf-8',
            )
            (root / 'layouts/_default/_markup/render-passthrough.html').write_text(
                '{{ $opts := dict "output" "htmlAndMathml" "displayMode" (eq .Type "block") }}'
                '{{ with try (transform.ToMath .Inner $opts) }}'
                '{{ with .Err }}<code class="math-fallback">{{ $.Inner }}</code>{{ else }}{{ .Value }}{{ end }}'
                '{{ end }}',
                encoding='utf-8',
            )
            (root / 'content/posts/katex-ssr.md').write_text(
                '---\ntitle: "KaTeX SSR Test"\n---\n\n' + body,
                encoding='utf-8',
            )
            subprocess.run(
                ['hugo', '--source', str(root), '--destination', str(root / 'public'), '--quiet'],
                check=True, capture_output=True, text=True, timeout=30,
            )
            out_file = root / 'public/posts/katex-ssr/index.html'
            rendered = out_file.read_text(encoding='utf-8')
            self.assertIn('class="katex"', rendered)
            self.assertIn('class="katex-display"', rendered)
            self.assertIn('$100', rendered)
            self.assertIn('$50', rendered)
            artifact = {
                'path': 'posts/katex-ssr.md',
                'frontmatter': {
                    'title': 'KaTeX SSR Test',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': body,
            }
            self.assertEqual(gate.validate_hugo_rendered_html_gate(root / 'public', [artifact]), [])
            # Injecting a bare $100 outside KaTeX must still fail closed.
            out_file.write_text(rendered.replace('</div>', '<p>正文裸价 $100</p></div>'), encoding='utf-8')
            issues = gate.validate_hugo_rendered_html_gate(root / 'public', [artifact])
            self.assertTrue(any('包含裸 $' in item for item in issues), issues)


class KaTeXDisplayFormulaExtractionTests(unittest.TestCase):
    def test_extracts_valid_katex_display_and_block_fallback_formulas(self):
        html_doc = (
            f'<p>行内 {KATEX_INLINE_DOLLAR} 和行内降级 <code class="math-fallback">inline_only</code>。</p>'
            f'{KATEX_DISPLAY_DOLLAR_AND_SVG}'
            '<div><code class="math-fallback">k^* = 1.\\vskip-5.0pt</code></div>'
            '<blockquote><code class="math-fallback">a &amp;lt; b &#43; c</code></blockquote>'
            '<details><summary>展开</summary><code class="math-fallback">d = 2</code></details>'
            # R2 P1 #2: top-level heading anchor span / script / audio in separate block runs
            # must not falsely drop legitimate block math-fallback formulas.
            '<span id="paper-title" aria-hidden="true"></span>'
            '<script>console.log(1)</script>'
            '<p>正文段落</p><code class="math-fallback">e = 3.\\vskip-5pt</code><audio controls></audio>'
        )
        extracted = gate.extract_rendered_display_formulas(html_doc)
        self.assertEqual(
            extracted,
            [
                r'\frac{\text{\$50}}{x^{**}}',
                r'k^* = 1.\vskip-5.0pt',
                'a &lt; b + c',
                'd = 2',
                r'e = 3.\vskip-5pt',
            ],
        )

    def test_rejects_inline_hidden_malformed_and_spoofed_display_formulas(self):
        adversarial = [
            # Inline KaTeX (no katex-display)
            f'<p>{KATEX_INLINE_DOLLAR}</p>',
            # katex-display missing display="block" on <math>
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true"><span class="mord">x</span></span>'
            '</span></span>',
            # Missing <span class="katex-html">
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span></span></span>',
            # Hidden katex-html via display:none
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" style="display:none">x</span></span></span>',
            # <semantics> with annotation only (no visual MathML child)
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true">x</span></span></span>',
            # Duplicate annotation inside one katex-display
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi>'
            '<annotation encoding="application/x-tex">x</annotation>'
            '<annotation encoding="application/x-tex">y</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true">x</span></span></span>',
            # Nested inside hidden / aria-hidden / script / template / pre / code / katex-error
            f'<div hidden>{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<div style="display:none">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<div aria-hidden="true">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<script>{KATEX_DISPLAY_DOLLAR_AND_SVG}</script>',
            f'<template>{KATEX_DISPLAY_DOLLAR_AND_SVG}</template>',
            f'<pre>{KATEX_DISPLAY_DOLLAR_AND_SVG}</pre>',
            f'<code>{KATEX_DISPLAY_DOLLAR_AND_SVG}</code>',
            f'<span class="katex-error">{KATEX_DISPLAY_DOLLAR_AND_SVG}</span>',
            f'<div class="a" class="b">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            # Nested katex-display inside katex-display
            f'<span class="katex-display">{KATEX_DISPLAY_DOLLAR_AND_SVG}</span>',
            # Comment / <merror> / katex-error / forbidden tag / unclosed / bad close inside katex-display
            KATEX_DISPLAY_DOLLAR_AND_SVG.replace('<semantics>', '<!-- c --><semantics>'),
            KATEX_DISPLAY_DOLLAR_AND_SVG.replace('<mi>x</mi>', '<merror><mtext>x</mtext></merror>'),
            KATEX_DISPLAY_DOLLAR_AND_SVG.replace('<span class="mord">$50</span>', '<span class="katex-error">$50</span>'),
            KATEX_DISPLAY_DOLLAR_AND_SVG.replace('<span class="mord">$50</span>', '<p>$50</p>'),
            KATEX_DISPLAY_DOLLAR_AND_SVG[:-7],
            KATEX_DISPLAY_DOLLAR_AND_SVG[:-7] + '</span bad>',
            # Inline / nested / hidden / malformed math-fallback
            '<p><code class="math-fallback">x = 1</code></p>',
            '<table><tr><td><code class="math-fallback">x = 1</code></td></tr></table>',
            '<h2><code class="math-fallback">x = 1</code></h2>',
            '<pre><code class="math-fallback">x = 1</code></pre>',
            '<div hidden><code class="math-fallback">x = 1</code></div>',
            '<code class="math-fallback"><span>x = 1</span></code>',
            '<code class="math-fallback"><!-- c -->x = 1</code>',
            '<code class="math-fallback" class="dup">x = 1</code>',
            '<code class="math-fallback">x = 1',
            '<code class="math-fallback">x = 1</code bad>',
            # R1 P1 #1: self-closing non-void HTML tags cannot bypass ancestor guards
            f'<div hidden/>{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<div style="display:none"/>{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<template/>{KATEX_DISPLAY_DOLLAR_AND_SVG}</template>',
            f'<script/>{KATEX_DISPLAY_DOLLAR_AND_SVG}</script>',
            f'<span class="katex-error"/>{KATEX_DISPLAY_DOLLAR_AND_SVG}</span>',
            f'<svg/>{KATEX_DISPLAY_DOLLAR_AND_SVG}</svg>',
            '<p/><code class="math-fallback">x = 1</code></p>',
            '<span class="katex-display"/>',
            '<code class="math-fallback"/>',
            # R1 P1 #2: mismatched end-tag unwinding cannot escape hidden/inert/foreign/rawtext barriers
            f'<div><template></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</template>',
            f'<div><noscript></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</noscript>',
            f'<div><svg></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</svg>',
            f'<div><math></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</math>',
            f'<div><pre></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</pre>',
            f'<div><code></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</code>',
            f'<div hidden><math><mtext></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</mtext></math>',
            # R1 P1 #3: inline sibling text/phrasing, empty fallback, disallowed ancestor
            '<ul><li>see <code class="math-fallback">x = 1</code></li></ul>',
            '<ul><li><code class="math-fallback">x = 1</code> trailing</li></ul>',
            '<ul><li><em>note</em><code class="math-fallback">x = 1</code></li></ul>',
            '<div>see <code class="math-fallback">x = 1</code></div>',
            '<div><span class="katex">x</span><code class="math-fallback">x = 1</code></div>',
            '<i><div><code class="math-fallback">x = 1</code></div></i>',
            '<div><code class="math-fallback"></code></div>',
            '<div><code class="math-fallback">   </code></div>',
            # R1 P1 #4: strict KaTeX display skeleton & visibility invariants
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true"></span></span></span>',
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" style="display:none">x</span>'
            '<span class="katex-html" aria-hidden="true">x</span></span></span>',
            KATEX_DISPLAY_DOLLAR_AND_SVG.replace('<span class="base">', '<span class="base" style="display:none">'),
            KATEX_DISPLAY_DOLLAR_AND_SVG.replace('<mi>x</mi>', '<mi hidden>x</mi>'),
            '<span class="katex-display">SPOOF' + KATEX_DISPLAY_DOLLAR_AND_SVG[len('<span class="katex-display">'):],
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math><math><semantics><mi>y</mi><annotation encoding="application/x-tex">y</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true">x</span></span></span>',
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mrow><mi>x</mi><annotation encoding="application/x-tex">y</annotation></mrow>'
            '<annotation encoding="application/x-tex">x</annotation></semantics></math></span>'
            '<span class="katex-html" aria-hidden="true">x</span></span></span>',
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true"><span class="katex">x</span></span>'
            '</span></span>',
            # R1 P2 #5: inline containers and inline katex cannot wrap katex-display
            f'<p>{KATEX_DISPLAY_DOLLAR_AND_SVG}</p>',
            f'<td>{KATEX_DISPLAY_DOLLAR_AND_SVG}</td>',
            f'<p><span class="katex">{KATEX_DISPLAY_DOLLAR_AND_SVG}</span></p>',
            # R1 P2 #6: CSS comments, visibility:collapse, whitespace aria-hidden
            f'<div style="display/*x*/:none">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<div style="visibility:collapse">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<div style="content-visibility:hidden">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            f'<div aria-hidden=" true ">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>',
            # R2 P2 #3: HTML5 scope barriers (object/marquee/applet/caption/td/th)
            f'<div><object data="x"></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</object>',
            f'<div><marquee></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</marquee>',
            f'<div><applet></div>{KATEX_DISPLAY_DOLLAR_AND_SVG}</applet>',
            # R2 P2 #4: empty <svg></svg> or <defs>-only <svg> in katex-html has 0 visible pixels
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true"><svg></svg></span></span></span>',
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true">'
            '<svg><defs><path d="M0 0 L10 10"/></defs></svg></span></span></span>',
            # R3 P2 #1: raw text inside <svg> or <svg><defs> renders 0 visible pixels
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true">'
            '<svg>unrendered</svg></span></span></span>',
            '<span class="katex-display"><span class="katex"><span class="katex-mathml">'
            '<math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation>'
            '</semantics></math></span><span class="katex-html" aria-hidden="true">'
            '<svg><defs>unrendered</defs></svg></span></span></span>',
        ]
        for snippet in adversarial:
            with self.subTest(snippet=snippet[:90]):
                self.assertEqual(gate.extract_rendered_display_formulas(snippet), [], snippet)

    def test_parser_failure_returns_none_and_linear_time_on_50000_tags(self):
        with mock.patch.object(HTMLParser, 'feed', side_effect=RuntimeError('boom')):
            self.assertIsNone(gate.extract_rendered_display_formulas(KATEX_DISPLAY_DOLLAR_AND_SVG))
        stress = '<span class="katex-display">' * 25000 + '</div>' * 25000
        t0 = time.monotonic()
        self.assertEqual(gate.extract_rendered_display_formulas(stress), [])
        self.assertLess(time.monotonic() - t0, 5.0)
        # R2 P1 #1: unclosed CSS comments inside style= must stay strictly O(n)
        css_stress = '<div style="' + ('/*a' * 40000) + f'">{KATEX_DISPLAY_DOLLAR_AND_SVG}</div>'
        t1 = time.monotonic()
        self.assertEqual(
            gate.extract_rendered_display_formulas(css_stress),
            [r'\frac{\text{\$50}}{x^{**}}'],
        )
        self.assertLess(time.monotonic() - t1, 2.0)

    def test_math_fallback_ci_gate_blocks_pages_on_or_after_2026_11_26_and_preserves_legacy(self):
        import datetime

        inline_fb = '<p>行内降级 <code class="math-fallback">\\upphi</code>。</p>'
        block_fb = '<div><code class="math-fallback">k^* = 1.\\vskip-5.0pt</code></div>'
        valid_only = f'<p>正常 {KATEX_INLINE_DOLLAR}</p>{KATEX_DISPLAY_DOLLAR_AND_SVG}'
        escaped_literal = '<p><code>&lt;code class="math-fallback"&gt;x&lt;/code&gt;</code></p>'

        # allow_math_fallback=False must reject block math-fallback while keeping katex-display.
        self.assertEqual(
            gate.extract_rendered_display_formulas(KATEX_DISPLAY_DOLLAR_AND_SVG + block_fb, allow_math_fallback=False),
            [r'\frac{\text{\$50}}{x^{**}}'],
        )
        self.assertEqual(
            gate.extract_rendered_display_formulas(block_fb, allow_math_fallback=False),
            [],
        )

        def run_with_date(body_html, *, fm_date=None, source_path='katex-reader.md',
                          head_extra='', is_reader=True):
            page = (
                f'<!doctype html><html><head><title>KaTeX Reader</title>{head_extra}</head>'
                f'<body><article><div class="post-content">{body_html}</div></article></body></html>'
            )
            with tempfile.TemporaryDirectory(prefix='pd-katex-date-gate-') as tmp:
                output = Path(tmp)
                stem = Path(source_path).stem
                target = output / 'posts' / stem / 'index.html'
                target.parent.mkdir(parents=True)
                target.write_text(page, encoding='utf-8')
                fm = {'title': 'KaTeX Reader'}
                if is_reader:
                    fm['paper_digest_api_reader_contract'] = 'beginner-researcher-v3'
                if fm_date is not None:
                    fm['date'] = fm_date
                artifact = {'path': source_path, 'frontmatter': fm, 'body': '正文说明。'}
                return gate.validate_hugo_rendered_html_gate(output, [artifact])

        # date >= 2026-11-26 (string, ISO-8601, datetime.date, filename slug, HTML meta) -> BLOCKED
        for label, kwargs in (
            ('fm-2026-11-26-inline', {'fm_date': '2026-11-26'}),
            ('fm-2026-11-26-iso8601', {'fm_date': '2026-11-26T08:00:00+08:00'}),
            ('fm-2026-11-26-quoted-iso8601', {'fm_date': '"2026-11-26T08:00:00+08:00"'}),
            ('fm-2026-12-09-date-obj', {'fm_date': datetime.date(2026, 12, 9)}),
            ('slug-2026-11-26', {'source_path': 'posts/2026-11-26-paper.md'}),
            ('meta-published-time', {'head_extra': '<meta property="article:published_time" content="2026-11-26T08:00:00+08:00">'}),
            ('index-page-2026-12-01', {'fm_date': '2026-12-01', 'source_path': 'posts/2026-12-01.md', 'is_reader': False}),
            ('index-page-meta-only', {
                'source_path': 'posts/daily-summary.md',
                'head_extra': '<meta property="article:published_time" content="2026-11-26T08:00:00+08:00">',
                'is_reader': False,
            }),
        ):
            for snippet in (inline_fb, block_fb):
                with self.subTest(label=label, snippet=snippet[:30]):
                    issues = run_with_date(snippet, **kwargs)
                    self.assertTrue(any('math-fallback' in item for item in issues), (label, issues))

        # Valid KaTeX SSR and escaped literal text pass on date >= 2026-11-26.
        self.assertEqual(run_with_date(valid_only, fm_date='2026-12-09'), [])
        self.assertEqual(run_with_date(escaped_literal, fm_date='2026-12-09'), [])

        # Legacy pages (< 2026-11-26, including ISO-8601) and undated cold-replay fixtures still pass.
        for legacy_kw in (
            {'fm_date': '2026-11-25'},
            {'fm_date': '2026-11-25T23:59:59+08:00'},
            {'source_path': 'posts/2026-10-15-old.md'},
            {},
        ):
            for snippet in (inline_fb, block_fb):
                with self.subTest(legacy=legacy_kw, snippet=snippet[:30]):
                    self.assertEqual(run_with_date(snippet, **legacy_kw), [])

        # publish-to-blog.py v4 display-formula wrapper also rejects math-fallback on date >= 2026-11-26.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_publish_to_blog import publish_to_blog as publisher
        tex_fb = r'k^* = 1.\vskip-5.0pt'
        for date_val, expect_blocked in (('2026-11-25', False), ('2026-11-26', True)):
            with tempfile.TemporaryDirectory(prefix='pd-katex-v4-date-') as tmp:
                output = Path(tmp)
                target = output / 'posts' / 'v4-fallback-check' / 'index.html'
                target.parent.mkdir(parents=True)
                target.write_text(
                    f'<html><body><div class="post-content"><h2>深度解读</h2>'
                    f'<code class="math-fallback">{tex_fb}</code></div></body></html>',
                    encoding='utf-8',
                )
                artifact = {
                    'path': '/tmp/v4-fallback-check.md',
                    'frontmatter': {
                        'title': 'V4 Fallback Date Check',
                        'date': date_val,
                        'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                        'paper_digest_api_reader_source_binding_contract': 'api-reader-source-bindings-v4',
                        'paper_digest_api_reader_source_formula_count': 1,
                    },
                    'body': f'## 深度解读\n\n\\[{tex_fb}\\]\n',
                }
                v4_issues = publisher.validate_hugo_rendered_html_gate(output, [artifact])
                if expect_blocked:
                    self.assertTrue(any('math-fallback' in item for item in v4_issues), v4_issues)
                    self.assertTrue(any('第 1 个展示公式' in item for item in v4_issues), v4_issues)
                else:
                    self.assertEqual(v4_issues, [])

    @unittest.skipUnless(shutil.which('hugo'), 'Hugo not installed')
    def test_real_hugo_katex_ssr_sanitized_fullwidth_and_escaped_stars_pass_while_invalid_latex_fails(self):
        import publish_common

        raw_good = (
            '连续参数归一化到 \\(［0，1］\\) 再映射到 \\(［-1，1］\\)，显式锚定取 \\(s_{S} ＜ s_{T}\\)。\n\n'
            '标记规则为 \\(* p \\le 0.05\\)、\\(*\\* p \\le 0.01\\)、\\(*\\*\\* p \\lt  0.001\\)。\n'
        )
        sanitized_good = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(raw_good)
        )
        bad_latex = '非法命令测试：\\(\\definitelynotakatexcommand{x}\\)。\n'

        with tempfile.TemporaryDirectory(prefix='pd-real-hugo-ismir-math-') as tmp:
            root = Path(tmp)
            (root / 'content' / 'posts').mkdir(parents=True)
            (root / 'layouts' / '_default' / '_markup').mkdir(parents=True)
            (root / 'hugo.toml').write_text(
                'baseURL = "https://example.test/"\n'
                '[markup.goldmark.extensions.passthrough]\n'
                'enable = true\n'
                '[markup.goldmark.extensions.passthrough.delimiters]\n'
                'block = [["\\\\[", "\\\\]"], ["$$", "$$"]]\n'
                'inline = [["\\\\(", "\\\\)"]]\n',
                encoding='utf-8',
            )
            (root / 'layouts' / '_default' / 'single.html').write_text(
                '<html><head><title>{{ .Title }}</title></head>'
                '<body><div class="post-content">{{ .Content }}</div></body></html>',
                encoding='utf-8',
            )
            (root / 'layouts' / '_default' / '_markup' / 'render-passthrough.html').write_text(
                '{{- $inner := .Inner -}}\n'
                '{{- $opts := dict "displayMode" (eq .Type "block") "output" "htmlAndMathml" "throwOnError" true -}}\n'
                '{{- $res := try (transform.ToMath $inner $opts) -}}\n'
                '{{- with $res.Err -}}<code class="math-fallback">{{ $inner }}</code>{{- else -}}{{ $res.Value | safeHTML }}{{- end -}}',
                encoding='utf-8',
            )
            (root / 'content' / 'posts' / 'good-math.md').write_text(
                '---\ntitle: "Good Math"\ndate: 2026-12-15\n---\n\n' + sanitized_good,
                encoding='utf-8',
            )
            (root / 'content' / 'posts' / 'bad-math.md').write_text(
                '---\ntitle: "Bad Math"\ndate: 2026-12-15\n---\n\n' + bad_latex,
                encoding='utf-8',
            )
            completed = subprocess.run(
                [shutil.which('hugo'), '--source', str(root), '--destination', str(root / 'public'),
                 '--cacheDir', str(root / 'cache'), '--quiet'],
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)

            good_artifact = {
                'path': str(root / 'content' / 'posts' / 'good-math.md'),
                'frontmatter': {
                    'title': 'Good Math',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': sanitized_good,
            }
            bad_artifact = {
                'path': str(root / 'content' / 'posts' / 'bad-math.md'),
                'frontmatter': {
                    'title': 'Bad Math',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': bad_latex,
            }
            self.assertEqual(gate.validate_hugo_rendered_html_gate(root / 'public', [good_artifact]), [])
            bad_issues = gate.validate_hugo_rendered_html_gate(root / 'public', [bad_artifact])
            self.assertTrue(any('math-fallback' in item for item in bad_issues), bad_issues)

    def test_katex_mismatched_set_brace_pair_repair_positive_and_negative_cases(self):
        import publish_common

        positive_cases = [
            (
                r'任务形式化为 \({{U^{e\x27}}_{N}, {U^{s\x27}}_{N}\} = F(H, C)\)，其中 \(H\) 包含对话历史。'.replace(r'\x27', "'"),
                r'任务形式化为 \(\{{U^{e\x27}}_{N}, {U^{s\x27}}_{N}\} = F(H, C)\)，其中 \(H\) 包含对话历史。'.replace(r'\x27', "'"),
            ),
            (
                r'集合定义为 \(\{a, b} = S\)。',
                r'集合定义为 \(\{a, b\} = S\)。',
            ),
            (
                r'\[S = {a, b\}\]',
                r'\[S = \{a, b\}\]',
            ),
            (
                r'$$S = {a, b\}$$',
                r'$$S = \{a, b\}$$',
            ),
            (
                r'$$\{c, d} = T$$',
                r'$$\{c, d\} = T$$',
            ),
            (
                r'\(\sum_{x \in {a, b\}} f(x)\)',
                r'\(\sum_{x \in \{a, b\}} f(x)\)',
            ),
            (
                r'\(\sum_{y \in \{c, d}} g(y)\)',
                r'\(\sum_{y \in \{c, d\}} g(y)\)',
            ),
            (
                r'\[a \\ {b, c\}\]',
                r'\[a \\ \{b, c\}\]',
            ),
            (
                r'\(\left\{ x \in \{a, b} \right.\)',
                r'\(\left\{ x \in \{a, b\} \right.\)',
            ),
        ]
        for raw, expected in positive_cases:
            with self.subTest(kind='positive', raw=raw):
                once = publish_common.sanitize_katex_unsupported_commands(raw)
                twice = publish_common.sanitize_katex_unsupported_commands(once)
                self.assertEqual(once, expected)
                self.assertEqual(twice, expected)

        negative_unchanged_cases = [
            # Already balanced math (including styled literal braces inside balanced groups)
            r'正常集合 \(\{a, b\} = S\) 与 \(S = \{a, b\} \cup {c, d}\)。',
            r'\({\color{red}\{} a {\color{red}\}}\)',
            # Delimiter-prefixed \left\{ / \right\} / \bigl\{ / \bigr\} and stray brace after \right.
            r'\(\left\{ x \mid x > 0 \right.\)',
            r'\(\left\{ x \mid x > 0 \right.}\)',
            r'\(\bigl\{ a, b \bigr\}\)',
            r'\(\left{ a, b \right\}\)',
            # \begin{cases} environments
            r'\(\begin{cases} x & x > 0 \\ -x & x \le 0 \end{cases}\)',
            r'\(\begin{cases} x \} \end{cases}\)',
            # \text{...} protection
            r'\(\text{foo \}\)',
            r'\(\text{S = {a, b\}}\)',
            r'\(\text{S = \{a, b}}\)',
            # TeX command / script argument openers must never be rewritten to \{
            r'\(\frac{1}{2\}\)',
            r'\(x_{a\}\)',
            r'\(x^{a\}\)',
            r'\(\sqrt[3]{a\}\)',
            r'\(\mathbf{a\}\)',
            # Genuinely broken LaTeX with no matching escaped brace
            r'\(\frac{1}{2\)',
            r'\(a, b}\)',
            # Ambiguous or still-unbalanced braces
            r'\({{a, b\}\)',
            r'\(\frac{1}{2 + \{a, b\}\)',
            r'\(a\} + {b\)',
            r'\(a} + \{b\)',
            # Prose, inline code, fenced code blocks, and YAML frontmatter outside math
            '正文非公式 {{U}, {V}\\} = F(H, C) 与 \\{a, b} 保持原样。',
            '行内代码 `\\({{U^{e\'}}_N, {U^{s\'}}_N\\} = F(H, C)\\)` 保持原样。',
            '```tex\n\\({{U^{e\'}}_N, {U^{s\'}}_N\\} = F(H, C)\\)\n```\n',
            '---\ntitle: "Test \\({a, b\\})"\ndate: 2026-12-15\n---\n\n正文无错配。\n',
        ]
        for raw in negative_unchanged_cases:
            with self.subTest(kind='negative', raw=raw):
                once = publish_common.sanitize_katex_unsupported_commands(raw)
                twice = publish_common.sanitize_katex_unsupported_commands(once)
                self.assertEqual(once, raw)
                self.assertEqual(twice, raw)

    @unittest.skipUnless(shutil.which('hugo'), 'Hugo not installed')
    def test_real_hugo_katex_ssr_mismatched_set_brace_repair_passes_while_genuinely_broken_fails(self):
        import publish_common

        raw_repaired = (
            "任务形式化为 \\({{U^{e'}}_{N}, {U^{s'}}_{N}\\} = F(H, C)\\)，"
            "对称集合为 \\(\\{a, b} = S\\)。\n"
        )
        sanitized_repaired = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(raw_repaired)
        )
        self.assertIn(r'\(\{{U^{e\x27}}_{N}, {U^{s\x27}}_{N}\} = F(H, C)\)'.replace(r'\x27', "'"), sanitized_repaired)
        self.assertIn(r'\(\{a, b\} = S\)', sanitized_repaired)

        raw_broken = r'真实破损公式：\(\frac{1}{2\)。' + '\n'
        sanitized_broken = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(raw_broken)
        )
        self.assertEqual(sanitized_broken, raw_broken)

        with tempfile.TemporaryDirectory(prefix='pd-real-hugo-brace-repair-') as tmp:
            root = Path(tmp)
            (root / 'content' / 'posts').mkdir(parents=True)
            (root / 'layouts' / '_default' / '_markup').mkdir(parents=True)
            (root / 'hugo.toml').write_text(
                'baseURL = "https://example.test/"\n'
                '[markup.goldmark.extensions.passthrough]\n'
                'enable = true\n'
                '[markup.goldmark.extensions.passthrough.delimiters]\n'
                'block = [["\\\\[", "\\\\]"], ["$$", "$$"]]\n'
                'inline = [["\\\\(", "\\\\)"]]\n',
                encoding='utf-8',
            )
            (root / 'layouts' / '_default' / 'single.html').write_text(
                '<html><head><title>{{ .Title }}</title></head>'
                '<body><div class="post-content">{{ .Content }}</div></body></html>',
                encoding='utf-8',
            )
            (root / 'layouts' / '_default' / '_markup' / 'render-passthrough.html').write_text(
                '{{- $inner := .Inner -}}\n'
                '{{- $opts := dict "displayMode" (eq .Type "block") "output" "htmlAndMathml" "throwOnError" true -}}\n'
                '{{- $res := try (transform.ToMath $inner $opts) -}}\n'
                '{{- with $res.Err -}}<code class="math-fallback">{{ $inner }}</code>{{- else -}}{{ $res.Value | safeHTML }}{{- end -}}',
                encoding='utf-8',
            )
            (root / 'content' / 'posts' / 'repaired-brace.md').write_text(
                '---\ntitle: "Repaired Brace"\ndate: 2026-12-15\n---\n\n' + sanitized_repaired,
                encoding='utf-8',
            )
            (root / 'content' / 'posts' / 'broken-brace.md').write_text(
                '---\ntitle: "Broken Brace"\ndate: 2026-12-15\n---\n\n' + sanitized_broken,
                encoding='utf-8',
            )
            completed = subprocess.run(
                [shutil.which('hugo'), '--source', str(root), '--destination', str(root / 'public'),
                 '--cacheDir', str(root / 'cache'), '--quiet'],
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)

            repaired_artifact = {
                'path': str(root / 'content' / 'posts' / 'repaired-brace.md'),
                'frontmatter': {
                    'title': 'Repaired Brace',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': sanitized_repaired,
            }
            broken_artifact = {
                'path': str(root / 'content' / 'posts' / 'broken-brace.md'),
                'frontmatter': {
                    'title': 'Broken Brace',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': sanitized_broken,
            }
            self.assertEqual(gate.validate_hugo_rendered_html_gate(root / 'public', [repaired_artifact]), [])
            broken_issues = gate.validate_hugo_rendered_html_gate(root / 'public', [broken_artifact])
            self.assertTrue(any('math-fallback' in item for item in broken_issues), broken_issues)

    def test_unicode_geometric_and_music_math_symbols_sanitized_only_inside_math(self):
        import publish_common

        positive_cases = [
            (
                '例如 \\(G7\\) 到 \\(C△7\\) 被记为三元组。',
                '例如 \\(G7\\) 到 \\(C\\triangle7\\) 被记为三元组。',
            ),
            (
                '前向差分 \\(△x\\) 与后向差分 \\(▽x\\) 以及 \\(C▽7\\)。',
                '前向差分 \\(\\triangle x\\) 与后向差分 \\(\\triangledown x\\) 以及 \\(C\\triangledown7\\)。',
            ),
            (
                '和弦标注 \\(F♯\\)、\\(C♯m7\\)、\\(B♭\\)、\\(B♭m7\\)、\\(C♮\\)、\\(C♮m\\)。',
                '和弦标注 \\(F\\sharp\\)、\\(C\\sharp m7\\)、\\(B\\flat\\)、\\(B\\flat m7\\)、\\(C\\natural\\)、\\(C\\natural m\\)。',
            ),
            (
                '时间偏移 \\(τ◦_n\\) 与复合算子 \\(f◦g\\)、\\(f∘g\\)。',
                '时间偏移 \\(τ\\circ_n\\) 与复合算子 \\(f\\circ g\\)、\\(f\\circ g\\)。',
            ),
            (
                r'\[C△7 + ▽y\]',
                r'\[C\triangle7 + \triangledown y\]',
            ),
            (
                r'$$C△7 + F♯ + B♭ + C♮$$',
                r'$$C\triangle7 + F\sharp + B\flat + C\natural$$',
            ),
        ]
        for raw, expected in positive_cases:
            with self.subTest(kind='positive', raw=raw):
                once = publish_common.sanitize_katex_unsupported_commands(raw)
                twice = publish_common.sanitize_katex_unsupported_commands(once)
                self.assertEqual(once, expected)
                self.assertEqual(twice, expected)

        negative_unchanged_cases = [
            '纯中文正文里的 C△7、△x、▽y、τ◦_n、f∘g、F♯、B♭、C♮ 保持原样。',
            '行内代码 `\\(C△7\\) \\(△x\\) \\(▽y\\) \\(τ◦_n\\) \\(F♯\\) \\(B♭\\) \\(C♮\\)` 保持原样。',
            '```tex\n\\(C△7\\) + \\(▽x\\) + \\(τ◦_n\\) + \\(F♯\\) + \\(B♭\\) + \\(C♮\\)\n```\n',
            '---\ntitle: "Chord \\(C△7\\) and \\(F♯\\)"\ndate: 2026-12-15\n---\n\n正文无公式。\n',
        ]
        for raw in negative_unchanged_cases:
            with self.subTest(kind='negative', raw=raw):
                once = publish_common.sanitize_katex_unsupported_commands(raw)
                twice = publish_common.sanitize_katex_unsupported_commands(once)
                self.assertEqual(once, raw)
                self.assertEqual(twice, raw)

    @unittest.skipUnless(shutil.which('hugo'), 'Hugo not installed')
    def test_real_hugo_katex_ssr_unicode_triangle_and_music_symbols_pass_while_broken_fails(self):
        import publish_common

        raw_repaired = (
            '例如 \\(G7\\) 到 \\(C△7\\)，差分 \\(△x\\) 与 \\(▽x\\)，时间 \\(τ◦_n\\) 与 \\(f∘g\\)，'
            '和弦 \\(F♯\\)、\\(C♯m7\\)、\\(B♭\\)、\\(C♮\\)。\n'
            '正文非公式 C△7、τ◦_n 与行内代码 `\\(C△7\\) \\(τ◦_n\\)` 保持原样。\n'
        )
        sanitized_repaired = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(raw_repaired)
        )
        self.assertEqual(
            sanitized_repaired,
            publish_common.sanitize_markdown_for_publish(
                publish_common.sanitize_katex_unsupported_commands(sanitized_repaired)
            ),
        )
        self.assertIn(r'\(C\triangle7\)', sanitized_repaired)
        self.assertIn(r'\(\triangle x\)', sanitized_repaired)
        self.assertIn(r'\(\triangledown x\)', sanitized_repaired)
        self.assertIn(r'\(τ\circ_n\)', sanitized_repaired)
        self.assertIn(r'\(f\circ g\)', sanitized_repaired)
        self.assertIn(r'\(F\sharp\)', sanitized_repaired)
        self.assertIn(r'\(C\sharp m7\)', sanitized_repaired)
        self.assertIn(r'\(B\flat\)', sanitized_repaired)
        self.assertIn(r'\(C\natural\)', sanitized_repaired)
        self.assertIn('正文非公式 C△7、τ◦_n 与行内代码 `\\(C△7\\) \\(τ◦_n\\)` 保持原样。', sanitized_repaired)

        raw_broken = r'真实破损公式：\(\unknownChordCmd{C}\)。' + '\n'
        sanitized_broken = publish_common.sanitize_markdown_for_publish(
            publish_common.sanitize_katex_unsupported_commands(raw_broken)
        )
        self.assertEqual(sanitized_broken, raw_broken)

        with tempfile.TemporaryDirectory(prefix='pd-real-hugo-unicode-math-') as tmp:
            root = Path(tmp)
            (root / 'content' / 'posts').mkdir(parents=True)
            (root / 'layouts' / '_default' / '_markup').mkdir(parents=True)
            (root / 'hugo.toml').write_text(
                'baseURL = "https://example.test/"\n'
                '[markup.goldmark.extensions.passthrough]\n'
                'enable = true\n'
                '[markup.goldmark.extensions.passthrough.delimiters]\n'
                'block = [["\\\\[", "\\\\]"], ["$$", "$$"]]\n'
                'inline = [["\\\\(", "\\\\)"]]\n',
                encoding='utf-8',
            )
            (root / 'layouts' / '_default' / 'single.html').write_text(
                '<html><head><title>{{ .Title }}</title></head>'
                '<body><div class="post-content">{{ .Content }}</div></body></html>',
                encoding='utf-8',
            )
            (root / 'layouts' / '_default' / '_markup' / 'render-passthrough.html').write_text(
                '{{- $inner := .Inner -}}\n'
                '{{- $opts := dict "displayMode" (eq .Type "block") "output" "htmlAndMathml" "throwOnError" true -}}\n'
                '{{- $res := try (transform.ToMath $inner $opts) -}}\n'
                '{{- with $res.Err -}}<code class="math-fallback">{{ $inner }}</code>{{- else -}}{{ $res.Value | safeHTML }}{{- end -}}',
                encoding='utf-8',
            )
            (root / 'content' / 'posts' / 'unicode-math-repaired.md').write_text(
                '---\ntitle: "Unicode Math Repaired"\ndate: 2026-12-15\n---\n\n' + sanitized_repaired,
                encoding='utf-8',
            )
            (root / 'content' / 'posts' / 'unicode-math-broken.md').write_text(
                '---\ntitle: "Unicode Math Broken"\ndate: 2026-12-15\n---\n\n' + sanitized_broken,
                encoding='utf-8',
            )
            completed = subprocess.run(
                [shutil.which('hugo'), '--source', str(root), '--destination', str(root / 'public'),
                 '--cacheDir', str(root / 'cache'), '--quiet'],
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)

            repaired_artifact = {
                'path': str(root / 'content' / 'posts' / 'unicode-math-repaired.md'),
                'frontmatter': {
                    'title': 'Unicode Math Repaired',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': sanitized_repaired,
            }
            broken_artifact = {
                'path': str(root / 'content' / 'posts' / 'unicode-math-broken.md'),
                'frontmatter': {
                    'title': 'Unicode Math Broken',
                    'date': '2026-12-15',
                    'paper_digest_api_reader_contract': 'beginner-researcher-v3',
                },
                'body': sanitized_broken,
            }
            self.assertEqual(gate.validate_hugo_rendered_html_gate(root / 'public', [repaired_artifact]), [])
            broken_issues = gate.validate_hugo_rendered_html_gate(root / 'public', [broken_artifact])
            self.assertTrue(any('math-fallback' in item for item in broken_issues), broken_issues)


if __name__ == '__main__':
    unittest.main()
