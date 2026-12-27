'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const maintenance = require('../scripts/lib/conference-reader-review-maintenance');

const actual = { status: 'absent' };
const previous = { status: 'failed', executionId: 'exec-1', attempts: 0,
    failure: { retryable: false, systemic: false, message: 'Review continuation cannot alter scientific upstream' } };
const selected = { window: { windowId: 'w1' }, windowMember: { failedExecutionId: 'previous' }, executionId: 'exec-1' };

test('window成员pre-dispatch失败且child未创建可重新调度，已有child/状态变化仍拒', () => {
    assert.equal(maintenance.windowPreDispatchContinuationPending(actual, previous, selected), true);
    for (const change of [
        () => ({ actual: { status: 'partial' } }),
        () => ({ previous: { ...previous, executionId: 'other' } }),
        () => ({ previous: { ...previous, attempts: 1 } }),
        () => ({ previous: { ...previous, failure: { ...previous.failure, retryable: true } } }),
        () => ({ previous: { ...previous, failure: { ...previous.failure, systemic: true } } }),
        () => ({ previous: { ...previous, failure: { ...previous.failure, message: 'other' } } }),
        () => ({ selected: { ...selected, window: null } }),
        () => ({ selected: { ...selected, windowMember: null } }),
    ]) {
        const next = change();
        assert.equal(maintenance.windowPreDispatchContinuationPending(next.actual || actual, next.previous || previous, next.selected || selected), false);
    }
});
