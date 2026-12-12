'use strict';

// Diagnostic observations, never release authority. The disposition ledger
// still owns responses and the completion protocol still owns adoption.
const FORMAT = 'reader-candidate-trace-v1';
function createTrace(hash) {
    const events = [];
    const digest = draft => draft ? hash(draft) : null;
    return {
        response(base, targets, draft, disposition, code) {
            if (!base.requestEventId) return;
            events.push({
                kind: 'response', eventId: base.requestEventId, stage: base.stage,
                attempt: base.contentAttempt, outputTextSha256: base.outputTextSha256,
                parentDraftSha256: base.parentDraftSha256 || null,
                targetsSha256: targets ? hash(targets) : null,
                resultingDraftSha256: digest(draft),
                disposition, errorCode: code || null
            });
        },
        normalization(before, after) {
            const next = digest(after);
            if (before && next && before !== next) events.push({
                kind: 'normalization', beforeDraftSha256: before, afterDraftSha256: next
            });
        },
        snapshot(draft) {
            return { format: FORMAT, events: structuredClone(events), candidateSha256: digest(draft) };
        }
    };
}
function stageFields(result, articleSha256, planSha256) {
    if (!result.candidateTrace) return {};
    const trace = result.candidateTrace;
    if (trace.format !== FORMAT || !Array.isArray(trace.events)) throw new Error('Reader 候选轨迹格式无效');
    return { candidateTrace: { ...trace, articleSha256, planSha256 } };
}
module.exports = { createTrace, stageFields };
