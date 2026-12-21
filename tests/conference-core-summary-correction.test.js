'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../scripts/lib/conference-core-summary-correction');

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
