'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validLegacyApiAnalysisPaper } = require('./valid-analysis-fixture');
const engine = require('../scripts/analysis-engine');
const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
const { validateCurrentDataFiles } = require('../scripts/validate-data-files');

const paper = () => validLegacyApiAnalysisPaper('2612.14337v1');
const secret = 'private-content-forbidden';
const summary = engine.getReadOnlyValidationAnalysisRunSummary;

test('同一次 Reader 拒绝提供诊断，旧稿成功不留下拒绝原因', t => {
    const failure = t.mock.fn();
    const p = paper();
    assert.deepEqual(summary([p], failure), { success: 1, remaining: 0, status: 'complete' });
    assert.equal(failure.mock.callCount(), 0);
    const check = t.mock.method(ordinal, 'validateCompletion', () => {
        throw Object.assign(new Error(secret), { code: 'ETIMEDOUT' });
    });
    const result = summary([p], failure);
    assert.equal(check.mock.callCount(), 1);
    assert.deepEqual(result, { success: 0, remaining: 1, status: 'failed' });
    assert.equal(failure.mock.callCount(), 1);
    assert.deepEqual(failure.mock.calls[0].arguments, ['reader_target_ordinal', 'ETIMEDOUT']);
    assert.deepEqual(summary([p]), result);
});

test('批次错误保留首次检查和编号，不回显未知异常码、消息或原文', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validation-reason-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const deepAnalysisResult = path.join(root, 'deep-analysis-result.json');
    const p = paper();
    fs.writeFileSync(deepAnalysisResult, JSON.stringify({
        status: 'complete', stats: { remainingFailed: 0, totalAfterMerge: 1 }, papers: [p]
    }));
    const original = ordinal.validateCompletion;
    let calls = 0;
    t.mock.method(ordinal, 'validateCompletion', (...args) => {
        if (++calls === 1) throw Object.assign(new Error(secret), { code: 'SENSITIVE_CUSTOM_CODE' });
        return original(...args);
    });
    const report = validateCurrentDataFiles({ deepAnalysisResult }).join('\n');
    assert.match(report, /2612\.14337 校验未通过，检查项 reader_target_ordinal/);
    assert.match(report, /status \(complete\).*\(failed\)/);
    assert.match(report, /remainingFailed \(0\).*\(1\)/);
    assert.equal(report.split('reader_target_ordinal').length, 2);
    assert.doesNotMatch(report, /private-content-forbidden|SENSITIVE_CUSTOM_CODE|这是已经通过旧/);
});

test('证据重放异常不读取动态属性，结果仍为失败', t => {
    const api = require('../scripts/lib/reader-dom-span-projection');
    const thrown = new Error(secret);
    let reads = 0;
    Object.defineProperty(thrown, 'code', { get() { reads++; throw new Error(secret); } });
    t.mock.method(api, 'withSavedPaper', () => { throw thrown; });
    const failure = t.mock.fn();
    assert.equal(summary([paper()], failure).success, 0);
    assert.equal(reads, 0);
    assert.deepEqual(failure.mock.calls[0].arguments, ['saved_evidence_replay', undefined]);
});

test('批次计数单独不一致时，只输出失败项，未知编号回退到索引', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validation-count-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const deepAnalysisResult = path.join(root, 'deep-analysis-result.json');
    const data = { status: 'partial_failed', stats: { remainingFailed: 0, totalAfterMerge: 2 },
        papers: [paper(), { arxivId: secret, analysis: '' }] };
    fs.writeFileSync(deepAnalysisResult, JSON.stringify(data));
    const issues = validateCurrentDataFiles({ deepAnalysisResult });
    const output = issues.find(line => line.includes('remainingFailed'));
    assert.match(output, /papers\[1\] 校验未通过，检查项 analysis_body/);
    assert.doesNotMatch(output, /private-content-forbidden|2612\.14337/);
    data.stats.remainingFailed = 1;
    fs.writeFileSync(deepAnalysisResult, JSON.stringify(data));
    assert.ok(!validateCurrentDataFiles({ deepAnalysisResult }).some(line => line.includes('检查项 analysis_body')));
});
