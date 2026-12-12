import json
from pathlib import Path
import sys
import unittest

TESTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TESTS.parent / 'scripts'))
import llm_account_pool as pool


class DispatchQuotaTests(unittest.TestCase):
    def test_shared_quota_vectors(self):
        cases = json.loads((TESTS / 'fixtures/reader-recovery/quota.json').read_bytes())
        now = cases['now']
        for code, body, headers, delay in cases['responses']:
            q = pool.classify_opencode_go_quota_response(
                code, headers, body, endpoint='https://opencode.ai/zen/go/v1', now_ms=now)
            self.assertEqual(q and q['blocked_until_ms'] - now, delay)
            self.assertIsNone(pool.classify_opencode_go_quota_response(
                code, headers, body, endpoint='https://example.invalid/v1', now_ms=now))
        for case in cases['windows']:
            record = {'windows': {k: {'blockedUntilMs': now + ms} for k, ms in case.items()}}
            end = now + max(case.values())
            self.assertFalse(pool.evaluate_account_quota(record, end - 1)['eligible'])
            self.assertTrue(pool.evaluate_account_quota(record, end)['eligible'])
