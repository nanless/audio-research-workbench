'use strict';
// Controlled recovery for a paper whose completed core-summary correction was
// lost by a later failed operator attempt. Only an already validated stale
// snapshot with the exact saved lineage may be re-applied; all old snapshots,
// proofs, failure history and fee records remain untouched.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getBeijingISOString, normalizedId, parseAnalysis } = require('../utils');

const SHA = /^[a-f0-9]{64}$/;
function fail(message) {
    const error = new Error(`旧快照恢复被拒绝：${message}`);
    error.code = 'STALE_SNAPSHOT_RESTORE_REJECTED';
    error.retryable = false;
    throw error;
}
function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function restorePaperFromStaleSnapshot(paper, plan, payloadSha256, options = {}) {
    const facts = require('./daily-fact-review');
    const deep = require('../deep-analyzer');
    const daily = require('./daily-fresh-source-plan');
    if (!paper || !plan) fail('缺少当前论文或来源计划');
    if (!SHA.test(String(payloadSha256 || ''))) fail('快照 payloadSHA 格式无效');
    const snapshots = (paper.analysisStaleSnapshots || []).filter(snapshot => snapshot?.payloadSha256 === payloadSha256);
    if (snapshots.length !== 1) fail('当前论文不存在唯一的匹配旧快照');
    const snapshot = snapshots[0];
    const payload = deep.validateStaleAnalysisSnapshot(snapshot);
    if (!payload) fail('旧快照结构校验失败');
    if (daily.stableHash(payload) !== payloadSha256) fail('旧快照 payload 指纹不一致');
    if (snapshot.invalidatedStage !== 'coreSummaryRepair'
        || !SHA.test(String(snapshot.replacementFingerprint || ''))) fail('仅接受核心摘要阶段失效的完成快照');
    const stages = payload.stages;
    for (const name of ['primaryAnalysis', 'openSourceScan', 'revision', 'coreSummaryRepair',
        'scoringAudit', 'apiReaderArticle']) {
        if (stages[name]?.status !== 'complete') fail(`快照阶段不完整：${name}`);
    }
    for (const name of ['tableRepair', 'methodRepair', 'structureRepair', 'tagSelection']) {
        if (!['complete', 'not_needed'].includes(stages[name]?.status)) fail(`快照阶段不完整：${name}`);
    }
    const primaryProof = facts.validateProof(stages.primaryAnalysis.factReview);
    const coreProof = facts.validateProof(stages.coreSummaryRepair.factReview);
    if (daily.stableHash(primaryProof) === daily.stableHash(coreProof)) fail('父证明与核心证明不能相同');
    if (snapshot.replacementFingerprint !== coreProof.feedbackSha256) fail('快照替代指纹与核心证明不一致');
    const currentPrimary = paper.analysisManifest?.stages?.primaryAnalysis?.factReview;
    if (!currentPrimary
        || daily.stableHash(facts.validateProof(currentPrimary)) !== daily.stableHash(primaryProof)) {
        fail('当前已保存父证明与快照主分析证明不同');
    }
    for (const [name, stage] of Object.entries(stages)) {
        for (const proof of [stage?.factReview, stage?.scoringFactReview].filter(Boolean)) {
            facts.validateProof(proof);
            const expected = name === 'coreSummaryRepair' ? coreProof : primaryProof;
            if (daily.stableHash(proof) !== daily.stableHash(expected)) fail(`快照阶段证明血缘不一致：${name}`);
        }
    }
    if (!daily.isPaperBoundToPlan(paper, plan)) fail('当前论文未绑定封存来源计划');
    const feedbackDir = daily.factFeedbackDirectory(plan);
    const feedbacks = new Map();
    for (const proof of [primaryProof, coreProof]) {
        const filename = path.join(feedbackDir, proof.feedbackSha256 + '.json');
        if (!fs.existsSync(filename)) fail(`快照证明文件缺失：${proof.feedbackSha256}`);
        const feedback = facts.readFeedback(filename);
        if (daily.stableHash(facts.proofFor(feedback)) !== daily.stableHash(proof)) fail('快照反馈内容与证明不一致');
        if (feedback.paperId !== normalizedId(paper) || feedback.runId !== plan.runId
            || feedback.batchDate !== plan.batchDate) fail('快照反馈论文或运行身份不一致');
        feedbacks.set(proof.feedbackSha256, feedback);
    }
    const parentFeedback = feedbacks.get(primaryProof.feedbackSha256);
    const coreFeedback = feedbacks.get(coreProof.feedbackSha256);
    if (daily.stableHash(parentFeedback.sourceFiles) !== daily.stableHash(coreFeedback.sourceFiles)) {
        fail('父反馈与核心反馈来源文件不一致');
    }
    if (!String(coreFeedback.coreFeedback || '').trim()
        || coreFeedback.rejectedCoreClaims.some(claim => payload.analysisCheckpoint.includes(claim))) {
        fail('快照核心摘要仍含已拒原句或缺少核心反馈');
    }
    if (stages.scoringAudit.outputAnalysisSha256
        && sha(payload.analysisCheckpoint) !== stages.scoringAudit.outputAnalysisSha256) fail('快照摘要与评分输出不一致');
    const restored = structuredClone(paper);
    restored.analysis = payload.analysisCheckpoint;
    restored.analysisCheckpoint = payload.analysisCheckpoint;
    const restoredParsed = parseAnalysis(payload.analysisCheckpoint);
    if (!restoredParsed || typeof restoredParsed !== 'object' || Array.isArray(restoredParsed)
        || !String(restoredParsed.score ?? '').trim()) {
        fail('恢复正文无法解析为有效评分分析，不能继续');
    }
    restored.parsed = restoredParsed;
    if (typeof restoredParsed.scoringRubricVersion === 'string' && restoredParsed.scoringRubricVersion.trim())
        restored.scoringRubricVersion = restoredParsed.scoringRubricVersion;
    restored.analysisStageCheckpoints = structuredClone(payload.analysisStageCheckpoints || {});
    restored.analysisManifest = {
        ...(restored.analysisManifest || {}),
        stages: structuredClone(stages),
        contracts: structuredClone(payload.contracts || {}),
    };
    // The restored core summary stage was completed under this exact proof;
    // the earlier failed merged obligation is kept in history, not reused.
    restored.analysisFactReviewObligation = structuredClone(coreProof);
    restored.staleSnapshotRecoveryHistory = [
        ...(Array.isArray(paper.staleSnapshotRecoveryHistory) ? paper.staleSnapshotRecoveryHistory : []),
        {
            contract: 'stale-analysis-snapshot-restore-v1',
            payloadSha256,
            invalidatedStage: snapshot.invalidatedStage,
            capturedAt: snapshot.capturedAt,
            restoredAt: options.now || getBeijingISOString(),
        },
    ];
    if (Array.isArray(paper.analysisStaleSnapshots)) restored.analysisStaleSnapshots = structuredClone(paper.analysisStaleSnapshots);
    return restored;
}

function reconcileRestoredDisposition(restored, plan) {
    const dispositions = require('./daily-fact-dispositions');
    const facts = require('./daily-fact-review');
    const daily = require('./daily-fresh-source-plan');
    const proof = facts.validateProof(restored.analysisManifest?.stages?.coreSummaryRepair?.factReview);
    const history = dispositions.readHistory(plan.runDir, proof.paperId);
    const head = history.at(-1);
    if (!head || head.feedbackSha256 === proof.feedbackSha256) return null;
    if (head.kind !== 'registered') fail('旧快照恢复无法衔接当前事实处置');
    const feedback = facts.readFeedback(path.join(daily.factFeedbackDirectory(plan), proof.feedbackSha256 + '.json'));
    const record = dispositions.append({
        plan, paper: restored, feedback, proof, kind: 'registered', supersedes: head.feedbackSha256,
    });
    restored.analysisFactReviewObligation = structuredClone(proof);
    return record;
}

module.exports = { restorePaperFromStaleSnapshot, reconcileRestoredDisposition };
