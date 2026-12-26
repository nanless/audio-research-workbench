import unittest
from test_publish_to_blog import publish_to_blog as blog


class ReaderBacktickTableEscapeTest(unittest.TestCase):
    def test_escaped_isolated_backtick_compares_equal_to_raw_source(self):
        raw = "Cos`ı fan tutte"
        escaped = r"Cos\`ı fan tutte"
        self.assertEqual(blog._reader_cell_comparison(escaped), blog._reader_cell_comparison(raw))
        # Existing pipe symmetry is unchanged.
        self.assertEqual(blog._reader_cell_comparison(r"a \| b"), blog._reader_cell_comparison("a | b"))

    def test_parser_keeps_all_columns_when_cell_has_escaped_backtick(self):
        markdown = "| Opera | Count | Language |\n| --- | --- | --- |\n| Cos\\`ı fan tutte | 1790 | Dutch |"
        table = blog._api_reader_markdown_tables(markdown)[0]
        self.assertEqual(table["rows"], [["Cos\\`ı fan tutte", "1790", "Dutch"]])
        self.assertEqual(blog._reader_cell_comparison(table["rows"][0][0]),
                         blog._reader_cell_comparison("Cos`ı fan tutte"))


if __name__ == "__main__":
    unittest.main()
