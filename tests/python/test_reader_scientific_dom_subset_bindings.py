"""Parity tests for _verify_reader_scientific_dom_bindings subset & span rules."""
import copy
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT / 'scripts') not in sys.path:
    sys.path.insert(0, str(ROOT / 'scripts'))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import blog_reader_binding_verifier as verifier
from test_publish_to_blog import publish_to_blog as publisher


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _reseal_bindings(paper):
    plan = paper['apiReaderPlan']
    stage = paper['analysisManifest']['stages']['apiReaderArticle']
    rendered = publisher._api_reader_markdown_tables(paper['apiReaderArticle'])
    for idx, binding in enumerate(plan['tableBindings']):
        binding['renderedTableSha256'] = _sha256_text(rendered[idx]['markdown'])
    bindings_sha = publisher._stable_json_sha256({
        'tableBindings': plan['tableBindings'],
        'formulaBindings': plan['formulaBindings'],
    })
    plan['sourceBindingsSha256'] = bindings_sha
    stage['sourceBindingsSha256'] = bindings_sha
    stage['articleSha256'] = _sha256_text(paper['apiReaderArticle'])
    stage['planSha256'] = publisher._reader_record_sha256(plan, 'scientific subset test plan')
    paper['apiReaderArticleSha256'] = stage['articleSha256']
    paper['apiReaderPlanSha256'] = stage['planSha256']


class ScientificDomSubsetBindingsTest(unittest.TestCase):
    def _create_historical_scientific_subset_fixture(self, tmp_root: Path):
        fetched_root = tmp_root / 'fetched-arxiv-sources'
        out_path = tmp_root / 'scientific-subset-sample.json'
        node_code = r'''
const fs = require('node:fs');
const capturer = require('./scripts/lib/fresh-arxiv-rewrite-source.js');
const deep = require('./scripts/deep-analyzer.js');
const fresh = require('./scripts/lib/fresh-analysis-context.js');
const daily = require('./scripts/lib/daily-fresh-source-plan.js');
const repair = require('./scripts/lib/reader-repair.js');

(async () => {
    const cfg = JSON.parse(process.argv[1]);
    const id = '2612.90123';
    const text = 'Controlled ablation study evaluating learning rate 6e-4 and baseline 1.0 under identical settings. '.repeat(80).trim();
    const s = require('./tests/reader-signed-draft-fixture').fixture({ noFigures: true, sourceText: text });
    // Source DOM table: 5 rows x 4 columns (20 cells), with rowspan=2 group label at (2,0)-(3,0)
    // and LaTeXML scientific-notation-duplicate cell "6×10−46\\times 10^{-4}" at (2,2).
    const matrix = [
        ['Group', 'UnusedCol', 'LR', 'Score'],
        ['DroppedRow', 'x', '1.0', '0.50'],
        ['Ours', 'y', '6×10−46\\times 10^{-4}', '0.92'],
        ['Ours', 'z', '1.0', '0.88'],
        ['Other', 'w', '2.0', '0.70']
    ];
    const cells = [
        { row: 0, column: 0, text: 'Group', rowspan: 1, colspan: 1, header: true, sourceDomSha256: repair.shaText('c00') },
        { row: 0, column: 1, text: 'UnusedCol', rowspan: 1, colspan: 1, header: true, sourceDomSha256: repair.shaText('c01') },
        { row: 0, column: 2, text: 'LR', rowspan: 1, colspan: 1, header: true, sourceDomSha256: repair.shaText('c02') },
        { row: 0, column: 3, text: 'Score', rowspan: 1, colspan: 1, header: true, sourceDomSha256: repair.shaText('c03') },
        { row: 1, column: 0, text: 'DroppedRow', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c10') },
        { row: 1, column: 1, text: 'x', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c11') },
        { row: 1, column: 2, text: '1.0', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c12') },
        { row: 1, column: 3, text: '0.50', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c13') },
        { row: 2, column: 0, text: 'Ours', rowspan: 2, colspan: 1, header: false, sourceDomSha256: repair.shaText('c20_span') },
        { row: 2, column: 1, text: 'y', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c21') },
        { row: 2, column: 2, text: '6×10−46\\times 10^{-4}', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c22_sci') },
        { row: 2, column: 3, text: '0.92', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c23') },
        { row: 3, column: 1, text: 'z', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c31') },
        { row: 3, column: 2, text: '1.0', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c32') },
        { row: 3, column: 3, text: '0.88', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c33') },
        { row: 4, column: 0, text: 'Other', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c40') },
        { row: 4, column: 1, text: 'w', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c41') },
        { row: 4, column: 2, text: '2.0', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c42') },
        { row: 4, column: 3, text: '0.70', rowspan: 1, colspan: 1, header: false, sourceDomSha256: repair.shaText('c43') }
    ];
    const table = {
        ordinal: 1,
        recoveryStatus: 'complete',
        sourceDomSha256: 'd'.repeat(64),
        headerRows: [0],
        bodyRows: [1, 2, 3, 4],
        matrix,
        cells
    };
    const { payloadSha256, ...body } = s.sourceDetails.structuredArtifacts;
    const sort = v => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
    const artifactBody = sort({ ...body, tables: [table], formulas: [] });
    const artifacts = { ...artifactBody, payloadSha256: repair.shaText(JSON.stringify(artifactBody)) };
    await capturer.captureFreshArxivRewriteSource({ rootDir: cfg.fetchedRoot, arxivId: id, generation: 2 }, {
        fetchText: async reqId => ({ title: 'Scientific Subset Table Paper', text, structuredArtifacts: artifacts, source: 'html', sourceId: reqId, url: `https://arxiv.org/html/${reqId}`, fetchedAt: '2026-12-10T00:00:00.000Z', imageInfos: [], warnings: [] }),
        fetchPdf: async reqId => ({ bytes: Buffer.from('%PDF-1.7\n%%EOF\n'), url: `https://arxiv.org/pdf/${reqId}`, fetchedAt: '2026-12-10T00:00:01.000Z' })
    });
    const stored = capturer.readFreshArxivRewriteSource({ rootDir: cfg.fetchedRoot, arxivId: id, generation: 2 });
    const sourceSha256 = stored.manifest.text.responseSha256;
    const sourceSnapshotSha256 = fresh.historicalSourceSnapshotSha(stored.runtimeDetails);
    const proof = {
        contract: 'fresh-source-analysis-v1',
        runId: '55555555-5555-4555-8555-555555555555',
        sourceSha256,
        structuredArtifactsSha256: artifacts.payloadSha256,
        sourceSnapshotSha256,
        sourceGeneration: 2,
        sourceManifestSha256: stored.sourceManifestSha256,
        sourceOnly: true,
        oldGeneratedTextIncluded: false
    };
    // Rendered subset table: 3 rows x 3 cols (9 cells out of 20 source cells).
    // Row 0 -> sourceRow 0, cols [0, 2, 3]
    // Row 1 -> sourceRow 2, cols [0 (span), 2 (scientific 6×10⁻⁴), 3]
    // Row 2 -> sourceRow 3, cols [0 (same rowspan=2 owner!), 2, 3]
    const tableMd = [
        '| Group | LR | Score |',
        '| --- | --- | --- |',
        '| Ours | 6×10⁻⁴ | 0.92 |',
        '| Ours | 1.0 | 0.88 |'
    ].join('\n');
    const article = '### 实验对比\n\n' + tableMd + '\n';
    const findOwner = (r, c) => cells.find(item => r >= item.row && r < item.row + item.rowspan && c >= item.column && c < item.column + item.colspan);
    const subsetCoords = [
        [0, 0, 0, 0, 'Group'],
        [0, 1, 0, 2, 'LR'],
        [0, 2, 0, 3, 'Score'],
        [1, 0, 2, 0, 'Ours'],
        [1, 1, 2, 2, '6×10⁻⁴'],
        [1, 2, 2, 3, '0.92'],
        [2, 0, 3, 0, 'Ours'],
        [2, 1, 3, 2, '1.0'],
        [2, 2, 3, 3, '0.88']
    ];
    const cellBindings = subsetCoords.map(([rr, rc, sr, sc, renderedText]) => {
        const owner = findOwner(sr, sc);
        return {
            renderedRow: rr,
            renderedColumn: rc,
            sourceRow: sr,
            sourceColumn: sc,
            sourceText: matrix[sr][sc],
            renderedText,
            sourceDomSha256: owner.sourceDomSha256
        };
    });
    const tableBindings = [{
        tableIndex: 1,
        sourceType: 'artifact_table',
        sourceTableOrdinal: 1,
        sourceTableDomSha256: table.sourceDomSha256,
        renderedTableSha256: repair.shaText(tableMd),
        sourceQuotes: [],
        cellBindings
    }];
    const formulaBindings = [];
    const sourceBindingsSha256 = daily.stableHash({ tableBindings, formulaBindings });
    const plan = {
        version: 3,
        contract: 'beginner-researcher-v3',
        readerTitle: '科学计数子集表测试',
        oneSentenceThesis: '验证科学计数渲染子集表与 span 单元格的严格重放门禁。',
        conceptBridges: [],
        sections: [{ kind: 'experiments', heading: '实验对比' }],
        structuredSourcePayload: deep.readerStructuredSourcePayload(artifacts),
        sourceBindingsContract: 'api-reader-source-bindings-v4',
        sourceBindingsSha256,
        tableBindings,
        formulaBindings
    };
    const paper = {
        arxivId: id,
        directPaperId: `arxiv:${id}`,
        authors: ['Alice Brown'],
        sourceSha256,
        freshRewriteProvenance: proof,
        apiReaderArticle: article,
        apiReaderPlan: plan,
        apiReaderArticleSha256: repair.shaText(article),
        apiReaderPlanSha256: daily.stableHash(plan),
        analysisManifest: {
            contracts: {
                apiReaderArticle: 'beginner-researcher-v3',
                apiReaderSourceBindings: 'api-reader-source-bindings-v4'
            },
            freshRewriteProvenance: structuredClone(proof),
            sourceAcquisition: {
                sourceSha256,
                structuredArtifactsSha256: artifacts.payloadSha256,
                modelTextSanitizationContract: 'model-text-unicode-scalars-v1'
            },
            stages: {
                apiReaderArticle: {
                    status: 'complete',
                    structuredArtifactsSha256: artifacts.payloadSha256,
                    sourceBindingsContractVersion: 'api-reader-source-bindings-v4',
                    sourceBindingsSha256,
                    sourceBindingsSourceTextSha256: sourceSha256,
                    tableBindingCount: 1,
                    formulaBindingCount: 0,
                    articleSha256: repair.shaText(article),
                    planSha256: daily.stableHash(plan)
                }
            }
        }
    };
    fs.writeFileSync(cfg.outPath, JSON.stringify({ paper }));
})().catch(err => { console.error(err); process.exit(1); });
'''
        result = subprocess.run(
            ['node', '-e', node_code, json.dumps({'fetchedRoot': str(fetched_root), 'outPath': str(out_path)})],
            cwd=ROOT, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(out_path.read_text(encoding='utf-8'))['paper']

    def test_scientific_subset_table_with_span_passes_and_mutations_fail_closed(self):
        with tempfile.TemporaryDirectory(prefix='scientific-subset-dom-') as tmp:
            root = Path(tmp).resolve()
            paper = self._create_historical_scientific_subset_fixture(root)
            with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root / 'daily-fresh-source-runs'), \
                 mock.patch.object(publisher, '_validate_current_model_text_reuse_for_publish', lambda *a, **k: None):
                # Positive: 9-cell rendered subset (3x3) of 20-cell source table (5x4) with rowspan=2
                # and scientific notation 6×10⁻⁴ passes both scientific DOM check and full source bindings.
                verifier._verify_reader_scientific_dom_bindings(paper, hooks=vars(publisher))
                publisher._validate_api_reader_source_bindings(paper)

                # Negative 1: out-of-bounds renderedRow
                bad_oob_row = copy.deepcopy(paper)
                bad_oob_row['apiReaderPlan']['tableBindings'][0]['cellBindings'][-1]['renderedRow'] = 3
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '渲染坐标'):
                    verifier._verify_reader_scientific_dom_bindings(bad_oob_row, hooks=vars(publisher))

                # Negative 2: out-of-bounds renderedColumn
                bad_oob_col = copy.deepcopy(paper)
                bad_oob_col['apiReaderPlan']['tableBindings'][0]['cellBindings'][-1]['renderedColumn'] = 3
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '渲染坐标'):
                    verifier._verify_reader_scientific_dom_bindings(bad_oob_col, hooks=vars(publisher))

                # Negative 3: incomplete rendered table coverage (missing one bound cell)
                bad_incomplete = copy.deepcopy(paper)
                bad_incomplete['apiReaderPlan']['tableBindings'][0]['cellBindings'].pop()
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '渲染坐标'):
                    verifier._verify_reader_scientific_dom_bindings(bad_incomplete, hooks=vars(publisher))

                # Negative 4: duplicate rendered coordinate (same total count, (2,2) duplicated onto (1,2))
                bad_dup_rendered = copy.deepcopy(paper)
                bad_dup_rendered['apiReaderPlan']['tableBindings'][0]['cellBindings'][-1]['renderedRow'] = 1
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '渲染坐标'):
                    verifier._verify_reader_scientific_dom_bindings(bad_dup_rendered, hooks=vars(publisher))

                # Negative 5: non-span duplicate source claim (two rendered cells claiming 1x1 cell (2,2))
                bad_dup_source = copy.deepcopy(paper)
                cells = bad_dup_source['apiReaderPlan']['tableBindings'][0]['cellBindings']
                cells[7] = {
                    **cells[4],
                    'renderedRow': 2,
                    'renderedColumn': 1,
                }
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '原始单元格'):
                    verifier._verify_reader_scientific_dom_bindings(bad_dup_source, hooks=vars(publisher))

                # Negative 6: out-of-bounds source coordinate
                bad_oob_source = copy.deepcopy(paper)
                bad_oob_source['apiReaderPlan']['tableBindings'][0]['cellBindings'][-1]['sourceRow'] = 9
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '原始单元格'):
                    verifier._verify_reader_scientific_dom_bindings(bad_oob_source, hooks=vars(publisher))

                # Negative 7: tampered sourceText / DOM SHA on scientific cell
                bad_dom_sha = copy.deepcopy(paper)
                bad_dom_sha['apiReaderPlan']['tableBindings'][0]['cellBindings'][4]['sourceDomSha256'] = '0' * 64
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '原始单元格'):
                    verifier._verify_reader_scientific_dom_bindings(bad_dom_sha, hooks=vars(publisher))

                # Negative 8: tampered scientific rendered value (6×10⁻⁴ -> 6×10⁻⁵), even with resealed SHAs
                bad_sci_val = copy.deepcopy(paper)
                bad_sci_val['apiReaderArticle'] = bad_sci_val['apiReaderArticle'].replace('6×10⁻⁴', '6×10⁻⁵')
                bad_sci_val['apiReaderPlan']['tableBindings'][0]['cellBindings'][4]['renderedText'] = '6×10⁻⁵'
                _reseal_bindings(bad_sci_val)
                with self.assertRaises(publisher.PublishDataValidationError):
                    publisher._validate_api_reader_source_bindings(bad_sci_val)


    def test_missing_saved_structured_payload_falls_back_to_verified_sealed_runtime(self):
        with tempfile.TemporaryDirectory(prefix='scientific-subset-dom-legacy-') as tmp:
            root = Path(tmp).resolve()
            paper = self._create_historical_scientific_subset_fixture(root)
            legacy = copy.deepcopy(paper)
            legacy['apiReaderPlan'].pop('structuredSourcePayload')
            _reseal_bindings(legacy)
            with mock.patch.object(publisher, 'DAILY_FRESH_SOURCE_RUNS_DIR', root / 'daily-fresh-source-runs'), \
                 mock.patch.object(publisher, '_validate_current_model_text_reuse_for_publish', lambda *a, **k: None):
                # 旧计划缺 structuredSourcePayload：按 JS savedPlanPayloadMatches 同规则，
                # 从已核验封存 runtime 的结构化产物重算并继续严格逐格校验。
                verifier._verify_reader_scientific_dom_bindings(legacy, hooks=vars(publisher))
                publisher._validate_api_reader_source_bindings(legacy)

                # 负例：计划声明了 payload 但字节与封存结构化来源不符时仍必须拒绝。
                tampered = copy.deepcopy(paper)
                tampered['apiReaderPlan']['structuredSourcePayload'] = \
                    tampered['apiReaderPlan']['structuredSourcePayload'] + ' '
                _reseal_bindings(tampered)
                with self.assertRaisesRegex(publisher.PublishDataValidationError, '真实封存结构化来源不一致'):
                    verifier._verify_reader_scientific_dom_bindings(tampered, hooks=vars(publisher))


if __name__ == '__main__':
    unittest.main()
