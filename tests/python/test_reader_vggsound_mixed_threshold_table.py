"""The equal printed threshold names still need independent column evidence."""
import copy
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import reader_authenticated_pdf_hierarchical_table as rule


def fixture():
    caption = rule.VGGSOUND_ABLATION_CAPTION
    rows = [
        ('(a)', '37.23 73.38 28.94 21.94 27.39 52.58 16.15 15.47'),
        ('(b)', '38.65 75.15 32.66 22.97 28.93 53.41 18.84 16.27'),
        ('(c)', '45.17 79.41 41.84 26.88 32.71 63.33 25.62 19.68'),
        ('(d)', '35.68 67.38 26.69 20.93 26.00 50.92 17.40 15.75'),
        ('Ours', '52.96 83.17 53.27 31.96 39.30 69.42 33.59 23.52'),
    ]
    with fitz.open() as document:
        for _ in range(15):
            page = document.new_page(width=612, height=792)
        page.insert_text((200, 124), caption, fontsize=7)
        for x, label in ((291, 'VGGSound-Duet (BBox-based)'), (405, 'VGGSound-DuetMask')):
            page.insert_text((x, 146), label, fontsize=6)
        page.insert_text((336, 155), 'CIoU@0.3(%)', fontsize=6)
        page.insert_text((437, 155), 'CIoU@0.3', fontsize=6)
        for i, (label, values) in enumerate(rows):
            baseline = 164 + 7 * i
            page.insert_text((147, baseline), label, fontsize=6)
            for x, value in zip((282, 310, 345, 375, 395, 417, 442, 464), values.split()):
                page.insert_text((x, baseline), value, fontsize=6)
        raw = document.tobytes()
    quotes = [caption + '\nVGGSound-DuetMask\nComponents\nVGGSound-Duet (BBox-based)',
              'Setting #\nCIoU@0.3(%) AUC (%) CAP CIoU@0.1 CIoU@0.3 AUC',
              ' '.join(rows[2]), ' '.join(rows[4])]
    table = {'header': ['Setting #', 'CIoU@0.3(%)', 'CIoU@0.3'],
             'rows': [['(c)', '41.84', '25.62'], ['Ours', '53.27', '33.59']]}
    return raw, table, quotes


class VggsoundMixedThresholdTableTest(unittest.TestCase):
    def prove(self, raw, value, quotes):
        table = {**value, 'markdown': '\n'.join('| ' + ' | '.join(row) + ' |' for row in
                 (value['header'], ['---'] * 3, *value['rows']))}
        return rule.prove_pdf_bytes(raw, table, quotes)

    def test_uses_both_original_leaf_positions_and_rejects_changed_cells(self):
        raw, view, quotes = fixture()
        with self.assertRaises(ValueError):
            self.prove(raw, view, quotes)
        with patch.object(rule, 'VGGSOUND_ABLATION_PDF_SHA256', rule.sha(raw)):
            proof = self.prove(raw, view, quotes)
            self.assertEqual(proof['grid']['page'], 15)
            self.assertEqual([item[4] for item in proof['grid']['leafWords']], ['CIoU@0.3(%)', 'CIoU@0.3'])
            self.assertEqual([(r['sourceRow'], r['values'][0]['sourceValue']) for r in proof['rows']],
                             [(3, '41.84'), (5, '53.27')])
            for mutate in (
                lambda t: t['header'].__setitem__(2, 'CIoU@0.3(%)'),
                lambda t: t['rows'][1].__setitem__(2, '33.58'),
                lambda t: t['rows'][1].__setitem__(slice(1, None), ['33.59', '53.27']),
                lambda t: t['rows'][1].__setitem__(2, '25.62'),
            ):
                invalid = copy.deepcopy(view)
                mutate(invalid)
                with self.assertRaises(ValueError):
                    self.prove(raw, invalid, quotes)
            with self.assertRaisesRegex(ValueError, 'complete_row_quote_missing'):
                self.prove(raw, view, quotes[:-1] + ['Ours 53.27 33.59'])
