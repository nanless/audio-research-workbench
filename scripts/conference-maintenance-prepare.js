#!/usr/bin/env node
'use strict';

// 标准化会议 Reader 审查维护清单准备器（替代临时 prepare-*-reader-feedback.cjs）。
//
// 读取已封存的 generation.json、完整 process state.json 与全批页面审查失败记录，
// 核验全部语义/物理 SHA 与父执行 CAS，构造严格符合
// conference-reader-review-maintenance-batch 契约的维护清单，通过
// validateReviewIdentity() 完整自检后，仅在显式 --apply 时原子写入
// review-reader-maintenance/<batchId>/manifest.json 及其不可变证据附件。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const codec = require('./lib/protocol-codec');
const evidence = require('./lib/conference-reader-review-maintenance-evidence');
const { pythonStableHashFromRaw } = require('./lib/python-stable-json.js');
const adapter = require('./lib/conference-analysis-adapter');
const { reconstructReaderDraftSurface } = require('./lib/reader-signed-draft-surface');
const { inspectFileLockState } = require('./analysis-engine.js');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONFERENCE_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const BATCH_CONTRACT = 'conference-reader-review-maintenance-batch';

const CLASSIFICATIONS_BY_KIND = Object.freeze({
    imageClassifications: Object.freeze({
        type: 'conference-reader-review-classification',
        kind: 'deferred-review',
        next: 'source-bound-pdf-page-view-then-normal-review'
    }),
    markdownClassifications: Object.freeze({
        type: 'conference-reader-markdown-review-classification',
        kind: 'normal-reader',
        deferredKind: 'deferred-publication-format',
        next: 'publication-format-then-normal-review'
    }),
    aggregateClassifications: Object.freeze({
        type: 'conference-reader-aggregate-review-classification',
        kind: 'deferred-aggregate-generation',
        next: 'normal-aggregate-generation-then-normal-review'
    }),
    nativeReviewClassifications: Object.freeze({
        type: 'conference-reader-native-review-classification',
        kind: 'deferred-native-review',
        next: 'normal-publication-review'
    }),
    deferredTextClassifications: Object.freeze({
        type: 'conference-reader-markdown-review-classification',
        kind: 'deferred-text-maintenance',
        next: 'normal-or-targeted-repair-then-review'
    })
});

const USAGE = [
    'conference-maintenance-prepare — 准备来源绑定的会议 Reader 审查维护清单（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:maintenance:prepare -- \\',
    '    --conference <CONFERENCE_ID> --process-id <PROCESS_UUID> \\',
    '    (--batch-sha <REVIEW_BATCH_SHA256> | --review-file <ABS_PATH>) \\',
    '    [--generation-file <ABS_PATH>] [--feedback-file <ABS_PATH>] \\',
    '    [--paper-ids <ID1,ID2,...>] [--max-rounds 3] [--max-attempts 3] \\',
    '    [--batch-id <UUID_V4>] [--runtime-root <ABS_PATH>] \\',
    '    [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - 默认只读 --dry-run，核验全部 SHA、父执行 CAS 与 validateReviewIdentity() 后输出计划；',
    '  - 显式传入 --apply 才原子写入 review-reader-maintenance/<batchId>/manifest.json；',
    '  - 输出下一步可直接执行的 npm run conference:migrate-process 命令。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议 Reader 维护清单准备被拒：${message}`), {
        code: 'CONFERENCE_MAINTENANCE_PREPARE_REJECTED'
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
    if (named.size < 2 || named.size > limit) {
        fail(`${label} 文件大小超出合法范围：${filename}`);
    }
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

function readRegularJsonAny(filename, label, limit = MAX_JSON_BYTES) {
    const loaded = readRegularBytes(filename, label, limit);
    let value;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes));
    } catch {
        fail(`${label} 不是合法 UTF-8 JSON：${filename}`);
    }
    return { ...loaded, value };
}

function assertSelfHash(record, field, label, rawBytes = null) {
    const declared = record?.[field];
    if (!SHA_RE.test(declared || '')) fail(`${label} 缺少合法的 ${field}`);
    const body = structuredClone(record);
    delete body[field];
    if (evidence.stable(body) === declared) return;
    // 审查记录可能含 Python 浮点（如 pdfEvidence 的 108.0）；从原始字节按
    // Python canonical 规范化再比对，标准 JS stable 通过时不会走到这里。
    if (rawBytes) {
        try {
            if (pythonStableHashFromRaw(rawBytes, [field]) === declared) return;
        } catch {
            // 回落到原错误
        }
    }
    fail(`${label} 的 ${field} 自校验失败`);
}

function serialize(value) {
    return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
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
        '--conference', '--conference-id', '--process-id', '--process',
        '--batch-sha', '--review-file', '--generation-file', '--feedback-file',
        '--paper-ids', '--max-rounds', '--max-attempts', '--batch-id', '--runtime-root'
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

    const conferenceId = values.get('--conference') || values.get('--conference-id');
    if (values.has('--conference') && values.has('--conference-id')
        && values.get('--conference') !== values.get('--conference-id')) {
        fail('--conference 与 --conference-id 不一致');
    }
    if (!CONFERENCE_RE.test(conferenceId || '')) fail('--conference 必须是合法的会议标识（如 eccv-2026）');

    const processId = values.get('--process-id') || values.get('--process');
    if (values.has('--process-id') && values.has('--process')
        && values.get('--process-id') !== values.get('--process')) {
        fail('--process-id 与 --process 不一致');
    }
    if (!UUID_RE.test(processId || '')) fail('--process-id 必须是合法的 UUID v4');

    const batchSha = values.get('--batch-sha') || null;
    const reviewFile = values.get('--review-file') || null;
    if (!batchSha && !reviewFile) fail('必须提供 --batch-sha 或 --review-file 之一');
    if (batchSha && !SHA_RE.test(batchSha)) fail('--batch-sha 必须是 64 位小写 SHA-256');
    if (reviewFile && (!path.isAbsolute(reviewFile) || reviewFile.includes('\0'))) {
        fail('--review-file 必须是绝对路径');
    }

    const generationFile = values.get('--generation-file') || null;
    if (generationFile && (!path.isAbsolute(generationFile) || generationFile.includes('\0'))) {
        fail('--generation-file 必须是绝对路径');
    }

    const feedbackFile = values.get('--feedback-file') || null;
    if (feedbackFile && (!path.isAbsolute(feedbackFile) || feedbackFile.includes('\0'))) {
        fail('--feedback-file 必须是绝对路径');
    }

    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) {
        fail('--runtime-root 必须是绝对路径');
    }

    let paperIds = null;
    if (values.has('--paper-ids')) {
        const parsed = values.get('--paper-ids').split(',').map(s => s.trim()).filter(Boolean);
        if (!parsed.length) fail('--paper-ids 不能为空');
        if (new Set(parsed).size !== parsed.length) fail('--paper-ids 包含重复项');
        paperIds = parsed;
    }

    const batchId = values.get('--batch-id') || null;
    if (batchId && !UUID_RE.test(batchId)) fail('--batch-id 必须是合法的 UUID v4');

    return {
        conferenceId,
        processId,
        batchSha,
        reviewFile,
        generationFile,
        feedbackFile,
        paperIds,
        batchId,
        runtimeRoot,
        maxRounds: values.has('--max-rounds') ? parsePositiveInt(values.get('--max-rounds'), '--max-rounds', 1, 10) : 3,
        maxAttempts: values.has('--max-attempts') ? parsePositiveInt(values.get('--max-attempts'), '--max-attempts', 1, 10) : 3,
        apply: flags.has('--apply'),
        json: flags.has('--json')
    };
}

function loadGuidedFeedback(feedbackFile) {
    const byPaperId = new Map();
    if (!feedbackFile) return byPaperId;
    const loaded = readRegularJsonAny(feedbackFile, '定向修正反馈文件');
    const items = Array.isArray(loaded.value)
        ? loaded.value
        : (loaded.value && typeof loaded.value === 'object' && Array.isArray(loaded.value.items)
            ? loaded.value.items
            : null);
    if (!items) fail('--feedback-file 必须是数组或含 items 数组的对象');
    for (const entry of items) {
        if (!entry || typeof entry !== 'object' || typeof entry.paperId !== 'string' || !entry.paperId.trim()) {
            fail('反馈条目缺少合法的 paperId');
        }
        if (byPaperId.has(entry.paperId)) fail(`反馈文件重复包含论文 ${entry.paperId}`);
        byPaperId.set(entry.paperId, entry);
    }
    return byPaperId;
}

function buildNextCommand(state, processId, manifestPath) {
    const authority = state?.authority || {};
    const catalog = authority.catalogName || '<CATALOG.json>';
    const report = authority.reportName || '<REPORT.json>';
    const filterId = authority.filterId || '<FILTER_UUID>';
    return `npm run conference:migrate-process -- --apply --catalog ${catalog} --report ${report} --filter ${filterId} --from ${processId} --reader-review-feedback ${manifestPath}`;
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

function writeDirectoryAtomically(parentDir, finalName, filesMap) {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const finalDir = path.join(parentDir, finalName);
    let existingStat = null;
    try {
        existingStat = fs.lstatSync(finalDir);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (existingStat) {
        fail(`目标维护批次目录已存在（或为符号链接），拒绝覆盖：${finalDir}`);
    }
    const stagingDir = path.join(parentDir, `.${finalName}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(stagingDir, { mode: 0o700 });
    try {
        for (const [relativePath, bytes] of filesMap.entries()) {
            const destination = path.join(stagingDir, relativePath);
            fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
            const fd = fs.openSync(destination,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
            try {
                fs.writeFileSync(fd, bytes);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
        }
        fs.renameSync(stagingDir, finalDir);
        try {
            const dirFd = fs.openSync(parentDir, fs.constants.O_RDONLY);
            try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
        } catch {
            // fsync on directory may not be supported on all filesystems
        }
    } catch (error) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw error;
    }
    return finalDir;
}

function prepareMaintenance(options) {
    const publications = path.join(options.runtimeRoot, 'conference-publications');
    const processDir = path.join(options.runtimeRoot, 'conference-processes', options.processId);
    const analysisRoot = path.join(options.runtimeRoot, 'conference-analysis-executions');

    const generationPath = options.generationFile
        || path.join(publications, options.conferenceId, options.processId, 'generation.json');
    const generation = readRegularJson(generationPath, '封存 generation.json');
    assertSelfHash(generation.value, 'generationSha256', 'generation.json');
    if (generation.value.conferenceId !== options.conferenceId
        || generation.value.processId !== options.processId) {
        fail('generation.json 的 conferenceId 或 processId 与参数不匹配');
    }

    const statePath = path.join(processDir, 'state.json');
    const state = readRegularJson(statePath, '会议进程 state.json');
    assertSelfHash(state.value, 'stateSha256', 'state.json');
    if (state.value.processId !== options.processId
        || state.value.authority?.conferenceId !== options.conferenceId) {
        fail('state.json 与指定会议/进程不匹配');
    }
    if (state.value.status !== 'complete'
        || !Object.values(state.value.items || {}).length
        || !Object.values(state.value.items || {}).every(item => item?.status === 'complete')) {
        fail('目标会议进程尚未处于完整 complete 状态，拒绝准备维护清单');
    }
    if (generation.value.completionReceiptSha256 !== state.value.completionReceiptSha256) {
        fail('generation.json 与当前 state.json 的 completionReceiptSha256 不一致');
    }

    const reviewPath = options.reviewFile
        || path.join(publications, 'page-review-batch-failures', `${options.batchSha}.json`);
    const reviewBatch = readRegularJson(reviewPath, '整批页面审查失败记录');
    assertSelfHash(reviewBatch.value, 'batchSha256', '整批页面审查失败记录', reviewBatch.bytes);
    const resolvedBatchSha = reviewBatch.value.batchSha256;
    if (options.batchSha && resolvedBatchSha !== options.batchSha) {
        fail(`审查文件 batchSha256 (${resolvedBatchSha}) 与 --batch-sha (${options.batchSha}) 不一致`);
    }
    if (reviewBatch.value.status !== 'blocked' || !Array.isArray(reviewBatch.value.pages)) {
        fail('审查记录不是已结算的 blocked 全批失败记录');
    }

    const guided = loadGuidedFeedback(options.feedbackFile);
    const failures = {};
    const passCaches = {};
    const parents = {};
    const surfaces = {};

    const classificationEntries = {};
    const classificationRecords = {};
    for (const key of Object.keys(CLASSIFICATIONS_BY_KIND)) {
        classificationEntries[key] = [];
        classificationRecords[key] = {};
    }

    const batchId = options.batchId || crypto.randomUUID();
    const files = new Map([
        ['generation.json', generation.bytes],
        ['baseline-state.json', state.bytes],
        ['review-batch.json', reviewBatch.bytes]
    ]);

    function classify(row, record, listName, optionsForClass = {}) {
        const rule = CLASSIFICATIONS_BY_KIND[listName];
        let body;
        if (optionsForClass.selectedImage) {
            const imageEvidence = optionsForClass.selectedImage.images
                || (optionsForClass.selectedImage.assetPath && optionsForClass.selectedImage.assetSha256
                    ? [{ path: optionsForClass.selectedImage.assetPath, sha256: optionsForClass.selectedImage.assetSha256 }]
                    : null);
            if (!Array.isArray(imageEvidence) || imageEvidence.length === 0) {
                fail(`图片语义反馈缺少 imageEvidence：${row.paperId}`);
            }
            body = {
                ...codec.recordHeader(rule.type, rule.type),
                path: row.path,
                pageSha256: row.sha256,
                failureSha256: row.failureSha256,
                kind: 'reader-semantic',
                imageEvidence
            };
        } else if (listName === 'markdownClassifications' && !optionsForClass.deferred) {
            body = {
                ...codec.recordHeader(rule.type, rule.type),
                path: row.path,
                pageSha256: row.sha256,
                failureSha256: row.failureSha256,
                kind: 'normal-reader'
            };
        } else {
            const kind = listName === 'markdownClassifications' ? rule.deferredKind : rule.kind;
            body = {
                ...codec.recordHeader(rule.type, rule.type),
                path: row.path,
                pageSha256: row.sha256,
                failureSha256: row.failureSha256,
                kind,
                status: 'pending-new-page-review',
                nextAction: rule.next
            };
        }
        const classificationSha256 = evidence.stable(body);
        const value = { ...body, classificationSha256 };
        const bytes = serialize(value);
        const fileSha256 = evidence.sha(bytes);
        classificationEntries[listName].push({
            failureSha256: row.failureSha256,
            classificationSha256,
            classificationFileSha256: fileSha256,
            failureFileSha256: record.fileSha256
        });
        classificationRecords[listName][classificationSha256] = { value, fileSha256 };
        files.set(path.join('classifications', `${classificationSha256}.json`), bytes);
    }

    const members = [];
    const preReviewGateBatch = evidence.isPreReviewGateBatch(reviewBatch.value);
    for (const row of reviewBatch.value.pages) {
        if (row.passed === true) {
            if (preReviewGateBatch) continue;
            const passKey = evidence.stable({ path: row.path, sha256: row.sha256 });
            const passPath = path.join(publications, 'page-review-passes', `${passKey}.json`);
            passCaches[passKey] = readRegularJson(passPath, `页面通过缓存 ${passKey}`);
            continue;
        }
        const failureKey = row.failureSha256;
        if (!SHA_RE.test(failureKey || '')) fail(`失败页面缺少合法 failureSha256：${row.path}`);
        const failurePath = path.join(publications, 'page-review-failures', `${failureKey}.json`);
        const record = readRegularJson(failurePath, `页面审查失败记录 ${failureKey}`);
        assertSelfHash(record.value, 'failureSha256', `失败记录 ${failureKey}`, record.bytes);
        failures[failureKey] = record;
        files.set(path.join('failures', `${failureKey}.json`), record.bytes);

        if (row.failureKind === 'transient') {
            classify(row, record, 'nativeReviewClassifications');
            continue;
        }
        if (!row.paperId) {
            classify(row, record, 'aggregateClassifications');
            continue;
        }

        const savedGuidance = guided.get(row.paperId) || null;
        const selectedImage = row.stage === 'image' && savedGuidance?.imageReview?.failureSha256 === failureKey
            ? savedGuidance.imageReview : null;

        if (row.stage === 'image') {
            classify(row, record, 'imageClassifications', { selectedImage });
            if (!selectedImage) continue;
        } else if (row.stage === 'markdown') {
            const deferredMarkdown = savedGuidance?.markdownDisposition === 'deferred-publication-format';
            classify(row, record, 'markdownClassifications', { deferred: deferredMarkdown });
            if (deferredMarkdown) continue;
        } else if (row.stage !== 'text') {
            fail(`不支持的审查失败阶段 ${row.stage}（failure=${failureKey}）`);
        }

        if (row.failureKind !== 'content') {
            fail(`仅允许 content 失败进入 Reader 维护（failure=${failureKey}，kind=${row.failureKind}）`);
        }
        // An explicit --paper-ids selection is an allowlist for paper
        // text/content failures. Unselected text rejections remain immutable
        // deferred evidence for a later maintenance batch or targeted repair;
        // they are never silently dropped or claimed repaired.
        if (options.paperIds && row.stage === 'text' && !options.paperIds.includes(row.paperId)) {
            classify(row, record, 'deferredTextClassifications');
            continue;
        }

        const item = state.value.items[row.paperId];
        if (!item) fail(`失败论文不在当前 process state 中：${row.paperId}`);

        const parent = adapter.loadConferenceAnalysis({
            analysisRoot,
            executionId: item.analysisRunId
        });
        const paper = parent.analysis.papers[0];
        const sourceText = parent.source.sourceDetails.text;
        const pdfSha256 = parent.source.sourceSnapshotBinding.sourceBinding.pdfSha256;
        const fileShas = {
            analysis: parent.analysisFileSha256,
            run: parent.runFileSha256,
            source: parent.sourceFileSha256
        };
        parents[item.analysisRunId] = {
            run: parent.run,
            analysis: parent.analysis,
            sourceText,
            pdfSha256,
            fileShas
        };

        let correction = null;
        if (savedGuidance) {
            const pattern = savedGuidance.issuePattern ? new RegExp(savedGuidance.issuePattern, 'i') : null;
            const patternMatched = !pattern || record.value.issues.some(issue => (
                String(issue?.severity || '').toLowerCase() === 'error'
                && pattern.test(String(issue?.description || ''))
            ));
            if (patternMatched) {
                if (savedGuidance.parentExecutionId && savedGuidance.parentExecutionId !== item.analysisRunId) {
                    fail(`反馈条目 parentExecutionId 与当前父执行不符：${row.paperId}`);
                }
                if (savedGuidance.parentAnalysisSha256 && savedGuidance.parentAnalysisSha256 !== parent.analysisFileSha256) {
                    fail(`反馈条目 parentAnalysisSha256 与当前父分析不符：${row.paperId}`);
                }
                if (Array.isArray(savedGuidance.rejectedClaims) && savedGuidance.rejectedClaims.length > 0
                    && Array.isArray(savedGuidance.sourceQuotes) && savedGuidance.sourceQuotes.length > 0) {
                    correction = savedGuidance;
                }
            }
        }

        const surface = correction
            ? reconstructReaderDraftSurface({ paper, paperId: row.paperId }).draft
            : {
                contract: 'conference-reader-final-parent-surface-v1',
                article: paper.apiReaderArticle,
                plan: paper.apiReaderPlan,
                figures: paper.apiReaderFigures
            };
        surfaces[item.analysisRunId] = surface;

        let modeFields;
        if (correction) {
            const computedDraftSha = evidence.draftHash(surface);
            if (correction.parentReaderDraftSha256 && correction.parentReaderDraftSha256 !== computedDraftSha) {
                fail(`反馈条目 parentReaderDraftSha256 与重建草稿不一致：${row.paperId}`);
            }
            let correctiveFeedback = String(correction.reviewFeedback || '').trim();
            if (!correctiveFeedback) fail(`反馈条目缺少 reviewFeedback：${row.paperId}`);
            if (!correction.sourceQuotes.every(quote => correctiveFeedback.includes(quote))) {
                correctiveFeedback += '\n\n封存原文逐字引文\n\n' + correction.sourceQuotes.join('\n\n');
            }
            modeFields = {
                feedbackMode: 'corrective-assertion-v1',
                parentReaderDraftSha256: computedDraftSha,
                rejectedClaims: correction.rejectedClaims,
                sourceQuotes: correction.sourceQuotes,
                reviewFeedback: correctiveFeedback,
                reviewFeedbackSha256: evidence.sha(correctiveFeedback.trim())
            };
        } else {
            const rawFeedback = evidence.rawReviewFeedback(record.value);
            modeFields = {
                feedbackMode: 'raw-review-findings-v1',
                parentReaderSurfaceContract: surface.contract,
                parentReaderSurfaceSha256: evidence.draftHash(surface),
                reviewFeedback: rawFeedback,
                reviewFeedbackSha256: evidence.sha(rawFeedback.trim())
            };
        }

        members.push({
            paperId: row.paperId,
            parentExecutionId: item.analysisRunId,
            executionId: adapter.readerRevisionExecutionId(item.analysisRunId, item.analysisProof.analysisSha256),
            pagePath: row.path,
            pageSha256: row.sha256,
            failureSha256: failureKey,
            failureFileSha256: record.fileSha256,
            parentCAS: {
                analysisFileSha256: fileShas.analysis,
                runFileSha256: fileShas.run,
                sourceFileSha256: fileShas.source
            },
            sourceSha256: evidence.sha(sourceText),
            pdfSha256,
            sourceSnapshotSha256: item.analysisProof.sourceSnapshotSha256,
            ...modeFields
        });
    }

    if (options.paperIds) {
        const expectedSorted = [...options.paperIds].sort();
        const actualSorted = members.map(m => m.paperId).sort();
        if (JSON.stringify(expectedSorted) !== JSON.stringify(actualSorted)) {
            fail(`--paper-ids（${expectedSorted.join(', ')}）与本批完整待维护论文集（${actualSorted.join(', ')}）不一致；不可静默丢弃失败项`);
        }
    }

    const body = {
        ...codec.recordHeader(BATCH_CONTRACT, BATCH_CONTRACT),
        batchId,
        processId: options.processId,
        stateFileSha256: state.fileSha256,
        baselineStateSha256: state.value.stateSha256,
        generationFileSha256: generation.fileSha256,
        generationSha256: generation.value.generationSha256,
        reviewBatchFileSha256: reviewBatch.fileSha256,
        reviewBatchSha256: resolvedBatchSha,
        protocol: reviewBatch.value.protocol,
        window: { maxRounds: options.maxRounds, maxAttempts: options.maxAttempts },
        imageClassifications: classificationEntries.imageClassifications,
        ...(classificationEntries.markdownClassifications.length
            ? { markdownClassifications: classificationEntries.markdownClassifications } : {}),
        aggregateClassifications: classificationEntries.aggregateClassifications,
        nativeReviewClassifications: classificationEntries.nativeReviewClassifications,
        ...(classificationEntries.deferredTextClassifications.length
            ? { deferredTextClassifications: classificationEntries.deferredTextClassifications } : {}),
        members
    };
    const manifest = { ...body, manifestSha256: evidence.stable(body) };

    const identity = evidence.validateReviewIdentity({
        manifest,
        generation: generation.value,
        reviewBatch: reviewBatch.value,
        state: state.value,
        actualPhysicalShas: {
            generation: generation.fileSha256,
            state: state.fileSha256,
            reviewBatch: reviewBatch.fileSha256
        },
        failures,
        passCaches,
        parents,
        surfaces,
        imageClassifications: classificationRecords.imageClassifications,
        markdownClassifications: classificationRecords.markdownClassifications,
        aggregateClassifications: classificationRecords.aggregateClassifications,
        nativeReviewClassifications: classificationRecords.nativeReviewClassifications,
        deferredTextClassifications: classificationRecords.deferredTextClassifications,
        rawReviewBatchBytes: reviewBatch.bytes,
        rawFailureBytes: Object.fromEntries(Object.entries(failures).map(([key, record]) => [key, record.bytes]))
    });

    const maintenanceRoot = path.join(processDir, 'review-reader-maintenance');
    const manifestPath = path.join(maintenanceRoot, batchId, 'manifest.json');
    const nextCommand = buildNextCommand(state.value, options.processId, manifestPath);

    let applied = false;
    if (options.apply) {
        assertProcessStopped(processDir);
        files.set('manifest.json', serialize(manifest));
        writeDirectoryAtomically(maintenanceRoot, batchId, files);
        applied = true;
    }

    return {
        applied,
        dryRun: !applied,
        conferenceId: options.conferenceId,
        processId: options.processId,
        batchId,
        manifestPath,
        manifestSha256: manifest.manifestSha256,
        reviewBatchSha256: resolvedBatchSha,
        generationSha256: generation.value.generationSha256,
        identity,
        members: members.map(row => ({
            paperId: row.paperId,
            executionId: row.executionId,
            feedbackMode: row.feedbackMode
        })),
        counts: {
            members: members.length,
            deferredImages: classificationEntries.imageClassifications.filter(entry => (
                classificationRecords.imageClassifications[entry.classificationSha256]?.value?.kind === 'deferred-review'
            )).length,
            semanticImages: classificationEntries.imageClassifications.filter(entry => (
                classificationRecords.imageClassifications[entry.classificationSha256]?.value?.kind === 'reader-semantic'
            )).length,
            deferredAggregate: classificationEntries.aggregateClassifications.length,
            deferredTransient: classificationEntries.nativeReviewClassifications.length,
            deferredText: classificationEntries.deferredTextClassifications.length
        },
        nextCommand,
        manifest
    };
}

function formatSummary(result) {
    const mode = result.applied ? '已写入' : '只读预检（--dry-run）';
    const lines = [
        `[conference-maintenance-prepare] ${mode} | conference=${result.conferenceId} | process=${result.processId}`,
        `  batchId=${result.batchId} | manifestSha256=${result.manifestSha256}`,
        `  manifest=${result.manifestPath}`,
        `  members=${result.counts.members} | deferredImages=${result.counts.deferredImages} | semanticImages=${result.counts.semanticImages} | deferredAggregate=${result.counts.deferredAggregate} | deferredTransient=${result.counts.deferredTransient} | deferredText=${result.counts.deferredText}`,
        `  下一步命令：${result.nextCommand}`
    ];
    return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime(path.basename(__filename));
    const options = parseArgs(argv);
    if (options.help) {
        process.stdout.write(`${USAGE}\n`);
        return { help: true };
    }
    const result = prepareMaintenance(options);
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
    BATCH_CONTRACT,
    parseArgs,
    prepareMaintenance,
    formatSummary,
    main
};

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`[conference-maintenance-prepare] ${error.message}`);
        process.exitCode = 1;
    }
}
