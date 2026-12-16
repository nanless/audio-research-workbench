'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const retry = require('../scripts/historical-review-retry');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
        : value;
const stableHash = value => sha(JSON.stringify(canonical(value)));
const bytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function setup(t, overrides = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-retry-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = {
        historicalDirectRewriteExecutionDir: path.join(root, 'exec'),
        historicalDirectRewriteRegistryDir: path.join(root, 'registry'),
        llmUsageDir: path.join(root, 'usage')
    };
    for (const dir of Object.values(files)) fs.mkdirSync(dir, { recursive: true });
    const runId = crypto.randomUUID(), paperId = 'arxiv:2601.12345';
    const scope = sha('source-scope');
    const oldDispatchId = '79205a4d-c30e-4895-8a25-03575c70041b';
    const oldStarted = '2026-12-16T20:00:00.000Z';
    const parentIdentity = { paperId, runId, attempts: 2, source: { sourceRunIdentitySha256: scope },
        parentEntrySha256: sha('parent-entry'), analysisFileSha256: sha('analysis-file'),
        analysisRecordSha256: sha('analysis-record'), recoveryFileSha256: sha('recovery-file'), stageSha256: sha('stage') };
    const target = { paperId, action: 'reader', parent: parentIdentity,
        issues: [{ key: sha('issue'), path: 'content/posts/2026-12-09-paper.md', description: '旧拒稿说明' }] };
    const header = { contract: 'request', generation: 1 };
    const manifestBody = { contract: 'historical-review-recovery-v1', header, routes: [], targets: [target], deferred: [] };
    const manifestSha = stableHash(manifestBody);
    const manifest = { ...manifestBody, manifestSha256: manifestSha };
    const manifestFile = path.join(root, 'manifest.json');
    fs.writeFileSync(manifestFile, bytes(manifest));
    const markerValue = { contract: 'historical-direct-review-obligation-v1', status: 'pending', runId, paperId,
        generation: 1, manifestSha256: manifestSha, sourceRunIdentitySha256: scope,
        priorBudgetFileSha256: sha('prior-budget'), analysisFactReviewObligation: stableHash(target),
        dispatchId: oldDispatchId, startedAt: oldStarted, parentFileSha256: sha('parent-file'),
        sourceSnapshotSha256: sha('snapshot'), latestFailure: { at: '2026-12-16T20:04:00.000Z', error: '旧失败候选校验失败' } };
    const markerFile = path.join(files.historicalDirectRewriteExecutionDir, runId, 'review-obligation.json');
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(markerFile, bytes({ ...markerValue, stateSha256: stableHash(markerValue) }));
    const transaction = path.join(files.historicalDirectRewriteExecutionDir, runId, scope, 'review-corrections', manifestSha);
    fs.mkdirSync(transaction, { recursive: true });
    const dispatch = { runId: oldDispatchId, paperId, manifestSha256: manifestSha, createdAt: oldStarted,
        parentEntrySha256: stableHash(parentIdentity), targetSha256: stableHash(target) };
    fs.writeFileSync(path.join(transaction, 'dispatch.json'), bytes(dispatch));
    fs.writeFileSync(path.join(transaction, 'analysis-recovery.json'), bytes({ contract: 'historical-direct-analysis-recovery-v1', record: { analysis: 'failed candidate' } }));
    fs.writeFileSync(path.join(transaction, 'analysis.json'), bytes({ analysis: 'old failed analysis' }));
    fs.mkdirSync(path.join(transaction, 'reader-attempts'));
    fs.writeFileSync(path.join(transaction, 'reader-attempts', 'attempt.json'), bytes({ attempt: 1 }));
    const day = path.join(files.llmUsageDir, '2026-12-16'); fs.mkdirSync(day);
    const usageEvent = (eventId, kind, extra) => ({ eventId, runId: oldDispatchId, paperId, kind, at: '2026-12-16T20:01:00.000Z', ...extra });
    fs.writeFileSync(path.join(day, 'a.json'), bytes(usageEvent('e1', 'request_started', { outcome: 'result_unknown' })));
    fs.writeFileSync(path.join(day, 'b.json'), bytes(usageEvent('e1', 'request', { outcome: 'completed', outputTextSha256: sha('out') })));
    fs.writeFileSync(path.join(day, 'c.json'), bytes(usageEvent('e1', 'disposition', { disposition: 'accepted' })));
    fs.writeFileSync(path.join(day, 'other.json'), bytes({ ...usageEvent('e2', 'request_started', { outcome: 'result_unknown' }), runId: crypto.randomUUID() }));
    const registryFile = path.join(root, 'registry.json'); fs.writeFileSync(registryFile, bytes({ entries: [] }));
    const parentEntry = parentIdentity;
    const calls = { recover: [], replaceCAS: [], locks: [], inspect: [] };
    const guard = {
        filename: (rootDir, id) => path.join(rootDir, id, 'review-obligation.json'),
        marker: (rootDir, id) => {
            const file = path.join(rootDir, id, 'review-obligation.json');
            if (!fs.existsSync(file)) return null;
            const raw = fs.readFileSync(file);
            const { stateSha256, ...value } = JSON.parse(raw.toString('utf8'));
            return { value, sha: sha(raw) };
        }
    };
    const recovery = {
        inspect: (options, f) => { calls.inspect.push(options); return { header, entries: new Map([[paperId, parentEntry]]), work: { queue: [] }, dir: root }; },
        parentIdentity: entry => parentIdentity,
        replaceCAS: (file, before, next) => {
            calls.replaceCAS.push({ file, before });
            const current = sha(fs.readFileSync(file));
            assert.equal(current, before);
            fs.writeFileSync(file, next);
            return sha(next);
        },
        recover: async options => { calls.recover.push(options); return { status: 'staged', paperId: options.paperId }; }
    };
    const runner = { stableHash, operationLockTarget: () => 'registry-lock' };
    const engine = { withFileLock: async (target, fn) => fn(), LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY: 'dead-lock-policy' };
    const lockResult = { recovered: [], skipped: [] };
    const recoverPaperLocks = input => { calls.locks.push(input); return lockResult; };
    const options = { mode: 'retry-failed', dryRun: false, publicationId: 'ec0b7607-f974-41b1-a990-b0927059feac',
        planFile: path.join(root, 'plan.json'), registryFile, generation: 1,
        routingFile: path.join(root, 'routing.json'), manifestFile, paperId };
    fs.writeFileSync(options.planFile, '{}'); fs.writeFileSync(options.routingFile, '{}');
    const dependencies = { files, guard, recovery, runner, engine, recoverPaperLocks };
    return { root, files, guard, recovery, runner, engine, recoverPaperLocks, calls, options, dependencies,
        manifest, target, parentIdentity, markerValue, markerFile, transaction, dispatch, oldDispatchId, oldStarted, registryFile, lockResult,
        day, overrides };
}

function treeSnapshot(root) {
    const out = [];
    const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { out.push(path.relative(root, full) + '/'); walk(full); }
            else out.push([path.relative(root, full), sha(fs.readFileSync(full))]);
        }
    };
    walk(root); return out;
}

test('retry-failed 参数解析只接受完整且唯一的声明', () => {
    const base = ['retry-failed', '--publication-id', 'ec0b7607-f974-41b1-a990-b0927059feac',
        '--plan', '/plan.json', '--registry-file', '/registry.json', '--generation', '1',
        '--routing', '/routing.json', '--manifest', '/manifest.json', '--paper-id', 'arxiv:2611.38815'];
    assert.equal(retry.parse(base).mode, 'retry-failed');
    assert.equal(retry.parse([...base, '--dry-run']).dryRun, true);
    assert.throws(() => retry.parse(['renew', ...base.slice(1)]));
    assert.throws(() => retry.parse([...base, '--dry-run', '--dry-run']));
    assert.throws(() => retry.parse(base.slice(0, -2)));
    assert.throws(() => retry.parse([...base, '--paper-id', 'arxiv:2611.38815']));
});

test('dry-run 不写任何文件、不调用模型、不回收锁', async t => {
    const f = setup(t);
    const before = treeSnapshot(f.root);
    const summary = await retry.run({ ...f.options, dryRun: true }, f.dependencies);
    assert.equal(summary.dryRun, true);
    assert.equal(summary.newDispatchId, null);
    assert.deepEqual(summary.usageEvents.map(e => e.kind).sort(), ['disposition', 'request', 'request_started']);
    assert.equal(summary.priorCompletedOrAccepted.length, 2);
    assert.equal(summary.changedMarkerFields.join(','), 'dispatchId,startedAt,stateSha256');
    assert.equal(f.calls.recover.length, 0);
    assert.equal(f.calls.replaceCAS.length, 0);
    assert.equal(f.calls.locks.length, 0);
    assert.deepEqual(treeSnapshot(f.root), before);
});

test('归档保留旧义务/派发/候选/费用证据且不改旧账本', async t => {
    const f = setup(t);
    const markerBefore = fs.readFileSync(f.markerFile);
    const dispatchBefore = fs.readFileSync(path.join(f.transaction, 'dispatch.json'));
    const recoveryBefore = fs.readFileSync(path.join(f.transaction, 'analysis-recovery.json'));
    const analysisBefore = fs.readFileSync(path.join(f.transaction, 'analysis.json'));
    const attemptsBefore = fs.readFileSync(path.join(f.transaction, 'reader-attempts', 'attempt.json'));
    const ledgerBefore = treeSnapshot(f.day);
    const registryBefore = fs.readFileSync(f.registryFile);
    const summary = await retry.run(f.options, f.dependencies);
    const tx = f.transaction;
    assert.deepEqual(fs.readFileSync(path.join(tx, `abandoned-obligation-${f.oldDispatchId}.json`)), markerBefore);
    assert.deepEqual(fs.readFileSync(path.join(tx, `abandoned-dispatch-${f.oldDispatchId}.json`)), dispatchBefore);
    assert.deepEqual(fs.readFileSync(path.join(tx, `abandoned-analysis-recovery.json-${f.oldDispatchId}`)), recoveryBefore);
    assert.deepEqual(fs.readFileSync(path.join(tx, `abandoned-analysis.json-${f.oldDispatchId}`)), analysisBefore);
    assert.deepEqual(fs.readFileSync(path.join(tx, `abandoned-reader-attempts-${f.oldDispatchId}`, 'attempt.json')), attemptsBefore);
    assert.equal(fs.existsSync(path.join(tx, 'dispatch.json')), false);
    assert.equal(fs.existsSync(path.join(tx, 'analysis-recovery.json')), false);
    assert.equal(fs.existsSync(path.join(tx, 'analysis.json')), false);
    assert.equal(fs.existsSync(path.join(tx, 'reader-attempts')), false);
    assert.deepEqual(treeSnapshot(f.day), ledgerBefore);
    assert.deepEqual(fs.readFileSync(f.registryFile), registryBefore);
    const archive = JSON.parse(fs.readFileSync(path.join(tx, `abandoned-usage-${f.oldDispatchId}.json`), 'utf8'));
    assert.equal(archive.contract, 'historical-review-failed-round-archive-v1');
    assert.equal(archive.oldDispatchId, f.oldDispatchId);
    assert.deepEqual(archive.usageEvents.map(e => e.eventId), ['e1', 'e1', 'e1']);
    assert.equal(archive.usageEvents.filter(e => e.kind === 'request' && e.outcome === 'completed').length, 1);
    assert.equal(archive.usageEvents.filter(e => e.kind === 'disposition').length, 1);
    assert.equal(archive.priorCompletedOrAccepted.length, 2);
    assert.ok(archive.priorCompletedOrAccepted.some(row => /采纳/.test(row.reason)));
    assert.equal(archive.latestFailure.error, '旧失败候选校验失败');
    assert.equal(archive.archivedFiles.length, 5);
    assert.equal(summary.usageEvents.length, 3);
});

test('新轮不继承旧完成/采纳状态；只经官方 apply 生效；字段 diff 仅两字段+stateSha', async t => {
    const f = setup(t);
    const oldRaw = fs.readFileSync(f.markerFile);
    const old = JSON.parse(oldRaw.toString('utf8'));
    const summary = await retry.run(f.options, f.dependencies);
    const newRaw = fs.readFileSync(f.markerFile);
    const next = JSON.parse(newRaw.toString('utf8'));
    assert.notEqual(next.dispatchId, old.dispatchId);
    assert.notEqual(next.startedAt, old.startedAt);
    assert.equal(next.status, 'pending');
    assert.equal(next.analysisFactReviewObligation, old.analysisFactReviewObligation);
    assert.equal(next.stateSha256, stableHash(Object.fromEntries(Object.entries(next).filter(([key]) => key !== 'stateSha256'))));
    assert.deepEqual(Object.keys(next).sort(), Object.keys(old).sort());
    const changed = Object.keys(old).filter(key => JSON.stringify(old[key]) !== JSON.stringify(next[key])).sort();
    assert.deepEqual(changed, ['dispatchId', 'startedAt', 'stateSha256']);
    for (const field of ['acceptedEntrySha256', 'acceptedFileSha256', 'receiptSha256', 'fulfilledTargetSha256', 'acceptedAt']) {
        assert.equal(Object.hasOwn(next, field), false);
    }
    assert.equal(f.calls.replaceCAS.length, 1);
    assert.equal(f.calls.replaceCAS[0].before, sha(oldRaw));
    assert.equal(f.calls.recover.length, 1);
    assert.equal(f.calls.recover[0].mode, 'apply');
    assert.equal(f.calls.recover[0].paperId, f.options.paperId);
    assert.equal(f.calls.recover[0].manifestFile, f.options.manifestFile);
    assert.equal(summary.newDispatchId, next.dispatchId);
    assert.equal(summary.newStartedAt, next.startedAt);
    assert.deepEqual(summary.plannedArchives.map(x => x.to), [
        `abandoned-obligation-${f.oldDispatchId}.json`,
        `abandoned-dispatch-${f.oldDispatchId}.json`,
        `abandoned-analysis-recovery.json-${f.oldDispatchId}`,
        `abandoned-analysis.json-${f.oldDispatchId}`,
        `abandoned-reader-attempts-${f.oldDispatchId}/`
    ]);
    assert.deepEqual(summary.result, { status: 'staged', paperId: f.options.paperId });
    // 新费用在没有新请求前不得出现
    const ledger = JSON.parse(fs.readFileSync(path.join(f.day, 'a.json'), 'utf8'));
    assert.equal(ledger.runId, f.oldDispatchId);
    assert.equal(fs.existsSync(path.join(f.day, `${next.dispatchId}.json`)), false);
});

test('已有 ready.json 时拒绝且不写任何文件', async t => {
    const f = setup(t);
    fs.writeFileSync(path.join(f.transaction, 'ready.json'), '{}');
    const before = treeSnapshot(f.root);
    await assert.rejects(() => retry.run(f.options, f.dependencies), /ready\.json/);
    assert.equal(f.calls.replaceCAS.length, 0);
    assert.equal(f.calls.recover.length, 0);
    assert.deepEqual(treeSnapshot(f.root), before);
});

test('活跃论文锁拒绝开新轮且不写任何文件', async t => {
    const f = setup(t);
    f.lockResult.skipped.push({ paperId: f.options.paperId, reason: '持有进程仍活着' });
    const before = treeSnapshot(f.root);
    await assert.rejects(() => retry.run(f.options, f.dependencies), /旧论文分析锁/);
    assert.equal(f.calls.replaceCAS.length, 0);
    assert.equal(f.calls.recover.length, 0);
    assert.deepEqual(treeSnapshot(f.root), before);
});

test('归档名冲突、已有旧归档或重跑已推进状态时拒绝且不覆盖', async t => {
    {
        const f = setup(t);
        fs.writeFileSync(path.join(f.transaction, `abandoned-dispatch-${f.oldDispatchId}.json`), '{"tamper":true}');
        const before = treeSnapshot(f.root);
        await assert.rejects(() => retry.run(f.options, f.dependencies), /归档目标已存在/);
        assert.deepEqual(treeSnapshot(f.root), before);
    }
    {
        const f = setup(t);
        await retry.run(f.options, f.dependencies);
        const afterFirst = treeSnapshot(f.root);
        const firstDispatch = JSON.parse(fs.readFileSync(f.markerFile, 'utf8')).dispatchId;
        await assert.rejects(() => retry.run(f.options, f.dependencies), /缺少原派发记录/);
        assert.deepEqual(treeSnapshot(f.root), afterFirst);
        assert.equal(JSON.parse(fs.readFileSync(f.markerFile, 'utf8')).dispatchId, firstDispatch);
    }
});

test('失败候选被归档后新轮活动路径无旧稿件可复用；未伪造新状态', async t => {
    const f = setup(t);
    await retry.run(f.options, f.dependencies);
    const next = JSON.parse(fs.readFileSync(f.markerFile, 'utf8'));
    assert.equal(next.status, 'pending');
    assert.equal(next.latestFailure.error, '旧失败候选校验失败');
    // 旧候选/旧派发/旧 reader-attempts 不再位于活动路径；新 dispatch.json 由官方 apply 生成（stub 未生成）
    for (const name of ['dispatch.json', 'analysis-recovery.json', 'analysis.json', 'reader-attempts', 'ready.json']) {
        assert.equal(fs.existsSync(path.join(f.transaction, name)), false, name);
    }
    // 归档费用事件全部保留且只有旧 runId
    const archive = JSON.parse(fs.readFileSync(path.join(f.transaction, `abandoned-usage-${f.oldDispatchId}.json`), 'utf8'));
    assert.ok(archive.usageEvents.every(e => e.runId === undefined || e.runId === f.oldDispatchId));
    assert.ok(archive.priorCompletedOrAccepted.length >= 2);
});
