'use strict';
// A pending correction is an obligation, never publishability or request credit.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const daily = require('./daily-fresh-source-plan');
const facts = require('./daily-fact-review');
const dispositions = require('./daily-fact-dispositions');
function dispositionHead(paper, plan) {
    const runId = plan?.runId || paper?.freshRewriteProvenance?.runId;
    const paperId = String(paper?.arxivId || '').replace(/v\d+$/, '');
    if (!runId || !/^[a-f0-9-]{36}$/i.test(runId) || !/^\d{4}\.\d{4,5}$/.test(paperId)) return null;
    const dir = plan?.runDir || path.join(require('../config').FILES.dailyFreshSourceRunsDir, runId);
    return dispositions.readHistory(dir, paperId).at(-1) || null;
}
function orphanRegisteredDisposition(head, proof) {
    return Boolean(head?.kind === 'registered' && head.feedbackSha256 && proof?.feedbackSha256
        && head.feedbackSha256 !== proof.feedbackSha256);
}
const FIELD = 'analysisFactReviewObligation';
function planFor(paper) {
    const runId = paper?.freshRewriteProvenance?.runId;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(runId || '')) {
        throw new Error('未完成事实反馈缺少真实日更来源身份');
    }
    const runDir = path.join(require('../config').FILES.dailyFreshSourceRunsDir, runId);
    const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    return daily.readDailyFreshSourcePlan(daily.dailyFreshSourceReference({ ...run, runDir }));
}
function read(paper, plan) {
    if (!Object.hasOwn(paper || {}, FIELD)) return null;
    plan ||= planFor(paper);
    const proof = facts.validateProof(paper[FIELD]);
    const feedback = facts.readFeedback(path.join(daily.factFeedbackDirectory(plan), proof.feedbackSha256 + '.json'));
    const bound = facts.validateFeedback(feedback, plan, paper);
    if (daily.stableHash(bound.proof) !== daily.stableHash(proof)) throw new Error('未完成事实反馈与原始严格反馈证明不一致');
    return { feedback, proof: bound.proof, plan };
}
function completed(paper, plan) {
    if (!Object.hasOwn(paper || {}, FIELD)) {
        try {
            const head = dispositionHead(paper, plan);
            if (head?.kind !== 'registered') return true;
            // 受控旧快照恢复可能把已实际完成的核心反馈重新写回头部登记；
            // 只有同反馈、同指纹的 coreSummaryRepair 已完成阶段才能证明它已消费。
            const core = paper?.analysisManifest?.stages?.coreSummaryRepair;
            return Boolean(core?.status === 'complete'
                && core?.factReview?.feedbackSha256 === head.feedbackSha256);
        }
        catch (_) { return false; }
    }
    try {
        const pending = read(paper, plan);
        return require('./completed-bound-fact-feedback').hasCompletedBoundFactFeedbackStages(
            paper, pending.feedback, pending.plan);
    } catch (_) { return false; }
}
// 反馈包尚未被任何阶段消费时，只允许把当前已签父稿里被截断的 Markdown 表格碎片
// 补全为该父稿逐字存在的同一张完整原表；其余字段、正文原句与完整表格均不可改。
function truncatedTableCompletionIndices(previous, next, paper) {
    if (!previous || !next || typeof paper?.apiReaderArticle !== 'string') return null;
    const previousProof = facts.proofFor(previous), nextProof = facts.proofFor(next);
    const consumed = Object.values(paper.analysisManifest?.stages || {}).some(stage => stage && [
        stage.factReview, stage.scoringFactReview,
    ].some(proof => proof && daily.stableHash(proof) === daily.stableHash(previousProof)))
        || (paper.fullStageReanalysis?.currentFeedbackProof
            && daily.stableHash(paper.fullStageReanalysis.currentFeedbackProof) === daily.stableHash(previousProof));
    if (consumed) return null;
    if (!isDeepStrictEqual(Object.keys(previous).sort(), Object.keys(next).sort())) return null;
    for (const key of Object.keys(previous)) {
        if (key !== 'rejectedReaderClaims' && !isDeepStrictEqual(previous[key], next[key])) return null;
    }
    const before = previous.rejectedReaderClaims, after = next.rejectedReaderClaims;
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length || !before.length) return null;
    const extract = require('../analysis-contract').extractMarkdownTables;
    const changed = [];
    for (let index = 0; index < before.length; index += 1) {
        if (before[index] === after[index]) continue;
        const oldClaim = before[index], newClaim = after[index];
        if (typeof oldClaim !== 'string' || typeof newClaim !== 'string'
            || !oldClaim.trimStart().startsWith('|')
            || !newClaim.startsWith(oldClaim) || newClaim.length <= oldClaim.length) return null;
        const oldTables = extract(oldClaim);
        if (oldTables.length > 1 || (oldTables.length === 1
            && oldTables[0].markdown === oldClaim.trim() && oldTables[0].rows.length >= 1)) return null;
        const tables = extract(newClaim);
        if (tables.length !== 1 || tables[0].markdown !== newClaim.trim() || tables[0].rows.length < 1
            || paper.apiReaderArticle.split(newClaim).length !== 2
            || paper.apiReaderArticle.split(oldClaim).length !== 2) return null;
        changed.push(index);
    }
    return changed.length ? changed : null;
}
// 旧的来源绑定反馈已经被后续合法的主分析/评分证明取代时，允许一份新的
// 官方组合或评分反馈接替它。仅凭旧的已消费记录不能替换：旧证明必须已不在
// 当前阶段证明中，且确实出现在被失效原稿的快照链里；失败恢复可能已清空
// 当前阶段证明，故不要求当前已有后继阶段证明。旧证明仍在阶段中、未经快照
// 链消费、新反馈过期或不属于组合/评分范围时继续拒绝。
function supersedesStaleConsumedObligation(paper, previous, feedback) {
    if (!previous?.proof || !feedback
        || !(String(feedback.primaryFeedback || '').trim()
            || String(feedback.scoringFeedback || '').trim()
            || String(feedback.coreFeedback || '').trim())) return false;
    const oldProof = previous.proof;
    // A feedback proof recorded on a failed/rejected stage is evidence that
    // the old obligation was attempted and consumed its bounded retries; it
    // is not a valid completed stage that may permanently block a new,
    // source-bound primary/scoring feedback from taking over. Keep completed
    // and in-flight stages strict, and retain the old failed proof/history.
    const failedStatuses = new Set(['failed', 'contract_rejected', 'transient_failure']);
    const currentProofs = [];
    let failedStageConsumed = false;
    for (const stage of Object.values(paper.analysisManifest?.stages || {})) {
        for (const proof of [stage?.factReview, stage?.scoringFactReview].filter(Boolean)) {
            if (failedStatuses.has(stage?.status)) {
                if (daily.stableHash(proof) === daily.stableHash(oldProof)) failedStageConsumed = true;
            } else {
                currentProofs.push(proof);
            }
        }
    }
    if (currentProofs.some(proof => daily.stableHash(proof) === daily.stableHash(oldProof))) return false;
    const consumed = failedStageConsumed || (paper.analysisStaleSnapshots || []).some(snapshot => {
        if (!snapshot || typeof snapshot !== 'object') return false;
        if (snapshot.replacementFingerprint === oldProof.feedbackSha256) return true;
        for (const stage of Object.values(snapshot.payload?.stages || {})) {
            if (!stage || typeof stage !== 'object') continue;
            if ([stage.factReview, stage.scoringFactReview].some(proof =>
                proof && daily.stableHash(proof) === daily.stableHash(oldProof))) return true;
        }
        return false;
    });
    if (!consumed) {
        const completedAnalysis = String(paper.analysis || '');
        const checkpointAnalysis = String(paper.analysisCheckpoint || '');
        const oldBoundRejectedCheckpoint = Boolean(checkpointAnalysis)
            && previous.feedback?.coreAnalysisSha256 === facts.sha(checkpointAnalysis)
            && facts.sha(checkpointAnalysis) !== facts.sha(completedAnalysis);
        const newBoundCompleted = feedback.coreAnalysisSha256 === facts.sha(completedAnalysis);
        if (oldBoundRejectedCheckpoint && newBoundCompleted) return true;
        // A never-consumed primary+core packet may turn out to be the wrong
        // repair scope because the rejected sentence is inside the executive
        // abstract, which must be repaired by the strict core-only stage.
        // Let the correctly bound core-only packet replace it; old proof and
        // every prior obligation stay in history.
        const newStrictCoreOnly = Boolean(String(feedback.coreFeedback || '').trim())
            && !String(feedback.primaryFeedback || '').trim()
            && !String(feedback.scoringFeedback || '').trim();
        const oldRequestedPrimaryOrScoring = Boolean(previous.feedback?.primaryFeedback?.trim()
            || previous.feedback?.scoringFeedback?.trim());
        return newStrictCoreOnly && oldRequestedPrimaryOrScoring
            && previous.feedback?.coreAnalysisSha256 === facts.sha(completedAnalysis)
            && newBoundCompleted;
    }
    const successors = currentProofs.filter(proof => proof.feedbackSha256 !== oldProof.feedbackSha256);
    for (const proof of successors) facts.validateProof(proof);
    return true;
}
function register(paper, plan, feedback) {
    if (!require('../analysis-engine').paperAnalysisLockHeld(paper)) throw new Error('持久化事实反馈义务须持有论文锁');
    const bound = facts.validateFeedback(feedback, plan, paper);
    // 受控旧快照恢复可能在写入新登记后因后续绑定校验失败而中止，
    // 留下没有当前义务支撑的 registered 链尾。当前论文锁内的有效义务
    // 仍是唯一依据：只要没有替换尚未完成的义务（上面的既有门禁已逐项
    // 核验），就用当前有效反馈的登记衔接该孤儿链尾，保留全部旧记录。
    const reconcileOrphanHead = Object.hasOwn(paper, FIELD)
        && orphanRegisteredDisposition(dispositionHead(paper, plan), bound.proof);
    let supersedes = null;
    if (Object.hasOwn(paper, FIELD) && daily.stableHash(paper[FIELD]) !== daily.stableHash(bound.proof)
        && !completed(paper, plan)) {
        const previous = read(paper, plan);
        const completedIndices = previous && truncatedTableCompletionIndices(previous.feedback, feedback, paper);
        const staleConsumed = !completedIndices && previous
            && supersedesStaleConsumedObligation(paper, previous, feedback);
        if (!completedIndices && !staleConsumed) throw new Error('不能用新反馈覆盖尚未完成的原事实反馈义务');
        supersedes = previous.proof.feedbackSha256;
        if (completedIndices) {
            console.log(`    [fact-feedback] 未消费义务 ${previous.proof.feedbackSha256.slice(0, 12)} 的截断表格原句按当前父稿完整原表补全为 ${bound.proof.feedbackSha256.slice(0, 12)}（第 ${completedIndices.map(i => i + 1).join(', ')} 条，原包保留）`);
        } else {
            console.log(`    [fact-feedback] 旧义务 ${previous.proof.feedbackSha256.slice(0, 12)} 已被当前阶段证明或其错误checkpoint绑定取代，按官方新反馈 ${bound.proof.feedbackSha256.slice(0, 12)} 接替（原包与历史保留）`);
        }
    } else if (Object.hasOwn(paper, FIELD)
        && daily.stableHash(paper[FIELD]) !== daily.stableHash(bound.proof)) {
        // 原义务已由既有阶段证明完成时，可登记新的独立反馈并保留原包与处置链；
        // 未完成义务仍只能按上面的截断表格补全路径替换。
        const previous = read(paper, plan);
        supersedes = previous?.proof.feedbackSha256 || null;
    }
    if (!Object.hasOwn(paper, FIELD) && completed(paper, plan)) {
        // 旧快照恢复后，成功阶段证明对应的登记可能仍在处置链尾部；该登记已被
        // 同反馈的 complete 阶段证明实际消费，新严格反馈可正常接替它登记。
        const head = dispositionHead(paper, plan);
        if (head?.kind === 'registered') supersedes = head.feedbackSha256;
    }
    if (reconcileOrphanHead) {
        const head = dispositionHead(paper, plan);
        supersedes = head.feedbackSha256;
        console.log(`    [fact-feedback] 当前有效反馈 ${bound.proof.feedbackSha256.slice(0, 12)} 的处置登记衔接无当前义务支撑的链尾 ${head.feedbackSha256.slice(0, 12)}（旧记录保留）`);
    }
    // Stores the actual packet through its existing verified mechanism first.
    try {
        facts.withFactReview(bound, () => undefined);
        dispositions.append({ plan, paper, feedback, proof: bound.proof, kind: 'registered', supersedes });
    }
    catch (error) {
        // New persistence boundary: retain the original error and stop dispatch.
        error.scope = 'run'; error.retryable = false;
        error.code ||= 'FACT_FEEDBACK_SAVE_FAILED';
        throw error;
    }
    paper[FIELD] = structuredClone(bound.proof);
    const checkpoint = paper[Symbol.for('audio-paper-digest.analysisCheckpointCallback')];
    if (typeof checkpoint === 'function') checkpoint(paper);
    return bound;
}
// 只在正常引擎已验证来源、正文及全部阶段后、删除义务之前调用。
function recordVerified(paper, plan) {
    if (!Object.hasOwn(paper, FIELD)) return;
    try {
        const pending = read(paper, plan);
        if (!completed(paper, pending.plan)) throw new Error('未完成的事实义务不得登记通过');
        const identity = { ...pending, paper };
        const head = dispositionHead(paper, pending.plan);
        if (head?.kind === 'verified' && head.feedbackSha256 === pending.proof.feedbackSha256
            && head.articleSha256 === (paper.apiReaderArticle ? facts.sha(paper.apiReaderArticle.trim()) : null)
            && head.planSha256 === (paper.apiReaderPlanSha256 || null)
            && head.analysisSha256 === facts.sha(paper.analysis || '')) return;
        if (!head) {
            // 老反馈仅能从本次核验时点开始登记，不能倒填旧父稿及当时的处置。
            dispositions.append({ ...identity, kind: 'registered', legacy: true });
        }
        dispositions.append({ ...identity, kind: 'verified' });
    } catch (error) {
        error.scope = 'run'; error.retryable = false;
        error.code ||= 'FACT_FEEDBACK_SAVE_FAILED';
        throw error;
    }
}
module.exports = { FIELD, read, completed, register, recordVerified, dispositionHead, orphanRegisteredDisposition,
    supersedesStaleConsumedObligation };
