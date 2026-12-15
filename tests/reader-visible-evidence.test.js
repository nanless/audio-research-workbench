'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { matrixBlock, completeArtifactLines, assertVisibleSelections } = require('../scripts/lib/reader-visible-evidence');
const deep = require('../scripts/deep-analyzer');
const table = { ordinal: 1, matrix: [['Method', 'WER ↓ (%)'], ['A', '10.1'], ['B', 'x'.repeat(2000)]] };
const artifacts = { tables: [table] };

test('complete rows and their original indexes survive a one-unit change of budget', () => {
    const n = matrixBlock(table, [0], 4000).text.length;
    for (const size of [n - 1, n, n + 1]) {
        const { text, count } = matrixBlock(table, [0], size);
        const [metadata, body] = text.split('\n');
        assert.equal(count, size < n ? 2 : 3);
        assert.deepEqual(JSON.parse(body), table.matrix.slice(0, count));
        assert.equal(JSON.parse(metadata.slice(metadata.indexOf('{'))).shownRows, count);
        assert.ok(text.length <= size);
    }
    assert.equal(matrixBlock(table, [0], 45), null);
});
test('partial formulas, unavailable rows and foreign table coordinates cannot be selected', () => {
    const evidence = completeArtifactLines({ tables: [table], available: [1], figures: [],
        formulas: [{ordinal: 2, latex: 'x'.repeat(1200)}], budget: 660,
        describe: () => ({ header: 'TABLE_1: results', metadata: 'units: %', headerRows: [0] }) });
    assert.match(evidence, /FORMULA_ORDINALS_AVAILABLE: \[\]/);
    assert.match(evidence, /"shownRowIndexes":\[0,1\]/);
    const draft = row => ({ tableBindings: [{ selection: {sourceTableOrdinal: 1, sourceRows: [0,row]} }] });
    assertVisibleSelections(draft(1), evidence, artifacts);
    const formula = { formulaBindings: [{formulaOrdinal: 2}] };
    assert.throws(() => assertVisibleSelections(formula, evidence, artifacts), /未展示的公式/);
    assertVisibleSelections(formula, evidence, artifacts, formula);
    assert.throws(() => assertVisibleSelections({ formulaBindings: [{marker:'[[FORMULA_2]]'}] },
        evidence, artifacts), /未展示的公式/);
    assert.throws(() => assertVisibleSelections(draft(1),
        evidence.replace('"shownRowIndexes":[0,1]', '"shownRowIndexes":[0,2]'), artifacts), /不一致/);
    assert.throws(() => assertVisibleSelections(draft(2), evidence, artifacts), /未展示/);
    assert.throws(() => assertVisibleSelections(draft(1), evidence.replace('10.1','10.2'), artifacts), /不一致/);
    assertVisibleSelections(draft(2), evidence, artifacts, draft(2));
});
test('revision preserves development-only condition across skipped chunk', () => {
    const text = Array.from({length:26}, (_,i) => i === 18 ? 'WER 10.1%. '.padStart(3750)
        : (i === 19 ? 'Only for development set.' : 'experiment WER 2.0 dataset').padEnd(3750)).join('');
    const seen = deep.buildTaskEvidenceContext(text,60000,undefined,'REVISION');
    assert.ok(seen.length <= 60000);
    assert.doesNotMatch(deep.buildTaskEvidenceContext(text,60000,undefined,'REVISION',true),
        /WER 10\.1%\. Only for development set\./);
    assert.match(seen,/WER 10\.1%\. Only for development set\./);
});

test('sealed matrix replay never sends the start of a ninth row as a whole table', {skip: !process.env.READER_LOCAL_MATRIX_FIXTURE}, () => {
    const fs = require('node:fs');
    const data = JSON.parse(fs.readFileSync(process.env.READER_LOCAL_MATRIX_FIXTURE, 'utf8'));
    const seen = deep.buildApiReaderArtifactEvidence(data.structuredArtifacts);
    assertVisibleSelections(null, seen, data.structuredArtifacts);
    const old = deep.buildApiReaderEvidenceContext('', 'abstract', data.structuredArtifacts,
        '', null, null, false, undefined, true);
    assert.doesNotMatch(old, /"shownRowIndexes"/);
    assert.match(old, /TABLE_2_SHAPE:/);
    assert.match(deep.buildApiReaderEvidenceContext('', 'abstract', data.structuredArtifacts), /"shownRowIndexes"/);
    for (const id of [2,4]) {
        const match = seen.match(new RegExp('TABLE_' + id + '_SHAPE: (.+)\\n(.+)'));
        assert.ok(match);
        const shape = JSON.parse(match[1]);
        assert.equal(shape.shownRows, JSON.parse(match[2]).length);
        assert.ok(shape.shownRows < shape.rows);
    }
});
test('reader selection distinguishes fresh policy, sealed evidence, and pre-policy records without upgrading them', () => {
    const { selectionVersion,VERSION } = require('../scripts/lib/reader-visible-evidence');
    const current = {status:'complete',readerProtocols:require('../scripts/lib/reader-stage-protocols').currentPipeline()};
    assert.equal(selectionVersion(current,true),VERSION);
    const saved = Object.freeze({...current,evidenceSha256:'a'.repeat(64)});
    assert.equal(selectionVersion(saved,true),'task-focused-v1');
    assert.equal(selectionVersion({...current,evidenceSelectionVersion:'task-focused-v1'},true),'task-focused-v1');
    assert.equal(selectionVersion({status:'complete'},true),'task-focused-v1');
    assert.equal(selectionVersion(null,false),VERSION);
    assert.throws(()=>selectionVersion({...current,evidenceSelectionVersion:'bogus'},true), /未登记/);
});

test('旧版真实成稿使用原始资源和表格截取方式可复现历史证据摘要', {
    skip: !process.env.READER_LOCAL_MATRIX_FIXTURE && '需要 2612.16135 封存源'
}, () => {
    const fs = require('node:fs'), path = require('node:path');
    const file = process.env.READER_LOCAL_MATRIX_FIXTURE;
    const {structuredArtifacts} = JSON.parse(fs.readFileSync(file, 'utf8'));
    const source = fs.readFileSync(path.join(path.dirname(file), 'source.txt'), 'utf8');
    const saved = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../data/current/deep-analysis-result.json'), 'utf8'));
    const paper = saved.papers.find(p => p.arxivId === '2612.16135v1');
    const stage = paper.analysisManifest.stages.apiReaderArticle;
    const resources = deep.replayVerifiedReaderResourceIdentity(paper.apiReaderResources, source);
    const natural = require('../scripts/lib/reader-resource-prose').enabled({}, stage);
    const api = require('../scripts/lib/reader-visible-evidence');
    const render = legacy => require('node:crypto').createHash('sha256')
        .update(deep.buildApiReaderEvidenceContext('',source,structuredArtifacts,paper.arxivId,
            null,resources,natural,undefined,legacy)).digest('hex');
    assert.equal(render(api.selectionVersion(stage,true) !== api.VERSION),stage.evidenceSha256);
    assert.notEqual(render(false),stage.evidenceSha256);
});

test('selection checks the compiled header even when moved or supplied by the renderer', () => {
    const grouped = { ordinal: 5, headerRows: [1], matrix: [
        ['', 'PartialSpoof', 'PartialSpoof', 'LlamaPS', 'LlamaPS'],
        ['Detector', 'EER', 'FAR', 'EER', 'FAR'],
        ['BAM', '0.53', '1.01', '19.67', '28.71'],
        ['Other', '1', '2', '3', '4']
    ] };
    const evidence = completeArtifactLines({ tables: [grouped], available: [5], figures: [],
        formulas: [], budget: 2000, describe: () => ({ header: 'TABLE_5', metadata: '', headerRows: [1] }) });
    const check = (sourceRows, sourceColumns) => assertVisibleSelections({ tableBindings: [
        { tableIndex: 1, selection: { sourceTableOrdinal: 5, sourceRows, sourceColumns } }
    ] }, evidence, { tables: [grouped] });
    for (const rows of [[2, 3], [2, 1, 3], [1, 2, 3]]) {
        assert.throws(() => check(rows, [0, 1, 2, 3, 4]), /上层分组/);
    }
    assertVisibleSelections({ tableBindings: [{ tableIndex: 1, completeTable: { sourceTableOrdinal: 5 } }] },
        evidence, { tables: [grouped] });
});

test('automatic header insertion must stay inside the visible rows', () => {
    const source = { ordinal: 1, headerRows: [2], matrix: [
        ['A', '10'], ['B', '12'], ['Method', 'WER']
    ] };
    const evidence = count => '[READER_ARTIFACTS] rows\nTABLE_1_SHAPE: '
        + JSON.stringify({ rows: 3, columns: 2, shownRows: count }) + '\n'
        + JSON.stringify(source.matrix.slice(0, count));
    const draft = { tableBindings: [{ tableIndex: 1, selection: {
        sourceTableOrdinal: 1, sourceRows: [0, 1], sourceColumns: [0, 1]
    } }] };
    assert.throws(() => assertVisibleSelections(draft, evidence(2), { tables: [source] }),
        { code: 'READER_TABLE_NOT_VISIBLE' });
    assertVisibleSelections(draft, evidence(3), { tables: [source] });
    assert.deepEqual(draft.tableBindings[0].selection.sourceRows, [0, 1]);
});

test('READER_TABLE_NOT_VISIBLE provides actionable repair guidance for unshown and truncated tables', () => {
    const sha = 'a'.repeat(64);
    const makeEligibleTable = (ordinal, matrix) => ({
        ordinal,
        headerRows: [0],
        matrix,
        recoveryStatus: 'complete',
        sourceDomSha256: sha
    });
    const truncatedMain = makeEligibleTable(1, [
        ['Method', 'WER (%)'],
        ['Base', '8.2'],
        ['Ours', '6.1'],
        ['Oracle', '4.0']
    ]);
    const fullEligible = makeEligibleTable(2, [
        ['Dataset', 'Hours'],
        ['Clean', '100']
    ]);
    const fullIneligible = {
        ordinal: 3,
        headerRows: [0],
        matrix: [['Model', 'Score'], ['A', '90']],
        recoveryStatus: 'partial',
        sourceDomSha256: sha
    };
    const otherTruncated = makeEligibleTable(4, [
        ['Task', 'F1'],
        ['T1', '0.80'],
        ['T2', '0.85']
    ]);
    const unshownTarget = makeEligibleTable(5, [
        ['Split', 'Count'],
        ['Train', '500']
    ]);
    const fullEligibleTwo = makeEligibleTable(6, [
        ['Metric', 'Value'],
        ['MOS', '4.3']
    ]);

    const allTables = [truncatedMain, fullEligible, fullIneligible, otherTruncated, unshownTarget, fullEligibleTwo];
    const shapeBlock = (t, shown) => `TABLE_${t.ordinal}_SHAPE: `
        + JSON.stringify({
            rows: t.matrix.length,
            columns: t.matrix[0].length,
            shownRows: shown,
            ...(shown < t.matrix.length ? { shownRowIndexes: Array.from({ length: shown }, (_, i) => i) } : {})
        }) + '\n' + JSON.stringify(t.matrix.slice(0, shown));
    const evidence = [
        '[READER_ARTIFACTS] 结构化原文图表与公式',
        shapeBlock(truncatedMain, 2),
        shapeBlock(fullEligible, 2),
        shapeBlock(fullIneligible, 2),
        shapeBlock(otherTruncated, 2),
        'TABLE_5_OMITTED: no-complete-rows-in-budget',
        shapeBlock(fullEligibleTwo, 2)
    ].join('\n');

    // Case 1: unshown table (!count)
    assert.throws(
        () => assertVisibleSelections(
            { tableBindings: [{ tableIndex: 1, completeTable: { sourceTableOrdinal: 5 } }] },
            evidence,
            { tables: allTables }
        ),
        err => {
            assert.equal(err.code, 'READER_TABLE_NOT_VISIBLE');
            assert.ok(err.message.startsWith('tableBindings[0] 引用了本轮未展示的原表行，sourceTableOrdinal=5'));
            assert.match(err.message, /本轮未展示该表/);
            assert.match(err.message, /完整展示的可选原表序号=\[2,6\]/);
            assert.match(err.message, /source_quotes/);
            return true;
        }
    );

    // Case 2a: truncated table with completeTable
    assert.throws(
        () => assertVisibleSelections(
            { tableBindings: [{ tableIndex: 1, completeTable: { sourceTableOrdinal: 1 } }] },
            evidence,
            { tables: allTables }
        ),
        err => {
            assert.equal(err.code, 'READER_TABLE_NOT_VISIBLE');
            assert.ok(err.message.startsWith('tableBindings[0] 引用了本轮未展示的原表行，sourceTableOrdinal=1'));
            assert.match(err.message, /本轮仅展示前 2\/4 行，合法行号为 0\.\.1/);
            assert.match(err.message, /不得使用 completeTable 或引用 >= 2 的行号/);
            assert.match(err.message, /完整展示的可选原表序号=\[2,6\]/);
            assert.match(err.message, /仅选用 0\.\.1 行/);
            return true;
        }
    );

    // Case 2b: truncated table with out-of-range sourceRows
    assert.throws(
        () => assertVisibleSelections(
            { tableBindings: [{ tableIndex: 1, selection: { sourceTableOrdinal: 1, sourceRows: [0, 1, 2] } }] },
            evidence,
            { tables: allTables }
        ),
        err => {
            assert.equal(err.code, 'READER_TABLE_NOT_VISIBLE');
            assert.ok(err.message.startsWith('tableBindings[0] 引用了本轮未展示的原表行，sourceTableOrdinal=1'));
            assert.match(err.message, /本轮仅展示前 2\/4 行，合法行号为 0\.\.1/);
            assert.match(err.message, /不得使用 completeTable 或引用 >= 2 的行号/);
            assert.match(err.message, /完整展示的可选原表序号=\[2,6\]/);
            return true;
        }
    );
});
