"""发布审查的反例只用本地替身。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from blog_entry_loader import load_publish_to_blog
from project_env_isolation import project_env_scope

with project_env_scope(), patch.dict('os.environ', PD_TEST_ISOLATE_ENV='1'):
    blog = load_publish_to_blog()

TABLE = '| 模型 | WER ↓ |\n| --- | --- |\n| A | 9% |\n| B | 7% |\n\nA 最低。'


def refusal(description, kind='content'):
    return json.dumps({'passed': False, 'issues': [{
        'type': kind, 'severity': 'error', 'description': description, 'auto_fixable': False,
    }]})


class TextReview(unittest.TestCase):
    def test_mixed_findings_and_shape(self):
        for desc in ('表格 WER column 中 B 为 7%，低于 A 的 9%，A 最低有误',
                     '模型名缺反引号，且 A 最低有误', '表格列数不齐，且 A 最低有误'):
            with self.subTest(desc=desc), patch.object(blog, 'call_llm_api', return_value=refusal(desc, 'markdown')):
                passed, issues, raw = blog.llm_review_post(TABLE, required=True)
                self.assertFalse(passed)
                self.assertEqual(issues[0]['description'], desc)
                self.assertEqual(raw, TABLE)
        for src, expected in ((TABLE, True), ('无表', False), (TABLE.replace('| B | 7% |', '| B |'), False)):
            with patch.object(blog, 'call_llm_api', return_value=refusal('表格列数不齐', 'markdown')):
                self.assertEqual(blog.llm_review_post(src, required=True)[0], expected)

    def test_repair_cannot_turn_refusal_into_exemption(self):
        with patch.object(blog, 'call_llm_api', side_effect=[
                '原文错误，排名反转' * 8, refusal('表格列数不齐', 'markdown'), refusal('排名反转')]) as api:
            self.assertFalse(blog.llm_review_post(TABLE, required=True)[0])
            self.assertEqual(api.call_count, 3)

    def test_duplicate_or_truncated(self):
        for raw in ('{"passed":false,"passed":true,"issues":[]}',
                    '{"passed":true,"issues":[],"nested":{"a":0,"a":1}}'):
            with patch.object(blog, 'call_llm_api', return_value=raw) as api:
                self.assertFalse(blog.llm_review_post(TABLE, required=True)[0])
                self.assertEqual(api.call_count, 1)
        with patch.object(blog, 'call_llm_api', side_effect=['x'*12000+'末尾错误', refusal('排名反转')]) as api:
            self.assertFalse(blog.llm_review_post(TABLE, required=True)[0])
            self.assertIn(TABLE, api.call_args.args[0])
        with patch.object(blog, 'call_llm_api', side_effect=['x'*80, '{"passed":true,"issues":[]}', refusal('排名反转')]):
            self.assertFalse(blog.llm_review_post(TABLE, required=True)[0])

    def test_evidence_and_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            ctx = {'directory': Path(directory).resolve(), 'protocol': '1'*64}
            token = blog._REVIEW_UNIT_CONTEXT.set(ctx)
            self.addCleanup(blog._REVIEW_UNIT_CONTEXT.reset, token)
            with patch.object(blog, 'call_llm_api', return_value=refusal('表格列数不齐', 'markdown')) as api:
                for _ in range(2):
                    self.assertTrue(blog.llm_review_post(TABLE, required=True)[0])
                self.assertEqual(api.call_count, 1)
            path = next(Path(directory).glob('*.json'))
            value = json.loads(path.read_text())
            self.assertFalse(value['reviewEvidence']['originalPassed'])
            self.assertEqual(value['reviewEvidence']['excluded'][0]['reason'], 'verified-table-width')
            value['reviewEvidence']['excluded'].clear()
            path.write_text(json.dumps(value))
            with patch.object(blog, 'call_llm_api', return_value=refusal('表格 WER column 排名反转')) as api:
                for _ in range(2):
                    self.assertFalse(blog.llm_review_post(TABLE, required=True)[0])
                self.assertEqual(api.call_count, 2)


class ImageReview(unittest.TestCase):
    def test_strict_observation_and_reuse(self):
        good = dict(chartType='架构图', axesAndScale='无坐标轴', legendSeries=['无图例'],
                    errorBarsAndUnits='无误差棒', keyVisualFacts=['左侧是输入', '蓝色箭头指向编码器'])
        negated_legend = {**good, 'legendSeries': ['图例文字与色块可辨，未见图例不可辨。']}
        self.assertTrue(blog._validate_image_response(
            dict(passed=True, issues=[], figureObservation=negated_legend),
            required=True, context='合成原图')[0])
        for value in (None, False, {}, {**good, 'keyVisualFacts':['只有一条']},
                      {**good, 'chartType':'图表类型'}, {**good, 'errorBarsAndUnits':'无法判断'},
                      {**good, 'legendSeries':['图例不可辨']}, {**good, 'axesAndScale':'  '}):
            result = blog._validate_image_response(dict(passed=True, issues=[], figureObservation=value),
                                                   required=True, context='合成原图')
            self.assertFalse(result[0])
        response = json.dumps(dict(passed=True, issues=[], figureObservation=good))
        first = '![输入](https://example.test/1.png)'
        second = '![输出](https://example.test/2.png)'
        with patch.dict('os.environ', PAPER_ANALYZER_MODEL='fixture'), \
                patch.object(blog, '_load_review_image', return_value={'data':'cG5n', 'media_type':'image/png'}), \
                patch.object(blog, 'call_llm_api', return_value=response) as api:
            registry = {}
            text = first + '\n\n' + second
            self.assertTrue(blog.multimodal_review_images(text, required=True, passed_image_registry=registry)[0])
            self.assertEqual(len(registry), 2)
            api.reset_mock()
            registry.pop('https://example.test/2.png')
            blog.multimodal_review_images(text, required=True, verified_paper_images=registry)
            api.assert_called_once()
            self.assertIn('图片 2 |',api.call_args.args[0])
            self.assertIn('[请求 1/1]',api.call_args.kwargs['context'])
            api.reset_mock()
            blog.multimodal_review_images(text.replace('输入','反向输出'), required=True, verified_paper_images=registry)
            self.assertEqual(api.call_count,2)

    def test_schematic_ui_prompt_clarification_preserves_strict_unreadable_gate(self):
        good = dict(
            chartType='架构图',
            axesAndScale='无坐标轴（架构/流程/界面示意图）',
            legendSeries=['无图例'],
            errorBarsAndUnits='无误差棒',
            keyVisualFacts=['主体模块按三阶段自左向右连接', '输入音频经编码器进入解码器'],
        )
        captured_prompts = []

        def fake_call(prompt, **kwargs):
            captured_prompts.append(prompt)
            return json.dumps(dict(passed=True, issues=[], figureObservation=good))

        with patch.dict('os.environ', PAPER_ANALYZER_MODEL='fixture'), \
                patch.object(blog, '_load_review_image', return_value={'data': 'cG5n', 'media_type': 'image/png'}), \
                patch.object(blog, 'call_llm_api', side_effect=fake_call):
            passed, issues = blog.multimodal_review_images(
                '![架构总览](https://example.test/arch.png)\n\n正文说明三阶段架构连接关系。',
                title='Schematic Test',
                required=True,
            )
        self.assertTrue(passed)
        self.assertEqual(issues, [])
        self.assertEqual(len(captured_prompts), 1)
        prompt = captured_prompts[0]
        # Prompt clarifies non-quantitative schematic / GUI micro-detail guidance
        self.assertIn('无坐标轴（架构/流程/界面示意图）', prompt)
        self.assertIn('装饰性缩略图', prompt)
        self.assertIn('软件界面截图', prompt)
        self.assertIn('像素不可辨认', prompt)
        # Pure non-quantitative schematic/UI overview diagrams allow miniature-inset
        # or explicitly negated caveats in axesAndScale / keyVisualFacts when primary structure is clear
        for obs in (
            {**good, 'chartType': '架构/流程图',
             'axesAndScale': '无坐标轴（步骤3内嵌微型3D PCA示意图，微小刻度难以辨认）'},
            {**good, 'chartType': '系统界面截图',
             'keyVisualFacts': ['主体双轨钢琴卷清晰', '顶部工具栏微文字看不清']},
            {**good, 'axesAndScale': '无坐标轴，不存在不可辨问题'},
        ):
            result = blog._validate_image_response(
                dict(passed=True, issues=[], figureObservation=obs),
                required=True,
                context='合成原图',
            )
            self.assertTrue(result[0], f'must allow miniature-inset caveat on pure schematic: {obs!r}')
        # Strict unreadable gate still fails closed on quantitative charts, primary-subject
        # illegibility, legendSeries, errorBarsAndUnits, and explicit hard unreadable markers
        for obs in (
            {**good, 'chartType': '折线图', 'axesAndScale': '内嵌微型子图刻度难以辨认'},
            {**good, 'chartType': '架构与折线图', 'axesAndScale': '内嵌小图刻度难以辨认'},
            {**good, 'keyVisualFacts': ['主体模块名称难以辨认', '箭头从左指向右']},
            {**good, 'keyVisualFacts': ['像素不可辨认', '箭头从左指向右']},
            {**good, 'legendSeries': ['图例不可辨']},
            {**good, 'axesAndScale': '坐标刻度不可辨'},
            {**good, 'errorBarsAndUnits': '无法判断'},
        ):
            result = blog._validate_image_response(
                dict(passed=True, issues=[], figureObservation=obs),
                required=True,
                context='合成原图',
            )
            self.assertFalse(result[0], f'must still strictly reject {obs!r}')
            self.assertIn('不可辨', result[1][0]['description'])


class ReviewContext(unittest.TestCase):
    def test_table_rows_headers_and_numeric_index(self):
        table = '| Model | WER |\n|---|---|\n' + ''.join(f'| Method {i} | {i}% |\n' for i in range(2400))
        for limit in (12000, 20000, 24000):
            chunks = blog.split_review_content(table, limit)
            notes = blog.review_chunk_contexts(chunks)
            self.assertEqual(''.join(chunks), table)
            self.assertGreater(len(chunks), 1)
            for c, note in zip(chunks, notes):
                self.assertLessEqual(len(c), limit)
                self.assertTrue(c.endswith('|\n'))
                self.assertIn('Model | WER', note)
                self.assertIn('2399%', note)

    def test_aggregate_scope_and_cache(self):
        from publication_review_context import text_identity
        first = '### 1. [甲](/posts/conference-a/)\n\n**关键实验：** 甲 12.2°\n\n'
        end = '**适用边界：** 甲的速度上限\n\n'
        other = '### 2. [乙](/posts/conference-b/)\n\n**关键实验：** 乙的反例\n'
        chunks = [first, end + other]
        left, right = blog.review_chunk_contexts(chunks)
        self.assertNotIn('乙的反例', left)
        self.assertIn('甲的速度上限', left)
        self.assertIn('甲 12.2°', right)
        previous = text_identity(chunks[1], '论文集', 1, 2, right)
        note = blog.review_chunk_contexts([first.replace('12.2', '13.8'), chunks[1]])[1]
        self.assertNotEqual(previous, text_identity(chunks[1], '论文集', 1, 2, note))

    def test_header_limit(self):
        fm = '---\ntitle: A\n---\n'
        for n, size, count in ((11999, 20, 2), (12000, 12000, 1), (12000, 12001, 2)):
            text = fm + '甲' * (size - len(fm))
            self.assertEqual(len(blog.split_review_content(text, n)), count)


class ReviewTrace(unittest.TestCase):
    def test_parallel_safe_input_and_final_event(self):
        import publication_review_trace as trace

        def request(*args, **kwargs):
            trace.terminal({'eventId':'first', 'outcome':'transport_error', 'accountId':'not-for-export'})
            trace.terminal({'eventId':'last', 'outcome':'completed', 'inputSha256':'a'*64})
            return '{"passed":true,"issues":[]}'

        with trace.collect() as units, patch.object(blog, 'call_llm_api', side_effect=request):
            blog.llm_review_post(TABLE, required=True)
        record = trace.summary(units)
        trace.validate_summary(record)
        self.assertEqual(units[0]['decisionEventId'], 'last')
        self.assertEqual(len(units[0]['events']), 2)
        self.assertNotIn('not-for-export', json.dumps(record))
        repo = Path.cwd()
        key = ('page.md', 'a'*64)
        cache = {key: {'originalReviewEvidence': {'recordSha256': 'b'*64,
                       'record': {'reviewProtocolFingerprint': 'c'*64}}, 'reviewEvidence': record}}
        receipt = dict(files=[dict(path=key[0], sha256=key[1], deleted=False)],
                       generationManifestSha256='d'*64, reviewProtocolFingerprint='e'*64)
        receipt['reviewDetails'] = trace.receipt_details(receipt, {}, cache, repo)
        trace.verify_details(receipt, cache)
        record['units'][0]['events'].pop()
        with self.assertRaises(ValueError):
            trace.verify_details(receipt, cache)
