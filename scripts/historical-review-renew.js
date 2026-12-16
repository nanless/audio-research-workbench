#!/usr/bin/env node
'use strict';

// 对已派发但没有任何已验证结果的历史拒稿恢复义务，显式归档旧派发证据后
// 开立新的付费派发轮，再沿原 apply 入口完成该篇的修订与采纳。
// 不修改恢复清单、不删除旧费用或旧义务记录，也不把未知终态写成成功。
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { requireExternalRuntime } = require('./env-loader');

const usage = 'history:review:renew --publication-id UUID --plan ABS --registry-file ABS --generation N --routing ABS --manifest ABS --paper-id arxiv:... [--dry-run]';

function parse(argv) {
    if (!Array.isArray(argv) || !argv.length || argv[0] !== 'renew') throw new Error(usage);
    const keys = {
        '--publication-id': 'publicationId', '--plan': 'planFile', '--registry-file': 'registryFile',
        '--generation': 'generation', '--routing': 'routingFile', '--manifest': 'manifestFile',
        '--paper-id': 'paperId'
    };
    const out = { mode: 'renew', dryRun: false };
    const rest = argv.slice(1).filter(token => {
        if (token === '--dry-run') { out.dryRun = true; return false; }
        return true;
    });
    if (rest.length !== 2 * Object.keys(keys).length) throw new Error(usage);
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
const bytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

async function main(argv) {
    const options = parse(argv);
    const files = require('./config').FILES;
    const recovery = require('./lib/historical-review-recovery');
    const guard = require('./lib/historical-review-obligation');
    const runner = require('./lib/historical-direct-rewrite-runner');
    const { readRegular, writeExact, strictJson } = require('./lib/publication-file-primitives');
    const { collectUsageEvidence, renewalArchivePayload } = require('./lib/historical-review-renewal');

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
    const recoveryFile = path.join(transaction, 'analysis-recovery.json');
    for (const name of ['ready.json', 'analysis.json']) {
        if (fs.lstatSync(path.join(transaction, name), { throwIfNoEntry: false })) {
            throw new Error(`已存在 ${name}，该篇有可恢复或已采纳结果，请直接使用原 apply 入口`);
        }
    }
    const partialRecovery = (() => {
        if (!fs.lstatSync(recoveryFile, { throwIfNoEntry: false })) return null;
        const bytes = readRegular(recoveryFile).bytes;
        const record = strictJson(bytes, recoveryFile);
        if (record?.record?.apiReaderArticle || record?.record?.analysis) {
            throw new Error('已存在含完成稿件的 analysis-recovery.json，请直接使用原 apply 入口');
        }
        return { path: recoveryFile, bytes };
    })();
    if (fs.lstatSync(path.join(transaction, 'reader-attempts'), { throwIfNoEntry: false })) {
        throw new Error('已存在 reader-attempts，不能作为无结果派发另开新轮');
    }

    const prepare = async () => {
        const view = recovery.inspect(options, files);
        if (JSON.stringify(view.header) !== JSON.stringify(manifest.header)) {
            throw new Error('恢复请求的原始头部已变化，拒绝另开新轮');
        }
        const parent = view.entries.get(options.paperId);
        if (!parent || JSON.stringify(recovery.parentIdentity(parent)) !== JSON.stringify(target.parent)) {
            throw new Error('活动登记表中的父稿与恢复清单不一致，拒绝另开新轮');
        }
        const marker = guard.marker(files.historicalDirectRewriteExecutionDir, runId);
        if (!marker || marker.value.status !== 'pending'
            || marker.value.manifestSha256 !== manifestSha256
            || marker.value.paperId !== options.paperId
            || marker.value.analysisFactReviewObligation !== runner.stableHash(target)) {
            throw new Error('没有与该恢复清单匹配的未结义务，拒绝另开新轮');
        }
        const oldDispatchId = marker.value.dispatchId;
        const obligationBytes = readRegular(markerFile).bytes;
        const archiveDispatch = path.join(transaction, `abandoned-dispatch-${oldDispatchId}.json`);
        const stateB = !fs.lstatSync(dispatchFile, { throwIfNoEntry: false });
        let dispatchBytes = null;
        if (stateB) {
            if (!fs.lstatSync(archiveDispatch, { throwIfNoEntry: false })) {
                throw new Error('缺少原派发记录，无法核实旧派发');
            }
            dispatchBytes = readRegular(archiveDispatch).bytes;
        } else {
            dispatchBytes = readRegular(dispatchFile).bytes;
        }
        const dispatch = strictJson(dispatchBytes, '原派发记录');
        if (dispatch.runId !== oldDispatchId || dispatch.paperId !== options.paperId
            || dispatch.manifestSha256 !== manifestSha256
            || dispatch.createdAt !== marker.value.startedAt
            || dispatch.parentEntrySha256 !== runner.stableHash(parent)
            || dispatch.targetSha256 !== runner.stableHash(target)) {
            throw new Error('原派发记录与当前义务不一致，拒绝另开新轮');
        }
        const evidence = collectUsageEvidence({
            usageDir: files.llmUsageDir, dispatchId: oldDispatchId, earliestIso: marker.value.startedAt
        });
        if (evidence.blocked.length) {
            throw new Error('原派发存在已完成或已采纳响应，不能另开新轮：' + JSON.stringify(evidence.blocked));
        }
        return { view, marker, oldDispatchId, obligationBytes, dispatchBytes, archiveDispatch, stateB, evidence, partialRecovery };
    };

    const initial = await prepare();
    const summary = {
        paperId: options.paperId, runId, manifestSha256, oldDispatchId: initial.oldDispatchId,
        oldStartedAt: initial.marker.value.startedAt, usageEvents: initial.evidence.events,
        newDispatchId: null, dryRun: options.dryRun
    };
    if (options.dryRun) return summary;

    const engine = require('./analysis-engine');
    const lockTarget = runner.operationLockTarget(files.historicalDirectRewriteRegistryDir, initial.view.work, options.generation);
    const applied = await engine.withFileLock(lockTarget, async () => {
        const state = await prepare();
        const { marker, oldDispatchId, obligationBytes, dispatchBytes, archiveDispatch, stateB, evidence } = state;
        const archiveObligation = path.join(transaction, `abandoned-obligation-${oldDispatchId}.json`);
        const archiveUsage = path.join(transaction, `abandoned-usage-${oldDispatchId}.json`);
        writeExact(archiveObligation, obligationBytes);
        writeExact(archiveUsage, bytes(renewalArchivePayload({
            paperId: options.paperId, runId, manifestSha256,
            oldDispatchId, oldStartedAt: marker.value.startedAt,
            dispatchFileSha256: sha(dispatchBytes),
            priorObligationFileSha256: sha(obligationBytes),
            usageEvents: evidence.events
        })));
        if (!stateB) {
            writeExact(archiveDispatch, dispatchBytes);
            fs.unlinkSync(dispatchFile);
        }
        if (state.partialRecovery) {
            writeExact(path.join(transaction, `abandoned-analysis-recovery-${oldDispatchId}.json`), state.partialRecovery.bytes);
            fs.unlinkSync(state.partialRecovery.path);
        }
        const newValue = { ...marker.value, dispatchId: crypto.randomUUID(), startedAt: new Date().toISOString() };
        const newBytes = bytes({ ...newValue, stateSha256: runner.stableHash(newValue) });
        recovery.replaceCAS(markerFile, marker.sha, newBytes);
        const updated = guard.marker(files.historicalDirectRewriteExecutionDir, runId);
        if (!updated || updated.value.status !== 'pending' || updated.value.dispatchId !== newValue.dispatchId) {
            throw new Error('开立新派发轮后的义务状态校验失败');
        }
        return { newDispatchId: newValue.dispatchId, newStartedAt: newValue.startedAt };
    }, { recoveryPolicy: engine.LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY });

    Object.assign(summary, { newDispatchId: applied.newDispatchId, newStartedAt: applied.newStartedAt });
    const { recoverPaperLocks } = require('./recover-paper-analysis-locks');
    const lockRecovery = recoverPaperLocks({ paperIds: [options.paperId] });
    if (lockRecovery.skipped.length) {
        throw new Error('旧论文分析锁无法确认持有进程已退出：' + JSON.stringify(lockRecovery.skipped));
    }
    summary.paperLockRecovery = lockRecovery.recovered;
    const result = await recovery.recover({
        mode: 'apply', publicationId: options.publicationId, planFile: options.planFile,
        registryFile: options.registryFile, generation: options.generation,
        routingFile: options.routingFile, manifestFile: options.manifestFile, paperId: options.paperId
    });
    return { ...summary, result };
}

if (require.main === module) main(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result, null, 2));
}).catch(error => {
    console.error('[history-review-renew] ' + require('./lib/historical-direct-rewrite-runner').safeErrorText(error));
    process.exitCode = 1;
});
module.exports = { parse };
