'use strict';

// 一次传输有独立编号。旧处置没有请求编号，仅在关联键唯一时才归给某次响应。
const { isUsageEventFormat } = require('./llm-usage-format');
const key = e => JSON.stringify([e.runId ?? null, e.paperId ?? null, e.stage || 'unknown',
    e.unitId ?? null, e.contentAttempt ?? null, e.outputTextSha256]);
const hasOutput = event => /^[a-f0-9]{64}$/.test(event.outputTextSha256 || '');
function reconcileUsage(events) {
    const starts = new Map(), requests = new Map(), byKey = new Map(), decisions = new Map();
    const mismatches = new Set(), ambiguous = new Set();
    const saved = [];
    let unmatchedDispositions = 0;
    for (const event of events) {
        if (!isUsageEventFormat(event) || !event.eventId) continue;
        if (event.kind === 'disposition') {
            if (hasOutput(event) && ['accepted', 'rejected'].includes(event.disposition)) saved.push(event);
            continue;
        }
        const map = event.kind === 'request_started' ? starts : event.kind === 'request' ? requests : null;
        if (!map) continue;
        const prior = map.get(event.eventId);
        if (prior && !require('node:util').isDeepStrictEqual(prior, event)) mismatches.add(event.eventId);
        else map.set(event.eventId, event);
    }
    let blocked = 0, missingStart = 0;
    for (const [id, event] of requests) {
        const start = starts.get(id);
        if (event.transportStarted === false || event.outcome === 'blocked_before_transport'
            || (event.transportStarted == null && event.errorCode === 'READER_EXPLICIT_ROUND_BUDGET_EXHAUSTED'
                && event.outcome === 'transport_error' && !event.outputTextSha256 && event.statusCode == null
                && event.usage?.status !== 'reported')) blocked++;
        else if (!start) missingStart++;
        if (start && ['inputSha256','runId','paperId','stage','unitId','contentAttempt','transportAttempt','logicalRequestId']
            .some(field => start[field] != null && start[field] !== event[field])) mismatches.add(id);
        if (!hasOutput(event)) continue;
        const k = key(event);
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(id);
    }
    for (const event of saved) {
        const ids = byKey.get(key(event)) || [];
        if (event.requestEventId != null) {
            if (!ids.includes(event.requestEventId)) { unmatchedDispositions++; continue; }
        } else if (ids.length !== 1) {
            if (!ids.length) unmatchedDispositions++;
            for (const id of ids) ambiguous.add(id);
            continue;
        }
        const id = event.requestEventId ?? ids[0];
        if (!decisions.has(id)) decisions.set(id, new Set());
        decisions.get(id).add(event.disposition);
    }
    function adoption(id) {
        const set = decisions.get(id);
        if (mismatches.has(id) || ambiguous.has(id)) return 'ambiguous';
        return !set ? 'unknown' : set.size === 1 ? [...set][0] : 'conflicting';
    }
    const counts = { accepted: 0, rejected: 0, unknown: 0, conflicting: 0, ambiguous: 0 };
    for (const [id, event] of requests) if (event.outcome === 'completed') counts[adoption(id)]++;
    return { requests, adoption, summary: { starts: starts.size, terminals: requests.size, blocked, missingStart,
        openStarts: [...starts.keys()].filter(id => !requests.has(id)).length,
        inconsistentIds: mismatches.size, unmatchedDispositions, completedDispositions: counts } };
}
module.exports = { reconcileUsage };
