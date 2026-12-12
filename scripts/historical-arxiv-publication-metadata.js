#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireExternalRuntime } = require('./env-loader.js');

const USAGE = '--dry-run|--apply --plan ABSOLUTE.json --generation N [--all-plan-arxiv | --all-parser-failures | --paper-ids ID[,ID...]] [--concurrency 1-5]';
function parsePaperIds(value) {
    const ids = String(value || '').split(',').map(item => item.trim().replace(/^arxiv:/i, '')).filter(Boolean);
    if (!ids.length || ids.some(id => !/^\d{4}\.\d{4,5}$/.test(id)) || new Set(ids).size !== ids.length) {
        throw new Error(`用法：${USAGE}`);
    }
    return ids;
}
function parseArgs(argv) {
    const mode = argv[0]; const values = {}; let allParserFailures = false; let allPlanArxiv = false;
    if (!['--dry-run', '--apply'].includes(mode)) throw new Error(`用法：${USAGE}`);
    for (let index = 1; index < argv.length; index += 1) {
        const flag = argv[index];
        if (flag === '--all-parser-failures') {
            if (allParserFailures) throw new Error(`用法：${USAGE}`);
            allParserFailures = true; continue;
        }
        if (flag === '--all-plan-arxiv') {
            if (allPlanArxiv) throw new Error(`用法：${USAGE}`);
            allPlanArxiv = true; continue;
        }
        if (!['--plan', '--generation', '--paper-ids', '--concurrency'].includes(flag)
            || Object.hasOwn(values, flag) || !argv[index + 1]) throw new Error(`用法：${USAGE}`);
        values[flag] = argv[++index];
    }
    if (!path.isAbsolute(values['--plan'] || '')
        || !/^[1-9]\d{0,8}$/.test(values['--generation'] || '')
        || !/^[1-5]$/.test(values['--concurrency'] || '1')
        || Number(allParserFailures) + Number(allPlanArxiv) + Number(Boolean(values['--paper-ids'])) > 1) {
        throw new Error(`用法：${USAGE}`);
    }
    if (!allParserFailures && !allPlanArxiv && !values['--paper-ids']) allPlanArxiv = true;
    return { apply: mode === '--apply', planFile: path.resolve(values['--plan']),
        generation: Number(values['--generation']),
        concurrency: Number(values['--concurrency'] || 1), allParserFailures, allPlanArxiv,
        paperIds: values['--paper-ids'] ? parsePaperIds(values['--paper-ids']) : [] };
}
function parserFailureIds(sourceRoot, generation, paperIds, runtime = {}) {
    const fresh = runtime.freshSource || require('./lib/fresh-arxiv-rewrite-source.js');
    const runner = runtime.runner || require('./lib/historical-direct-rewrite-runner.js');
    if (!Array.isArray(paperIds) || !paperIds.length || new Set(paperIds).size !== paperIds.length
        || paperIds.some(id => !/^\d{4}\.\d{4,5}$/.test(id))) throw new Error('计划的 arXiv 论文集合无效');
    const ids = [];
    for (const id of paperIds.slice().sort()) {
        const source = fresh.readFreshArxivRewriteSource({ rootDir: sourceRoot, arxivId: id, generation });
        try { runner.extractSealedArxivAbstract(source.text); }
        catch (error) {
            if (error?.code !== 'HISTORICAL_DIRECT_REWRITE_EXECUTION_INTEGRITY') throw error;
            ids.push(id);
        }
    }
    return ids;
}
async function mapConcurrent(items, concurrency, worker) {
    const results = new Array(items.length); let cursor = 0; let stopped = false; const failures = [];
    const run = async () => {
        while (!stopped && cursor < items.length) {
            const index = cursor++;
            try { results[index] = await worker(items[index]); }
            catch (error) {
                stopped = true; failures.push(error);
            }
        }
    };
    // 单篇可重试来源错误已由任务函数转成结果；函数抛出的错误才停止安排新任务。
    // 等待已经开始的任务完成或失败，再将它们抛出的异常交还调用方。
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, '多个已开始的发布元数据任务失败', { cause: failures[0] });
    return results;
}
function partialExitCode(output) {
    return output?.status === 'partial' ? 1 : 0;
}
async function main(argv = process.argv.slice(2), runtime = {}) {
    requireExternalRuntime('historical-arxiv-publication-metadata.js');
    const options = parseArgs(argv); const Config = runtime.config || require('./config.js');
    const files = runtime.files || Config.FILES;
    const sidecars = runtime.sidecars || require('./lib/historical-arxiv-publication-metadata.js');
    const metadata = runtime.metadata || require('./lib/arxiv-metadata-source.js');
    const projections = runtime.projections || require('./lib/historical-conference-page-projections.js');
    const planApi = runtime.planApi || require('./lib/historical-direct-rewrite-plan.js');
    const loadedPlan = projections.readStableJson(options.planFile, '历史页面重写计划');
    const plan = planApi.normalizePlan(loadedPlan.value);
    const planArxivIds = plan.queue.filter(item => item.route.kind === 'arxiv-fresh-fetch')
        .map(item => item.route.arxivId).sort();
    const ids = options.allPlanArxiv ? planArxivIds
        : options.allParserFailures
        ? parserFailureIds(files.freshArxivFetchedSourcesDir, options.generation, planArxivIds, runtime)
        : options.paperIds.slice().sort();
    const unknown = ids.filter(id => !planArxivIds.includes(id));
    if (unknown.length) throw new Error(`论文 ID 不在历史页面重写计划内：${unknown.join(',')}`);
    if (!ids.length) throw new Error('没有匹配的 arXiv 发布元数据任务');
    const existing = new Map(); const missingIds = [];
    for (const id of ids) {
        const directory = sidecars.sidecarDirectory(files.historicalArxivPublicationMetadataDir, id, options.generation);
        if (!fs.existsSync(directory)) { missingIds.push(id); continue; }
        sidecars.readPublicationMetadata({ rootDir: files.historicalArxivPublicationMetadataDir,
            sourceRoot: files.freshArxivFetchedSourcesDir, arxivId: id, generation: options.generation });
        existing.set(id, { paperId: `arxiv:${id}`, status: 'recovered' });
    }
    const reusableById = !missingIds.length ? new Map() : sidecars.reusableOfficialAtomIndex
        ? sidecars.reusableOfficialAtomIndex({ freshRewriteRoot: files.freshRewriteRunsDir, paperIds: missingIds })
        : new Map(missingIds.map(id => [id,
            sidecars.findReusableOfficialAtom({ freshRewriteRoot: files.freshRewriteRunsDir, arxivId: id })]).filter(([, value]) => value));
    const inspect = id => {
        if (existing.has(id)) return existing.get(id);
        let reusable = reusableById.get(id) || null;
        if (reusable && sidecars.validateOfficialCompatibility) {
            try {
                sidecars.validateOfficialCompatibility({ sourceRoot: files.freshArxivFetchedSourcesDir,
                    arxivId: id, generation: options.generation, officialResult: reusable });
            } catch (error) {
                if (error?.code !== 'HISTORICAL_ARXIV_PUBLICATION_METADATA_INTEGRITY') throw error;
                reusable = null;
            }
        }
        return { paperId: `arxiv:${id}`, status: reusable ? 'reusable_atom' : 'network_required',
            ...(reusable ? { reusedFromRunId: reusable.reusedFromRunId } : {}) };
    };
    if (!options.apply) {
        const results = ids.map(inspect);
        const output = { status: 'dry-run', generation: options.generation, total: results.length,
            reusable: results.filter(item => item.status === 'reusable_atom').length,
            networkRequired: results.filter(item => item.status === 'network_required').length, results };
        console.log(JSON.stringify(output)); return output;
    }
    // 先复查所有旧证明。只将真正缺失的 ID 交给网络层，每个批次独立核源并封存。
    const inspected = new Map(ids.map(id => [id, inspect(id)]));
    const directory = { rootDir: files.historicalArxivPublicationMetadataDir,
        sourceRoot: files.freshArxivFetchedSourcesDir, generation: options.generation };
    const resultFor = (id, sealed, source) => ({ paperId: `arxiv:${id}`, status: sealed.status,
        ...(sealed.fetched === false && sealed.status === 'recovered' ? {} : { source }),
        manifestSha256: sealed.proof.manifestSha256 });
    const completed = new Map(existing);
    const network = [];
    for (const [id, item] of inspected) {
        if (item.status === 'recovered') continue;
        if (item.status === 'network_required') {
            network.push(id);
            continue;
        }
        const sealed = sidecars.sealPublicationMetadata({
            ...directory, arxivId: id, officialResult: reusableById.get(id)
        });
        completed.set(id, resultFor(id, sealed, 'reused_official_atom'));
    }
    // 显式注入单篇传输时不允许旁路进入真实网络。
    const batchSize = runtime.fetchOfficialArxivMetadata || !sidecars.sealPublicationMetadataBatch
        ? 1 : sidecars.DEFAULT_BATCH_SIZE;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('发布元数据批次大小无效');
    const batches = [];
    for (let i = 0; i < network.length; i += batchSize) batches.push(network.slice(i, i + batchSize));
    await mapConcurrent(batches, options.concurrency, async group => {
        try {
            if (batchSize === 1) {
                const [id] = group;
                const querySourceId = sidecars.querySourceIdForSource({ ...directory, arxivId: id });
                const officialResult = await (runtime.fetchOfficialArxivMetadata
                    || metadata.fetchOfficialArxivMetadata)(id, { querySourceId });
                const sealed = sidecars.sealPublicationMetadata({ ...directory, arxivId: id, officialResult });
                completed.set(id, resultFor(id, sealed, 'live_official_atom'));
                return;
            }
            const sealed = await sidecars.sealPublicationMetadataBatch({ ...directory, arxivIds: group });
            if (sealed.results.size > group.length) throw new Error('批量封存返回了额外论文');
            for (const id of group) {
                const item = sealed.results.get(id);
                if (!item) throw new Error(`批量封存结果缺少论文 ${id}`);
                if (item.proof?.paperId !== `arxiv:${id}` || !/^[0-9a-f]{64}$/.test(item.proof.manifestSha256)) {
                    throw new Error(`批量封存结果身份或摘要不符：${id}`);
                }
                completed.set(id, resultFor(id, item, 'live_official_atom'));
            }
        } catch (error) {
            // 身份、解析、配置和完整性错误不能降格为暂时网络失败。
            if (error?.retryable !== true) throw error;
            for (const id of group) {
                completed.set(id, { paperId: `arxiv:${id}`, status: 'failed', retryable: true,
                    errorCode: String(error.code || 'ARXIV_METADATA_TRANSIENT'),
                    attempts: Number.isSafeInteger(error.attempts) ? error.attempts : null });
            }
        }
    });
    const results = ids.map(id => completed.get(id));
    const failed = results.filter(item => item.status === 'failed').length;
    const output = { status: failed ? 'partial' : 'complete', generation: options.generation, total: results.length,
        sealed: results.filter(item => item.status === 'sealed').length,
        recovered: results.filter(item => item.status === 'recovered').length,
        reused: results.filter(item => item.source === 'reused_official_atom').length,
        fetched: results.filter(item => item.source === 'live_official_atom').length,
        failed, results };
    console.log(JSON.stringify(output)); return output;
}

if (require.main === module) main().then(output => {
    process.exitCode = partialExitCode(output);
}).catch(error => {
    console.error(`[historical-arxiv-publication-metadata] ${require('./log-setup.js').formatErrorSummary(error)}`); process.exitCode = 1;
});
module.exports = { USAGE, parsePaperIds, parseArgs, parserFailureIds, mapConcurrent, partialExitCode, main };
