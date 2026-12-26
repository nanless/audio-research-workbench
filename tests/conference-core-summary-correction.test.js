'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('../scripts/lib/conference-core-summary-correction');
const apply = require('../scripts/lib/conference-core-summary-correction-apply');
const operator = require('../scripts/lib/conference-reader-operator-correction');

const source = 'Abstract. The best configuration achieved sensitivity of 0.72 and specificity of 0.81. The ratio is 4.02 for all 58 ears.';
const quoteA = 'sensitivity of 0.72 and specificity of 0.81';
const quoteB = 'ratio is 4.02 for all 58 ears';
function evidence(text) {
    const start = source.indexOf(text);
    return { startUtf16: start, endUtf16: start + text.length, quote: text };
}
function manifest(overrides = {}) {
    return { contract: core.MANIFEST_CONTRACT, version: 1,
        processId: '11111111-1111-4111-a811-111111111111', conferenceId: 'eusipco-2026',
        stateFileSha256: 'a'.repeat(64), stateSha256: 'b'.repeat(64),
        createdAt: '2026-12-22T07:00:00.000+08:00', instruction: '按已封存原文修正摘要错误',
        records: [{ paperId: 'conference:eusipco:2026:conference-paper-id:0000001',
            parentExecutionId: '22222222-2222-4222-a822-222222222222',
            childExecutionId: '33333333-3333-4333-a833-333333333333',
            parentAnalysisFileSha256: 'c'.repeat(64), parentRunFileSha256: 'd'.repeat(64),
            parentSourceFileSha256: 'e'.repeat(64), beforeSummarySha256: 'f'.repeat(64),
            afterSummarySha256: '1'.repeat(64), appliedAt: '2026-12-22T07:00:00.000+08:00',
            edits: [{ before: '旧句。', after: '新句。', reason: '原文数值不符', evidence: [evidence(quoteA)] }] }],
        ...overrides };
}

test('受控核心修正：逐句替换仅命中唯一原句并可多条顺序应用', () => {
    const before = '第一句正确。第二句旧值 0.69。第三句旧值 1.0。';
    const edits = [
        { before: '旧值 0.69', after: '旧值 0.72', reason: '原文灵敏度 0.72', evidence: [evidence(quoteA)] },
        { before: '旧值 1.0', after: '旧值 4.02', reason: '原文比值 4.02', evidence: [evidence(quoteB)] }
    ];
    const after = core.applyCoreEdits(before, edits);
    assert.equal(after, '第一句正确。第二句旧值 0.72。第三句旧值 4.02。');
    assert.equal(core.reverseEdits(after, edits), before);
});

test('受控核心修正反例：原句缺失、重复、未变化、空替换、证据不符或非枚举字段均拒绝', () => {
    const base = { before: '旧值 0.69', after: '旧值 0.72', reason: '原文值', evidence: [evidence(quoteA)] };
    assert.throws(() => core.applyCoreEdits('完全没有该句。', [base]), /出现 0 次/);
    assert.throws(() => core.applyCoreEdits('旧值 0.69 与旧值 0.69。', [base]), /出现 2 次/);
    assert.throws(() => core.applyCoreEdits('旧值 0.69。', [{ ...base, after: base.before }]), /没有变化/);
    assert.throws(() => core.applyCoreEdits('旧值 0.69。', [{ ...base, after: ' ' }]), /替换前后/);
    assert.throws(() => core.applyCoreEdits('旧值 0.69。', [{ ...base, extra: 'x' }]), /字段不合法/);
    assert.throws(() => core.applyCoreEdits('旧值 0.69。', []), /1–8/);
    // Evidence text that does not match the sealed source offsets is rejected.
    const wrong = { ...base, evidence: [{ startUtf16: 0, endUtf16: 5, quote: 'wrong' }] };
    assert.throws(() => core.validateEvidence(wrong.evidence, source, 'edit'), /封闭?全文|原字节|封存全文/);
    // Forged offsets with a quote present elsewhere in source but not at the offset.
    const forged = { ...base, evidence: [evidence(quoteA), { startUtf16: 0, endUtf16: quoteB.length, quote: quoteB }] };
    assert.throws(() => core.validateEvidence(forged.evidence, source, 'edit'), /封存全文在该/);
});

test('清单合同：合法清单接受；重复论文、错版本、非 UUID、缺字段或证据长度不符均拒绝', () => {
    const ok = manifest();
    assert.equal(core.validateManifest(ok, '9'.repeat(64)), ok);
    assert.throws(() => core.validateManifest({ ...ok, version: 2 }, '9'.repeat(64)), /合同或版本/);
    assert.throws(() => core.validateManifest({ ...ok, records: [ok.records[0], ok.records[0]] }, '9'.repeat(64)), /论文重复/);
    assert.throws(() => core.validateManifest({ ...ok, processId: 'not-a-uuid' }, '9'.repeat(64)), /身份/);
    assert.throws(() => core.validateManifest({ ...ok, records: [{ ...ok.records[0], childExecutionId: ok.records[0].parentExecutionId }] }, '9'.repeat(64)), /父\/子/);
    assert.throws(() => core.validateManifest({ ...ok, extra: true }, '9'.repeat(64)), /字段不合法/);
    assert.throws(() => core.validateManifest({ ...ok, records: [] }, '9'.repeat(64)), /1–15/);
});

test('受控核心阶段不被当作人工 Reader 子稿；真实 operator Reader/其它 operator 阶段仍要求真实凭证', () => {
    const base = { id: 'conference:eusipco:2026:conference-paper-id:0000001', source: 'conference' };
    const local = { status: 'complete', executionKind: 'operator', model: 'operator-local',
        protocol: 'local_operator', newApiRequests: 0,
        conferenceCoreSummaryCorrection: { contract: 'conference-core-summary-correction-v1' } };
    assert.equal(operator.withSavedPaper({ ...base, analysisManifest: { stages: { coreSummaryRepair: local } } },
        () => 'ordinary-callback'), 'ordinary-callback');
    // Same operator-local core stage without our sealed-source marker is NOT exempt.
    const unmarked = { ...local };
    delete unmarked.conferenceCoreSummaryCorrection;
    assert.throws(() => operator.withSavedPaper({ ...base, analysisManifest: { stages: { coreSummaryRepair: unmarked } } },
        () => true), /人工标记缺少真实会议凭证/);
    // An actual operator Reader child stage still demands the registered receipt.
    assert.throws(() => operator.withSavedPaper({ ...base,
        analysisManifest: { stages: { apiReaderArticle: { status: 'complete', executionKind: 'operator',
            model: 'operator-local', protocol: 'local_operator' } } } }, () => true), /人工标记缺少真实会议凭证/);
    // An operator-marked non-core stage alongside our core marker still demands it.
    assert.throws(() => operator.withSavedPaper({ ...base,
        analysisManifest: { stages: { coreSummaryRepair: local, scoringAudit: { executionKind: 'operator' } } } },
        () => true), /人工标记缺少真实会议凭证/);
});

test('受控核心子执行逐图复制 reader-assets 精确字节并只重绑 cachePath；篡改路径/SHA/已有不同字节均拒绝', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-figure-carry-'));
    const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
    try {
        const parentDir = path.join(tmp, 'parent');
        const parentAssets = path.join(parentDir, 'reader-assets');
        fs.mkdirSync(parentAssets, { recursive: true, mode: 0o700 });
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]);
        const filename = 'figure-1-' + 'a'.repeat(16) + '.png';
        fs.writeFileSync(path.join(parentAssets, filename), bytes, { mode: 0o600 });
        const makeFigure = () => ({ assetFilename: filename, cachePath: path.join(parentAssets, filename),
            assetSha256: sha256(bytes), assetBytes: bytes.length, url: 'https://example.invalid/fig.png' });
        const childDir = path.join(tmp, 'child');
        const figure = makeFigure();
        apply.carryReaderFigureAssets({ parentDirectory: parentDir, childDirectory: childDir,
            figures: [figure], sha256 });
        const copied = path.join(childDir, 'reader-assets', filename);
        assert.equal(figure.cachePath, copied);
        assert.equal(figure.assetSha256, sha256(bytes));
        assert.deepEqual(fs.readFileSync(copied), bytes);
        assert.deepEqual(fs.readFileSync(path.join(parentAssets, filename)), bytes);
        // Negative: any byte/SHA/size mismatch rejects before copying.
        fs.rmSync(childDir, { recursive: true, force: true });
        for (const mutate of [f => { f.assetSha256 = '0'.repeat(64); }, f => { f.assetBytes += 1; },
            f => { f.cachePath = path.join(parentDir, 'other', filename); }]) {
            const bad = makeFigure(); mutate(bad);
            assert.throws(() => apply.carryReaderFigureAssets({ parentDirectory: parentDir,
                childDirectory: childDir, figures: [bad], sha256 }), /缓存路径不合法|缓存字节与记录不符/);
            assert.equal(fs.existsSync(path.join(childDir, 'reader-assets', filename)), false);
        }
        // Negative: a pre-existing different file at the target is never overwritten.
        fs.mkdirSync(path.join(childDir, 'reader-assets'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(childDir, 'reader-assets', filename), Buffer.from('different'), { mode: 0o600 });
        assert.throws(() => apply.carryReaderFigureAssets({ parentDirectory: parentDir,
            childDirectory: childDir, figures: [makeFigure()], sha256 }), /已存在且字节不同/);
        assert.deepEqual(fs.readFileSync(path.join(childDir, 'reader-assets', filename)), Buffer.from('different'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('受控核心子稿采纳：新写入的 coreSummaryCorrectionAdoption 不被后继清理删掉，旧绑定先完整移入 previousBindings', () => {
    const source = fs.readFileSync(path.join(__dirname, '../scripts/lib/conference-core-summary-correction-apply.js'), 'utf8');
    // The adoption item writes the new operator provenance together with all
    // previous Reader/reanalysis/core bindings that must remain replayable.
    assert.match(source, /coreSummaryCorrectionAdoption: \{ manifestFile: storedPath/);
    assert.match(source, /previousBindings,\s*\n\s*newApiRequests: 0/);
    assert.match(source, /for \(const key of \['textMaintenanceAdoption', 'reviewReanalysisAdoption',\s*\n\s*'sourceResourceCorrectionAdoption', 'readerRevision', 'coreSummaryCorrectionAdoption'\]\)/);
    // The post-construction cleanup may clear old live markers, but must never
    // delete the newly written coreSummaryCorrectionAdoption itself.
    const start = source.indexOf('for (const key of [\'readerRevision\', \'textMaintenanceAdoption\', \'reviewReanalysisAdoption\',');
    assert.ok(start > source.indexOf('coreSummaryCorrectionAdoption: { manifestFile: storedPath'));
    const end = source.indexOf('delete item[key]', start);
    assert.ok(end > start);
    const cleanup = source.slice(start, end);
    assert.ok(!cleanup.includes("'coreSummaryCorrectionAdoption'"));
    // Previous core bindings survive verbatim in the new adoption record.
    assert.ok(source.indexOf("'coreSummaryCorrectionAdoption']") > source.indexOf('for (const key of [\'textMaintenanceAdoption\''));
});

test('受控核心修正：保护的非 summary 字段忽略 tag catalog registrySha 但不忽略标签结果', () => {
    const before = { summary: '旧', sections: { a: 'b' },
        tagValidation: { registrySha256: 'a'.repeat(64), valid: true, primaryTaskId: 'task-a', ids: ['x'] } };
    const newCatalog = structuredClone(before);
    newCatalog.summary = '新';
    newCatalog.tagValidation.registrySha256 = 'b'.repeat(64);
    assert.equal(core.stableSha256(core.protectedParsedForCoreCorrection(before)),
        core.stableSha256(core.protectedParsedForCoreCorrection(newCatalog)));
    const changedIds = structuredClone(newCatalog);
    changedIds.tagValidation.primaryTaskId = 'task-b';
    assert.notEqual(core.stableSha256(core.protectedParsedForCoreCorrection(before)),
        core.stableSha256(core.protectedParsedForCoreCorrection(changedIds)));
    const invalid = structuredClone(newCatalog);
    invalid.tagValidation.valid = false;
    assert.notEqual(core.stableSha256(core.protectedParsedForCoreCorrection(before)),
        core.stableSha256(core.protectedParsedForCoreCorrection(invalid)));
});
