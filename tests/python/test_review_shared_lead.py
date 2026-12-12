"""Shared figure-transition review inputs retain their exact source paragraph."""
import base64
import json
import os
import unittest
from pathlib import Path
from unittest import mock
from test_publish_to_blog import publish_to_blog as pub

ROOT=Path(__file__).resolve().parents[2]
FIXTURE=ROOT/'tests/fixtures/blog-review-shared-lead-13300.json'


class SharedLeadReviewInputTest(unittest.TestCase):
    def test_actual_sonic_shared_paragraph_keeps_bytes_and_marks_previous_figure(self):
        fixture=json.loads(FIXTURE.read_text())
        content=fixture['content'];images=pub.parse_markdown_images(content)
        regions=pub._review_image_context_regions(content,images)
        self.assertEqual(len(images),2)
        self.assertNotIn('sharedPreviousExplanationLead',regions[0])
        shared=regions[1]['sharedPreviousExplanationLead']
        self.assertEqual(shared['previousImageIndex'],0)
        self.assertEqual(content[shared['start']:shared['end']],fixture['sharedParagraph'])
        self.assertTrue(all(r['readerFigureCluster'] for r in regions))
        self.assertIn('音乐到爆炸到鸟鸣',fixture['sharedParagraph'])
        captured=[]
        def api(prompt,**kwargs):
            captured.append(prompt)
            return '{"passed":true,"issues":[],"figureObservation":{"chartType":"结构图","axesAndScale":"无坐标轴","legendSeries":["无图例"],"errorBarsAndUnits":"无误差棒","keyVisualFacts":["左侧为输入节点","箭头从输入指向输出"]}}'
        with mock.patch.dict(os.environ,{'PAPER_ANALYZER_MODEL':'fixture-model'}), \
                mock.patch.object(pub,'_load_review_image',return_value={'media_type':'image/png','data':base64.b64encode(b'explicit offline fixture pixels').decode()}), \
                mock.patch.object(pub,'call_llm_api',side_effect=api):
            self.assertEqual(pub.multimodal_review_images(content,'Sonic共用导读真实稿',required=True),(True,[]))
        self.assertEqual(len(captured),2)
        self.assertNotIn('【相邻过渡段：',captured[0])
        self.assertIn('【相邻过渡段：正文前一图片 1 的解释，同时用作本图导读】',captured[1])
        self.assertIn(fixture['sharedParagraph'],captured[1])
        self.assertIn('【以下为本张图片自己的看图路径、原图、图注和解释】',captured[1])
        self.assertIn('qualitative_full_audio.png',captured[1])
        self.assertNotIn('teaser_image.png',captured[1])

    def test_model_reported_current_figure_conflict_still_blocks(self):
        content=json.loads(FIXTURE.read_text())['content']
        images=pub.parse_markdown_images(content)
        content += '\n\n本张图无条件声称黄色人体全部为蓝色，保留此真实冲突给审查。'
        issue={'severity':'error','description':'本图自有解释仍与实际像素颜色冲突。'}
        def api(prompt,**kwargs):
            if '【相邻过渡段：' in prompt:
                self.assertIn('如确实无条件声称本张图存在某特征，仍应核对并报告真实冲突',prompt)
                return json.dumps({'passed':False,'issues':[issue]},ensure_ascii=False)
            return '{"passed":true,"issues":[],"figureObservation":{"chartType":"结构图","axesAndScale":"无坐标轴","legendSeries":["无图例"],"errorBarsAndUnits":"无误差棒","keyVisualFacts":["左侧为输入节点","箭头从输入指向输出"]}}'
        with mock.patch.dict(os.environ,{'PAPER_ANALYZER_MODEL':'fixture-model'}), \
                mock.patch.object(pub,'_load_review_image',return_value={'media_type':'image/png','data':base64.b64encode(b'fixture pixels').decode()}), \
                mock.patch.object(pub,'call_llm_api',side_effect=api):
            result = pub.multimodal_review_images(content,'真问题不能免审',required=True)
            self.assertEqual(result,(False,[{**issue,'type':'model_content'}]))
            self.assertEqual(pub.classify_review_failure(result[1]),'content')

    def test_independent_five_part_context_has_no_new_annotation(self):
        blocks=[]
        for i in (1,2):
            blocks += [f'第{i}张自己的独立导读。',f'> **看图路径：** 1. 第{i}张自己的方向',
                f'![图{i}](https://example.com/{i}.png)',f'*论文图 {i}。自己的图注。*',f'第{i}张自己的解释。']
        content='\n\n'.join(blocks)
        regions=pub._review_image_context_regions(content,pub.parse_markdown_images(content))
        self.assertTrue(all(r['readerFigureCluster'] for r in regions))
        self.assertTrue(all(set(r)=={'start','end','readerFigureCluster'} for r in regions))
        for i,r in enumerate(regions):
            self.assertEqual(content[r['start']:r['end']],'\n\n'.join(blocks[i*5:(i+1)*5]))


class AdjacentArticleTableReviewInputTest(unittest.TestCase):
    table = '| 项目 | 规格 |\n| --- | --- |\n| 硬件 | 8 GPUs |'
    figure = ('先读总体框架。\n\n![框架](https://example.com/figure.png)\n\n'
              '*论文图 3：总体框架。*\n\n')

    def test_passes_the_referenced_markdown_table_separately_and_still_checks_pixel_claims(self):
        explanation = '图中的蓝箭头连接编码器。图内表格标出 12 GPUs。下表概括硬件配置。'
        content = self.figure + explanation + '\n\n' + self.table + '\n\n下一段不属于图审。'
        region, = pub._review_image_context_regions(content, pub.parse_markdown_images(content))
        self.assertEqual(content[region['start']:region['end']], self.figure + explanation)
        table = region['adjacentArticleTable']
        self.assertEqual(content[table['start']:table['end']], self.table)
        image = {'media_type': 'image/png', 'data': base64.b64encode(b'fixture pixels').decode()}
        issue = {'severity': 'error', 'description': '实际像素没有正文声称的 12 GPUs。'}

        def api(prompt, **kw):
            self.assertIn(explanation, prompt)
            self.assertIn('【正文解释紧接的独立 Markdown 表格】', prompt)
            self.assertIn(f'```markdown\n{self.table}\n```', prompt)
            self.assertIn('若正文明确声称表格、特定数字或其他特征出现在本图内，仍须核对', prompt)
            self.assertNotIn('下一段不属于图审', prompt)
            self.assertEqual(kw['images'], [image])
            return json.dumps({'passed': False, 'issues': [issue]}, ensure_ascii=False)

        with mock.patch.dict(os.environ, {'PAPER_ANALYZER_MODEL': 'fixture-model'}), \
                mock.patch.object(pub, '_load_review_image', return_value=image), \
                mock.patch.object(pub, 'call_llm_api', side_effect=api) as call:
            self.assertEqual(pub.multimodal_review_images(content, '真实图内断言仍核查', required=True),
                             (False, [{**issue, 'type': 'model_content'}]))
        call.assert_called_once()

    def test_does_not_attach_unreferenced_hidden_malformed_large_or_other_figure_context(self):
        adjacent = self.figure + '图中有蓝箭头。下表概括硬件配置。\n\n'
        for content in (
            self.figure + '图中有蓝箭头。' + '\n\n' + self.table,
            adjacent + '### 下一节\n\n' + self.table,
            adjacent + '\n'.join('> ' + line for line in self.table.splitlines()),
            '```markdown\n' + adjacent + self.table + '\n\n```',
            adjacent + self.table.replace('| 8 GPUs |', '| 8 GPUs | 同列数不符 |'),
            adjacent + self.table.replace('8 GPUs', '很' * 1800),
            adjacent + self.table + '\n' + '\n'.join(['| 规格 | 8 GPUs |'] * 12),
            adjacent + self.table + '\n\n![下图](https://example.com/next.png)\n\n'
                                     '*论文图 4：下图。*\n\n下图的完整解释。',
        ):
            with self.subTest(prefix=content[:20], length=len(content)):
                regions = pub._review_image_context_regions(content, pub.parse_markdown_images(content))
                self.assertTrue(all('adjacentArticleTable' not in region for region in regions))
