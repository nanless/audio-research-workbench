"""受控图位提示：只接受完整契约的唯一描述片段与正整数位置。"""
import importlib.util
import json
from pathlib import Path
import tempfile
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
spec = importlib.util.spec_from_file_location('builder_hints', ROOT / 'scripts' / 'build-figure-page-view-manifest.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)

class PositionHintTests(unittest.TestCase):
    def load(self, value):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / 'hints.json'
            p.write_text(json.dumps(value, ensure_ascii=False))
            return builder.load_position_hints(str(p))

    def test_accepts_explicit_panel_description_and_position(self):
        out = self.load({'contract': 'daily-publication-review-position-hints-v1', 'hints': [
            {'paperId': '2612.35127', 'descriptionIncludes': '子图 (b) 底部横轴说明',
             'pagePosition': 1, 'reason': 'checkpoint image 1 maps to Figure 2 caption (a)/(b).'}]})
        self.assertEqual(out[0]['pagePosition'], 1)

    def test_rejects_unknown_contract_or_unspecific_description(self):
        with self.assertRaises(ValueError):
            self.load({'contract': 'other', 'hints': []})
        with self.assertRaises(ValueError):
            self.load({'contract': 'daily-publication-review-position-hints-v1', 'hints': [
                {'paperId': '2612.35127', 'descriptionIncludes': '裁切', 'pagePosition': 1, 'reason': 'x'}]})

    def test_recognizes_review_observed_edge_crop_wording(self):
        for phrase in ('图片顶部存在明显裁切', '顶部圆点被顶边拦腰截断',
                       '这属于边缘文字被裁切造成的图片残缺',
                       '图片顶部被裁切：上方折线子图缺少应有的子图(a)标题',
                       '图片顶部发生实质裁切：深蓝色连线在画幅上边缘中途被切断',
                       '图片被严重纵向裁切，实际只是一条页眉与子图标题的窄幅残片：'):
            self.assertTrue(any(marker in phrase for marker in builder.CROP_ISSUES))
            self.assertFalse(any(neg in phrase for neg in builder.NEGATED_CROP_PHRASES))
        phrase = '图像存在裁切残缺但不构成裁切残缺，未发现边缘切断'
        self.assertTrue(any(marker in phrase for marker in builder.CROP_ISSUES))
        self.assertTrue(any(neg in phrase for neg in builder.NEGATED_CROP_PHRASES))
        for phrase in ('局部正文称图中只有两条曲线，与实际像素不符',
                       '代表点缺失标注，正文概括与图像不一致',
                       '局部正文与像素矛盾；图例不完整，不能把正文描述作为像素事实',
                       '图像完整，仅图注文字缺失或无法读取',
                       '图片顶部被裁切但主体仍完整，结论是清晰可读',
                       '图例的裁切说明缺失，图表主体清晰完整',
                       '画面只是轻微压暗，没有边缘被切断'):
            self.assertFalse(any(marker in phrase for marker in builder.CROP_ISSUES))
