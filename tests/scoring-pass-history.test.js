'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnPythonJson } = require('./helpers/run-python-json');
const { runScoringAuditConsensus } = require('../scripts/lib/scoring-audit-consensus');
const { scoringStabilityIsResolved } = require('../scripts/lib/scoring-stability');
const { stableFingerprint } = require('../scripts/lib/public-resource-probe');
const hash = 'a'.repeat(64);
async function create(scores) {
    const results = scores.map((total, i) => {
        const dimensions = Object.fromEntries('innovation technicalRigor experimentalSufficiency clarity impact openSource reproducibility engineering'
            .split(' ').map(k => [k,{score:k === 'openSource' ? 0 : total, reason:'证据 '+k}]));
        const audit = {documentType:'方法研究',dimensions,total};
        return {audit, evidenceSha256: hash, attempts:1, scoringPass:{before:structuredClone(audit),
            events:[{eventId:'attempt-'+i,inputSha256:hash,outputTextSha256:hash,contentAttempt:1}]}};
    });
    let index = 0;
    const entry = await runScoringAuditConsensus({firstResult:results[0],firstScore:scores[0],requiresConsensus:scores.length>1,
        auditAgain:async()=>results[++index],scoreOfResult:v=>v.audit.total,fingerprintAudit:stableFingerprint});
    return {stabilityResolution:entry.resolution,stabilityWarning:scores.length>1,attempts:entry.totalAttempts,
        finalScore:entry.result.audit.total,audit:entry.result.audit,auditSha256:stableFingerprint(entry.result.audit),evidenceSha256:hash};
}
test('第二审偏离时保留三次原始分数，缺失中间一轮不得通过复核', async () => {
    const stage = await create([7, 8, 7.2]);
    const { history } = stage.stabilityResolution;
    assert.deepEqual(history.rows.map(row => row.audit.total), [7, 8, 7.2]);
    assert.deepEqual(history.pair, [0, 2]);
    assert.equal(stage.finalScore, 7.2);
    assert.equal(scoringStabilityIsResolved(stage), true);
    history.rows.splice(1, 1);
    assert.equal(scoringStabilityIsResolved(stage), false);
});
test('保存全部审计次序，拒绝错误分差、证据或采用关系，Python 与 Node 一致', async () => {
    const stages = await Promise.all([[6.4],[7.5,7.2],[7.5,6.8,7.4],[6.7,7.9,8]].map(create));
    const history = stages[2].stabilityResolution.history;
    assert.deepEqual(history.rows.map(r=>r.audit.total), [7.5,6.8,7.4]);
    assert.deepEqual(history.pair,[0,2]);
    assert.deepEqual(history.crossed,[7,7.5]);
    for (const mutate of [
        r=>{delete r.history;}, r=>{r.history.rows[0].before.dimensions.impact.score=1;}, r=>{r.history.selected=0;},
        r=>{r.history.rows[1].events[0].eventId='attempt-0';}, r=>{r.history.sha256=hash;},
        r=>{delete r.history; r.firstAuditScore=1; r.secondAuditScore=9; r.scoreDifference=0;},
        r=>{delete r.history; r.secondAuditSha256=hash;}
    ]) {
        const bad = structuredClone(stages[1]); mutate(bad.stabilityResolution); stages.push(bad);
    }
    const expected=stages.map((_,i)=>i<4);
    assert.deepEqual(stages.map(scoringStabilityIsResolved),expected);
    const py=spawnPythonJson(['-c','import json,sys;sys.path.insert(0,"scripts");from scoring_stability import scoring_stability_is_resolved as ok;print(json.dumps([ok(x) for x in json.load(sys.stdin)]))'],stages,{cwd:process.cwd()});
    assert.equal(py.status,0,py.stderr);
    assert.deepEqual(JSON.parse(py.stdout),expected);
});

test('只绑定同次调用的已落盘评分事件，不接收另一个响应',async t=>{
    const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'score-capture-'));
    t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
    const { captureScoringRequest }=require('../scripts/lib/scoring-pass-history');
    const usage=require('../scripts/lib/llm-usage');
    const events=[];
    function request(text) {
        return async ()=>{
            usage.recordLlmUsage({protocol:'openai_responses',model:'test',request:{body:'one'},
                response:{status:'completed'},statusCode:200,outputText:'accepted',
                context:{stage:'scoringAudit',contentAttempt:events.length+1}}, {directory,shardByDate:false});
            return text;
        };
    }
    assert.equal(await captureScoringRequest(request('accepted'),events),'accepted');
    assert.equal(events.length,1);
    await assert.rejects(captureScoringRequest(request('different'),events),/未绑定/);
    await assert.rejects(captureScoringRequest(async()=>'none',events),/唯一/);
    assert.equal(events.length,1);
});
