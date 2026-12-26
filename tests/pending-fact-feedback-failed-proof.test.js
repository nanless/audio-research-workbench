'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const pending = require('../scripts/lib/pending-fact-feedback');

function caseFor(status) {
    const oldProof = { contract: 'daily-bound-fact-review-v1', feedbackSha256: 'a'.repeat(64) };
    const paper = { analysisManifest: { stages: { coreSummaryRepair: { status, factReview: oldProof } } }, analysisStaleSnapshots: [] };
    return { paper, previous: { proof: oldProof }, feedback: { primaryFeedback: '源绑定修正说明' } };
}
test('failed or rejected prior probe may be superseded only by primary/scoring feedback', () => {
    for (const status of ['failed', 'contract_rejected', 'transient_failure']) {
        const x = caseFor(status);
        assert.equal(pending.supersedesStaleConsumedObligation(x.paper, x.previous, x.feedback), true);
        assert.equal(pending.supersedesStaleConsumedObligation(x.paper, x.previous, { readerFeedback: 'only reader' }), false);
    }
});
test('completed or active old proof still blocks supersession', () => {
    for (const status of ['complete', 'running', 'pending']) {
        const x = caseFor(status);
        assert.equal(pending.supersedesStaleConsumedObligation(x.paper, x.previous, x.feedback), false);
    }
});

test('pending proof bound only to a rejected checkpoint can be superseded by correctly re-bound primary/scoring feedback', () => {
    const crypto = require('node:crypto');
    const sha = text => crypto.createHash('sha256').update(text).digest('hex');
    const completed = 'completed parent with rejected sentence';
    const checkpoint = 'rejected checkpoint without sentence';
    const oldProof = { feedbackSha256: 'b'.repeat(64) };
    const paper = { analysis: completed, analysisCheckpoint: checkpoint,
        analysisManifest: { stages: { coreSummaryRepair: { status: 'contract_rejected', factReview: { feedbackSha256: 'a'.repeat(64) } } } }, analysisStaleSnapshots: [] };
    const previous = { proof: oldProof, feedback: { coreAnalysisSha256: sha(checkpoint) } };
    const good = { primaryFeedback: 'correct fact', coreAnalysisSha256: sha(completed) };
    assert.equal(pending.supersedesStaleConsumedObligation(paper, previous, good), true);
    assert.equal(pending.supersedesStaleConsumedObligation(paper, previous,
        { primaryFeedback: 'wrong', coreAnalysisSha256: sha(checkpoint) }), false);
    assert.equal(pending.supersedesStaleConsumedObligation(paper, previous, { coreAnalysisSha256: sha(completed) }), false);
});

test('never-consumed primary packet can be replaced by correctly bound strict core-only packet for executive abstract', () => {
    const crypto = require('node:crypto'); const sha = t => crypto.createHash('sha256').update(t).digest('hex');
    const completed = 'completed parent with rejected sentence';
    const paper = { analysis: completed, analysisCheckpoint: 'rejected checkpoint no claim', analysisManifest: { stages: {} }, analysisStaleSnapshots: [] };
    const oldProof = { feedbackSha256: 'c'.repeat(64) };
    const previous = { proof: oldProof, feedback: { primaryFeedback: 'primary scope', coreAnalysisSha256: sha(completed) } };
    assert.equal(pending.supersedesStaleConsumedObligation(paper, previous, { coreFeedback: 'core scope', coreAnalysisSha256: sha(completed) }), true);
    assert.equal(pending.supersedesStaleConsumedObligation(paper, previous, { coreFeedback: 'wrong', coreAnalysisSha256: sha('other') }), false);
    assert.equal(pending.supersedesStaleConsumedObligation(paper, previous, { primaryFeedback: 'still wrong scope', coreAnalysisSha256: sha(completed) }), false);
});

test('only a registered orphan disposition head may be reconciled to the current pending proof', () => {
    const proof = { feedbackSha256: 'd'.repeat(64) };
    assert.equal(pending.orphanRegisteredDisposition({ kind: 'registered', feedbackSha256: 'e'.repeat(64) }, proof), true);
    assert.equal(pending.orphanRegisteredDisposition({ kind: 'registered', feedbackSha256: proof.feedbackSha256 }, proof), false);
    assert.equal(pending.orphanRegisteredDisposition({ kind: 'verified', feedbackSha256: 'e'.repeat(64) }, proof), false);
    assert.equal(pending.orphanRegisteredDisposition(null, proof), false);
});
