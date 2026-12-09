import copy
import importlib.util
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPTS_DIR = ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PUBLISH = load_module('publish_to_blog_phase_b', SCRIPTS_DIR / 'publish-to-blog.py')
CONF_RENDER = load_module('conference_page_render_phase_b', SCRIPTS_DIR / 'conference-page-render.py')
HUGO_GATE = load_module('markdown_hugo_gate_phase_b', SCRIPTS_DIR / 'markdown_hugo_gate.py')
PUBLISH_COMMON = load_module('publish_common_phase_b', SCRIPTS_DIR / 'publish_common.py')


class PhaseBReadabilityRenderersTests(unittest.TestCase):
    # ═══════════════════════════════════════════════════════
    # Area 2: publish-to-blog.py
    # ═══════════════════════════════════════════════════════

    def test_zero_fixed_terms_are_protected_while_normal_chinese_quantities_still_normalize(self):
        text = (
            '模型支持零样本语音克隆与零射击跨语种迁移，并在零配置、零门槛、零开销、零延迟、零成本设置下运行；'
            '另外测试了三个数据集、十二种说话人与一百零二个样本，以及零个样本的边界情况。'
        )
        out = PUBLISH.normalize_digest_index_reader_surface(text)
        for term in ('零样本', '零射击', '零配置', '零门槛', '零开销', '零延迟', '零成本'):
            self.assertIn(term, out, f'fixed term {term} must never be mangled')
        self.assertNotIn('0 样本', out)
        self.assertNotIn('0 射击', out)
        self.assertNotIn('0 延迟', out)
        # Normal Chinese quantities still normalize as expected.
        self.assertIn('3 个数据集', out)
        self.assertIn('12 种说话人', out)
        self.assertIn('102 个样本', out)
        self.assertIn('0 个样本', out)

    def test_empty_resources_omits_reachability_disclaimer_while_nonempty_keeps_it(self):
        empty_block = PUBLISH.render_verified_reader_resources([])
        self.assertIn('本次未形成可展示的已核验资源记录', empty_block)
        self.assertNotIn('可达状态仅表示本次链接检查结果', empty_block)

        non_empty_block = PUBLISH.render_verified_reader_resources([
            {
                'type': 'code',
                'originalUrl': 'https://github.com/example/repo',
                'finalUrl': 'https://github.com/example/repo',
                'availability': 'available',
                'status': 200,
                'license': 'MIT',
            }
        ])
        self.assertIn('https://github.com/example/repo', non_empty_block)
        self.assertIn('可达状态仅表示本次链接检查结果', non_empty_block)

    def test_scoring_notes_spaces_cjk_latin_tucks_plumbing_in_details_without_mutating_sealed_decision(self):
        paper = {
            'parsed': {
                'summary': '在HumanML3D上达到92.4%准确率并保持原始字节不变。',
                'scoringRubricVersion': 'type-aware-v2',
                'documentType': '方法研究',
            },
            'analysisManifest': {
                'stages': {
                    'scoringAudit': {
                        'model': 'muse-spark-1.3-contributor',
                        'protocol': 'openai_responses',
                        'audit': {
                            'documentType': '方法研究',
                            'evidenceProfile': {
                                'primaryStrengths': [
                                    '在HumanML3D、FineDance与EMDB多公开基准上超越GENMO基线。',
                                    '提出连续β token设计并提升3.2dB信噪比。',
                                ],
                                'primaryDefects': [
                                    'EMDB加速度误差7.5显著差于GVHMR的3.6，且缺少RTF实测。',
                                ],
                            },
                        },
                    }
                }
            },
        }
        snapshot_before = copy.deepcopy(paper)
        rendered = PUBLISH.render_verified_reader_scoring_notes(paper)

        # Sealed paper/parsed/summary bytes must NEVER be mutated.
        self.assertEqual(paper, snapshot_before)
        self.assertEqual(paper['parsed']['summary'], '在HumanML3D上达到92.4%准确率并保持原始字节不变。')

        # CJK-Latin/digit spacing normalized on rendered highlights/weaknesses.
        self.assertIn('在 HumanML3D、FineDance 与 EMDB 多公开基准上超越 GENMO 基线。', rendered)
        self.assertIn('EMDB 加速度误差 7.5 显著差于 GVHMR 的 3.6，且缺少 RTF 实测。', rendered)

        # Internal plumbing lines tucked inside a collapsed <details> at the bottom as plain paragraphs
        # (NO Markdown `- ` list items) so Goldmark emits strictly ONE <ul> for Portal v2 Scoring Card.
        self.assertIn('<details>\n<summary>评分审计元信息</summary>', rendered)
        details_block = rendered.split('<details>\n<summary>评分审计元信息</summary>')[1].split('</details>')[0]
        self.assertNotIn('\n- ', details_block, '<details> must not emit a second <ul> list inside scoring section')
        self.assertIn('评分规则：type-aware-v2', details_block)
        self.assertIn('评分模型：muse-spark-1.3-contributor', details_block)
        self.assertIn('评分请求协议：openai_responses', details_block)
        self.assertGreater(
            rendered.index('<details>\n<summary>评分审计元信息</summary>'),
            rendered.index('主要短板：'),
            'plumbing metadata details block should appear at the bottom of the scoring section',
        )
        # Verify real markdown_hugo_gate accepts the rendered scoring notes with zero issues.
        self.assertEqual(HUGO_GATE.math_and_emphasis_issues(rendered, label='scoring'), [])
        # Verify with real Hugo/Goldmark (when installed) that `## ⚖️ 评分明细` contains strictly ONE <ul>.
        hugo_bin = shutil.which('hugo')
        if hugo_bin:
            with tempfile.TemporaryDirectory(prefix='phase-b-hugo-score-') as tmpdir:
                site = pathlib.Path(tmpdir)
                (site / 'hugo.toml').write_text(
                    'baseURL = "https://example.invalid/"\n'
                    '[markup.goldmark.renderer]\nunsafe = true\n',
                    encoding='utf-8',
                )
                (site / 'layouts' / '_default').mkdir(parents=True)
                (site / 'layouts' / '_default' / 'single.html').write_text('{{ .Content }}', encoding='utf-8')
                (site / 'content').mkdir(parents=True)
                (site / 'content' / 'post.md').write_text(
                    f'---\ntitle: "score"\n---\n\n## ⚖️ 评分明细\n\n{rendered}\n',
                    encoding='utf-8',
                )
                proc = subprocess.run(
                    [hugo_bin, '--source', str(site), '--quiet'],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertEqual(proc.returncode, 0)
                rendered_html = (site / 'public' / 'post' / 'index.html').read_text(encoding='utf-8')
                uls = re.findall(r'<ul\b', rendered_html)
                self.assertEqual(
                    len(uls),
                    1,
                    f'Portal v2 Scoring Card requires strictly 1 <ul> in scoring section, got {len(uls)}:\n{rendered_html}',
                )

    def test_blocker2_strict_prose_normalization_passes_markdown_hugo_gate(self):
        script = (
            "const { normalizeReaderProseFormatting } = require('./scripts/lib/reader-prose-normalization.js');"
            "const input = '**扩散先验：** 模型在音频建模中引入 *轻量适配器* 与 ~~旧版基线~~。\\n\\n'"
            "+ '这是**关键发现**：在 16kHz 下，**声学特征**与 *语义对齐*协同，**扩散先验**16kHz 指标提升。';"
            "process.stdout.write(normalizeReaderProseFormatting(input, [], { strictMarkdownEmphasisAndPunct: true }));"
        )
        proc = subprocess.run(
            ['node', '-e', script],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        normalized = proc.stdout
        self.assertIn('**扩散先验：**', normalized)
        self.assertIn('**声学特征** 与', normalized)
        self.assertIn('**扩散先验** 16 kHz', normalized)
        self.assertEqual(HUGO_GATE.math_and_emphasis_issues(normalized, label='prose'), [])

    def test_legacy_type_aware_v1_scoring_notes_stays_compatible(self):
        legacy_paper = {
            'parsed': {
                'scoringRubricVersion': 'type-aware-v1',
            },
            'analysisManifest': {
                'stages': {
                    'scoringAudit': {
                        'model': 'legacy-model',
                        'protocol': 'chat_completions',
                    }
                }
            },
        }
        rendered = PUBLISH.render_verified_reader_scoring_notes(legacy_paper)
        self.assertNotIn('<details>', rendered)
        self.assertIn('- 评分规则：type-aware-v1', rendered)
        self.assertIn('- 评分模型：legacy-model', rendered)
        self.assertIn('- 评分请求协议：chat_completions', rendered)

    # ═══════════════════════════════════════════════════════
    # Area 4: conference-page-render.py
    # ═══════════════════════════════════════════════════════

    def test_collapse_consecutive_blank_lines_keeps_fenced_code_intact(self):
        src = (
            '# 标题\n\n\n\n'
            '段落一。\n\n\n\n\n'
            '```python\n'
            'a = 1\n\n\n'
            'b = 2\n'
            '```\n\n\n'
            '段落二。\n'
        )
        out = CONF_RENDER.collapse_consecutive_blank_lines(src)
        self.assertIn('# 标题\n\n段落一。\n\n```python\n', out)
        self.assertIn('a = 1\n\n\nb = 2\n', out, 'blank lines inside fenced code blocks must be preserved')
        self.assertIn('```\n\n段落二。\n', out)
        self.assertNotIn('\n\n\n段落', out)

    def test_compact_conference_figure_metadata_compacts_stacked_lines_and_drops_duplicate_details(self):
        article = (
            '### 方法总览\n\n'
            '[![原论文 Figure 1：Overview](https://example.org/figure-1.png)](https://example.org/figure-1.png)\n\n\n\n'
            '> **图片来源：** 原论文 Figure 1\n'
            '> **原图位置：** 第 2 页\n'
            '*论文图 1：多模态形状感知总览（原论文 Figure 1）。*\n\n'
            '<details>\n'
            '<summary>图片来源与说明</summary>\n\n'
            '- 图片来源：原论文 Figure 1\n'
            '- 原图位置：第 2 页\n\n'
            '</details>\n\n'
            '正文第一段继续说明模型结构。\n'
        )
        compacted = CONF_RENDER.collapse_consecutive_blank_lines(
            CONF_RENDER.compact_conference_figure_metadata(article)
        )
        self.assertNotIn('\n\n\n', compacted)
        self.assertNotIn('> **图片来源：**', compacted)
        self.assertNotIn('> **原图位置：**', compacted)
        self.assertIn('*论文图 1：多模态形状感知总览（原论文 Figure 1；第 2 页）。*', compacted)
        # Duplicate <details> block completely dropped because all lines repeated caption info.
        self.assertNotIn('<details>', compacted)
        self.assertIn('\n\n正文第一段继续说明模型结构。', compacted)

    def test_compact_conference_figure_metadata_keeps_unique_details_and_untouched_single_captions(self):
        article = (
            '[![原论文 Figure 2：Ablation](https://example.org/figure-2.png)](https://example.org/figure-2.png)\n\n'
            '*论文图 2：消融实验结果（原论文 Figure 2）。*\n\n'
            '<details>\n'
            '<summary>补充信息</summary>\n\n'
            '- 图片来源：原论文 Figure 2\n'
            '- 裁剪分辨率：1024×640 像素\n\n'
            '</details>\n'
        )
        compacted = CONF_RENDER.compact_conference_figure_metadata(article)
        self.assertIn('*论文图 2：消融实验结果（原论文 Figure 2）。*', compacted)
        # Duplicated 图片来源 line dropped, unique 裁剪分辨率 line preserved.
        self.assertNotIn('图片来源：原论文 Figure 2', compacted)
        self.assertIn('<details>', compacted)
        self.assertIn('- 裁剪分辨率：1024×640 像素', compacted)

    def test_blocker5_figure_metadata_preserves_trailing_blank_lines_v4_caption_dollars_and_short_details_values(self):
        # 5(a): trailing blank lines before paragraph and Markdown table MUST be preserved.
        with_table = (
            '[![原论文 Figure 1：Overview](https://example.org/figure-1.png)](https://example.org/figure-1.png)\n\n'
            '*论文图 1：架构总览（原论文 Figure 1）。*\n\n'
            '| 模型 | 指标 |\n'
            '|---|---|\n'
            '| Ours | 91.2 |\n'
        )
        compacted_table = CONF_RENDER.collapse_consecutive_blank_lines(
            CONF_RENDER.compact_conference_figure_metadata(with_table)
        )
        self.assertIn('*论文图 1：架构总览（原论文 Figure 1）。*\n\n| 模型 | 指标 |', compacted_table)

        # 5(b): v4_caption with literal $ stays valid for publish_common dollar escaping & markdown_hugo_gate,
        # and stacked non-primary lines containing raw * escape * cleanly.
        dollar_fig = (
            '[![原论文 Figure 3：Cost under $5 budget](https://example.org/figure-3.png)](https://example.org/figure-3.png)\n\n'
            '> **图片来源：** 原论文 Figure 3\n'
            '> **原图位置：** 第 4 页\n'
            '*论文图 3：在 $5 预算下的延迟对比（原论文 Figure 3）。*\n\n'
            '紧随其后的正文段落。\n'
        )
        compacted_dollar = CONF_RENDER.collapse_consecutive_blank_lines(
            CONF_RENDER.compact_conference_figure_metadata(dollar_fig)
        )
        self.assertIn('*论文图 3：在 $5 预算下的延迟对比（原论文 Figure 3；第 4 页）。*\n\n紧随其后的正文段落。', compacted_dollar)
        escaped_dollar = PUBLISH_COMMON.escape_literal_source_figure_caption_dollars(compacted_dollar)
        self.assertIn(r'在 \$5 预算下的延迟对比', escaped_dollar)
        self.assertEqual(HUGO_GATE.math_and_emphasis_issues(escaped_dollar, label='v4-caption'), [])

        star_fig = (
            '![Figure 4](https://example.org/figure-4.png)\n\n'
            '> **图片来源：** 原论文 Figure 4\n'
            '> **图注：** p < 0.05* 显著差异\n\n'
            '下一段正文。\n'
        )
        compacted_star = CONF_RENDER.collapse_consecutive_blank_lines(
            CONF_RENDER.compact_conference_figure_metadata(star_fig)
        )
        self.assertIn(r'*原论文 Figure 4 · p < 0.05\* 显著差异*', compacted_star)
        self.assertIn('\n\n下一段正文。', compacted_star)

        # 5(c): short substring values in <details> (2026, dB, 01, 10, 语音) MUST NOT be deleted.
        short_details = (
            '[![原论文 Figure 1：2026 语音实验 10 dB 01](https://example.org/figure-1.png)](https://example.org/figure-1.png)\n\n'
            '*论文图 1：2026 语音实验 10 dB 01（原论文 Figure 1）。*\n\n'
            '<details>\n'
            '<summary>补充说明</summary>\n\n'
            '- 图片来源：原论文 Figure 1\n'
            '- 会议年份：2026\n'
            '- 单位：dB\n'
            '- 编号：01\n'
            '- 样本数：10\n'
            '- 领域：语音\n\n'
            '</details>\n\n'
            '后文继续。\n'
        )
        compacted_short = CONF_RENDER.collapse_consecutive_blank_lines(
            CONF_RENDER.compact_conference_figure_metadata(
                short_details,
                header_metadata_texts=['会议身份：`conference:icassp:2026:id:01`'],
            )
        )
        self.assertNotIn('- 图片来源：原论文 Figure 1', compacted_short)
        for keep in ('- 会议年份：2026', '- 单位：dB', '- 编号：01', '- 样本数：10', '- 领域：语音'):
            self.assertIn(keep, compacted_short, f'must not falsely delete short details line {keep}')
        self.assertIn('</details>\n\n后文继续。', compacted_short)


if __name__ == '__main__':
    unittest.main()
