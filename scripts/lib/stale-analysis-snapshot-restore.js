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
    // 原始完整完成快照（完成于任何事实反馈之前）可能没有任何 factReview。
    // 它不能伪装成已纠正核心稿；只有当前真实 pending 是严格 core-only 反馈、
    // 绑定该快照完成正文，且评分输出 SHA 精确等于该正文时，才允许恢复其
    // 上游完整阶段供该反馈重新执行。旧证明、费用、快照与 pending 全部保留。
    const originalCompletedWithoutFeedback = Object.values(stages)
        .every(stage => !stage?.factReview && !stage?.scoringFactReview);
    let primaryProof = null;
    let coreProof = null;
    let coreFeedback = null;
    if (originalCompletedWithoutFeedback) {
        const scoringOutputSha = stages.scoringAudit.outputAnalysisSha256;
        if (!SHA.test(String(scoringOutputSha || ''))
            || scoringOutputSha !== sha(payload.analysisCheckpoint)) {
            fail('原始完成快照的评分输出 SHA 与正文不一致');
        }
        const pending = paper.analysisFactReviewObligation;
        if (!pending) fail('原始完成快照恢复缺少当前核验后的待执行核心反馈');
        let pendingProof;
        try { pendingProof = facts.validateProof(pending); }
        catch (_) { fail('原始完成快照恢复的待执行核心反馈证明无效'); }
        if (pendingProof.coreAnalysisSha256 !== sha(payload.analysisCheckpoint)) {
            fail('待执行核心反馈未绑定该原始完成快照正文');
        }
        const filename = path.join(daily.factFeedbackDirectory(plan),
            pendingProof.feedbackSha256 + '.json');
        if (!fs.existsSync(filename)) fail('待执行核心反馈包缺失');
        const feedback = facts.readFeedback(filename);
        if (daily.stableHash(facts.proofFor(feedback)) !== daily.stableHash(pendingProof)) {
            fail('待执行核心反馈包与证明不一致');
        }
        const savedFacts = require('./saved-fact-feedback');
        if (!savedFacts.coreOnlyFeedback(feedback)) fail('原始完成快照只允许严格 core-only 待执行反馈');
        if (!String(feedback.coreFeedback || '').trim()
            || !Array.isArray(feedback.rejectedCoreClaims) || !feedback.rejectedCoreClaims.length
            || !feedback.rejectedCoreClaims.some(claim => payload.analysisCheckpoint.includes(claim))) {
            fail('待执行核心反馈缺少原始正文中的实际待纠正原句');
        }
        coreProof = pendingProof;
        coreFeedback = feedback;
    } else {
        // 带事实反馈证明的快照仍严格校验父子血缘，不能借原始快照分支绕过。
        primaryProof = stages.primaryAnalysis.factReview
            ? facts.validateProof(stages.primaryAnalysis.factReview) : null;
        coreProof = facts.validateProof(stages.coreSummaryRepair.factReview);
    }
    if (primaryProof
        && daily.stableHash(primaryProof) === daily.stableHash(coreProof)) fail('父证明与核心证明不能相同');
    // 混合/父子反馈沿用原约束：替代指纹必须就是核心证明的反馈。
    // core-only 快照没有父反馈；它可能是在后续新核心反馈使旧成功阶段失效时
    // 保存的，此时 replacementFingerprint 是新反馈，而 payload 内的 coreProof
    // 是上一条已通过的旧核心反馈，两者合法地不同。payload 哈希仍绑定旧稿。
    if (primaryProof && snapshot.replacementFingerprint !== coreProof.feedbackSha256) {
        fail('快照替代指纹与核心证明不一致');
    }
    const currentPrimary = paper.analysisManifest?.stages?.primaryAnalysis?.factReview;
    if (primaryProof && (!currentPrimary
        || daily.stableHash(facts.validateProof(currentPrimary)) !== daily.stableHash(primaryProof))) {
        fail('当前已保存父证明与快照主分析证明不同');
    }
    if (!primaryProof && currentPrimary) fail('当前已保存父证明与快照主分析证明不同');
    for (const [name, stage] of Object.entries(stages)) {
        for (const proof of [stage?.factReview, stage?.scoringFactReview].filter(Boolean)) {
            facts.validateProof(proof);
            const expected = name === 'coreSummaryRepair' ? coreProof : primaryProof;
            if (!expected || daily.stableHash(proof) !== daily.stableHash(expected)) {
                fail(`快照阶段证明血缘不一致：${name}`);
            }
        }
    }
    if (!daily.isPaperBoundToPlan(paper, plan)) fail('当前论文未绑定封存来源计划');
    const feedbackDir = daily.factFeedbackDirectory(plan);
    const feedbacks = new Map();
    for (const proof of [primaryProof, coreProof].filter(Boolean)) {
        const filename = path.join(feedbackDir, proof.feedbackSha256 + '.json');
        if (!fs.existsSync(filename)) fail(`快照证明文件缺失：${proof.feedbackSha256}`);
        const feedback = facts.readFeedback(filename);
        if (daily.stableHash(facts.proofFor(feedback)) !== daily.stableHash(proof)) fail('快照反馈内容与证明不一致');
        if (feedback.paperId !== normalizedId(paper) || feedback.runId !== plan.runId
            || feedback.batchDate !== plan.batchDate) fail('快照反馈论文或运行身份不一致');
        feedbacks.set(proof.feedbackSha256, feedback);
    }
    const parentFeedback = primaryProof ? feedbacks.get(primaryProof.feedbackSha256) : null;
    if (!originalCompletedWithoutFeedback) coreFeedback = feedbacks.get(coreProof.feedbackSha256);
    if (parentFeedback && daily.stableHash(parentFeedback.sourceFiles) !== daily.stableHash(coreFeedback.sourceFiles)) {
        fail('父反馈与核心反馈来源文件不一致');
    }
    if (!String(coreFeedback.coreFeedback || '').trim()
        || (!originalCompletedWithoutFeedback
            && coreFeedback.rejectedCoreClaims.some(claim => payload.analysisCheckpoint.includes(claim)))) {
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
    const savedCoreProof = restored.analysisManifest?.stages?.coreSummaryRepair?.factReview;
    if (!savedCoreProof) {
        const pending = restored.analysisFactReviewObligation;
        if (!pending) fail('原始完成快照恢复后缺少待执行核心反馈证明');
        let proof;
        try { proof = facts.validateProof(pending); }
        catch (_) { fail('原始完成快照恢复后的待执行核心反馈证明无效'); }
        if (proof.coreAnalysisSha256 !== sha(restored.analysisCheckpoint)) {
            fail('恢复后待执行核心反馈与原始完成正文绑定不一致');
        }
        const filename = path.join(daily.factFeedbackDirectory(plan),
            proof.feedbackSha256 + '.json');
        if (!fs.existsSync(filename)) fail('恢复后待执行核心反馈包缺失');
        const feedback = facts.readFeedback(filename);
        if (daily.stableHash(facts.proofFor(feedback)) !== daily.stableHash(proof)
            || !require('./saved-fact-feedback').coreOnlyFeedback(feedback)) {
            fail('恢复后待执行核心反馈包无效或非严格 core-only');
        }
        // 恢复已完成正文并保留当前 pending 核心反馈；上一轮失败尝试的
        // 展示性错误标记不属于已恢复状态，清除后由当前反馈重新执行。
        for (const field of ['latestAnalysisAttemptError', 'latestAnalysisAttemptAt',
            'latestAnalysisAttemptErrorCode', 'latestAnalysisAttemptErrorRetryable',
            'latestAnalysisAttemptErrorCategory', 'latestAnalysisAttemptErrorStatus',
            'latestAnalysisAttemptErrorScope']) delete restored[field];
        return null;
    }
    const proof = facts.validateProof(savedCoreProof);
    const history = dispositions.readHistory(plan.runDir, proof.paperId);
    const head = history.at(-1);
    const feedback = facts.readFeedback(path.join(daily.factFeedbackDirectory(plan), proof.feedbackSha256 + '.json'));
    let record = null;
    if (!head || head.feedbackSha256 !== proof.feedbackSha256) {
        if (!head || head.kind !== 'registered') fail('旧快照恢复无法衔接当前事实处置');
        record = dispositions.append({
            plan, paper: restored, feedback, proof, kind: 'registered', supersedes: head.feedbackSha256,
        });
        restored.analysisFactReviewObligation = structuredClone(proof);
    }
    // A snapshot saved after core-only model success but before final cold
    // verification carries the completed stage proof while disposition head is
    // still registered. Seal that exact restored稿 as verified before clearing
    // the pending obligation; append validates registered→verified and hashes.
    if ((record?.kind === 'registered'
        || (head?.kind === 'registered' && head.feedbackSha256 === proof.feedbackSha256))
        && restored.analysisFactReviewObligation) {
        dispositions.append({ plan, paper: restored, feedback, proof, kind: 'verified' });
    }
    // 独立 core-only 快照没有主文父反馈：恢复的正文已由旧核心反馈修订完成，
    // 旧证明是对当时输入快照的约束，不能作为新链路上的 pending 再次绑定已修订
    // 正文（否则 coreSummarySha 会过期）。保留真实登记/旧证明与完成阶段记录，
    // 清掉失败尝试遗留的 pending 与错误标记；completed() 只在该登记与完成阶段
    // 的证明同源时承认该已消费状态，不伪造新证明、不改旧证据。
    if (!restored.analysisManifest?.stages?.primaryAnalysis?.factReview) {
        delete restored.analysisFactReviewObligation;
        for (const field of ['latestAnalysisAttemptError', 'latestAnalysisAttemptAt',
            'latestAnalysisAttemptErrorCode', 'latestAnalysisAttemptRetryable',
            'latestAnalysisAttemptErrorCategory', 'latestAnalysisAttemptErrorStatus',
            'latestAnalysisAttemptErrorScope']) delete restored[field];
    }
    return record;
}

module.exports = { restorePaperFromStaleSnapshot, reconcileRestoredDisposition };
