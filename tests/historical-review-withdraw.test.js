'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const runner = require('../scripts/lib/historical-direct-rewrite-runner');
const guard = require('../scripts/lib/historical-review-obligation');
const withdrawal = require('../scripts/lib/historical-review-withdrawal');
const cli = require('../scripts/historical-review-withdraw');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function treeSnapshot(root) {
    const out = [];
    const walk = directory => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) { out.push(path.relative(root, full) + '/'); walk(full); }
            else out.push([path.relative(root, full), sha(fs.readFileSync(full))]);
        }
    };
    walk(root);
    return out;
}

function setup(t, overrides = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-withdraw-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = {
        historicalDirectRewriteExecutionDir: path.join(root, 'exec'),
        historicalDirectRewriteRegistryDir: path.join(root, 'registry'),
        llmUsageDir: path.join(root, 'usage')
    };
    for (const directory of Object.values(files)) fs.mkdirSync(directory, { recursive: true });
    const runId = crypto.randomUUID();
    const paperId = 'arxiv:2601.12345';
    const scope = sha('source-scope');
    const snapshot = sha('source-snapshot');
    const baseline = sha('baseline-analysis-file');
    const plan = { planSha256: sha('plan'), queue: [{ paperId, runId, route: { kind: 'arxiv-fresh-fetch' }, projectionSha256: sha('projection') }] };
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, bytes(plan));
    const initial = runner.initialRegistry(plan, '2026-12-20T00:00:00.000Z');
    const entry = {
        ...initial.entries[0], status: 'staged', attempts: 2, updatedAt: '2026-12-21T05:00:00.000Z',
        source: { generation: 1, kind: 'arxiv-fresh-fetch', paperId, sourceRunIdentitySha256: scope, sourceSnapshotSha256: snapshot },
        analysis: { analysisFileSha256: baseline, analysisRecordSha256: sha('baseline-record') },
        staging: { directory: 'upstream/0123456789/staging', pageStaging: { rendererImplementationSha256: sha('renderer') } }
    };
    const { registrySha256: ignored, ...registryBody } = initial;
    const registry = { ...registryBody, entries: [entry] };
    registry.registrySha256 = runner.stableHash(registry);
    const registryFile = runner.registryPath(files.historicalDirectRewriteRegistryDir, plan, 1);
    fs.writeFileSync(registryFile, bytes(registry));
    // Also write a frozen copy elsewhere to ensure it is rejected as a non-live registry.
    const frozenCopy = path.join(root, 'frozen-registry.json');
    fs.writeFileSync(frozenCopy, bytes(registry));

    const manifestSha = sha('manifest');
    const dispatchId = '79205a4d-c30e-4895-8a25-03575c70041b';
    const startedAt = '2026-12-21T05:14:00.000Z';
    const markerValue = {
        contract: 'historical-direct-review-obligation-v1', status: 'pending', runId, paperId,
        generation: 1, manifestSha256: manifestSha, sourceRunIdentitySha256: scope,
        priorBudgetFileSha256: sha('prior-budget'), analysisFactReviewObligation: sha('target'),
        dispatchId, startedAt, parentFileSha256: baseline, sourceSnapshotSha256: snapshot,
        latestFailure: { at: '2026-12-21T05:25:00.000Z', error: '恢复轮已耗尽' }
    };
    const markerFile = path.join(files.historicalDirectRewriteExecutionDir, runId, 'review-obligation.json');
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(markerFile, bytes({ ...markerValue, stateSha256: runner.stableHash(markerValue) }));
    const transaction = path.join(files.historicalDirectRewriteExecutionDir, runId, scope, 'review-corrections', manifestSha);
    fs.mkdirSync(path.join(transaction, 'reader-attempts'), { recursive: true });
    const dispatch = { runId: dispatchId, paperId, manifestSha256: manifestSha, createdAt: startedAt };
    fs.writeFileSync(path.join(transaction, 'dispatch.json'), bytes(dispatch));
    fs.writeFileSync(path.join(transaction, 'analysis-recovery.json'), bytes({ contract: 'historical-direct-analysis-recovery-v1', record: { error: 'aborted' } }));
    fs.writeFileSync(path.join(transaction, 'failure-1.json'), bytes({ time: startedAt, error: 'aborted' }));
    fs.writeFileSync(path.join(transaction, 'analysis.json'), bytes({ analysis: 'failed candidate' }));
    fs.writeFileSync(path.join(transaction, 'reader-attempts', 'attempt.json'), bytes({ attempt: 1 }));
    fs.writeFileSync(path.join(transaction, 'abandoned-obligation-11111111-1111-4111-8111-111111111111.json'), bytes({ priorRound: true }));
    fs.writeFileSync(path.join(transaction, 'abandoned-usage-11111111-1111-4111-8111-111111111111.json'), bytes({ priorUsage: true }));
    const usageDir = path.join(files.llmUsageDir, '2026-12-21');
    fs.mkdirSync(usageDir);
    fs.writeFileSync(path.join(usageDir, 'event-a.json'), bytes({
        eventId: 'event-a', runId: dispatchId, paperId, kind: 'request_started', outcome: 'result_unknown', at: '2026-12-21T05:14:05.000Z'
    }));
    if (overrides.ready === true) fs.writeFileSync(path.join(transaction, 'ready.json'), bytes({ ready: true }));
    if (overrides.markerValue) {
        const next = { ...markerValue, ...overrides.markerValue };
        fs.writeFileSync(markerFile, bytes({ ...next, stateSha256: runner.stableHash(next) }));
    }
    if (overrides.missingMarker === true) fs.unlinkSync(markerFile);
    const options = {
        mode: 'withdraw', dryRun: false, planFile, registryFile, generation: 1, paperId,
        reason: '恢复轮已耗尽/中断，按受控撤回回到恢复前暂存基线'
    };
    const fakeEngine = {
        withFileLock: async (target, callback) => callback(),
        LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY: Symbol('dead-lock-recovery')
    };
    const dependencies = { files, engine: fakeEngine, now: () => new Date('2026-12-22T06:00:00.000Z') };
    return { root, files, plan, planFile, entry, registryFile, frozenCopy, manifestSha, dispatchId, startedAt,
        markerValue, markerFile, transaction, dispatch, baseline, scope, snapshot, options, dependencies };
}

test('withdraw 参数解析只接受完整、唯一且绝对路径的声明', () => {
    const base = ['withdraw', '--plan-file', '/plan.json', '--registry-file', '/registry.json',
        '--generation', '1', '--paper-id', 'arxiv:2601.12345', '--reason', '恢复轮已中断，撤回未结义务'];
    assert.equal(withdrawal.parse(base).mode, 'withdraw');
    assert.equal(withdrawal.parse(base).reason, '恢复轮已中断，撤回未结义务');
    assert.equal(withdrawal.parse([...base, '--dry-run']).dryRun, true);
    assert.throws(() => withdrawal.parse(['renew', ...base.slice(1)]));
    assert.throws(() => withdrawal.parse([...base, '--dry-run', '--dry-run']));
    assert.throws(() => withdrawal.parse(base.slice(0, -2)));
    assert.throws(() => withdrawal.parse([...base, '--reason', '再次']));
    assert.throws(() => withdrawal.parse([...base.slice(0, 2), 'plan.json', ...base.slice(3)]));
    assert.throws(() => withdrawal.parse([...base.slice(0, 8), '恢复轮', ...base.slice(9)]));
    assert.throws(() => withdrawal.parse([...base.slice(0, 5), 'abc', ...base.slice(6)]));
    assert.equal(typeof cli.parse, 'function');
});

test('dry-run 只核对不写任何文件、不改登记表、不调用模型', async t => {
    const f = setup(t);
    const before = treeSnapshot(f.root);
    const result = await withdrawal.run({ ...f.options, dryRun: true }, f.dependencies);
    assert.equal(result.wouldWithdraw, true);
    assert.equal(result.status, 'withdrawn');
    assert.equal(result.dispatchId, f.dispatchId);
    const after = treeSnapshot(f.root);
    assert.deepEqual(after, before);
});

test('撤回 pending 义务：旧证原字节归档、登记表不变、仅回退到原基线且不再有未结缺口', async t => {
    const f = setup(t);
    const before = treeSnapshot(f.root);
    const markerBytesBefore = fs.readFileSync(f.markerFile);
    const dispatchBytesBefore = fs.readFileSync(path.join(f.transaction, 'dispatch.json'));
    const registryBefore = fs.readFileSync(f.registryFile);
    const usageBefore = fs.readFileSync(path.join(f.files.llmUsageDir, '2026-12-21', 'event-a.json'));
    const result = await withdrawal.run(f.options, f.dependencies);
    assert.equal(result.status, 'withdrawn');
    assert.equal(result.paperId, f.options.paperId);
    assert.equal(result.runId, f.entry.runId);
    assert.equal(result.archiveDir, path.join(f.files.historicalDirectRewriteExecutionDir, f.entry.runId, withdrawal.ARCHIVE_DIRNAME, f.dispatchId));
    assert.equal(fs.existsSync(f.markerFile), false);
    assert.equal(fs.existsSync(path.join(f.transaction, 'dispatch.json')), false);
    assert.deepEqual(fs.readFileSync(f.registryFile), registryBefore, '登记表必须保持原字节');
    assert.deepEqual(fs.readFileSync(path.join(f.files.llmUsageDir, '2026-12-21', 'event-a.json')), usageBefore, '费用记录不删改');

    // Real guard now accepts the recovery run as absent, and aggregate's requireCurrent no longer blocks the baseline page.
    assert.equal(guard.marker(f.files.historicalDirectRewriteExecutionDir, f.entry.runId), null);
    assert.doesNotThrow(() => guard.requireCurrent(f.files.historicalDirectRewriteExecutionDir, f.entry.runId, f.options.paperId, f.baseline));

    const record = JSON.parse(fs.readFileSync(result.withdrawalFile, 'utf8'));
    assert.equal(record.contract, 'historical-direct-review-withdrawal-v1');
    assert.equal(record.status, 'withdrawn');
    assert.equal(record.withdrawalId, result.withdrawalId);
    assert.equal(record.withdrawalSha256, runner.stableHash(Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'withdrawalSha256'))));
    assert.equal(record.obligation.sha256, sha(markerBytesBefore));
    assert.deepEqual(fs.readFileSync(record.obligation.archivedPath), markerBytesBefore);
    assert.equal(record.obligation.state.status, 'pending');
    assert.equal(record.dispatches.length, 1);
    assert.equal(record.dispatches[0].sha256, sha(dispatchBytesBefore));
    assert.deepEqual(fs.readFileSync(record.dispatches[0].archivedPath), dispatchBytesBefore);
    assert.equal(record.registry.fileSha256, sha(registryBefore));
    assert.equal(record.registry.baselineAnalysisFileSha256, f.baseline);
    // recovery/failure/candidate/prior-round evidence stays in place and is referenced with its original hash.
    for (const name of ['analysis-recovery.json', 'failure-1.json', 'analysis.json', 'reader-attempts/attempt.json',
        'abandoned-obligation-11111111-1111-4111-8111-111111111111.json', 'abandoned-usage-11111111-1111-4111-8111-111111111111.json']) {
        const full = path.join(f.transaction, name);
        assert.equal(fs.readFileSync(full).length > 0, true);
        const listed = record.evidence.find(item => item.path === full);
        assert.ok(listed, `缺少证据引用：${name}`);
        assert.equal(listed.sha256, sha(fs.readFileSync(full)));
    }
    assert.equal(record.usage.events.length, 1);
    assert.equal(record.usage.events[0].eventId, 'event-a');
    assert.equal(record.usage.events[0].fileSha256, sha(usageBefore));
    // No new "accepted" or recovered proof is written anywhere.
    const after = treeSnapshot(f.root);
    const added = after.filter(item => !before.some(old => old[0] === item[0] && old[1] === item[1]));
    assert.ok(added.some(item => String(item[0]).endsWith('withdrawal.json')));
    assert.ok(added.some(item => String(item[0]).endsWith('review-obligation.withdrawn.json')));
    assert.ok(added.some(item => String(item[0]).endsWith('.dispatch.json')));
    assert.equal(added.some(item => /accepted|recovered/i.test(String(item[0]))), false);
});

test('现行暂存稿不是恢复前基线（登记表中父稿已被替换）时拒绝撤回且不写文件', async t => {
    const f = setup(t);
    // Simulate a live registry entry that points at a different (already changed) analysis file.
    const raw = JSON.parse(fs.readFileSync(f.registryFile, 'utf8'));
    raw.entries[0].analysis.analysisFileSha256 = sha('already-replaced-analysis');
    const { registrySha256: ignored, ...body } = raw;
    raw.registrySha256 = runner.stableHash(body);
    fs.writeFileSync(f.registryFile, bytes(raw));
    const before = treeSnapshot(f.root);
    await assert.rejects(() => withdrawal.run(f.options, f.dependencies), /不是恢复前基线/);
    assert.deepEqual(treeSnapshot(f.root), before);
    assert.equal(fs.existsSync(f.markerFile), true);
});

test('已有 ready.json 可采纳候选时拒绝撤回并保持原样', async t => {
    const f = setup(t, { ready: true });
    const before = treeSnapshot(f.root);
    await assert.rejects(() => withdrawal.run(f.options, f.dependencies), /ready\.json/);
    assert.deepEqual(treeSnapshot(f.root), before);
    assert.equal(fs.existsSync(f.markerFile), true);
});

test('历史已采纳轮的旧 ready.json 不阻止当前未结义务撤回且旧证保留', async t => {
    const f = setup(t);
    const priorManifest = sha('prior-accepted-manifest');
    const priorTransaction = path.join(path.dirname(f.transaction), priorManifest);
    fs.mkdirSync(priorTransaction, { recursive: true });
    const priorReady = path.join(priorTransaction, 'ready.json');
    fs.writeFileSync(priorReady, bytes({ ready: true, priorRound: true }));
    const priorReadyBefore = fs.readFileSync(priorReady);
    const priorDispatch = path.join(priorTransaction, 'dispatch.json');
    fs.writeFileSync(priorDispatch, bytes({ priorRound: true }));
    const priorDispatchBefore = fs.readFileSync(priorDispatch);
    const priorAccepted = {
        contract: 'historical-direct-review-obligation-v1', status: 'accepted', runId: f.entry.runId,
        paperId: f.options.paperId, generation: 1, manifestSha256: priorManifest,
        dispatchId: crypto.randomUUID(), sourceRunIdentitySha256: f.scope,
        priorBudgetFileSha256: sha('prior-budget'), acceptedEntrySha256: sha('accepted-entry'),
        receiptSha256: sha('accepted-receipt'), parentFileSha256: f.baseline,
        acceptedFileSha256: f.baseline, sourceSnapshotSha256: f.snapshot,
        acceptedAt: '2026-12-21T05:30:00.000Z', fulfilledTargetSha256: sha('prior-target')
    };
    const priorStateBytes = bytes({ ...priorAccepted, stateSha256: runner.stableHash(priorAccepted) });
    fs.writeFileSync(path.join(f.transaction, 'prior-state.json'), priorStateBytes);
    const pendingMarker = JSON.parse(fs.readFileSync(f.markerFile, 'utf8'));
    delete pendingMarker.stateSha256;
    pendingMarker.generation = 2;
    fs.writeFileSync(f.markerFile, bytes({ ...pendingMarker, stateSha256: runner.stableHash(pendingMarker) }));
    const registryBefore = fs.readFileSync(f.registryFile);
    const result = await withdrawal.run(f.options, f.dependencies);
    assert.equal(result.status, 'withdrawn');
    assert.equal(result.restoresPriorAccepted, true);
    assert.equal(fs.existsSync(f.markerFile), true);
    assert.deepEqual(fs.readFileSync(f.markerFile), priorStateBytes);
    assert.equal(fs.existsSync(path.join(f.transaction, 'ready.json')), false);
    assert.deepEqual(fs.readFileSync(priorReady), priorReadyBefore);
    assert.deepEqual(fs.readFileSync(priorDispatch), priorDispatchBefore);
    assert.deepEqual(fs.readFileSync(f.registryFile), registryBefore);
    assert.deepEqual(fs.readFileSync(f.markerFile), priorStateBytes);
    const record = JSON.parse(fs.readFileSync(result.withdrawalFile, 'utf8'));
    assert.equal(record.priorAcceptedState.restored, true);
    assert.equal(record.priorAcceptedState.file, path.join(f.transaction, 'prior-state.json'));
    assert.equal(record.priorAcceptedState.sha256, sha(priorStateBytes));
    assert.equal(record.dispatches.length, 1);
    assert.equal(record.dispatches[0].manifestSha256, f.manifestSha);
});

test('没有 pending 义务（标记不存在）时拒绝撤回', async t => {
    const f = setup(t, { missingMarker: true });
    const before = treeSnapshot(f.root);
    await assert.rejects(() => withdrawal.run(f.options, f.dependencies), /没有未结|历史拒稿已有派发或采纳证据/);
    assert.deepEqual(treeSnapshot(f.root), before);
});

test('只接受现行登记表文件，不接受冻结副本或其他路径', async t => {
    const f = setup(t);
    const before = treeSnapshot(f.root);
    await assert.rejects(() => withdrawal.run({ ...f.options, registryFile: f.frozenCopy }, f.dependencies), /只接受现行登记表/);
    assert.deepEqual(treeSnapshot(f.root), before);
});

test('pending 未结义务不会被伪装成 accepted 或新审查通过', async t => {
    const f = setup(t);
    // Before withdrawal the aggregate gate must still refuse the live baseline entry.
    assert.throws(() => guard.requireCurrent(f.files.historicalDirectRewriteExecutionDir, f.entry.runId, f.options.paperId, f.baseline),
        /仍有未结事实义务或旧稿已经被替换/);
    // A marker annotated 'accepted' without real accepted proof fails closed.
    const raw = JSON.parse(fs.readFileSync(f.markerFile, 'utf8'));
    raw.status = 'accepted';
    fs.writeFileSync(f.markerFile, bytes({ ...raw, stateSha256: runner.stableHash(Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'stateSha256'))) }));
    await assert.rejects(() => withdrawal.run(f.options, f.dependencies), /历史拒稿状态无效/);
    assert.throws(() => guard.requireCurrent(f.files.historicalDirectRewriteExecutionDir, f.entry.runId, f.options.paperId, f.baseline));
});
