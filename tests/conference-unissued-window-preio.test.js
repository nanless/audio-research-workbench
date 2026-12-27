'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const maintenance = require('../scripts/lib/conference-reader-review-maintenance');
const codec = require('../scripts/lib/protocol-codec');
const base = { category: 'run', code: 'CONFERENCE_READER_REVIEW_MAINTENANCE_INTEGRITY',
    message: 'Text maintenance: scoring admission requires original member or its exact ordinary window-null projection',
    systemic: true, retryable: false, at: '2026-12-27T04:14:41.000Z' };
const revision = { ...codec.recordHeader('conference-reader-recovery-window', 'conference-reader-recovery-window'),
    mode: 'scoring-and-reader', maxAttempts: 3, readerReviewMaintenance: { window: { windowId: 'w1' } },
    readerReviewUnissuedResourceScoring: { contract: 'binding' } };
const loaded = { analysis: { status: 'partial', readerRevisionProgress: { attempts: 1, failures: [base] } },
    revision, resourcePreflight: {} };

test('window pre-I/O评分入院失败原文可作为唯一pre-request恢复依据', () => {
    assert.equal(maintenance.isUnissuedPreIoFailure(base), true);
    assert.equal(maintenance.unissuedScoringPreRequestCandidate(loaded), true);
    const standard = { ...base, message: 'Text maintenance: unissued scoring admission differs from actual source/parent/feedback receipt' };
    assert.equal(maintenance.isUnissuedPreIoFailure(standard), true);
    const other = { ...base, message: 'other failure' };
    assert.equal(maintenance.isUnissuedPreIoFailure(other), false);
    assert.equal(maintenance.unissuedScoringPreRequestCandidate({ ...loaded, analysis: { ...loaded.analysis,
        readerRevisionProgress: { attempts: 1, failures: [other] } } }), false);
    assert.equal(maintenance.unissuedScoringPreRequestCandidate({ ...loaded, analysis: { ...loaded.analysis,
        readerRevisionProgress: { attempts: 1, failures: [base], scoringCheckpoint: {} } } }), false);
    const ordinaryMissingBinding = { ...loaded, revision: { ...revision, contract: 'conference-reader-source-revision',
        readerReviewMaintenance: { window: null }, readerReviewUnissuedResourceScoring: undefined } };
    assert.equal(maintenance.unissuedScoringPreRequestCandidate(ordinaryMissingBinding), false);
    assert.equal(maintenance.unissuedScoringPreRequestCandidate({ ...loaded, analysis: { ...loaded.analysis,
        readerRevisionProgress: { attempts: 1, failures: [base, base] } } }), false);
});
