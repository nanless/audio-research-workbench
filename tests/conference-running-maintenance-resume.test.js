'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const processApi = require('../scripts/lib/conference-process.js');
const codec = require('../scripts/lib/protocol-codec.js');
const utils = require('../scripts/utils.js');
const { resumableInterruptedMigrationState } = require('../scripts/migrate-conference-process.js');

const OLD_IMPL = 'a'.repeat(64);
const STATE_IMPL = 'b'.repeat(64);
const CURRENT_IMPL = 'c'.repeat(64);
const H = value => processApi.stableHash(value);

function executionIdentity() {
    const analysisConfig = Object.fromEntries(processApi.DEEP_EXECUTION_LIMIT_FIELDS
        .map(field => [field, /Temperature$/.test(field) ? 0.1 : 1000]));
    return processApi.deepExecutionConfigIdentity({
        env: {
            PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
            PAPER_ANALYZER_ENDPOINT: 'https://opencode.ai/zen/go/v1',
            PD_OPENAI_RESPONSES_REASONING_EFFORT: 'low',
            PD_OPENAI_RESPONSES_STREAM: '1'
        },
        analysisConfig,
        secondaryModelConfig: {},
        utilsApi: utils
    });
}

function sealState(state) {
    const body = { ...state };
    delete body.stateSha256;
    state.stateSha256 = processApi.stableHash(body);
    return state;
}

function setup(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conference-running-resume-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const header = codec.recordHeader('conference-process', 'conference-process');
    const authority = {
        conferenceId: 'synthetic-conference',
        tagCatalogVersion: 'paper-tag-catalog-v2',
        tagCatalogSha256: H('tag catalog'),
        implementationSha256: STATE_IMPL,
        deepExecutionConfig: executionIdentity()
    };
    const processId = processApi.deterministicUuid(
        processApi.stableHash({ ...authority, implementationSha256: OLD_IMPL }),
        processApi.processIdentityDomain(header));
    const paperIds = ['paper-a', 'paper-b'];
    const items = Object.fromEntries(paperIds.map(id => [id, {
        paperId: id,
        sourceIdentity: id,
        analysisRunId: processApi.deterministicUuid(processId, id, 'analysis'),
        status: 'complete',
        sourceProof: { textSha256: H(['source', id]) },
        analysisProof: { analysisSha256: H(['analysis', id]) },
        pageProof: { contentSha256: H(['page', id]) },
        attempts: 0,
        updatedAt: '2026-12-18T00:00:00.000Z'
    }]));
    const state = sealState({
        ...header,
        processId,
        authority,
        status: 'running',
        completionReceiptSha256: null,
        aggregate: null,
        sourceImplementationSha256: OLD_IMPL,
        items
    });
    const writeRecord = overrides => {
        const body = {
            ...codec.recordHeader('conference-process-implementation-migration',
                'conference-process-implementation-migration'),
            processId,
            conferenceId: authority.conferenceId,
            fromImplementationSha256: OLD_IMPL,
            toImplementationSha256: STATE_IMPL,
            previousStateSha256: 'f'.repeat(64),
            migratedStateSha256: state.stateSha256,
            reusedCompletePaperIds: [...paperIds].sort(),
            createdAt: '2026-12-18T00:00:00.000Z',
            ...overrides
        };
        const record = { ...body, receiptSha256: processApi.stableHash(body) };
        fs.writeFileSync(path.join(directory, `implementation-migration-${STATE_IMPL.slice(0, 12)}.json`),
            JSON.stringify(record, null, 2), { mode: 0o600 });
        return record;
    };
    writeRecord();
    return { directory, state, writeRecord, paperIds };
}

test('resumableInterruptedMigrationState accepts only a verified interrupted migration running state', t => {
    const h = setup(t);
    assert.equal(resumableInterruptedMigrationState(h.state, h.directory, CURRENT_IMPL), true);

    // Same implementation is not a migration resume.
    assert.equal(resumableInterruptedMigrationState(h.state, h.directory, STATE_IMPL), false);
    // A completion receipt or a non-complete item cannot resume the running maintenance path.
    assert.equal(resumableInterruptedMigrationState({ ...h.state, completionReceiptSha256: 'd'.repeat(64) },
        h.directory, CURRENT_IMPL), false);
    const partial = structuredClone(h.state);
    partial.items['paper-a'].status = 'analysis_partial';
    assert.equal(resumableInterruptedMigrationState(partial, h.directory, CURRENT_IMPL), false);
    // Missing/foreign source implementation lineage must fail closed.
    assert.equal(resumableInterruptedMigrationState({ ...h.state, sourceImplementationSha256: null },
        h.directory, CURRENT_IMPL), false);
    assert.equal(resumableInterruptedMigrationState({ ...h.state, sourceImplementationSha256: 'e'.repeat(64) },
        h.directory, CURRENT_IMPL), false);
    assert.equal(resumableInterruptedMigrationState({ ...h.state,
        sourceImplementationSha256: STATE_IMPL }, h.directory, CURRENT_IMPL), false);
    // Missing migration record or receipt must fail closed.
    fs.rmSync(path.join(h.directory, `implementation-migration-${STATE_IMPL.slice(0, 12)}.json`));
    assert.equal(resumableInterruptedMigrationState(h.state, h.directory, CURRENT_IMPL), false);
});

test('resumableInterruptedMigrationState rejects forged migration fields and receipts', t => {
    const h = setup(t);
    const invalid = [
        { toImplementationSha256: 'd'.repeat(64) },
        { fromImplementationSha256: 'd'.repeat(64) },
        { migratedStateSha256: 'd'.repeat(64) },
        { reusedCompletePaperIds: ['paper-a'] },
        { reusedCompletePaperIds: ['paper-b', 'paper-a'] },
        { reusedCompletePaperIds: ['paper-a', 'paper-c'] },
        { processId: processApi.deterministicUuid('other', 'process') },
        { conferenceId: 'other-conference' },
        { previousStateSha256: 'short' },
        { previousStateSha256: h.state.stateSha256 }
    ];
    for (const overrides of invalid) {
        h.writeRecord(overrides);
        assert.equal(resumableInterruptedMigrationState(h.state, h.directory, CURRENT_IMPL), false,
            `overrides should be rejected: ${JSON.stringify(overrides)}`);
    }
    // Self-signature must still match the complete record body.
    const record = h.writeRecord();
    fs.writeFileSync(path.join(h.directory, `implementation-migration-${STATE_IMPL.slice(0, 12)}.json`),
        JSON.stringify({ ...record, receiptSha256: '0'.repeat(64) }), { mode: 0o600 });
    assert.equal(resumableInterruptedMigrationState(h.state, h.directory, CURRENT_IMPL), false);
    // A malformed extra migration record is rejected by the shared lineage verifier.
    h.writeRecord();
    fs.writeFileSync(path.join(h.directory, 'implementation-migration-ffffffffffff.json'), '{}', { mode: 0o600 });
    assert.equal(resumableInterruptedMigrationState(h.state, h.directory, CURRENT_IMPL), false);
});
