'use strict';

// 只在调度进程输出允许字段，不把耗时写入签名材料。计时失败不得改变任务结果。
const { AsyncLocalStorage } = require('node:async_hooks');
const scope = new AsyncLocalStorage();
const clock = () => performance.now();
function emit(phase, durationMs, status = 'ok', data = scope.getStore()) {
    if (!data || (!data.sink && process.env.PD_CHECKPOINT_TIMING !== '1')) return;
    try {
        const { paperId, processId, analysisRunId, round, attempt, cache, pages, figures, sink } = data;
        const record = { kind: 'conference_timing', paperId, processId, executionId: analysisRunId,
            phase, round, attempt, cache, pages, figures, status, operation: data.operation,
            ...(/^[a-f0-9]{64}$/.test(data.pdfSha256 || '') ? { pdfSha256: data.pdfSha256 } : {}),
            durationMs: Math.max(0, Math.round(durationMs)), at: new Date().toISOString() };
        if (sink) sink(record);
        else process.stderr.write(JSON.stringify(record) + '\n');
    } catch { /* 独立诊断，不干预业务异常。 */ }
}
function start(phase, data = scope.getStore(), begin = clock()) {
    return error => emit(phase, clock() - begin, error ? 'failed' : 'ok', data);
}
async function measure(phase, task, data) {
    const finish = start(phase, data);
    try {
        const result = await task();
        finish(phase === 'analysis' && result?.status !== 'complete');
        return result;
    }
    catch (error) { finish(true); throw error; }
}
function measureSync(phase, task, data) {
    const finish = start(phase, data);
    try { const result = task(); finish(); return result; }
    catch (error) { finish(true); throw error; }
}
function withPaper(identity, task) {
    return scope.run(identity, task);
}
function dimensions(details) {
    const figures = details?.structuredArtifacts?.figures;
    if (scope.getStore() && Array.isArray(figures)) scope.getStore().figures = figures.length;
}
function downloadIdentity(conference, paper, deps) {
    try {
        return { paperId: require('./paper-identity').canonicalConferencePaperId(conference,
            { type: 'conference-paper-id', value: paper.id }), sink: deps.onConferenceTiming };
    } catch { return null; }
}
module.exports = { clock, emit, start, measure, measureSync, withPaper, dimensions, downloadIdentity };
