#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { requireExternalRuntime } = require('./env-loader.js');
const Config = require('./config.js');
const discovery = require('./lib/conference-discovery.js');
const evidence = require('./lib/conference-filter-evidence.js');

const USAGE = `Use plan|apply|status|verify --catalog NAME.json --report NAME.json --run UUID [--limit 1..500 | --all --expected-total N] [apply: --concurrency 1..${evidence.MAX_CONCURRENCY}] [apply: --evidence-mode text-only|full]`;

function parseArgs(argv) {
    const [command, ...rest] = argv;
    if (!['plan', 'apply', 'status', 'verify'].includes(command)) throw new Error(USAGE);
    const values = {};
    for (let index = 0; index < rest.length;) {
        const flag = rest[index];
        if (flag === '--all') {
            if (Object.hasOwn(values, flag)) throw new Error(USAGE);
            values[flag] = true; index += 1; continue;
        }
        const value = rest[index + 1];
        if (!['--catalog', '--report', '--run', '--limit', '--expected-total', '--concurrency', '--evidence-mode'].includes(flag)
            || value === undefined || Object.hasOwn(values, flag)) throw new Error(USAGE);
        values[flag] = value; index += 2;
    }
    for (const flag of ['--catalog', '--report', '--run']) if (!values[flag]) throw new Error(`缺少 ${flag}`);
    for (const flag of ['--catalog', '--report']) {
        if (!discovery.SAFE_JSON_NAME.test(values[flag])) throw new Error(`${flag} 必须是安全的 JSON 文件名`);
    }
    if (!evidence.UUID_RE.test(values['--run'])) throw new Error('--run 必须是规范 UUID v4');
    const all = values['--all'] === true;
    if (all && (command !== 'apply' || values['--limit'] !== undefined || values['--expected-total'] === undefined)) {
        throw new Error('--all requires apply and --expected-total, and cannot be combined with --limit');
    }
    if (!all && values['--expected-total'] !== undefined) throw new Error('--expected-total requires --all');
    const limit = values['--limit'] === undefined ? 1 : Number(values['--limit']);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('--limit 必须在 1..500 之间');
    const expectedTotal = all ? Number(values['--expected-total']) : null;
    if (all && (!Number.isSafeInteger(expectedTotal) || expectedTotal < 1)) {
        throw new Error('--expected-total 必须是正整数');
    }
    if (command === 'status' && values['--limit'] !== undefined) throw new Error('status 不接受 --limit');
    if (command !== 'apply' && values['--concurrency'] !== undefined) throw new Error('只有 apply 接受 --concurrency');
    if (command !== 'apply' && values['--evidence-mode'] !== undefined) throw new Error('只有 apply 接受 --evidence-mode');
    const concurrency = values['--concurrency'] === undefined ? 1 : Number(values['--concurrency']);
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > evidence.MAX_CONCURRENCY) {
        throw new Error(`--concurrency 必须在 1..${evidence.MAX_CONCURRENCY} 之间`);
    }
    const evidenceMode = evidence.normalizeEvidenceMode(values['--evidence-mode']);
    return { command, catalog: values['--catalog'], report: values['--report'], runId: values['--run'],
        limit, all, expectedTotal, concurrency, evidenceMode };
}
function requireFiles(files) {
    for (const field of ['conferenceDiscoveryCatalogDir', 'conferenceDiscoveryReportDir', 'conferenceFilterEvidenceRunsDir']) {
        if (typeof files?.[field] !== 'string' || !path.isAbsolute(files[field])) throw new Error(`${field} 必须是绝对路径`);
    }
    return files;
}
function printResult(result) {
    console.log(JSON.stringify(result));
    return result;
}
async function applyConcurrent(options) {
    const controller = new AbortController();
    function stop(signal) {
        const error = new Error(`收到 ${signal}，已停止派发，正在执行的论文会先完成保存。`);
        error.exitCode = signal === 'SIGINT' ? 130 : 143;
        controller.abort(error);
    }
    const onInt = () => stop('SIGINT');
    const onTerm = () => stop('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    try {
        return await evidence.prepareEvidenceConcurrent({ ...options, signal: controller.signal });
    } finally {
        process.removeListener('SIGINT', onInt);
        process.removeListener('SIGTERM', onTerm);
    }
}
function main(argv = process.argv.slice(2), dependencies = {}) {
    requireExternalRuntime('conference-filter-evidence.js');
    const options = parseArgs(argv); const files = requireFiles(dependencies.files || Config.FILES);
    const handle = discovery.loadDiscoveryHandle(
        path.join(files.conferenceDiscoveryCatalogDir, options.catalog),
        path.join(files.conferenceDiscoveryReportDir, options.report)
    );
    let result;
    if (options.command === 'plan') result = evidence.prepareEvidence({ evidenceRunsRoot: files.conferenceFilterEvidenceRunsDir,
        runId: options.runId, discoveryHandle: handle, apply: false, limit: options.limit });
    else if (options.command === 'apply') {
        const applyOptions = { evidenceRunsRoot: files.conferenceFilterEvidenceRunsDir,
            runId: options.runId, discoveryHandle: handle, apply: true, limit: options.limit,
            all: options.all, expectedTotal: options.expectedTotal, concurrency: options.concurrency,
            evidenceMode: options.evidenceMode };
        if (options.concurrency > 1) return applyConcurrent(applyOptions).then(printResult);
        result = evidence.prepareEvidence(applyOptions);
    }
    else result = evidence.inspectEvidence({ evidenceRunsRoot: files.conferenceFilterEvidenceRunsDir,
        runId: options.runId, discoveryHandle: handle, deep: options.command === 'verify',
        limit: options.command === 'verify' ? options.limit : null });
    return printResult(result);
}

if (require.main === module) {
    const reportError = error => {
        console.error(`[conference-filter-evidence] ${error.message}`);
        process.exitCode = error.exitCode || 1;
    };
    try { Promise.resolve(main()).catch(reportError); }
    catch (error) { reportError(error); }
}

module.exports = { USAGE, parseArgs, requireFiles, main };
