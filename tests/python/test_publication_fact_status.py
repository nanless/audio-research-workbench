import hashlib
import json
import tempfile
import unittest
import sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from test_publication_review_integrity import blog


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def stable(value):
    return digest(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')))


class PublicationFacts(unittest.TestCase):
    def test_registered_verified_and_late_feedback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            self.enterContext(patch.object(blog, 'DAILY_FRESH_SOURCE_RUNS_DIR', root))
            pid, date, run = '2612.10873', '2026-12-09', '12345678-1234-4567-8888-000000000000'
            history = root / run / 'fact-dispositions' / pid
            history.mkdir(parents=True)
            files = {name: digest(name) for name in ['source.txt','source.pdf','source-manifest.json','source-runtime.json']}
            feedback = dict(runId=run, paperId=pid, batchDate=date, sourceFiles=files, readerFeedback='复核')
            original = root / run / 'fact-feedback' / (stable(feedback)+'.json')
            original.parent.mkdir()
            original.write_text(json.dumps(feedback))
            proof = dict(feedback, feedbackSha256=stable(feedback))
            article = '修正的正文'
            paper = dict(arxivId=pid+'v1', sourceSha256=files['source.txt'], analysis='分析',
                         apiReaderArticle=article, apiReaderPlanSha256=digest('plan'),
                         freshRewriteProvenance=dict(runId=run, sourceManifestSha256=files['source-manifest.json']),
                         analysisManifest={'stages':{'apiReaderArticle':{'status':'complete','factReview':proof}}})
            manifest = root / 'manifest.json'
            manifest.write_text(json.dumps({'publishedPapers':[paper]}))
            self.enterContext(patch.object(blog, 'generation_manifest_path', return_value=manifest))
            last = None

            def append(kind, seq):
                nonlocal last
                row = dict(contract='daily-fact-disposition-v1', generation=seq, kind=kind,
                           runId=run, paperId=pid, batchDate=date, feedbackSha256=stable(feedback),
                           sourceFiles=files, analysisSha256=digest('分析'), articleSha256=digest(article),
                           planSha256=digest('plan'), parentArticleSha256=digest('原始稿'), claims=[],
                           previousSha256=last)
                last = row['sha256'] = stable(row)
                (history / f'{seq:08}.json').write_text(json.dumps(row))
            self.assertEqual(blog._daily_publication_fact_pins([paper], date), {})
            append('registered',1)
            with self.assertRaises(blog.PublishDataValidationError):
                blog._verify_push_fact_pins(date, {})
            append('verified',2)
            pins = blog._daily_publication_fact_pins([paper], date)
            self.assertEqual(pins[pid]['generation'], 2)
            blog._verify_push_fact_pins(date, {'factPins':pins})
            for change in [dict(apiReaderArticle='回退旧正文'), dict(analysisFactReviewObligation=proof),
                           dict(analysisManifest={'stages':{'tagSelection':{'status':'complete','factReview':proof}}}),
                           dict(analysisManifest={}),dict(apiReaderPlanSha256='x'*64)]:
                with self.assertRaises(blog.PublishDataValidationError):
                    blog._daily_publication_fact_pins([{**paper, **change}], date)
            feedback['readerFeedback'] = '新增证据'
            append('registered',3)
            with self.assertRaises(blog.PublishDataValidationError):
                blog._verify_push_fact_pins(date, {'factPins':pins})
            (history/'00000003.json').write_text('{}')
            with self.assertRaises(blog.PublishDataValidationError):
                blog._verify_push_fact_pins(date, {'factPins':pins})

    def test_withdrawn_disposition_does_not_block_or_pin(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            self.enterContext(patch.object(blog, 'DAILY_FRESH_SOURCE_RUNS_DIR', root))
            pid, date, run = '2612.10874', '2026-12-09', '12345678-1234-4567-8888-000000000001'
            history = root / run / 'fact-dispositions' / pid
            history.mkdir(parents=True)
            files = {name: digest(name) for name in ['source.txt','source.pdf','source-manifest.json','source-runtime.json']}
            feedback = dict(runId=run, paperId=pid, batchDate=date, sourceFiles=files, readerFeedback='撤回的误建反馈')
            original = root / run / 'fact-feedback' / (stable(feedback)+'.json')
            original.parent.mkdir()
            original.write_text(json.dumps(feedback))
            article = '撤回后的正文'
            paper = dict(arxivId=pid+'v1', sourceSha256=files['source.txt'], analysis='分析',
                         apiReaderArticle=article, apiReaderPlanSha256=digest('plan'),
                         freshRewriteProvenance=dict(runId=run, sourceManifestSha256=files['source-manifest.json']),
                         analysisManifest={'stages':{'apiReaderArticle':{'status':'complete'}}})
            manifest = root / 'manifest.json'
            manifest.write_text(json.dumps({'publishedPapers':[paper]}))
            self.enterContext(patch.object(blog, 'generation_manifest_path', return_value=manifest))
            common = dict(contract='daily-fact-disposition-v1', runId=run, paperId=pid, batchDate=date,
                          feedbackSha256=stable(feedback), sourceFiles=files, analysisSha256=digest('分析'),
                          articleSha256=digest(article), planSha256=digest('plan'),
                          parentArticleSha256=digest('原始稿'), claims=[])
            first = {**common, 'kind':'registered', 'generation':1, 'previousSha256':None}
            first_sha = stable(first)
            second = {**common, 'kind':'withdrawn', 'generation':2, 'previousSha256':first_sha,
                      'withdrawalRecordSha256':'a'*64,
                      'withdrawalId':'22222222-2222-4222-8222-222222222222'}
            (history/'00000001.json').write_text(json.dumps({**first, 'sha256':first_sha}))
            (history/'00000002.json').write_text(json.dumps({**second, 'sha256':stable(second)}))
            self.assertEqual(blog._daily_publication_fact_pins([paper], date), {})
            blog._verify_push_fact_pins(date, {'factPins':{}})
            with self.assertRaises(blog.PublishDataValidationError):
                blog._daily_publication_fact_pins([{**paper, 'analysisFactReviewObligation':{}}], date)
