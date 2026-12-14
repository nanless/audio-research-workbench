import copy
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_daily_fresh_publish_gate import (
    _canonical_bytes,
    _compact_sha,
    _daily_payload,
    _write_private,
    publish_to_blog as publisher,
)
from test_reader_author_source_replay import attach_source_bound_resource_claim_fixture


class SealedAuthorPublicationParentTest(unittest.TestCase):
    def create_sample(self, temporary_root):
        temporary_root = Path(temporary_root).resolve()
        payload = _daily_payload(temporary_root / 'runs', ['2610.12345'])
        paper = payload['papers'][0]
        run_dir = Path(temporary_root) / 'runs' / payload['dailyFreshSourceRun']['runId']
        source_dir = run_dir / 'sources/2610.12345/generation-000001'
        runtime_path = source_dir / 'source-runtime.json'
        runtime = json.loads(runtime_path.read_text())
        runtime['readerAuthors'] = {
            'authors': [{'name': 'Alice Brown', 'affiliations': ['University A']}],
            'sourceDomSha256': hashlib.sha256(b'Original author DOM').hexdigest(),
        }
        runtime_bytes = _canonical_bytes(runtime)
        _write_private(runtime_path, runtime_bytes)
        runtime = json.loads(runtime_bytes)
        manifest_path = source_dir / 'source-manifest.json'
        manifest = json.loads(manifest_path.read_text())
        manifest['runtimeMetadata']['responseBytes'] = len(runtime_bytes)
        manifest['runtimeMetadata']['responseSha256'] = hashlib.sha256(runtime_bytes).hexdigest()
        manifest_bytes = _canonical_bytes(manifest)
        _write_private(manifest_path, manifest_bytes)
        details = {
            'text': (source_dir / 'source.txt').read_text(),
            'source': manifest['text']['source'],
            'sourceId': manifest['text']['sourceId'],
            'imageInfos': runtime['imageInfos'],
            'structuredArtifacts': runtime['structuredArtifacts'],
            'readerAuthors': runtime['readerAuthors'],
            'htmlAvailability': runtime['htmlAvailability'],
            'htmlAttempts': runtime['htmlAttempts'],
            'warnings': runtime['warnings'],
        }
        proof = paper['freshRewriteProvenance']
        proof['sourceManifestSha256'] = hashlib.sha256(manifest_bytes).hexdigest()
        proof['sourceSnapshotSha256'] = _compact_sha({
            'sourceManifestSha256': proof['sourceManifestSha256'],
            'sourceGeneration': 1,
            'details': details,
        })
        paper['analysisManifest']['freshRewriteProvenance'] = copy.deepcopy(proof)
        paper['authors'] = ['Alice Brown']
        paper['analysisManifest']['contracts'] = {'apiReaderArticle': 'beginner-researcher-v3'}
        paper['analysisManifest']['sourceAcquisition']['modelTextSanitizationContract'] = 'model-text-unicode-scalars-v1'
        stage = {
            'status': 'complete',
            'structuredArtifactsSha256': runtime['structuredArtifacts']['payloadSha256'],
        }
        paper['analysisManifest']['stages'] = {'apiReaderArticle': stage}
        node_code = r'''
const input = JSON.parse(process.argv[1]);
const fresh = require('./scripts/lib/fresh-analysis-context.js');
const parser = require('./scripts/lib/reader-author-parser.js');
fresh.withVerifiedBundleReaderAuthorFiles(input.source, details => {
    process.stdout.write(JSON.stringify(parser.resolveVerifiedReaderAuthors(input.paper, details)));
});
'''
        source = {
            'rootDir': str(run_dir / 'sources'),
            'arxivId': '2610.12345',
            'generation': 1,
            'sourceManifestSha256': proof['sourceManifestSha256'],
            'sourceSnapshotSha256': proof['sourceSnapshotSha256'],
        }
        result = subprocess.run(
            ['node', '-e', node_code, json.dumps({'paper': paper, 'source': source})],
            cwd=ROOT, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        paper['apiReaderAuthors'] = json.loads(result.stdout)
        stage['readerAuthorIdentitySha256'] = paper['apiReaderAuthors']['identitySha256']
        stage['readerAuthorsSha256'] = publisher._reader_record_sha256(paper['apiReaderAuthors'], 'test')
        self.assertEqual(paper['apiReaderAuthors']['authors'][0]['affiliations'], ['University A'])
        self.assertNotIn('sourceHtml', runtime['readerAuthors'])
        attach_source_bound_resource_claim_fixture(paper, details['text'])
        return run_dir, paper, runtime_path

    def test_parent_publication_accepts_actual_sealed_authors_without_html_string(self):
        with tempfile.TemporaryDirectory() as temporary_root:
            run_dir, paper, runtime_path = self.create_sample(temporary_root)
            before = runtime_path.read_bytes()
            publisher._daily_fresh_validate_bundle(
                run_dir, '2610.12345', paper['freshRewriteProvenance'], paper,
            )
            self.assertEqual(runtime_path.read_bytes(), before)

    def test_parent_publication_rejects_self_signed_wrong_institution(self):
        with tempfile.TemporaryDirectory() as temporary_root:
            run_dir, paper, runtime_path = self.create_sample(temporary_root)
            before = runtime_path.read_bytes()
            record = paper['apiReaderAuthors']
            record['authors'][0]['affiliations'] = ['Invented University']
            bound = record['identity']['authors'][0]
            bound['affiliations'] = ['Invented University']
            bound['affiliationBindings'][0]['sourceValue'] = 'Invented University'
            record['identitySha256'] = publisher._reader_record_sha256(record['identity'], 'test')
            stage = paper['analysisManifest']['stages']['apiReaderArticle']
            stage['readerAuthorIdentitySha256'] = record['identitySha256']
            stage['readerAuthorsSha256'] = publisher._reader_record_sha256(record, 'test')
            with self.assertRaisesRegex(publisher.PublishDataValidationError, '作者姓名或机构'):
                publisher._daily_fresh_validate_bundle(
                    run_dir, '2610.12345', paper['freshRewriteProvenance'], paper,
                )
            self.assertEqual(runtime_path.read_bytes(), before)

    def test_parent_publication_rejects_changed_physical_source(self):
        with tempfile.TemporaryDirectory() as temporary_root:
            run_dir, paper, runtime_path = self.create_sample(temporary_root)
            runtime_path.write_bytes(runtime_path.read_bytes() + b' ')
            damaged = runtime_path.read_bytes()
            with self.assertRaises(publisher.PublishDataValidationError):
                publisher._daily_fresh_validate_bundle(
                    run_dir, '2610.12345', paper['freshRewriteProvenance'], paper,
                )
            self.assertEqual(runtime_path.read_bytes(), damaged)


class HistoricalSealedAuthorPublicationTest(unittest.TestCase):
    def create_historical_sample(self, temporary_root, *, generation=2, with_source_version=False):
        temporary_root = Path(temporary_root).resolve()
        fetched_root = temporary_root / 'fetched-arxiv-sources'
        out_path = temporary_root / 'historical-sample.json'
        node_code = r'''
const fs = require('node:fs');
const cheerio = require('cheerio');
const capturer = require('./scripts/lib/fresh-arxiv-rewrite-source.js');
const deep = require('./scripts/deep-analyzer.js');
const parser = require('./scripts/lib/reader-author-parser.js');
const fresh = require('./scripts/lib/fresh-analysis-context.js');
const daily = require('./scripts/lib/daily-fresh-source-plan.js');

(async () => {
    const cfg = JSON.parse(process.argv[1]);
    const id = '2610.34567';
    const expected = [{ name: 'Alice Brown', affiliations: ['University A'] }];
    const html = '<html><head><meta name="citation_author" content="Alice Brown"><meta name="citation_author_institution" content="University A"></head><body><section>' + 'Methods, controlled observations, experiments and limitations. '.repeat(160) + '</section></body></html>';
    const htmlText = cheerio.load(html).text();
    const artifacts = deep.bindStructuredArtifactsToText(deep.parseArxivStructuredArtifactsFromHtml(html, id + 'v1', id), htmlText);
    const readerAuthors = parser.parseArxivReaderAuthors(cheerio.load(html));
    await capturer.captureFreshArxivRewriteSource({ rootDir: cfg.fetchedRoot, arxivId: id, generation: cfg.generation }, {
        fetchText: cfg.withSourceVersion
            ? async () => ({ source: 'unavailable', htmlAvailability: 'unavailable', htmlAttempts: 1, warnings: [] })
            : async () => ({ title: 'Historical Paper Title', source: 'html', text: htmlText, sourceId: id + 'v1', url: 'https://arxiv.org/html/' + id + 'v1', structuredArtifacts: artifacts, readerAuthors }),
        fetchPdf: cfg.withSourceVersion
            ? async () => ({ bytes: Buffer.from('%PDF-1.7\nHistorical v1 fixture\n%%EOF\n'), url: 'https://arxiv.org/pdf/' + id + 'v1', sourceId: id + 'v1', currentPdfUnavailable: true, currentPdfStatus: 404 })
            : async () => ({ bytes: Buffer.from('%PDF-1.7\nFixture\n%%EOF\n'), url: 'https://arxiv.org/pdf/' + id, sourceId: id }),
        extractPdfText: async () => ({ text: 'Historical versioned PDF methods, experiments and limitations. '.repeat(160), title: 'Historical Versioned Title' })
    });
    const stored = capturer.readFreshArxivRewriteSource({ rootDir: cfg.fetchedRoot, arxivId: id, generation: cfg.generation });
    const runtime = stored.runtimeDetails;
    const sourceSha256 = stored.manifest.text.responseSha256;
    const sourceSnapshotSha256 = fresh.historicalSourceSnapshotSha(runtime);
    const proof = {
        contract: 'fresh-source-analysis-v1',
        runId: '22222222-2222-4222-8222-222222222222',
        sourceSha256,
        structuredArtifactsSha256: runtime.structuredArtifacts.payloadSha256,
        sourceSnapshotSha256,
        sourceGeneration: cfg.generation,
        sourceManifestSha256: stored.sourceManifestSha256,
        ...(runtime.sourceVersion ? { sourceVersionIdentitySha256: runtime.sourceVersion.identitySha256 } : {}),
        sourceOnly: true,
        oldGeneratedTextIncluded: false
    };
    const paper = {
        arxivId: id,
        directPaperId: 'arxiv:' + id,
        authors: expected.map(a => a.name),
        sourceSha256,
        freshRewriteProvenance: proof,
        ...(runtime.sourceVersion ? { sourceVersion: structuredClone(runtime.sourceVersion) } : {}),
        analysisManifest: {
            contracts: { apiReaderArticle: 'beginner-researcher-v3' },
            freshRewriteProvenance: structuredClone(proof),
            sourceAcquisition: {
                sourceSha256,
                structuredArtifactsSha256: runtime.structuredArtifacts.payloadSha256,
                modelTextSanitizationContract: 'model-text-unicode-scalars-v1'
            },
            stages: {
                apiReaderArticle: {
                    status: 'complete',
                    structuredArtifactsSha256: runtime.structuredArtifacts.payloadSha256
                }
            }
        }
    };
    fresh.withVerifiedBundleReaderAuthorFiles({
        rootDir: cfg.fetchedRoot,
        arxivId: id,
        generation: cfg.generation,
        sourceManifestSha256: stored.sourceManifestSha256,
        sourceSnapshotSha256,
        snapshotMode: 'historical'
    }, details => {
        paper.apiReaderAuthors = parser.resolveVerifiedReaderAuthors(paper, details);
    });
    const stage = paper.analysisManifest.stages.apiReaderArticle;
    stage.readerAuthorIdentitySha256 = paper.apiReaderAuthors.identitySha256;
    stage.readerAuthorsSha256 = daily.stableHash(paper.apiReaderAuthors);
    fs.writeFileSync(cfg.outPath, JSON.stringify({ paper, sourceText: runtime.text, sourceVersion: runtime.sourceVersion || null }));
})().catch(err => { console.error(err); process.exit(1); });
'''
        result = subprocess.run(
            ['node', '-e', node_code, json.dumps({
                'fetchedRoot': str(fetched_root),
                'generation': generation,
                'withSourceVersion': with_source_version,
                'outPath': str(out_path),
            })],
            cwd=ROOT, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(out_path.read_text(encoding='utf-8'))
        paper = data['paper']
        attach_source_bound_resource_claim_fixture(paper, data['sourceText'])
        runtime_path = fetched_root / '2610.34567' / f'generation-{generation:06d}' / 'source-runtime.json'
        return temporary_root, fetched_root, paper, runtime_path, data['sourceVersion']

    def test_historical_fetched_arxiv_sources_end_to_end_including_source_version(self):
        from unittest import mock
        import blog_reader_binding_verifier as verifier

        for with_source_version in (False, True):
            with self.subTest(with_source_version=with_source_version):
                with tempfile.TemporaryDirectory() as temporary_root:
                    root, fetched_root, paper, runtime_path, expected_sv = self.create_historical_sample(
                        temporary_root, generation=2, with_source_version=with_source_version,
                    )
                    before = runtime_path.read_bytes()
                    with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root / 'daily-fresh-source-runs'):
                        source_dir, details, is_daily = verifier._resolve_daily_or_historical_sealed_source_dir(
                            paper, '2610.34567', paper['freshRewriteProvenance'],
                            root_label='历史来源根目录', run_label='历史运行目录',
                            validate_reuse=True, hooks=vars(publisher),
                        )
                    self.assertFalse(is_daily)
                    self.assertEqual(source_dir, runtime_path.parent)
                    self.assertEqual(details.get('sourceVersion'), expected_sv)
                    self.assertIn('title', details)
                    self.assertEqual(runtime_path.read_bytes(), before)

                    # Tampering sourceVersion in details must fail closed in replay.
                    tampered_details = copy.deepcopy(details)
                    tampered_details['sourceVersion'] = {'contract': 'tampered'} if not with_source_version else None
                    with self.assertRaisesRegex(publisher.PublishDataValidationError, '作者姓名或机构'):
                        publisher._validate_current_model_text_reuse_for_publish(
                            paper, tampered_details, '2610.34567', sealed_bundle_root=fetched_root,
                        )

                    # Mutating physical source-runtime.json must fail closed.
                    runtime_path.write_bytes(before + b' ')
                    with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root / 'daily-fresh-source-runs'):
                        with self.assertRaises(publisher.PublishDataValidationError):
                            verifier._resolve_daily_or_historical_sealed_source_dir(
                                paper, '2610.34567', paper['freshRewriteProvenance'],
                                root_label='历史来源根目录', run_label='历史运行目录',
                                validate_reuse=True, hooks=vars(publisher),
                            )
                    self.assertEqual(runtime_path.read_bytes(), before + b' ')


if __name__ == '__main__':
    unittest.main()
