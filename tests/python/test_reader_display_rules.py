import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from reader_display_rules import ambiguous_header, project_layout


class DisplayRules(unittest.TestCase):
    def test_anchors(self):
        anchor = r'\smash{\raise 1.2pt\hbox{\pdfdest name{eq1} xyz}}'
        text = '~~~tex\n' + anchor + '\n~~~\n' + '`' + anchor + '`\n'
        self.assertEqual(project_layout(text + anchor + 'x'), text + 'x')
        self.assertEqual(project_layout('Price $8.20'), 'Price $8.20')
        self.assertEqual(project_layout(r'\pdfdest name{unknown} xyz'), r'\pdfdest name{unknown} xyz')

    def test_operators_survive(self):
        clean = lambda x: project_layout(x, spacing=True)
        self.assertEqual(clean(r'x\hskip 1pt +y'), 'x +y')
        self.assertEqual(clean(r'x\vskip -.3em +y'), 'x +y')
        self.assertEqual(clean(r'x\hskip 1ptunknown'), r'x\hskip 1ptunknown')
        self.assertEqual(clean('x\\hskip 1pt\r\n+y'), 'x \r\n+y')
        for wrong in ['a/b', '-b/a', '-a_b', '-a/b^2']:
            self.assertNotEqual(clean('-a/b'), clean(wrong))

    def test_header(self):
        self.assertTrue(ambiguous_header(['System Noisy', 'WER 64.28', 'SIM 1.00']))
        self.assertTrue(ambiguous_header(['Agent','pass','pass']))
        self.assertFalse(ambiguous_header(['Agent','pass','pass^4']))
        self.assertFalse(ambiguous_header(['Model','0.32 s','1.04 s']))


    def test_reader_length(self):
        from reader_display_rules import validate_length
        record = dict(policy='structured-prose-floor-v1', total=5000, prose=4500, sections=5, sourceChars=9000)
        article = '甲'*4500 + '\n|乙|'*500
        validate_length(record, article, 5)
        for changed in [article[1:], article + '补', '甲'*4499 + '\n|乙|'*501]:
            with self.assertRaises(ValueError):
                validate_length(record, changed, 5)


if __name__ == '__main__':
    unittest.main()
