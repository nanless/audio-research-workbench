'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {createTrace,stageFields} = require('../scripts/lib/reader-candidate-chain');
const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
test('normalization and rejection do not manufacture accepted requests', () => {
    const trace = createTrace(hash);
    const before = {body:'原稿'}, after = {body:'新稿'};
    const base = {requestEventId:'1',stage:'apiReaderRepair',contentAttempt:1,outputTextSha256:hash(before)};
    trace.response(base,[{path:'/body'}],before,'rejected','BAD_TYPE');
    trace.normalization(hash(before),after);
    const result = {candidateTrace:trace.snapshot(after)};
    const {candidateTrace:record} = stageFields(result,hash('article'),hash('plan'));
    assert.equal(record.events[0].disposition,'rejected');
    assert.equal(record.events[1].kind,'normalization');
    assert.equal(record.events[1].afterDraftSha256,record.candidateSha256);
    assert.doesNotMatch(JSON.stringify(record), /原稿|新稿/);
    trace.response(base,null,after,'accepted');
    assert.equal(record.events.length,2);
    assert.equal(trace.snapshot(after).events.length,3);
    assert.deepEqual(stageFields({},'a','b'),{});
});

test('封存成稿只缺序号合同时重新冷核，改动成稿不得恢复', {
    skip: process.env.READER_LOCAL_RECOVERY_REPLAY !== '1' && '需要本地封存稿、证明和用量账'
}, () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const deep = require('../scripts/deep-analyzer');
    const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
    for (const [root, ids] of [['archive/2026-12-09', ['2612.10774v1']], ['current', ['2612.14905v1','2612.16135v1']]]) {
        const papers = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../data', root,
            'deep-analysis-result.json'), 'utf8')).papers;
        for (const id of ids) {
            const paper = papers.find(p => p.arxivId === id);
            assert.ok(paper, id);
            const original = hash(paper);
            ordinal.validateCompletion(paper);
            const copy = structuredClone(paper);
            delete copy.analysisManifest.contracts.readerTargetOrdinalPatch;
            const tampered = structuredClone(copy);
            tampered.apiReaderArticle += '改动';
            const before = hash(tampered);
            assert.equal(deep.restoreDroppedReaderOrdinalContract(tampered, tampered.analysisManifest), false);
            assert.equal(hash(tampered), before);
            assert.equal(deep.restoreDroppedReaderOrdinalContract(copy, copy.analysisManifest), true);
            assert.ok(Number.isFinite(Date.parse(copy.analysisManifest.updatedAt)));
            const expected = structuredClone(paper);
            expected.analysisManifest.updatedAt = copy.analysisManifest.updatedAt;
            assert.ok(require('node:util').isDeepStrictEqual(copy, expected), id);
            ordinal.validateCompletion(copy);
            assert.equal(hash(paper), original);
        }
    }
});
