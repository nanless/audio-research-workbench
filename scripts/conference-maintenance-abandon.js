#!/usr/bin/env node
'use strict';

// 官方失败 Reader 维护义务收口：只对“全部成员均已终态失败、无任何成功稿、无 adoption”
// 的批次写 abandonment.json，保留 manifest/progress/原失败与用量；后续发布守卫仍保留
// 该义务记录并严格核销 abandonment、进度与注册状态 SHA，不能用于绕过成功采纳。

const fs = require('node:fs');
const path = require('node:path');
const { requireExternalRuntime } = require('./env-loader.js');
const { sha } = require('./lib/conference-reader-review-maintenance-evidence');

const ROOT = path.resolve(__dirname, '..');
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const USAGE = [
    'conference-maintenance-abandon — 收口已终态失败且无成功采纳的会议 Reader 维护义务（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:maintenance:abandon -- --process-id <PROCESS_UUID> --batch-id <BATCH_UUID> \\',
    '    --reason <TEXT> [--runtime-root <ABS_PATH>] [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - 只读校验 state.complete、无 .operation.lock、manifest/义务一致；',
    '  - 所有成员必须为 status=failed、failure.retryable=false、failure.systemic=false，且无 adoption.json；',
    '  - 默认 dry-run；--apply 以 O_EXCL 单次写批次 abandonment.json，不改 state、旧证、费用与门户。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议 Reader 维护失败收口被拒：${message}`), {
        code: 'CONFERENCE_MAINTENANCE_ABANDON_REJECTED'
    });
}

function readRegularJson(filename, label) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) fail(`${label} 路径不合法`);
    let named;
    try { named = fs.lstatSync(filename); } catch { fail(`${label} 不存在：${filename}`); }
    if (named.isSymbolicLink() || !named.isFile() || named.nlink !== 1) fail(`${label} 必须是单链接普通文件`);
    if (named.size < 2 || named.size > MAX_JSON_BYTES) fail(`${label} 大小不合法`);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== named.size
            || opened.ino !== named.ino || opened.dev !== named.dev) fail(`${label} 打开期间发生变化`);
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== opened.size) fail(`${label} 读取期间发生变化`);
        let value;
        try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch { fail(`${label} 不是合法 UTF-8 JSON`); }
        return { filename, value, sha256: sha(bytes) };
    } finally { fs.closeSync(fd); }
}

function parseArgs(argv) {
    const options = { runtimeRoot: null, processId: null, batchId: null, reason: null, apply: false, json: false, help: false };
    const take = (index, flag) => {
        if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) fail(`${flag} 缺少值`);
        return argv[index + 1];
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--help' || arg === '-h') options.help = true;
        else if (arg === '--dry-run') options.apply = false;
        else if (arg === '--apply') options.apply = true;
        else if (arg === '--json') options.json = true;
        else if (arg === '--process-id') { options.processId = take(index, arg); index += 1; }
        else if (arg === '--batch-id') { options.batchId = take(index, arg); index += 1; }
        else if (arg === '--reason') { options.reason = take(index, arg); index += 1; }
        else if (arg === '--runtime-root') { options.runtimeRoot = take(index, arg); index += 1; }
        else fail(`未知参数：${arg}`);
    }
    if (options.help) return options;
    if (!UUID_RE.test(options.processId || '') || !UUID_RE.test(options.batchId || '')) fail('需要合法 --process-id 与 --batch-id');
    if (typeof options.reason !== 'string' || !options.reason.trim() || options.reason.length > 2000) fail('需要 1–2000 字符 --reason');
    return options;
}

function prepare(options, now = new Date().toISOString()) {
    const runtimeRoot = options.runtimeRoot ? path.resolve(options.runtimeRoot) : path.join(ROOT, 'data', 'runtime');
    const processDirectory = path.join(runtimeRoot, 'conference-processes', options.processId);
    const analysisRoot = path.join(runtimeRoot, 'conference-analysis-executions');
    const stateFile = path.join(processDirectory, 'state.json');
    if (fs.existsSync(path.join(processDirectory, '.operation.lock'))) fail('会议进程存在活动操作锁，须先正常退锁');
    const stateRecord = readRegularJson(stateFile, 'state.json');
    if (stateRecord.value.status !== 'complete') fail('仅允许在 complete 原完成态收口失败义务');
    const maintenance = require('./lib/conference-reader-review-maintenance');
    const result = maintenance.buildReaderReviewMaintenanceAbandonment({ processDirectory, analysisRoot,
        state: stateRecord.value, batchId: options.batchId, reason: options.reason.trim(), abandonedAt: now });
    const failedPaperIds = result.record.failedMembers.map(row => row.paperId).sort();
    if (options.apply) {
        let fd;
        try {
            fd = fs.openSync(result.filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
                | fs.constants.O_NOFOLLOW, 0o600);
            fs.writeFileSync(fd, Buffer.from(JSON.stringify(result.record, null, 2) + '\n'));
            fs.fsyncSync(fd);
        } finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    return { applied: options.apply, dryRun: !options.apply,
        processId: options.processId, batchId: options.batchId,
        manifestSha256: result.record.manifestSha256, failedPaperIds,
        abandonmentPath: result.filename, abandonmentSha256: result.record.abandonmentSha256 };
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime(path.basename(__filename));
    const options = parseArgs(argv);
    if (options.help) { process.stdout.write(`${USAGE}\n`); return { help: true }; }
    const result = prepare(options);
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`[conference-maintenance-abandon] ${result.applied ? '已写入' : '只读预检'} | batch=${result.batchId} | failed=${result.failedPaperIds.length} | abandonment=${result.abandonmentSha256}\n`);
    return result;
}

module.exports = { USAGE, parseArgs, prepare, main };
if (require.main === module) {
    try { main(); } catch (error) {
        console.error(`[conference-maintenance-abandon] ${error.message}`);
        process.exitCode = 1;
    }
}
