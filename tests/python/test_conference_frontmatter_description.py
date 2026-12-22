import importlib.util
import json
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
SPEC = importlib.util.spec_from_file_location('conference_page_render_desc', ROOT / 'scripts' / 'conference-page-render.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FrontmatterDescriptionDisplayTest(unittest.TestCase):
    def test_sigma_latex_spells_unicode_in_description_only(self):
        source = r"""带加性噪声的 H_{u0,\sigma'} 与 \Sigma"""
        out = MODULE.display_frontmatter_description(source)
        self.assertEqual(out, "带加性噪声的 H_{u0,σ'} 与 Σ")
        self.assertNotIn('\\sigma', out)
        self.assertNotIn('\\Sigma', out)

    def test_other_latex_and_plain_text_preserved(self):
        for value in [r'$H_{u0,0}$ 与 \alpha 系数', '普通中文 description', '']:
            self.assertEqual(MODULE.display_frontmatter_description(value), value)

    def test_json_description_has_no_sigma_backslash_escape(self):
        out = MODULE.display_frontmatter_description(r"""带加性噪声的 H_{u0,\sigma'}""")
        self.assertEqual(json.dumps(out, ensure_ascii=False), '"带加性噪声的 H_{u0,σ\'}"')


if __name__ == '__main__':
    unittest.main()
