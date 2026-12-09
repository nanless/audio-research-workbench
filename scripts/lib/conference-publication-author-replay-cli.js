'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

// 仅固定配置根及私有FD的本地来源重放，网络/模型禁用。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
require('./publish-node-replay-worker').installPermanentNetworkDenial();
const stop = require('./analysis-stop-control');
const source = require('./conference-publication-author-source.js');
const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_LANES_PER_REPLAY = Math.min(8, Math.max(4, Math.floor(os.cpus().length / 2)));
const MAX_MAINTENANCE_LANES_PER_REPLAY = Math.min(4, MAX_LANES_PER_REPLAY);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function readProcessFence(input, processDirectory) {
    require('./conference-discovery').safeAbsoluteDirectory(processDirectory, '会议发布进程目录');
    const { readJsonRecord } = require('./conference-analysis-adapter');
    const state = readJsonRecord(path.join(processDirectory, 'state.json'));
    const completion = readJsonRecord(path.join(processDirectory, 'completion-receipt.json'));
    if (!isDeepStrictEqual(state.value, input.state) || !isDeepStrictEqual(completion.value, input.completion)
        || state.sha256 !== input.sourceFileSha256?.state || completion.sha256 !== input.sourceFileSha256?.completion) {
        throw new Error('会议发布进程或完成凭证原字节与私有输入不一致');
    }
    const registry = path.join(processDirectory, 'review-reader-maintenance');
    const info = fs.lstatSync(registry, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('会议 Reader 维护注册目录无效');
    const names = info ? fs.readdirSync(registry).sort() : [];
    const declared = (state.value.readerReviewMaintenanceObligations || []).map(row => row.batchId).sort();
    if (!isDeepStrictEqual(names, declared)) throw new Error('会议 Reader 维护真实注册集合与进程不一致');
    return { names, registryIdentity: info ? { dev: info.dev, ino: info.ino } : null };
}

async function timed(stage, callback) {
    const start = performance.now();
    try { return await callback(); }
    finally { fs.writeSync(2, `[conference-author-replay] ${stage}Ms=${Math.round(performance.now() - start)}\n`); }
}

function runWorker({ operation, input }) {
    return stop.withModelRequestsForbidden(() => {
        if (operation === 'maintenance') {
            return require('./conference-reader-review-maintenance').assertNoPendingReaderReviewMaintenance(input);
        }
        if (operation === 'maintenance-batches') {
            return require('./conference-reader-review-maintenance').assertPublicationMaintenanceBatches(
                input.maintenanceInput, input.registry, input.batchIds);
        }
        if (operation === 'authors') {
            if (input && !Array.isArray(input) && Array.isArray(input.prefetchedPdfPage1) && input.prefetchedPdfPage1.length > 0) {
                require('./reader-author-parser.js').primePdfPage1AuthorCache(input.prefetchedPdfPage1);
            }
            const tasks = Array.isArray(input) ? input : (input?.tasks || []);
            return tasks.map(source.verifyPublicationAuthorSource);
        }
        throw new Error('未知会议发布只读任务');
    });
}

function runInWorker(active, operation, input) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: { operation, input }, stdout: true, stderr: true });
        active.add(worker);
        // Keep parser logs off the JSON channel, retaining a bounded failure tail.
        worker.stdout.resume();
        let diagnostic = '';
        worker.stderr.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-1000); });
        let reply, failure;
        worker.once('message', value => { reply = value; });
        worker.once('error', error => { failure = error; });
        worker.once('exit', code => {
            active.delete(worker);
            if (failure) reject(failure);
            else if (code !== 0 || reply?.operation !== operation) reject(new Error(`会议发布重放子线程未完成（${operation}，${code}）${diagnostic}`));
            else resolve(reply.result);
        });
    });
}

async function waitForReplays(tasks) {
    // An active lane may be waiting for a synchronous read-only child process.
    // Settle all started lanes before returning an error or closing the bridge.
    const outcomes = await Promise.allSettled(tasks);
    const rejected = outcomes.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
    return outcomes.map(result => result.value);
}

async function replayAuthors(active, tasks) {
    const prefetched = typeof source.prefetchPublicationAuthorPdfPage1 === 'function'
        ? source.prefetchPublicationAuthorPdfPage1(tasks)
        : new Map();
    const count = Math.min(tasks.length, MAX_LANES_PER_REPLAY);
    const groups = Array.from({ length: count }, () => []);
    tasks.forEach((task, index) => groups[index % count].push(task));
    const batches = await waitForReplays(groups.map(group => {
        if (prefetched.size === 0) return runInWorker(active, 'authors', group);
        const seenShas = new Set();
        const prefetchedPdfPage1 = [];
        for (const task of group) {
            const pdfSha = task?.replay?.match?.candidates?.[0]?.sha256;
            if (!pdfSha || seenShas.has(pdfSha)) continue;
            const entry = prefetched.get(pdfSha);
            if (entry) {
                seenShas.add(pdfSha);
                prefetchedPdfPage1.push(entry);
            }
        }
        return runInWorker(active, 'authors', { tasks: group, prefetchedPdfPage1 });
    }));
    return tasks.map((task, index) => {
        const result = batches[index % count]?.[Math.floor(index / count)];
        if (result?.paperId !== task.paperId || batches[index % count].length !== groups[index % count].length) {
            throw new Error(`会议发布作者子线程未完整返回 ${task.paperId}`);
        }
        return result;
    });
}

async function main() {
    const raw = process.argv[2];
    if (!/^\d+$/.test(raw || '') || Number(raw) < 3) throw new Error('必须提供私有文件描述符');
    const descriptor = Number(raw);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size < 2 || stat.size > MAX_INPUT_BYTES) throw new Error('必须提供大小受限的私有普通文件');
    const input = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    if (!path.isAbsolute(input.runtimeRoot || '') || !UUID.test(input.state?.processId || '')) throw new Error('无效会议发布进程路径');
    const maintenanceInput = {
        processDirectory: path.join(input.runtimeRoot, 'conference-processes', input.state.processId),
        analysisRoot: path.join(input.runtimeRoot, 'conference-analysis-executions'), state: input.state
    };
    const before = readProcessFence(input, maintenanceInput.processDirectory);
    const snapshotRegistry = before.names.length
        ? () => require('./conference-reader-review-maintenance').snapshotPublicationMaintenanceRegistry(maintenanceInput)
        : null;
    const registry = snapshotRegistry?.();
    const active = new Set();
    try {
        const [maintained, papers] = await waitForReplays([
            timed('maintenance', () => registry
                ? require('./conference-publication-maintenance-pool').checkPublicationMaintenanceInParallel(
                    maintenanceInput, lane => runInWorker(active, 'maintenance-batches', lane), MAX_MAINTENANCE_LANES_PER_REPLAY)
                : runInWorker(active, 'maintenance', maintenanceInput)),
            timed('authors', () => stop.withModelRequestsForbidden(async () =>
                replayAuthors(active, source.preparePublicationAuthorSources(input))))
        ]);
        if (maintained !== true) throw new Error('会议 Reader 维护核验未完整完成');
        if (!isDeepStrictEqual(before, readProcessFence(input, maintenanceInput.processDirectory))
            || !isDeepStrictEqual(registry, snapshotRegistry?.())) {
            throw new Error('会议 Reader 维护注册在并行核验期间变化');
        }
        fs.writeSync(1, JSON.stringify({ verified: true, papers }));
    } finally {
        await Promise.allSettled([...active].map(worker => worker.terminate()));
    }
}

if (isMainThread) timed('total', main).catch(error => {
    process.stderr.write(String(error.message).slice(0, 2000));
    fs.writeSync(1, '{"verified":false}');
    process.exitCode = 1;
});
else parentPort.postMessage({ operation: workerData.operation, result: runWorker(workerData) });
