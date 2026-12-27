'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const migrate = require('../scripts/migrate-conference-process');

const error = { code: 'CONFERENCE_READER_REVIEW_MAINTENANCE_INTEGRITY',
    message: 'Text maintenance: new complete process required' };
const state = extra => ({ status: 'running', completionReceiptSha256: null,
    items: { a: { status: 'complete', ...extra } } });

test('coreSummaryCorrectionAdoption running/all-complete可normal finalize恢复，缺标记或异常态仍拒', () => {
    const core = state({ coreSummaryCorrectionAdoption: { newApiRequests: 0 } });
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, core, {}), true);
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, state({ reviewReanalysisAdoption: { newApiRequests: 0 } }), {}), true);
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, state({}), {}), false);
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, core, { postprocessOnly: true }), false);
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, { ...core, completionReceiptSha256: 'a'.repeat(64) }, {}), false);
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, { ...core, status: 'complete' }, {}), false);
    assert.equal(migrate.resumableMaintenanceAdoptionState(error, { ...core, items: { a: { status: 'pending', coreSummaryCorrectionAdoption: {} } } }, {}), false);
    assert.equal(migrate.resumableMaintenanceAdoptionState({ ...error, message: 'other' }, core, {}), false);
    const provenance = { ...error, message: 'Text maintenance: core summary operator descendant provenance' };
    assert.equal(migrate.resumableMaintenanceAdoptionState(provenance, core, {}), false);
    assert.equal(migrate.resumableMaintenanceAdoptionState(provenance, state({ reviewReanalysisAdoption: {} }), {}), true);
});
