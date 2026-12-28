'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const maintenance = require('../scripts/lib/conference-reader-review-maintenance');

const members = [{ paperId: 'p1' }, { paperId: 'p2' }];
const terminal = { members: {
    p1: { status: 'failed', failure: { retryable: false, systemic: false } },
    p2: { status: 'failed', failure: { retryable: false, systemic: false } }
} };

test('失败Reader维护收口仅接受全部成员终态非重试非系统性失败', () => {
    assert.equal(maintenance.terminalFailedMaintenanceProgress(terminal, members), true);
    const retryable = structuredClone(terminal); retryable.members.p1.failure.retryable = true;
    assert.equal(maintenance.terminalFailedMaintenanceProgress(retryable, members), false);
    const systemic = structuredClone(terminal); systemic.members.p2.failure.systemic = true;
    assert.equal(maintenance.terminalFailedMaintenanceProgress(systemic, members), false);
    const completed = structuredClone(terminal); completed.members.p2.status = 'complete';
    assert.equal(maintenance.terminalFailedMaintenanceProgress(completed, members), false);
    assert.equal(maintenance.terminalFailedMaintenanceProgress({ members: { p1: terminal.members.p1 } }, members), false);
    assert.equal(maintenance.terminalFailedMaintenanceProgress(terminal, []), false);
});
