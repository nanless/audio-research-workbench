'use strict';
// 普通序号补丁与 reader-repair 共用既有节点容器。/tableBindings 整表数组
// 本来可由 reader-repair.nodeAt/applyReaderPatch 合法替换（无 atomicOperation
// 门槛），但 2026-12-17 日更刷新中被序号协议误拒，导致普通检查点恢复在发送
// 模型请求前失败。这里固定：/tableBindings 可通过，任意路径和缺失节点仍拒绝。
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const repair = require('../scripts/lib/reader-repair');
const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
const header = ordinal.requestHeader();
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function sampleDraft() {
    return {
        version: 3,
        readerTitle: '标题',
        oneSentenceThesis: '论点',
        sections: [{ heading: '方法', kind: 'method', body: '正文段落。' }],
        conceptBridges: [],
        figurePlacements: [],
        tableBindings: [{
            tableIndex: 1, sourceType: 'source_quotes', sourceTableOrdinal: null,
            cellBindings: [], sourceQuotes: ['原文连续引文覆盖数值与单位。']
        }],
        formulaBindings: [],
        implementationSpecs: {}
    };
}

function requestFor(draft, target) {
    const targets = [{ targetOrdinal: 1, path: target.path,
        oldSha256: repair.hashDraft(target.value),
        valueType: Array.isArray(target.value) ? 'array' : target.value === null ? 'null' : typeof target.value }];
    const request = { ...header, templateSha256: ordinal.TEMPLATE_SHA,
        requestSalt: 'a'.repeat(32), identitySha256: sha('synthetic identity'),
        candidateEnvelopeSha256: sha('synthetic candidate'), draftSha256: repair.hashDraft(draft), targets };
    request.requestToken = sha(JSON.stringify({ domain: header, requestSalt: request.requestSalt,
        identitySha256: request.identitySha256, candidateEnvelopeSha256: request.candidateEnvelopeSha256,
        draftSha256: request.draftSha256, orderedTargetsSha256: repair.hashDraft(targets) })).slice(0, 16);
    return request;
}

function ackFor(request, value) {
    return JSON.stringify({ ...header, requestToken: request.requestToken,
        replacements: [{ targetOrdinal: 1, value }] });
}

test('/tableBindings 整表替换真正修改目标数组，其他节点保持不变', () => {
    const draft = sampleDraft();
    const replacement = structuredClone(draft.tableBindings);
    replacement[0].sourceQuotes = ['整表替换后的原文连续引文。'];
    replacement.push({ tableIndex: 2, sourceType: 'source_quotes', sourceTableOrdinal: null,
        cellBindings: [], sourceQuotes: ['第二张表的原文连续引文。'] });
    const request = requestFor(draft, { path: '/tableBindings', value: draft.tableBindings });
    const compiled = ordinal.compileReaderTargetOrdinalPatch(draft, request, ackFor(request, replacement));
    assert.deepEqual(compiled.after.tableBindings, replacement);
    assert.deepEqual(compiled.after.sections, draft.sections);
    assert.deepEqual(compiled.after.formulaBindings, draft.formulaBindings);
    assert.deepEqual(compiled.after.figurePlacements, draft.figurePlacements);
    assert.deepEqual(compiled.after.conceptBridges, draft.conceptBridges);
});

test('任意路径、未获准子字段和不存在节点仍拒绝，不因整数组放行而放宽', () => {
    const draft = sampleDraft();
    for (const [pointer, pattern] of [
        ['/selection', /not an ordinary existing node/],
        ['/tableBindings/0/sourceQuotes', /not an ordinary existing node/],
        ['/notANode', /not an ordinary existing node/],
        ['/tableBindings/99', /node does not exist/]
    ]) {
        const request = requestFor(draft, { path: pointer, value: null });
        assert.throws(() => ordinal.compileReaderTargetOrdinalPatch(draft, request, ackFor(request, null)), pattern);
    }
});

test('缺失根数组仍按不存在节点拒绝', () => {
    const draft = sampleDraft();
    delete draft.tableBindings;
    const request = requestFor(draft, { path: '/tableBindings', value: null });
    assert.throws(() => ordinal.compileReaderTargetOrdinalPatch(draft, request, ackFor(request, [])),
        /node does not exist/);
});
