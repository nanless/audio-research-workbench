'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { requestTiming, safeTiming, timingSummary } = require('../scripts/lib/request-timing');
const { runFailureRounds } = require('../scripts/lib/analysis-failure-rounds');
const { createActiveTimeBudget } = require('../scripts/lib/active-time-budget');

test('D08 首事件与正文增量分开，丢弃跨块正文与超长诊断', () => {
    let ms = 0;
    const t = requestTiming(() => ms);
    ms = 5; t.connected();
    ms = 6; t.headers();
    ms = 9; t.chunk(Buffer.from('data: {"type":"response.'));
    ms = 12; t.chunk(Buffer.from('created"}\n'));
    ms = 14; t.chunk(Buffer.from('data: {"type":"response.output_text.delta","delta":"保密样例"}\r\n'));
    ms = 15; t.chunk(Buffer.from('data: ' + 'x'.repeat(70000) + '\n: heartbeat\n'));
    assert.deepEqual(safeTiming({ ...t.snapshot(), raw: '保密样例', queueMs: -1 }).timing,
        { connectedMs: 5, headersMs: 6, firstChunkMs: 9, firstEventMs: 12, lastTextDeltaMs: 14, lastChunkMs: 15 });
});
test('D08 区间并集、空档、挂起与快速失败分开', () => {
    const request = (end, ms, outcome='completed') => ({ kind: 'request', at: new Date(end).toISOString(), outcome, durationMs: ms });
    const a = request(20000, 10000);
    const summary = timingSummary([a, a, request(21000, 100, 'transport_error')]);
    assert.equal(summary.intervalUnionMs, 10100);
    assert.equal(summary.unobservedGapMs, 900);
    assert.equal(summary.failure.p50Ms, 100);
    assert.equal(timingSummary([request(310000,310000)]).success.p95Ms, 310000);
    let now = 0;
    const budget = createActiveTimeBudget(400000, { autoStart: false, now: () => now });
    now = 120000;
    assert.equal(budget.elapsedMs() + budget.suspendedMs(), now);
    assert.ok(budget.suspendedMs() > 0);
});
test('D08 只有失败论文重新排队，队列等待、轮次落盘回调、退避各自记录', async () => {
    const samples = [];
    const run = await runFailureRounds(['a','b'], {
        getItemId: String, maxRounds: 2, concurrency: 1, roundDelayMs: 1,
        onTiming: sample => samples.push(sample), onRoundDone: async () => {},
        runItem: async (id, { round }) => ({ success: round === 2 || id === 'a' })
    });
    assert.equal(run.rounds.length, 2);
    assert.deepEqual(samples.filter(x => x.phase === 'queue').map(x => x.index), [0,1,1]);
    assert.equal(samples.filter(x => x.phase === 'round_callback').length, 2);
    assert.equal(samples.filter(x => x.phase === 'backoff').length, 1);
});
