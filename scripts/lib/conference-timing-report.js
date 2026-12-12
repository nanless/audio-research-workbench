'use strict';

// 每次传入一次封存或重放的样本和同一批次的终态。独立运行分别汇总，防止同篇跨批混算。
const { timingSummary } = require('./request-timing');
const { usageCostBreakdown } = require('./usage-cost-breakdown');

function summarize(samples) {
    const events = samples.map(s => ({ kind: 'request', at: s.at, durationMs: s.durationMs,
        outcome: s.status === 'ok' ? 'completed' : 'failed' }));
    return timingSummary(events);
}
function groups(samples, key) {
    const map = new Map();
    for (const row of samples) {
        const k = key(row);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(row);
    }
    return Object.fromEntries(Array.from(map, ([k, rows]) => [k, summarize(rows)]));
}
function conferenceTimingReport(records, requests = [], prices = []) {
    const samples = [], usage = [], seen = new Set(), papers = new Map();
    const processes = new Set();
    for (const r of records) {
        if (r.kind !== 'conference_timing' || !r.paperId || !r.phase || !['ok','failed'].includes(r.status))
            throw new Error('会议计时记录缺失或格式不符');
        if (r.processId) processes.add(r.processId);
        if (processes.size > 1) throw new Error('请按进程分开汇总会议计时');
        const paper = papers.get(r.paperId) || { paperId: r.paperId, rows: [] };
        for (const field of ['executionId','cache','pages','figures','pdfSha256']) {
            if (r[field] == null) continue;
            if (paper[field] != null && paper[field] !== r[field]) throw new Error('同篇计时分层不唯一，请按运行分开输入');
            paper[field] = r[field];
        }
        papers.set(r.paperId, paper);
        const row = { paperId: r.paperId, phase: r.phase, status: r.status, at: r.at,
            durationMs: r.durationMs, attempt: r.attempt, round: r.round, operation: r.operation };
        paper.rows.push(row);
        samples.push(row);
    }
    let excludedRequests = 0;
    for (const e of requests) {
        if (e.kind !== 'request') continue;
        const paper = papers.get(e.paperId);
        if (!paper || e.workflow !== 'conference' || !e.eventId) { excludedRequests++; continue; }
        if (seen.has(e.eventId)) throw new Error('模型终态重复，请先核对主账');
        seen.add(e.eventId);
        usage.push(e);
        if (e.transportStarted === false || e.outcome === 'blocked_before_transport') continue;
        const phase = ['publish.text','publish.figure'].includes(e.stage) ? e.stage : 'model';
        const row = { paperId: e.paperId, phase, stage: e.stage, attempt: e.transportAttempt,
            status: e.outcome === 'completed' ? 'ok' : 'failed', at: e.at, durationMs: e.durationMs };
        paper.rows.push(row);
        samples.push(row);
    }
    const bucket = (v, min, max) => !Number.isSafeInteger(v) || v < min ? 'unknown' : v <= max ? '<='+max : '>'+max;
    const strata = groups(samples, r => {
        const p = papers.get(r.paperId);
        return [r.phase, 'pages'+bucket(p.pages,1,10), 'figures'+bucket(p.figures,0,4), p.cache || 'unknown'].join('/');
    });
    return {
        processId: processes.values().next().value ?? null,
        papers: Array.from(papers.values(), p => ({
            ...p, rows: p.rows.sort((a,b) => Date.parse(a.at)-Date.parse(b.at))
        })),
        byPhase: groups(samples, r => r.phase), strata,
        observedUnionMs: summarize(samples).intervalUnionMs, excludedRequests,
        transport: timingSummary(usage), cost: usageCostBreakdown(usage, prices)
    };
}
// 同篇且 PDF、页数、图量相同才配对。失败仍单列，不把缺失样本当作零时长。
function compareExtractionCache(coldRows, warmRows) {
    const index = rows => new Map(conferenceTimingReport(rows).papers.map(p => [p.paperId, p]));
    const cold = index(coldRows), warm = index(warmRows);
    const paired = [], excluded = [];
    for (const id of new Set([...cold.keys(), ...warm.keys()])) {
        const left = cold.get(id), right = warm.get(id);
        if (left?.cache !== 'cold' || right?.cache !== 'warm'
            || !/^[a-f0-9]{64}$/.test(left.pdfSha256 || '') || left.pdfSha256 !== right.pdfSha256
            || !Number.isSafeInteger(left.pages) || left.pages <= 0 || left.pages !== right.pages
            || !Number.isSafeInteger(left.figures) || left.figures < 0 || left.figures !== right.figures) {
            excluded.push(id);
            continue;
        }
        paired.push(id);
    }
    const matched = new Set(paired);
    const subset = rows => conferenceTimingReport(rows.filter(r => matched.has(r.paperId)));
    return { paired, excluded, cold: subset(coldRows), warm: subset(warmRows) };
}

module.exports = { conferenceTimingReport, compareExtractionCache };
