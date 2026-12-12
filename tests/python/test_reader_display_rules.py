import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from reader_display_rules import ambiguous_header, project_layout, count_length, validate_length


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
        record = dict(policy='structured-prose-floor-v1', total=5000, prose=4500, sections=5, sourceChars=9000)
        article = '甲'*4500 + '\n|乙|'*500
        validate_length(record, article, 5)
        for changed in [article[1:], article + '补', '甲'*4499 + '\n|乙|'*501]:
            with self.assertRaises(ValueError):
                validate_length(record, changed, 5)

        for field, value in [('policy', 'unknown'), ('sourceChars', False), ('sourceChars', -1),
                             ('total', 5000.0), ('prose', 4500.0), ('sections', 5.0)]:
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                validate_length({**record, field: value}, article, 5)

    def test_javascript_whitespace_and_non_prose(self):
        article = '\n'.join(['甲', '\ufeff|乙|', '\x85|丙|', ' ![丁](url)', '\u3000*论文图',
                             '> **看图路径', '**戊 × 己：**', '庚'])
        self.assertEqual(count_length(article), (14, 3))

    def test_reader_limits_are_inclusive_even_for_short_sources(self):
        for total, plain, sections, ok in [
            (4999, 4999, 5, False), (5000, 4499, 5, False), (5000, 4500, 5, True),
            (18000, 18000, 9, True), (18001, 18001, 9, False), (5000, 5000, 4, False),
            (5000, 5000, 10, False),
        ]:
            article = '甲' * plain + '\n|' + '乙' * (total - plain)
            for source in (17999, 18000, 44999, 45000):
                record = dict(policy='structured-prose-floor-v1', total=total, prose=plain,
                              sections=sections, sourceChars=source)
                with self.subTest(**record):
                    if ok:
                        validate_length(record, article, sections)
                    else:
                        with self.assertRaises(ValueError):
                            validate_length(record, article, sections)

    def test_publication_keeps_legacy_rules_and_counts_only_saved_article(self):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_reader_formula_source_integrity import fixture, publish, reseal_llm_api_reader_fixture
        paper, payload = fixture()
        plan = paper['apiReaderPlan']
        plan['structuredSourcePayload'] = payload
        reseal_llm_api_reader_fixture(paper)
        stage = paper['analysisManifest']['stages']['apiReaderArticle']
        check = publish._validate_api_reader_source_bindings
        self.assertNotIn('lengthEvidence', stage)
        self.assertLess(count_length(paper['apiReaderArticle'])[0], 5000)
        self.assertEqual(check(paper)['formulaCount'], 1)
        self.assertNotIn('lengthEvidence', stage)

        # Isolate the new length check from the fixture's table and formula bindings.
        plan['sections'] = plan['sections'][:5]
        paper['apiReaderArticle'] += '\n\n' + '甲' * 5000
        total, prose = count_length(paper['apiReaderArticle'])
        stage['lengthEvidence'] = dict(policy='structured-prose-floor-v1', total=total,
                                       prose=prose, sections=5, sourceChars=12000)
        reseal_llm_api_reader_fixture(paper)
        page = paper['apiReaderArticle'] + '\n\n页面追加内容'
        self.assertEqual(check(paper, page)['formulaCount'], 1)
        stage['lengthEvidence']['total'] = count_length(page)[0]
        with self.assertRaisesRegex(publish.PublishDataValidationError, '篇幅重验失败'):
            check(paper, page)


if __name__ == '__main__':
    unittest.main()
