#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { requireExternalRuntime, loadProjectEnv } = require('./env-loader.js');
const { requireWorkspaceRole } = require('./workspace-role.js');
const { FILES } = require('./config.js');
const acquisition = require('./lib/official-conference-acquisition.js');
const acquisitionExtended = require('./lib/official-conference-acquisition-extended.js');

const USAGE = [
    'Use: official-conference-acquire.js catalog|download|status|verify',
    `--provider odyssey-2026|chime-2026|jep-2026|speechprosody-2026|interspeech-2026|icmc-2026|iwslt-2026|eusipco-2026|nime-2026|dafx-2026|aaai-2026|aistats-2026|uai-2026|cvpr-2026|acl-2026|eacl-2026|${acquisitionExtended.listProviderIds().join('|')}`,
    '--conference-id ID --year YYYY',
    '[--dry-run|--apply] [--limit N] [--concurrency 1..5|1..16] [--retries 0..5]'
].join(' ');

function resolveAcquisitionModule(providerId) {
    return acquisitionExtended.hasProvider(providerId) ? acquisitionExtended : acquisition;
}

function parseArgs(argv, { acquisitionRoot = FILES.officialConferenceAcquisitionDir } = {}) {
    const [command, ...tokens] = argv;
    if (!['catalog', 'download', 'status', 'verify'].includes(command)) throw new Error(USAGE);
    const values = new Map(); let mode = null;
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === '--dry-run' || token === '--apply') {
            if (mode) throw new Error('--dry-run 和 --apply 只能给一个');
            mode = token;
            continue;
        }
        if (!['--provider', '--conference-id', '--year', '--limit', '--concurrency', '--retries'].includes(token)
            || index + 1 >= tokens.length || tokens[index + 1].startsWith('--')) throw new Error(USAGE);
        if (values.has(token)) throw new Error(`参数重复：${token}`);
        values.set(token, tokens[index + 1]); index += 1;
    }
    for (const name of ['--provider', '--conference-id', '--year']) {
        if (!values.has(name)) throw new Error(`缺少必需参数：${name}`);
    }
    const providerId = values.get('--provider');
    const provider = resolveAcquisitionModule(providerId).providerFor(providerId);
    const conferenceId = values.get('--conference-id');
    const yearText = values.get('--year');
    if (conferenceId !== provider.conference.id || yearText !== String(provider.conference.year)) {
        throw new Error('--conference-id/--year must exactly match the fixed provider identity');
    }
    if (!path.isAbsolute(acquisitionRoot) || path.resolve(acquisitionRoot) !== acquisitionRoot
        || acquisitionRoot === path.parse(acquisitionRoot).root) {
        throw new Error('configured acquisition root must be a normalized absolute non-root path');
    }
    const outputRoot = path.join(acquisitionRoot, provider.conference.id);
    const mutating = command === 'catalog' || command === 'download';
    if (mutating && !mode) throw new Error(`${command} 必须显式给出 --dry-run 或 --apply 中的一个`);
    if (!mutating && mode) throw new Error(`${command} does not accept --dry-run or --apply`);
    if (command !== 'download' && (values.has('--limit') || values.has('--concurrency') || values.has('--retries'))) {
        throw new Error('--limit、--concurrency、--retries 只对 download 有效');
    }
    let limit = null;
    if (values.has('--limit')) {
        const text = values.get('--limit');
        if (!/^[1-9]\d*$/u.test(text) || !Number.isSafeInteger(Number(text))) {
            throw new Error(`--limit 必须是正整数：当前是 ${text}`);
        }
        limit = Number(text);
    }
    const maxConcurrency = acquisitionExtended.hasProvider(providerId)
        ? (acquisitionExtended.EXTENDED_MAX_CONCURRENCY || 16)
        : 5;
    let concurrency = 1;
    if (values.has('--concurrency')) {
        const text = values.get('--concurrency');
        if (!/^[1-9]\d*$/u.test(text) || Number(text) < 1 || Number(text) > maxConcurrency) {
            throw new Error(`--concurrency 必须是 1 到 ${maxConcurrency} 的整数：当前是 ${text}`);
        }
        concurrency = Number(text);
    }
    let retries = 0;
    if (values.has('--retries')) {
        const text = values.get('--retries');
        if (!/^[0-5]$/u.test(text)) throw new Error(`--retries 必须是 0 到 5 的整数：当前是 ${text}`);
        retries = Number(text);
    }
    return { command, providerId: provider.conference.id, conferenceId, year: provider.conference.year,
        outputRoot, apply: mode === '--apply', limit, concurrency, retries };
}

// 基础适配器的完整文件字节绑定旧凭证，只在调用方观察首跳响应头。
// 重定向沿用同一 signal，不能算成一次新尝试。响应体仍由原适配器限长、校验。
function downloadDependencies(api, options, deps) {
    if (api !== acquisition || !options.apply || (!deps.onConferenceTiming && process.env.PD_CHECKPOINT_TIMING !== '1')) return deps;
    const fetchImpl = deps.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') return deps;
    const timing = require('./lib/conference-timing');
    const byUrl = new Map(), previous = new Map(), observed = new WeakSet();
    try {
        const catalog = api.replayCatalog(options.providerId, options.outputRoot);
        for (const paper of catalog.metadata.papers) {
            if (!paper.pdfUrl) continue;
            const url = new URL(paper.pdfUrl).href;
            byUrl.set(url, byUrl.has(url) ? null : timing.downloadIdentity(catalog.provider.conference, paper, deps));
        }
    } catch { return deps; } // 原下载函数仍独立重放，失败按原路径报错。
    return { ...deps, fetchImpl: async (url, init) => {
        if (observed.has(init.signal)) return fetchImpl(url, init);
        observed.add(init.signal);
        const data = byUrl.get(url);
        if (!data) return fetchImpl(url, init);
        const last = previous.get(url);
        const identity = { ...data, attempt: (last?.attempt || 0) + 1 };
        if (last) timing.start('download_retry_wait', identity, last.end)();
        const finish = timing.start('download_headers', identity);
        try {
            const response = await fetchImpl(url, init);
            finish(response.status >= 400);
            return response;
        } catch (error) {
            finish(true);
            throw error;
        } finally {
            previous.set(url, { end: timing.clock(), attempt: identity.attempt });
        }
    } };
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
    requireExternalRuntime('official-conference-acquire.js');
    requireWorkspaceRole('daily');
    const options = parseArgs(argv, { acquisitionRoot: dependencies.acquisitionRoot });
    if (options.apply && ['catalog', 'download'].includes(options.command)) loadProjectEnv();
    const api = dependencies.acquisition || resolveAcquisitionModule(options.providerId);
    let result;
    if (options.command === 'catalog') result = await api.acquireCatalog(options, dependencies);
    else if (options.command === 'download') result = await api.downloadPapers(options, downloadDependencies(api, options, dependencies));
    else if (options.command === 'status') result = api.acquisitionStatus(options);
    else result = api.verifyAcquisition(options);
    const output = { ...result, conferenceId: options.conferenceId, year: options.year };
    (dependencies.stdout || console.log)(JSON.stringify(output));
    return output;
}

if (require.main === module) {
    main().catch(error => {
        console.error(`[official-conference-acquire] ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { USAGE, parseArgs, main, downloadDependencies };
