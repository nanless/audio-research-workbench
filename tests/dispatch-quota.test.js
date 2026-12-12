'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pool = require('../scripts/llm-account-pool');
const { now, responses, windows } = require('./fixtures/reader-recovery/quota.json');
const endpoint = 'https://opencode.ai/zen/go/v1';

test('D07 仅明确配额信号允许切换，同名错误不得跨路由生效', () => {
    for (const [statusCode, body, headers, delay] of responses) {
        const res = { statusCode, body, headers };
        const q = pool.classifyOpenCodeGoQuotaResponse(res, { endpoint, nowMs: now });
        assert.equal(q && q.blockedUntilMs - now, delay);
        assert.equal(pool.classifyOpenCodeGoQuotaResponse(res, { endpoint: 'https://example.invalid/v1' }), null);
    }
});
test('D07 三窗口均须恢复，交错写入不能缩短冷却', t => {
    for (const values of windows) {
        const record = { windows: Object.fromEntries(Object.entries(values).map(([k, ms]) => [k, { blockedUntilMs: now + ms }])) };
        const end = now + Math.max(...Object.values(values));
        assert.equal(pool.evaluateAccountQuota(record, end - 1).eligible, false);
        assert.equal(pool.evaluateAccountQuota(record, end).eligible, true);
    }
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'quota-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'state.json');
    const keys = ['sample-a','sample-b'];
    const select = () => pool.selectApiKey(keys, endpoint, file, { nowMs: now });
    const first = select();
    for (const ms of [9000, 2000]) pool.markQuotaExhausted(first, { blockedUntilMs: now + ms }, file, { nowMs: now });
    const next = select();
    assert.ok(first.accountId !== next.accountId);
    pool.markQuotaExhausted(next, { blockedUntilMs: now + 10000 }, file, { nowMs: now });
    assert.throws(select, pool.LlmAccountPoolExhaustedError);
    assert.throws(() => pool.selectApiKey(keys, endpoint, file, { nowMs: now + 8999 }), pool.LlmAccountPoolExhaustedError);
    assert.ok(pool.selectApiKey(keys, endpoint, file, { nowMs: now + 9000 }).accountId === first.accountId);
});

test('D07 普通认证失败立即停止领取新论文，等在途任务保存后才返回', async () => {
    const { runFailureRounds } = require('../scripts/lib/analysis-failure-rounds');
    const order = [];
    let release;
    const canSave = new Promise(resolve => { release = resolve; });
    await assert.rejects(runFailureRounds(['first','running','untouched'], {
        concurrency: 2, getItemId: String,
        runItem: async id => {
            order.push(id);
            if (id === 'first') throw new pool.LlmAccountAuthError();
            await canSave;
            order.push('saved');
            return { success: true };
        },
        onRunStop: () => { order.push('stop'); release(); }
    }), error => error.code === 'LLM_ACCOUNT_AUTH_ERROR' && error.scope === 'run'
        && error.unstartedIds.includes('untouched'));
    assert.deepEqual(order, ['first', 'running', 'stop', 'saved']);
});
