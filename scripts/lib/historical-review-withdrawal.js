'use strict';

// 受控撤回已耗尽、中断或放弃的历史拒稿恢复义务。
// 只归档并移走 pending 标记与原派发记录，让恢复前已暂存的基线重新可见；
// 不改登记表、不签新通过、不删除旧候选/失败/费用证据，也不复用旧响应。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const runner = require('./historical-direct-rewrite-runner');
const guard = require('./historical-review-obligation');
const renewal = require('./historical-review-renewal');
const primitives = require('./publication-file-primitives');

const CONTRACT = 'historical-direct-review-withdrawal-v1';
const ARCHIVE_DIRNAME = 'review-withdrawals';
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const stableHash = runner.stableHash;

function regularFile(filename, label) {
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new Error(`${label}不是单一硬链接普通文件：${filename}`);
    }
    const bytes = fs.readFileSync(filename);
    return { bytes, sha256: sha256(bytes) };
}

function walkFiles(directory, runDir, out) {
    const names = fs.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of names) {
        const full = path.join(directory, entry.name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) throw new Error(`撤回证据不允许符号链接：${full}`);
        if (stat.isDirectory()) walkFiles(full, runDir, out);
        else if (stat.isFile()) {
            out.push({
                path: full,
                relativePath: path.relative(runDir, full).split(path.sep).join('/'),
                sha256: regularFile(full, '旧恢复证据').sha256
            });
        } else throw new Error(`撤回证据包含非常规文件：${full}`);
    }
}

function parse(argv) {
    const usage = 'history:review:withdraw -- withdraw --plan-file ABS --registry-file ABS --generation N --paper-id arxiv:... --reason TEXT [--dry-run]';
    if (!Array.isArray(argv) || argv[0] !== 'withdraw') throw new Error(usage);
    const keys = {
        '--plan-file': 'planFile', '--registry-file': 'registryFile', '--generation': 'generation',
        '--paper-id': 'paperId', '--reason': 'reason'
    };
    const out = { mode: 'withdraw', dryRun: false };
    let index = 1;
    while (index < argv.length) {
        const flag = argv[index];
        if (flag === '--dry-run') {
            if (out.dryRun) throw new Error(usage);
            out.dryRun = true;
            index += 1;
            continue;
        }
        const key = keys[flag];
        const value = argv[index + 1];
        if (!key || value === undefined || Object.hasOwn(out, key)) throw new Error(usage);
        out[key] = value;
        index += 2;
    }
    for (const key of ['planFile', 'registryFile', 'generation', 'paperId', 'reason']) {
        if (!Object.hasOwn(out, key)) throw new Error(usage);
    }
    if (!['planFile', 'registryFile'].every(key => path.isAbsolute(out[key]) && !out[key].includes('\0'))
        || !/^[1-9]\d{0,5}$/.test(out.generation) || !/^arxiv:\d{4}\.\d{4,5}$/.test(out.paperId)
        || typeof out.reason !== 'string' || !out.reason.trim() || out.reason.trim().length > 500) {
        throw new Error(usage);
    }
    out.generation = Number(out.generation);
    out.reason = out.reason.trim();
    return out;
}

function inspectPending(options, files) {
    const planLoaded = regularFile(options.planFile, '重写计划');
    let plan;
    try { plan = JSON.parse(planLoaded.bytes.toString('utf8')); }
    catch { throw new Error('重写计划不是合法 JSON'); }
    if (!SHA.test(String(plan?.planSha256 || ''))) throw new Error('重写计划摘要无效');
    const liveRegistryFile = runner.registryPath(files.historicalDirectRewriteRegistryDir, plan, options.generation);
    if (path.resolve(options.registryFile) !== path.resolve(liveRegistryFile)) {
        throw new Error(`撤回只接受现行登记表文件：${liveRegistryFile}`);
    }
    const registryLoaded = regularFile(options.registryFile, '现行登记表');
    let rawRegistry;
    try { rawRegistry = JSON.parse(registryLoaded.bytes.toString('utf8')); }
    catch { throw new Error('现行登记表不是合法 JSON'); }
    const registry = runner.normalizeRegistry(rawRegistry, plan);
    const entry = registry.entries.find(item => item.paperId === options.paperId);
    if (!entry) throw new Error(`计划登记表中找不到 ${options.paperId}`);
    if (entry.status !== 'staged') throw new Error(`撤回只接受仍暂存的恢复前基线，当前状态为 ${entry.status}`);
    const baselineAnalysisFileSha256 = entry.analysis?.analysisFileSha256;
    if (!SHA.test(String(baselineAnalysisFileSha256 || ''))) throw new Error('恢复前基线缺少分析文件摘要');

    const executionRoot = files.historicalDirectRewriteExecutionDir;
    const runDir = path.join(executionRoot, entry.runId);
    const markerFile = path.join(runDir, 'review-obligation.json');
    const marker = guard.marker(executionRoot, entry.runId);
    if (!marker) throw new Error('没有未结的历史拒稿恢复义务可撤回');
    const state = marker.value;
    if (state.status !== 'pending') throw new Error('只有 pending 的恢复义务可撤回；已采纳结果不得撤回');
    if (state.paperId !== options.paperId || state.runId !== entry.runId) throw new Error('未结义务与目标论文或运行不符');
    if (state.parentFileSha256 !== baselineAnalysisFileSha256) throw new Error('现行暂存稿不是恢复前基线（父稿已被替换），拒绝撤回');
    if (!entry.source || state.sourceRunIdentitySha256 !== entry.source.sourceRunIdentitySha256
        || state.sourceSnapshotSha256 !== entry.source.sourceSnapshotSha256) {
        throw new Error('恢复前基线的来源身份不符，拒绝撤回');
    }
    const markerLoaded = regularFile(markerFile, '未结恢复义务标记');
    if (markerLoaded.sha256 !== marker.sha) throw new Error('未结恢复义务标记在核对后变化');

    const dispatches = [];
    const evidence = [];
    const scopes = fs.readdirSync(runDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && SHA.test(entry.name))
        .map(entry => entry.name).sort();
    for (const scope of scopes) {
        const corrections = path.join(runDir, scope, 'review-corrections');
        if (!fs.existsSync(corrections)) continue;
        if (!fs.lstatSync(corrections).isDirectory()) throw new Error('旧恢复目录结构异常');
        const manifests = fs.readdirSync(corrections, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && SHA.test(entry.name))
            .map(entry => entry.name).sort();
        for (const manifestSha of manifests) {
            const transaction = path.join(corrections, manifestSha);
            const readyFile = path.join(transaction, 'ready.json');
            // Only this pending obligation's candidate blocks withdrawal. A prior
            // manifest's ready.json belongs to an adopted parent round and is kept
            // as historical evidence; it cannot be committed for the current obligation.
            if (manifestSha === state.manifestSha256 && fs.existsSync(readyFile)) {
                throw new Error('本义务已存在 ready.json 可采纳候选，请走原 apply 入口，不能撤回');
            }
            const dispatchFile = path.join(transaction, 'dispatch.json');
            if (fs.existsSync(dispatchFile)) {
                const loaded = regularFile(dispatchFile, '旧派发记录');
                let dispatch;
                try { dispatch = JSON.parse(loaded.bytes.toString('utf8')); }
                catch { throw new Error(`旧派发记录不是合法 JSON：${dispatchFile}`); }
                if (manifestSha === state.manifestSha256) {
                    if (dispatch.runId !== state.dispatchId || dispatch.paperId !== state.paperId
                        || dispatch.createdAt !== state.startedAt || dispatch.manifestSha256 !== manifestSha) {
                        throw new Error('当前未结义务与原派发记录不一致，拒绝撤回');
                    }
                    dispatches.push({
                        manifestSha256: manifestSha, scopeSha256: scope, originalPath: dispatchFile,
                        bytes: loaded.bytes, sha256: loaded.sha256, dispatchId: dispatch.runId
                    });
                }
            }
            const filesInTransaction = [];
            walkFiles(transaction, runDir, filesInTransaction);
            for (const item of filesInTransaction) {
                const relativeInTransaction = path.relative(transaction, item.path).split(path.sep).join('/');
                // Prior accepted rounds keep their original ready/dispatch proofs in
                // place. Only the current pending obligation's own dispatch and ready
                // participate in the withdrawal transaction.
                if (relativeInTransaction === 'ready.json') continue;
                if (relativeInTransaction === 'dispatch.json' && manifestSha === state.manifestSha256) continue;
                evidence.push(item);
            }
        }
    }
    if (!dispatches.some(item => item.manifestSha256 === state.manifestSha256)) {
        throw new Error('缺少与当前未结义务匹配的 dispatch.json，拒绝撤回');
    }

    let usage = { dispatchId: state.dispatchId, startedAt: state.startedAt, events: [], blocked: [], scannedDays: [] };
    if (files.llmUsageDir) {
        const collected = renewal.collectUsageEvidence({
            usageDir: files.llmUsageDir, dispatchId: state.dispatchId, earliestIso: state.startedAt
        });
        usage = { ...usage, events: collected.events, blocked: collected.blocked, scannedDays: collected.scannedDays };
    }
    return {
        plan, registry, registryLoaded, entry, executionRoot, runDir, markerFile, marker, state,
        markerLoaded, baselineAnalysisFileSha256, dispatches, evidence, usage
    };
}

async function run(options, dependencies = {}) {
    if (!options || options.mode !== 'withdraw' || typeof options.paperId !== 'string' || !options.reason) {
        throw new Error('撤回参数不完整');
    }
    const files = dependencies.files || require('../config').FILES;
    const engine = dependencies.engine || require('../analysis-engine');
    const now = dependencies.now || (() => new Date());
    const first = inspectPending(options, files);
    const withdrawalId = crypto.randomUUID();
    const archiveDir = path.join(first.runDir, ARCHIVE_DIRNAME, first.state.dispatchId);
    const priorStateFile = path.join(first.runDir, first.state.sourceRunIdentitySha256,
        'review-corrections', first.state.manifestSha256, 'prior-state.json');
    const restoresPriorAccepted = fs.existsSync(priorStateFile);
    const summary = {
        action: 'withdraw', status: 'withdrawn', dryRun: Boolean(options.dryRun),
        withdrawalId, paperId: options.paperId, runId: first.entry.runId, generation: options.generation,
        dispatchId: first.state.dispatchId, baselineAnalysisFileSha256: first.baselineAnalysisFileSha256,
        archiveDir, dispatches: first.dispatches.length, evidenceFiles: first.evidence.length,
        usageEvents: first.usage.events.length, restoresPriorAccepted
    };
    if (options.dryRun) return { ...summary, wouldWithdraw: true };

    const lockTarget = runner.operationLockTarget(files.historicalDirectRewriteRegistryDir, first.plan, options.generation);
    return engine.withFileLock(lockTarget, async () => {
        const current = inspectPending(options, files);
        if (current.registryLoaded.sha256 !== first.registryLoaded.sha256 || current.marker.sha !== first.marker.sha) {
            throw new Error('撤回期间登记表或未结义务发生变化，拒绝继续');
        }
        if (fs.existsSync(archiveDir)) throw new Error(`撤回归档目录已存在，拒绝覆盖：${archiveDir}`);
        const priorAccepted = restoresPriorAccepted ? (() => {
            const loaded = regularFile(priorStateFile, '恢复前已采纳状态');
            let value;
            try { value = JSON.parse(loaded.bytes.toString('utf8')); }
            catch { throw new Error('恢复前已采纳状态不是合法 JSON'); }
            const { stateSha256, ...body } = value || {};
            if (stateSha256 !== stableHash(body) || body.contract !== 'historical-direct-review-obligation-v1'
                || body.status !== 'accepted' || body.runId !== current.entry.runId
                || body.paperId !== options.paperId || body.generation !== current.state.generation - 1
                || body.sourceRunIdentitySha256 !== current.entry.source.sourceRunIdentitySha256
                || body.sourceSnapshotSha256 !== current.entry.source.sourceSnapshotSha256
                || body.acceptedFileSha256 !== current.baselineAnalysisFileSha256) {
                throw new Error('恢复前已采纳状态与当前父稿或来源不一致，拒绝撤回');
            }
            return { file: priorStateFile, loaded, stateSha256 };
        })() : null;
        if (!priorAccepted) {
            for (const scopeName of fs.readdirSync(current.runDir, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && SHA.test(entry.name)).map(entry => entry.name)) {
                const corrections = path.join(current.runDir, scopeName, 'review-corrections');
                if (!fs.existsSync(corrections)) continue;
                for (const manifestSha of fs.readdirSync(corrections).filter(name => SHA.test(name))) {
                    if (manifestSha === current.state.manifestSha256) continue;
                    const directory = path.join(corrections, manifestSha);
                    if (['dispatch.json', 'ready.json'].some(name => fs.existsSync(path.join(directory, name)))) {
                        throw new Error('存在其它历史轮的派发/候选证据但缺少 prior-state.json，撤回后无法保持 guard 状态');
                    }
                }
            }
        }
        fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
        const obligationArchive = path.join(archiveDir, 'review-obligation.withdrawn.json');
        primitives.writeExact(obligationArchive, current.markerLoaded.bytes);
        let priorArchive = null;
        if (priorAccepted) {
            priorArchive = path.join(archiveDir, 'prior-accepted-state.json');
            primitives.writeExact(priorArchive, priorAccepted.loaded.bytes);
        }
        const archivedDispatches = [];
        for (const dispatch of current.dispatches) {
            const archivedPath = path.join(archiveDir, `${dispatch.manifestSha256}.dispatch.json`);
            primitives.writeExact(archivedPath, dispatch.bytes);
            archivedDispatches.push({
                manifestSha256: dispatch.manifestSha256, scopeSha256: dispatch.scopeSha256,
                dispatchId: dispatch.dispatchId, originalPath: dispatch.originalPath,
                archivedPath, sha256: dispatch.sha256
            });
        }
        const withdrawnAt = now().toISOString();
        const body = {
            contract: CONTRACT,
            status: 'withdrawn',
            withdrawalId,
            paperId: options.paperId,
            runId: current.entry.runId,
            generation: options.generation,
            withdrawnAt,
            reason: options.reason,
            registry: {
                file: path.resolve(options.registryFile),
                fileSha256: current.registryLoaded.sha256,
                registrySha256: current.registry.registrySha256,
                entrySha256: stableHash(current.entry),
                baselineAnalysisFileSha256: current.baselineAnalysisFileSha256
            },
            obligation: {
                contract: current.state.contract,
                originalPath: current.markerFile,
                archivedPath: obligationArchive,
                sha256: current.marker.sha,
                state: current.state
            },
            priorAcceptedState: priorAccepted ? {
                file: priorAccepted.file, archivedPath: priorArchive, sha256: priorAccepted.loaded.sha256,
                stateSha256: priorAccepted.stateSha256, restored: true
            } : null,
            dispatches: archivedDispatches,
            evidence: current.evidence,
            usage: current.usage
        };
        const record = { ...body, withdrawalSha256: stableHash(body) };
        const withdrawalFile = path.join(archiveDir, 'withdrawal.json');
        primitives.writeExact(withdrawalFile, json(record));

        // 归档字节先核对，再移走原位置的标记与派发记录。任何删除前都保留完整旧证。
        for (const dispatch of current.dispatches) {
            const archived = regularFile(path.join(archiveDir, `${dispatch.manifestSha256}.dispatch.json`), '归档旧派发');
            if (archived.sha256 !== dispatch.sha256 || !archived.bytes.equals(dispatch.bytes)) {
                throw new Error('归档旧派发字节不符，停止撤回');
            }
        }
        if (regularFile(obligationArchive, '归档旧义务').sha256 !== current.marker.sha) {
            throw new Error('归档旧义务字节不符，停止撤回');
        }
        for (const dispatch of current.dispatches) fs.unlinkSync(dispatch.originalPath);
        fs.unlinkSync(current.markerFile);
        if (priorAccepted) {
            primitives.writeExact(current.markerFile, priorAccepted.loaded.bytes);
            if (regularFile(current.markerFile, '恢复后的此前已采纳状态').sha256 !== priorAccepted.loaded.sha256) {
                throw new Error('撤回后未能原样恢复此前已采纳状态，停止');
            }
        } else if (guard.marker(current.executionRoot, current.entry.runId) !== null) {
            throw new Error('撤回后仍发现未结义务标记，停止');
        }
        return {
            ...summary,
            withdrawalId, withdrawnAt, withdrawalFile, withdrawalSha256: record.withdrawalSha256,
            archiveDir, dispatches: archivedDispatches.length, evidenceFiles: current.evidence.length,
            usageEvents: current.usage.events.length, status: 'withdrawn', restoresPriorAccepted
        };
    }, { recoveryPolicy: engine.LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY });
}

module.exports = { parse, run, CONTRACT, ARCHIVE_DIRNAME };
