'use strict';

const crypto = require('node:crypto');
const formats = require('./protocol-codec');
const family = 'scoring-pass-history';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function digest(value) {
    return sha(JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}
const valid = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const fields = ['innovation','technicalRigor','experimentalSufficiency','clarity','impact','openSource','reproducibility','engineering'];

// Observe the normal ledger only after persistence. Never replace the usage sink.
async function captureScoringRequest(request, events) {
    const { result, records } = await require('./llm-usage').withPersistedLlmUsageRecords(request);
    const pending = [];
    for (const record of records.filter(r => r.kind === 'request')) {
        const bytes = require('node:fs').readFileSync(record.file);
        const row = JSON.parse(bytes);
        if (sha(bytes) !== record.sha256 || row.eventId !== record.eventId || row.stage !== 'scoringAudit')
            throw new Error('评分事件与已保存账本不一致');
        if (row.outcome === 'completed') {
            if (typeof result !== 'string' || row.outputTextSha256 !== sha(result) ||
                row.contentAttempt !== events.length+1 || !valid(row.inputSha256)) {
                throw Object.assign(new Error('评分事件未绑定本次响应'), { retryable:false });
            }
            pending.push({ eventId: row.eventId, inputSha256: row.inputSha256,
                outputTextSha256: row.outputTextSha256, contentAttempt: row.contentAttempt });
        }
    }
    if (pending.length !== 1) throw Object.assign(new Error('本次评分未找到唯一落盘事件'), { retryable:false });
    events.push(pending[0]);
    return result;
}

function summarize(rows, pair) {
    const scores = rows.map(r => r.audit.total);
    const crossed = [6, 7, 7.5, 8, 8.5].filter(t => Math.min(...scores) < t && Math.max(...scores) >= t);
    return { rows, pair, selected: pair.at(-1), crossed };
}
function attachHistory(resolution, results, pair) {
    if (!results.some(r => r.scoringPass)) return resolution;
    const rows = results.map(({ scoringPass, audit, attempts, evidenceSha256 }) => {
        if (!scoringPass) throw new Error('独立评分缺少来源记录');
        return { ...scoringPass, attempts, evidenceSha256, audit, auditSha256: digest(audit) };
    });
    const body = summarize(rows, pair);
    return { ...resolution, history: { ...formats.recordHeader(family, family), ...body, sha256: digest(body) } };
}
function validHistory(stage) {
    const h = stage.stabilityResolution.history;
    if (!formats.isCurrentHeader(h, family) || !Array.isArray(h.rows) || ![1,2,3].includes(h.rows.length)) return false;
    const rows = h.rows, seen = new Set();
    let count = 0;
    for (const r of rows) {
        if (!valid(r.evidenceSha256) || r.evidenceSha256 !== stage.evidenceSha256 || !Number.isInteger(r.attempts)
            || r.attempts < 1 || r.attempts > 3 || !Array.isArray(r.events) || r.events.length !== r.attempts
            || !r.audit || digest(r.audit) !== r.auditSha256 || !Number.isFinite(r.audit.total)
            || r.audit.total < 0 || r.audit.total > 10 || !r.before || r.audit.documentType !== r.before.documentType
            || fields.some(k => !Number.isFinite(r.before.dimensions?.[k]?.score) || !r.audit.dimensions?.[k]?.reason)) return false;
        for (const [i,e] of r.events.entries()) {
            if (!valid(e.inputSha256) || !valid(e.outputTextSha256) || typeof e.eventId !== 'string'
                || !e.eventId || seen.has(e.eventId) || e.contentAttempt !== i+1) return false;
            seen.add(e.eventId);
        }
        count += r.attempts;
    }
    const d = ([i,j]) => Math.abs(rows[i].audit.total - rows[j].audit.total);
    const pair = rows.length === 1 ? [0] : rows.length === 2 ? [0,1]
        : [[0,1],[0,2],[1,2]].sort((a,b)=>d(a)-d(b))[0];
    const chosen = rows[pair.at(-1)], first = rows[pair[0]], res = stage.stabilityResolution;
    if (rows.length === 3 && d([0,1]) <= 0.3 + 1e-12) return false;
    if (rows.length > 1 && (res.method !== (rows.length === 2 ? 'second_pass_consensus' : 'multi_pass_consensus')
        || first.auditSha256 !== res.firstAuditSha256 || first.audit.total !== res.firstAuditScore
        || res.secondAttempts !== rows[1].attempts || (rows.length === 3 && res.thirdAttempts !== chosen.attempts))) return false;
    return stage.stabilityWarning === (rows.length > 1) && (rows.length > 1 || res.status === 'not_required')
        && stage.attempts === count && chosen.auditSha256 === stage.auditSha256
        && stage.finalScore === chosen.audit.total && digest(stage.audit) === chosen.auditSha256
        && digest(summarize(rows, pair)) === h.sha256 && h.selected === pair.at(-1)
        && JSON.stringify(h.pair) === JSON.stringify(pair)
        && JSON.stringify(h.crossed) === JSON.stringify(summarize(rows,pair).crossed);
}
module.exports = { attachHistory, validHistory, captureScoringRequest };
