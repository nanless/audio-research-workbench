import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import pdf_figure_table_extract as extract


RAW_OMNI_TABLE = [
    ["Facet", "Distribution over the 126 modalities", "Decision for the agent"],
    ["", "human 12 instrument 80 symbolic 34", "Which values carry units"],
    ["Origin", "", ""],
    ["that need a plausibility", "", ""],
    ["Who can sense it?", "", ""],
    ["check", "", ""],
    ["", "common 17 professional 84 long-tail 25", "Reuse a generic reader, a"],
    ["Maturity", "", ""],
    ["dedicated reader, or write", "", ""],
    ["Are readers available?", "", ""],
    ["one", "", ""],
    ["", "multimedia 15 non-multimedia 111", ""],
    ["Media", "", "Pass to the model, or"],
    ["Do players open it?", "", "convert and measure first"],
    ["", "static 50 regular series 58 events 18", ""],
    ["Time", "", "Windows and spectra, or"],
    ["Does it unfold in time?", "", "alignment by timestamp"],
    ["", "linear 68 grid 33 non-linear 25", ""],
    ["Order", "", "Zoom by interval, by region,"],
    ["How is it traversed?", "", "or by query"],
    ["", "structured 76 semi 9 unstructured 41", ""],
    ["Structure", "", "Compute, parse, or render"],
    ["Are fields explicit?", "", "and inspect"],
    ["", "physics 29 medicine 23 information 22 earth 18 chemistry, life, social, ...", ""],
    ["Discipline", "", "Units, frames and ranges"],
    ["Who interprets it?", "8 7 5 5 4 4", "that make a value sensible"],
]


class WrappedFacetRecoveryTest(unittest.TestCase):
    def test_actual_fragmented_seven_facet_table_recovers_to_24_cells(self):
        self.assertEqual(len(RAW_OMNI_TABLE), 26)
        recovered = extract._recover_wrapped_facet_matrix(copy.deepcopy(RAW_OMNI_TABLE))
        self.assertEqual(len(recovered), 8)
        self.assertTrue(all(len(row) == 3 for row in recovered))
        self.assertEqual(sum(len(cell) > 0 for row in recovered for cell in row), 24)
        self.assertEqual(recovered[1], [
            "Origin Who can sense it?",
            "human 12 instrument 80 symbolic 34",
            "Which values carry units that need a plausibility check",
        ])
        self.assertEqual(recovered[2], [
            "Maturity Are readers available?",
            "common 17 professional 84 long-tail 25",
            "Reuse a generic reader, a dedicated reader, or write one",
        ])
        self.assertEqual(recovered[3], [
            "Media Do players open it?",
            "multimedia 15 non-multimedia 111",
            "Pass to the model, or convert and measure first",
        ])
        self.assertEqual(recovered[4], [
            "Time Does it unfold in time?",
            "static 50 regular series 58 events 18",
            "Windows and spectra, or alignment by timestamp",
        ])
        self.assertEqual(recovered[5], [
            "Order How is it traversed?",
            "linear 68 grid 33 non-linear 25",
            "Zoom by interval, by region, or by query",
        ])
        self.assertEqual(recovered[6], [
            "Structure Are fields explicit?",
            "structured 76 semi 9 unstructured 41",
            "Compute, parse, or render and inspect",
        ])
        self.assertEqual(recovered[7], [
            "Discipline Who interprets it?",
            "physics 29 medicine 23 information 22 earth 18 chemistry, life, social, ...",
            "Units, frames and ranges that make a value sensible",
        ])
        # 图内柱宽数字是照片/信息图注解，不是第八个模态分布或文字截断。
        self.assertNotIn("8 7 5 5 4 4", recovered[7][1])

    def test_ordinary_three_column_pdf_tables_are_left_untouched(self):
        ordinary = [
            ["Method", "Distribution over the 126 modalities", "Decision for the agent"],
            ["Model", "12.4", "Accept"],
            ["Baseline", "11.2", "Reject"],
        ]
        self.assertIsNone(extract._recover_wrapped_facet_matrix(ordinary))
        other = [["Category", "Count", "Action"], ["A", "2", "Keep"], ["B", "3", "Drop"]]
        self.assertIsNone(extract._recover_wrapped_facet_matrix(other))
        self.assertIsNone(extract._recover_wrapped_facet_matrix([["Only", "one", "row"]]))

    def test_damaged_or_mismatched_facet_fragments_fail_closed(self):
        missing_anchor = copy.deepcopy(RAW_OMNI_TABLE)
        del missing_anchor[11]
        with self.assertRaisesRegex(ValueError, "seven anchored distributions"):
            extract._recover_wrapped_facet_matrix(missing_anchor)
        broken_distribution = copy.deepcopy(RAW_OMNI_TABLE)
        broken_distribution[14][1] = "not a named distribution"
        with self.assertRaisesRegex(ValueError, "seven anchored distributions"):
            extract._recover_wrapped_facet_matrix(broken_distribution)
        missing_question = copy.deepcopy(RAW_OMNI_TABLE)
        missing_question[16][0] = "Does it unfold in time"
        with self.assertRaisesRegex(ValueError, "exactly one question"):
            extract._recover_wrapped_facet_matrix(missing_question)
        duplicated_question = copy.deepcopy(RAW_OMNI_TABLE)
        duplicated_question[5][0] = "Is it wrapped?"
        with self.assertRaisesRegex(ValueError, "exactly one question"):
            extract._recover_wrapped_facet_matrix(duplicated_question)
        unexpected_continuation = copy.deepcopy(RAW_OMNI_TABLE)
        unexpected_continuation[26:26] = [["tail text", "unrelated words", "another tail"]]
        with self.assertRaisesRegex(ValueError, "distribution continuation"):
            extract._recover_wrapped_facet_matrix(unexpected_continuation)
        wrong_width = copy.deepcopy(RAW_OMNI_TABLE)
        wrong_width[4] = ["Origin", ""]
        with self.assertRaisesRegex(ValueError, "incompatible row width"):
            extract._recover_wrapped_facet_matrix(wrong_width)


if __name__ == "__main__":
    unittest.main()
