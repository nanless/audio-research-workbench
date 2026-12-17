"""Publication gate accepts only verified daily source skips."""
import copy
import hashlib
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_daily_fresh_publish_gate import _daily_payload, _write_private, publish_to_blog as publisher
from publish_common import PublishDataValidationError


SKIP_FINGERPRINT = 'd9ff723fdb0cf0dbba09ba6928df45a326444e31de7204d7ebf23c884e1d4afd'
PDF_SHA = 'a' * 64


def _version_evidence(paper_id):
    candidate = f'{paper_id}v1'
    return {
        'contract': 'daily-source-version-unavailable-evidence-v1',
        'candidateId': candidate,
        'api': {
            'url': f'https://export.arxiv.org/api/query?id_list={paper_id}',
            'httpStatus': 200, 'totalResults': 1, 'entryId': candidate,
        },
        'abs': {
            'url': f'https://arxiv.org/abs/{candidate}', 'httpStatus': 200,
            'metadataId': paper_id, 'versionedId': candidate,
        },
        'html': {
            'baseUrl': f'https://arxiv.org/html/{paper_id}', 'baseHttpStatus': 404,
            'versionedUrl': f'https://arxiv.org/html/{candidate}', 'versionedHttpStatus': 404,
        },
        'pdf': {
            'baseUrl': f'https://arxiv.org/pdf/{paper_id}.pdf', 'baseHttpStatus': 200,
            'baseBytes': 100, 'baseSha256': PDF_SHA,
            'versionedUrl': f'https://arxiv.org/pdf/{candidate}.pdf', 'versionedHttpStatus': 200,
            'versionedBytes': 100, 'versionedSha256': PDF_SHA, 'bytesIdentical': True,
        },
        'pdfEvidence': {'firstPage': [], 'xmp': []},
    }


def _skip_paper(paper_id, kind, status=404):
    if kind == 'version':
        return {
            'arxivId': paper_id, 'errorCode': 'ARXIV_VERSION_EVIDENCE_UNAVAILABLE',
            'reason': 'official version evidence unavailable', 'message': 'PDF 未检出版号，待核',
            'evidence': _version_evidence(paper_id),
        }
    return {
        'arxivId': paper_id, 'errorCode': 'ARXIV_PDF_NOT_FOUND', 'status': status,
        'reason': 'official PDF 404', 'message': '官方 PDF 全部候选地址 404',
    }


def _scenario(tmp, ids, skipped, kind='404', *,
              mutate_run=None, mutate_skip=None, mutate_payload=None,
              include_skipped_papers=False, write_skip=True):
    root = Path(tmp) / 'daily-fresh-source-runs'
    payload = _daily_payload(root, ids, stable=kind == 'version')
    run_dir = root / payload['dailyFreshSourceRun']['runId']
    run = json.loads((run_dir / 'run.json').read_text(encoding='utf-8'))
    if kind == 'version':
        for paper_id in run['paperIds']:
            run['sourceExpectations'][paper_id]['candidateId'] = (
                paper_id + 'v1' if paper_id in skipped else paper_id)
    if mutate_run:
        mutate_run(run, payload)
    run_bytes = publisher._daily_fresh_canonical_json_bytes(run)
    _write_private(run_dir / 'run.json', run_bytes)
    payload['dailyFreshSourceRun']['runManifestSha256'] = hashlib.sha256(run_bytes).hexdigest()
    all_papers = {paper['arxivId']: paper for paper in payload['papers']}
    if not include_skipped_papers:
        payload['papers'] = [paper for paper in payload['papers'] if paper['arxivId'] not in skipped]
    record = {
        'contract': 'daily-source-skip', 'schemaFingerprint': SKIP_FINGERPRINT,
        'batchDate': payload['batchDate'], 'runId': payload['dailyFreshSourceRun']['runId'],
        'limit': 2, 'count': len(skipped),
        'papers': [_skip_paper(paper_id, kind) for paper_id in sorted(skipped)],
    }
    if mutate_skip:
        mutate_skip(record)
    if write_skip:
        raw = (json.dumps(record, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')
        _write_private(run_dir / 'daily-source-skips.json', raw)
    for paper_id in skipped:
        shutil.rmtree(run_dir / 'sources' / paper_id, ignore_errors=True)
    if mutate_payload:
        mutate_payload(payload, all_papers, run_dir)
    data_file = Path(tmp) / 'deep-analysis-result.json'
    data_file.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    return root, data_file, payload, run, record


class DailySourceSkipPublishTest(unittest.TestCase):
    def _validate(self, scenario):
        root, data_file, payload, _, _ = scenario
        with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root):
            return publisher.validate_daily_fresh_sources_for_publish(data_file, payload['batchDate'])

    def _assert_rejected(self, scenario):
        with self.assertRaises(PublishDataValidationError):
            self._validate(scenario)

    def test_no_skip_record_keeps_exact_run_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._validate(_scenario(tmp, ['2609.12348', '2609.12349'], [], write_skip=False))
        def add_extra_run_paper(run, payload):
            run['paperIds'].append('2609.12350')
            run['sourceExpectations']['2609.12350'] = copy.deepcopy(run['sourceExpectations']['2609.12349'])
        with tempfile.TemporaryDirectory() as tmp:
            self._assert_rejected(_scenario(
                tmp, ['2609.12348', '2609.12349'], [], write_skip=False,
                mutate_run=add_extra_run_paper))

    def test_old_404_skip_record_is_accepted_only_for_exact_complement(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        with tempfile.TemporaryDirectory() as tmp:
            self._validate(_scenario(tmp, ids, ['2609.12349']))
        with tempfile.TemporaryDirectory() as tmp:
            # A bad skip file is rejected even when the input happens to equal run - skip.
            scenario = _scenario(tmp, ids, ['2609.12349'],
                                 mutate_skip=lambda r: r.update(runId='22222222-2222-4222-8222-222222222222'))
            self._assert_rejected(scenario)

    def test_version_evidence_skip_record_is_accepted(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        with tempfile.TemporaryDirectory() as tmp:
            scenario = _scenario(tmp, ids, ['2609.12348', '2609.12350'], 'version')
            root, data_file, payload, _, _ = scenario
            # The fixture does not seal a versioned PDF bundle for the surviving
            # pinned paper; isolate the skip-record gate from bundle replay here.
            with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root), \
                    mock.patch.object(publisher, '_daily_fresh_validate_bundle', return_value={'files': ()}):
                publisher.validate_daily_fresh_sources_for_publish(data_file, payload['batchDate'])

    def test_skip_metadata_and_limits_are_strict(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        mutations = {
            'batchDate': lambda r: r.update(batchDate='2026-09-08'),
            'runId': lambda r: r.update(runId='22222222-2222-4222-8222-222222222222'),
            'limit_over_max': lambda r: r.update(limit=6),
            'count_mismatch': lambda r: r.update(count=2),
            'limit_zero': lambda r: r.update(limit=0, count=0, papers=[]),
            'bad_error_code': lambda r: r['papers'][0].update(errorCode='ARXIV_VERSION_EVIDENCE_UNAVAILABLE'),
            'bad_404_status': lambda r: r['papers'][0].update(status=500),
            'bool_status': lambda r: r['papers'][0].update(status=True),
            'bad_schema': lambda r: r.update(schemaFingerprint='not-a-sha'),
            'extra_field': lambda r: r.update(note='x'),
        }
        for name, mutation in mutations.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                self._assert_rejected(_scenario(tmp, ids, ['2609.12349'], mutate_skip=mutation))

    def test_skip_papers_must_be_unique_sorted_and_belong_to_run(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        two = ['2609.12348', '2609.12349']
        cases = {
            'duplicate': lambda r: r['papers'].__setitem__(1, copy.deepcopy(r['papers'][0])),
            'unsorted': lambda r: r['papers'].reverse(),
            'not_in_run': lambda r: r['papers'].__setitem__(
                0, {**copy.deepcopy(r['papers'][0]), 'arxivId': '2609.99999'}),
        }
        for name, mutation in cases.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                self._assert_rejected(_scenario(tmp, ids, two, mutate_skip=mutation))

    def test_skip_set_must_equal_run_minus_published_input(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        cases = {
            'published_includes_skipped': dict(include_skipped_papers=True),
            'published_missing_extra': lambda p, all_papers, run_dir: p.update(
                papers=[paper for paper in p['papers'] if paper['arxivId'] == '2609.12349']),
            'published_adds_unlisted': lambda p, all_papers, run_dir: p['papers'].append(
                copy.deepcopy(all_papers['2609.12350'])),
            'skip_id_in_run_missing': lambda p, all_papers, run_dir: p.update(
                papers=[paper for paper in p['papers'] if paper['arxivId'] != '2609.12348']),
        }
        for name, value in cases.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                kwargs = {'mutate_payload': value} if callable(value) else value
                self._assert_rejected(_scenario(tmp, ids, ['2609.12349'], **kwargs))

    def test_source_set_sha_is_checked_against_full_run_paper_ids(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        def mutate(run, payload):
            bad = '0' * 64
            run['sourceSetSha256'] = bad
            payload['dailyFreshSourceRun']['sourceSetSha256'] = bad
        with tempfile.TemporaryDirectory() as tmp:
            self._assert_rejected(_scenario(tmp, ids, ['2609.12349'], mutate_run=mutate))

    def test_version_evidence_file_checks(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        mutations = {
            'missing_pdf_evidence': lambda r: r['papers'][0]['evidence'].pop('pdfEvidence'),
            'api_wrong_version': lambda r: r['papers'][0]['evidence']['api'].update(entryId='2609.12348v2'),
            'abs_wrong_metadata': lambda r: r['papers'][0]['evidence']['abs'].update(metadataId='2609.12349'),
            'html_available': lambda r: r['papers'][0]['evidence']['html'].update(baseHttpStatus=200),
            'pdf_sha_mismatch': lambda r: r['papers'][0]['evidence']['pdf'].update(versionedSha256='b' * 64),
            'pdf_byte_mismatch': lambda r: r['papers'][0]['evidence']['pdf'].update(versionedBytes=101),
            'pdf_has_version': lambda r: r['papers'][0]['evidence']['pdfEvidence'].update(xmp=['arXiv:1']),
            'missing_candidate_field': lambda r: r['papers'][0]['evidence'].pop('candidateId'),
            'wrong_evidence_contract': lambda r: r['papers'][0]['evidence'].update(contract='other'),
        }
        for name, mutation in mutations.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                self._assert_rejected(_scenario(
                    tmp, ids, ['2609.12348', '2609.12350'], 'version', mutate_skip=mutation))

    def test_version_evidence_candidate_must_match_run_expectation(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        def mutate(run, payload):
            run['sourceExpectations']['2609.12348']['candidateId'] = '2609.12348v2'
        with tempfile.TemporaryDirectory() as tmp:
            self._assert_rejected(_scenario(
                tmp, ids, ['2609.12348'], 'version', mutate_run=mutate))

    def test_skip_record_publication_mutation_and_permissions_are_checked(self):
        ids = ['2609.12348', '2609.12349', '2609.12350']
        with tempfile.TemporaryDirectory() as tmp:
            scenario = _scenario(tmp, ids, ['2609.12349'])
            record_path = scenario[0] / scenario[2]['dailyFreshSourceRun']['runId'] / 'daily-source-skips.json'
            record_path.chmod(0o644)
            self._assert_rejected(scenario)


if __name__ == '__main__':
    unittest.main()
