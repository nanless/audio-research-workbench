'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const repair = require('../scripts/lib/reader-repair');
const { verifyFailedReader } = require('../scripts/lib/conference-reader-retry-candidate');
const { diagnosticHeader } = require('../scripts/lib/reader-diagnostic-format');
const { usageEventHeader } = require('../scripts/lib/llm-usage-format');
const mode = require('../scripts/lib/reader-content-mode');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('已保存末次响应只认同篇会议 Reader 的原 HTTP 200 费用', t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reader-retry-proof-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = path.join(root, 'reader-attempts');
    const diagnostics = path.join(directory, 'request-diagnostics');
    const usageRoot = path.join(root, 'usage');
    fs.mkdirSync(diagnostics, { mode: 0o700, recursive: true });
    fs.mkdirSync(path.join(usageRoot, '2026-11-30'), { mode: 0o700, recursive: true });
    const id = '11111111-1111-4111-8111-111111111111';
    const eventId = '22222222-2222-4222-8222-222222222222';
    const paperId = 'conference:eccv:2026:conference-paper-id:original';
    const sourceSha256 = sha('original archived source');
    const candidateSha256 = sha('latest failed candidate');
    const identity = { ...mode.fields('source-only'), paperId, sourceSha256, conferenceReaderRetryEpoch: 2,
        maxAttempts: 6, model: { model: 'fixture model', protocol: 'responses' } };
    const draft = { sections: [{ body: '[[TABLE_2]]' }] };
    const candidate = { envelopeSha256: candidateSha256, envelope: { identity, payload: {
        draft, issues: [{ message: 'source binding' }], attempts: 6, fullAttempts: 2
    } } };
    const write = (file, value) => {
        const bytes = Buffer.from(JSON.stringify(value) + '\n');
        fs.writeFileSync(file, bytes, { mode: 0o600 });
        return sha(bytes);
    };
    write(path.join(directory, sha('candidate file identity') + '.json'), {});
    // The Reader envelope reader has separate contract tests. Exercise the real
    // diagnostic, response and ledger readers against isolated on-disk bytes.
    t.mock.method(repair, 'readFailedCandidateEnvelope', () => candidate);
    t.mock.method(repair, 'parseRecoveryDraft', input => input);
    const prompt = 'Original saved repair prompt';
    const request = { ...diagnosticHeader(), id, identity, contentAttempt: 6, at: '2026-11-30T00:00:00.000Z',
        prompt, promptSha256: sha(prompt), draft, draftSha256: repair.hashDraft(draft), repairTargets: [] };
    const requestSha256 = write(path.join(diagnostics, id + '.request.json'), request);
    const rawResponse = 'Original paid response';
    const outputTextSha256 = sha(rawResponse);
    const responseSha256 = write(path.join(diagnostics, id + '.response.json'), {
        ...diagnosticHeader(), id, requestSha256, rawResponse, outputTextSha256, at: '2026-11-30T00:00:09.000Z'
    });
    const usageRef = '2026-11-30/33333333-3333-4333-8333-333333333333.json';
    const usageFile = path.join(usageRoot, usageRef);
    const inputSha256 = sha('real API body uses a different projection from the diagnostic prompt');
    const event = { ...usageEventHeader(), kind: 'request', workflow: 'conference', eventId, paperId,
        contentAttempt: 6, stage: 'apiReaderRepair', runId: null, unitId: null, inputSha256, outputTextSha256,
        model: identity.model.model, protocol: identity.model.protocol, outcome: 'completed', statusCode: 200,
        transportStarted: true, at: '2026-11-30T00:00:08.000Z' };
    const usageSha256 = write(usageFile, event);
    const options = { directory, paperId, sourceSha256, epoch: 2, expectedSha256: candidateSha256,
        failureCode: 'READER_REPAIR_ATTEMPTS_EXHAUSTED', usageRoot, usageRef, usageSha256 };
    const result = verifyFailedReader(options);
    assert.equal(result.candidate, candidate);
    assert.deepEqual(result.response, { id, requestSha256, responseSha256, outputTextSha256 });
    assert.deepEqual(result.usage, { relativePath: usageRef, eventId, sha256: usageSha256, inputSha256 });
    assert.throws(() => verifyFailedReader({ ...options, expectedSha256: sha('wrong failed candidate') }), /原 SHA/);
    assert.throws(() => verifyFailedReader({ ...options, epoch: 1 }), /原轮次/);
    assert.throws(() => verifyFailedReader({ ...options, sourceSha256: sha('other source') }), /同源普通运行/);
    for (const change of [{ workflow: 'daily' }, { paperId: paperId + '-other' }, { outputTextSha256: sha('other response') }]) {
        const changedSha256 = write(usageFile, { ...event, ...change });
        assert.throws(() => verifyFailedReader({ ...options, usageSha256: changedSha256 }), /原费用与末次 Reader 响应不符/);
        assert.throws(() => verifyFailedReader(options), /SHA/);
    }
});
