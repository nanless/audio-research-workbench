'use strict';

// 撤回“未完成且从未被任何阶段消费、所有候选均为终态失败”的误建 Reader 事实义务。
// 不改正文、来源、阶段证明、候选、次数或费用；只解除该 pending 义务并留下不可变审计记录。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const daily = require('./daily-fresh-source-plan');
const factReview = require('./daily-fact-review');
const pending = require('./pending-fact-feedback');
const dispositions = require('./daily-fact-dispositions');
const immutable = require('./immutable-file');
const { normalizedId } = require('../utils');

const RECORD_CONTRACT = 'daily-reader-pending-feedback-withdrawal-v1';
const MANIFEST_CONTRACT = 'daily-reader-pending-feedback-withdrawal-manifest-v1';
const RECORD_SCHEMA = {
    name: RECORD_CONTRACT,
    version: 1,
    fields: ['contract', 'schemaFingerprint', 'withdrawalId', 'createdAt', 'batchDate', 'runId',
        'paperId', 'authorization', 'authorizationSha256', 'reason', 'reasonSha256',
        'manifestFile', 'manifestSha256', 'feedbackFile', 'feedbackFileSha256', 'feedbackSha256',
        'pendingProofSha256', 'coreAnalysisSha256', 'coreSummarySha256', 'sourceFiles',
        'parentArticleSha256', 'parentPlanSha256', 'parentPaperSha256', 'parentSuccessViewSha256',
        'afterPaperSha256', 'consumedStages', 'stageFactReviewFingerprints', 'failedCandidates',
        'latestFailureSnapshot', 'recordSha256']
};
const MANIFEST_SCHEMA = {
    name: MANIFEST_CONTRACT,
    version: 1,
    fields: ['contract', 'schemaFingerprint', 'batchDate', 'runId', 'authorization',
        'authorizedAt', 'withdrawals'],
    withdrawalFields: ['paperId', 'feedbackSha256', 'reason', 'expectedPaperSha256']
};
const RECORD_FINGERPRINT = daily.stableHash(RECORD_SCHEMA);
const MANIFEST_FINGERPRINT = daily.stableHash(MANIFEST_SCHEMA);
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const FAILURE_FIELDS = ['latestAnalysisAttemptError', 'latestAnalysisAttemptAt',
    'latestAnalysisAttemptErrorCode', 'latestAnalysisAttemptRetryable',
    'latestAnalysisAttemptErrorCategory', 'latestAnalysisAttemptErrorStatus',
    'latestAnalysisAttemptErrorScope'];
const TERMINAL_READER_CODES = new Set([
    'READER_REPAIR_ATTEMPTS_EXHAUSTED', 'READER_REPAIR_NO_PROGRESS', 'READER_FULL_ATTEMPTS_EXHAUSTED'
]);

function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    error.retryable = false;
    throw error;
}

function need(condition, message) {
    if (!condition) fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', message);
}

function sha256(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function validateManifestValue(value) {
    need(value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).sort().join(',') === [...MANIFEST_SCHEMA.fields].sort().join(','),
    '撤回清单字段不完整或包含未知字段');
    need(value.contract === MANIFEST_CONTRACT && value.schemaFingerprint === MANIFEST_FINGERPRINT,
        '撤回清单合同或结构指纹不符');
    need(/^\d{4}-\d{2}-\d{2}$/.test(String(value.batchDate || '')), '撤回清单日期无效');
    need(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(String(value.runId || '')),
        '撤回清单运行身份无效');
    need(typeof value.authorization === 'string' && value.authorization.trim()
        && value.authorization.length <= 4000, '撤回清单缺少明确授权说明');
    need(typeof value.authorizedAt === 'string' && Number.isFinite(Date.parse(value.authorizedAt))
        && value.authorizedAt.length <= 64, '撤回清单缺少有效授权时间');
    need(Array.isArray(value.withdrawals) && value.withdrawals.length >= 1
        && value.withdrawals.length <= 64, '撤回清单必须明确列出 1–64 篇论文');
    const seen = new Set();
    for (const item of value.withdrawals) {
        need(item && typeof item === 'object' && !Array.isArray(item)
            && Object.keys(item).sort().join(',') === [...MANIFEST_SCHEMA.withdrawalFields].sort().join(','),
        '撤回条目字段不完整或包含未知字段');
        need(/^\d{4}\.\d{4,5}$/.test(String(item.paperId || '')), '撤回条目论文编号无效');
        need(SHA.test(String(item.feedbackSha256 || '')), '撤回条目反馈 SHA 无效');
        need(typeof item.reason === 'string' && item.reason.trim() && item.reason.length <= 4000,
            '撤回条目缺少误建原因');
        need(SHA.test(String(item.expectedPaperSha256 || '')), '撤回条目父稿 CAS 无效');
        need(!seen.has(item.paperId), '撤回清单不能重复论文');
        seen.add(item.paperId);
    }
    return value;
}

function readManifest(filename) {
    need(typeof filename === 'string' && path.isAbsolute(filename), '撤回清单须为绝对路径');
    let raw;
    let fd;
    try {
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        need(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600 && stat.size <= 2 * 1024 * 1024,
            '撤回清单须为 0600 私有普通文件');
        raw = fs.readFileSync(fd);
    } catch (error) {
        if (error.code === 'PENDING_FEEDBACK_WITHDRAWAL_REJECTED') throw error;
        fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', `撤回清单读取失败：${error.message}`);
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
    let value;
    try { value = JSON.parse(raw.toString('utf8')); }
    catch (error) { fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', `撤回清单不是有效 JSON：${error.message}`); }
    validateManifestValue(value);
    return { manifest: value, file: filename, sha256: sha256(raw) };
}

function ensureSafeDirectory(directory) {
    const absolute = path.resolve(directory);
    let cursor = path.parse(absolute).root;
    for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        try { fs.mkdirSync(cursor, { mode: 0o700 }); }
        catch (error) { if (error.code !== 'EEXIST') fail('PENDING_FEEDBACK_WITHDRAWAL_WRITE', error.message); }
        const stat = fs.lstatSync(cursor);
        need(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(cursor) === cursor,
            '撤回记录目录包含符号链接或非规范路径');
    }
    return absolute;
}

function readPrivateRecord(filename) {
    let fd;
    try {
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        need(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600 && stat.size <= 2 * 1024 * 1024,
            '撤回记录须为 0600 私有普通文件');
        return fs.readFileSync(fd);
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function writeRecord(recordPath, bytes) {
    ensureSafeDirectory(path.dirname(recordPath));
    const normalizedPath = path.resolve(recordPath);
    if (fs.existsSync(normalizedPath)) {
        need(readPrivateRecord(normalizedPath).equals(Buffer.from(bytes)),
            '不可变撤回记录已在但字节不同');
        return;
    }
    immutable.writeImmutableFile(normalizedPath, bytes, message =>
        fail('PENDING_FEEDBACK_WITHDRAWAL_WRITE', message));
    need(readPrivateRecord(normalizedPath).equals(Buffer.from(bytes)),
        '撤回记录写入后回读字节不同');
}

function readAllCandidates(plan, paperId) {
    const dir = plan.readerAttemptsDir;
    let names;
    try { names = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort(); }
    catch (error) { fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', `Reader 候选目录不可读：${error.message}`); }
    const candidates = [];
    for (const name of names) {
        const file = path.join(dir, name);
        let raw;
        try { raw = fs.readFileSync(file); }
        catch (error) { fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', `Reader 候选不可读：${name}`); }
        let envelope;
        try { envelope = JSON.parse(raw.toString('utf8')); }
        catch (error) { fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', `Reader 候选不是有效 JSON：${name}`); }
        if (!envelope?.identity || normalizedId(envelope.identity.paperId) !== paperId
            || envelope.identity.freshAnalysis?.runId !== plan.runId) continue;
        const payload = envelope.payload;
        need(payload && typeof payload === 'object' && payload.status === 'failed',
            `Reader 候选并非终态失败：${name}`);
        need(Number.isInteger(payload.attempts) && payload.attempts >= 0
            && Number.isInteger(payload.fullAttempts) && payload.fullAttempts >= 0,
        `Reader 候选缺少次数记录：${name}`);
        candidates.push({
            file: name,
            sha256: sha256(raw),
            status: payload.status,
            attempts: payload.attempts,
            fullAttempts: payload.fullAttempts,
            issuesCount: Array.isArray(payload.issues) ? payload.issues.length : null,
            failureSignature: typeof payload.failureSignature === 'string'
                ? payload.failureSignature : null
        });
    }
    need(candidates.length > 0, '当前论文没有可核对的 Reader 候选');
    return candidates;
}

function consumedStageProofs(paper, proof) {
    const found = [];
    const target = daily.stableHash(proof);
    for (const [name, stage] of Object.entries(paper.analysisManifest?.stages || {})) {
        if (!stage || typeof stage !== 'object') continue;
        for (const key of ['factReview', 'scoringFactReview']) {
            const candidate = stage[key];
            if (candidate && (candidate.feedbackSha256 === proof.feedbackSha256
                || daily.stableHash(candidate) === target)) found.push(`${name}.${key}`);
        }
    }
    const full = paper.fullStageReanalysis?.currentFeedbackProof;
    if (full && (full.feedbackSha256 === proof.feedbackSha256 || daily.stableHash(full) === target)) {
        found.push('fullStageReanalysis.currentFeedbackProof');
    }
    return found;
}

function stageFactReviewFingerprints(paper) {
    const result = {};
    for (const [name, stage] of Object.entries(paper.analysisManifest?.stages || {})) {
        if (!stage || typeof stage !== 'object') continue;
        for (const key of ['factReview', 'scoringFactReview']) {
            if (stage[key]) result[`${name}.${key}`] = daily.stableHash(stage[key]);
        }
    }
    return result;
}

function failureSnapshot(paper) {
    const snapshot = {};
    for (const field of FAILURE_FIELDS) {
        if (Object.hasOwn(paper, field)) snapshot[field] = paper[field];
    }
    return snapshot;
}

function withdrawalIdFor({ paperId, feedbackSha256, beforePaperSha256, authorization, reason }) {
    const digest = daily.stableHash({ contract: RECORD_CONTRACT, paperId, feedbackSha256,
        beforePaperSha256, authorization, reason });
    return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

// 纯状态校验/构造：不写盘、不加锁，供实际入口与正反回归测试共用。
function buildWithdrawal({ paper, plan, manifest, entry, feedback, feedbackFile, feedbackFileSha256,
    pendingProof, candidates, now, manifestFile, manifestSha256 }) {
    need(paper && typeof paper === 'object' && normalizedId(paper) === entry.paperId,
        '当前父稿论文编号与撤回条目不符');
    need(plan && plan.runId === manifest.runId && plan.batchDate === manifest.batchDate,
        '撤回清单与当前封存运行/日期不一致');
    need(paper.analysisFactReviewObligation && typeof paper.analysisFactReviewObligation === 'object',
        '当前论文没有未完成事实反馈义务');
    need(pendingProof && daily.stableHash(paper.analysisFactReviewObligation) === daily.stableHash(pendingProof)
        && pendingProof.paperId === entry.paperId && pendingProof.runId === plan.runId
        && pendingProof.batchDate === plan.batchDate
        && pendingProof.feedbackSha256 === entry.feedbackSha256,
    '当前未完成义务与撤回目标反馈不一致');
    need(feedback && feedback.paperId === entry.paperId && feedback.runId === plan.runId
        && feedback.batchDate === plan.batchDate && daily.stableHash(feedback) === entry.feedbackSha256,
    '撤回反馈文件与目标反馈不一致');
    need(SHA.test(String(feedbackFileSha256 || '')), '缺少反馈包原文件 SHA');
    const consumed = consumedStageProofs(paper, pendingProof);
    need(consumed.length === 0, `该反馈已被阶段消费，不能撤回：${consumed.join(', ')}`);
    const snapshot = failureSnapshot(paper);
    need(typeof paper.latestAnalysisAttemptError === 'string' && paper.latestAnalysisAttemptError.trim(),
        '撤回只适用于已有终态失败记录的反馈');
    const errorMessage = paper.latestAnalysisAttemptError;
    const errorCode = paper.latestAnalysisAttemptErrorCode || null;
    const coreOnly = Boolean(String(feedback.coreFeedback || '').trim())
        && ['primaryFeedback', 'readerFeedback', 'tagFeedback', 'scoringFeedback']
            .every(key => !String(feedback[key] || '').trim())
        && ['rejectedPrimaryClaims', 'rejectedReaderClaims', 'rejectedTagClaims', 'rejectedScoringClaims']
            .every(key => !(feedback[key] || []).length);
    // 核心反馈在请求前因缺少真实旧反馈父包而失败时，没有 Reader 候选与费用；
    // 只有这种情况下允许零候选撤回，Reader 反馈仍须有真实终态失败候选。
    const corePreRequestFailure = coreOnly && errorCode === 'DAILY_FACT_REVIEW_INTEGRITY'
        && /核心纠错缺少原核心事实反馈包|核心纠错缺少原主分析反馈身份|核心双反馈来源身份不一致|新核心反馈遗漏旧核心事实约束/.test(errorMessage);
    need(Array.isArray(candidates) && (candidates.length > 0 || corePreRequestFailure),
        '缺少 Reader 候选核对');
    for (const candidate of candidates) {
        need(candidate.status === 'failed', `Reader 候选并非终态失败：${candidate.file}`);
    }
    need(/当前来源绑定的事实反馈尚未完成/.test(errorMessage)
        || TERMINAL_READER_CODES.has(errorCode) || corePreRequestFailure,
    '最新失败不是该 Reader 事实反馈的终态欠账/耗尽结果');
    need(daily.stableHash(paper) === entry.expectedPaperSha256,
        '当前论文父稿 CAS 与撤回清单不一致');
    const prior = Array.isArray(paper.analysisFactFeedbackWithdrawals)
        ? paper.analysisFactFeedbackWithdrawals : [];
    need(prior.every(item => item && typeof item === 'object' && item.feedbackSha256 !== entry.feedbackSha256),
        '同一事实反馈已经登记撤回');
    const failure = snapshot;
    const view = structuredClone(paper);
    delete view.analysisFactReviewObligation;
    for (const field of FAILURE_FIELDS) delete view[field];
    const beforePaperSha256 = daily.stableHash(paper);
    const parentSuccessViewSha256 = daily.stableHash(view);
    const withdrawalId = withdrawalIdFor({ paperId: entry.paperId, feedbackSha256: entry.feedbackSha256,
        beforePaperSha256, authorization: manifest.authorization, reason: entry.reason });
    const feedbackDir = daily.factFeedbackDirectory(plan);
    const feedbackPath = path.join(feedbackDir, `${entry.feedbackSha256}.json`);
    const recordRel = `fact-feedback-withdrawals/${withdrawalId}.json`;
    const recordPath = path.join(plan.runDir, recordRel);
    const reasonSha256 = sha256(entry.reason);
    const authorizationSha256 = sha256(manifest.authorization);
    const entryHistory = {
        withdrawalId,
        withdrawalRecordFile: recordRel,
        feedbackSha256: entry.feedbackSha256,
        withdrawnAt: now,
        beforePaperSha256,
        reasonSha256,
        authorizationSha256
    };
    const afterPaper = structuredClone(view);
    afterPaper.analysisFactFeedbackWithdrawals = [...prior, entryHistory];
    const afterPaperSha256 = daily.stableHash(afterPaper);
    const recordBody = {
        contract: RECORD_CONTRACT,
        schemaFingerprint: RECORD_FINGERPRINT,
        withdrawalId,
        createdAt: now,
        batchDate: plan.batchDate,
        runId: plan.runId,
        paperId: entry.paperId,
        authorization: manifest.authorization,
        authorizationSha256,
        reason: entry.reason,
        reasonSha256,
        manifestFile,
        manifestSha256,
        feedbackFile: feedbackPath,
        feedbackFileSha256,
        feedbackSha256: entry.feedbackSha256,
        pendingProofSha256: daily.stableHash(pendingProof),
        coreAnalysisSha256: pendingProof.coreAnalysisSha256,
        coreSummarySha256: pendingProof.coreSummarySha256,
        sourceFiles: structuredClone(pendingProof.sourceFiles),
        parentArticleSha256: paper.apiReaderArticleSha256 || null,
        parentPlanSha256: paper.apiReaderPlanSha256 || null,
        parentPaperSha256: beforePaperSha256,
        parentSuccessViewSha256,
        afterPaperSha256,
        consumedStages: consumed,
        stageFactReviewFingerprints: stageFactReviewFingerprints(paper),
        failedCandidates: structuredClone(candidates),
        latestFailureSnapshot: failure
    };
    const recordSha256 = daily.stableHash(recordBody);
    const record = { ...recordBody, recordSha256 };
    need(UUID.test(withdrawalId), '生成的撤回记录身份无效');
    return {
        withdrawalId,
        beforePaperSha256,
        afterPaperSha256,
        parentSuccessViewSha256,
        feedback,
        pendingProof,
        candidates,
        latestFailureSnapshot: failure,
        entryHistory,
        afterPaper,
        record,
        recordPath,
        recordRel,
        recordBytes: Buffer.from(JSON.stringify(record, null, 2) + '\n')
    };
}

function readFeedbackPackage(plan, proof) {
    const feedbackPath = path.join(daily.factFeedbackDirectory(plan), `${proof.feedbackSha256}.json`);
    const raw = readPrivateRecord(feedbackPath);
    let feedback;
    try { feedback = JSON.parse(raw.toString('utf8')); }
    catch (error) { fail('PENDING_FEEDBACK_WITHDRAWAL_REJECTED', `反馈包不是有效 JSON：${feedbackPath}`); }
    return { feedback, feedbackFile: feedbackPath, feedbackFileSha256: sha256(raw) };
}

function fillBuiltFromDisk({ paper, plan, manifest, entry, manifestFile, manifestSha256 }) {
    const read = pending.read(paper, plan);
    need(daily.stableHash(read.proof) === daily.stableHash(paper.analysisFactReviewObligation)
        && read.proof.feedbackSha256 === entry.feedbackSha256,
    '未完成事实义务与目标反馈不一致');
    need(!pending.completed(paper, plan), '该事实反馈义务已经完成，不能按撤回处理');
    const feedbackPackage = readFeedbackPackage(plan, read.proof);
    const candidates = readAllCandidates(plan, entry.paperId);
    const built = buildWithdrawal({ paper, plan, manifest, entry,
        feedback: feedbackPackage.feedback, feedbackFile: feedbackPackage.feedbackFile,
        feedbackFileSha256: feedbackPackage.feedbackFileSha256,
        pendingProof: read.proof, candidates, now: manifest.authorizedAt,
        manifestFile, manifestSha256 });
    return { ...built, plan, paper };
}

function dryRunCheck(built, engine) {
    const success = engine.isSuccessfulAnalysisRecord(built.afterPaper);
    const contentReason = engine.getIncompleteAnalysisContentReason(built.afterPaper);
    const records = engine.hasValidIntegratedApiReaderRecords(built.afterPaper);
    need(contentReason === null, `撤回后将不能通过内容完整性检查：${contentReason}`);
    need(records === true, '撤回后 Reader 集成记录仍不完整');
    // 预检时尚未写 disposition，completed() 会按原 registered 处理；实际 apply 在写 disposition 后再核验 success。
    return { success, contentReason, records };
}

module.exports = {
    RECORD_CONTRACT,
    MANIFEST_CONTRACT,
    RECORD_FINGERPRINT,
    MANIFEST_FINGERPRINT,
    FAILURE_FIELDS,
    validateManifestValue,
    readManifest,
    buildWithdrawal,
    fillBuiltFromDisk,
    readAllCandidates,
    consumedStageProofs,
    writeRecord,
    dryRunCheck
};
