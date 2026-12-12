"""只用临时目录和假时钟验证会议发布器的参数边界。"""
import contextlib
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[2] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import conference_publication_gate as gate

spec = importlib.util.spec_from_file_location('conference_dispatch_test', SCRIPTS / 'publish-conference.py')
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class ConferenceDispatchTests(unittest.TestCase):
    def test_review_workers(self):
        for configured, explicit, expected in [(None, None, 5), (None, 2, 2), ('7', None, 7), ('7', 2, 2)]:
            with self.subTest(configured=configured, explicit=explicit), contextlib.ExitStack() as stack:
                env = {} if configured is None else {'PD_BLOG_REVIEW_CONCURRENCY': configured}
                stack.enter_context(mock.patch.dict(os.environ, env, clear=True))
                for name in ('load_publish_to_blog', 'content_review_protocol', '_content_review_failure_index'):
                    stack.enter_context(mock.patch.object(publisher, name))
                schedule = stack.enter_context(mock.patch.object(
                    publisher, 'run_bounded_llm_tasks', return_value=[{'passed': True}]))
                publisher.review_pages(Path('unused'), [{'kind': 'paper'}], workers=explicit)
                self.assertEqual(schedule.call_args.args[2], expected)

    def test_url_precedence_and_bounds(self):
        for primary, alias, expected in [('', '', 8), ('', '4', 4), ('3', '4', 3), ('17', '4', None)]:
            with mock.patch.dict(os.environ, {'PD_CONFERENCE_URL_VERIFY_CONCURRENCY': primary,
                                              'PD_CONFERENCE_ONLINE_VERIFY_CONCURRENCY': alias}):
                if expected is None:
                    self.assertRaises(ValueError, gate.resolve_url_verify_concurrency)
                else:
                    self.assertEqual(gate.resolve_url_verify_concurrency(), expected)

    def test_wait_default(self):
        with mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(publisher, '_is_github_pages_portal_remote', return_value=True), \
                mock.patch.object(publisher.time, 'sleep') as sleep:
            pending = mock.Mock(side_effect=[{'metadataOutcome': 'pending'}, {'metadataOutcome': 'success'}])
            publisher.wait_for_pages_deploy(None, 'a' * 40, collect_metadata=pending)
            sleep.assert_called_once_with(20)

    def test_pushed_without_wait_still_requires_url_acceptance(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            root = Path(tmp)
            marker = root / 'push-commit.json'
            marker.touch()
            for name in ('blog_repo', 'image_repo', 'publication_dir', 'load_generation', 'load_review',
                         'check_self_hash', 'validate_review', 'validate_push_commit_receipt',
                         'verify_own_commit', 'verify_published_tree', 'require_publication_figure_view_ready'):
                stack.enter_context(mock.patch.object(publisher, name))
            publisher.publication_dir.return_value = root
            stack.enter_context(mock.patch.object(publisher, 'push_commit_receipt_path', return_value=marker))
            stack.enter_context(mock.patch.object(publisher, 'read_json', return_value={
                'publicationCommit': 'a'*40, 'imagePublicationCommit': 'b'*40, 'remoteIdentitySha256': 'c'*64}))
            wait = stack.enter_context(mock.patch.object(publisher, 'wait_for_pages_deploy'))
            urls = stack.enter_context(mock.patch.object(publisher, 'verify_reviewed_publication_urls',
                                                         side_effect=ValueError('old bytes')))
            locks = stack.enter_context(mock.patch.object(publisher, 'shared_publication_repository_locks'))
            with self.assertRaisesRegex(publisher.ConferencePublicationError, 'URL'):
                publisher.push('example', 'unused', wait_deploy=False)
            wait.assert_not_called()
            urls.assert_called_once()
            locks.assert_not_called()
            self.assertFalse((root / 'publish.json').exists())
