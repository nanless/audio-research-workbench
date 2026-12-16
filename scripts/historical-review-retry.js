#!/usr/bin/env node
'use strict';

// 对已留下“失败候选稿”或“已派发但恢复稿缺失”的历史拒稿恢复义务，显式中止
// 旧失败轮（仅归档旧义务、旧派发、旧候选与旧费用事件，不删任何旧账），再经
// 官方 apply 入口开立新的付费派发轮。绝不把失败候选或旧响应当作新证据复用，
// 不修改任何证明/完成/采纳/计费字段；真实执行须由操作者逐篇显式调用。
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { requireExternalRuntime } = require('./env-loader');

const usage = 'history:review:retry-failed --publication-id UUID --plan ABS --registry-file ABS --generation N --routing ABS --manifest ABS --paper-id arxiv:... [--dry-run]';
const ARCHIVE_CONTRACT = 'historical-review-failed-round-archive-v1';

function parse(argv) {
    if (!Array.isArray(argv) || !argv.length || argv[0] !== 'retry-failed') throw new Error(usage);
    const keys = {
        '--publication-id': 'publicationId', '--plan': 'planFile', '--registry-file': 'registryFile',
        '--generation': 'generation', '--routing': 'routingFile', '--manifest': 'manifestFile',
        '--paper-id': 'paperId'
    };
    const out = { mode: 'retry-failed', dryRun: false };
    const rest = argv.slice(1).filter(token => {
        if (token === '--dry-run') { out.dryRun = true; return true; }
        return true;
    }).filter(token => token !== '--dry-run');
    // 忽略重复出现的 --dry-run 过滤仅保留一次效果；其余旗帜必须成对且不重复。
    if (rest.length !== 2 * Object.keys(keys).length || argv.filter(token => token === '--dry-run').length > 1) throw new Error(usage);
    for (let index = 0; index < rest.length; index += 2) {
        const flag = rest[index]; const key = keys[flag]; const value = rest[index + 1];
        if (!key || !value || Object.hasOwn(out, key)) throw new Error(usage);
        if (['planFile', 'registryFile', 'routingFile', 'manifestFile'].includes(key) && !path.isAbsolute(value)) throw new Error(usage);
        out[key] = value;
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(out.publicationId || '')
        || !/^[1-9]\d{0,5}$/.test(out.generation || '')
        || !/^arxiv:\d{4}\.\d{4,5}$/.test(out.paperId || '')) throw new Error(usage);
    out.generation = Number(out.generation);
    return out;
}

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function archivePayload({ paperId, runId, manifestSha256, oldDispatchId, oldStartedAt,
    dispatchFileSha256, priorObligationFileSha256, archivedFiles, evidence, latestFailure }) {
    return {
        contract: ARCHIVE_CONTRACT,
        paperId, runId, manifestSha256, oldDispatchId, oldStartedAt,
        dispatchFileSha256, priorObligationFileSha256,
        archivedFiles, latestFailure: latestFailure || null,
        usageEvents: evidence.events,
        priorCompletedOrAccepted: evidence.blocked,
        scannedDays: evidence.scannedDays
    };
}

async function run(options, dependencies = {}) {
    const files = dependencies.files || require('./config').FILES;
    const recovery = dependencies.recovery || require('./lib/historical-review-recovery');
    const guard = dependencies.guard || require('./lib/historical-review-obligation');
    const runner = dependencies.runner || require('./lib/historical-direct-rewrite-runner');
    const { readRegular, writeExact, strictJson } = dependencies.primitives || require('./lib/publication-file-primitives');
    const renewal = dependencies.renewal || require('./lib/historical-review-renewal');
    const bytes = dependencies.bytes || jsonBytes;

    const loadedManifest = readRegular(options.manifestFile);
    const manifest = strictJson(loadedManifest.bytes, options.manifestFile);
    const { manifestSha256, ...manifestBody } = manifest || {};
    if (manifestSha256 !== runner.stableHash(manifestBody)) throw new Error('恢复清单摘要不匹配');
    const target = (manifest.targets || []).find(item => item.paperId === options.paperId);
    if (!target || !['reader', 'upstream'].includes(target.action)) throw new Error('论文不在恢复清单的 reader/upstream 目标中');
    const runId = target.parent?.runId;
    const markerFile = guard.filename(files.historicalDirectRewriteExecutionDir, runId);
    const transaction = path.join(files.historicalDirectRewriteExecutionDir, runId,
        target.parent.source.sourceRunIdentitySha256, 'review-corrections', manifestSha256);
    const dispatchFile = path.join(transaction, 'dispatch.json');
    const readyPath = path.join(transaction, 'ready.json');
    const recoveryFile = path.join(transaction, 'analysis-recovery.json');
    const analysisFile = path.join(transaction, 'analysis.json');
    const readerAttempts = path.join(transaction, 'reader-attempts');

    const prepare = async () => {
        const view = recovery.inspect(options, files);
        if (JSON.stringify(view.header) !== JSON.stringify(manifest.header)) {
            throw new Error('恢复请求的原始头部已变化，拒绝开新轮');
        }
        const parent = view.entries.get(options.paperId);
        if (!parent || JSON.stringify(recovery.parentIdentity(parent)) !== JSON.stringify(target.parent)) {
            throw new Error('活动登记表中的父稿与恢复清单不一致，拒绝开新轮');
        }
        const marker = guard.marker(files.historicalDirectRewriteExecutionDir, runId);
        if (!marker || marker.value.status !== 'pending'
            || marker.value.manifestSha256 !== manifestSha256
            || marker.value.paperId !== options.paperId
            || marker.value.analysisFactReviewObligation !== runner.stableHash(target)) {
            throw new Error('没有与该恢复清单匹配的未结义务，拒绝开新轮');
        }
        if (fs.lstatSync(readyPath, { throwIfNoEntry: false })) {
            throw new Error('已存在 ready.json：该篇已有可采纳候选，请直接使用原 apply 入口，不能归档开新轮');
        }
        if (fs.lstatSync(path.join(transaction, 'reader-attempts', 'incomplete-request.json'), { throwIfNoEntry: false })) {
            throw new Error('旧派发存在未收尾请求标记，拒绝开新轮');
        }
        const oldDispatchId = marker.value.dispatchId;
        const markerPath = guard.filename(files.historicalDirectRewriteExecutionDir, runId);
        const obligation = readRegular(markerPath);
        if (obligation.sha256 !== marker.sha) throw new Error('归档前旧义务文件已变化，拒绝开新轮');
        const archiveDispatch = path.join(transaction, `abandoned-dispatch-${oldDispatchId}.json`);
        const stateB = !fs.lstatSync(dispatchFile, { throwIfNoEntry: false });
        let dispatchBytes;
        if (stateB) {
            if (!fs.lstatSync(archiveDispatch, { throwIfNoEntry: false })) throw new Error('缺少原派发记录，无法核实旧派发');
            dispatchBytes = readRegular(archiveDispatch).bytes;
        } else {
            if (fs.lstatSync(archiveDispatch, { throwIfNoEntry: false })) throw new Error('旧派发归档目标已存在，拒绝覆盖');
            dispatchBytes = readRegular(dispatchFile).bytes;
        }
        const dispatch = strictJson(dispatchBytes, '原派发记录');
        if (dispatch.runId !== oldDispatchId || dispatch.paperId !== options.paperId
            || dispatch.manifestSha256 !== manifestSha256
            || dispatch.createdAt !== marker.value.startedAt
            || dispatch.parentEntrySha256 !== runner.stableHash(parent)
            || dispatch.targetSha256 !== runner.stableHash(target)) {
            throw new Error('原派发记录与当前义务不一致，拒绝开新轮');
        }
        const archiveObligation = path.join(transaction, `abandoned-obligation-${oldDispatchId}.json`);
        const archiveUsage = path.join(transaction, `abandoned-usage-${oldDispatchId}.json`);
        if (fs.lstatSync(archiveObligation, { throwIfNoEntry: false }) || fs.lstatSync(archiveUsage, { throwIfNoEntry: false })) {
            throw new Error('旧义务或旧费用归档目标已存在，拒绝覆盖');
        }
        const candidates = [];
        for (const name of ['analysis-recovery.json', 'analysis.json']) {
            const source = path.join(transaction, name);
            if (!fs.lstatSync(source, { throwIfNoEntry: false })) continue;
            if (!fs.lstatSync(source).isFile()) throw new Error(`旧候选 ${name} 不是普通文件`);
            const destination = path.join(transaction, `abandoned-${name}-${oldDispatchId}`);
            if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error(`旧候选归档目标已存在：${destination}`);
            candidates.push({ source, destination, bytes: readRegular(source).bytes });
        }
        let attemptsDirectory = null;
        if (fs.lstatSync(readerAttempts, { throwIfNoEntry: false })) {
            if (!fs.lstatSync(readerAttempts).isDirectory()) throw new Error('旧 reader-attempts 不是目录');
            const destination = path.join(transaction, `abandoned-reader-attempts-${oldDispatchId}`);
            if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('旧 reader-attempts 归档目标已存在');
            attemptsDirectory = { source: readerAttempts, destination };
        }
        const evidence = renewal.collectUsageEvidence({
            usageDir: files.llmUsageDir, dispatchId: oldDispatchId, earliestIso: marker.value.startedAt
        });
        const archivedFiles = [
            { from: path.basename(markerPath), to: path.basename(archiveObligation) },
            ...(stateB ? [] : [{ from: 'dispatch.json', to: path.basename(archiveDispatch) }]),
            ...candidates.map(c => ({ from: path.basename(c.source), to: path.basename(c.destination) })),
            ...(attemptsDirectory ? [{ from: 'reader-attempts/', to: path.basename(attemptsDirectory.destination) + '/' }] : [])
        ];
        return { view, parent, marker, oldDispatchId, obligation, archiveDispatch, stateB,
            dispatchBytes, archiveObligation, archiveUsage, candidates, attemptsDirectory, evidence, archivedFiles };
    };

    const initial = await prepare();
    const summary = {
        action: 'retry-failed', paperId: options.paperId, runId, manifestSha256,
        oldDispatchId: initial.oldDispatchId, oldStartedAt: initial.marker.value.startedAt,
        usageEvents: initial.evidence.events,
        priorCompletedOrAccepted: initial.evidence.blocked,
        plannedArchives: initial.archivedFiles,
        newDispatchId: null, newStartedAt: null,
        changedMarkerFields: ['dispatchId', 'startedAt', 'stateSha256'],
        dryRun: Boolean(options.dryRun)
    };
    if (options.dryRun) return summary;

    const engine = dependencies.engine || require('./analysis-engine');
    const lockTarget = runner.operationLockTarget(files.historicalDirectRewriteRegistryDir, initial.view.work, options.generation);
    const applied = await engine.withFileLock(lockTarget, async () => {
        const state = await prepare();
        const recoverLocks = dependencies.recoverPaperLocks
            || (input => require('./recover-paper-analysis-locks').recoverPaperLocks(input));
        const lockRecovery = recoverLocks({ paperIds: [options.paperId] });
        if (lockRecovery.skipped?.length) {
            throw new Error('旧论文分析锁仍被活跃或无法确认的进程持有，拒绝开新轮：' + JSON.stringify(lockRecovery.skipped));
        }
        const { marker, oldDispatchId, obligation, archiveDispatch, stateB, dispatchBytes,
            archiveObligation, archiveUsage, candidates, attemptsDirectory, evidence, archivedFiles } = state;
        writeExact(archiveObligation, obligation.bytes);
        writeExact(archiveUsage, bytes(archivePayload({
            paperId: options.paperId, runId, manifestSha256, oldDispatchId,
            oldStartedAt: marker.value.startedAt, dispatchFileSha256: sha(dispatchBytes),
            priorObligationFileSha256: obligation.sha256, archivedFiles, evidence,
            latestFailure: marker.value.latestFailure || null
        })));
        if (!stateB) {
            writeExact(archiveDispatch, dispatchBytes);
            fs.unlinkSync(dispatchFile);
        }
        for (const candidate of candidates) {
            writeExact(candidate.destination, candidate.bytes);
            fs.unlinkSync(candidate.source);
        }
        if (attemptsDirectory) fs.renameSync(attemptsDirectory.source, attemptsDirectory.destination);
        const newValue = { ...marker.value, dispatchId: crypto.randomUUID(), startedAt: new Date().toISOString() };
        const newBytes = bytes({ ...newValue, stateSha256: runner.stableHash(newValue) });
        recovery.replaceCAS(markerFile, marker.sha, newBytes);
        return { newDispatchId: newValue.dispatchId, newStartedAt: newValue.startedAt,
            paperLockRecovery: lockRecovery.recovered || [] };
    }, { recoveryPolicy: engine.LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY });

    Object.assign(summary, { newDispatchId: applied.newDispatchId, newStartedAt: applied.newStartedAt,
        paperLockRecovery: applied.paperLockRecovery });
    if (dependencies.skipApply === true) return summary;
    const result = await recovery.recover({
        mode: 'apply', publicationId: options.publicationId, planFile: options.planFile,
        registryFile: options.registryFile, generation: options.generation,
        routingFile: options.routingFile, manifestFile: options.manifestFile, paperId: options.paperId
    });
    return { ...summary, result };
}

if (require.main === module) {
    requireExternalRuntime('historical-review-retry.js');
    main(process.argv.slice(2)).then(result => {
        console.log(JSON.stringify(result, null, 2));
    }).catch(error => {
        console.error('[history-review-retry] ' + require('./lib/historical-direct-rewrite-runner').safeErrorText(error));
        process.exitCode = 1;
    });
}

async function main(argv) {
    const options = parse(argv);
    return run(options);
}

module.exports = { parse, run, archivePayload };
