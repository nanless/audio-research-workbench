import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import llm_account_pool as py_pool
import publish_common
import publish_llm_client


def _write_quota_state(state_path, endpoint, quotas_by_key, now_ms):
    identity = py_pool.get_pool_identity(list(quotas_by_key.keys()), endpoint)
    accounts = {}
    for key, spec in quotas_by_key.items():
        acct_id = py_pool.get_account_id(key)
        expiry_ms = int(datetime.fromisoformat(spec['monthlyExpiry'] + 'T10:00:00+08:00').timestamp() * 1000)
        accounts[acct_id] = {
            'status': 'eligible',
            'quota': {
                'monthlyResetAtMs': expiry_ms,
                'monthlyResetTzOffsetMin': 480,
                'monthlyResetSource': 'manual',
                'monthlyBudgetUsd': 10,
                'monthlyRemainingPct': spec['monthlyRemainingPct'],
                'monthlySnapshotAtMs': now_ms,
                'weeklyRemainingPct': spec['weeklyRemainingPct'],
                'weeklySnapshotAtMs': now_ms,
                'rolling5hRemainingPct': spec['rolling5hRemainingPct'],
                'rolling5hSnapshotAtMs': now_ms,
            },
        }
    payload = {
        **py_pool._new_state(),
        'generation': 1,
        'services': {identity['service_id']: {'endpoint': identity['service'], 'accounts': accounts, 'groups': {}}},
    }
    state_path.write_text(json.dumps(payload), encoding='utf-8')


class Round2AccountPoolAndLlmClientTests(unittest.TestCase):
    def setUp(self):
        py_pool.reset_inflight_counts()

    def tearDown(self):
        py_pool.reset_inflight_counts()

    def test_stage_reasoning_effort_tiers_parity_with_js(self):
        out = subprocess.check_output(
            ['node', '-e', 'console.log(JSON.stringify(require("./scripts/utils.js").STAGE_REASONING_EFFORT_TIERS))'],
            cwd=str(REPO_ROOT),
            text=True,
        )
        js_tiers = json.loads(out)
        self.assertEqual(
            publish_llm_client.STAGE_REASONING_EFFORT_TIERS,
            js_tiers,
            'Python STAGE_REASONING_EFFORT_TIERS must stay in exact sync with JS',
        )

    def test_python_soft_bucket_spreads_concurrent_requests_and_tracks_inflight(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            state_path = Path(tmpdir) / 'pool-state.json'
            keys = ['key-alpha-111111', 'key-beta-222222']
            endpoint = 'https://opencode.ai/zen/go/v1'
            alpha_id = py_pool.get_account_id(keys[0])
            beta_id = py_pool.get_account_id(keys[1])
            now_ms = int(datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc).timestamp() * 1000)

            _write_quota_state(state_path, endpoint, {
                keys[0]: {'monthlyExpiry': '2026-12-20', 'monthlyRemainingPct': 85, 'weeklyRemainingPct': 90, 'rolling5hRemainingPct': 95},
                keys[1]: {'monthlyExpiry': '2026-12-22', 'monthlyRemainingPct': 80, 'weeklyRemainingPct': 90, 'rolling5hRemainingPct': 95},
            }, now_ms)

            with mock.patch.dict(os.environ, {
                'PD_LLM_ACCOUNT_POOL_STRATEGY': 'expiry_priority',
                'PD_LLM_ACCOUNT_POOL_EXPIRY_BUCKET_DAYS': '5',
                'PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT': '2',
                'PD_LLM_ACCOUNT_POOL_LIVE_SYNC': '0',
            }):
                sel1 = py_pool.select_api_key(keys, endpoint, state_path, now_ms=now_ms)
                self.assertEqual(sel1['account_id'], alpha_id)
                py_pool.acquire_inflight(sel1)
                self.assertEqual(py_pool.get_inflight_count(alpha_id, sel1['service_id']), 1)

                # Second concurrent request within soft bucket (2 days apart <= 5 days window)
                # picks beta because beta has inflight=0 < alpha inflight=1!
                sel2 = py_pool.select_api_key(keys, endpoint, state_path, now_ms=now_ms)
                self.assertEqual(sel2['account_id'], beta_id)
                py_pool.acquire_inflight(sel2)
                self.assertEqual(py_pool.get_inflight_count(beta_id, sel2['service_id']), 1)

                py_pool.release_inflight(sel1)
                py_pool.release_inflight(sel2)
                self.assertEqual(py_pool.get_inflight_count(alpha_id, sel1['service_id']), 0)
                self.assertEqual(py_pool.get_inflight_count(beta_id, sel2['service_id']), 0)

    def test_python_overflow_spreading_when_primary_bucket_saturated(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            state_path = Path(tmpdir) / 'pool-state.json'
            keys = ['key-alpha-111111', 'key-beta-222222']
            endpoint = 'https://opencode.ai/zen/go/v1'
            alpha_id = py_pool.get_account_id(keys[0])
            beta_id = py_pool.get_account_id(keys[1])
            now_ms = int(datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc).timestamp() * 1000)

            _write_quota_state(state_path, endpoint, {
                keys[0]: {'monthlyExpiry': '2026-12-18', 'monthlyRemainingPct': 80, 'weeklyRemainingPct': 80, 'rolling5hRemainingPct': 80},
                keys[1]: {'monthlyExpiry': '2026-12-30', 'monthlyRemainingPct': 80, 'weeklyRemainingPct': 80, 'rolling5hRemainingPct': 80},
            }, now_ms)

            with mock.patch.dict(os.environ, {
                'PD_LLM_ACCOUNT_POOL_STRATEGY': 'expiry_priority',
                'PD_LLM_ACCOUNT_POOL_EXPIRY_BUCKET_DAYS': '0',
                'PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT': '1',
                'PD_LLM_ACCOUNT_POOL_LIVE_SYNC': '0',
            }):
                sel1 = py_pool.select_api_key(keys, endpoint, state_path, now_ms=now_ms)
                self.assertEqual(sel1['account_id'], alpha_id)
                py_pool.acquire_inflight(sel1)

                # Alpha is now at cap=1 -> must overflow to beta even though beta expires 12 days later
                sel2 = py_pool.select_api_key(keys, endpoint, state_path, now_ms=now_ms)
                self.assertEqual(sel2['account_id'], beta_id)
                py_pool.release_inflight(sel1)

    def test_python_inflight_released_on_exception(self):
        calls = []

        def fake_select(*args, **kwargs):
            return {
                'pool_enabled': True,
                'service_id': 'opencode_go',
                'account_id': 'acct-test-exc',
                'account_index': 1,
                'api_key': 'sk-test-exc',
                'pool_size': 2,
                'selection_mode': 'expiry_priority',
                'account_label': 'acct-1',
            }

        class FakeOpener:
            def open(self, req, timeout=None):
                calls.append(py_pool.get_inflight_count('acct-test-exc', 'opencode_go'))
                raise RuntimeError('simulated transport drop')

        with tempfile.TemporaryDirectory() as tmpdir:
            with mock.patch.object(publish_common, 'select_api_key', side_effect=fake_select), \
                 mock.patch.object(publish_common, 'record_llm_usage', return_value={'eventId': 'ev-1'}):
                with self.assertRaises(RuntimeError):
                    publish_llm_client._open_publish_json_with_account_pool(
                        api_url='https://opencode.ai/zen/go/v1/responses',
                        endpoint='https://opencode.ai/zen/go/v1',
                        model='muse-spark-1.3-contributor',
                        api_type='openai_responses',
                        api_keys=['sk-test-exc', 'sk-test-2'],
                        payload={'model': 'muse-spark-1.3-contributor', 'input': 'hi'},
                        opener=FakeOpener(),
                        timeout=30,
                        usage_directory=Path(tmpdir),
                    )
        self.assertEqual(calls, [1], 'inflight count must be incremented during request')
        self.assertEqual(py_pool.get_inflight_count('acct-test-exc', 'opencode_go'), 0, 'inflight count must always release on exception')

    def test_repair_review_payload_places_static_schema_before_dynamic_raw_response(self):
        source = (SCRIPTS_DIR / 'publish-to-blog.py').read_text(encoding='utf-8')
        idx = source.index('def repair_review_payload(')
        snippet = source[idx:idx + 2200]
        schema_pos = snippet.index('只输出一个 JSON 对象')
        raw_pos = snippet.index('原始审查响应')
        self.assertLess(schema_pos, raw_pos, 'static schema instructions must precede dynamic raw_response for KV prefix caching')

    def test_python_atomic_select_and_acquire_prevents_multithread_toctou_race(self):
        import concurrent.futures
        import threading

        with tempfile.TemporaryDirectory() as tmpdir:
            state_path = Path(tmpdir) / 'pool-state.json'
            keys = ['key-alpha-111111', 'key-beta-222222']
            endpoint = 'https://opencode.ai/zen/go/v1'
            alpha_id = py_pool.get_account_id(keys[0])
            beta_id = py_pool.get_account_id(keys[1])
            now_ms = int(datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc).timestamp() * 1000)

            _write_quota_state(state_path, endpoint, {
                keys[0]: {'monthlyExpiry': '2026-12-18', 'monthlyRemainingPct': 80, 'weeklyRemainingPct': 80, 'rolling5hRemainingPct': 80},
                keys[1]: {'monthlyExpiry': '2026-12-30', 'monthlyRemainingPct': 80, 'weeklyRemainingPct': 80, 'rolling5hRemainingPct': 80},
            }, now_ms)

            # Warm state so fast-path is active
            warm = py_pool.select_api_key(keys, endpoint, state_path, now_ms=now_ms)
            self.assertEqual(warm['account_id'], alpha_id)

            barrier = threading.Barrier(4)
            with mock.patch.dict(os.environ, {
                'PD_LLM_ACCOUNT_POOL_STRATEGY': 'expiry_priority',
                'PD_LLM_ACCOUNT_POOL_EXPIRY_BUCKET_DAYS': '0',
                'PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT': '2',
                'PD_LLM_ACCOUNT_POOL_LIVE_SYNC': '0',
            }):
                def worker():
                    barrier.wait()
                    return py_pool.select_api_key(
                        keys, endpoint, state_path, now_ms=now_ms + 1000, acquire_inflight_slot=True
                    )

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool_exec:
                    selections = [f.result() for f in [pool_exec.submit(worker) for _ in range(4)]]

            counts = {}
            for sel in selections:
                self.assertTrue(sel.get('inflight_acquired'))
                counts[sel['account_id']] = counts.get(sel['account_id'], 0) + 1
            self.assertEqual(counts.get(alpha_id, 0), 2, 'alpha must cap at exactly 2 inflight under concurrent burst')
            self.assertEqual(counts.get(beta_id, 0), 2, 'remaining 2 concurrent threads must overflow atomically to beta')
            for sel in selections:
                py_pool.release_inflight(sel)
            self.assertEqual(py_pool.get_inflight_count(alpha_id, warm['service_id']), 0)
            self.assertEqual(py_pool.get_inflight_count(beta_id, warm['service_id']), 0)

    def test_python_inflight_released_on_429_rotation_and_401_auth_abort(self):
        import io
        import urllib.error
        from email.message import Message

        # 429 quota rotation: acct-1 hits GoUsageLimitError, rotates to acct-2 which succeeds
        picks = [
            {'pool_enabled': True, 'service_id': 'opencode_go', 'account_id': 'acct-1', 'account_index': 1, 'api_key': 'sk-1', 'pool_size': 2, 'selection_mode': 'expiry_priority'},
            {'pool_enabled': True, 'service_id': 'opencode_go', 'account_id': 'acct-2', 'account_index': 2, 'api_key': 'sk-2', 'pool_size': 2, 'selection_mode': 'expiry_priority'},
        ]
        pick_iter = iter(picks)
        seen_counts = []

        class FakeResp:
            status = 200
            headers = Message()
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, n=-1):
                if getattr(self, '_done', False):
                    return b''
                self._done = True
                return b'{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}'

        class RotatingOpener:
            def __init__(self):
                self.calls = 0
            def open(self, req, timeout=None):
                self.calls += 1
                seen_counts.append((
                    py_pool.get_inflight_count('acct-1', 'opencode_go'),
                    py_pool.get_inflight_count('acct-2', 'opencode_go'),
                ))
                if self.calls == 1:
                    raise urllib.error.HTTPError(
                        req.full_url, 429, 'Too Many Requests', Message(),
                        io.BytesIO(b'{"error":{"type":"GoUsageLimitError","message":"5h limit"}}'),
                    )
                return FakeResp()

        with tempfile.TemporaryDirectory() as tmpdir:
            with mock.patch.object(publish_common, 'select_api_key', side_effect=lambda *a, **kw: next(pick_iter)), \
                 mock.patch.object(publish_common, 'mark_quota_exhausted', return_value=1999999999000), \
                 mock.patch.object(publish_common, 'record_llm_usage', return_value={'eventId': 'ev-rot'}):
                status, body = publish_llm_client._open_publish_json_with_account_pool(
                    api_url='https://opencode.ai/zen/go/v1/responses',
                    endpoint='https://opencode.ai/zen/go/v1',
                    model='muse-spark-1.3-contributor',
                    api_type='openai_responses',
                    api_keys=['sk-1', 'sk-2'],
                    payload={'model': 'muse-spark-1.3-contributor', 'input': 'hi'},
                    opener=RotatingOpener(),
                    timeout=30,
                    usage_directory=Path(tmpdir),
                )
        self.assertEqual(status, 200)
        self.assertEqual(seen_counts, [(1, 0), (0, 1)], 'acct-1 inflight must release before acct-2 executes')
        self.assertEqual(py_pool.get_inflight_count('acct-1', 'opencode_go'), 0)
        self.assertEqual(py_pool.get_inflight_count('acct-2', 'opencode_go'), 0)

        # 401 auth abort: must raise LlmAccountAuthError and release inflight cleanly
        class AuthFailOpener:
            def open(self, req, timeout=None):
                raise urllib.error.HTTPError(
                    req.full_url, 401, 'Unauthorized', Message(),
                    io.BytesIO(b'{"error":{"type":"invalid_api_key","message":"bad key"}}'),
                )

        with tempfile.TemporaryDirectory() as tmpdir:
            with mock.patch.object(publish_common, 'select_api_key', return_value=picks[0]), \
                 mock.patch.object(publish_common, 'record_llm_usage', return_value={'eventId': 'ev-401'}):
                with self.assertRaises(publish_common.LlmAccountAuthError):
                    publish_llm_client._open_publish_json_with_account_pool(
                        api_url='https://opencode.ai/zen/go/v1/responses',
                        endpoint='https://opencode.ai/zen/go/v1',
                        model='muse-spark-1.3-contributor',
                        api_type='openai_responses',
                        api_keys=['sk-1', 'sk-2'],
                        payload={'model': 'muse-spark-1.3-contributor', 'input': 'hi'},
                        opener=AuthFailOpener(),
                        timeout=30,
                        usage_directory=Path(tmpdir),
                    )
        self.assertEqual(py_pool.get_inflight_count('acct-1', 'opencode_go'), 0)

    def test_python_call_publish_llm_api_downgrades_reasoning_on_300s_cutoff(self):
        captured_efforts = []

        def fake_open(*, payload, **kwargs):
            captured_efforts.append((payload.get('reasoning') or {}).get('effort'))
            if len(captured_efforts) == 1:
                err = TimeoutError('gateway 300s cutoff')
                err.code = 'STREAM_300S_CUTOFF'
                raise err
            return 200, {
                'status': 'completed',
                'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': '{"passed":true,"issues":[]}'}]}],
            }

        with mock.patch.dict(os.environ, {
            'PAPER_ANALYZER_API_KEY': 'sk-test-single',
            'PAPER_ANALYZER_ENDPOINT': 'https://opencode.ai/zen/go/v1',
            'PAPER_ANALYZER_MODEL': 'muse-spark-1.3-contributor',
            'PAPER_ANALYZER_FALLBACK_API_KEYS': '',
            'PD_OPENAI_RESPONSES_REASONING_EFFORT': 'xhigh',
            'HTTPS_PROXY': 'http://127.0.0.1:7897',
        }, clear=False), \
             mock.patch.object(publish_llm_client, '_open_publish_json_with_account_pool', side_effect=fake_open), \
             mock.patch.object(publish_common, '_open_publish_json_with_account_pool', side_effect=fake_open), \
             mock.patch.object(publish_common.time, 'sleep', return_value=None):
            result = publish_common.call_publish_llm_api(
                'review prompt',
                max_retries=2,
                usage_context={'stage': 'publish.figure'},
            )
        self.assertIn('"passed":true', result)
        self.assertEqual(captured_efforts, ['medium', 'low'], 'publish.figure must downgrade medium -> low after STREAM_300S_CUTOFF')

    def test_next_cutoff_reasoning_effort_uses_model_legal_lower_tier(self):
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('max', 'deepseek-v4.1-flash'), 'high')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('high', 'deepseek-v4.1-flash'), 'low')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('low', 'deepseek-v4.1-flash'), '')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('medium', 'deepseek-v4.1-flash'), '')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('xhigh', 'muse-spark-1.3-contributor'), 'high')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('high', 'muse-spark-1.3-contributor'), 'medium')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('medium', 'muse-spark-1.3-contributor'), 'low')
        self.assertEqual(publish_llm_client.next_cutoff_reasoning_effort('low', 'muse-spark-1.3-contributor'), '')

    def test_python_call_publish_llm_api_deepseek_max_downgrades_to_high_then_low_on_cutoff(self):
        captured_efforts = []

        def fake_open(*, payload, **kwargs):
            captured_efforts.append((payload.get('reasoning') or {}).get('effort'))
            if len(captured_efforts) <= 2:
                err = TimeoutError('gateway 300s cutoff')
                err.code = 'STREAM_300S_CUTOFF'
                raise err
            return 200, {
                'status': 'completed',
                'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': '{"passed":true,"issues":[]}'}]}],
            }

        with mock.patch.dict(os.environ, {
            'PAPER_ANALYZER_API_KEY': 'sk-test-single',
            'PAPER_ANALYZER_ENDPOINT': 'https://opencode.ai/zen/go/v1',
            'PAPER_ANALYZER_MODEL': 'deepseek-v4.1-flash',
            'PAPER_ANALYZER_FALLBACK_API_KEYS': '',
            'PD_OPENAI_RESPONSES_REASONING_EFFORT': 'max',
            'PD_TIERED_REASONING_EFFORT': '1',
            'PD_LLM_ACCOUNT_POOL_LIVE_SYNC': '0',
            'HTTPS_PROXY': 'http://127.0.0.1:7897',
        }, clear=False), \
             mock.patch.object(publish_llm_client, '_open_publish_json_with_account_pool', side_effect=fake_open), \
             mock.patch.object(publish_common, '_open_publish_json_with_account_pool', side_effect=fake_open), \
             mock.patch.object(publish_common.time, 'sleep', return_value=None):
            result = publish_common.call_publish_llm_api(
                'max-effort stage without a tier override',
                max_retries=3,
                usage_context={'stage': 'publish.testMaxStage'},
            )
        self.assertIn('"passed":true', result)
        self.assertEqual(captured_efforts, ['max', 'high', 'low'],
                         'deepseek max effort must downgrade max -> high -> low after STREAM_300S_CUTOFF')


if __name__ == '__main__':
    unittest.main()
