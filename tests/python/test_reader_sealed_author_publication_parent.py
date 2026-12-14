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

    def test_historical_fetched_arxiv_sources_dom_span_replay_end_to_end(self):
        from unittest import mock
        import blog_reader_binding_verifier as verifier

        with tempfile.TemporaryDirectory() as temporary_root:
            root = Path(temporary_root).resolve()
            fetched_root = root / 'fetched-arxiv-sources'
            out_path = root / 'hist-dom-span.json'
            node_code = r'''
const fs = require('node:fs');
const path = require('node:path');
const capturer = require('./scripts/lib/fresh-arxiv-rewrite-source.js');
const deep = require('./scripts/deep-analyzer.js');
const fresh = require('./scripts/lib/fresh-analysis-context.js');
const daily = require('./scripts/lib/daily-fresh-source-plan.js');
const order = require('./scripts/lib/reader-draft-order.js');
const repair = require('./scripts/lib/reader-repair.js');

(async () => {
    const cfg = JSON.parse(process.argv[1]);
    const text = 'The source reports a controlled measurement of 1.0 under the same protocol. '.repeat(100).trim();
    const s = require('./tests/reader-signed-draft-fixture').fixture({ noFigures: true, sourceText: text });
    const matrix = [['Method', 'A', 'B', 'C', 'D', 'E'], Array(6).fill('Proprietary Models'), ['Baseline', '1.0', '1.0', '1.0', '1.0', '1.0']];
    const table = { ordinal: 1, recoveryStatus: 'complete', sourceDomSha256: 'a'.repeat(64), headerRows: [0], bodyRows: [1, 2], matrix, cells: [] };
    for (const [r, row] of matrix.entries()) {
        if (r === 1) table.cells.push({ row: r, column: 0, text: row[0], rowspan: 1, colspan: 6, header: false, sourceDomSha256: 'b'.repeat(64) });
        else for (const [c, value] of row.entries()) table.cells.push({ row: r, column: c, text: value, rowspan: 1, colspan: 1, header: r === 0, sourceDomSha256: repair.shaText(`py-hist-cell${r}:${c}`) });
    }
    const { payloadSha256, ...body } = s.sourceDetails.structuredArtifacts;
    const sort = v => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
    const artifactBody = sort({ ...body, tables: [table], formulas: [] });
    const artifacts = { ...artifactBody, payloadSha256: repair.shaText(JSON.stringify(artifactBody)) };
    const id = s.paper.arxivId;
    await capturer.captureFreshArxivRewriteSource({ rootDir: cfg.fetchedRoot, arxivId: id, generation: 2 }, {
        fetchText: async reqId => ({ title: 'Historical Span Paper', text, structuredArtifacts: artifacts, source: 'html', sourceId: reqId, url: `https://arxiv.org/html/${reqId}`, fetchedAt: '2026-10-11T00:00:00.000Z', imageInfos: [], warnings: [] }),
        fetchPdf: async reqId => ({ bytes: Buffer.from('%PDF-1.7\n%%EOF\n'), url: `https://arxiv.org/pdf/${reqId}`, fetchedAt: '2026-10-11T00:00:01.000Z' })
    });
    const stored = capturer.readFreshArxivRewriteSource({ rootDir: cfg.fetchedRoot, arxivId: id, generation: 2 });
    const sourceSha256 = stored.manifest.text.responseSha256;
    const sourceSnapshotSha256 = fresh.historicalSourceSnapshotSha(stored.runtimeDetails);
    const draft = s.draft;
    draft.formulaBindings = [];
    draft.sections[4].body = draft.sections[4].body.replace(/\s*\[\[FORMULA_1\]\]/g, '');
    draft.sections[7].body = draft.sections[7].body.replace(/\| 比较条件[\s\S]*?仅支持当前口径 \|/, '[[TABLE_2]]');
    draft.tableBindings[1] = { tableIndex: 2, completeTable: { sourceTableOrdinal: 1 } };
    const prepared = order.normalizeReaderDraftOrder(draft, { structuredArtifacts: artifacts }).draft;
    const parsed = deep.parseApiReaderArticleResult(JSON.stringify(prepared), { requiredVersion: 3, requireIntegratedTables: true, minimumIntegratedTables: 2, requireSourceBindings: true, allowDeterministicQuoteRepair: true, sourceText: text, structuredArtifacts: artifacts, availableFigureOrdinals: [] });
    const proof = {
        contract: 'fresh-source-analysis-v1',
        runId: '44444444-4444-4444-8444-444444444444',
        sourceSha256,
        structuredArtifactsSha256: artifacts.payloadSha256,
        sourceSnapshotSha256,
        sourceGeneration: 2,
        sourceManifestSha256: stored.sourceManifestSha256,
        sourceOnly: true,
        oldGeneratedTextIncluded: false
    };
    const paper = s.paper;
    Object.assign(paper, {
        directPaperId: `arxiv:${id}`,
        sourceSha256,
        freshRewriteProvenance: proof,
        apiReaderArticle: parsed.article,
        apiReaderPlan: parsed.plan
    });
    paper.analysisManifest.freshRewriteProvenance = structuredClone(proof);
    paper.analysisManifest.sourceAcquisition.sourceSha256 = sourceSha256;
    paper.analysisManifest.sourceAcquisition.structuredArtifactsSha256 = artifacts.payloadSha256;
    const stage = paper.analysisManifest.stages.apiReaderArticle;
    Object.assign(stage, { formulaBindingCount: 0, structuredArtifactsSha256: artifacts.payloadSha256, qualityMetrics: parsed.qualityMetrics, sourceBindingsSha256: parsed.plan.sourceBindingsSha256, articleSha256: repair.shaText(parsed.article), planSha256: daily.stableHash(parsed.plan) });
    paper.apiReaderArticleSha256 = stage.articleSha256;
    paper.apiReaderPlanSha256 = stage.planSha256;
    fs.writeFileSync(cfg.outPath, JSON.stringify({ paper, arxivId: id }));
})().catch(err => { console.error(err); process.exit(1); });
'''
            result = subprocess.run(
                ['node', '-e', node_code, json.dumps({'fetchedRoot': str(fetched_root), 'outPath': str(out_path)})],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            payload = json.loads(out_path.read_text(encoding='utf-8'))
            paper = payload['paper']
            arxiv_id = payload['arxivId']
            runtime_path = fetched_root / arxiv_id / 'generation-000002' / 'source-runtime.json'

            with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root / 'daily-fresh-source-runs'):
                tables = publisher._api_reader_markdown_tables(paper['apiReaderArticle'])
                matched = verifier._reader_html_blank_span_keys(
                    paper, paper['apiReaderArticle'], tables, hooks=vars(publisher),
                )
                self.assertEqual(matched, {(2, 1, 1), (2, 1, 2), (2, 1, 3), (2, 1, 4), (2, 1, 5)})
                publisher._validate_api_reader_source_bindings(paper)

                # Wrong generation fails closed (returns empty set and raises in source bindings check).
                bad_gen = copy.deepcopy(paper)
                bad_gen['freshRewriteProvenance']['sourceGeneration'] = 1
                bad_gen['analysisManifest']['freshRewriteProvenance']['sourceGeneration'] = 1
                self.assertEqual(
                    verifier._reader_html_blank_span_keys(
                        bad_gen, bad_gen['apiReaderArticle'], tables, hooks=vars(publisher),
                    ),
                    set(),
                )
                with self.assertRaises(publisher.PublishDataValidationError):
                    publisher._validate_api_reader_source_bindings(bad_gen)

                # Physical file mutation on disk fails closed.
                before = runtime_path.read_bytes()
                try:
                    runtime_path.write_bytes(before + b' ')
                    self.assertEqual(
                        verifier._reader_html_blank_span_keys(
                            paper, paper['apiReaderArticle'], tables, hooks=vars(publisher),
                        ),
                        set(),
                    )
                    with self.assertRaises(publisher.PublishDataValidationError):
                        publisher._validate_api_reader_source_bindings(paper)
                finally:
                    runtime_path.write_bytes(before)


if __name__ == '__main__':
    unittest.main()
