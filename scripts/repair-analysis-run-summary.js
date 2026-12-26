#!/usr/bin/env node
'use strict';

const { requireExternalRuntime } = require('./env-loader.js');
if (require.main === module) {
    requireExternalRuntime('repair-analysis-run-summary.js', { enforceWorkspaceRole: true });
}
const Config = require('./config.js');
const {
    readJsonFileStrict,
    updateJsonFileLocked,
    getAnalysisRunSummary
} = require('./analysis-engine.js');
const dailyFactReview = require('./lib/daily-fact-review.js');
const { getBeijingISOString } = require('./utils.js');

function main() {
    const args = process.argv.slice(2);
    const write = args.includes('--write');
    const resultPath = Config.FILES.deepAnalysisResult;
    const current = readJsonFileStrict(resultPath);
    if (!current || !Array.isArray(current.papers)) throw new Error('正式分析结果缺少 papers 数组。');
    const summary = dailyFactReview.withoutActiveFactReview(() => getAnalysisRunSummary(current.papers));
    console.log(JSON.stringify({
        file: resultPath,
        before: { status: current.status, stats: current.stats && {
            analysisStatus: current.stats.analysisStatus,
            analyzedSuccess: current.stats.analyzedSuccess,
            analyzedFailed: current.stats.analyzedFailed,
            remainingFailed: current.stats.remainingFailed
        } },
        computed: summary,
        mode: write ? 'write' : 'dry-run'
    }, null, 2));
    if (!write) return;
    updateJsonFileLocked(resultPath, payload => {
        if (!payload || !Array.isArray(payload.papers)) throw new Error('正式分析结果缺少 papers 数组。');
        const latest = dailyFactReview.withoutActiveFactReview(() => getAnalysisRunSummary(payload.papers));
        const stats = { ...(payload.stats || {}), analysisStatus: latest.status,
            analyzedSuccess: latest.success, analyzedFailed: latest.remaining,
            remainingFailed: latest.remaining };
        const now = getBeijingISOString();
        const next = { ...payload, status: latest.status, stats, lastUpdated: now };
        if (latest.status === 'complete') next.deepAnalysisCompletedAt = now;
        else delete next.deepAnalysisCompletedAt;
        return next;
    });
    console.log('已按全部论文重算顶层状态与统计；论文正文未改。');
}

if (require.main === module) main();
