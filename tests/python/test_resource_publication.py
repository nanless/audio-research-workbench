import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from resource_publication import artifact_status, sample_scope


class PublicationTests(unittest.TestCase):
    def test_does_not_promote_a_page_to_a_release(self):
        r = {"type": "code", "originalUrl": "https://example.org/repo", "availability": "available"}
        probe = {"url": r["originalUrl"], "ok": True, "placeholderSuspected": True}
        for changes, expected in [({}, "placeholder"), ({"treeTruncated": True}, "unknown"),
                                  ({"hasCodeFiles": True}, "files-observed"),
                                  ({"url": "https://example.org/other"}, "unknown"),
                                  ({"gated": True}, "restricted")]:
            self.assertEqual(artifact_status(r, {"artifactProbes": [{**probe, **changes}]}), expected)

    def test_sample_denominators(self):
        self.assertEqual(sample_scope(20, {"probedCount": 2, "reachableCount": 1}),
                         "检测到 20 条试听样本，抽查 2 条，可访问 1 条")
        for v in ({}, {"probedCount": True, "reachableCount": 1}, {"probedCount": 1, "reachableCount": 2}):
            self.assertIn("未知", sample_scope(20, v))
