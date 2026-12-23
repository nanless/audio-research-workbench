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
