'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const assert = require('node:assert/strict');
const test = require('node:test');
const signed = require('../scripts/lib/daily-reader-signed-correction');
const codec = require('../scripts/lib/protocol-codec');
const { hashDraft } = require('../scripts/lib/reader-repair');
const { sha } = require('../scripts/lib/daily-fact-review');
const from = 'Exp2 除 40 初始化', to = 'Exp2 / 40 检查点初始化';
function sample() {
    const text = 'The default Exp4c recipe initializes both from our Exp2 / 40 checkpoint.';
    const source = { text, freshSourceDescriptor: { sourceSha256: sha(text) }, structuredArtifacts: { tables: [] } };
    const sourceFiles = { 'source.txt': sha(text) };
    const body = '先复核。默认 Exp4c 配方自 ' + from + '。';
    const original = { version: 3, sections: [{ body }], conceptBridges: [], formulaBindings: [],
        figurePlacements: [], tableBindings: [], implementationSpecs: {
            keyHyperparams: '秩 128，Exp4c 自 ' + from + '，保持历史噪声。', computeHardware: '八卡' } };
    const feedback = { readerFeedback: '保留原检查点名称。', coreFeedback: '', rejectedReaderClaims: [from],
        rejectedCoreClaims: [], sourceFiles, sourceQuotes: [text] };
    const draft = structuredClone(original);
    draft.sections[0].body = body.replace(from, to);
    draft.implementationSpecs.keyHyperparams = draft.implementationSpecs.keyHyperparams.replace(from, to);
    const rangeCorrections = [['/sections/0/body', body], ['/implementationSpecs', original.implementationSpecs]]
        .map(([path, value]) => {
            const start = (value.keyHyperparams || value).indexOf(from);
            return { path, oldSha256: hashDraft(value),
                edits: [{ start, end: start + from.length, claimStart: start, claimIndex: 0, from, to }] };
        });
    const record = { ...codec.recordHeader(signed.FACT_CONTRACT, signed.FACT_CONTRACT),
        parentPaper: { apiReaderArticle: body, apiReaderPlan: { implementationSpecs: structuredClone(original.implementationSpecs) } },
        sourceDescriptor: structuredClone(source.freshSourceDescriptor), sourceFiles: structuredClone(sourceFiles),
        rangeCorrections, draft, patch: { ...codec.recordHeader(codec.contract('reader-node-patch'), 'reader-node-patch'),
            draftSha256: hashDraft(original), replacements: rangeCorrections.map(({ path, oldSha256 }, i) => ({
                path, oldSha256, value: structuredClone(i ? draft.implementationSpecs : draft.sections[0].body)
            })) } };
    return { original, record, feedback, source };
}
const run = x => signed.applyBoundedFactPatch(x.original, x.record, x.feedback, x.source);
test('正文与既有参数只同步恢复原文逐字证实的检查点名称，原稿不动', () => {
    const x = sample(), saved = structuredClone(x);
    assert.deepEqual(run(x), x.record.draft);
    assert.deepEqual(x, saved);
});
test('检查点更正不能改别的字段、换名、跨原稿或借用另一份证据', () => {
    for (const change of [
        x => x.record.rangeCorrections.shift(),
        x => x.record.rangeCorrections[1].path += '/keyHyperparams',
        x => x.record.rangeCorrections[1].oldSha256 = '0'.repeat(64),
        x => x.record.patch.replacements[1].oldSha256 = '0'.repeat(64),
        x => x.record.rangeCorrections[1].edits[0].start++,
        x => x.record.rangeCorrections[0].edits[0].claimIndex++,
        x => x.record.rangeCorrections[0].edits[0].rawClaim = from,
        x => x.record.rangeCorrections[1].edits[0].to = 'Exp2 / 80 检查点初始化',
        x => x.record.rangeCorrections.forEach(r => r.edits[0].to = 'Exp2 第 40 步初始化'),
        x => x.record.parentPaper.apiReaderPlan.implementationSpecs.keyHyperparams += '相同',
        x => x.record.parentPaper.apiReaderArticle += from,
        x => x.record.parentPaper.apiReaderArticle = '另一场景' + from,
        x => x.record.sourceDescriptor.sourceSha256 = 'a'.repeat(64),
        x => x.record.sourceFiles['source.txt'] = '0'.repeat(64),
        x => x.feedback.sourceQuotes = ['Exp2 / 40'],
        x => x.feedback.sourceFiles['source.txt'] = '0'.repeat(64),
        x => x.feedback.coreFeedback = '顺带修改摘要',
        x => x.feedback.rejectedReaderClaims.push('额外'),
        x => x.source.text += '其余来源已变',
        x => {
            x.feedback.sourceQuotes[0] = x.source.text = x.source.text.replace('Exp4c', 'Exp5');
            x.record.sourceFiles['source.txt'] = x.feedback.sourceFiles['source.txt'] = sha(x.source.text);
        },
        x => {
            x.record.patch.replacements[1].value.computeHardware = '两卡';
            x.record.draft.implementationSpecs.computeHardware = '两卡';
        },
        x => {
            x.record.patch.replacements[1].value.keyHyperparams += '新值';
            x.record.draft.implementationSpecs.keyHyperparams += '新值';
        }
    ]) {
        const x = sample();
        change(x);
        assert.throws(() => run(x), undefined, String(change));
    }
});
