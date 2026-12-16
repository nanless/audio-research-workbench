'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { collectUsageEvidence, renewalArchivePayload } = require('../scripts/lib/historical-review-renewal');
const { parse } = require('../scripts/historical-review-renew');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const dispatchId = '79205a4d-c30e-4895-8a25-03575c70041b';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'history-renewal-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const day = path.join(root, '2026-12-16');
    fs.mkdirSync(day);
    const write = (name, record) => fs.writeFileSync(path.join(day, name), JSON.stringify(record));
    write('start.json', { eventId: 'e1', runId: dispatchId, kind: 'request_started', outcome: 'result_unknown', at: '2026-12-16T10:25:24.000Z' });
    write('error.json', { eventId: 'e1', runId: dispatchId, kind: 'request', outcome: 'transport_error', errorCode: 'ERR_SSL', at: '2026-12-16T10:29:51.000Z' });
    write('other.json', { eventId: 'e2', runId: crypto.randomUUID(), kind: 'request', outcome: 'completed', at: '2026-12-16T10:29:51.000Z' });
    const earlier = path.join(root, '2026-12-15');
    fs.mkdirSync(earlier);
    fs.writeFileSync(path.join(earlier, 'old-day.json'), JSON.stringify({ eventId: 'e3', runId: dispatchId, kind: 'request', outcome: 'completed', at: '2026-12-15T10:00:00.000Z' }));
    return { root, day, write };
}

test('无结果派发只收集同派发证据且不视为已完成', t => {
    const f = fixture(t);
    const result = collectUsageEvidence({ usageDir: f.root, dispatchId, earliestIso: '2026-12-16T10:25:16.000Z' });
    assert.deepEqual(result.blocked, []);
    assert.equal(result.events.length, 2);
    assert.deepEqual(result.events.map(row => row.kind), ['request_started', 'request']);
    assert.equal(result.events[1].outcome, 'transport_error');
    assert.deepEqual(result.scannedDays, ['2026-12-16']);
    const payload = renewalArchivePayload({ paperId: 'arxiv:2611.33059', oldDispatchId: dispatchId, usageEvents: result.events });
    assert.equal(payload.contract, 'historical-review-renewal-evidence-v1');
});

test('已完成响应或已采纳候选阻止开新轮', t => {
    const f = fixture(t);
    f.write('done.json', { eventId: 'e9', runId: dispatchId, kind: 'request', outcome: 'completed', at: '2026-12-16T10:30:00.000Z' });
    assert.equal(collectUsageEvidence({ usageDir: f.root, dispatchId, earliestIso: '2026-12-16T10:25:16.000Z' }).blocked.length, 1);
    const accepted = fixture(t);
    accepted.write('disposition.json', { eventId: 'e10', runId: dispatchId, kind: 'disposition', disposition: 'accepted', at: '2026-12-16T10:30:00.000Z' });
    assert.equal(collectUsageEvidence({ usageDir: accepted.root, dispatchId, earliestIso: '2026-12-16T10:25:16.000Z' }).blocked.length, 1);
});

test('只接受 renew 模式的完整参数', () => {
    const base = ['renew', '--publication-id', 'ec0b7607-f974-41b1-a990-b0927059feac',
        '--plan', '/plan.json', '--registry-file', '/registry.json', '--generation', '1',
        '--routing', '/routing.json', '--manifest', '/manifest.json', '--paper-id', 'arxiv:2611.33059'];
    const parsed = parse(base);
    assert.equal(parsed.mode, 'renew');
    assert.equal(parsed.paperId, 'arxiv:2611.33059');
    assert.equal(parse([...base, '--dry-run']).dryRun, true);
    assert.throws(() => parse(['apply', ...base.slice(1)]));
    assert.throws(() => parse(base.slice(0, -2)));
    assert.throws(() => parse([...base, '--paper-id', 'arxiv:2611.33059']));
});
