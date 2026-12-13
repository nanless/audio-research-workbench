'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const blind=require('../scripts/evaluate-scoring-blind');
const rec=require('../scripts/evaluate-recommendations');
const bt=require('../scripts/lib/bradley-terry-calibration');
const {holdoutAgreement}=require('../scripts/lib/calibration-coverage');
const {createIdentity,sha256}=require('../scripts/lib/paper-identity');
const rubric=require('../config/scoring-rubric.json');
const hash=sha256('原文');

test('按篇配对，旧分不进入请求，盲化泄漏和缺评失败',()=>{
    const input=blindFixture();
    const {papers}=input;
    const plan=blind.plan(input);
    assert.equal(plan.requests.length,432);
    assert.deepEqual(plan,blind.plan({...input,papers:papers.map(p=>({...p,score:9,reason:'旧分'})).reverse()}));
    const scores=Object.fromEntries(rubric.dimensionDisplayOrder.map(d=>[d,6]));
    const judgments=plan.key.map(k=>({...k,type:'方法研究',scores,evidence:['L1'],reviewers:['J1','J2'],agree:true,
        claims:2,errors:k.arm==='draft'?1:0,cost:1}));
    const report=blind.evaluate({...input,judgments});
    assert.equal(report.cost,432);
    assert.equal(report.pairs.length,7);
    assert.equal(report.pairs[1].metrics.error.n,24);
    assert.equal(report.pairs[1].metrics.error.estimate,0.5);
    assert.throws(()=>blind.evaluate({...input,judgments:judgments.slice(1)}));
    papers[0].draft='总分';
    assert.throws(()=>blind.plan(input),/旧评分/);
});
const pair=(paperA,paperB,reverse='B')=>({paperA,paperB,forward:{winner:'A'},reverse:{winner:reverse}});
test('按不同对手和有效换位计数，保留原校准摘要，逐次删除复算',()=>{
    const rows=['a','b','c','d'].map(paperId=>({paperId,rawScore:7.4}));
    const log=[pair('a','b'),pair('a','b'),pair('a','c','A')];
    const result=bt.calibrateBatchScores(rows,log,{coverage:true,leaveOneOut:true});
    assert.equal(result.calibrationSha256,bt.calibrateBatchScores(rows,log).calibrationSha256);
    assert.equal(result.coverage.components,2);
    assert.equal(result.coverage.leftOutFits,3);
    assert.equal(result.coverage.reversed,1);
    assert.ok(result.coverage.papers.every(p=>!p.eligible&&p.suggestedScore===7.4));
    assert.throws(()=>holdoutAgreement(result,[{paperA:'b',paperB:'a',winner:'B'}]));
    assert.equal(holdoutAgreement(result,[{paperA:'b',paperB:'c',winner:'tie'}]).rawMatches,1);
    const singleton=bt.calibrateBatchScores(rows,[pair('a','b')],{coverage:true,leaveOneOut:true});
    assert.equal(singleton.coverage.papers.find(p=>p.paperId==='d').opponents,0);
});
function version(id,score,overrides={}) {
    const common={source:{status:'unavailable',url:null},citation:null};
    const identity=id==='conf'?createIdentity({...common,kind:'conference',conference:{slug:'interspeech',year:2026},
        externalId:{scheme:'conference-paper-id',value:'he26g'},arxivId:null,
        canonicalId:'conference:interspeech:2026:conference-paper-id:he26g'}):
        createIdentity({...common,kind:'arxiv',canonicalId:'arxiv:'+id,arxivId:id,conference:null,externalId:null});
    return {identity,version:'v1',recordSha256:sha256(id),observedAt:'2026-12-01',tags:['task.a'],score,...overrides};
}
test('同一研究不借用另一版分数或标签，盲评保留空查询',()=>{
    const link={confirmed:true,evidenceSha256:hash};
    const versions=[version('2610.04180',6.5,{link,authorCode:'verified-files',tags:['task.a','method.x']}),
        version('conf',8.2,{link}),version('2610.04181',8.1,{authorCode:'placeholder'})];
    const queries=[{id:'q1',tags:['task.a'],minScore:8,task:'code'},
        {id:'q2',tags:['task.a','method.x'],minScore:8,task:'method'}];
    const input={versions,queries,asOf:'2026-12-13T00:00:00Z',seed:'a'};
    const plan=rec.evaluate(input);
    assert.equal(plan.blind.length,2);
    assert.ok(plan.blind.some(r=>r.source.startsWith('conference:')));
    assert.ok(plan.key[0].lists.evidence.every(x=>!x.supported));
    assert.equal(plan.key[1].lists.original.length,0);
    const judgments=plan.blind.map(x=>({...x,votes:[true,true],reviewers:['J1','J2'],falsePromise:false}));
    const r=rec.evaluate({...input,judgments});
    assert.equal(r.pilotEligible,false);
    assert.equal(r.byTask[2].summary.evidence.emptyRate,1);
    assert.throws(()=>rec.evaluate({...input,judgments:judgments.slice(1)}));
});

function blindFixture() {
    const papers=Object.keys(rubric.documentTypes).filter(t=>t!=='理论研究').flatMap(type=>
        [0,1,2,3].map(i=>({id:type+i,type,reviewed:i%2===1,source:'原文',sourceSha256:hash,neutral:'复述',draft:'判断'})));
    return {papers,seed:'test',budget:96000,model:'offline'};
}
test('原文材料中的旧评分字段不能借有效摘要进入三组请求',()=>{
    const input=blindFixture();
    const p=input.papers[0];
    p.source='95% confidence interval, 9/10 trials';
    p.sourceSha256=sha256(p.source);
    assert.equal(blind.plan(input).requests.length,432);
    p.source+='\n"rank_bucket": "前25%"';
    p.sourceSha256=sha256(p.source);
    assert.throws(()=>blind.plan(input),/旧评分/);
});

function recommendationFixture() {
    return {versions:[version('2610.04180',8)],queries:[{id:'q',task:'code',tags:['task.a'],minScore:7}],
        asOf:'2026-12-13T00:00:00+08:00',seed:'a'};
}
test('推荐截点和观察时刻不随本机时区改变，拒绝无效日期',()=>{
    const input=recommendationFixture();
    for (const asOf of ['2026-12-13T00:00:00','2026-02-30T00:00:00Z','2026-12-13']) {
        assert.throws(()=>rec.evaluate({...input,asOf}),/截点/);
    }
    for (const observedAt of ['2026-12-12T14:00:00','2026-12-12T16:00:00.001Z','2026-02-30']) {
        input.versions[0].observedAt=observedAt;
        assert.throws(()=>rec.evaluate(input),/日期/);
    }
    input.versions[0].observedAt='2026-12-12T16:00:00Z';
    assert.equal(rec.evaluate(input).blind.length,1);
});
for (const [name,fixture,run,keys] of [
    ['评分',blindFixture,blind.evaluate,plan=>plan.key],
    ['推荐',recommendationFixture,rec.evaluate,plan=>plan.blind]
]) test(name+'拒绝重复、空白评审和无效裁定编号',()=>{
    const input=fixture();
    const scores=Object.fromEntries(rubric.dimensionDisplayOrder.map(d=>[d,6]));
    const judgments=keys(run(input)).map(k=>({...k,reviewers:['J1','J2'],votes:[true,false],verdict:true,
        falsePromise:false,agree:false,arbiter:'J3',type:'方法研究',scores,evidence:['L1'],claims:1,errors:0,cost:0}));
    assert.equal(run({...input,judgments}).mode,'analysis');
    for (const patch of [{reviewers:['J1',' J1']},{reviewers:[' ','J2']},{arbiter:'J2 '},{arbiter:{}},{arbiter:' '}]) {
        assert.throws(()=>run({...input,judgments:[{...judgments[0],...patch},...judgments.slice(1)]}),/双人|两人|第三人/);
    }
});

test('同一身份的不同版本只占一席，关联凭证不转移版本证据',()=>{
    const input=recommendationFixture();
    const link={confirmed:true,evidenceSha256:hash};
    input.versions.push(version('2610.04180',7.5,{version:'v2',recordSha256:sha256('v2'),link,
        authorCode:'verified-files',restricted:false}),version('conf',6.5,{link}));
    const {original,evidence}=rec.evaluate(input).key[0].lists;
    assert.deepEqual(original.map(x=>x.supported),[false]);
    assert.deepEqual(evidence.map(x=>x.supported),[true]);
    assert.equal(original[0].group,evidence[0].group);
    assert.notEqual(original[0].versionKey,evidence[0].versionKey);
    input.versions.push(version('2610.04180',8.5,{version:'v3',link:{confirmed:true,evidenceSha256:sha256('冲突')}}));
    assert.throws(()=>rec.evaluate(input),/关联凭证冲突/);
});
