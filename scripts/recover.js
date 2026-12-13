#!/usr/bin/env node
'use strict';
// 只读恢复决策：读当前失败集，按错误码给出唯一建议入口与可复制命令。
// 默认只打印计划；--execute --yes 才会调用既有入口（仍受原入口的全部门禁）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const errorCodes = require('./lib/error-codes.js');
const { redactSensitive } = require('./lib/error-guidance.js');

const ROOT = path.resolve(__dirname, '..');
const CURRENT = path.join(ROOT, 'data', 'current');
const RUNTIME = path.join(ROOT, 'data', 'runtime');
const VALID_WORKFLOWS = Object.freeze(['daily', 'conference', 'history']);
const CONFERENCE_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONFERENCE_PUB_SKIP_DIRS = new Set(['page-review-failures', 'page-review-batch-failures', 'locks']);
const MAX_HELP_FILE_BYTES = 10 * 1024 * 1024;

function beijingDate(now = new Date()) {
    const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
    return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
}

function parseRecoveryDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('--date 必须是有效的 YYYY-MM-DD 日期');
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new Error('--date 必须是真实有效的日历日期');
    return value;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalString = value => value === undefined || value === null || typeof value === 'string';
function savedPaperId(paper) {
    // 与 utils.normalizedId 的已保存标识优先级和规范化一致；不为廉价诊断导入分析器。
    const raw = paper.paper_id || paper.arxivId || paper.id || '';
    return String(raw)
        .trim()
        .replace(/^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\//i, '')
        .replace(/[?#].*$/, '')
        .replace(/\/+$/, '')
        .replace(/^arxiv:/i, '')
        .replace(/\.pdf$/i, '')
        .replace(/v\d+$/i, '')
        .trim()
        .toLowerCase();
}
function issueShapeValid(issue) {
    return isObject(issue) && ['severity', 'level', 'description', 'message', 'issue', 'file', 'path']
        .every(field => optionalString(issue[field]));
}
function savedRecordShape(value, kind, date) {
    if (kind === 'analysis' && Array.isArray(value)) {
        return value.every(isObject) ? { state: 'unsupported_legacy', detail: '旧数组未验证目标日期；本入口不推断日期或迁移' }
            : { state: 'invalid_shape', detail: '旧数组包含无效记录' };
    }
    if (!isObject(value)) return { state: 'invalid_shape', detail: '顶层须为对象' };
    const dateField = kind === 'analysis' ? 'batchDate' : 'date';
    if (kind === 'analysis' && value[dateField] == null && Array.isArray(value.papers)) {
        return { state: 'unsupported_legacy', detail: '缺少顶层batchDate，无法确认目标范围；不使用今日日期回退' };
    }
    try { parseRecoveryDate(value[dateField]); }
    catch (_) { return { state: 'invalid_shape', detail: `${dateField}须为真实日历日期` }; }
    if (value[dateField] !== date) return { state: 'date_mismatch', detail: `${dateField}与目标日期不同` };
    if (kind === 'analysis') {
        if (!Array.isArray(value.papers)) return { state: 'invalid_shape', detail: 'papers须为数组' };
        for (const paper of value.papers) {
            if (!isObject(paper) || !['paper_id', 'arxivId', 'id'].every(field => optionalString(paper[field]))
                || !savedPaperId(paper)
                || !['error', 'latestAnalysisAttemptError', 'latestAnalysisAttemptErrorCode', 'analysisStatus']
                    .every(field => optionalString(paper[field]))
                || (paper.digestStatus != null && (!isObject(paper.digestStatus)
                    || !optionalString(paper.digestStatus.latestAttemptStatus)))) {
                return { state: 'invalid_shape', detail: 'papers成员的标识或诊断字段类型无效' };
            }
        }
    } else {
        if (!Object.hasOwn(value, 'files') && !Object.hasOwn(value, 'issues')) return { state: 'invalid_shape', detail: '缺少files与issues保存通道' };
        if ((Object.hasOwn(value, 'files') && !Array.isArray(value.files))
            || (Object.hasOwn(value, 'issues') && !Array.isArray(value.issues))) return { state: 'invalid_shape', detail: 'files与issues须为数组' };
        for (const file of value.files || []) {
            if (!isObject(file) || typeof file.path !== 'string' || !file.path.trim()
                || (file.passed != null && typeof file.passed !== 'boolean')
                || !optionalString(file.failureKind)
                || (file.issues !== undefined && !Array.isArray(file.issues))
                || !(file.issues || []).every(issueShapeValid)) return { state: 'invalid_shape', detail: 'files成员或issues类型无效' };
        }
        if (!(value.issues || []).every(issueShapeValid)) return { state: 'invalid_shape', detail: '批次issues成员类型无效' };
    }
    return { state: 'valid' };
}
function readSavedRecord(file, kind, date, readFile = fs.readFileSync) {
    let bytes;
    try { bytes = readFile(file); }
    catch (error) {
        return { kind, ref: file, state: error.code === 'ENOENT' ? 'missing' : 'unreadable',
            ...(error.code === 'ENOENT' ? {} : { ioCode: redactSensitive(String(error.code || 'UNKNOWN')).slice(0, 64) }) };
    }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch (_) { return { kind, ref: file, sha256, state: 'invalid_json' }; }
    return { kind, ref: file, sha256, ...savedRecordShape(value, kind, date), value };
}

function readBlogReviewHelp(date, options = {}) {
    const currentDir = options.currentDir || CURRENT;
    const file = path.join(currentDir, `blog-review-help-${date}.json`);
    const readFile = options.readFile || fs.readFileSync;
    if (!options.readFile) {
        let stat;
        try { stat = fs.lstatSync(file); } catch (_) { return null; }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HELP_FILE_BYTES) return null;
    }
    let bytes;
    try { bytes = readFile(file); } catch (_) { return null; }
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { return null; }
    if (!isObject(parsed)) return null;
    // 若 blog-review-help-v1 绑定了 sourceFailureSha256 且与当前失败文件 SHA 不符，跳过过期提示。
    if (
        options.expectedFailureSha256
        && typeof parsed.sourceFailureSha256 === 'string'
        && parsed.sourceFailureSha256
        && parsed.sourceFailureSha256 !== options.expectedFailureSha256
    ) {
        return null;
    }
    const hints = [];
    const items = Array.isArray(parsed.entries)
        ? parsed.entries
        : (Array.isArray(parsed.files)
            ? parsed.files
            : (Array.isArray(parsed.issues) ? parsed.issues : (Array.isArray(parsed.suggestions) ? parsed.suggestions : [])));
    for (const item of items) {
        if (typeof item === 'string' && item.trim()) {
            hints.push(redactSensitive(item.trim()).slice(0, 200));
        } else if (isObject(item)) {
            const target = String(item.page || item.file || item.path || '').split('/').pop();
            const text = String(
                item.howToFix || item.suggestion || item.action || item.claim
                || item.description || item.message || item.summary || ''
            ).trim();
            const route = typeof item.route === 'string' && item.route.trim() ? `[${item.route.trim()}] ` : '';
            if (text) {
                hints.push(redactSensitive(target ? `${target}: ${route}${text}` : `${route}${text}`).slice(0, 200));
            }
        }
    }
    if (typeof parsed.summary === 'string' && parsed.summary.trim() && hints.length === 0) {
        hints.push(redactSensitive(parsed.summary.trim()).slice(0, 200));
    }
    return { ref: file, hints };
}

function collectSavedRecoveryState(date, options = {}) {
    parseRecoveryDate(date);
    const currentDir = options.currentDir || CURRENT;
    const sources = [
        readSavedRecord(path.join(currentDir, 'deep-analysis-result.json'), 'analysis', date, options.readFile),
        readSavedRecord(path.join(currentDir, `blog-review-failure-${date}.json`), 'review', date, options.readFile)
    ];
    const failures = [];
    const analysis = sources[0].state === 'valid' ? sources[0].value : null;
    const papers = analysis?.papers || [];
    for (const paper of papers) {
        const message = paper.latestAnalysisAttemptError || paper.error || '';
        const code = paper.latestAnalysisAttemptErrorCode || '';
        const statusHint = String(paper.digestStatus?.latestAttemptStatus || paper.analysisStatus || '');
        if (!message && !code && statusHint !== 'analysis_failed' && !paper.analysisFactReviewObligation) continue;
        if (message || code || statusHint === 'analysis_failed') {
            const entry = errorCodes.classify(`${code} ${message}`);
            failures.push({
                source: 'analysis', paperId: savedPaperId(paper),
                code: entry.id, label: entry.label, retryable: entry.retryable,
                command: entry.command.replace(/<DATE>/g, date), doc: entry.doc,
                message: redactSensitive(String(message)).slice(0, 200)
            });
        }
        if (paper.analysisFactReviewObligation) {
            failures.push({ source: 'analysis', paperId: savedPaperId(paper),
                code: 'fact-review-obligation', label: '事实反馈义务未完成', retryable: false,
                command: 'npm run batch -- --fact-feedback-file <FILE>', doc: 'docs/reader-explicit-retry.md', message: '存在 analysisFactReviewObligation，须先完成当前事实反馈。' });
        }
    }
    const review = sources[1].state === 'valid' ? sources[1].value : null;
    const files = review && Array.isArray(review.files) ? review.files : [];
    for (const file of files) {
        const issues = Array.isArray(file.issues) ? file.issues : [];
        for (const issue of issues) {
            if (!/error/i.test(String(issue.severity || issue.level || ''))) continue;
            const description = String(issue.description || issue.message || issue.issue || '');
            const entry = errorCodes.classify(description);
            failures.push({ source: 'review', page: String(file.path || '').split('/').pop(),
                code: entry.id, label: entry.label, retryable: entry.retryable,
                command: entry.command.replace(/<DATE>/g, date), doc: entry.doc, message: redactSensitive(description).slice(0, 200) });
        }
        if (file.passed !== true && !issues.some(issue => /error/i.test(String(issue.severity || issue.level || '')))) {
            failures.push({ source: 'review', page: String(file.path || '').split('/').pop(),
                code: 'blog-push-guard', label: '页面未通过审查或未完成', retryable: false,
                command: `npm run blog:review -- --date ${date}`, doc: 'docs/maintenance.md',
                message: redactSensitive(String(file.failureKind || 'passed=false')).slice(0, 200) });
        }
    }
    if (review && Array.isArray(review.issues)) for (const issue of review.issues) {
        if (!/error/i.test(String(issue.severity || issue.level || ''))) continue;
        const description = String(issue.description || issue.message || issue.issue || '');
        const entry = errorCodes.classify(description);
        failures.push({
            source: 'review', scope: 'batch', page: String(issue.file || issue.path || '').split('/').pop(),
            code: entry.id, label: entry.label, retryable: entry.retryable,
            command: entry.command.replace(/<DATE>/g, date), doc: entry.doc,
            message: redactSensitive(description).slice(0, 200)
        });
    }
    const reviewHelp = readBlogReviewHelp(date, {
        ...options,
        expectedFailureSha256: sources[1].state === 'valid' ? sources[1].sha256 : null
    });
    const blocked = sources.some(source => !['valid', 'missing'].includes(source.state));
    const status = blocked ? 'blocked' : sources.some(source => source.state === 'missing') ? 'partial' : 'collected';
    return { ...require('./lib/protocol-codec').recordHeader('recover-saved-records', 'recover-saved-records'), date, collectionMode: 'saved_records', semanticCoverage: 'not_checked', status,
        coverage: { analysisRecords: analysis ? papers.length : null, reviewFiles: review ? files.length : null,
            reviewBatchIssues: review ? (review.issues || []).length : null, scopeComplete: false,
            sources: sources.map(({ value, ...source }) => source) },
        blockers: sources.filter(source => source.state !== 'valid').map(({ kind, state, detail, ioCode }) => ({ kind, state,
            ...(detail ? { detail } : {}), ...(ioCode ? { ioCode } : {}) })),
        ...(reviewHelp && reviewHelp.hints.length ? { reviewHelpHints: reviewHelp.hints } : {}),
        failures };
}

function readJsonRecordStrict(file, readFile = fs.readFileSync) {
    let bytes;
    try { bytes = readFile(file); }
    catch (error) {
        return { state: error?.code === 'ENOENT' ? 'missing' : 'unreadable', value: null, error: error?.code || 'IO_ERROR' };
    }
    try {
        const value = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes));
        return isObject(value) ? { state: 'valid', value } : { state: 'invalid_shape', value: null };
    } catch (_) {
        return { state: 'invalid_json', value: null };
    }
}

function listSubdirs(dirPath) {
    try {
        const stat = fs.lstatSync(dirPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
        return fs.readdirSync(dirPath, { withFileTypes: true })
            .filter(entry => !entry.isSymbolicLink() && entry.isDirectory())
            .map(entry => entry.name)
            .sort();
    } catch (_) {
        return [];
    }
}

function collectConferenceRecoveryState(options = {}) {
    const runtimeDir = options.runtimeDir || RUNTIME;
    const conferenceFilter = options.conferenceId ? String(options.conferenceId).trim().toLowerCase() : null;
    if (conferenceFilter && !CONFERENCE_ID_RE.test(conferenceFilter)) {
        throw new Error(`--conference-id 格式无效：${options.conferenceId}`);
    }
    const readFile = options.readFile || fs.readFileSync;
    const failures = [];
    const blockers = [];
    const scannedDirs = [];

    // 1. 会议处理状态：实际目录结构为 conference-processes/<processUuid>/state.json
    const procRoot = path.join(runtimeDir, 'conference-processes');
    for (const procId of listSubdirs(procRoot)) {
        if (!UUID_RE.test(procId)) continue;
        const stateFile = path.join(procRoot, procId, 'state.json');
        const loaded = readJsonRecordStrict(stateFile, readFile);
        if (loaded.state === 'missing') continue;
        if (loaded.state !== 'valid') {
            blockers.push({ kind: `conference-process:${procId}`, state: loaded.state });
            continue;
        }
        const stateObj = loaded.value;
        const detectedConfId = String(
            stateObj.conferenceId
            || stateObj.authority?.conferenceId
            || stateObj.conference?.id
            || ''
        ).trim().toLowerCase();
        if (conferenceFilter && detectedConfId && detectedConfId !== conferenceFilter) continue;
        if (conferenceFilter && !detectedConfId) continue;
        scannedDirs.push(path.join(procRoot, procId));
        const itemList = Array.isArray(stateObj.items)
            ? stateObj.items
            : (isObject(stateObj.items) ? Object.entries(stateObj.items).map(([k, v]) => ({ paperId: k, ...(isObject(v) ? v : {}) })) : []);
        for (const item of itemList) {
            if (!isObject(item)) continue;
            const itemStatus = String(item.status || '').toLowerCase();
            const rawErr = item.lastError || item.lastFailure?.message || item.lastFailure?.error || item.error || '';
            if (itemStatus !== 'failed' && !rawErr) continue;
            const msg = String(rawErr || `状态=${itemStatus || 'failed'}`);
            const entry = errorCodes.classify(msg);
            failures.push({
                source: 'conference-process',
                paperId: String(item.paperId || item.id || `${detectedConfId || 'conference'}/${procId}`),
                code: entry.id,
                label: entry.label,
                retryable: entry.retryable,
                command: 'npm run conference:process -- --status --catalog <CATALOG> --report <REPORT> --filter <FILTER_UUID>',
                doc: 'docs/conference-workflow.md',
                message: redactSensitive(msg).slice(0, 200)
            });
        }
    }

    // 2. 会议发布事务：conference-publications/<conferenceId>/<processUuid>/{generation,review,publish}.json
    const pubRoot = path.join(runtimeDir, 'conference-publications');
    for (const confId of listSubdirs(pubRoot)) {
        if (CONFERENCE_PUB_SKIP_DIRS.has(confId) || confId.startsWith('page-review-') || !CONFERENCE_ID_RE.test(confId)) continue;
        if (conferenceFilter && confId.toLowerCase() !== conferenceFilter) continue;
        const confDir = path.join(pubRoot, confId);
        scannedDirs.push(confDir);
        for (const procId of listSubdirs(confDir)) {
            if (!UUID_RE.test(procId)) continue;
            const txDir = path.join(confDir, procId);
            const gen = readJsonRecordStrict(path.join(txDir, 'generation.json'), readFile);
            const rev = readJsonRecordStrict(path.join(txDir, 'review.json'), readFile);
            const pub = readJsonRecordStrict(path.join(txDir, 'publish.json'), readFile);
            for (const [label, rec] of [['generation', gen], ['review', rev], ['publish', pub]]) {
                if (rec.state !== 'valid' && rec.state !== 'missing') {
                    blockers.push({ kind: `conference-publication:${confId}/${procId}:${label}`, state: rec.state });
                }
            }
            if (gen.state === 'valid' && rev.state === 'missing') {
                failures.push({
                    source: 'conference-publication',
                    page: `${confId}/${procId}`,
                    code: 'blog-review-pending',
                    label: '会议页面已生成但尚未通过审查',
                    retryable: true,
                    command: `npm run conference:publish:review -- --conference-id ${confId} --process-id ${procId}`,
                    doc: 'docs/conference-workflow.md',
                    message: '已存在 generation.json，但缺少 review.json'
                });
            } else if (rev.state === 'valid' && pub.state === 'missing') {
                failures.push({
                    source: 'conference-publication',
                    page: `${confId}/${procId}`,
                    code: 'blog-push-pending',
                    label: '会议页面已通过审查但尚未推送',
                    retryable: false,
                    command: `npm run conference:publish:push -- --conference-id ${confId} --process-id ${procId}`,
                    doc: 'docs/conference-workflow.md',
                    message: '已存在 review.json，但缺少 publish.json'
                });
            }
        }
    }

    const status = blockers.length > 0 ? 'blocked' : (scannedDirs.length > 0 ? 'collected' : 'partial');
    return {
        workflow: 'conference',
        ...(conferenceFilter ? { conferenceId: conferenceFilter } : {}),
        collectionMode: 'saved_records',
        semanticCoverage: 'not_checked',
        status,
        blockers: blockers.length > 0 ? blockers : (scannedDirs.length > 0 ? [] : [{ kind: 'conference-runtime', state: 'missing' }]),
        failures
    };
}

function collectHistoryRecoveryState(options = {}) {
    const runtimeDir = options.runtimeDir || RUNTIME;
    const readFile = options.readFile || fs.readFileSync;
    const failures = [];
    const blockers = [];
    const scannedDirs = [];

    // 1. 历史直接重写暂停标记：位于 historical-direct-rewrite-registries/*.pause 与 fetched-arxiv-sources/*.pause
    for (const subdir of ['historical-direct-rewrite-registries', 'fetched-arxiv-sources']) {
        const dirPath = path.join(runtimeDir, subdir);
        try {
            const stat = fs.lstatSync(dirPath);
            if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
            scannedDirs.push(dirPath);
            for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
                if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.pause')) continue;
                const loaded = readJsonRecordStrict(path.join(dirPath, entry.name), readFile);
                if (loaded.state !== 'valid') {
                    blockers.push({ kind: `${subdir}:${entry.name}`, state: loaded.state });
                    continue;
                }
                const pauseObj = loaded.value;
                const detail = pauseObj?.reason?.detail || pauseObj?.reason?.code || '检测到暂停标记';
                failures.push({
                    source: 'history-execution',
                    paperId: entry.name.replace(/\.pause$/, ''),
                    code: 'workflow-paused',
                    label: '历史直接重写已暂停',
                    retryable: true,
                    command: 'npm run history:status -- --plan <PLAN_FILE>',
                    doc: 'docs/maintenance.md',
                    message: redactSensitive(String(detail)).slice(0, 200)
                });
            }
        } catch (_) {}
    }

    // 2. 历史发布事务：historical-direct-publications/<publicationUuid>/{plan,review,publication,online-verification}.json
    const pubRoot = path.join(runtimeDir, 'historical-direct-publications');
    for (const pubId of listSubdirs(pubRoot)) {
        if (!UUID_RE.test(pubId)) continue;
        const txDir = path.join(pubRoot, pubId);
        scannedDirs.push(txDir);
        const planRec = readJsonRecordStrict(path.join(txDir, 'plan.json'), readFile);
        const reviewRec = readJsonRecordStrict(path.join(txDir, 'review.json'), readFile);
        const pubRec = readJsonRecordStrict(path.join(txDir, 'publication.json'), readFile);
        const verifyRec = readJsonRecordStrict(path.join(txDir, 'online-verification.json'), readFile);
        for (const [label, rec] of [['plan', planRec], ['review', reviewRec], ['publication', pubRec], ['online-verification', verifyRec]]) {
            if (rec.state !== 'valid' && rec.state !== 'missing') {
                blockers.push({ kind: `history-publication:${pubId}:${label}`, state: rec.state });
            }
        }
        if (planRec.state === 'valid' && reviewRec.state === 'missing') {
            failures.push({
                source: 'history-publication',
                page: pubId,
                code: 'blog-review-pending',
                label: '历史发布已生成但尚未审查',
                retryable: true,
                command: `npm run history:publication -- review --apply --publication-id ${pubId}`,
                doc: 'docs/maintenance.md',
                message: '已存在 plan.json，但缺少 review.json'
            });
        } else if (reviewRec.state === 'valid' && pubRec.state === 'missing') {
            failures.push({
                source: 'history-publication',
                page: pubId,
                code: 'blog-push-pending',
                label: '历史发布已审查但尚未推送',
                retryable: false,
                command: `npm run history:publication -- publish --apply --publication-id ${pubId}`,
                doc: 'docs/maintenance.md',
                message: '已存在 review.json，但缺少 publication.json'
            });
        } else if (pubRec.state === 'valid') {
            const v = verifyRec.value;
            const pubOid = String(pubRec.value?.remoteVerifiedOid || pubRec.value?.publicationCommit || '').toLowerCase();
            const verifyOid = String(v?.remoteVerifiedOid || v?.publicationCommit || '').toLowerCase();
            const oidBound = !pubOid || (verifyOid && verifyOid === pubOid);
            const idBound = !v?.publicationId || v.publicationId === pubId;
            const fullyVerified = verifyRec.state === 'valid'
                && v.webVerified === true
                && v.pagesDeployVerified === true
                && oidBound
                && idBound;
            if (!fullyVerified) {
                failures.push({
                    source: 'history-publication',
                    page: pubId,
                    code: 'online-verify-pending',
                    label: '历史发布已推送但线上核验未通过',
                    retryable: true,
                    command: `npm run verify:web -- --historical-publication-id ${pubId} --wait`,
                    doc: 'docs/maintenance.md',
                    message: verifyRec.state === 'valid'
                        ? 'online-verification.json 未同时满足 webVerified/pagesDeployVerified 或 OID 绑定'
                        : '缺少 online-verification.json'
                });
            }
        }
    }

    const status = blockers.length > 0 ? 'blocked' : (scannedDirs.length > 0 ? 'collected' : 'partial');
    return {
        workflow: 'history',
        collectionMode: 'saved_records',
        semanticCoverage: 'not_checked',
        status,
        blockers: blockers.length > 0 ? blockers : (scannedDirs.length > 0 ? [] : [{ kind: 'history-runtime', state: 'missing' }]),
        failures
    };
}

function collectFailures(date, options = {}) {
    const state = collectSavedRecoveryState(date, options);
    if (state.status === 'blocked') throw new Error(`恢复输入被阻断：${state.blockers.map(item => `${item.kind}:${item.state}`).join(', ')}`);
    return state.failures;
}

function plan(failures) {
    const byCommand = new Map();
    for (const failure of failures) {
        const key = failure.command;
        if (!byCommand.has(key)) {
            byCommand.set(key, {
                command: key,
                code: failure.code,
                codes: [failure.code],
                label: failure.label,
                labels: [failure.label],
                retryable: Boolean(failure.retryable),
                items: []
            });
        } else {
            const group = byCommand.get(key);
            if (!group.codes.includes(failure.code)) group.codes.push(failure.code);
            if (!group.labels.includes(failure.label)) group.labels.push(failure.label);
            group.retryable = Boolean(group.retryable && failure.retryable);
        }
        byCommand.get(key).items.push(failure);
    }
    return [...byCommand.values()].sort((left, right) => left.command.localeCompare(right.command));
}

function render(date, failures, groups, snapshot = null) {
    const lines = [`恢复计划（${date}）：${failures.length} 个失败项，${groups.length} 个建议入口`];
    if (snapshot) {
        lines.push(`采集状态：${snapshot.status}；collectionMode=saved_records；semanticCoverage=not_checked；未核正式完整范围或资格。`);
        for (const blocker of snapshot.blockers) lines.push(`输入：${blocker.kind} ${blocker.state}${blocker.detail ? `（${blocker.detail}）` : ''}`);
        if (Array.isArray(snapshot.reviewHelpHints) && snapshot.reviewHelpHints.length) {
            lines.push(`审查辅助提示（blog-review-help）：`);
            for (const hint of snapshot.reviewHelpHints.slice(0, 6)) lines.push(`  * ${hint}`);
        }
    }
    for (const group of groups) {
        const labelDisplay = Array.isArray(group.labels) && group.labels.length > 1 ? group.labels.join(' / ') : group.label;
        const codeDisplay = Array.isArray(group.codes) && group.codes.length > 1 ? group.codes.join(', ') : group.code;
        lines.push(`\n建议入口：${group.command}`);
        lines.push(`  类型：${labelDisplay}（${codeDisplay}，${group.retryable ? '可重试' : '需检查后再试'}）`);
        for (const item of group.items.slice(0, 8)) {
            const subject = item.page ? `页面 ${item.page}` : `论文 ${item.paperId || '?'}`;
            lines.push(`  - ${subject}：${item.message}`);
        }
        if (group.items.length > 8) lines.push(`  …还有 ${group.items.length - 8} 项`);
    }
    if (!failures.length) lines.push('未发现可采集的已保存失败项；这不表示正式资格通过。可用 npm run digest:status -- --date <DATE> 查看完整状态。');
    lines.push('\n注意：recover 默认只读；--execute --yes 才会调用上面的入口，且入口自身门禁仍然生效。');
    return lines.join('\n');
}

const AUTO_EXECUTE_DISALLOWED_SCRIPTS = new Set([
    'recover',
    'blog:push',
    'conference:publish:push',
    'history:publication'
]);

function buildExecutionArgs(command, date) {
    const tokens = String(command || '').trim().split(/\s+/);
    if (tokens[0] !== 'npm' || tokens[1] !== 'run' || !tokens[2]) return null;
    if (AUTO_EXECUTE_DISALLOWED_SCRIPTS.has(tokens[2]) || String(command).includes('<FILE>') || String(command).includes('SPEC.json')) return null;
    const extras = tokens.slice(3).filter(token => token !== '--').map(token => token === '<DATE>' ? date : token);
    if (extras.some(token => token.startsWith('<') && token.endsWith('>'))) return null;
    // 日期已由 collectFailures 把 <DATE> 替换；不要给不认 --date 的工具（config:check/validate:data）自动补参数。
    return ['run', tokens[2], '--', ...extras];
}

function main(argv = process.argv.slice(2), dependencies = {}) {
    try { require('./env-loader').requireExternalRuntime('recover.js'); } catch (error) { console.error(`[recover] ${error.message}`); return 1; }

    const options = { date: null, workflow: 'daily', conferenceId: null, json: false, execute: false, yes: false, strict: false };
    for (let index = 0; index < argv.length; index += 1) {
        const value = argv[index];
        if (value === '--date') {
            const next = argv[++index];
            if (!next || next.startsWith('--')) throw new Error('--date 缺少 YYYY-MM-DD');
            options.date = next;
        } else if (value === '--workflow' || value.startsWith('--workflow=')) {
            const raw = value === '--workflow' ? argv[++index] : value.slice('--workflow='.length);
            const next = String(raw || '').trim().toLowerCase();
            if (!VALID_WORKFLOWS.includes(next)) throw new Error(`--workflow 必须是 ${VALID_WORKFLOWS.join('|')} 之一`);
            options.workflow = next;
        } else if (value === '--conference-id' || value === '--conference' || value.startsWith('--conference-id=') || value.startsWith('--conference=')) {
            const raw = (value === '--conference-id' || value === '--conference') ? argv[++index] : value.slice(value.indexOf('=') + 1);
            const next = String(raw || '').trim().toLowerCase();
            if (!CONFERENCE_ID_RE.test(next)) throw new Error('--conference-id 格式无效');
            options.conferenceId = next;
        }
        else if (value === '--json') options.json = true;
        else if (value === '--execute') options.execute = true;
        else if (value === '--yes') options.yes = true;
        else if (value === '--strict') options.strict = true;
        else if (value === '--help') options.help = true;
        else throw new Error(`未知参数：${value}`);
    }
    if (options.help) {
        console.log('用法: node scripts/recover.js [--workflow daily|conference|history] [--date YYYY-MM-DD] [--conference-id ID] [--json] [--strict] [--execute --yes]');
        return 0;
    }
    if (options.conferenceId && options.workflow !== 'conference') {
        throw new Error('--conference-id 仅可与 --workflow conference 搭配使用');
    }
    if (options.date && options.workflow !== 'daily') {
        throw new Error('--date 仅适用于 --workflow daily');
    }
    if (options.execute && options.workflow !== 'daily') {
        throw new Error('--execute 仅允许在 --workflow daily 使用；会议与历史恢复命令请核对后显式手工执行');
    }
    const label = options.workflow === 'daily'
        ? parseRecoveryDate(options.date || beijingDate())
        : (options.conferenceId ? `${options.workflow}:${options.conferenceId}` : options.workflow);
    const snapshot = options.workflow === 'daily'
        ? collectSavedRecoveryState(label, dependencies)
        : (options.workflow === 'conference'
            ? collectConferenceRecoveryState({ ...dependencies, conferenceId: options.conferenceId })
            : collectHistoryRecoveryState(dependencies));
    const date = options.workflow === 'daily' ? label : beijingDate();
    const { failures } = snapshot;
    const groups = plan(failures);
    if (options.json) console.log(JSON.stringify({ ...snapshot, plan: groups }, null, 2));
    else console.log(render(label, failures, groups, snapshot));
    if (snapshot.status === 'blocked' || (options.execute && snapshot.status === 'partial')) return 2;
    if (!options.execute) return options.strict && (failures.length || snapshot.status === 'partial') ? 1 : 0;
    if (!options.yes) throw new Error('--execute 需要同时传 --yes（确认会调用真实入口）');
    let skipped = 0;
    for (const group of groups) {
        if (!group.command.startsWith('npm run ')) { skipped += 1; console.log(`\n跳过非 npm 命令（请手工执行）：${group.command}`); continue; }
        const args = buildExecutionArgs(group.command, date);
        if (!args) { skipped += 1; console.log(`\n需手工执行（含占位符或自指）：${group.command}`); continue; }
        const groupCodes = Array.isArray(group.codes) && group.codes.length ? group.codes.join(', ') : group.code;
        console.log(`\n执行：npm ${args.join(' ')}（来自 ${groupCodes}）`);
        const result = (dependencies.spawnSync || spawnSync)('npm', args, { stdio: 'inherit', cwd: ROOT });
        if (result.status !== 0) return result.status || 1;
    }
    if (skipped) { console.log(`\n共 ${skipped} 个入口需要手工执行，未视为已恢复。`); return options.strict ? 1 : 2; }
    return 0;
}

module.exports = {
    VALID_WORKFLOWS,
    beijingDate,
    parseRecoveryDate,
    readSavedRecord,
    readBlogReviewHelp,
    collectSavedRecoveryState,
    collectConferenceRecoveryState,
    collectHistoryRecoveryState,
    buildExecutionArgs,
    collectFailures,
    plan,
    render,
    main
};

if (require.main === module) {
    try { process.exitCode = main(); } catch (error) { console.error(`[recover] ${error.message}`); process.exitCode = 2; }
}
