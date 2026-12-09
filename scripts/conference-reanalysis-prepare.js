#!/usr/bin/env node
'use strict';

// 标准化会议审查失败受控重分析清单准备器（替代临时 build-*-second-review-recovery.cjs）。
//
// 验证目标会议进程已停止且无活动锁，绑定封存 generation.json 与真实完整的
// content 审查失败记录（单篇或汇总页），构造严格符合
// conference-review-reanalysis-manifest-v1 的清单并调用
// conference-review-reanalysis.js 的 loadAndValidateManifest 完成全量自检；
// 默认 --dry-run 只读核验，显式 --apply 原子落盘（0600）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const reanalysis = require('./lib/conference-review-reanalysis.js');
const processApi = require('./lib/conference-process.js');
const { inspectFileLockState } = require('./analysis-engine.js');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONFERENCE_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const MAX_JSON_BYTES = 64 * 1024 * 1024;

const USAGE = [
    'conference-reanalysis-prepare — 准备受控会议审查失败重分析清单（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:reanalysis:prepare -- \\',
    '    --conference <CONFERENCE_ID> --process-id <PROCESS_UUID> \\',
    '    (--targets-file <ABS_JSON> | --paper-ids <ID1,ID2> --failure-sha <SHA256> --reason <TEXT>) \\',
    '    [--generation-file <ABS_PATH>] [--base-generation-sha <SHA256>] \\',
    '    [--batch-sha <REVIEW_BATCH_SHA256>] [--out <ABS_PATH>] \\',
    '    [--runtime-root <ABS_PATH>] [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - 验证进程已停止（无 .operation.lock）、旧分析文件 SHA、封存 generation 与真实 content 拒稿；',
    '  - 构造 conference-review-reanalysis-manifest-v1 并通过 loadAndValidateManifest() 全量自检；',
    '  - 默认 --dry-run 不写磁盘；显式 --apply 原子写入 --out（默认落于进程目录 review-reanalysis/）。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议审查重分析清单准备被拒：${message}`), {
        code: 'CONFERENCE_REANALYSIS_PREPARE_REJECTED'
    });
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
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
        return { filename, bytes, sha256: sha256(bytes) };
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
    return { ...loaded, value };
}

function assertSelfHash(record, field, label) {
    const declared = record?.[field];
    if (!SHA_RE.test(declared || '')) fail(`${label} 缺少合法的 ${field}`);
    const body = structuredClone(record);
    delete body[field];
    if (processApi.stableHash(body) !== declared) fail(`${label} 的 ${field} 自校验失败`);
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
        fail(`目标会议进程仍存在活动操作锁：${lockPath}`);
    }
    const inspected = inspectFileLockState(operationBase);
    if (inspected?.exists) {
        fail(`目标会议进程操作锁尚未释放：${lockPath}`);
    }
}

function parseArgs(argv = []) {
    if (!Array.isArray(argv)) fail('argv 必须是数组');
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
    const values = new Map();
    const flags = new Set();
    const booleanFlags = new Set(['--dry-run', '--apply', '--json', '--help', '-h']);
    const valueFlags = new Set([
        '--conference', '--conference-id', '--process-id', '--process',
        '--generation-file', '--base-generation-sha', '--batch-sha',
        '--targets-file', '--paper-ids', '--failure-sha', '--reason',
        '--out', '--runtime-root'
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

    if (flags.has('--dry-run') && flags.has('--apply')) fail('--dry-run 与 --apply 不能同时指定');

    const conferenceId = values.get('--conference') || values.get('--conference-id');
    if (values.has('--conference') && values.has('--conference-id')
        && values.get('--conference') !== values.get('--conference-id')) {
        fail('--conference 与 --conference-id 不一致');
    }
    if (!CONFERENCE_RE.test(conferenceId || '')) fail('--conference 必须是合法会议标识');

    const processId = values.get('--process-id') || values.get('--process');
    if (values.has('--process-id') && values.has('--process')
        && values.get('--process-id') !== values.get('--process')) {
        fail('--process-id 与 --process 不一致');
    }
    if (!UUID_RE.test(processId || '')) fail('--process-id 必须是合法 UUID v4');

    const generationFile = values.get('--generation-file') || null;
    if (generationFile && (!path.isAbsolute(generationFile) || generationFile.includes('\0'))) {
        fail('--generation-file 必须是绝对路径');
    }
    const baseGenerationSha = values.get('--base-generation-sha') || null;
    if (baseGenerationSha && !SHA_RE.test(baseGenerationSha)) {
        fail('--base-generation-sha 必须是 64 位小写 SHA-256');
    }
    const batchSha = values.get('--batch-sha') || null;
    if (batchSha && !SHA_RE.test(batchSha)) {
        fail('--batch-sha 必须是 64 位小写 SHA-256');
    }

    const targetsFile = values.get('--targets-file') || null;
    const rawPaperIds = values.get('--paper-ids') || null;
    if (targetsFile && rawPaperIds) fail('--targets-file 与 --paper-ids 不能同时指定');
    if (!targetsFile && !rawPaperIds) fail('必须提供 --targets-file 或 --paper-ids');
    if (targetsFile && (!path.isAbsolute(targetsFile) || targetsFile.includes('\0'))) {
        fail('--targets-file 必须是绝对路径');
    }

    let paperIds = null;
    if (rawPaperIds) {
        paperIds = rawPaperIds.split(',').map(s => s.trim()).filter(Boolean);
        if (!paperIds.length || new Set(paperIds).size !== paperIds.length) {
            fail('--paper-ids 必须为去重后的非空论文 ID 列表');
        }
    }

    const failureSha = values.get('--failure-sha') || null;
    if (failureSha && !SHA_RE.test(failureSha)) fail('--failure-sha 必须是 64 位小写 SHA-256');
    const reason = values.get('--reason') || null;

    const out = values.get('--out') || null;
    if (out && (!path.isAbsolute(out) || out.includes('\0') || path.extname(out) !== '.json')) {
        fail('--out 必须是 .json 结尾的绝对路径');
    }

    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) {
        fail('--runtime-root 必须是绝对路径');
    }

    return {
        conferenceId,
        processId,
        generationFile,
        baseGenerationSha,
        batchSha,
        targetsFile,
        paperIds,
        failureSha,
        reason,
        out,
        runtimeRoot,
        apply: flags.has('--apply'),
        json: flags.has('--json')
    };
}

function resolveGeneration(options) {
    const pubDir = path.join(options.runtimeRoot, 'conference-publications', options.conferenceId, options.processId);
    if (options.generationFile) {
        const loaded = readRegularJson(options.generationFile, '封存 generation.json');
        assertSelfHash(loaded.value, 'generationSha256', 'generation.json');
        if (options.baseGenerationSha && loaded.value.generationSha256 !== options.baseGenerationSha) {
            fail('--generation-file 的 generationSha256 与 --base-generation-sha 不一致');
        }
        return loaded;
    }
    if (!fs.existsSync(pubDir)) fail(`会议发布目录不存在：${pubDir}`);
    if (options.baseGenerationSha) {
        const names = fs.readdirSync(pubDir).filter(name => (
            name === 'generation.json' || /^generation\.superseded-[a-f0-9]{12}\.json$/.test(name)
        )).sort();
        for (const name of names) {
            const loaded = readRegularJson(path.join(pubDir, name), `生成记录 ${name}`);
            try { assertSelfHash(loaded.value, 'generationSha256', name); } catch { continue; }
            if (loaded.value.generationSha256 === options.baseGenerationSha) return loaded;
        }
        fail(`找不到语义 SHA=${options.baseGenerationSha} 对应的 generation 记录`);
    }
    const loaded = readRegularJson(path.join(pubDir, 'generation.json'), '封存 generation.json');
    assertSelfHash(loaded.value, 'generationSha256', 'generation.json');
    return loaded;
}

function loadTargetSpecs(options) {
    if (options.targetsFile) {
        const loaded = readRegularJson(options.targetsFile, '重分析目标清单');
        const list = Array.isArray(loaded.value)
            ? loaded.value
            : (loaded.value && typeof loaded.value === 'object' && Array.isArray(loaded.value.members)
                ? loaded.value.members : null);
        if (!list || list.length === 0) fail('--targets-file 必须是非空数组或包含非空 members 数组的对象');
        return list.map(item => {
            if (!item || typeof item !== 'object' || typeof item.paperId !== 'string' || !item.paperId.trim()) {
                fail('重分析目标条目缺少合法 paperId');
            }
            return {
                paperId: item.paperId.trim(),
                reviewFailureSha256: item.reviewFailureSha256 || options.failureSha || null,
                reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : options.reason
            };
        });
    }
    return options.paperIds.map(paperId => ({
        paperId,
        reviewFailureSha256: options.failureSha || null,
        reason: options.reason
    }));
}

function buildNextCommand(state, processId, manifestPath) {
    const authority = state?.authority || {};
    const catalog = authority.catalogName || '<CATALOG.json>';
    const report = authority.reportName || '<REPORT.json>';
    const filterId = authority.filterId || '<FILTER_UUID>';
    return `npm run conference:migrate-process -- --apply --catalog ${catalog} --report ${report} --filter ${filterId} --from ${processId} --review-reanalysis-manifest ${manifestPath}`;
}

function writeManifestAtomically(targetPath, bytes) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    let existingStat = null;
    try {
        existingStat = fs.lstatSync(targetPath);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (existingStat) {
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
            fail(`目标路径已存在且不是普通文件（含悬空符号链接），拒绝覆盖：${targetPath}`);
        }
        const existing = readRegularBytes(targetPath, '已有重分析清单');
        if (existing.bytes.equals(bytes)) return { written: false, identicalExisting: true };
        fail(`目标文件已存在且内容不同，拒绝覆盖：${targetPath}`);
    }
    const temp = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    try {
        fs.renameSync(temp, targetPath);
    } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
    }
    return { written: true, identicalExisting: false };
}

function prepareReanalysis(options) {
    const processDir = path.join(options.runtimeRoot, 'conference-processes', options.processId);
    const analysisRoot = path.join(options.runtimeRoot, 'conference-analysis-executions');
    const publicationsDir = path.join(options.runtimeRoot, 'conference-publications');

    assertProcessStopped(processDir);

    const stateLoaded = readRegularJson(path.join(processDir, 'state.json'), '会议进程 state.json');
    const state = stateLoaded.value;
    assertSelfHash(state, 'stateSha256', 'state.json');
    if (state.processId !== options.processId || state.authority?.conferenceId !== options.conferenceId) {
        fail('state.json 与指定 conferenceId / processId 不一致');
    }

    const generationLoaded = resolveGeneration(options);
    const generation = generationLoaded.value;
    if (generation.conferenceId !== options.conferenceId || generation.processId !== options.processId) {
        fail('generation.json 与指定 conferenceId / processId 不一致');
    }

    let batchByPaperId = new Map();
    if (options.batchSha) {
        const batchPath = path.join(publicationsDir, 'page-review-batch-failures', `${options.batchSha}.json`);
        const batch = readRegularJson(batchPath, '整批审查失败记录').value;
        assertSelfHash(batch, 'batchSha256', '整批审查失败记录');
        if (batch.batchSha256 !== options.batchSha) fail('审查批次 SHA 不闭合');
        for (const row of batch.pages || []) {
            if (row && row.passed === false && row.completed === true
                && row.failureKind === 'content' && typeof row.paperId === 'string') {
                batchByPaperId.set(row.paperId, row.failureSha256);
            }
        }
    }

    const targets = loadTargetSpecs(options);
    const seen = new Set();
    const members = [];

    for (const target of targets) {
        if (seen.has(target.paperId)) fail(`重复指定论文：${target.paperId}`);
        seen.add(target.paperId);

        const item = state.items?.[target.paperId];
        if (!item) fail(`论文不在当前进程中：${target.paperId}`);
        if (item.status !== 'complete') fail(`论文 ${target.paperId} 当前状态为 ${item.status}，必须为 complete`);

        const reviewFailureSha256 = target.reviewFailureSha256 || batchByPaperId.get(target.paperId) || null;
        if (!SHA_RE.test(reviewFailureSha256 || '')) {
            fail(`论文 ${target.paperId} 缺少合法的 reviewFailureSha256（可通过 --failure-sha、--targets-file 或 --batch-sha 提供）`);
        }
        if (typeof target.reason !== 'string' || !target.reason.trim() || target.reason.length > 1000) {
            fail(`论文 ${target.paperId} 缺少合法的重分析原因（1–1000 字符）`);
        }

        const prevAnalysisPath = path.join(analysisRoot, item.analysisRunId, 'analysis.json');
        const prevAnalysis = readRegularBytes(prevAnalysisPath, `旧分析文件 ${item.analysisRunId}`);
        if (prevAnalysis.sha256 !== item.analysisProof?.analysisSha256) {
            fail(`磁盘旧分析 SHA 与 state.json 不一致：${target.paperId}`);
        }

        members.push({
            paperId: target.paperId,
            previousExecutionId: item.analysisRunId,
            previousAnalysisFileSha256: item.analysisProof.analysisSha256,
            reviewFailureSha256,
            reason: target.reason.trim()
        });
    }
    members.sort((a, b) => a.paperId.localeCompare(b.paperId));

    const manifest = {
        contract: reanalysis.MANIFEST_CONTRACT,
        conferenceId: options.conferenceId,
        processId: options.processId,
        baseGenerationSha256: generation.generationSha256,
        members
    };
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestSha256 = sha256(bytes);

    // 无论 --dry-run 还是 --apply，都通过真实 loadAndValidateManifest() 执行完整核验。
    let validated;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conference-reanalysis-validate-'));
    try {
        const tempFile = path.join(tempDir, 'manifest.json');
        fs.writeFileSync(tempFile, bytes, { mode: 0o600 });
        validated = reanalysis.loadAndValidateManifest({
            manifestPath: tempFile,
            state,
            runtimeRoot: options.runtimeRoot,
            analysisRoot
        });
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const defaultOut = path.join(
        processDir,
        'review-reanalysis',
        `reanalysis-${generation.generationSha256.slice(0, 12)}-${manifestSha256.slice(0, 12)}.json`
    );
    const targetPath = options.out || defaultOut;

    let applied = false;
    let writeOutcome = null;
    if (options.apply) {
        writeOutcome = writeManifestAtomically(targetPath, bytes);
        reanalysis.loadAndValidateManifest({
            manifestPath: targetPath,
            state,
            runtimeRoot: options.runtimeRoot,
            analysisRoot
        });
        applied = true;
    }

    const nextCommand = buildNextCommand(state, options.processId, targetPath);

    return {
        applied,
        dryRun: !applied,
        contract: reanalysis.MANIFEST_CONTRACT,
        conferenceId: options.conferenceId,
        processId: options.processId,
        baseGenerationSha256: generation.generationSha256,
        manifestPath: targetPath,
        manifestSha256,
        memberCount: validated.members.length,
        members: validated.members.map(m => ({
            paperId: m.paperId,
            previousExecutionId: m.previousExecutionId,
            newExecutionId: m.newExecutionId,
            reviewFailureSha256: m.reviewFailureSha256,
            stage: m.verifiedReviewFailure?.stage || ''
        })),
        writeOutcome,
        nextCommand,
        manifest
    };
}

function formatSummary(result) {
    const mode = result.applied ? '已写入' : '只读预检（--dry-run）';
    return [
        `[conference-reanalysis-prepare] ${mode} | conference=${result.conferenceId} | process=${result.processId}`,
        `  baseGenerationSha256=${result.baseGenerationSha256}`,
        `  manifestSha256=${result.manifestSha256} | members=${result.memberCount}`,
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
    const result = prepareReanalysis(options);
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
    parseArgs,
    prepareReanalysis,
    formatSummary,
    main
};

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`[conference-reanalysis-prepare] ${error.message}`);
        process.exitCode = 1;
    }
}
