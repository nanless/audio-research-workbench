"""对公开图号与已封存附录图题的独立绑定做回归。"""
import base64
import hashlib
import importlib.util
from pathlib import Path
import sys
import unittest
import fitz

scripts = Path(__file__).resolve().parents[2] / 'scripts'
sys.path.insert(0, str(scripts))
spec = importlib.util.spec_from_file_location('conference_appendix', scripts / 'conference-page-render.py')
renderer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renderer)


class AppendixFigureTest(unittest.TestCase):
    def setUp(self):
        self.paper = 'conference:demo:2026:conference-paper-id:demo2026-1'
        self.url = 'conference-pdf-figure://conference%3Ademo%3A2026%3Aconference-paper-id%3Ademo2026-1/3'
        self.caption = 'Figure B.1: Duration distribution of recordings'
        self.article = (
            f'正文先提到 Figure 3 和论文图 2、3。\n\n![原论文 Figure 3：{self.caption}]({self.url})\n\n'
            '*论文图 3：时长分布（原论文 Figure 3）。*\n\n'
            '另一处正文 Figure 3。')
        img = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 10, 10), False)
        img.clear_with(100)
        pixels = img.tobytes('png')
        digest = hashlib.sha256(pixels).hexdigest()
        self.figure = dict(ordinal=3, label='Figure 3', caption=self.caption, url=self.url,
                           chineseCaption='时长分布', asset=dict(base64=base64.b64encode(pixels).decode(),
                           sha256=digest), sourceDomSha256=renderer.stable_sha(
                               dict(kind='pdf-figure', sourceRef='pdf:figure:B.1:page:2',
                                    caption=self.caption, assetSha256=digest)))

    def display(self, *, pages=None, article=None, figure=None, sealed=None):
        with fitz.open() as doc:
            for text in pages or ['Figure 3: Actual regular figure', self.caption]:
                doc.new_page().insert_text((55, 100), text)
            pdf = doc.tobytes()
        return renderer._appendix_display(article or self.article, [figure or self.figure],
                                          pdf, sealed or self.caption, self.paper)

    def test_only_bound_figure_and_caption_change(self):
        expected = self.article.replace('原论文 Figure 3：Figure B.1: ', '原论文 Figure B.1：').replace(
            '（原论文 Figure 3）', '（原论文 Figure B.1）')
        self.assertEqual(self.display(), expected)
        self.assertEqual(renderer._appendix_figures({'apiReaderFigures': [
            dict(self.figure, caption='Figure 4: Normal'), dict(self.figure, label='Figure B.1'),
            self.figure]}), [self.figure])

    def test_ambiguous_or_changed_source_fails(self):
        for options in [dict(pages=[self.caption, self.caption]), dict(pages=[self.caption]),
                        dict(pages=['Prior', self.caption + ' modified']), dict(sealed=self.caption * 2),
                        dict(figure=dict(self.figure, sourceDomSha256='0' * 64)),
                        dict(figure=dict(self.figure, asset=dict(self.figure['asset'], sha256='0' * 64))),
                        dict(article=self.article.replace('时长分布', '新内容')),
                        dict(article=self.article.replace('论文图 3：', '论文图 2、3：')),
                        dict(article=self.article.replace('Duration', 'Wrong')),
                        dict(article=self.article + '\n' + self.article)]:
            with self.subTest(keys=list(options)), self.assertRaises(ValueError):
                self.display(**options)


if __name__ == '__main__':
    unittest.main()
