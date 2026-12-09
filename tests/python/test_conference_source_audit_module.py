"""Unit & integration tests for scripts/conference_source_audit.py and publish-conference.py delegation."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import fitz

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'scripts'
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import conference_source_audit as CSA  # noqa: E402


def _load_publish_conference():
    spec = importlib.util.spec_from_file_location('publish_conference_mod_e2', SCRIPTS / 'publish-conference.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


M = _load_publish_conference()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_span(raw: bytes, needle: str) -> dict:
    encoded = needle.encode('utf-8')
    start = raw.index(encoded)
    return {'start': start, 'end': start + len(encoded), 'sha256': _sha(encoded)}


def _make_quote_pdf(text_lines: list[str]) -> bytes:
    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    y = 80
    for line in text_lines:
        page.insert_text((72, y), line, fontsize=11, fontname='helv')
        y += 20
    raw = doc.tobytes()
    doc.close()
    return raw


def _make_table_pdf() -> bytes:
    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 80), 'Table 1: Speech enhancement results on DNS-2026.', fontsize=10, fontname='helv')
    # Header row around y=110
    page.insert_text((80, 110), 'Method', fontsize=10, fontname='helv')
    page.insert_text((210, 110), 'PESQ', fontsize=10, fontname='helv')
    page.insert_text((310, 110), 'SI-SDR', fontsize=10, fontname='helv')
    # Data row around y=130
    page.insert_text((80, 130), 'AudioNet', fontsize=10, fontname='helv')
    page.insert_text((210, 130), '3.42', fontsize=10, fontname='helv')
    page.insert_text((310, 130), '18.5', fontsize=10, fontname='helv')
    raw = doc.tobytes()
    doc.close()
    return raw


class FakeReviewer:
    protocol = 'protocol-declarative-e2'

    def __init__(self):
        self.calls = 0

    def review_protocol_fingerprint(self):
        return self.protocol

    def get_blog_review_chunk_chars(self):
        return 20000

    def split_review_content(self, content, _limit):
        return [content]

    def _llm_review_post_chunk(self, chunk, _title, **_kwargs):
        self.calls += 1
        return True, [], chunk

    def parse_markdown_images(self, content):
        return M.CONFERENCE_IMAGE_RE.findall(content)

    def multimodal_review_images(self, _body, _title, **_kwargs):
        return True, []

    def count_blocking_review_issues(self, issues):
        return sum(item.get('severity') == 'error' for item in issues)


class ConferenceSourceAuditModuleTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='csa-test-')
        self.root = Path(self.tmp.name).resolve()
        self.runtime = self.root / 'runtime'
        self.pub_root = self.runtime / 'conference-publications'
        self.proc_root = self.runtime / 'conference-processes'
        self.blog_repo = self.root / 'blog'
        (self.blog_repo / 'content' / 'posts').mkdir(parents=True)
        self.addCleanup(self.tmp.cleanup)

    def _build_fixture(self, *, conference_id='icassp-2027', paper_slug='icassp2027-0042',
                       reader_text, source_text, pdf_bytes, page_body=None):
        process_id = '11111111-1111-4111-8111-111111111111'
        exec_id = '22222222-2222-4222-8222-222222222222'
        venue = conference_id.rsplit('-', 1)[0]
        year = conference_id.rsplit('-', 1)[1]
        paper_id = f'conference:{venue}:{year}:conference-paper-id:{paper_slug}'
        page_rel = f'content/posts/conference-{conference_id}-{paper_slug}.md'
        body = page_body if page_body is not None else reader_text
        page_bytes = f'---\ntitle: Declarative Audit Fixture\n---\n\n{body}\n'.encode('utf-8')

        # Write blog page and runtime staged page
        staged_page = self.runtime / 'conference-page-staging' / f'{paper_slug}.md'
        staged_page.parent.mkdir(parents=True, exist_ok=True)
        staged_page.write_bytes(page_bytes)
        blog_page = self.blog_repo / page_rel
        blog_page.write_bytes(page_bytes)

        # Write sealed official PDF
        pdf_path = self.runtime / 'official-conference-acquisitions' / conference_id / 'pdfs' / f'{paper_slug}.pdf'
        pdf_path.parent.mkdir(parents=True, exist_ok=True)
        pdf_path.write_bytes(pdf_bytes)

        # Write execution bundle (source.json, analysis.json, run.json)
        exec_dir = self.runtime / 'conference-analysis-executions' / exec_id
        exec_dir.mkdir(parents=True, exist_ok=True)
        reader_bytes = reader_text.encode('utf-8')
        source_text_bytes = source_text.encode('utf-8')
        source_binding = {
            'sourceBinding': {
                'textSha256': _sha(source_text_bytes),
                'pdfSha256': _sha(pdf_bytes),
            }
        }
        snapshot_sha = M.stable(source_binding)
        source_obj = {
            'sourceDetails': {'text': source_text},
            'sourceSnapshotBinding': source_binding,
            'sourceSnapshotSha256': snapshot_sha,
        }
        source_bytes = M.json_bytes(source_obj)
        (exec_dir / 'source.json').write_bytes(source_bytes)

        analysis_obj = {
            'paperId': paper_id,
            'status': 'complete',
            'papers': [{
                'apiReaderArticle': reader_text,
                'apiReaderArticleSha256': _sha(reader_bytes),
            }],
        }
        analysis_bytes = M.json_bytes(analysis_obj)
        (exec_dir / 'analysis.json').write_bytes(analysis_bytes)

        completion_receipt_sha = 'd' * 64
        run_obj = {
            'sourceFileSha256': _sha(source_bytes),
            'completionReceipt': {'receiptSha256': completion_receipt_sha},
        }
        run_bytes = M.json_bytes(run_obj)
        (exec_dir / 'run.json').write_bytes(run_bytes)

        # Write process state.json
        proc_dir = self.proc_root / process_id
        proc_dir.mkdir(parents=True, exist_ok=True)
        state_body = {
            'status': 'complete',
            'completionReceiptSha256': 'e' * 64,
            'items': {
                paper_id: {
                    'status': 'complete',
                    'analysisRunId': exec_id,
                    'analysisProof': {
                        'analysisSha256': _sha(analysis_bytes),
                        'sourceSnapshotSha256': snapshot_sha,
                        'completionReceiptSha256': completion_receipt_sha,
                    },
                    'sourceProof': {
                        'textSha256': _sha(source_text_bytes),
                        'pdfSha256': _sha(pdf_bytes),
                    },
                }
            },
        }
        state_obj = {**state_body, 'stateSha256': M.stable(state_body)}
        (proc_dir / 'state.json').write_bytes(M.json_bytes(state_obj))

        # Write generation.json
        pub_dir = self.pub_root / conference_id / process_id
        pub_dir.mkdir(parents=True, exist_ok=True)
        page_record = {
            'kind': 'paper',
            'paperId': paper_id,
            'path': page_rel,
            'sourcePath': str(staged_page),
            'sourceSha256': _sha(page_bytes),
            'size': len(page_bytes),
        }
        gen_body = {
            **M.current_header('conference-blog-generation'),
            'conferenceId': conference_id,
            'processId': process_id,
            'baseHead': 'a' * 40,
            'completionReceiptSha256': 'e' * 64,
            'files': [page_record],
            'imageFiles': [],
        }
        generation = {**gen_body, 'generationSha256': M.stable(gen_body)}
        (pub_dir / 'generation.json').write_bytes(M.json_bytes(generation))

        return {
            'conference_id': conference_id,
            'process_id': process_id,
            'exec_id': exec_id,
            'paper_id': paper_id,
            'page_record': page_record,
            'generation': generation,
            'pub_dir': pub_dir,
            'pdf_path': pdf_path,
            'reader_bytes': reader_bytes,
            'source_text_bytes': source_text_bytes,
            'analysis_sha': _sha(analysis_bytes),
            'snapshot_sha': snapshot_sha,
            'pdf_sha': _sha(pdf_bytes),
        }

    def _write_manifest(self, pub_dir: Path, generation_sha: str, payload: dict) -> Path:
        manifest_path = pub_dir / f'source-audit-{generation_sha}.json'
        manifest_path.write_bytes(M.json_bytes(payload))
        os.chmod(manifest_path, 0o600)
        return manifest_path

    def test_module_export_parity_and_protocol_decoupling(self):
        # Every historical constant and helper stays cleanly exported by publish-conference.py
        for attr in (
            '_AUDIT_RULE', '_AUDIT_PAPER', '_AUDIT_SENTENCE', '_AUDIT_TABLE', '_AUDIT_CAPTION',
            '_SOURCE_AUDIT_AUTHORITY', '_AUDIT_PDF_MAX_BYTES', '_AUDIT_BATCH_CONTRACT',
            '_AUDIT_RULE_4833', '_AUDIT_RULE_4882', '_AUDIT_RULE_2618', '_AUDIT_RULE_1272',
            '_AUDIT_RULE_91', '_AUDIT_RULE_3374_IMAGE', '_AUDIT_RULE_2199_IMAGE',
            '_AUDIT_IMAGE_CROPS', '_AUDIT_PAPERS_BY_RULE', '_AUDIT_PROSE_ANCHORS',
            '_AUDIT_MARKDOWN_ANCHORS', '_AUDIT_FINDINGS', '_AUDIT_PDF_TABLES',
        ):
            self.assertIs(getattr(M, attr), getattr(CSA, attr), attr)

        self.assertTrue(issubclass(M._VerifiedSourceAudit, CSA.VerifiedSourceAudit))
        with self.assertRaises(CSA.SourceAuditError):
            CSA.VerifiedSourceAudit({'rule': 'x'}, object())
        with self.assertRaises(M.ConferencePublicationError):
            M._VerifiedSourceAudit({'rule': 'x'}, object())

        # gate_fingerprint tracks conference_source_audit.py while content_review_protocol stays decoupled
        reviewer = FakeReviewer()
        proto_before = M.content_review_protocol(reviewer)
        gate_before = M.gate_fingerprint()
        with mock.patch.object(M, 'read_bytes', wraps=M.read_bytes) as spy:
            M.gate_fingerprint()
            read_paths = [str(call.args[0]) for call in spy.call_args_list]
        self.assertTrue(any(p.endswith('scripts/conference_source_audit.py') for p in read_paths))
        self.assertEqual(proto_before, M.content_review_protocol(reviewer))
        self.assertEqual(gate_before, M.gate_fingerprint())

    def test_declarative_quotes_manifest_blocks_cached_page_and_validates_pin_immutability(self):
        wrong_claim = '论文将采样率误写成 8 kHz 且未进行抗混叠滤波。'
        reader_text = f'背景介绍。\n\n{wrong_claim}\n\n结语。'
        source_text = 'Section 3.1: All audio clips are resampled to 16 kHz with a Kaiser anti-aliasing filter.'
        pdf_bytes = _make_quote_pdf([
            'Section 3.1: All audio clips are resampled to 16 kHz with a Kaiser anti-aliasing filter.',
        ])
        fx = self._build_fixture(
            conference_id='icassp-2027',
            paper_slug='icassp2027-0042',
            reader_text=reader_text,
            source_text=source_text,
            pdf_bytes=pdf_bytes,
        )
        finding_msg = '独立封存 PDF 来源审查：第 1 页第 3.1 节明确写明采样率为 16 kHz 并使用 Kaiser 抗混叠滤波器，正文误写为 8 kHz 且未滤波。'
        manifest = {
            'conferenceId': fx['conference_id'],
            'processId': fx['process_id'],
            'generationSha256': fx['generation']['generationSha256'],
            'contract': CSA.DECLARATIVE_AUDIT_CONTRACT,
            'assertions': [{
                'rule': 'icassp2027-0042-sample-rate-unit',
                'paperId': fx['paper_id'],
                'pagePath': fx['page_record']['path'],
                'pageSha256': fx['page_record']['sourceSha256'],
                'analysisExecutionId': fx['exec_id'],
                'analysisSha256': fx['analysis_sha'],
                'readerArticleSha256': _sha(fx['reader_bytes']),
                'sourceSnapshotSha256': fx['snapshot_sha'],
                'sourceTextSha256': _sha(fx['source_text_bytes']),
                'pdfSha256': fx['pdf_sha'],
                'stage': 'text',
                'claimKind': 'prose',
                'findings': [finding_msg],
                'claims': [_make_span(fx['reader_bytes'], wrong_claim)],
                'excerpts': [_make_span(fx['source_text_bytes'], source_text)],
                'pdfCheck': {
                    'kind': 'quotes',
                    'targets': [{'pdfPage': 1, 'quote': 'resampled to 16 kHz'}],
                },
            }],
        }
        manifest_path = self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], manifest)
        reviewer = FakeReviewer()
        proto_before = M.content_review_protocol(reviewer)

        with mock.patch.object(M, 'RUNTIME', self.runtime), \
                mock.patch.object(M, 'PUBLICATION_ROOT', self.pub_root), \
                mock.patch.object(M, 'PROCESS_ROOT', self.proc_root), \
                mock.patch.object(M, 'load_publish_to_blog', return_value=reviewer), \
                mock.patch.dict(os.environ, {'PAPER_ANALYZER_MODEL': 'offline-mock'}):
            loaded = M.load_source_audit(manifest_path, fx['generation'])
            self.assertIsInstance(loaded, tuple)
            self.assertEqual(len(loaded), 1)
            self.assertIsInstance(loaded[0], M._VerifiedSourceAudit)
            # Writing a declarative JSON audit manifest does NOT alter content_review_protocol
            self.assertEqual(M.content_review_protocol(reviewer), proto_before)

            # First let the page pass review and enter page-review-passes cache
            passed = M.review_pages(self.blog_repo, [fx['page_record']], workers=1,
                                    generation_sha256=fx['generation']['generationSha256'])
            self.assertEqual(passed['status'], 'passed')
            gate = {**M.mechanical_gate_header(), 'status': 'passed',
                    'implementationSha256': M.gate_fingerprint(),
                    'pages': [{'path': fx['page_record']['path'], 'sourceSha256': fx['page_record']['sourceSha256']}]}
            receipt = {
                **M.current_header('conference-blog-review'),
                'conferenceId': fx['conference_id'],
                'processId': fx['process_id'],
                'baseHead': fx['generation']['baseHead'],
                'generationSha256': fx['generation']['generationSha256'],
                'files': fx['generation']['files'],
                'imageFiles': [],
                'contentReview': passed,
                'hugo': gate,
            }
            receipt['reviewSha256'] = M.stable(receipt)
            M.validate_review(fx['generation'], receipt)

            # Declarative audit blocks the cached page and persists failure evidence
            with self.assertRaisesRegex(M.ConferencePublicationError, '独立 PDF 来源审查拒稿'):
                M.review_pages(self.blog_repo, [fx['page_record']], workers=1,
                               source_audit=loaded, generation_sha256=fx['generation']['generationSha256'])

            # Subsequent validate_review is blocked even without re-passing source_audit
            with self.assertRaisesRegex(M.ConferencePublicationError, '当前页面仍有独立 PDF 来源拒稿'):
                M.validate_review(fx['generation'], receipt)

            index = M._content_review_failure_index()
            saved = M.saved_source_audit_failure(index, fx['page_record'])
            self.assertIsNotNone(saved)
            self.assertEqual(saved['sourceAudit']['contract'], CSA.DECLARATIVE_AUDIT_CONTRACT)
            self.assertEqual(saved['issues'][0]['description'], finding_msg)

            # Mutating sealed PDF after load triggers assert_unchanged() failure
            fx['pdf_path'].write_bytes(pdf_bytes + b' ')
            with self.assertRaisesRegex(M.ConferencePublicationError, '在落盘前发生变化'):
                loaded[0].assert_unchanged()

            # Repaired page bytes clear saved_source_audit_failure and pass review
            repaired_bytes = b'---\ntitle: Repaired\n---\n\n\xe9\x87\x87\xe6\xa0\xb7\xe7\x8e\x87 16 kHz\xe3\x80\x82\n'
            (self.blog_repo / fx['page_record']['path']).write_bytes(repaired_bytes)
            repaired_record = {**fx['page_record'], 'sourceSha256': _sha(repaired_bytes), 'size': len(repaired_bytes)}
            self.assertIsNone(M.saved_source_audit_failure(index, repaired_record))
            repaired_res = M.review_pages(self.blog_repo, [repaired_record], workers=1)
            self.assertEqual(repaired_res['status'], 'passed')

    def test_declarative_tables_manifest_verifies_pdf_geometry_and_rejects_bad_evidence(self):
        wrong_table = (
            '| Method | PESQ | SI-SDR |\n'
            '| --- | --- | --- |\n'
            '| AudioNet | 18.5 | 3.42 |'
        )
        reader_text = f'实验结果如下：\n\n{wrong_table}\n'
        source_text = 'Table 1: Speech enhancement results on DNS-2026. Method PESQ SI-SDR AudioNet 3.42 18.5'
        pdf_bytes = _make_table_pdf()
        fx = self._build_fixture(
            conference_id='interspeech-2027',
            paper_slug='is2027-108',
            reader_text=reader_text,
            source_text=source_text,
            pdf_bytes=pdf_bytes,
        )
        manifest = {
            'conferenceId': fx['conference_id'],
            'processId': fx['process_id'],
            'generationSha256': fx['generation']['generationSha256'],
            'contract': CSA.DECLARATIVE_AUDIT_CONTRACT,
            'assertions': [{
                'rule': 'is2027-108-table1-swapped-columns',
                'paperId': fx['paper_id'],
                'pagePath': fx['page_record']['path'],
                'pageSha256': fx['page_record']['sourceSha256'],
                'analysisExecutionId': fx['exec_id'],
                'analysisSha256': fx['analysis_sha'],
                'readerArticleSha256': _sha(fx['reader_bytes']),
                'sourceSnapshotSha256': fx['snapshot_sha'],
                'sourceTextSha256': _sha(fx['source_text_bytes']),
                'pdfSha256': fx['pdf_sha'],
                'stage': 'text',
                'claimKind': 'table',
                'findings': ['独立封存 PDF 来源审查：Table 1 中 AudioNet 的 PESQ 为 3.42、SI-SDR 为 18.5，正文两列互换。'],
                'claims': [_make_span(fx['reader_bytes'], wrong_table)],
                'excerpts': [_make_span(fx['source_text_bytes'], source_text)],
                'pdfCheck': {
                    'kind': 'tables',
                    'tables': [{
                        'pdfPage': 1,
                        'table': 1,
                        'caption': 'Table 1: Speech enhancement results on DNS-2026.',
                        'captionBelow': False,
                        'bounds': [70, 180, 290, 400],
                        'rows': [
                            {'top': 95, 'bottom': 115, 'cells': ['Method', 'PESQ', 'SI-SDR']},
                            {'top': 118, 'bottom': 138, 'cells': ['AudioNet', '3.42', '18.5']},
                        ],
                        'tokens': ['AudioNet', '3.42', '18.5'],
                    }],
                },
            }],
        }
        manifest_path = self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], manifest)

        with mock.patch.object(M, 'RUNTIME', self.runtime), \
                mock.patch.object(M, 'PUBLICATION_ROOT', self.pub_root), \
                mock.patch.object(M, 'PROCESS_ROOT', self.proc_root):
            loaded = M.load_source_audit(manifest_path, fx['generation'])
            proof = json.loads(loaded[0].proof_bytes)
            self.assertEqual(len(proof['tableEvidence']), 1)
            self.assertEqual(proof['tableEvidence'][0]['table'], 1)

            # Negative: wrong expected value in PDF geometry check must fail
            bad_manifest = json.loads(json.dumps(manifest))
            bad_manifest['assertions'][0]['pdfCheck']['tables'][0]['rows'][1]['cells'][1] = '9.99'
            self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], bad_manifest)
            with self.assertRaisesRegex(M.ConferencePublicationError, '行列坐标或原值未通过核对'):
                M.load_source_audit(manifest_path, fx['generation'])

            # Negative: cross-conference paperId spoofing must fail
            bad_paper = json.loads(json.dumps(manifest))
            bad_paper['assertions'][0]['paperId'] = 'conference:eccv:2026:conference-paper-id:eccv2026-9999'
            self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], bad_paper)
            with self.assertRaisesRegex(M.ConferencePublicationError, '规则名或 paperId 与会议身份不一致'):
                M.load_source_audit(manifest_path, fx['generation'])

    def test_declarative_rejects_fenced_or_inline_code_hidden_claims(self):
        hidden = '错误说法'
        self.assertFalse(CSA._audit_visible_claims('r1', f'`{hidden}`', [hidden], claim_kind='prose'))
        self.assertFalse(CSA._audit_visible_claims('r1', f'```\n{hidden}\n```', [hidden], claim_kind='prose'))
        self.assertTrue(CSA._audit_visible_claims('r1', f'正文 {hidden} 结束。', [hidden], claim_kind='prose'))

    def test_declarative_negative_cases_missing_pdf_quote_nonprivate_and_tampered_saved_failure(self):
        wrong_claim = '模型参数量为 12B。'
        reader_text = f'概述。\n\n{wrong_claim}\n'
        source_text = 'Section 2: Our model has 1.2B parameters.'
        pdf_bytes = _make_quote_pdf(['Section 2: Our model has 1.2B parameters.'])
        fx = self._build_fixture(
            conference_id='waspaa-2027',
            paper_slug='waspaa2027-07',
            reader_text=reader_text,
            source_text=source_text,
            pdf_bytes=pdf_bytes,
        )
        manifest = {
            'conferenceId': fx['conference_id'],
            'processId': fx['process_id'],
            'generationSha256': fx['generation']['generationSha256'],
            'contract': CSA.DECLARATIVE_AUDIT_CONTRACT,
            'assertions': [{
                'rule': 'waspaa2027-07-param-count',
                'paperId': fx['paper_id'],
                'pagePath': fx['page_record']['path'],
                'pageSha256': fx['page_record']['sourceSha256'],
                'analysisExecutionId': fx['exec_id'],
                'analysisSha256': fx['analysis_sha'],
                'readerArticleSha256': _sha(fx['reader_bytes']),
                'sourceSnapshotSha256': fx['snapshot_sha'],
                'sourceTextSha256': _sha(fx['source_text_bytes']),
                'pdfSha256': fx['pdf_sha'],
                'stage': 'image',
                'claimKind': 'prose',
                'findings': ['独立封存 PDF 来源审查：原图与正文参数量不一致（1.2B vs 12B）。'],
                'claims': [_make_span(fx['reader_bytes'], wrong_claim)],
                'excerpts': [_make_span(fx['source_text_bytes'], source_text)],
                'pdfCheck': {
                    'kind': 'quotes',
                    'targets': [{'pdfPage': 1, 'quote': '1.2B parameters'}],
                },
            }],
        }
        manifest_path = self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], manifest)

        with mock.patch.object(M, 'RUNTIME', self.runtime), \
                mock.patch.object(M, 'PUBLICATION_ROOT', self.pub_root), \
                mock.patch.object(M, 'PROCESS_ROOT', self.proc_root):
            # Non-0600 manifest must be rejected
            os.chmod(manifest_path, 0o644)
            with self.assertRaisesRegex(M.ConferencePublicationError, '0600'):
                M.load_source_audit(manifest_path, fx['generation'])
            os.chmod(manifest_path, 0o600)

            # Missing PDF quote must be rejected
            bad_quote = json.loads(json.dumps(manifest))
            bad_quote['assertions'][0]['pdfCheck']['targets'][0]['quote'] = '1.2B parameters'
            # Use a quote present in source_text but missing in PDF
            bad_quote['assertions'][0]['pdfCheck']['targets'].append({'pdfPage': 1, 'quote': 'nonexistent-pdf-text'})
            self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], bad_quote)
            with self.assertRaisesRegex(M.ConferencePublicationError, '缺少声明式目标引文'):
                M.load_source_audit(manifest_path, fx['generation'])

            # Restore valid image-stage declarative manifest and verify stage=='image'
            self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], manifest)
            loaded = M.load_source_audit(manifest_path, fx['generation'])
            proof = json.loads(loaded[0].proof_bytes)
            self.assertEqual(CSA._source_audit_stage(proof['rule'], proof), 'image')

            # Tampered saved failure record with mismatched stage must be rejected
            tampered_index = {
                (fx['page_record']['path'], fx['page_record']['sourceSha256']): [(
                    {
                        'paperId': fx['paper_id'],
                        'stage': 'text',  # mismatches proof['stage'] == 'image'
                        'protocol': 'p',
                        'sourceAudit': proof,
                    },
                    Path('fake.json'),
                )]
            }
            with self.assertRaisesRegex(M.ConferencePublicationError, '失败凭证身份不一致'):
                M.saved_source_audit_failure(tampered_index, fx['page_record'])

            # Unknown keys on pdfCheck must be rejected fail-closed (both quotes and tables)
            extra_quotes_key = json.loads(json.dumps(manifest))
            extra_quotes_key['assertions'][0]['pdfCheck']['unexpected'] = True
            self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], extra_quotes_key)
            with self.assertRaisesRegex(M.ConferencePublicationError, 'pdfCheck 字段不合法'):
                M.load_source_audit(manifest_path, fx['generation'])

            wrong_tables_keys = json.loads(json.dumps(manifest))
            wrong_tables_keys['assertions'][0]['pdfCheck'] = {'kind': 'tables', 'tables': [], 'extra': 1}
            self._write_manifest(fx['pub_dir'], fx['generation']['generationSha256'], wrong_tables_keys)
            with self.assertRaisesRegex(M.ConferencePublicationError, 'pdfCheck 字段不合法'):
                M.load_source_audit(manifest_path, fx['generation'])

    def test_is_number_rejects_nan_inf_and_booleans(self):
        self.assertTrue(CSA._is_number(0))
        self.assertTrue(CSA._is_number(3.14))
        self.assertFalse(CSA._is_number(True))
        self.assertFalse(CSA._is_number(False))
        self.assertFalse(CSA._is_number(float('nan')))
        self.assertFalse(CSA._is_number(float('inf')))
        self.assertFalse(CSA._is_number(float('-inf')))
        with self.assertRaisesRegex(CSA.SourceAuditError, '坐标、表头或字段类型不合法'):
            CSA._audit_declarative_pdf_tables(
                _make_table_pdf(),
                ['Table 1: Speech enhancement results on DNS-2026.'],
                [{
                    'pdfPage': 1, 'table': 1,
                    'caption': 'Table 1: Speech enhancement results on DNS-2026.',
                    'bounds': [70.0, float('inf')],
                    'rows': [{'top': 95, 'bottom': 115, 'cells': ['Method']}],
                }],
            )
        with self.assertRaisesRegex(CSA.SourceAuditError, '行坐标或单元格数量不合法'):
            CSA._audit_declarative_pdf_tables(
                _make_table_pdf(),
                ['Table 1: Speech enhancement results on DNS-2026.'],
                [{
                    'pdfPage': 1, 'table': 1,
                    'caption': 'Table 1: Speech enhancement results on DNS-2026.',
                    'bounds': [70.0, 180.0],
                    'rows': [{'top': float('nan'), 'bottom': 115, 'cells': ['Method']}],
                }],
            )


if __name__ == '__main__':
    unittest.main()
