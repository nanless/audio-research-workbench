'use strict';

// 价格由报告调用方显式提供，不读取账号或修改原始用量。一个版本覆盖半开日期区间。
function validDay(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const ms = Date.parse(date);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}
const number = x => Number.isFinite(x) && x >= 0;
const tokens = x => Number.isSafeInteger(x) && x >= 0;
const labels = /^[a-zA-Z0-9_.:-]{1,64}$/;
function validatePrices(prices) {
    if (!Array.isArray(prices)) throw new Error('价目必须是列表');
    const versions = new Set();
    for (const row of prices) {
        if (!row || !labels.test(row.model || '') || !labels.test(row.version || '')
            || !validDay(row.from) || !validDay(row.until) || row.from >= row.until
            || !['metered', 'subscription'].includes(row.mode)
            || row.mode === 'metered' && (!/^[A-Z]{3}$/.test(row.currency || '')
                || ![row.input, row.cached, row.output].every(number))) throw new Error('价目缺少有效版本、日期或单价');
        const id = [row.model, row.mode, row.version].join('/');
        if (versions.has(id)) throw new Error('同模型和计费方式的价格版本重复');
        versions.add(id);
    }
}
function breakdown(events, prices, day) {
    const result = { requests: 0, withUsage: 0, withTotal: 0, knownTokens: null, completedTokens: null,
        otherTokens: null, nonCompleted: 0, transportRetries: 0, blocked: 0, unknownTransport: 0,
        readerFull: 0, readerRepair: 0, readerRewrite: 0, unknownContentAttempt: 0,
        reported: 0, estimated: 0, subscription: 0, unknownAmount: 0, amounts: {} };
    function add(type, currency, value, version) {
        result[type]++;
        const bucket = result.amounts[currency] ||= { reported: 0, estimated: 0, versions: [] };
        bucket[type] += value;
        if (version && !bucket.versions.includes(version)) bucket.versions.push(version);
    }
    for (const e of events) {
        result.requests++;
        const u = e.usage || {};
        const done = e.outcome === 'completed';
        if (!done) result.nonCompleted++;
        if (u.status === 'reported') {
            result.withUsage++;
            if (tokens(u.totalTokens)) {
                result.withTotal++;
                result.knownTokens = (result.knownTokens ?? 0) + u.totalTokens;
                const field = done ? 'completedTokens' : 'otherTokens';
                result[field] = (result[field] ?? 0) + u.totalTokens;
            }
        }
        if (e.transportStarted === false || e.outcome === 'blocked_before_transport') result.blocked++;
        else if (!tokens(e.transportAttempt) || !e.transportAttempt) result.unknownTransport++;
        else if (e.transportAttempt > 1) result.transportRetries++;
        if (done && e.stage === 'apiReaderRepair') result.readerRepair++;
        if (done && e.stage === 'apiReaderArticle') {
            result.readerFull++;
            if (!tokens(e.contentAttempt) || !e.contentAttempt) result.unknownContentAttempt++;
            else if (e.contentAttempt > 1) result.readerRewrite++;
        }

        const date = day(e.at);
        const matches = prices.filter(r => r.model === e.model && r.from <= date && date < r.until
            && (!e.billingMode || r.mode === e.billingMode) && (!e.currency || r.currency === e.currency));
        const rate = matches.length === 1 ? matches[0] : null;
        if (e.billingMode === 'subscription' || rate?.mode === 'subscription') {
            result.subscription++;
            continue;
        }
        const actual = e.cost ?? u.cost;
        const amount = actual?.amount ?? actual?.usd ?? actual;
        const currency = actual?.currency ?? (number(actual?.usd) ? 'USD' : e.currency);
        if (number(amount) && /^[A-Z]{3}$/.test(currency || '')) {
            add('reported', currency, amount);
        } else if (actual == null && rate && u.status === 'reported'
            && [u.inputTokens, u.outputTokens, u.cachedInputTokens].every(tokens)
            && u.cachedInputTokens <= u.inputTokens && !u.cacheCreationInputTokens
            && ['openai_responses', 'openai_chat', 'openai'].includes(e.protocol)) {
            const value = ((u.inputTokens - u.cachedInputTokens) * rate.input + u.cachedInputTokens * rate.cached
                + u.outputTokens * rate.output) / 1000000;
            if (number(value)) add('estimated', rate.currency, value, rate.version);
            else result.unknownAmount++;
        } else result.unknownAmount++;
    }
    return result;
}
function usageCostBreakdown(events, prices = []) {
    validatePrices(prices);
    const day = require('./llm-usage-summary').eventDate;
    const rows = new Map(), windows = new Map();
    let unassigned = 0;
    for (const e of events) {
        if (e.kind !== 'request' || !e.eventId || rows.has(e.eventId)) continue;
        rows.set(e.eventId, e);
        if (!['apiReaderArticle','apiReaderRepair'].includes(e.stage)) continue;
        if (!e.paperId || !e.runId || !e.readerWindowSha256 || !Number.isFinite(Date.parse(e.at))) {
            unassigned++;
            continue;
        }
        const id = JSON.stringify([e.runId, e.paperId]);
        if (!windows.has(id)) windows.set(id, new Map());
        const group = windows.get(id);
        if (!group.has(e.readerWindowSha256)) group.set(e.readerWindowSha256, []);
        group.get(e.readerWindowSha256).push(e);
    }
    const latest = [];
    for (const group of windows.values()) {
        const byEnd = [...group.values()].map(items => ({ items, end: items.reduce((n,e) => Math.max(n, Date.parse(e.at)), 0) }))
            .sort((a,b) => b.end - a.end);
        if (byEnd[1]?.end === byEnd[0].end) {
            unassigned += byEnd.reduce((n, r) => n + r.items.length, 0);
        } else latest.push(...byEnd[0].items);
    }
    return { cumulative: breakdown(rows.values(), prices, day),
        latestObservedReaderWindows: latest.length ? breakdown(latest, prices, day) : null,
        unassignedReaderRequests: unassigned };
}
module.exports = { usageCostBreakdown };
