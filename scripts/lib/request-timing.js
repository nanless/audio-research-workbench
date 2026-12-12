'use strict';

// 仅保留单行 SSE 的有界临时缓冲；不向日志、账本或错误传递文本。
function requestTiming(now = Date.now) {
    const start = now();
    let tail = '', overLimit = false;
    const values = {};
    const elapsed = () => Math.max(0, Math.round(now() - start));
    function chunk(bytes) {
        const at = elapsed();
        values.firstChunkMs ??= at;
        values.lastChunkMs = at;
        // latin1 保持字节边界，仅依赖 JSON 中 ASCII 事件类型，不解码正文。
        const lines = bytes.toString('latin1').split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (tail.length + lines[i].length > 65536) overLimit = true;
            if (!overLimit) tail += lines[i];
            if (i === lines.length - 1) break;
            if (!overLimit && tail.startsWith('data:')) {
                try {
                    const event = JSON.parse(tail.slice(5));
                    if (event && typeof event.type === 'string') values.firstEventMs ??= at;
                    if (event?.type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta.length) {
                        values.lastTextDeltaMs = at;
                    }
                } catch { /* 未知格式留空；由原响应解析器判断成功或失败。 */ }
            }
            tail = '';
            overLimit = false;
        }
    }
    return { chunk, headers() { values.headersMs = elapsed(); },
        connected() { values.connectedMs = elapsed(); },
        snapshot() { return { ...values }; } };
}
function safeTiming(values) {
    const result = {};
    for (const name of ['connectedMs','headersMs','firstChunkMs','firstEventMs','lastChunkMs','lastTextDeltaMs',
        'activeMs','suspendedMs','queueMs','backoffMs','revalidateMs','saveMs']) {
        if (Number.isSafeInteger(values?.[name]) && values[name] >= 0) result[name] = values[name];
    }
    return Object.keys(result).length ? { timing: result } : {};
}
function timingSummary(events) {
    const ranges = [], success = [], failure = [];
    let unknown = 0;
    for (const row of events) {
        if (row.kind !== 'request' || row.transportStarted === false || row.outcome === 'blocked_before_transport') continue;
        const end = Date.parse(row.at), ms = row.durationMs;
        if (!Number.isFinite(end) || !Number.isSafeInteger(ms) || ms < 0) { unknown++; continue; }
        ranges.push([end - ms, end]);
        (row.outcome === 'completed' ? success : failure).push(ms);
    }
    let last = -Infinity, active = 0;
    for (const [begin,end] of ranges.sort((a,b) => a[0]-b[0])) {
        active += Math.max(0, end - Math.max(last, begin));
        last = Math.max(last, end);
    }
    const quantiles = samples => {
        samples.sort((a,b) => a-b);
        const q = p => samples[Math.ceil(samples.length*p)-1] ?? null;
        return { count: samples.length, p50Ms: q(0.5), p95Ms: q(0.95) };
    };
    return { intervalUnionMs: ranges.length ? active : null,
        unobservedGapMs: ranges.length ? last - ranges[0][0] - active : null,
        unknown, success: quantiles(success), failure: quantiles(failure) };
}
module.exports = { requestTiming, safeTiming, timingSummary };
