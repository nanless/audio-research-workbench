'use strict';

const { createHash } = require('node:crypto');
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
const counters = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const fields = ['sourceSha256', 'inputFingerprint', 'parserImplementationSha256', 'repairImplementationSha256',
    'promptSha256', 'repairPromptSha256', 'mechanicalContractSha256', 'tableCompilerSha256'];
const reasons = ['initial', 'fact_feedback', 'review_feedback', 'additional_round', 'source_changed', 'implementation_changed',
    'input_changed', 'repair', 'transport_unknown', 'binding_requires_full', 'validation_retry', 'old_identity_unavailable'];
// 只投影可解释的差异。即使没有差异，资格仍由完整来源、阶段和冷重放决定。
function readerDispatchAudit({ identity, previous, current, windowId, priorSnapshot, roundId,
    factFeedback, feedback, patch, transportFailures, sourceBindingNeedsFullRetry, completedAttempts }) {
    if (!digest(windowId)) throw new Error('长文窗口身份无效');
    const stage = previous || current;
    const old = stage?.ordinalPatchCompilations?.at(-1)?.identity || {};
    const baseline = { ...old, sourceSha256: old.sourceSha256 || stage?.sourceBindingsSourceTextSha256,
        promptSha256: old.promptSha256 || stage?.promptTemplateSha256,
        repairPromptSha256: old.repairPromptSha256 || stage?.repairPromptTemplateSha256 };
    const changed = fields.filter(key => digest(baseline[key]) && digest(identity[key]) && baseline[key] !== identity[key]);
    const reason = factFeedback ? 'fact_feedback' : feedback ? 'review_feedback'
        : transportFailures ? 'transport_unknown' : patch ? 'repair' : roundId ? 'additional_round'
        : changed.includes('sourceSha256') ? 'source_changed'
        : changed.some(key => key.includes('Implementation') || key === 'mechanicalContractSha256' || key === 'tableCompilerSha256')
            ? 'implementation_changed' : changed.length ? 'input_changed'
                : sourceBindingNeedsFullRetry ? 'binding_requires_full' : completedAttempts ? 'validation_retry'
                    : stage ? 'old_identity_unavailable' : 'initial';
    return { readerWindowSha256: sha(JSON.stringify([windowId, roundId || null])),
        readerRequestReason: reason, changedReaderFields: changed,
        priorProofSha256: digest(stage?.ordinalCompletionProof?.sha256) || digest(priorSnapshot),
        priorArticleSha256: digest(stage?.articleSha256),
        priorReaderAttempts: counters(stage?.attempts), priorReaderFullAttempts: counters(stage?.fullAttempts) };
}
function safeReaderAudit(input) {
    if (!digest(input?.readerWindowSha256) || !reasons.includes(input.readerRequestReason)) return {};
    return { readerWindowSha256: input.readerWindowSha256, readerRequestReason: input.readerRequestReason,
        changedReaderFields: fields.filter(key => Array.isArray(input.changedReaderFields) && input.changedReaderFields.includes(key)),
        priorProofSha256: digest(input.priorProofSha256), priorArticleSha256: digest(input.priorArticleSha256),
        priorReaderAttempts: counters(input.priorReaderAttempts), priorReaderFullAttempts: counters(input.priorReaderFullAttempts) };
}
module.exports = { readerDispatchAudit, safeReaderAudit };
