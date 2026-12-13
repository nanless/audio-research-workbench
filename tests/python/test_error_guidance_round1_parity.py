import unittest
from scripts.lib import error_guidance


class TestErrorGuidanceRound1Parity(unittest.TestCase):
    def test_codes_of_dedups_case_insensitively_and_ignores_bool(self):
        err1 = RuntimeError('boom')
        err1.code = 'econnreset'
        err2 = {'code': 'ECONNRESET', 'errno': True}
        codes = error_guidance._codes_of([err1, err2])
        self.assertEqual(codes.count('ECONNRESET'), 1)
        self.assertNotIn('TRUE', codes)

    def test_blog_repository_dirty_matches_head_workspace_drift(self):
        rule_id = error_guidance.rule_id_for('HEAD/工作区存在漂移，无法继续')
        self.assertEqual(rule_id, 'blog-repository-dirty')

    def test_llm_account_pool_guidance_reflects_expiry_priority_and_401_probe(self):
        guidance = error_guidance.guidance_for(RuntimeError('LLM_ACCOUNT_AUTH_ERROR HTTP 401'))
        text = '\n'.join(error_guidance.format_guidance_lines(guidance))
        self.assertIn('到期优先', text)
        self.assertIn('逐号独立探测全池', text)


if __name__ == '__main__':
    unittest.main()
