import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import reader_authenticated_pdf_hierarchical_table as rule


def build_bottom_caption_pdf(*, with_preceding_table=False, missing_bottom_rule=False):
    """Build a synthetic PDF with Table 2 caption placed BELOW the bottom horizontal rule."""
    doc = rule.fitz.open()
    page = doc.new_page(width=560, height=520)

    if with_preceding_table:
        # Preceding unrelated Table 1 higher on the same page
        page.insert_text((40, 35), 'Table 1: Unrelated latency overview.', fontsize=9)
        for y in [45, 70, 110]:
            page.draw_line((40, y), (500, y))
        page.insert_text((40, 62), 'System', fontsize=9)
        page.insert_text((200, 62), 'RTF', fontsize=9)
        page.insert_text((320, 62), 'Params', fontsize=9)
        page.insert_text((40, 92), 'OldSys', fontsize=9)
        page.insert_text((200, 92), '0.45', fontsize=9)
        page.insert_text((320, 92), '12.0', fontsize=9)

    # Target table positioned above its bottom caption
    y_top, y_mid, y_bot = 170, 225, 305
    page.draw_line((40, y_top), (500, y_top))
    page.draw_line((40, y_mid), (500, y_mid))
    if not missing_bottom_rule:
        page.draw_line((40, y_bot), (500, y_bot))

    page.insert_text((40, 212), 'Method', fontsize=9)
    xs = [180, 260, 360, 440]
    for x, lbl in zip(xs, ['EER', 'minDCF', 'EER', 'minDCF']):
        page.insert_text((x, 212), lbl, fontsize=9)
    for idx, grp in enumerate(('Clean', 'Noisy')):
        s = xs[idx * 2]
        e = xs[idx * 2 + 1] + rule.fitz.get_text_length('minDCF', fontsize=9)
        c = (s + e) / 2
        page.insert_text((c - rule.fitz.get_text_length(grp, fontsize=9) / 2, 190), grp, fontsize=9)

    rows = [('Alpha', ['1.20', '0.81', '2.30', '0.72']), ('Beta', ['1.40', '0.79', '2.50', '0.70'])]
    for idx, (label, vals) in enumerate(rows):
        y = 250 + idx * 25
        page.insert_text((40, y), label, fontsize=9)
        for x, val in zip(xs, vals):
            page.insert_text((x, y), val, fontsize=9)

    # Bottom caption placed below y_bot
    page.insert_text((40, 325), 'Table 2: Bottom-caption evaluation of EER (%) and minDCF.', fontsize=9)

    raw = doc.tobytes()
    doc.close()
    rendered = {
        'header': ['Method', 'Clean EER (%)', 'Clean minDCF', 'Noisy EER (%)', 'Noisy minDCF'],
        'rows': [[label, *vals] for label, vals in rows]
    }
    rendered['markdown'] = (
        '| ' + ' | '.join(rendered['header']) + ' |\n'
        + '| --- | --- | --- | --- | --- |\n'
        + '\n'.join('| ' + ' | '.join(r) + ' |' for r in rendered['rows'])
    )
    quotes = [' '.join([label, *vals]) for label, vals in rows]
    return raw, rendered, quotes


def build_wrapped_label_and_delta_pdf(*, excessive_label_gap=False, wrapped_prefix=False, with_subgroups=False):
    """Build a synthetic 2D PDF table exercising:
    (a) bottom caption,
    (b) wrapped col-0 multi-line labels,
    (c) inline AND wrapped parenthetical relative-delta tokens (+0.5%) / (-0.2%),
    (d) sub-group horizontal divider rows.
    """
    doc = rule.fitz.open()
    page = doc.new_page(width=580, height=520)

    xs = [240, 350, 460]

    def centred(x, y, text, size=8.5):
        page.insert_text((x - rule.fitz.get_text_length(text, fontsize=size) / 2, y), text, fontsize=size)

    y_top = 60
    y_hdr_bot = 100
    page.draw_line((40, y_top), (540, y_top))
    page.draw_line((40, y_hdr_bot), (540, y_hdr_bot))

    page.insert_text((40, 90), 'Model', fontsize=8.5)
    for x, lbl in zip(xs, ['WER (%)', 'CER (%)', 'ACC (%)']):
        centred(x, 90, lbl)

    y_cur = 118
    if with_subgroups:
        # Sub-group divider 1: cross-column banner
        page.insert_text((40, y_cur), 'Zero-shot Baselines on Clean Split', fontsize=8.5)
        y_cur += 20

    # Row 1: baseline with inline parenthetical delta on col 3
    page.insert_text((40, y_cur), 'BaseAudio', fontsize=8.5)
    centred(xs[0], y_cur, '8.4')
    centred(xs[1], y_cur, '4.1')
    centred(xs[2], y_cur, '86.2 (+0.0%)')
    y_cur += 24

    if with_subgroups:
        # Horizontal rule + sub-group divider 2
        page.draw_line((40, y_cur - 10), (540, y_cur - 10))
        y_cur += 6
        page.insert_text((40, y_cur), 'Fine-tuned Streaming Systems', fontsize=8.5)
        y_cur += 20

    # Row 2: wrapped col-0 multi-line label + wrapped parenthetical deltas directly under each column center
    if wrapped_prefix:
        page.insert_text((40, y_cur), 'Hierarchical Audio', fontsize=8.5)
        y_cur += 11
        page.insert_text((40, y_cur), 'Transformer', fontsize=8.5)
        centred(xs[0], y_cur, '6.2')
        centred(xs[1], y_cur, '2.9')
        centred(xs[2], y_cur, '91.5')
        y_cur += 11
        centred(xs[0], y_cur, '(-2.2%)')
        centred(xs[1], y_cur, '(-1.2%)')
        centred(xs[2], y_cur, '(+5.3%)')
        y_cur += 24
    else:
        page.insert_text((40, y_cur), 'Hierarchical Audio', fontsize=8.5)
        centred(xs[0], y_cur, '6.2')
        centred(xs[1], y_cur, '2.9')
        centred(xs[2], y_cur, '91.5')
        gap = 26 if excessive_label_gap else 11
        y_cur += gap
        page.insert_text((40, y_cur), 'Transformer', fontsize=8.5)
        if not excessive_label_gap:
            centred(xs[0], y_cur, '(-2.2%)')
            centred(xs[1], y_cur, '(-1.2%)')
            centred(xs[2], y_cur, '(+5.3%)')
        y_cur += 24

    # Row 3: identical base name in second subgroup when with_subgroups=True, or third unique row
    r3_label = 'BaseAudio' if with_subgroups else 'CompactModel'
    page.insert_text((40, y_cur), r3_label, fontsize=8.5)
    centred(xs[0], y_cur, '7.1')
    centred(xs[1], y_cur, '3.5')
    centred(xs[2], y_cur, '89.0 (+2.8%)')
    y_bot = y_cur + 14
    page.draw_line((40, y_bot), (540, y_bot))

    # Bottom caption below table
    page.insert_text((40, y_bot + 18), 'Table 6: Streaming ASR comparison with relative gains.', fontsize=8.5)

    raw = doc.tobytes()
    doc.close()

    rows_data = [
        ['BaseAudio', '8.4', '4.1', '86.2 (+0.0%)'],
        ['Hierarchical Audio Transformer', '6.2 (-2.2%)', '2.9 (-1.2%)', '91.5 (+5.3%)'],
        [r3_label, '7.1', '3.5', '89.0 (+2.8%)']
    ]
    rendered = {
        'header': ['Model', 'WER (%)', 'CER (%)', 'ACC (%)'],
        'rows': rows_data
    }
    rendered['markdown'] = (
        '| Model | WER (%) | CER (%) | ACC (%) |\n'
        '| --- | --- | --- | --- |\n'
        + '\n'.join('| ' + ' | '.join(r) + ' |' for r in rows_data)
    )
    if wrapped_prefix:
        row2_quote = 'Hierarchical Audio Transformer 6.2 2.9 91.5 (-2.2%) (-1.2%) (+5.3%)'
    else:
        row2_quote = 'Hierarchical Audio 6.2 2.9 91.5 Transformer (-2.2%) (-1.2%) (+5.3%)'
    quotes = [
        'BaseAudio 8.4 4.1 86.2 (+0.0%)',
        row2_quote,
        f'{r3_label} 7.1 3.5 89.0 (+2.8%)'
    ]
    return raw, rendered, quotes


class GeneralizedHierarchicalPdfTableTests(unittest.TestCase):
    def test_bottom_caption_upward_rule_search_and_preceding_table_isolation(self):
        raw, table, quotes = build_bottom_caption_pdf(with_preceding_table=True)
        proof = rule.prove_pdf_bytes(raw, table, quotes)
        self.assertEqual(proof['contract'], rule.CONTRACT)
        self.assertEqual(proof['grid']['headerKind'], 'generalized-2d-hierarchical-v1')
        self.assertEqual(proof['grid']['captionPosition'], 'bottom')
        self.assertEqual([c['groups'] for c in proof['grid']['sourceColumns']],
                         [['Clean'], ['Clean'], ['Noisy'], ['Noisy']])
        self.assertEqual([c['unit'] for c in proof['grid']['sourceColumns']], ['%', None, '%', None])
        self.assertEqual(len(proof['grid']['sourceRows']), 2)
        self.assertEqual(len(proof['grid']['glyphs']), sum(len(w[4]) for w in proof['grid']['words']))
        digest = proof.pop('evidenceSha256')
        self.assertEqual(digest, rule.stable(proof))

        # Negative: missing bottom rule must reject
        broken, _, _ = build_bottom_caption_pdf(missing_bottom_rule=True)
        with self.assertRaises(ValueError):
            rule.prove_pdf_bytes(broken, table, quotes)

    def test_wrapped_col0_label_and_inline_plus_wrapped_relative_deltas(self):
        for wrapped_prefix in (False, True):
            with self.subTest(wrapped_prefix=wrapped_prefix):
                raw, table, quotes = build_wrapped_label_and_delta_pdf(wrapped_prefix=wrapped_prefix)
                proof = rule.prove_pdf_bytes(raw, table, quotes)
                self.assertEqual(proof['grid']['headerKind'], 'generalized-2d-hierarchical-v1')
                self.assertEqual(proof['grid']['captionPosition'], 'bottom')
                row2 = proof['grid']['sourceRows'][1]
                self.assertEqual(row2['rowLabel'], 'Hierarchical Audio Transformer')
                self.assertEqual([c['text'] for c in row2['cells']],
                                 ['6.2 (-2.2%)', '2.9 (-1.2%)', '91.5 (+5.3%)'])
                self.assertEqual([c['deltaText'] for c in row2['cells']],
                                 ['(-2.2%)', '(-1.2%)', '(+5.3%)'])
                self.assertTrue(len(proof['grid']['glyphs']) > 0)

                # Compact delta rendering without space before '(' also maps verbatim
                compact_table = copy.deepcopy(table)
                compact_table['rows'][1][1] = '6.2(-2.2%)'
                compact_table['markdown'] = compact_table['markdown'].replace('6.2 (-2.2%)', '6.2(-2.2%)')
                self.assertTrue(rule.prove_pdf_bytes(raw, compact_table, quotes))

                # Tampered delta value MUST reject
                bad = copy.deepcopy(table)
                bad['rows'][1][1] = '6.2 (-2.5%)'
                with self.assertRaises(ValueError):
                    rule.prove_pdf_bytes(raw, bad, quotes)

    def test_excessive_vertical_gap_refuses_wrapped_label_absorption(self):
        raw, table, quotes = build_wrapped_label_and_delta_pdf(excessive_label_gap=True)
        with self.assertRaises(ValueError):
            rule.prove_pdf_bytes(raw, table, quotes)

    def test_subgroup_horizontal_divider_detection_and_condition_path_scoping(self):
        raw, table, quotes = build_wrapped_label_and_delta_pdf(with_subgroups=True)
        proof = rule.prove_pdf_bytes(raw, table, quotes)
        dividers = proof['grid']['subGroupDividers']
        self.assertEqual([d['text'] for d in dividers], [
            'Zero-shot Baselines on Clean Split',
            'Fine-tuned Streaming Systems'
        ])
        self.assertEqual(proof['grid']['sourceRows'][0]['conditionPath'][0]['text'],
                         'Zero-shot Baselines on Clean Split')
        self.assertEqual(proof['grid']['sourceRows'][1]['conditionPath'][0]['text'],
                         'Fine-tuned Streaming Systems')
        self.assertEqual(proof['grid']['sourceRows'][2]['conditionPath'][0]['text'],
                         'Fine-tuned Streaming Systems')
        # Duplicate rowLabel 'BaseAudio' is uniquely disambiguated by distinct subgroup conditionPath + full row quote!
        self.assertEqual(proof['rows'][0]['sourceRow'], 1)
        self.assertEqual(proof['rows'][2]['sourceRow'], 3)

        # Swapping quote of subgroup 2 BaseAudio onto subgroup 1 BaseAudio must fail
        bad_subset = copy.deepcopy(table)
        bad_subset['rows'] = [table['rows'][0]]
        bad_subset['markdown'] = (
            '| Model | WER (%) | CER (%) | ACC (%) |\n| --- | --- | --- | --- |\n'
            + '| ' + ' | '.join(table['rows'][0]) + ' |'
        )
        with self.assertRaises(ValueError):
            rule.prove_pdf_bytes(raw, bad_subset, [quotes[2]])

    def test_relaxed_typography_word_pdf_square_bracket_units_and_negative_guards(self):
        """Support Word/LibreOffice PDFs with 0.5pt rule insets, 1.4pt subscript baseline shift,
        parenthesized years in model names, dashes, significance asterisks, and K/M/B params."""
        def build_word_style_pdf(*, params_in_unit_col=False):
            doc = rule.fitz.open()
            page = doc.new_page(width=560, height=400)
            page.insert_text((40, 45), 'Table 1: Benchmark results on VoiceBank-DEMAND.', fontsize=9)
            # Word/LibreOffice stroke-cap insets differ by 0.25-0.5pt across rules
            page.draw_line((40.0, 60), (500.0, 60))
            page.draw_line((40.25, 78), (499.75, 78))
            page.draw_line((40.125, 96), (499.875, 96))
            page.draw_line((40.5, 162), (499.5, 162))

            xs = [210, 270, 325, 385, 445]
            page.insert_text((40, 72), 'Model', fontsize=9)
            page.insert_text((xs[0], 72), 'PESQ[8khz]', fontsize=9)
            page.insert_text((xs[1], 72), 'SISDR', fontsize=9)
            # Simulate subscript baseline shift of 1.4pt on Lalgo[ms]
            page.insert_text((xs[2], 73.4), 'Lalgo[ms]', fontsize=9)
            page.insert_text((xs[3], 72), 'Fs[kHz]', fontsize=9)
            page.insert_text((xs[4], 72), 'Params', fontsize=9)

            rows = [
                ('Noisy Input', ['1.97', '8.4', '-', '-', '-']),
                ('Diffusion Buffer (2025)', ['2.45', '14.5', '176M' if params_in_unit_col else '176', '16', '2.2M']),
                ('VELLSE v1.0alpha', ['2.51*', '16.0*', '1.98', '48', '1.5M']),
            ]
            for idx, (label, vals) in enumerate(rows):
                y = 90 + idx * 24
                page.insert_text((40, y), label, fontsize=9)
                for x, val in zip(xs, vals):
                    page.insert_text((x, y), val, fontsize=9)

            raw = doc.tobytes()
            doc.close()
            header = ['Model', 'PESQ[8khz]', 'SISDR', 'Lalgo[ms]', 'Fs[kHz]', 'Params']
            rendered = {
                'header': header,
                'rows': [[label, *vals] for label, vals in rows],
            }
            rendered['markdown'] = (
                '| ' + ' | '.join(header) + ' |\n'
                + '| ' + ' | '.join(['---'] * len(header)) + ' |\n'
                + '\n'.join('| ' + ' | '.join(r) + ' |' for r in rendered['rows'])
            )
            quotes = [
                'Table 1: Benchmark results on VoiceBank-DEMAND.',
                '\n'.join(['Model PESQ[8khz] SISDR Lalgo[ms] Fs[kHz] Params'] + [' '.join([l, *v]) for l, v in rows]),
            ]
            return raw, rendered, quotes

        # Positive: exact verbatim table with square-bracket units succeeds uniquely
        raw, rendered, quotes = build_word_style_pdf()
        proof = rule.prove_pdf_bytes(raw, rendered, quotes)
        self.assertEqual([(c['metric'], c['unit']) for c in proof['columns']], [('Lalgo', 'ms'), ('Fs', 'khz')])
        self.assertEqual(len(proof['rows']), 3)

        # Negative 1: tampered numeric value in unit column fails
        tampered = copy.deepcopy(rendered)
        tampered['rows'][2][3] = '2.98'
        tampered['markdown'] = tampered['markdown'].replace('| 1.98 |', '| 2.98 |')
        with self.assertRaises(ValueError):
            rule.prove_pdf_bytes(raw, tampered, quotes)

        # Negative 2: mismatched unit in header (Lalgo[s] instead of Lalgo[ms]) fails
        bad_unit = copy.deepcopy(rendered)
        bad_unit['header'][3] = 'Lalgo[s]'
        bad_unit['markdown'] = bad_unit['markdown'].replace('Lalgo[ms]', 'Lalgo[s]')
        with self.assertRaises(ValueError):
            rule.prove_pdf_bytes(raw, bad_unit, quotes)

        # Negative 3: K/M/B magnitude suffix inside a unit-bearing column (Lalgo[ms]) must be rejected
        bad_raw, bad_rendered, bad_quotes = build_word_style_pdf(params_in_unit_col=True)
        with self.assertRaises(ValueError):
            rule.prove_pdf_bytes(bad_raw, bad_rendered, bad_quotes)


class MergeSplitParentheticalTokensTerminationTest(unittest.TestCase):
    """Non-delta parenthetical sequences must advance instead of spinning forever."""

    def test_unmergeable_parenthetical_terminates_unchanged(self):
        words = [[0, 0, 5, 10, '('], [5, 0, 25, 10, 'abc'], [25, 0, 30, 10, ')']]
        self.assertEqual(rule.merge_split_parenthetical_tokens(words), words)

    def test_non_delta_closing_parenthesis_terminates(self):
        words = [[0, 0, 5, 10, '('], [5, 0, 20, 10, 'see'], [20, 0, 40, 10, 'text)']]
        self.assertEqual(rule.merge_split_parenthetical_tokens(words), words)

    def test_valid_delta_still_merges(self):
        words = [[0, 0, 5, 10, '('], [5, 0, 30, 10, '+0.5%'], [30, 0, 35, 10, ')']]
        merged = rule.merge_split_parenthetical_tokens(words)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0][4], '(+0.5%)')


if __name__ == '__main__':
    unittest.main()
