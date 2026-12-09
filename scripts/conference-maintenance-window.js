#!/usr/bin/env node
'use strict';

// 标准化会议 Reader 维护延续窗口准备器（替代临时 prepare-reader-maintenance-window.cjs）。
//
// 验证目标会议进程已停止且无活动锁，检查已登记的维护义务与上一耗尽窗口，
// 收集完整剩余真实失败成员集（绝不静默丢弃失败项），核验每个失败成员的
// analysis/run/source/reader-revision 与材料账本 SHA，在显式 --apply 时
// 原子写入 windows/<windowId>/manifest.json 与 baseline-progress.json。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const codec = require('./lib/protocol-codec');
const grant = require('./lib/conference-recovery-grant');
const evidence = require('./lib/conference-reader-review-maintenance-evidence');
const { inspectFileLockState } = require('./analysis-engine.js');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const WINDOW_TAG = 'conference-reader-review-maintenance-window';

const USAGE = [
    'conference-maintenance-window — 为已停止的会议 Reader 维护批次准备下一延续窗口（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:maintenance:window -- \\',
    '    (--manifest <ABS_MANIFEST_PATH> | --process-id <PROCESS_UUID> --batch-id <BATCH_UUID>) \\',
    '    [--max-rounds 3] [--reader-content-responses 6] [--reader-full-responses 2] \\',
    '    [--reader-transport-attempts 2] [--window-id <UUID_V4>] \\',
    '    [--runtime-root <ABS_PATH>] [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - 要求目标会议进程已停止（不存在 .operation.lock）且原维护义务已在 state.json 登记；',
    '  - 收集完整剩余失败成员集，绑定上一窗口 SHA、progress.json 物理 SHA 与每个失败成员的完整材料 SHA；',
    '  - 默认 --dry-run 只读核验；显式 --apply 原子写入 windows/<windowId>/manifest.json。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议 Reader 维护延续窗口被拒：${message}`), {
        code: 'CONFERENCE_MAINTENANCE_WINDOW_REJECTED'
    });
}

function readRegularBytes(filename, label, limit = MAX_JSON_BYTES) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) {
        fail(`${label} 必须是绝对路径：${String(filename)}`);
    }
    let named;
    try { named = fs.lstatSync(filename); } catch { fail(`${label} 不存在：${filename}`); }
    if (named.isSymbolicLink() || !named.isFile() || named.nlink !== 1) {
        fail(`${label} 必须是单链接普通文件（非符号链接）：${filename}`);
    }
    if (named.size < 2 || named.size > limit) fail(`${label} 大小不合法：${filename}`);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== named.size
            || opened.ino !== named.ino || opened.dev !== named.dev) {
            fail(`${label} 在打开期间发生变化：${filename}`);
        }
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== opened.size) fail(`${label} 在读取期间发生变化：${filename}`);
        return { filename, bytes, fileSha256: evidence.sha(bytes) };
    } finally {
        fs.closeSync(fd);
    }
}

function readRegularJson(filename, label, limit = MAX_JSON_BYTES) {
    const loaded = readRegularBytes(filename, label, limit);
    let value;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes));
    } catch {
        fail(`${label} 不是合法 UTF-8 JSON：${filename}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${label} 必须是 JSON 对象：${filename}`);
    }
    return { ...loaded, value };
}

function assertSelfHash(record, field, label) {
    const declared = record?.[field];
    if (!SHA_RE.test(declared || '')) fail(`${label} 缺少合法的 ${field}`);
    const body = structuredClone(record);
    delete body[field];
    if (evidence.stable(body) !== declared) fail(`${label} 的 ${field} 自校验失败`);
}

function parsePositiveInt(raw, flag, min, max) {
    if (!/^\d+$/.test(String(raw || ''))) fail(`${flag} 必须是 ${min}–${max} 的整数`);
    const num = Number(raw);
    if (!Number.isSafeInteger(num) || num < min || num > max) fail(`${flag} 必须是 ${min}–${max} 的整数`);
    return num;
}

function parseArgs(argv = []) {
    if (!Array.isArray(argv)) fail('argv 必须是数组');
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
    const values = new Map();
    const flags = new Set();
    const booleanFlags = new Set(['--dry-run', '--apply', '--json', '--help', '-h']);
    const valueFlags = new Set([
        '--manifest', '--process-id', '--process', '--batch-id',
        '--window-id', '--max-rounds', '--reader-content-responses',
        '--reader-full-responses', '--reader-transport-attempts', '--runtime-root'
    ]);

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (booleanFlags.has(arg)) {
            if (arg === '--help' || arg === '-h') return { help: true };
            if (flags.has(arg)) fail(`参数重复：${arg}`);
            flags.add(arg);
            continue;
        }
        if (valueFlags.has(arg)) {
            const val = argv[i + 1];
            if (val === undefined || val.startsWith('--')) fail(`参数 ${arg} 缺少取值`);
            if (values.has(arg)) fail(`参数重复：${arg}`);
            values.set(arg, val);
            i += 1;
            continue;
        }
        fail(`未知参数：${arg}\n\n${USAGE}`);
    }

    if (flags.has('--dry-run') && flags.has('--apply')) {
        fail('--dry-run 与 --apply 不能同时指定');
    }

    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) {
        fail('--runtime-root 必须是绝对路径');
    }

    let manifestPath = values.get('--manifest') || null;
    const processId = values.get('--process-id') || values.get('--process') || null;
    const batchId = values.get('--batch-id') || null;

    if (manifestPath) {
        if (!path.isAbsolute(manifestPath) || manifestPath.includes('\0')) {
            fail('--manifest 必须是绝对路径');
        }
    } else {
        if (!UUID_RE.test(processId || '') || !UUID_RE.test(batchId || '')) {
            fail('必须提供 --manifest <ABS_PATH>，或同时提供合法的 --process-id 与 --batch-id');
        }
        manifestPath = path.join(runtimeRoot, 'conference-processes', processId,
            'review-reader-maintenance', batchId, 'manifest.json');
    }

    const windowId = values.get('--window-id') || null;
    if (windowId && !UUID_RE.test(windowId)) fail('--window-id 必须是合法的 UUID v4');

    return {
        manifestPath,
        processId,
        batchId,
        windowId,
        runtimeRoot,
        limits: {
            maxRounds: values.has('--max-rounds')
                ? parsePositiveInt(values.get('--max-rounds'), '--max-rounds', 1, 10) : 3,
            readerContentResponses: values.has('--reader-content-responses')
                ? parsePositiveInt(values.get('--reader-content-responses'), '--reader-content-responses', 1, 20) : 6,
            readerFullResponses: values.has('--reader-full-responses')
                ? parsePositiveInt(values.get('--reader-full-responses'), '--reader-full-responses', 1, 10) : 2,
            readerTransportAttempts: values.has('--reader-transport-attempts')
                ? parsePositiveInt(values.get('--reader-transport-attempts'), '--reader-transport-attempts', 1, 5) : 2
        },
        apply: flags.has('--apply'),
        json: flags.has('--json')
    };
}

function assertProcessStopped(processDirectory) {
    const operationBase = path.join(processDirectory, '.operation');
    const lockPath = `${operationBase}.lock`;
    let lockStat = null;
    try {
        lockStat = fs.lstatSync(lockPath);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (lockStat) {
        fail(`目标会议进程仍存在活动操作锁，请先等待或按锁回收规则处理：${lockPath}`);
    }
    const inspected = inspectFileLockState(operationBase);
    if (inspected?.exists) {
        fail(`目标会议进程操作锁尚未释放：${lockPath}`);
    }
}

function resolveRegisteredWindowChain(windowsDir, baseManifestSha256) {
    if (!fs.existsSync(windowsDir)) return [];
    const entries = fs.readdirSync(windowsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const registered = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !UUID_RE.test(entry.name)) continue;
        const winDir = path.join(windowsDir, entry.name);
        const regPath = path.join(winDir, 'registration.json');
        if (!fs.existsSync(regPath)) continue;
        const winManifest = readRegularJson(path.join(winDir, 'manifest.json'), `前序窗口 manifest (${entry.name})`);
        assertSelfHash(winManifest.value, 'manifestSha256', `前序窗口 ${entry.name}`);
        if (winManifest.value.windowId !== entry.name) {
            fail(`前序窗口目录名与 windowId 不符：${entry.name}`);
        }
        if (winManifest.value.baseManifestSha256 !== baseManifestSha256) {
            fail(`前序窗口 ${entry.name} 的 baseManifestSha256 与维护清单不一致`);
        }
        registered.push(winManifest.value);
    }

    const chain = [];
    let expectedPrevId = null;
    let expectedPrevSha = null;
    while (chain.length < registered.length) {
        const matches = registered.filter(w => w.previousWindowId === expectedPrevId);
        if (matches.length !== 1) {
            fail(`已登记的维护窗口链断裂或分叉（previousWindowId=${String(expectedPrevId)} 命中 ${matches.length} 项）`);
        }
        const next = matches[0];
        if ((next.previousWindowSha256 ?? null) !== expectedPrevSha) {
            fail(`前序窗口 ${next.windowId} 的 previousWindowSha256 与上一窗口 SHA 不一致`);
        }
        chain.push(next);
        expectedPrevId = next.windowId;
        expectedPrevSha = next.manifestSha256;
    }
    return chain;
}

function writeWindowAtomically(windowsDir, windowId, progressBytes, manifestBytes) {
    fs.mkdirSync(windowsDir, { recursive: true, mode: 0o700 });
    const targetDir = path.join(windowsDir, windowId);
    let existingStat = null;
    try {
        existingStat = fs.lstatSync(targetDir);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (existingStat) fail(`窗口目录已存在（或为符号链接），拒绝覆盖：${targetDir}`);
    const stagingDir = path.join(windowsDir, `.${windowId}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(stagingDir, { mode: 0o700 });
    try {
        for (const [name, bytes] of [['baseline-progress.json', progressBytes], ['manifest.json', manifestBytes]]) {
            const dest = path.join(stagingDir, name);
            const fd = fs.openSync(dest,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
            try {
                fs.writeFileSync(fd, bytes);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
        }
        fs.renameSync(stagingDir, targetDir);
    } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw error;
    }
    return targetDir;
}

function buildNextCommand(state, processId, batchManifestPath, windowManifestPath) {
    const authority = state?.authority || {};
    const catalog = authority.catalogName || '<CATALOG.json>';
    const report = authority.reportName || '<REPORT.json>';
    const filterId = authority.filterId || '<FILTER_UUID>';
    return `npm run conference:migrate-process -- --apply --catalog ${catalog} --report ${report} --filter ${filterId} --from ${processId} --reader-review-feedback ${batchManifestPath} --reader-review-window ${windowManifestPath}`;
}

function prepareMaintenanceWindow(options) {
    const batchManifestLoaded = readRegularJson(options.manifestPath, '维护批次 manifest.json');
    const manifest = batchManifestLoaded.value;
    assertSelfHash(manifest, 'manifestSha256', '维护批次 manifest.json');
    if (!codec.hasValidHeader(manifest, 'conference-reader-review-maintenance-batch')) {
        fail('manifest.json 不是合法的 conference-reader-review-maintenance-batch 格式');
    }

    if (!UUID_RE.test(manifest.processId || '')) {
        fail(`manifest.json 的 processId 不是合法 UUID v4：${String(manifest.processId)}`);
    }
    if (!UUID_RE.test(manifest.batchId || '')) {
        fail(`manifest.json 的 batchId 不是合法 UUID v4：${String(manifest.batchId)}`);
    }

    const resolvedManifestPath = path.resolve(options.manifestPath);
    if (path.basename(resolvedManifestPath) !== 'manifest.json') {
        fail(`--manifest 必须指向名为 manifest.json 的文件：${resolvedManifestPath}`);
    }
    const batchDir = path.dirname(resolvedManifestPath);
    const maintenanceDir = path.dirname(batchDir);
    const processDirectory = path.dirname(maintenanceDir);
    const manifestProcessesRoot = path.dirname(processDirectory);
    const expectedProcessesRoot = path.resolve(options.runtimeRoot, 'conference-processes');

    if (path.basename(batchDir) !== manifest.batchId) {
        fail(`manifest.json 所在批次目录名与 manifest.batchId (${manifest.batchId}) 不一致`);
    }
    if (path.basename(maintenanceDir) !== 'review-reader-maintenance') {
        fail('manifest.json 必须位于 review-reader-maintenance/<batchId>/manifest.json 路径下');
    }
    if (path.basename(processDirectory) !== manifest.processId) {
        fail(`manifest.json 不位于对应 processId (${manifest.processId}) 的 review-reader-maintenance 目录下`);
    }
    if (path.basename(manifestProcessesRoot) !== 'conference-processes') {
        fail(`manifest.json 必须位于 ${expectedProcessesRoot} 下`);
    }
    for (const [dirPath, label] of [
        [expectedProcessesRoot, 'conference-processes 根目录'],
        [manifestProcessesRoot, 'manifest 所属 conference-processes 目录'],
        [processDirectory, '会议进程目录'],
        [maintenanceDir, 'review-reader-maintenance 目录'],
        [batchDir, '维护批次目录']
    ]) {
        let st;
        try { st = fs.lstatSync(dirPath); } catch { fail(`${label} 不存在：${dirPath}`); }
        if (st.isSymbolicLink() || !st.isDirectory()) {
            fail(`${label} 必须是真实目录（非符号链接）：${dirPath}`);
        }
    }
    if (fs.realpathSync(manifestProcessesRoot) !== fs.realpathSync(expectedProcessesRoot)) {
        fail(`manifest.json 超出 --runtime-root (${expectedProcessesRoot}) 范围：${resolvedManifestPath}`);
    }
    if (options.processId && options.processId !== manifest.processId) {
        fail(`--process-id 与 manifest.processId 不一致`);
    }
    if (options.batchId && options.batchId !== manifest.batchId) {
        fail(`--batch-id 与 manifest.batchId 不一致`);
    }

    assertProcessStopped(processDirectory);

    const stateLoaded = readRegularJson(path.join(processDirectory, 'state.json'), '会议进程 state.json');
    const state = stateLoaded.value;
    assertSelfHash(state, 'stateSha256', 'state.json');

    const obligationMatch = (state.readerReviewMaintenanceObligations || []).some(row => (
        row?.batchId === manifest.batchId
        && row?.manifestSha256 === manifest.manifestSha256
        && (!row.manifestFileSha256 || row.manifestFileSha256 === batchManifestLoaded.fileSha256)
    ));
    if (!obligationMatch) {
        fail('当前进程 state.json 中未登记与该 manifest.json 精确匹配的维护义务');
    }

    if (fs.existsSync(path.join(batchDir, 'adoption.json'))) {
        fail('该维护批次已完成采纳（adoption.json 已存在），不能追加新窗口');
    }

    const windowsDir = path.join(batchDir, 'windows');
    const chain = resolveRegisteredWindowChain(windowsDir, manifest.manifestSha256);
    const previous = chain.at(-1) || null;

    const executionRoot = path.join(options.runtimeRoot, 'conference-analysis-executions');
    const failed = [];
    const completed = [];

    for (const member of manifest.members || []) {
        const predecessor = chain.findLast(win => (win.members || []).some(entry => entry.paperId === member.paperId));
        const executionId = predecessor
            ? predecessor.members.find(entry => entry.paperId === member.paperId).expectedExecutionId
            : member.executionId;
        if (!UUID_RE.test(executionId || '')) {
            fail(`成员 ${member.paperId} 缺少合法执行 UUID`);
        }
        const execDir = path.join(executionRoot, executionId);
        const analysisLoaded = readRegularJson(path.join(execDir, 'analysis.json'), `成员 ${member.paperId} analysis.json`);
        const runLoaded = readRegularJson(path.join(execDir, 'run.json'), `成员 ${member.paperId} run.json`);
        const analysis = analysisLoaded.value;
        const run = runLoaded.value;

        if (analysis.status === 'complete') {
            completed.push({ paperId: member.paperId, executionId });
            continue;
        }
        if (analysis.status !== 'partial'
            || run.status === 'running'
            || !(analysis.readerRevisionProgress?.attempts > 0)
            || !Array.isArray(analysis.readerRevisionProgress?.failures)
            || analysis.readerRevisionProgress.failures.length === 0) {
            fail(`未完成成员 ${member.paperId}（execution=${executionId}）没有已结算的真实 Reader 失败记录`);
        }
        const sourceLoaded = readRegularBytes(path.join(execDir, 'source.json'), `成员 ${member.paperId} source.json`);
        const revisionLoaded = readRegularBytes(path.join(execDir, 'reader-revision.json'), `成员 ${member.paperId} reader-revision.json`);
        const materials = grant.recoveryWindowMaterials(executionRoot, executionId);
        const materialFields = {
            materialsSha256: materials.materialsSha256,
            ledgerFileSha256: materials.ledgerFileSha256 ?? null
        };

        failed.push({
            paperId: member.paperId,
            failedExecutionId: executionId,
            failedAnalysisFileSha256: analysisLoaded.fileSha256,
            failedRunFileSha256: runLoaded.fileSha256,
            failedSourceFileSha256: sourceLoaded.fileSha256,
            failedRevisionFileSha256: revisionLoaded.fileSha256,
            ...materialFields
        });
    }

    if (failed.length === 0) {
        fail('该维护批次没有剩余未完成的真实 Reader 失败成员，无须开设延续窗口');
    }

    const progressLoaded = readRegularBytes(path.join(batchDir, 'progress.json'), '维护进度 progress.json');
    const windowId = options.windowId || crypto.randomUUID();
    const body = {
        ...codec.recordHeader(WINDOW_TAG, WINDOW_TAG),
        processId: manifest.processId,
        batchId: manifest.batchId,
        windowId,
        baseManifestSha256: manifest.manifestSha256,
        previousWindowId: previous?.windowId || null,
        previousWindowSha256: previous?.manifestSha256 || null,
        baselineProgressFileSha256: progressLoaded.fileSha256,
        limits: options.limits,
        members: failed
    };

    const windowFormat = grant.windowFormatForRecord(body, WINDOW_TAG);
    for (const member of failed) {
        member.expectedExecutionId = grant.grantedRecoveryExecutionId(
            windowId,
            member.failedExecutionId,
            member.failedAnalysisFileSha256,
            windowFormat
        );
    }

    const windowManifest = { ...body, manifestSha256: evidence.stable(body) };
    const manifestBytes = Buffer.from(`${JSON.stringify(windowManifest, null, 2)}\n`, 'utf8');
    const windowManifestPath = path.join(windowsDir, windowId, 'manifest.json');
    const nextCommand = buildNextCommand(state, manifest.processId, options.manifestPath, windowManifestPath);

    let applied = false;
    if (options.apply) {
        writeWindowAtomically(windowsDir, windowId, progressLoaded.bytes, manifestBytes);
        applied = true;
    }

    return {
        applied,
        dryRun: !applied,
        processId: manifest.processId,
        batchId: manifest.batchId,
        windowId,
        windowIndex: chain.length + 1,
        previousWindowId: previous?.windowId || null,
        previousWindowSha256: previous?.manifestSha256 || null,
        manifestPath: windowManifestPath,
        manifestSha256: windowManifest.manifestSha256,
        completedCount: completed.length,
        failedCount: failed.length,
        members: failed.map(row => ({
            paperId: row.paperId,
            failedExecutionId: row.failedExecutionId,
            expectedExecutionId: row.expectedExecutionId
        })),
        nextCommand,
        manifest: windowManifest
    };
}

function formatSummary(result) {
    const mode = result.applied ? '已写入' : '只读预检（--dry-run）';
    return [
        `[conference-maintenance-window] ${mode} | process=${result.processId} | batch=${result.batchId}`,
        `  windowId=${result.windowId}（第 ${result.windowIndex} 个延续窗口）| manifestSha256=${result.manifestSha256}`,
        `  已完成成员=${result.completedCount} | 本窗剩余失败成员=${result.failedCount}`,
        `  manifest=${result.manifestPath}`,
        `  下一步命令：${result.nextCommand}`
    ].join('\n');
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime(path.basename(__filename));
    const options = parseArgs(argv);
    if (options.help) {
        process.stdout.write(`${USAGE}\n`);
        return { help: true };
    }
    const result = prepareMaintenanceWindow(options);
    if (options.json) {
        const { manifest: _omit, ...printable } = result;
        process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
    } else {
        process.stdout.write(`${formatSummary(result)}\n`);
    }
    return result;
}

module.exports = {
    USAGE,
    WINDOW_TAG,
    parseArgs,
    prepareMaintenanceWindow,
    formatSummary,
    main
};

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`[conference-maintenance-window] ${error.message}`);
        process.exitCode = 1;
    }
}
