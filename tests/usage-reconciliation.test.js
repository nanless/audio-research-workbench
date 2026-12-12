'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const usage = require('../scripts/lib/llm-usage');
const { reconcileUsage } = require('../scripts/lib/usage-reconciliation');
function response() {
    return usage.buildLlmUsageEvent({ protocol: 'openai_responses', model: 'fixture',
        statusCode: 200, request: {}, response: { status: 'completed' }, outputText: '同一回答',
        context: { paperId: '2601.00001v1', contentAttempt: 1, stage: 'apiReaderArticle' } });
}
test('D03 两次同输出按请求编号分开，旧关联冲突不按先后覆盖', () => {
    const a = response(), b = response();
    const decision = (id, disposition) => ({ ...a, eventId: randomUUID(), requestEventId: id,
        kind: 'disposition', disposition });
    const accepted = decision(a.eventId, 'accepted'), rejected = decision(a.eventId, 'rejected');
    for (const list of [[a,b,b,accepted,rejected], [rejected,b,a,accepted]]) {
        const result = reconcileUsage(list);
        assert.equal(result.adoption(a.eventId), 'conflicting');
        assert.equal(result.adoption(b.eventId), 'unknown');
        assert.equal(result.requests.size, 2);
    }
    assert.equal(reconcileUsage([a,b,decision(undefined, 'accepted')]).summary.completedDispositions.ambiguous, 2);
    assert.equal(reconcileUsage([a,decision(b.eventId, 'accepted')]).summary.unmatchedDispositions, 1);
    assert.equal(reconcileUsage([a,{...a, durationMs: 999}]).summary.inconsistentIds, 1);
});
test('D03 独立调用只捕获已落盘的请求，不复用其他异步任务的响应', async t => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'link-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    await Promise.all([1,2].map(async () => {
        const e = response();
        const seen = await usage.captureRequestEvents(async () => {
            await Promise.resolve();
            usage.writeLlmUsageEvent(e, { directory });
        });
        assert.equal(seen.requestEventId(e.outputTextSha256), e.eventId);
        const record = usage.recordLlmDisposition({ ...e, requestEventId: e.eventId, disposition: 'accepted' }, { directory });
        assert.equal(record.requestEventId, e.eventId);
        assert.equal(reconcileUsage([record,e]).adoption(e.eventId), 'accepted');
    }));
});
test('D04 开始与终态保留同一批次和逻辑请求，拦截与孤立开始分开', t => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'usage-start-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const context = { workflow: 'daily', batchDate: '2026-12-01', logicalRequestId: randomUUID(), transportAttempt: 2 };
    const input = { context, protocol: 'openai_responses', request: {}, model: 'example' };
    const { event } = require('../scripts/lib/llm-pending-request').beginPendingLlmRequest(input, { directory });
    for (const [field, value] of Object.entries(context)) assert.equal(event[field], value);
    const done = usage.buildLlmUsageEvent({ ...input, eventId: event.eventId, statusCode: 200 });
    const blocked = usage.buildLlmUsageEvent({ ...input, transportStarted: false });
    const lost = { ...event, eventId: randomUUID() };
    const result = reconcileUsage([lost, done, event, blocked, lost]).summary;
    assert.deepEqual([result.starts, result.terminals, result.openStarts, result.missingStart, result.blocked],
        [2, 2, 1, 0, 1]);
});
test('D05 实报优先，缓存与推理不重复，订阅缺价未知及不同窗口分列', () => {
    const { usageCostBreakdown } = require('../scripts/lib/llm-usage-summary');
    const costs = [{ model: 'fixture', mode: 'metered', currency: 'USD', version: 'v1', from: '2026-12-01',
        until: '2026-12-02', input: 10, cached: 1, output: 20 }];
    const event = { ...response(), at: '2026-12-01T05:00:00Z', runId: randomUUID(),
        readerWindowSha256: 'a'.repeat(64), transportAttempt: 1,
        usage: { status: 'reported', inputTokens: 100, outputTokens: 50, cachedInputTokens: 30, reasoningTokens: 40, totalTokens: 150 } };
    const other = { ...event, readerWindowSha256: 'b'.repeat(64), at: '2026-12-01T16:00:00Z',
        eventId: randomUUID(), outcome: 'incomplete' };
    const { cumulative: c, latestObservedReaderWindows: last } = usageCostBreakdown([other,event,event], costs);
    assert.equal(c.amounts.USD.estimated, (70*10+30+50*20)/1e6);
    assert.equal(c.unknownAmount, 1);
    assert.equal(c.knownTokens, 300);
    assert.equal(last.otherTokens, 150);
    assert.equal(last.requests, 1);
    const zero = usageCostBreakdown([{ ...event, cost: { amount: 0, currency: 'USD' } }], costs).cumulative;
    assert.equal(zero.reported, 1);
    assert.equal(zero.estimated, 0);
    const sub = usageCostBreakdown([{ ...event, billingMode: 'subscription' }], costs).cumulative;
    assert.equal(sub.subscription, 1);
    assert.deepEqual(sub.amounts, {});
    const unknown = usageCostBreakdown([{ ...event, usage: null }], costs).cumulative;
    assert.equal(unknown.knownTokens, null);
    assert.equal(unknown.unknownAmount, 1);
    assert.throws(() => usageCostBreakdown([], [...costs,...costs]), /重复/);
});
test('D06 差异只作诊断，重试窗口和费用不受诊断影响', () => {
    const { readerDispatchAudit, safeReaderAudit } = require('../scripts/lib/reader-dispatch-audit');
    const before = '1'.repeat(64), after = '2'.repeat(64);
    const options = { windowId: before, identity: { parserImplementationSha256: after, sourceSha256: before },
        previous: { ordinalCompletionProof: { sha256: after }, attempts: 5, fullAttempts: 2,
            ordinalPatchCompilations: [{ identity: { parserImplementationSha256: before, sourceSha256: before } }] } };
    const snapshot = structuredClone(options);
    const audit = readerDispatchAudit(options);
    assert.equal(audit.readerRequestReason, 'implementation_changed');
    assert.deepEqual(audit.changedReaderFields, ['parserImplementationSha256']);
    assert.equal(audit.priorProofSha256, after);
    assert.equal(audit.priorReaderAttempts, 5);
    assert.equal(readerDispatchAudit({ ...options, identity: { sourceSha256: after } }).readerRequestReason, 'source_changed');
    assert.equal(readerDispatchAudit({ ...options, factFeedback: true }).readerRequestReason, 'fact_feedback');
    assert.equal(readerDispatchAudit({ ...options, transportFailures: 1 }).readerRequestReason, 'transport_unknown');
    assert.notEqual(readerDispatchAudit({ ...options, roundId: 'next' }).readerWindowSha256, audit.readerWindowSha256);
    assert.deepEqual(safeReaderAudit({ ...audit, changedReaderFields: [...audit.changedReaderFields, 'secret'] }), audit);
    assert.deepEqual(options, snapshot);
});
