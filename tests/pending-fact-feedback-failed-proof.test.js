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
