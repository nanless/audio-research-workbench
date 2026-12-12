import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from paper_reader_presentation import public_score_band


class Bands(unittest.TestCase):
    def test_signed_legacy_and_unversioned(self):
        paper = {'analysisManifest': {'stages': {'scoringAudit': {'stabilityResolution': {'history': {'rows': []}}}}}}
        parsed = {'score': 8.5, 'rankBucket': '前10%'}
        self.assertIsNone(public_score_band(parsed, {}))
        self.assertEqual(public_score_band(parsed, paper), '量表未标注')
        for score, label, interval in [(5.9,'后50%','0–5.9'),(6,'前50%','6.0–7.4'),
                                       (7.4,'前50%','6.0–7.4'),(7.5,'前25%','7.5–8.4'),
                                       (8.4,'前25%','7.5–8.4'),(8.5,'前10%','8.5–10.0')]:
            parsed.update(score=score, rankBucket=label, scoringRubricVersion='type-aware')
            self.assertEqual(public_score_band(parsed, paper), interval)
        parsed['scoringRubricVersion']='type-aware-v1'
        with self.assertRaises(ValueError):
            public_score_band(parsed, paper)
        parsed['rankBucket']='前25%'
        self.assertEqual(public_score_band(parsed, paper),'7.5–8.9')
