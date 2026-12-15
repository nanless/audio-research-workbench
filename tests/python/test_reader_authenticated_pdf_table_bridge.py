import copy
import hashlib
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_reader_table_header_units import fixture, publish
from test_publish_to_blog import reseal_llm_api_reader_fixture
from publication_local_replay import LocalReplayFailure


class AuthenticatedPdfTableBridgeTests(unittest.TestCase):
    def fixture(self):
        paper = fixture('The WER ratio is 1.2 for method A.')
        paper.update(source='conference', id='conference:interspeech:2026:conference-paper-id:test_interspeech')
        proof = {'contract': 'reader-authenticated-pdf-table-evidence-v1', 'evidenceSha256': '1' * 64}
        paper['apiReaderPlan']['tableBindings'][0]['authenticatedPdfTableEvidence'] = proof
        reseal_llm_api_reader_fixture(paper)
        tables = publish._api_reader_markdown_tables(paper['apiReaderArticle'])
        report = {'contract': proof['contract'], 'paperId': paper['id'],
                  'sourceTextSha256': paper['sourceSha256'],
                  'readerArticleSha256': publish._javascript_string_sha256(paper['apiReaderArticle']),
                  'readerPlanSha256': paper['apiReaderPlanSha256'],
                  'tables': [{'tableIndex': index + 1,
                              'tableSha256': publish._javascript_string_sha256(table['markdown']),
                              'headerUnits': [{'row': 1, 'column': 1, 'value': '1.2', 'unit': '%'}] if index == 0 else [],
                              'numericTokens': [],
                              **({'authenticatedPdfProofVerified': True,
                                  'authenticatedPdfEvidenceSha256': proof['evidenceSha256']} if index == 0 else {})}
                             for index, table in enumerate(tables)]}
        return paper, report

    def test_fresh_worker_projection_binds_saved_proof_and_exact_source_reader(self):
        paper, report = self.fixture()
        original = copy.deepcopy(paper)
        with patch.object(publish, '_replay_authenticated_pdf_table_bindings', return_value=report) as replay:
            self.assertEqual(publish._validate_api_reader_source_bindings(paper)['tableCount'], 1)
            replay.assert_called_once_with(paper)
        self.assertEqual(paper, original)
        for mutation in ('source', 'proof', 'verified', 'paper', 'table'):
            bad = copy.deepcopy(report)
            if mutation == 'source': bad['sourceTextSha256'] = '0' * 64
            elif mutation == 'proof': bad['tables'][0]['authenticatedPdfEvidenceSha256'] = '0' * 64
            elif mutation == 'verified': bad['tables'][0]['authenticatedPdfProofVerified'] = False
            elif mutation == 'paper': bad['paperId'] += '-other'
            else: bad['tables'][0]['tableSha256'] = '0' * 64
            with self.subTest(mutation=mutation), self.assertRaises(publish.PublishDataValidationError):
                publish._validate_api_reader_source_bindings(paper, publication_table_evidence=bad)

    def test_declared_json_alone_uses_real_worker_and_cannot_grant_capability(self):
        paper, _ = self.fixture()
        with self.assertRaises(publish.PublishDataValidationError) as caught:
            publish._validate_api_reader_source_bindings(paper)
        error = caught.exception
        self.assertIsInstance(error, LocalReplayFailure)
        self.assertEqual(error.worker, 'reader-resource-claims-replay-cli.js')
        self.assertIsInstance(error.returncode, int)
        self.assertNotEqual(error.returncode, 0)
        self.assertFalse(error.timed_out)
        self.assertFalse(error.output_truncated)

    def test_historical_arxiv_uses_direct_canonical_id_without_bypassing_figure_checks(self):
        paper, report = self.fixture()
        paper.update(source='arxiv', directPaperId='arxiv:2601.00001', id='2601.00001')
        report['paperId'] = paper['directPaperId']
        self.assertEqual(publish._validate_api_reader_source_bindings(paper, publication_table_evidence=report)['tableCount'], 1)

    def test_resource_claim_replay_accepts_table_evidence_json_with_long_timeout_and_no_warm_cache(self):
        paper, report = self.fixture()
        source = 'The authenticated PDF table paper source text for claim replay.'
        paper['sourceSha256'] = hashlib.sha256(source.encode()).hexdigest()
        paper['apiReaderResources'] = {'resources': []}
        report['sourceTextSha256'] = paper['sourceSha256']
        success = SimpleNamespace(
            stdout=json.dumps({'verified': True, 'tableEvidence': report}, ensure_ascii=False, separators=(',', ':')),
            returncode=0, timed_out=False, output_truncated=False,
        )
        with (patch.object(publish, '_run_node_replay_cli', None),
              patch.object(publish, '_run_bounded_subprocess', return_value=success) as worker,
              patch.object(publish, '_READER_RESOURCE_CLAIM_REPLAY_CACHE', set())):
            for _ in range(2):
                publish._validate_reader_resource_claim_source_replay(paper, {'text': source}, '2611.40966')
            self.assertEqual(worker.call_count, 2)
            self.assertEqual(worker.call_args.kwargs['timeout_seconds'], 180)
        with_correction = SimpleNamespace(
            stdout=json.dumps({'verified': True, 'tableEvidence': report, 'localSourceCorrection': {'verified': True}},
                              ensure_ascii=False, separators=(',', ':')),
            returncode=0, timed_out=False, output_truncated=False,
        )
        with (patch.object(publish, '_run_node_replay_cli', None),
              patch.object(publish, '_run_bounded_subprocess', return_value=with_correction),
              patch.object(publish, '_READER_RESOURCE_CLAIM_REPLAY_CACHE', set())):
            publish._validate_reader_resource_claim_source_replay(paper, {'text': source}, '2611.40966')

        with (patch('publication_local_replay.publication_replay_result',
                    return_value={'verified': True, 'resources': [], 'tableEvidence': report}),
              patch.object(publish, '_run_node_replay_cli', None),
              patch.object(publish, '_run_bounded_subprocess') as worker):
            publish._validate_reader_resource_claim_source_replay(paper, {'text': source}, '2611.40966')
            worker.assert_not_called()

        with (patch('publication_local_replay.publication_replay_result',
                    return_value={'verified': True, 'resources': []}),
              patch.object(publish, '_run_node_replay_cli', None),
              patch.object(publish, '_run_bounded_subprocess') as worker):
            with self.assertRaises(publish.PublishDataValidationError):
                publish._validate_reader_resource_claim_source_replay(paper, {'text': source}, '2611.40966')
            worker.assert_not_called()

    def test_resource_claim_replay_fail_closed_for_table_evidence_and_unexpected_payloads(self):
        paper, report = self.fixture()
        source = 'The authenticated PDF table paper source text for negative tests.'
        paper['sourceSha256'] = hashlib.sha256(source.encode()).hexdigest()
        paper['apiReaderResources'] = {'resources': []}
        bad_cases = [
            ('missing-table-evidence', SimpleNamespace(stdout='{"verified":true}', returncode=0, timed_out=False, output_truncated=False)),
            ('null-table-evidence', SimpleNamespace(stdout='{"verified":true,"tableEvidence":null}', returncode=0, timed_out=False, output_truncated=False)),
            ('list-table-evidence', SimpleNamespace(stdout='{"verified":true,"tableEvidence":[]}', returncode=0, timed_out=False, output_truncated=False)),
            ('verified-false', SimpleNamespace(stdout=json.dumps({'verified': False, 'tableEvidence': report}), returncode=0, timed_out=False, output_truncated=False)),
            ('verified-truthy-int', SimpleNamespace(stdout=json.dumps({'verified': 1, 'tableEvidence': report}), returncode=0, timed_out=False, output_truncated=False)),
            ('unexpected-extra-key', SimpleNamespace(stdout=json.dumps({'verified': True, 'tableEvidence': report, 'extra': 1}), returncode=0, timed_out=False, output_truncated=False)),
            ('bad-local-correction-type', SimpleNamespace(stdout=json.dumps({'verified': True, 'tableEvidence': report, 'localSourceCorrection': []}), returncode=0, timed_out=False, output_truncated=False)),
            ('non-json', SimpleNamespace(stdout='not-json', returncode=0, timed_out=False, output_truncated=False)),
            ('non-dict-json', SimpleNamespace(stdout='[]', returncode=0, timed_out=False, output_truncated=False)),
            ('nonzero-rc', SimpleNamespace(stdout=json.dumps({'verified': True, 'tableEvidence': report}), returncode=1, timed_out=False, output_truncated=False)),
            ('timed-out', SimpleNamespace(stdout=json.dumps({'verified': True, 'tableEvidence': report}), returncode=0, timed_out=True, output_truncated=False)),
            ('output-truncated', SimpleNamespace(stdout=json.dumps({'verified': True, 'tableEvidence': report}), returncode=0, timed_out=False, output_truncated=True)),
        ]
        for label, result in bad_cases:
            with (self.subTest(case=label),
                  patch.object(publish, '_run_node_replay_cli', None),
                  patch.object(publish, '_run_bounded_subprocess', return_value=result),
                  patch.object(publish, '_READER_RESOURCE_CLAIM_REPLAY_CACHE', set())):
                with self.assertRaises(publish.PublishDataValidationError):
                    publish._validate_reader_resource_claim_source_replay(paper, {'text': source}, '2611.40966')

        ordinary = copy.deepcopy(paper)
        ordinary['apiReaderPlan']['tableBindings'][0].pop('authenticatedPdfTableEvidence', None)
        unexpected_table = SimpleNamespace(
            stdout=json.dumps({'verified': True, 'tableEvidence': report}),
            returncode=0, timed_out=False, output_truncated=False,
        )
        with (patch.object(publish, '_run_node_replay_cli', None),
              patch.object(publish, '_run_bounded_subprocess', return_value=unexpected_table),
              patch.object(publish, '_READER_RESOURCE_CLAIM_REPLAY_CACHE', set())):
            with self.assertRaises(publish.PublishDataValidationError):
                publish._validate_reader_resource_claim_source_replay(ordinary, {'text': source}, '2611.40966')

        footnote_only = copy.deepcopy(ordinary)
        footnote_only['apiReaderResources'] = {'resources': [{'authenticatedPdfFootnoteEvidence': {'contract': 'v1'}}]}
        for label, payload in [
            ('footnote-with-unexpected-table-evidence', {'verified': True, 'tableEvidence': report}),
            ('footnote-with-unexpected-extra', {'verified': True, 'extra': True}),
        ]:
            result = SimpleNamespace(stdout=json.dumps(payload), returncode=0, timed_out=False, output_truncated=False)
            with (self.subTest(case=label),
                  patch.object(publish, '_run_node_replay_cli', None),
                  patch.object(publish, '_run_bounded_subprocess', return_value=result),
                  patch.object(publish, '_READER_RESOURCE_CLAIM_REPLAY_CACHE', set())):
                with self.assertRaises(publish.PublishDataValidationError):
                    publish._validate_reader_resource_claim_source_replay(footnote_only, {'text': source}, '2611.40966')


if __name__ == '__main__':
    unittest.main()
