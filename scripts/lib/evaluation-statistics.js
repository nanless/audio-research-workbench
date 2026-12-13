'use strict';
const { sha256, stableSha256 } = require('./paper-identity');
function check(ok, message) {
    if (!ok) throw new Error(message);
}
function distinctReviewers(reviewers, disputed, arbiter) {
    if (!Array.isArray(reviewers) || reviewers.length !== 2) return false;
    const ids = disputed ? [...reviewers, arbiter] : [...reviewers];
    return ids.every(id => typeof id === 'string' && id.trim()) &&
        new Set(ids.map(id => id.trim())).size === ids.length;
}
function ordered(rows, seed, key) {
    return rows.map(row => ({row, hash:stableSha256([seed,key(row)])}))
        .sort((a,b)=>a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0).map(x=>x.row);
}
function mean(rows) {
    check(rows.length > 0 && rows.every(Number.isFinite),'统计样本为空或含无效数值');
    return rows.reduce((a,b)=>a+b,0)/rows.length;
}
// Resample complete paper or query pairs. Trials from one paper are not independent.
function pairedInterval(deltas, seed) {
    const estimate = mean(deltas);
    if (deltas.length < 2) return { n:deltas.length, estimate, ci95:null };
    let state = parseInt(sha256(seed).slice(0,8),16) || 1;
    const next = () => {
        state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
        return (state >>> 0) / 4294967296;
    };
    const draws = Array.from({length:2000},()=>mean(deltas.map(()=>deltas[Math.floor(next()*deltas.length)])));
    draws.sort((a,b)=>a-b);
    return { n:deltas.length, estimate, ci95:[draws[49],draws[1949]] };
}
function readExperiment(run) {
    require('../env-loader').requireExternalRuntime();
    require('../workspace-role').requireWorkspaceRole('daily');
    check(process.argv.length === 2,'仅从标准输入接收实验 JSON，禁止联网模式');
    const data = require('./strict-json').strictJson(require('node:fs').readFileSync(0),'实验输入');
    process.stdout.write(JSON.stringify(run(data))+'\n');
}
module.exports = { check, distinctReviewers, ordered, mean, pairedInterval, readExperiment };
