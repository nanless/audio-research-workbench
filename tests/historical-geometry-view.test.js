'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const cli = require('../scripts/historical-direct-publication');
const view = require('../scripts/lib/historical-geometry-view');
const h = data => crypto.createHash('sha256').update(data).digest('hex');
const id = '00000000-0000-4000-9000-000000000000';
const args = ['plan','--dry-run','--publication-id',id,'--plan-file','/a.json','--registry-file','/b.json',
    '--projection-file','/c.json','--waive-visuals'];
const flags = ['--geometry-manifest','/d.json','--geometry-registry','/e.json'];
test('历史原页仅 plan/generate 可显式同时传递原清单与登记快照', () => {
    for (const action of ['plan','generate']) {
        const x = cli.parseArgs([action,...args.slice(1),...flags]);
        assert.equal(x.geometryManifest, '/d.json');
        assert.equal(x.geometryRegistry, '/e.json');
    }
    for (const f of [flags.slice(0,2),flags.slice(-2),[...flags.slice(0,-1),'rel.json']])
        assert.throws(() => cli.parseArgs([...args,...f]));
    for (const action of ['review','publish'])
        assert.throws(() => cli.parseArgs([action,'--apply','--publication-id',id,...flags]));
});
test('仅完整内容拒稿且单一图片错误才可派生，混合项保留', () => {
    const a = { unit:'images',kind:'content',key:h('a')+':0',paperId:'arxiv:2611.10000',path:'content/posts/a.md' };
    const b = { ...a,key:h('b')+':1',paperId:'arxiv:2611.10001',path:'content/posts/b.md' };
    const c = { ...b,key:h('c')+':0', unit:'text' };
    const manifest = { deferred:[a,b].map(i=>({ action:'geometry',key:i.key })) };
    const select = (issues,missing=0) => view.selected({report:{issues,missing}},manifest);
    assert.deepEqual(select([a,b,c]),{pure:[a],pending:[b.key]});
    assert.throws(()=>select([a,b],1));
    assert.throws(()=>select([a]));
    for (const change of [{kind:'transient'},{unit:'text'},{paperId:null},{path:'content/posts/2026-01-01.md'}])
        assert.throws(()=>select([{...a,...change},b]));
});
test('双暂存允许渲染器更新，来源、分析、页、资产与有效签发字段不能漂移', () => {
    const prior = {paperId:'arxiv:2611.20000',runId:id,analysis:{analysisFileSha256:h('a')},source:{pdfSha256:h('pdf')},
        staging:{directory:'/staging/r1',stagingBindingSha256:h('binding'),pageStaging:{manifestSha256:h('m1')}}};
    const active = structuredClone(prior);
    active.staging.directory='/staging/r2';active.staging.pageStaging.manifestSha256=h('m2');
    const m1={manifestSha256:h('m1'),rendererImplementationSha256:h('r1'),analysis:prior.analysis,
        stagingBindingSha256:h('binding'),pageSetSha256:h('p'),assetSetSha256:h('g')};
    const m2={...m1,manifestSha256:h('m2'),rendererImplementationSha256:h('r2')};
    const check=(entry,m)=>view.restaging(prior,entry,m1,m,'/staging');
    assert.equal(check(active,m2).priorManifestSha256,h('m1'));
    for (const field of ['source','runId','analysis','paperId'])
        assert.throws(()=>check({...active,[field]:h('invalid')},m2));
    for (const field of ['assetSetSha256','pageSetSha256','stagingBindingSha256','manifestSha256','analysis'])
        assert.throws(()=>check(active,{...m2,[field]:h('invalid')}));
    assert.throws(()=>check({...active,staging:{...active.staging,directory:'/outside'}},m2));
});
test('拒绝剥离展示证明或放入未知目标', () => {
    assert.throws(()=>view.recheck({authorityProof:{},files:[{source:{geometryTargetSha256:h('x')}}]}));
    assert.throws(()=>view.project([],[]));
});
test('拒稿模型响应必须属于本图、本篇及同一次已完成的历史图审付费事件', () => {
    const event = { eventId:id, logicalRequestId:crypto.randomUUID(), transportAttempt:1, inputSha256:h('input'),
        outputTextSha256:h('output'), outcome:'completed',stage:'publish.figure' };
    const unit = { passed:false, evidence:{pagePosition:1}, decisionEventId:id, events:[event] };
    const body = { ...require('../scripts/lib/llm-usage-format').usageEventHeader(),
        ...event, workflow:'history',runtime:'python',paperId:'2612.01638' };
    const start = { ...body, kind:'request_started',outcome:'result_unknown',at:'2026-02-01T00:00:00.000Z' };
    delete start.outputTextSha256;
    const end = { ...body, kind:'request',at:'2026-02-01T00:00:10.000Z' };
    const events = [start,end].map((value,i)=>({value,relativePath:String(i),fileSha256:h(String(i))}));
    const check = (u,ev) => view.decisionProof(u,ev,body.paperId,1,'2026-01-01T00:00:00.000Z');
    assert.equal(check(unit,events).decisionEventId,id);
    for(const invalid of [[],[events[0]],[...events,events[1]]])assert.throws(()=>check(unit,invalid));
    for(const bad of [{decisionEventId:crypto.randomUUID()},{passed:true},{evidence:{pagePosition:2}}])
        assert.throws(()=>check({...unit,...bad},events));
    for(const field of ['runtime','workflow','paperId','eventId','logicalRequestId','transportAttempt','stage',
        'inputSha256','outputTextSha256','outcome','at']) {
        const copy=structuredClone(events);
        copy[1].value[field]='invalid';
        assert.throws(()=>check(unit,copy));
    }
});
