import importlib.util
import pathlib
import sys
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
SPEC = importlib.util.spec_from_file_location(
    'conference_page_render_table_math', ROOT / 'scripts' / 'conference-page-render.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class TableDisplayMathTest(unittest.TestCase):
    def test_escapes_math_absolute_pipes_only_in_table_header(self):
        article = (
            '正文绝对值 |∆P| 保持原样。\n\n'
            '| Scenario | Success | Avg δ | Avg |∆P| | Avg |∆D| |\n'
            '| --- | --- | --- | --- | --- |\n'
            '| Low/Short →High/Long | 96.1% | 3.03 | 28.6 ST | 12.8 T |\n'
            '| High/Short →Low/Long | 82.2% | 5.80 | 32.4 ST | 15.2 T |\n'
        )
        out = MODULE.normalize_conference_table_display_math(article)
        self.assertIn('正文绝对值 |∆P| 保持原样。', out)
        self.assertIn('| Avg $\\lvert\\Delta P\\rvert$ | Avg $\\lvert\\Delta D\\rvert$ |', out)
        header = MODULE._split_markdown_table_header_cells(out.splitlines()[2])
        self.assertEqual(len(header), 5)
        self.assertEqual(out.splitlines()[4:], article.splitlines()[4:])
        self.assertEqual(out, MODULE.normalize_conference_table_display_math(out))

    def test_already_escaped_header_is_normalized_without_changing_values(self):
        article = (
            '| Scenario | Success | Avg δ | Avg \\|∆P\\| | Avg \\|∆D\\| |\n'
            '| --- | --- | --- | --- | --- |\n'
            '| Low/Short →High/Long | 96.1% | 3.03 | 28.6 ST | 12.8 T |\n'
        )
        out = MODULE.normalize_conference_table_display_math(article)
        self.assertIn('Avg $\\lvert\\Delta P\\rvert$', out)
        self.assertNotIn('|∆P|', out)
        self.assertIn('| Low/Short →High/Long | 96.1% | 3.03 | 28.6 ST | 12.8 T |', out)
        self.assertEqual(len(MODULE._split_markdown_table_header_cells(out.splitlines()[0])), 5)

    def test_restores_time_srp_superscript_only_for_matching_table(self):
        article = (
            '| Method | Other |\n'
            '| --- | --- |\n'
            '| Time (s) | 1.4 · 104 | 38.4 |\n\n'
            '| Angle | SRP | Other |\n'
            '| --- | --- | --- |\n'
            '| Time (s) | 1.4 · 104 | 38.4 |\n\n'
            '| Other | Value |\n'
            '| --- | --- |\n'
            '| Time (s) | 1.4 · 104 |\n'
        )
        out = MODULE.normalize_conference_table_display_math(article)
        blocks = out.split('\n\n')
        self.assertIn('| 1.4 · 104 |', blocks[0])
        self.assertIn('| Time (s) | 1.4 · 10^4 | 38.4 |', blocks[1])
        self.assertIn('| Time (s) | 1.4 · 104 |', blocks[2])
        self.assertEqual(out.replace('10^4', '104'), article)

    def test_rejects_malformed_or_nonmatching_values_unchanged(self):
        samples = [
            '普通正文 1.4 · 104 不在表格中',
            '| Time (s) | SRP |\n| --- | --- |\n| Time (s) | 1.4 · 105 |\n',
            '| Time (s) | SRP |\n| --- | --- |\n| Time (s) | 95.1 |\n',
            '| Scenario | Avg |x| |\n| --- | --- |\n| A | 28.6 |\n',
        ]
        for sample in samples:
            self.assertEqual(MODULE.normalize_conference_table_display_math(sample), sample)

    def test_rebuilds_channel_patient_first_column_without_changing_values(self):
        channels = ['(4)', '(5)', '(7)', '(8)', '(10)', '(19)']
        rows = []
        index = 0
        for channel in channels:
            for label in ['MDD', 'Normal']:
                rows.append(f'| {label} | 0.{index + 10} | 0.31 | 0.05 | 0.66 | 0.614 | 0.479 | 0.084 | 0.80 |')
                index += 1
        header = '| Channel Patient | LAM | Test 1 DET | Test 1 RR | Λ | LAM | Test 2 DET | Test 2 RR | Λ |'
        separator = '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
        article = '\n'.join([header, separator] + rows) + '\n'
        out = MODULE.rebuild_channel_patient_display_table(article)
        out_lines = out.splitlines()
        self.assertEqual(out_lines[0], '| Channel · Patient | LAM | Test 1 DET | Test 1 RR | Λ | LAM | Test 2 DET | Test 2 RR | Λ |')
        self.assertEqual(out_lines[1], separator)
        self.assertEqual(len(out_lines), 14)
        self.assertIn('| AF4 (4) · MDD |', out_lines[2])
        self.assertIn('| AF4 (4) · Normal |', out_lines[3])
        self.assertIn('| FC2 (19) · Normal |', out_lines[13])
        for old, new in zip(rows, out_lines[2:]):
            self.assertEqual(old.split('|')[2:], new.split('|')[2:])
        self.assertEqual(out, MODULE.rebuild_channel_patient_display_table(out))

    def test_rejects_wrong_channel_order_or_incomplete_patient_rows(self):
        header = '| Channel Patient | LAM | Test 1 DET | Test 1 RR | Λ | LAM | Test 2 DET | Test 2 RR | Λ |'
        separator = '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
        bad = [f'| {"MDD" if i % 2 == 0 else "Normal"} | 0.1 | 0.2 | 0.3 | 0.4 | 0.5 | 0.6 | 0.7 | 0.8 |'
               for i in range(12)]
        bad[1] = bad[0]
        article = '\n'.join([header, separator] + bad) + '\n'
        self.assertEqual(MODULE.rebuild_channel_patient_display_table(article), article)
        short = '\n'.join([header, separator] + bad[:10]) + '\n'
        self.assertEqual(MODULE.rebuild_channel_patient_display_table(short), short)


if __name__ == '__main__':
    unittest.main()
