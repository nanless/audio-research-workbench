import unittest
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from daily_republication import correction_preview


class CorrectionPreview(unittest.TestCase):
    def setUp(self):
        self.module = SimpleNamespace(normalize_publish_arxiv_id=lambda key: key.split('v')[0],
                                      _daily_publication_fact_pins=Mock(return_value={}))
        self.paper = {'arxivId': '2612.12345v1', 'analysis': '原稿', 'sourceSha256': 'a' * 64}
        self.date = '2026-12-11'
        self.manifest = {'date': self.date, 'publishedPapers': [self.paper],
                         'files': [{'path': 'content/posts/2612-12345.md'}]}

    def preview(self, papers, **kwargs):
        return correction_preview(self.module, self.date, self.manifest,
                                  {'batchDate': self.date, 'papers': papers}, **kwargs)

    def test_same_set(self):
        report = self.preview([self.paper])
        self.assertFalse(report['publicationAuthorized'])
        self.assertEqual(report['changes'], [])
        changed = dict(self.paper, analysis='修正')
        with self.assertRaises(ValueError):
            self.preview([changed])
        report = self.preview([changed], reanalyzed=True)
        self.assertEqual(report['changes'][0]['previousFiles'], ['content/posts/2612-12345.md'])
        self.assertEqual(report, self.preview([changed], reanalyzed=True))

    def test_source_only_or_pending(self):
        with self.assertRaisesRegex(ValueError, '只变更来源'):
            self.preview([dict(self.paper, sourceSha256='b' * 64)], reanalyzed=True)
        self.module._daily_publication_fact_pins.side_effect = ValueError('未结')
        with self.assertRaisesRegex(ValueError, '未结'):
            self.preview([self.paper])

    def test_explicit_legacy_pdf_conflict_cannot_be_republished(self):
        import hashlib
        import pymupdf
        import tempfile
        from unittest.mock import patch
        from test_publication_review_integrity import blog

        with tempfile.TemporaryDirectory() as tmp, patch.object(blog, 'DAILY_FRESH_SOURCE_RUNS_DIR', Path(tmp).resolve()):
            run = '11111111-1111-4111-8111-111111111111'
            directory = blog.DAILY_FRESH_SOURCE_RUNS_DIR / run / 'sources/2612.12345/generation-000001'
            directory.mkdir(parents=True)
            with pymupdf.open() as doc:
                doc.new_page().insert_text((50, 50), 'arXiv:2612.12345v2 [cs.SD]')
                pdf = doc.tobytes()
            header = blog._daily_fresh_canonical_json_bytes({
                'arxivId': '2612.12345', 'generation': 1,
                'pdf': {'responseSha256': hashlib.sha256(pdf).hexdigest()}})
            for name, raw in [('source-manifest.json', header), ('source.pdf', pdf)]:
                (directory / name).write_bytes(raw)
                (directory / name).chmod(0o600)
            proof = dict(runId=run, sourceManifestSha256=hashlib.sha256(header).hexdigest())
            self.module = blog
            for version in ('v1', 'v2'):
                paper = dict(self.paper, arxivId='2612.12345' + version, freshRewriteProvenance=proof)
                self.manifest['publishedPapers'] = [paper]
                if version == 'v1':
                    with self.assertRaisesRegex(ValueError, '版号冲突'):
                        self.preview([paper])
                else:
                    self.assertEqual(self.preview([paper])['changes'], [])

    def test_completion(self):
        extra = dict(self.paper, arxivId='2612.12346')
        for papers in ([extra], [self.paper], [self.paper, self.paper]):
            with self.assertRaises(ValueError):
                self.preview(papers, completion=True)
        with self.assertRaises(ValueError):
            self.preview([self.paper, extra], reanalyzed=True)
        result = self.preview([self.paper, extra], completion=True)
        self.assertIsNone(result['changes'][0]['before'])


class ProseCorrections(unittest.TestCase):
    def test_old_claim_needs_original_table(self):
        import conference_source_audit as audit
        page = {'paperId': audit._AUDIT_PAPER, 'path': 'content/posts/example.md', 'sourceSha256': 'b'*64}
        text = audit._AUDIT_SENTENCE + audit._AUDIT_TABLE
        proof = dict(contract='conference-source-audit-v1', paperId=page['paperId'], pagePath=page['path'],
                     pageSha256='a'*64, claimText=audit._AUDIT_SENTENCE, rule=audit._AUDIT_RULE,
                     claimTableContextSha256=audit._default_sha_bytes(text.encode()),
                     reviewerKind='independent-pdf-source-audit')
        proof['auditSha256'] = audit._default_stable(proof)
        failure = dict(sourceAudit=proof, stage='text', paperId=page['paperId'])
        history = {(page['path'], 'a'*64): [(failure, None)]}
        self.assertEqual(audit.recurring_source_failure(history, page, text.replace('评测', '评 测')), failure)
        corrected = text.replace('41.84', '25.62').replace('53.27', '33.59')
        self.assertIsNone(audit.recurring_source_failure(history, page, corrected))

    def test_recurrence(self):
        import conference_source_audit as audit
        page = {'paperId': 'conference:example', 'path': 'content/posts/example.md', 'sourceSha256': 'b'*64}
        proof = dict(contract=audit.DECLARATIVE_AUDIT_CONTRACT, paperId=page['paperId'], pagePath=page['path'],
                     pageSha256='a'*64, stage='text', claimKind='prose', claimTexts=['误差降低 30%'],
                     rule='pdf', findings=['分母错误'], reviewerKind='independent-pdf-source-audit')
        proof['auditSha256'] = audit._default_stable(proof)
        failure = dict(sourceAudit=proof, stage='text', paperId=page['paperId'])
        history = {(page['path'], 'a'*64): [(failure, None)]}
        self.assertEqual(audit.recurring_source_failure(history, page, '改了标题。误差 降低30%。'), failure)
        self.assertIsNone(audit.recurring_source_failure(history, page, '误差降低3%。'))
        proof['claimTexts'] = ['改了标题']
        with self.assertRaises(audit.SourceAuditError):
            audit.recurring_source_failure(history, page, '改了标题')


class ConferenceEvidence(unittest.TestCase):
    def test_original_unit_result_is_bound(self):
        import tempfile
        from unittest.mock import patch
        from test_publish_conference import M
        from publication_review_trace import summary

        with tempfile.TemporaryDirectory() as tmp, patch.object(M, 'PUBLICATION_ROOT', Path(tmp).resolve()):
            page = {'path': 'content/posts/example.md', 'sha256': 'a' * 64, 'protocol': 'b' * 64}
            record = M.text_review_unit_pass(page, page['sha256'], 0, 'c' * 64,
                                             issues=[], protocol=page['protocol'])
            unit = dict(origin='review', inputSha256='c' * 64, protocol=page['protocol'],
                        resultSha256=record['resultSha256'])
            page['reviewEvidence'] = dict(format='review-evidence-v1', text=[unit], images=summary([]))
            page['resultSha256'] = M.stable(page)
            M.verify_page_review_details(page)
            unit['resultSha256'] = 'd' * 64
            page.pop('resultSha256')
            page['resultSha256'] = M.stable(page)
            with self.assertRaises(M.ConferencePublicationError):
                M.verify_page_review_details(page)
