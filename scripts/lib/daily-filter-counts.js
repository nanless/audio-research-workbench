'use strict';

// New counts are disjoint. Legacy PDF-404 skip decisions are no longer produced
// or accepted; historical records fall into the ordinary unknown bucket.
function filterCounts(total, decisions, reused = null) {
    const counts = { keyword:0, body:0, modelAccept:0, modelReject:0, other:0, pending:total, reused };
    for (const row of Object.values(decisions || {})) {
        if (!row || typeof row.related !== 'boolean' || row.retryable || row.fallback) continue;
        counts.pending--;
        if (row.parseSource === 'keyword_prefilter') counts.keyword++;
        else if (row.parseSource === 'scope_body_audio_anchor_prefilter') counts.body++;
        else if (row.parseSource === 'official_pdf_404_skipped') counts.other++;
        else if (/^(?:format_repair:)?(?:json|conclusion_line|last_line)$/.test(row.parseSource)) {
            counts[row.related ? 'modelAccept' : 'modelReject']++;
        } else counts.other++;
    }
    return { keywordRejected: counts.keyword, llmCandidates: total - counts.keyword,
        llmDecided: total - counts.pending - counts.keyword, filterBreakdown: counts };
}

// Retired skip path left a zero-valued pdf404 key in persisted historical
// breakdowns. Only that exact legacy zero is normalized; any nonzero or
// unknown extra field still fails strict comparison.
function normalizeLegacyFilterBreakdown(breakdown) {
    if (!breakdown || typeof breakdown !== 'object' || Array.isArray(breakdown)
        || !Object.hasOwn(breakdown, 'pdf404') || breakdown.pdf404 !== 0) return breakdown;
    const { pdf404: _retiredZero, ...rest } = breakdown;
    return rest;
}

function filterTransports(events, batchId, pairingEvents = events) {
    // Attribute a completed call to its terminal date. A start on a different day
    // must not be counted as both unfinished and completed.
    const selected = new Set(events.filter(e=>e.stage==='dailyFilter' && e.eventId).map(e=>e.eventId));
    const terminals = new Set(events.filter(e => e.kind === 'request').map(e=>e.eventId));
    const groups = new Map();
    const counts = {sent:0, blocked:0, pending:0, ambiguous:0, missingAttempt:0, repairs:0, unassigned:0};
    for (const event of pairingEvents) {
        if (event.eventId && !selected.has(event.eventId)) continue;
        if (event.stage !== 'dailyFilter' || !['request_started','request'].includes(event.kind)) continue;
        if (!event.eventId || (batchId && !event.filterBatchId)) { counts.unassigned++; continue; }
        if (batchId && event.filterBatchId !== batchId) continue;
        const group = groups.get(event.eventId) || {};
        if (group[event.kind] && !require('node:util').isDeepStrictEqual(group[event.kind],event)) group.conflict = true;
        group[event.kind] = event;
        groups.set(event.eventId,group);
    }
    for (const {request_started:start,request:end,conflict} of groups.values()) {
        if (end && !terminals.has(end.eventId) && !conflict) continue;
        if (conflict || (start && end && ['unitId','runId','paperId','inputSha256','protocol','model',
            'contentAttempt','transportAttempt','filterBatchId','logicalRequestId'].some(k => start[k] !== end[k]))) counts.ambiguous++;
        else if (!end) counts.pending++;
        else if (end.transportStarted === false) counts.blocked++;
        else if (end.transportStarted !== true || !start) counts.ambiguous++;
        else {
            counts.sent++;
            if (!Number.isInteger(end.transportAttempt) || end.transportAttempt < 1) counts.missingAttempt++;
            if (end.contentAttempt === 2) counts.repairs++;
        }
    }
    return counts;
}

module.exports = { filterCounts, filterTransports, normalizeLegacyFilterBreakdown };
