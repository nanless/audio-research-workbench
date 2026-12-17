'use strict';

// 只保留摘要与位置。此记录不授予来源、模型、发布或免审资格。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeImmutableFile } = require('./immutable-file');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => hash(JSON.stringify(canonical(value)));
const SHA = /^[0-9a-f]{64}$/;
const CONTRACT = 'daily-fact-disposition-v1';
function fail(message) {
    throw Object.assign(new Error(message), { code: 'FACT_DISPOSITION_INVALID', scope: 'run', retryable: false });
}
function directory(runDir, paperId, create = false) {
    if (!/^\d{4}\.\d{4,5}$/.test(paperId) || !path.isAbsolute(runDir)) fail('处置记录的运行路径或论文编号无效');
    let current = runDir;
    for (const name of ['fact-dispositions', paperId]) {
        current = path.join(current, name);
        if (create) {
            try { fs.mkdirSync(current, { mode: 0o700 }); }
            catch (err) { if (err.code !== 'EEXIST') throw err; }
        }
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat) return null;
        if (!stat.isDirectory() || fs.realpathSync(current) !== current) fail('事实处置目录路径不安全');
    }
    return current;
}
function readHistory(runDir, paperId) {
    const dir = directory(runDir, paperId);
    if (!dir) return [];
    const files = fs.readdirSync(dir).filter(name => !name.startsWith('.')).sort();
    const records = [];
    for (const name of files) {
        const seq = records.length + 1;
        if (name !== String(seq).padStart(8, '0') + '.json') fail('事实处置代次不连续');
        const fd = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        let record;
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) fail('事实处置记录文件无效');
            record = JSON.parse(fs.readFileSync(fd, 'utf8'));
        } finally { fs.closeSync(fd); }
        const { sha256, ...body } = record;
        const last = records.at(-1);
        if (body.contract !== CONTRACT || body.generation !== seq || body.paperId !== paperId
            || body.runId !== path.basename(runDir) || body.previousSha256 !== (last?.sha256 ?? null)
            || !SHA.test(body.feedbackSha256) || sha256 !== digest(body)
            || !['registered', 'verified', 'withdrawn'].includes(body.kind)
            || body.kind === 'verified' && (last?.kind !== 'registered'
                || body.feedbackSha256 !== last.feedbackSha256 || digest(body.sourceFiles) !== digest(last.sourceFiles)
                || body.parentArticleSha256 !== last.parentArticleSha256 || digest(body.claims) !== digest(last.claims))
            || body.kind === 'withdrawn' && (last?.kind !== 'registered'
                || body.feedbackSha256 !== last.feedbackSha256 || digest(body.sourceFiles) !== digest(last.sourceFiles)
                || !SHA.test(String(body.withdrawalRecordSha256 || ''))
                || !/^[a-f0-9-]{36}$/.test(String(body.withdrawalId || '')))) {
            fail('事实处置身份、代次或摘要不一致');
        }
        records.push(record);
    }
    return records;
}

function claimPositions(paper, feedback) {
    const claims = [];
    for (const stage of ['Reader', 'Primary', 'Core', 'Tag', 'Scoring']) {
        const text = stage === 'Reader' ? paper.apiReaderArticle
            : stage === 'Scoring' ? JSON.stringify(paper.analysisManifest?.stages?.scoringAudit?.audit || {})
                : paper.analysis;
        for (const claim of feedback['rejected' + stage + 'Claims'] || []) {
            const start = text?.indexOf(claim) ?? -1;
            claims.push({ stage, claimSha256: hash(claim), length: claim.length,
                start: start >= 0 && text.lastIndexOf(claim) === start ? start : null });
        }
    }
    return claims;
}
function articleHash(paper) {
    return paper.apiReaderArticle ? hash(paper.apiReaderArticle.trim()) : null;
}
function append({ plan, paper, proof, feedback, kind, supersedes = null, legacy = false,
    withdrawalRecordSha256 = null, withdrawalId = null }) {
    if (!require('../analysis-engine').paperAnalysisLockHeld(paper)) fail('事实处置须持有当前论文锁');
    if (!['registered', 'verified', 'withdrawn'].includes(kind) || plan.runId !== proof.runId
        || path.basename(plan.runDir) !== proof.runId || plan.batchDate !== proof.batchDate
        || digest(feedback) !== proof.feedbackSha256
        || String(paper.arxivId || paper.id).replace(/v\d+$/, '') !== proof.paperId) fail('事实处置与当前论文或反馈不匹配');
    if (fs.realpathSync(plan.runDir) !== plan.runDir) fail('事实处置运行目录不是规范路径');
    const facts = require('./daily-fact-review');
    if (digest(facts.proofFor(feedback)) !== digest(proof)) fail('事实证明与原包不匹配');
    if (kind === 'verified' && (!paper.analysisFactReviewObligation
        || digest(paper.analysisFactReviewObligation) !== digest(proof)
        || !require('./completed-bound-fact-feedback').hasCompletedBoundFactFeedbackStages(paper, feedback, plan))) {
        fail('仅已重验的同一事实反馈可登记完成');
    }
    if (kind === 'withdrawn' && (!paper.analysisFactReviewObligation
        || digest(paper.analysisFactReviewObligation) !== digest(proof)
        || !SHA.test(String(withdrawalRecordSha256 || ''))
        || !/^[a-f0-9-]{36}$/.test(String(withdrawalId || '')))) {
        fail('仅未完成且已记录的具体反馈义务可登记撤回');
    }
    const dir = directory(plan.runDir, proof.paperId, true);
    const last = readHistory(plan.runDir, proof.paperId).at(-1);
    const same = last?.feedbackSha256 === proof.feedbackSha256;
    const articleSha256 = articleHash(paper);
    const planSha256 = paper.apiReaderPlanSha256 || null;
    if (kind === 'withdrawn') {
        if (last?.kind === 'withdrawn' && last.feedbackSha256 === proof.feedbackSha256
            && last.withdrawalId === withdrawalId
            && last.withdrawalRecordSha256 === withdrawalRecordSha256) return last;
        if (!same || last?.kind !== 'registered'
            || digest(last.sourceFiles) !== digest(proof.sourceFiles)) {
            fail('撤回登记须衔接同一反馈的未完成登记');
        }
    }
    if (same && (kind === 'registered' || last.kind === 'verified')) {
        if (last.kind === 'verified' && (last.articleSha256 !== articleSha256 || last.planSha256 !== planSha256 || last.analysisSha256 !== hash(paper.analysis || ''))) {
            fail('同一反馈的已核成稿已改变');
        }
        return last;
    }
    if (kind === 'verified' && (!same || last.kind !== 'registered')
        || kind === 'registered' && last?.kind === 'registered' && last.feedbackSha256 !== supersedes) {
        fail('未完成的事实处置不能被替换');
    }
    const generation = (last?.generation || 0) + 1;
    const body = { contract: CONTRACT, kind, generation, paperId: proof.paperId, runId: plan.runId,
        batchDate: plan.batchDate, feedbackSha256: proof.feedbackSha256, sourceFiles: proof.sourceFiles,
        parentArticleSha256: kind === 'verified' ? last.parentArticleSha256 : legacy ? null : articleSha256,
        claims: kind === 'withdrawn' || kind === 'verified' ? last.claims
            : claimPositions(legacy ? {} : paper, feedback),
        ...(legacy ? { legacyParentUnavailable: true } : {}),
        analysisSha256: hash(paper.analysis || ''), articleSha256, planSha256,
        previousSha256: last?.sha256 ?? null, at: new Date().toISOString() };
    if (kind === 'withdrawn') {
        body.withdrawalRecordSha256 = withdrawalRecordSha256;
        body.withdrawalId = withdrawalId;
    }
    const record = { ...body, sha256: digest(body) };
    writeImmutableFile(path.join(dir, String(generation).padStart(8, '0') + '.json'), JSON.stringify(record) + '\n', fail);
    return record;
}
module.exports = { readHistory, append };
