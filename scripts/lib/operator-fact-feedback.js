'use strict';
// Operator corrections may run under the same two feedback scopes as the
// selected-reanalysis core entry: a saved parent (primary/reader proof) and a
// separate strict core-only feedback. The parent is never replaced or retyped as
// a new primary request; the core feedback only authorizes the core summary.
const facts = require('./daily-fact-review');
const daily = require('./daily-fresh-source-plan');
const savedFacts = require('./saved-fact-feedback');

function validateOperatorParentCoreFeedback(paper, plan, parentFeedback, coreFeedback) {
    if (!parentFeedback || typeof parentFeedback !== 'object') throw new Error('operator 父反馈缺失');
    if (!coreFeedback || typeof coreFeedback !== 'object') throw new Error('operator 新核心反馈缺失');
    if (!savedFacts.coreOnlyFeedback(coreFeedback)) throw new Error('operator 新核心反馈必须为严格核心专用反馈');
    if (!String(parentFeedback.primaryFeedback || '').trim()
        && !String(parentFeedback.readerFeedback || '').trim()) {
        throw new Error('operator 父反馈缺少主分析或 Reader 上下文');
    }
    facts.validateShape(parentFeedback);
    const parentProof = facts.proofFor(parentFeedback);
    const savedPrimary = paper.analysisManifest?.stages?.primaryAnalysis?.factReview;
    const savedReader = paper.analysisManifest?.stages?.apiReaderArticle?.factReview;
    const saved = savedPrimary || savedReader;
    if (!saved) throw new Error('operator 父反馈缺少已保存的主分析或 Reader 证明');
    const verified = facts.validateProof(saved);
    if (daily.stableHash(verified) !== daily.stableHash(parentProof)) {
        throw new Error('operator 父反馈证明与已保存事实审查证明不一致');
    }
    const parentBound = facts.validateHistoricalSavedParentFeedback(
        parentFeedback, plan, paper, verified);
    const coreBound = facts.validateFeedback(coreFeedback, plan, paper);
    if (daily.stableHash(coreBound.proof) === daily.stableHash(parentBound.proof)) {
        throw new Error('operator 新核心反馈不能与父反馈相同');
    }
    return { parentBound, coreBound };
}

// register() writes the obligation and returns undefined; callers need the
// callback itself under the same scopes, not only the registration result.
function runWithOperatorParentCoreFeedback(paper, plan, parentFeedback, coreFeedback, callback) {
    if (typeof callback !== 'function') throw new Error('operator 事实反馈作用域需要回调');
    const { parentBound, coreBound } = validateOperatorParentCoreFeedback(paper, plan, parentFeedback, coreFeedback);
    return facts.withFactReview(parentBound, () =>
        facts.withCoreSummaryFactReview(coreBound, paper, () => {
            require('./pending-fact-feedback').register(paper, plan, coreBound.feedback);
            return callback();
        }));
}

module.exports = {
    validateOperatorParentCoreFeedback,
    runWithOperatorParentCoreFeedback
};
