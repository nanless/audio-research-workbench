"""使用 Node 临时封存真实 PDF，再由发布器从四文件回读。"""
import json
import os
import subprocess
import tempfile
import unittest
import sys
from pathlib import Path
from unittest.mock import patch

import pymupdf
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from test_daily_historical_version_publish import NODE_SOURCE_FIXTURE, ROOT, publisher, _reseal_bundle


class PublicationVersions(unittest.TestCase):
    def test_other_links_cannot_undo_pinned_version(self):
        target = '2609.12409v2'
        source = '[arXiv 原文](https://arxiv.org/abs/' + target + ')'
        for kind in ('html', 'pdf', 'abs'):
            with self.assertRaisesRegex(publisher.PublishDataValidationError, '版本冲突'):
                publisher._validate_pinned_body_links(source + ' https://arxiv.org/' + kind + '/2609.12409v1',
                                                      target, 'test.md')
        publisher._validate_pinned_body_links(source + ' https://arxiv.org/html/2609.12409/img.png',
                                              target, 'test.md')

    def test_pinned_bundle_and_legacy_readers(self):
        code = NODE_SOURCE_FIXTURE.replace("batchId: 'python-node-version-test'",
                                           "bindCandidateVersions:true, batchId: 'pinned-version-test'")
        code = code.replace("Buffer.from('%PDF-1.7\\nFixture paper\\n%%EOF\\n')",
                            "require('node:fs').readFileSync(process.argv[2])")
        self.assertIn('readFileSync(process.argv[2])', code)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve() / 'sources'
            pdf = root.parent / 'paper.pdf'
            with pymupdf.open() as doc:
                doc.new_page().insert_text((50, 50), 'arXiv:2609.12409v2 [cs.SD] 1 Dec 2026')
                doc.save(pdf)
            raw = subprocess.run(['node', '-e', code, str(root), str(pdf)], check=True,
                                 cwd=ROOT, text=True, stdout=subprocess.PIPE,
                                 env={**os.environ, 'PD_TEST_ISOLATE_ENV':'1',
                                      'PD_TEST_ISOLATE_ENV_FILE':str(ROOT/'.env')}).stdout
            data = json.loads(raw)
            paper = data['papers'][0]
            source = root.parent / 'result.json'

            def validate():
                source.write_text(json.dumps(data))
                with patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root):
                    publisher.validate_daily_fresh_sources_for_publish(source, '2026-09-07')

            validate()
            self.assertEqual(paper['arxivId'], '2609.12409')
            self.assertEqual(publisher._visible_arxiv_source_url(paper), 'https://arxiv.org/abs/2609.12409v2')
            self.assertEqual(publisher._workbench_source_identity(paper)['version'], 2)
            self.assertNotIn('sourceVersion', paper)
            ready = dict(paper, title='Official paper title', abstract='A source abstract.', authors=['Alice'],
                         parsed={'score': 8, 'primaryTaskTag': '#语音识别', 'rankBucket': '前25%',
                                 'documentType': '方法研究'})
            plan = {'readerTitle': '论文导读', 'oneSentenceThesis': '这篇论文介绍语音识别方法。'}
            bundle = publisher.build_researcher_workbench_bundle(ready, '2026-09-07', reader_plan=plan)
            page = ('---\ntitle: "论文导读"\npaper_digest_arxiv_id: "2609.12409"\n'
                    + publisher._researcher_workbench_frontmatter(bundle)
                    + '---\n[arXiv 原文](' + publisher._visible_arxiv_source_url(ready) + ')')
            self.assertIn('paper_digest_version_manifest_sha256', page)
            blobs = {str(path): raw.decode() for path, raw in bundle['sidecars'].items()}
            filename = 'content/posts/2026-09-07-' + publisher.paper_slug(ready['title'], ready['arxivId']) + '.md'
            blobs[filename] = page
            records = [{'path': key} for key in blobs]
            bindings = publisher._publication_version_bindings([ready], records, '2026-09-07')
            with self.assertRaises(publisher.PublishDataValidationError):
                publisher._publication_version_bindings([ready], records[1:], '2026-09-07')
            check = """
const { committedExpectations } = require('./scripts/lib/publication-web-evidence');
const { blobs, paper, filename, bindings } = JSON.parse(require('node:fs').readFileSync(0));
const files = Object.entries(blobs).map(([path, raw]) => ({
    path, sha256: require('node:crypto').createHash('sha256').update(raw).digest('hex')
}));
const item = { file: filename, url: 'https://example.com/posts/example/' };
const actual = committedExpectations({ files, publicationVersions: bindings, publishedPapers: [paper] }, [item], 'c'.repeat(40),
    specs => new Map(specs.map(key => [key, Buffer.from(blobs[key.slice(41)])]))).get(item.file);
if (actual.version !== '2609.12409v2' || actual.attachments.length !== 4) process.exit(2);
"""
            subprocess.run(['node', '-e', check], cwd=ROOT, check=True, text=True,
                           input=json.dumps({'blobs': blobs, 'paper': paper, 'filename': filename, 'bindings': bindings}), env={'PATH': os.environ['PATH']})
            self.assertIsNone(publisher._workbench_source_identity({'arxivId':paper['arxivId']})['version'])
            _reseal_bundle(root, data, lambda runtime, *_: runtime['versionEvidence'].update(resolvedId='2609.12409v1'))
            with self.assertRaisesRegex(publisher.PublishDataValidationError, '版本核验'):
                validate()
            _reseal_bundle(root, data, lambda runtime, *_: runtime.pop('versionEvidence'))
            with self.assertRaisesRegex(publisher.PublishDataValidationError, '版号证据'):
                validate()
