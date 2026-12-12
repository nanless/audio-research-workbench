import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from reader_figure_correspondence import locate, project_direct_labels


class FigureLocations(unittest.TestCase):
    def test_two_figures_on_one_page(self):
        caption = 'An encoder with an additional attention mechanism.'
        figure = dict(label='Figure 10:', caption='Figure 10: ' + caption, ordinal=4,
                      url='https://arxiv.org/html/1234.56789v1/diagram.svg', sourceDomSha256='a'*64)
        pdf = 'Figure 9 | ' + caption + '\nFigure 10: Completely different model on the same page.'
        records = locate([figure], ['intro', pdf])
        self.assertEqual(records[0]['pdfNumber'], 9)
        self.assertEqual(records[0]['pdfPage'], 2)
        text = f'![原论文 Figure 10：图]({figure["url"]})\n\n*论文图 4：结构（原论文 Figure 10）。*'
        self.assertEqual(project_direct_labels(text, [figure], records).count('HTML Figure 10，PDF 第 2 页 Figure 9'), 2)
        repeated = locate([figure], [pdf, pdf])
        self.assertNotIn('pdfNumber', repeated[0])
        self.assertNotIn('PDF', project_direct_labels(text, [figure], repeated))
        with self.assertRaises(ValueError):
            project_direct_labels(text, [dict(figure, ordinal=3)], records)


if __name__ == "__main__":
    unittest.main()
