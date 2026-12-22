import importlib.util
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
SPEC = importlib.util.spec_from_file_location('conference_page_render', ROOT / 'scripts' / 'conference-page-render.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class MarkdownTableSeparatorAlignmentTest(unittest.TestCase):
    def test_mismatched_separator_is_aligned_to_header_columns(self):
        article = '前文\n\n| A | B | C |\n| --- | --- |\n| 1 | 2 | 3 |\n\n后文\n'
        fixed = MODULE.align_markdown_table_separators(article)
        self.assertEqual(fixed, '前文\n\n| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n\n后文\n')

    def test_alignment_markers_preserved_and_extra_columns_removed(self):
        article = '| A | B |\n| :--- | ---: | :--- | --- |\n| 1 | 2 |\n'
        fixed = MODULE.align_markdown_table_separators(article)
        self.assertEqual(fixed, '| A | B |\n| :--- | ---: |\n| 1 | 2 |\n')

    def test_correct_table_and_fenced_examples_remain_byte_identical(self):
        correct = '| Setting | Hue AE ↓ | Saturation PCC ↑ | CCC ↑ | Value PCC ↑ | CCC ↑ |\n| --- | --- | --- | --- | --- | --- |\n| SVR models |  |  |  |  |  |\n'
        self.assertEqual(MODULE.align_markdown_table_separators(correct), correct)
        fenced = '```\n| A | B |\n| --- |\n```\n'
        self.assertEqual(MODULE.align_markdown_table_separators(fenced), fenced)

    def test_plain_pipe_prose_without_separator_is_unchanged(self):
        text = '普通说明 | 不是表格\n| 也不是分隔行\n'
        self.assertEqual(MODULE.align_markdown_table_separators(text), text)

    def test_escaped_pipes_in_header_are_cell_content_not_columns(self):
        correct = ('| Scenario | Success | Avg δ | Avg \\|∆P\\| | Avg \\|∆D\\| |\n'
                   '| --- | --- | --- | --- | --- |\n'
                   '| Low/Short → High/Long | 96.1% | 3.03 | 28.6 ST | 12.8 T |\n')
        self.assertEqual(MODULE.align_markdown_table_separators(correct), correct)

    def test_mismatched_separator_with_escaped_header_uses_logical_columns(self):
        article = ('| Scenario | Avg \\|∆P\\| | Avg \\|∆D\\| |\n'
                   '| --- | ---: | --- | --- | --- | --- | --- | --- | --- |\n'
                   '| A | 1 | 2 |\n')
        fixed = MODULE.align_markdown_table_separators(article)
        self.assertEqual(fixed, '| Scenario | Avg \\|∆P\\| | Avg \\|∆D\\| |\n| --- | ---: | --- |\n| A | 1 | 2 |\n')


if __name__ == '__main__':
    unittest.main()
