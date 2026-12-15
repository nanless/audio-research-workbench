"""核验同一认证 PDF 线框内的多行片段。"""
from pathlib import Path
import sys
import unittest

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from conference_pdf_table_header_display import _merge_grid_lines, _wrapped_pdf_rows


class WrappedRowsTest(unittest.TestCase):
    def test_same_column_and_unique_displaced_continuation(self):
        matrix = [['Name', 'Count', 'Scope'], ['A', '7 anno-', 'Level 1'],
                  ['', 'tated', 'Level 2'], ['Level 3', '', '']]
        grid = [['Name', 'Count', 'Scope'], ['A', '7 anno-\ntated', 'Level 1\nLevel 2\nLevel 3']]
        self.assertEqual(_merge_grid_lines(matrix, grid)[1], ['A', '7 annotated', 'Level 1 Level 2 Level 3'])

    def test_duplicate_targets_changed_unit_and_orphan_are_rejected(self):
        header = ['Name', 'Count', 'Scope']
        matrix = [header, ['A', '7 Hz', '5 Hz'], ['total', '', ''], ['total', '', '']]
        for grid in ([header, ['A', '7 Hz\ntotal', '5 Hz\ntotal']],
                     [header, ['A', '7 kHz', '5 Hz\ntotal\ntotal']],
                     [header, ['A', '7 Hz', '5 Hz\ntotal']],
                     [header, ['A', '7 Hz', '5 Hz\ntotal\ntotal\ntotal']]):
            with self.subTest(grid=grid), self.assertRaises(ValueError):
                _merge_grid_lines(matrix, grid)

    def test_pdf_rule_geometry_and_unchanged_values(self):
        table = {'header': ['Name', 'Score', 'Rate'],
                 'rows': [['Method', '', ''], ['', '0.42', '12 Hz'], ['(Subset)', '', '']]}
        entries = [dict(sourceRow=i, renderedRow=i, sourceColumn=j, renderedColumn=j,
                        sourceText=text, renderedText=text)
                   for i, row in enumerate([table['header'], *table['rows']]) for j, text in enumerate(row)]
        caption = 'TABLE IV PERFORMANCE'
        def pdf_bytes(pages=1, score='0.42', border=True):
            with fitz.open() as doc:
                for _ in range(pages):
                    p = doc.new_page()
                    p.insert_text((106, 70), caption, fontsize=10)
                    for x in ([40, 120, 200, 280] if border else [40, 120, 280]):
                        p.draw_line((x, 80), (x, 138))
                    for y in (80, 100, 138):
                        p.draw_line((40, y), (280, y))
                    for x, text in zip((45, 125, 205), table['header']):
                        p.insert_text((x, 94), text, fontsize=9)
                    for x, y, text in [(45, 114, 'Method'), (45, 128, '(Subset)'),
                                       (125, 120, score), (205, 120, '12 Hz')]:
                        p.insert_text((x, y), text, fontsize=9)
                return doc.tobytes()
        binding = {'cellBindings': entries}
        rows = _wrapped_pdf_rows(pdf_bytes(), caption, table, binding)
        self.assertEqual(rows, [table['header'], ['Method (Subset)', '0.42', '12 Hz']])
        for options in ({'pages': 2}, {'score': '0.43'}, {'border': False}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                _wrapped_pdf_rows(pdf_bytes(**options), caption, table, binding)
        entries[3]['sourceColumn'] = 1
        with self.assertRaises(ValueError):
            _wrapped_pdf_rows(pdf_bytes(), caption, table, binding)


if __name__ == '__main__':
    unittest.main()
