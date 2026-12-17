'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const api = require('../scripts/lib/historical-review-recovery');
const guard = require('../scripts/lib/historical-review-obligation');
const { stableHash } = require('../scripts/lib/historical-direct-rewrite-runner');
const { parse } = require('../scripts/historical-review-recover');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const runId = '12345678-1234-4123-8123-123456789abc';
const paperId = 'arxiv:2611.12345';
const page = { paperId, path:'content/posts/2026-11-20-paper.md', sha256:hash('page') };
const issue = { severity:'error', description:'数值与指定图注不符，需逐项核对。' };
const failure = { unit:'images', kind:'content', fileSha256:hash('file'), attemptSha256:hash('attempt'),
    inputSha256:hash('images'),issues:[{ severity:'warning' },issue,{...issue,description:'有两处错误。'}] };
const rejected = { ...page,pagePass:null,failed:[failure],missing:[] };
const report = api.coverage({files:[page]},{rows:[rejected]});
const routing = report.issues.map(({key})=>({key,action:'reader'}));
const source = { sourceSnapshotSha256:hash('source') };
const recovery = { fileSha256:hash('recovery'),recordSha256:hash('record') };
const entry = { paperId,runId,source,attempts:3,status:'staged',latestError:null,
    analysis:{ ...source,recovery,analysisFileSha256:hash('parent'),analysisRecordSha256:recovery.recordSha256 },
    staging:{analysisArtifact:{analysisRecordSha256:recovery.recordSha256},pageStaging:{manifestSha256:hash('manifest')}} };
function fixture(t) {
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'history-recovery-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    fs.mkdirSync(path.join(root,runId));
    return root;
}
test('恢复命令不允许跳过原批次、重复输入或直接提交任意正文',()=>{
    const args=['inspect','--publication-id',runId,'--generation','1','--registry-file','/registry','--plan','/plan'];
    assert.equal(parse(args).generation,1);
    assert.throws(()=>parse(['apply',...args.slice(1)]));
    assert.throws(()=>parse([...args,'--feedback','arbitrary']));
    assert.throws(()=>parse([...args.slice(0,-2),'--registry-file','/duplicate']));
    assert.throws(()=>parse([...args.slice(0,-1),'relative']));
});
test('有真实图片拒稿时无需额外页级通过或模型调用记录，错误编号保留原数组下标',()=>{
    assert.equal(report.passed,0);
    assert.equal(report.missing,0);
    assert.deepEqual(report.issues.map(i=>i.key),[1,2].map(i=>failure.attemptSha256+':'+i));
    const assigned=api.assign(report,[routing[0],{...routing[1],action:'geometry'}]);
    assert.equal(assigned.targets[0].action,'reader');
    assert.equal(assigned.deferred[0].action,'geometry');
    assert.equal(api.assign(report,[routing[0],{...routing[1],action:'upstream'}]).targets[0].action,'upstream');
});
test('待处理单元、未完成整批、重复、额外或虚构错误一律阻断',()=>{
    const partial=api.coverage({files:[page]},{rows:[{...rejected,missing:[['text',1,hash('t')]]}]});
    assert.equal(partial.missing,1);
    assert.throws(()=>api.assign(partial,routing));
    assert.throws(()=>api.coverage({files:[page]},{rows:[]}));
    assert.throws(()=>api.coverage({files:[page]},{rows:[{...rejected,pagePass:'inconsistent'}]}));
    for (const routes of [[routing[0]],[...routing,routing[0]],[routing[0],routing[0]],
        [routing[0],{...routing[1],key:'new'}],[routing[0],{...routing[1],description:'outside'}]]) {
        assert.throws(()=>api.assign(report,routes));
    }
});
test('汇总、瞬时错误和文本拒稿不能伪装成单篇几何修正',()=>{
    for (const [changes,action] of [[{path:'content/posts/2026-11-20.md'},'aggregate'],
        [{kind:'transient'},'retry-review'],[{unit:'text'},'reader']]) {
        const sample={...report,issues:report.issues.map(i=>({...i,...changes}))};
        const decide=action=>routing.map(r=>({...r,action}));
        assert.throws(()=>api.assign(sample,decide('geometry')));
        assert.doesNotThrow(()=>api.assign(sample,decide(action)));
    }
});
test('完整清单绑定父稿、来源、原签恢复记录、历史次数和批次摘要',()=>{
    const header={requestFileSha256:hash('request')};
    const view={report,header,entries:new Map([[paperId,entry]])};
    const request={header,routes:routing};
    const manifest=api.makeManifest(view,request);
    assert.equal(manifest.targets[0].parent.attempts,3);
    assert.equal(manifest.targets[0].parent.parentEntrySha256,stableHash(entry));
    assert.throws(()=>api.makeManifest(view,{...request,header:{}}));
    assert.throws(()=>api.makeManifest(view,{...request,comments:'new'}));
    assert.doesNotThrow(()=>api.parentIdentity({...entry,analysisRecovery:recovery}));
    for (const update of [{latestFailure:{}},{latestError:'failed'},{analysisRecovery:{}},{source:{}},{status:'failed'}]) {
        assert.throws(()=>api.parentIdentity({...entry,...update}));
    }
});
test('已签 Reader 修订必须绑定父稿、计划、反馈和全文，保留科学结论及评分签名',()=>{
    const target=api.assign(report,routing).targets[0];
    const parent={directPaperId:paperId,arxivId:'2611.12345',sourceSha256:hash('src'),analysis:'before',
        freshRewriteProvenance:{runId},apiReaderArticleSha256:hash('old'),apiReaderPlanSha256:hash('plan'),
        analysisManifest:{stages:{scoringAudit:{identity:'original'}}}};
    const article={reviewFeedbackSha256:hash(api.guidance(target).feedback),
        revisionSeedArticleSha256:parent.apiReaderArticleSha256,revisionSeedSourceSha256:parent.sourceSha256,
        revisionSeedPlanSha256:parent.apiReaderPlanSha256};
    const next={...parent,apiReaderArticleSha256:hash('new'),
        analysisManifest:{stages:{...parent.analysisManifest.stages,apiReaderArticle:article}}};
    assert.doesNotThrow(()=>api.validateChild(parent,next,target));
    for (const update of [{analysis:'changed'},{sourceSha256:hash('bad')},{analysisFactReviewObligation:null},
        {latestAnalysisAttemptError:'bad'},{apiReaderArticleSha256:parent.apiReaderArticleSha256},
        {analysisManifest:{stages:{apiReaderArticle:article}}}]) assert.throws(()=>api.validateChild(parent,{...next,...update},target));
    for (const key of Object.keys(article)) {
        const changed=structuredClone(next);
        changed.analysisManifest.stages.apiReaderArticle[key]=hash('bad');
        assert.throws(()=>api.validateChild(parent,changed,target));
    }
    assert.throws(()=>api.validateChild(parent,next,{...target,action:'upstream'}));
    assert.doesNotThrow(()=>api.validateChild(parent,{...next,analysis:'new'},{...target,action:'upstream'}));
});
test('义务和最新失败阻断旧稿，锁内采纳后仅允许精确的新 SHA',t=>{
    const root=fixture(t), file=guard.filename(root,runId);
    const pending={sourceRunIdentitySha256:hash('scope'),dispatchId:crypto.randomUUID(),contract:'historical-direct-review-obligation-v1',paperId,runId,status:'pending',generation:1,
        ...source,parentFileSha256:hash('old'),manifestSha256:hash('manifest'),priorBudgetFileSha256:hash('budget')};
    const serialize=v=>Buffer.from(JSON.stringify({...v,stateSha256:stableHash(v)}));
    const first=serialize({...pending,analysisFactReviewObligation:hash('task')});
    api.replaceCAS(file,null,first);
    assert.equal(guard.marker(root,runId).sha,hash(first));
    const check=()=>guard.requireCurrent(root,runId,paperId,hash('new'));
    assert.throws(check);
    assert.throws(()=>guard.rejectOpenPaper({analysisFactReviewObligation:null}));
    assert.throws(()=>guard.rejectOpenPaper({latestAnalysisAttemptError:'failed'}));
    const accepted={...pending,status:'accepted',acceptedFileSha256:hash('new'),acceptedEntrySha256:hash('entry'),receiptSha256:hash('receipt')};
    const second=serialize({...accepted,latestFailure:{error:'failed'}});
    api.replaceCAS(file,hash(first),second);
    assert.throws(check);
    const last=serialize(accepted);
    api.replaceCAS(file,hash(second),last);
    api.replaceCAS(file,hash(second),last);
    assert.throws(check); // 没有原始采纳和费用凭证的文件不能单独放行。
    assert.throws(()=>guard.requireCurrent(root,runId,paperId,hash('old')));
    assert.throws(()=>guard.requireCurrent(root,runId,'arxiv:2611.00000',hash('new')));
    assert.throws(()=>api.replaceCAS(file,hash(first),second));
    assert.deepEqual(fs.readFileSync(file),last);
    fs.writeFileSync(file,JSON.stringify({...JSON.parse(last),generation:2}));
    assert.throws(check);
});
test('原收费账必须有成对终态、真实采纳和匹配签发的 Reader 轨迹',t=>{
    const { prove,receipt }=require('../scripts/lib/historical-review-usage');
    const { usageEventHeader }=require('../scripts/lib/llm-usage');
    const root=fixture(t);
    const dispatch={runId,paperId,action:'reader',createdAt:'2026-12-01T00:00:00.000Z'};
    const at='2026-12-01T00:01:00.000Z';
    const common={...usageEventHeader(),runId,paperId:'2611.12345',at,runtime:'node',workflow:'history'};
    function pair(stage) {
        const body={...common,stage,eventId:crypto.randomUUID(),inputSha256:hash('request')};
        return [{...body,kind:'request_started',outcome:'result_unknown'},
            {...body,kind:'request',outcome:'completed',outputTextSha256:hash('response')}];
    }
    const [start,end]=pair('apiReaderRepair');
    const disposition={...common,stage:start.stage,kind:'disposition',eventId:crypto.randomUUID(),
        requestEventId:end.eventId,disposition:'accepted',outputTextSha256:end.outputTextSha256};
    const events=[start,end,disposition];
    const trace={kind:'response',outputTextSha256:end.outputTextSha256,
        disposition:'accepted',stage:end.stage,eventId:end.eventId};
    const analysis={apiReaderPlanSha256:hash('plan'),apiReaderArticleSha256:hash('article'),analysisManifest:{stages:{primaryAnalysis:{updatedAt:at},
        scoringAudit:{updatedAt:at},apiReaderArticle:{candidateTrace:{planSha256:hash('plan'),articleSha256:hash('article'),events:[trace]}}}}};
    for(const event of events) fs.writeFileSync(path.join(root,crypto.randomUUID()+'.json'),JSON.stringify(event));
    assert.equal(receipt(root,dispatch,analysis).refs.length,3);
    for(const bad of [[],[start],[start,end],[end,disposition],[...events,end],[...events,...pair('scoringAudit')],
        [start,{...end,inputSha256:hash('changed')},disposition],
        [start,end,{...disposition,disposition:'rejected'}]]) {
        assert.throws(()=>prove(bad,dispatch,analysis));
    }
    for(const changed of [{runId:crypto.randomUUID()},{paperId:'arxiv:2611.77777'},{action:'upstream'},
        {createdAt:'2026-12-02T00:00:00.000Z'}]) assert.throws(()=>prove(events,{...dispatch,...changed},analysis));
    const upstream=[...events,...pair('scoringAudit'),...pair('primaryAnalysis')];
    assert.equal(prove(upstream,{...dispatch,action:'upstream'},analysis).starts,3);
    assert.throws(()=>prove([...events,...pair('apiReaderArticle')],dispatch,analysis));
    assert.throws(()=>prove(events,dispatch,{...analysis,apiReaderPlanSha256:hash('wrong')}));
    assert.throws(()=>prove([start,{...end,at:dispatch.createdAt},disposition],dispatch,analysis));
    assert.throws(()=>prove([start,end,{...disposition,at:'2099-12-01T00:00:00Z'}],dispatch,analysis));
    const wrong=structuredClone(analysis);
    wrong.analysisManifest.stages.apiReaderArticle.candidateTrace.events[0].eventId=crypto.randomUUID();
    assert.throws(()=>prove(events,dispatch,wrong));
    const [repairStart,repairEnd]=pair('apiReaderArticle');
    const rejectedDisp={...common,stage:repairStart.stage,kind:'disposition',eventId:crypto.randomUUID(),
        requestEventId:repairEnd.eventId,disposition:'rejected',outputTextSha256:repairEnd.outputTextSha256};
    const rejectedTrace={kind:'response',outputTextSha256:repairEnd.outputTextSha256,
        disposition:'rejected',stage:repairEnd.stage,eventId:repairEnd.eventId};
    const normalized=structuredClone(analysis);
    normalized.analysisManifest.stages.apiReaderArticle.candidateTrace.events=[
        rejectedTrace,{kind:'normalization',beforeDraftSha256:hash('before'),afterDraftSha256:hash('after')}];
    assert.equal(prove([repairStart,repairEnd,rejectedDisp],dispatch,normalized).starts,1);
    const unresolved=structuredClone(normalized);
    unresolved.analysisManifest.stages.apiReaderArticle.candidateTrace.events=[rejectedTrace];
    assert.throws(()=>prove([repairStart,repairEnd,rejectedDisp],dispatch,unresolved));
    const [priorStart,priorEnd]=pair('apiReaderArticle');
    const priorDisp={...common,stage:priorStart.stage,kind:'disposition',eventId:crypto.randomUUID(),
        requestEventId:priorEnd.eventId,disposition:'accepted',outputTextSha256:priorEnd.outputTextSha256};
    assert.equal(prove([priorStart,priorEnd,priorDisp,repairStart,repairEnd,rejectedDisp],dispatch,normalized).starts,2);
    assert.throws(()=>prove([priorStart,priorEnd,repairStart,repairEnd,rejectedDisp],dispatch,normalized));
});
test('批量恢复须指定完整清单与整数并发，禁止额外限定未登记 ID',()=>{
    const args=['batch','--publication-id',runId,'--generation','1','--registry-file','/snapshot','--plan','/plan',
        '--routing','/routing','--manifest','/manifest','--concurrency'];
    assert.equal(parse([...args,'3']).concurrency,3);
    for (const n of ['0','9','2.5','-1','']) assert.throws(()=>parse([...args,n]));
    assert.throws(()=>parse([...args,'2','--paper-id',paperId]));
});


test('Reader 定向修订允许仅更新写作计划且保留文章时通过子稿绑定校验', () => {
    const target = { paperId, action: 'reader', issues: [issue] };
    const feedback = api.guidance(target).feedback;
    const stageBase = {
        reviewFeedbackSha256: hash(feedback),
        revisionSeedArticleSha256: hash('parent-article'),
        revisionSeedPlanSha256: hash('parent-plan'),
        revisionSeedSourceSha256: hash('source-text')
    };
    const parent = {
        directPaperId: paperId, arxivId: '2611.12345', sourceSha256: hash('source-text'),
        freshRewriteProvenance: { runId }, analysis: 'same', parsed: { hasCode: '是' },
        analysisStageCheckpoints: {}, apiReaderResources: { id: 'r' }, apiReaderAuthors: ['A'],
        analysisSource: 'html', scoringRubricVersion: 'v1', structuredArtifactsSha256: hash('artifacts'),
        apiReaderArticleSha256: hash('parent-article'), apiReaderPlanSha256: hash('parent-plan'),
        analysisManifest: { stages: { primaryAnalysis: { updatedAt: '2026-01-01T00:00:00.000Z' },
            apiReaderArticle: stageBase } }
    };
    const changedPlan = { ...parent, apiReaderPlanSha256: hash('new-plan'),
        analysisManifest: { stages: { ...parent.analysisManifest.stages,
            apiReaderArticle: { ...stageBase } } } };
    api.validateChild(parent, changedPlan, target);
    assert.throws(() => api.validateChild(parent, { ...parent,
        analysisManifest: { stages: { ...parent.analysisManifest.stages, apiReaderArticle: { ...stageBase } } } }, target),
    /Reader 未绑定原反馈与签发父稿/);
});

test('失败义务重路由严格校验条件、保留旧账并以 CAS 写新义务', t => {
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'history-reroute-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    fs.mkdirSync(path.join(root,runId),{recursive:true});
    const oldManifest=hash('old-manifest'), newManifest=hash('new-manifest');
    const oldDispatchId=crypto.randomUUID(), newDispatchId=crypto.randomUUID();
    const startedAt='2026-12-01T00:00:00.000Z';
    const oldObligation=hash('old-target');
    const parent={paperId,runId,attempts:1,source:{sourceRunIdentitySha256:hash('scope'),sourceSnapshotSha256:hash('source-snap')},
        analysis:{directory:path.join(root,'canonical'),analysisFileSha256:hash('parent-file')}};
    const item={paperId,runId};
    const oldTx=path.join(parent.analysis.directory,'review-corrections',oldManifest);
    fs.mkdirSync(oldTx,{recursive:true});
    const dispatch={runId:oldDispatchId,createdAt:startedAt,manifestSha256:oldManifest,paperId,
        action:'reader',parentEntrySha256:hash('old-parent-entry'),targetSha256:oldObligation};
    const dispatchBytes=Buffer.from(JSON.stringify(dispatch));
    fs.writeFileSync(path.join(oldTx,'dispatch.json'),dispatchBytes);
    const markerFile=guard.filename(root,runId);
    const pendingValue={contract:'historical-direct-review-obligation-v1',status:'pending',paperId,runId,
        generation:1,manifestSha256:oldManifest,dispatchId:oldDispatchId,startedAt,
        parentFileSha256:parent.analysis.analysisFileSha256,sourceRunIdentitySha256:parent.source.sourceRunIdentitySha256,
        sourceSnapshotSha256:parent.source.sourceSnapshotSha256,priorBudgetFileSha256:hash('budget'),
        analysisFactReviewObligation:oldObligation,latestFailure:{time:startedAt,error:'Reader 失败'}};
    const markerBytes=Buffer.from(JSON.stringify({...pendingValue,stateSha256:stableHash(pendingValue)}));
    fs.writeFileSync(markerFile,markerBytes);
    const previous={value:JSON.parse(markerBytes),sha:hash(markerBytes)};
    const upstream={...api.assign(report,routing).targets[0],action:'upstream'};
    const make=()=>({previous:structuredClone(previous),target:structuredClone(upstream),manifest:{manifestSha256:newManifest},
        parent:structuredClone(parent),item:structuredClone(item),oldDispatch:structuredClone(dispatch)});
    const c=make();
    const reroute=api.failedRerouteCheck(c.previous,c.target,c.manifest,c.parent,c.item,root);
    assert.equal(reroute.oldTransaction,oldTx);
    assert.throws(()=>api.failedRerouteCheck(c.previous,{...c.target,action:'reader'},c.manifest,c.parent,c.item,root));
    assert.equal(api.failedRerouteCheck(c.previous,c.target,{manifestSha256:oldManifest},c.parent,c.item,root),null);
    const invalidBase=()=>{const x=make();return [x.previous,x.target,x.manifest,x.parent,x.item,root];};
    for(const mutate of [
        ([p]) => { p.value.paperId='arxiv:2612.99999'; },
        ([p]) => { p.value.runId='12345678-1234-4123-8123-000000000000'; },
        ([p]) => { p.value.parentFileSha256=hash('other'); },
        ([p]) => { p.value.sourceRunIdentitySha256=hash('other'); },
        ([p]) => { p.value.sourceSnapshotSha256=hash('other'); },
        ([p]) => { delete p.value.latestFailure; },
        ([p]) => { p.value.latestFailure={time:startedAt}; },
        ([p]) => { fs.writeFileSync(path.join(oldTx,'ready.json'),'{}'); }
    ]) {
        const args=invalidBase(); mutate(args);
        assert.throws(()=>api.failedRerouteCheck(args[0],args[1],args[2],args[3],args[4],args[5]));
        fs.rmSync(path.join(oldTx,'ready.json'),{force:true});
    }
    const same=make(); same.oldDispatch.action='upstream';
    fs.writeFileSync(path.join(oldTx,'dispatch.json'),Buffer.from(JSON.stringify(same.oldDispatch)));
    assert.throws(()=>api.failedRerouteCheck(same.previous,same.target,same.manifest,same.parent,same.item,root));
    fs.writeFileSync(path.join(oldTx,'dispatch.json'),dispatchBytes);
    const newTx=path.join(parent.analysis.directory,'review-corrections',newManifest);
    fs.mkdirSync(newTx,{recursive:true});
    const record=api.archiveFailedReroute({marker:markerFile,previous:c.previous,reroute,transaction:newTx,
        target:c.target,manifest:c.manifest,parent:c.parent,item:c.item});
    assert.equal(record.oldManifestSha256,oldManifest);
    assert.equal(record.newManifestSha256,newManifest);
    assert.equal(record.oldAction,'reader');
    assert.equal(record.newAction,'upstream');
    assert.equal(record.oldMarkerSha256,previous.sha);
    assert.deepEqual(fs.readFileSync(path.join(oldTx,'abandoned-marker-'+oldDispatchId+'.json')),markerBytes);
    assert.deepEqual(fs.readFileSync(path.join(newTx,'reroute.json')),Buffer.from(JSON.stringify(record,null,2)+'\n'));
    assert.deepEqual(fs.readFileSync(path.join(oldTx,'dispatch.json')),dispatchBytes);
    assert.doesNotThrow(()=>api.archiveFailedReroute({marker:markerFile,previous:c.previous,reroute,transaction:newTx,
        target:c.target,manifest:c.manifest,parent:c.parent,item:c.item}));
    const changed={...c.target,action:'reader'};
    assert.throws(()=>api.archiveFailedReroute({marker:markerFile,previous:c.previous,reroute,transaction:newTx,
        target:changed,manifest:c.manifest,parent:c.parent,item:c.item}));
    const nextValue={...pendingValue,manifestSha256:newManifest,dispatchId:newDispatchId,generation:2};
    const nextBytes=Buffer.from(JSON.stringify({...nextValue,stateSha256:stableHash(nextValue)}));
    api.replaceCAS(markerFile,previous.sha,nextBytes);
    assert.equal(guard.marker(root,runId).value.manifestSha256,newManifest);
    assert.doesNotThrow(()=>api.replaceCAS(markerFile,previous.sha,nextBytes));
    const conflictingValue={...nextValue,latestFailure:{time:startedAt,error:'different'}};
    const conflictingBytes=Buffer.from(JSON.stringify({...conflictingValue,stateSha256:stableHash(conflictingValue)}));
    assert.throws(()=>api.replaceCAS(markerFile,previous.sha,conflictingBytes));
    assert.equal(fs.readFileSync(path.join(oldTx,'dispatch.json')).equals(dispatchBytes),true);
});
