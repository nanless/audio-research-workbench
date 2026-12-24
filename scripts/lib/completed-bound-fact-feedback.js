'use strict';
const { isSuccessfulAnalysisRecord } = require('../analysis-engine');
const dailyFreshSources = require('./daily-fresh-source-plan');
const factReview = require('./daily-fact-review');
function hasCompletedBoundFactFeedback(paper, feedback, plan) {
    if (!paper || !feedback || !isSuccessfulAnalysisRecord(paper)
        || !dailyFreshSources.isPaperReusableForAnalysis(paper, plan)) return false;
    return hasCompletedBoundFactFeedbackStages(paper, feedback, plan);
}
// Stage-only predicate: the engine uses it before its whole-record qualification.
// Keep this independent of isSuccessfulAnalysisRecord to avoid recursive gates.
function coreSummaryProofSatisfies(stage, feedback, paper, plan) {
    const proof = stage?.factReview;
    if (!proof) return false;
    try {
        factReview.validateProof(proof);
        const stageFeedback = factReview.readFeedback(require('node:path').join(
            dailyFreshSources.factFeedbackDirectory(plan), proof.feedbackSha256 + '.json'));
        if (factReview.proofFor(stageFeedback).feedbackSha256 !== proof.feedbackSha256
            || stageFeedback.paperId !== feedback.paperId || stageFeedback.runId !== feedback.runId
            || stageFeedback.batchDate !== feedback.batchDate
            || require('node:util').isDeepStrictEqual(stageFeedback.sourceFiles, feedback.sourceFiles) === false
            || !String(stageFeedback.coreFeedback || '').includes(String(feedback.coreFeedback || ''))
            || feedback.rejectedCoreClaims.some(claim => !(stageFeedback.rejectedCoreClaims || []).includes(claim))
            || feedback.sourceQuotes.some(quote => !(stageFeedback.sourceQuotes || []).includes(quote))) return false;
        factReview.validateFeedback(stageFeedback, plan, paper);
        return true;
    } catch (_) { return false; }
}
function hasCompletedBoundFactFeedbackStages(paper, feedback, plan) {
    if (!paper || !feedback || !dailyFreshSources.isPaperReusableForAnalysis(paper, plan)) return false;
    // 来源或反馈绑定失败仍必须阻断；不把这类失败转换为可跳过的结果。
    const bound = factReview.validateFeedback(feedback, plan, paper);
    const check = () => {
        const stages = paper.analysisManifest?.stages || {};
        const primaryActive = Boolean(String(feedback.primaryFeedback || '').trim());
        const required = [
            ['primaryAnalysis', primaryActive, paper.analysis],
            ['coreSummaryRepair', Boolean(feedback.coreFeedback.trim()), require('../analysis-contract').extractSection(paper.analysis, '核心摘要')],
            ['tagSelection', Boolean(String(feedback.tagFeedback || '').trim()), paper.analysis],
            ['apiReaderArticle', Boolean(feedback.readerFeedback.trim() || primaryActive), paper.apiReaderArticle],
            ['scoringAudit', Boolean(String(feedback.scoringFeedback || '').trim() || primaryActive),
                String(paper.analysis || '') + '\n' + JSON.stringify(stages.scoringAudit?.audit || {})]
        ];
        try {
            for (const [stageName, active, text] of required) {
                if (!active) continue;
                const stage = stages[stageName];
                // 核心摘要反馈只要求当前摘要满足受拒原句约束；模型/引擎确认摘要已合规
                // 而无需改动时，阶段按 not_needed 记录并仍保存同反馈 factReview 证明。
                // 这种已满足状态属完成；仍须核对证明与 validateRepairedClaims（原句仍在则拒绝）。
                // tag-only 局部修也可能真实调用模型后保持原文不变（analysis===before）；
                // 仅当同一阶段记录带完整且相等的 input/output SHA 时才承认 not_needed。
                const unchangedTagSelection = stageName === 'tagSelection'
                    && stage?.status === 'not_needed'
                    && typeof stage.inputAnalysisSha256 === 'string'
                    && /^[a-f0-9]{64}$/.test(stage.inputAnalysisSha256)
                    && stage.inputAnalysisSha256 === stage.outputAnalysisSha256;
                const completed = stage?.status === 'complete'
                    || (stageName === 'coreSummaryRepair' && stage?.status === 'not_needed')
                    || unchangedTagSelection;
                if (!completed) return false;
                const expected = factReview.fingerprintFields(stageName, stage);
                const proofMatched = Object.keys(expected).length && Object.entries(expected).every(([field, value]) =>
                    require('node:util').isDeepStrictEqual(stage[field], value));
                // 后续合并反馈须包含原核心反馈全部约束；当阶段证明来自这种更宽反馈、
                // 且绑定的是同一封存来源/当前分析时，原核心反馈也已被实际满足。
                if (!proofMatched && !(stageName === 'coreSummaryRepair'
                    && Object.keys(expected).sort().join(',') === 'factReview'
                    && coreSummaryProofSatisfies(stage, feedback, paper, plan))) return false;
                factReview.validateRepairedClaims(stageName, text || '', feedback.paperId);
                if (stageName === 'apiReaderArticle') {
                    const raw = String(feedback.readerFeedback || feedback.primaryFeedback || '').trim();
                    const rendered = factReview.reviewFeedback(stageName, feedback.paperId).trim();
                    if (![factReview.sha(raw), factReview.sha(rendered)].includes(stage.reviewFeedbackSha256)) return false;
                }
            }
            return true;
        } catch (_) {
            // 旧或未知证明、仍含错误原句的成功记录仍走正常纠错流程。
            return false;
        }
    };
    if (require('./saved-fact-feedback').readerOnlyFeedback(feedback)) {
        try { return factReview.withReadOnlyReaderCompletion(bound, paper, check); }
        catch (_) { return false; }
    }
    return factReview.withFactReview(bound, check);
}

module.exports = { hasCompletedBoundFactFeedback, hasCompletedBoundFactFeedbackStages };
