import hashlib
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(ROOT / 'scripts'))

from test_publish_to_blog import (
    publish_to_blog as publish,
    llm_api_publication_fixture,
    reseal_llm_api_reader_fixture,
)
import blog_formula_tex_display as formula_display  # noqa: E402


def table_fixture(quote, header, cell):
    paper = llm_api_publication_fixture()
    table = f'| Method | {header} |\n|---|---|\n| A | {cell} |'
    old = publish._api_reader_markdown_tables(paper['apiReaderArticle'])[0]['markdown']
    paper['apiReaderArticle'] = paper['apiReaderArticle'].replace(old, table)
    paper['apiReaderPlan']['tableBindings'][0] = {
        'tableIndex': 1,
        'sourceType': 'source_quotes',
        'sourceTableOrdinal': None,
        'renderedTableSha256': hashlib.sha256(table.encode()).hexdigest(),
        'cellBindings': [],
        'sourceQuotes': [{'quote': quote, 'sourceQuoteSha256': hashlib.sha256(quote.encode()).hexdigest()}],
    }
    reseal_llm_api_reader_fixture(paper)
    return paper


class BlogReaderBindingVerifierW2Tests(unittest.TestCase):
    def test_global_numeric_tokens_unchanged_for_cold_replay(self):
        self.assertEqual(publish._api_reader_numeric_tokens('12 MB'), ['12'])
        self.assertEqual(publish._api_reader_numeric_tokens('16 GiB'), ['16'])
        self.assertEqual(publish._api_reader_numeric_tokens('2.5 h'), ['2.5'])
        self.assertEqual(publish._api_reader_numeric_tokens('128 kbps'), ['128'])

    def test_explicit_cell_units_pass_when_quote_matches(self):
        cases = [
            ('The checkpoint takes 12 MB on disk.', 'Size (MB)', '12 MB'),
            ('Peak memory reaches 16 GiB on a single GPU.', 'VRAM (GiB)', '16 GiB'),
            ('Full training completes in 2.5 h across 8 GPUs.', 'Duration (h)', '2.5 h'),
            ('Buffer uses 512 MiB scratchpad.', 'Memory (MiB)', '512 MiB'),
            ('Scratchpad is 64 KiB per stream.', 'Cache (KiB)', '64 KiB'),
            ('Audio bitrate is 128 kbps in streaming mode.', 'Bitrate (kbps)', '128 kbps'),
            ('Transfer rate reaches 4.5 Mbps.', 'Bandwidth (Mbps)', '4.5 Mbps'),
            ('Corpus archive totals 1.2 TB.', 'Storage (TB)', '1.2 TB'),
            ('CPU clock runs at 3.2 GHz.', 'Clock (GHz)', '3.2 GHz'),
            ('Vocabulary file is 256 KB.', 'Vocab (KB)', '256 KB'),
        ]
        for quote, header, cell in cases:
            with self.subTest(header=header, cell=cell):
                res = publish._validate_api_reader_source_bindings(table_fixture(quote, header, cell))
                self.assertEqual(res['tableCount'], 1)

    def test_explicit_cell_units_fail_closed_on_mismatch_missing_or_negation(self):
        cases = [
            ('The checkpoint takes 12 KB on disk.', 'Size (MB)', '12 KB'),
            ('The checkpoint takes 12 on disk.', 'Size (MB)', '12 MB'),
            ('Peak memory reaches 16 GB on a single GPU.', 'VRAM (GiB)', '16 GiB'),
            ('Peak memory is not 16 GiB, it is 32 GiB.', 'VRAM (GiB)', '16 GiB'),
            ('Full training completes in 2.5 min.', 'Duration (h)', '2.5 h'),
            ('Model size is 12 MB.', 'Size (GB)', '12 MB'),
        ]
        for quote, header, cell in cases:
            with self.subTest(header=header, cell=cell, quote=quote):
                with self.assertRaisesRegex(publish.PublishDataValidationError, '列头单位'):
                    publish._validate_api_reader_source_bindings(table_fixture(quote, header, cell))

    def test_zh_si_unit_header_parity_with_node(self):
        # ASCII metric + Chinese SI unit in parentheses matches English SI header in verbatim quote
        valid_paper = table_fixture('Table 2 reports AvLS (ms) = 12.5 for method A.', 'AvLS (毫秒)', '12.5')
        self.assertEqual(publish._validate_api_reader_source_bindings(valid_paper)['tableCount'], 1)

        # Missing matching English unit in quote still fails closed
        bad_paper = table_fixture('Table 2 reports AvLS = 12.5 for method A.', 'AvLS (毫秒)', '12.5')
        with self.assertRaisesRegex(publish.PublishDataValidationError, '列头单位'):
            publish._validate_api_reader_source_bindings(bad_paper)

    def test_blog_formula_tex_display_has_zero_syntax_warnings(self):
        proc = subprocess.run(
            [sys.executable, '-W', 'error::SyntaxWarning', '-m', 'py_compile',
             str(ROOT / 'scripts/blog_formula_tex_display.py'),
             str(ROOT / 'scripts/blog_reader_binding_verifier.py'),
             str(ROOT / 'scripts/utils.py')],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, f'SyntaxWarning detected:\n{proc.stderr}')
        self.assertEqual(formula_display._collapse_parenthesized_signed_double_write('(−1.4)(-1.4)'), '(−1.4)')
        self.assertEqual(formula_display._collapse_parenthesized_signed_double_write('x](−1.4)(-1.4)'), 'x](−1.4)(-1.4)')
        self.assertIsNone(formula_display._rendered_table_bare_tex('| A | \\(\\alpha\\) |'))
        self.assertIsNotNone(formula_display._rendered_table_bare_tex('| A | \\alpha |'))

    def test_cross_table_method_citation_conflicts_are_rejected(self):
        from blog_reader_binding_verifier import _reader_table_citation_conflicts
        tables = [
            {'header': ['Method', 'Speedup'],
             'rows': [['DICE-Talk (ACM MM’25) (Tan et al., 2025)', '1.63']]},
            {'header': ['Method', 'Latency'],
             'rows': [['DICE-Talk (Tu et al., 2025)', '22.18'],
                      ['AToM (Wu et al., 2024)', '1.20']]},
        ]
        conflicts = _reader_table_citation_conflicts(tables)
        self.assertIn('DICE-Talk', conflicts)
        self.assertNotIn('AToM', conflicts)
        same = [
            {'header': ['Method', 'Score'],
             'rows': [['DICE-Talk (Tan et al., 2025)', '1.0']]},
            {'header': ['Method', 'Score'],
             'rows': [['DICE-Talk (Tan et al., 2025)', '2.0']]},
        ]
        self.assertEqual(_reader_table_citation_conflicts(same), {})


    def test_table_group_does_not_inherit_dataset_citations(self):
        from blog_reader_binding_verifier import _reader_table_citation_conflicts
        downstream = {
            'header': ['Task', 'Dataset', 'D-CPT-FT', 'LM-CPT-FT', 'SPT-FT'],
            'rows': [
                ['P1', 'PublicSG (Wang et al., 2025)', '36.2', '37.5', '37.3'],
                ['P1', 'SLUE-SQA5 (Shon et al., 2023)', '14.7', '15.8', '16.1'],
                ['P1', 'SpokenSQuAD (Lee et al., 2018)', '11.2', '11.4', '11.4'],
                ['P2', 'CN College (Hu et al., 2024)', '35.5', '35.4', '35.7'],
                ['P2', 'DREAM-TTS (Sun et al., 2019)', '36.1', '35.4', '40.3'],
            ],
        }
        self.assertEqual(_reader_table_citation_conflicts([downstream]), {})

    def test_real_method_uses_its_label_or_dedicated_reference(self):
        from blog_reader_binding_verifier import _reader_table_citation_conflicts
        benchmark_a = {
            'header': ['Task', 'Method', 'Dataset', 'Reference'],
            'rows': [['P1', 'Baseline-A', 'Corpus (Wang et al., 2025)', '(Tan et al., 2025)']],
        }
        benchmark_b = {
            'header': ['Task', 'Method', 'Dataset', 'Accuracy'],
            'rows': [['P2', 'Baseline-A (Tu et al., 2025)', 'Corpus (Shon et al., 2023)', '12.9']],
        }
        self.assertEqual(_reader_table_citation_conflicts([benchmark_a, benchmark_b]), {
            'Baseline-A': {('Tan et al., 2025',): [1], ('Tu et al., 2025',): [2]},
        })
        benchmark_b['rows'][0][1] = 'Baseline-A (Tan et al., 2025)'
        self.assertEqual(_reader_table_citation_conflicts([benchmark_a, benchmark_b]), {})

    def test_final_table_may_split_an_authenticated_mean_and_stddev(self):
        import blog_reader_binding_verifier as verifier
        from protocol_codec import record_header
        paper = {'freshRewriteProvenance': record_header('fresh-source-analysis', 'fresh-source-analysis'),
                 'apiReaderPlan': {}}
        original = {'row': 1, 'column': 1, 'rowspan': 1, 'colspan': 2, 'header': False,
                    'text': '85.90± 1.15', 'sourceDomSha256': 'a' * 64}
        table = {'ordinal': 3, 'sourceDomSha256': 'b' * 64, 'recoveryStatus': 'complete', 'cells': [original]}
        saved = [['Ratio', 'Audio', 'Audio'], ['130:70', '85.90 ± 1.15', '85.90 ± 1.15']]
        displayed = [saved[0], ['130:70', '85.90 ±', '1.15']]
        binding = {'sourceTableOrdinal': 3, 'sourceTableDomSha256': table['sourceDomSha256'], 'cellBindings': [
            {'renderedRow': 1, 'renderedColumn': col, 'sourceRow': 1, 'sourceColumn': col,
             'renderedText': saved[1][col], 'sourceText': original['text'], 'sourceDomSha256': original['sourceDomSha256']}
            for col in (1, 2)
        ]}
        with patch.object(publish, '_reader_source_payload_artifacts', return_value={'tables': [table]}):
            with verifier._hooks_scope(vars(publish)):
                read = verifier._reader_mean_stddev_split_keys
                self.assertEqual(read(paper, binding, saved, displayed), {(1, 1), (1, 2)})
                self.assertEqual(read(paper, binding, saved, [saved[0], ['130:70', '85.90 ±', '1.16']]), set())
                original['colspan'] = 1
                self.assertEqual(read(paper, binding, saved, displayed), set())
                original['colspan'] = 2
                binding['cellBindings'][1]['sourceDomSha256'] = 'c' * 64
                self.assertEqual(read(paper, binding, saved, displayed), set())



    def test_formula_hskip_layout_heal_matches_generate_projection(self):
        # 2026-12-09 2612.10891v1：生成侧 sanitize_katex_unsupported_commands 把
        # KaTeX 不支持的 \hskip <dimen> 从页面 Markdown 投影中去掉；发布端公式
        # 核验必须与 review 阶段 Hugo HTML 校验（healed_count）对齐，接受清理后
        # 的同一条 TeX（仍要求恰好出现一次），来源 SHA 仍核原始公式块。
        import re as _re
        from publish_common import sanitize_katex_unsupported_commands as _layout_heal
        paper = llm_api_publication_fixture()
        plan = paper['apiReaderPlan']
        old_block = '\\[\\mathcal{L}=\\lVert y-\\hat{y}\\rVert_1\\]'
        latex = r'\mathcal{L}=\lVert y-\hat{y}\rVert_1,\hskip 14.22636pt\delta\geq 0'
        new_block = f'\\[{latex}\\]'
        paper['apiReaderArticle'] = paper['apiReaderArticle'].replace(old_block, new_block)
        binding = plan['formulaBindings'][0]
        binding['latex'] = latex
        binding['renderedBlockSha256'] = hashlib.sha256(new_block.encode('utf-8')).hexdigest()
        source_sha = paper['sourceSha256']
        payload = json.dumps({'flattenedTextSha256': source_sha, 'formulas': [{
            'ordinal': 1, 'recoveryStatus': 'complete', 'latex': latex,
            'text': latex, 'mathml': '<math display="block">',
            'sourceDomSha256': binding['sourceDomSha256']}]},
            ensure_ascii=False, separators=(',', ':'))
        plan['structuredSourcePayload'] = payload
        structured_sha = hashlib.sha256(payload.encode('utf-8')).hexdigest()
        paper['analysisManifest']['sourceAcquisition']['structuredArtifactsSha256'] = structured_sha
        paper['analysisManifest']['stages']['apiReaderArticle']['structuredArtifactsSha256'] = structured_sha
        reseal_llm_api_reader_fixture(paper)
        # 正例：生成投影后的页面（\hskip 被清理）必须通过。
        projected = dict(paper)
        projected['apiReaderArticle'] = _layout_heal(paper['apiReaderArticle'])
        self.assertNotIn('\\hskip', projected['apiReaderArticle'])
        res = publish._validate_api_reader_source_bindings(projected)
        self.assertEqual(res['tableCount'], 1)
        # 反例 1：清理后的块重复出现两次（唯一性仍拒）。
        dup = dict(paper)
        dup['apiReaderArticle'] = projected['apiReaderArticle'].replace(
            '\\[\\mathcal{L}=\\lVert y-\\hat{y}\\rVert_1, \\delta\\geq 0\\]',
            '\\[\\mathcal{L}=\\lVert y-\\hat{y}\\rVert_1, \\delta\\geq 0\\]\n\n'
            '\\[\\mathcal{L}=\\lVert y-\\hat{y}\\rVert_1, \\delta\\geq 0\\]')
        with self.assertRaisesRegex(publish.PublishDataValidationError, '公式'):
            publish._validate_api_reader_source_bindings(dup)
        # 反例 2：公式块完全缺失仍拒绝。
        missing = dict(paper)
        missing['apiReaderArticle'] = projected['apiReaderArticle'].replace(
            '\\[\\mathcal{L}=\\lVert y-\\hat{y}\\rVert_1, \\delta\\geq 0\\]', '')
        with self.assertRaisesRegex(publish.PublishDataValidationError, '公式'):
            publish._validate_api_reader_source_bindings(missing)

    def test_formula_paper_operator_macros_match_katex_display_projection(self):
        # 2026-12-11 2612.14667v1：LaTeXML 保留论文导言区自定义算子宏
        # （\CrossAttn/\SelfAttn/\Softmax/\GELU/\Concat），KaTeX 未加载宏定义会
        # 退回 math-fallback。生成侧显示投影映射为原 PDF 同形的 \operatorname{...}，
        # 保存稿与来源 SHA 不变；发布端仍要求投影后公式恰好出现一次。
        from publish_common import sanitize_katex_unsupported_commands as _katex_heal
        paper = llm_api_publication_fixture()
        plan = paper['apiReaderPlan']
        old_block = '\\[\\mathcal{L}=\\lVert y-\\hat{y}\\rVert_1\\]'
        latex = r'[w_{v},w_{a}]=\Softmax(W_{2}\cdot\GELU(W_{1}\cdot t+b_{1})+b_{2}),\CrossAttn(Q,K,V),\SelfAttn(X),\Concat(a,b)'
        display_latex = (r'[w_{v},w_{a}]=\operatorname{Softmax}(W_{2}\cdot\operatorname{GELU}'
                         r'(W_{1}\cdot t+b_{1})+b_{2}),\operatorname{CrossAttn}(Q,K,V),'
                         r'\operatorname{SelfAttn}(X),\operatorname{Concat}(a,b)')
        new_block = f'\\[{latex}\\]'
        paper['apiReaderArticle'] = paper['apiReaderArticle'].replace(old_block, new_block)
        binding = plan['formulaBindings'][0]
        binding['latex'] = latex
        binding['renderedBlockSha256'] = hashlib.sha256(new_block.encode('utf-8')).hexdigest()
        source_sha = paper['sourceSha256']
        payload = json.dumps({'flattenedTextSha256': source_sha, 'formulas': [{
            'ordinal': 1, 'recoveryStatus': 'complete', 'latex': latex,
            'text': latex, 'mathml': '<math display="block">',
            'sourceDomSha256': binding['sourceDomSha256']}]},
            ensure_ascii=False, separators=(',', ':'))
        plan['structuredSourcePayload'] = payload
        structured_sha = hashlib.sha256(payload.encode('utf-8')).hexdigest()
        paper['analysisManifest']['sourceAcquisition']['structuredArtifactsSha256'] = structured_sha
        paper['analysisManifest']['stages']['apiReaderArticle']['structuredArtifactsSha256'] = structured_sha
        reseal_llm_api_reader_fixture(paper)
        # 原样保存稿与生成显示投影均通过，且投影不重复包裹已有 \operatorname。
        self.assertEqual(publish._validate_api_reader_source_bindings(paper)['tableCount'], 1)
        projected = dict(paper)
        projected['apiReaderArticle'] = _katex_heal(paper['apiReaderArticle'])
        self.assertIn(f'\\[{display_latex}\\]', projected['apiReaderArticle'])
        self.assertEqual(publish._validate_api_reader_source_bindings(projected)['tableCount'], 1)
        self.assertEqual(_katex_heal(projected['apiReaderArticle']), projected['apiReaderArticle'])
        # 反例：宏名前缀更长（如 \SoftmaxLoss）不得被改写；投影重复或缺失仍拒绝。
        self.assertEqual(_katex_heal(r'\SoftmaxLoss(x)'), r'\SoftmaxLoss(x)')
        dup = dict(paper)
        dup['apiReaderArticle'] = projected['apiReaderArticle'].replace(
            f'\\[{display_latex}\\]', f'\\[{display_latex}\\]\n\n\\[{display_latex}\\]')
        with self.assertRaisesRegex(publish.PublishDataValidationError, '公式'):
            publish._validate_api_reader_source_bindings(dup)
        missing = dict(paper)
        missing['apiReaderArticle'] = projected['apiReaderArticle'].replace(f'\\[{display_latex}\\]', '')
        with self.assertRaisesRegex(publish.PublishDataValidationError, '公式'):
            publish._validate_api_reader_source_bindings(missing)

    def test_source_verbatim_cross_table_author_typo_allowed_while_hallucinated_still_rejected(self):
        # Item 8 (arxiv:2611.39332): 原论文封存原表自身在 Table 1 与 Table 3 分别写了
        # DICE-Talk (Tan et al., 2025) 与 DICE-Talk (Tu et al., 2025)；
        # 仅当每张冲突表均为 artifact_table 且对应封存原表逐字存在该写法时放行。
        import blog_reader_binding_verifier as verifier
        rendered_tables = [
            {'header': ['Method', 'FID'], 'rows': [['DICE-Talk (ACM MM’25) (Tan et al., 2025)', '192.87']]},
            {'header': ['Method', 'FID'], 'rows': [['DICE-Talk (Tu et al., 2025)', '1.63']]},
        ]
        raw_conflicts = verifier._reader_table_citation_conflicts(rendered_tables)
        self.assertIn('DICE-Talk', raw_conflicts)

        bindings = [
            {'tableIndex': 1, 'sourceType': 'artifact_table', 'sourceTableOrdinal': 1},
            {'tableIndex': 2, 'sourceType': 'artifact_table', 'sourceTableOrdinal': 3},
        ]
        sealed_sources = {
            1: {'ordinal': 1, 'headerRows': [0], 'matrix': [
                ['Method', 'FID'], ['DICE-Talk (ACM MM’25) (Tan et al., 2025)', '192.87']
            ]},
            3: {'ordinal': 3, 'headerRows': [0], 'matrix': [
                ['Method', 'FID'], ['DICE-Talk (Tu et al., 2025)', '1.63']
            ]},
        }
        # 正例：两侧均为 artifact_table 且与对应封存原表逐字一致 -> 豁免
        self.assertEqual(
            verifier._filter_source_verbatim_citation_conflicts(raw_conflicts, bindings, sealed_sources),
            {},
        )
        # 反例 1：若任一表为 source_quotes -> 严格保留阻断
        sq_bindings = [bindings[0], {'tableIndex': 2, 'sourceType': 'source_quotes', 'sourceTableOrdinal': None}]
        self.assertIn(
            'DICE-Talk',
            verifier._filter_source_verbatim_citation_conflicts(raw_conflicts, sq_bindings, sealed_sources),
        )
        # 反例 2：若封存原表实际同为 Tan et al., 2025（Tu 为 LLM 臆造）-> 严格保留阻断
        hallucinated_sources = {
            1: sealed_sources[1],
            3: {'ordinal': 3, 'headerRows': [0], 'matrix': [
                ['Method', 'FID'], ['DICE-Talk (Tan et al., 2025)', '1.63']
            ]},
        }
        self.assertIn(
            'DICE-Talk',
            verifier._filter_source_verbatim_citation_conflicts(raw_conflicts, bindings, hallucinated_sources),
        )
        # 反例 3：若无封存原表字典 -> 严格保留阻断
        self.assertIn(
            'DICE-Talk',
            verifier._filter_source_verbatim_citation_conflicts(raw_conflicts, bindings, {}),
        )


if __name__ == '__main__':
    unittest.main()

