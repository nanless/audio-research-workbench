'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const maintenance = require('../scripts/lib/conference-reader-review-maintenance');

test('scoring恢复投影忽略tag catalog registrySha漂移但保留其它parsed字段', () => {
    const before = { summary: '摘要不变', sections: { a: 'b' }, tagValidation: { registrySha256: 'a'.repeat(64), valid: true, ids: ['tag-a'] } };
    const after = structuredClone(before);
    after.tagValidation.registrySha256 = 'b'.repeat(64);
    assert.deepEqual(maintenance.scoringRecoveryParsedProjection(before), maintenance.scoringRecoveryParsedProjection(after));
    const changedIds = structuredClone(after); changedIds.tagValidation.ids.push('tag-b');
    assert.notDeepEqual(maintenance.scoringRecoveryParsedProjection(before), maintenance.scoringRecoveryParsedProjection(changedIds));
    const invalid = structuredClone(after); invalid.tagValidation.valid = false;
    assert.notDeepEqual(maintenance.scoringRecoveryParsedProjection(before), maintenance.scoringRecoveryParsedProjection(invalid));
    const summary = structuredClone(after); summary.summary = '变了';
    assert.notDeepEqual(maintenance.scoringRecoveryParsedProjection(before), maintenance.scoringRecoveryParsedProjection(summary));
});
