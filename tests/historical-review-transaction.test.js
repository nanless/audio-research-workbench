'use strict';

// 只用临时目录模拟来源、渲染和模型。登记表转换、费用核对、文件采纳和恢复运行真实实现。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const child = require('node:child_process');
const config = require('../scripts/config');
const runner = require('../scripts/lib/historical-direct-rewrite-runner');
const publication = require('../scripts/lib/historical-direct-publication');
const planner = require('../scripts/lib/historical-direct-rewrite-plan');
const guard = require('../scripts/lib/historical-review-obligation');
const codec = require('../scripts/lib/protocol-codec');
const fresh = require('../scripts/lib/fresh-arxiv-rewrite-source');
const freshContext = require('../scripts/lib/fresh-analysis-context');
const directContext = require('../scripts/lib/direct-rewrite-analysis-context');
const usage = require('../scripts/lib/llm-usage');
const engine = require('../scripts/analysis-engine');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const stable = runner.stableHash;
function save(file,bytes) {
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,bytes);
    return sha(bytes);
}
function saveJSON(file,value) { return save(file,JSON.stringify(value)); }
function load(file) { return JSON.parse(fs.readFileSync(file)); }
function canonical(value) {
    return Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
}
function fixture(t,count=1) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'history-correction-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const files={};
    for (const k of ['historicalDirectPublicationDir','historicalDirectRewritePlanDir','historicalDirectRewriteExecutionDir',
        'historicalDirectRewriteRegistryDir','historicalDirectRewriteStagingDir','historicalArxivPublicationMetadataDir',
        'freshArxivFetchedSourcesDir','llmUsageDir']) {
        files[k]=path.join(root,k);
        fs.mkdirSync(files[k]);
    }
    const priorFiles=config.FILES;
    config.FILES=files;
    t.after(()=>{config.FILES=priorFiles;});
    const runId=crypto.randomUUID(),publicationId=crypto.randomUUID(),arxivId='2601.12345',paperId='arxiv:'+arxivId;
    const item={paperId,runId,route:{kind:'arxiv-fresh-fetch',arxivId},projectionSha256:sha('projection')};
    const work={queue:[item],planSha256:sha('plan')};
    const source={generation:1,sourceSnapshotSha256:sha('source'),sourceRunIdentitySha256:sha('scope'),
        sourceManifestSha256:sha('sealed'),textSha256:sha('fulltext'),structuredArtifactsSha256:sha('artifacts')};
    const directory=path.join(files.historicalDirectRewriteExecutionDir,runId,source.sourceRunIdentitySha256);
    const parent={directPaperId:paperId,arxivId,sourceSha256:source.textSha256,analysis:'parent',freshRewriteProvenance:{runId}};
    const original=path.join(directory,'analysis.json');
    const analysisFileSha256=saveJSON(original,parent);
    fs.mkdirSync(path.join(directory,'reader-attempts'));
    const recovery=runner.writeAnalysisRecovery({executionDirectory:directory,item,sourceDescriptor:source,record:parent,updatedAt:now()});
    const rel='content/posts/2026-01-01-paper.md';
    const stagedDir=path.join(files.historicalDirectRewriteStagingDir,'parent');
    const page={paperId,path:rel,sha256:save(path.join(stagedDir,'pages',rel),'rejected')};
    const staging={directory:stagedDir,analysisArtifact:{analysisRecordSha256:stable(parent)},stagingBindingSha256:sha('bound'),
        pageStaging:{manifestSha256:sha('page-set')}};
    const initial=runner.initialRegistry(work,now());
    const entry={...initial.entries[0],status:'staged',attempts:4,source,staging,analysis:{
        directory,analysisFileSha256,analysisRecordSha256:stable(parent),recovery,sourceSnapshotSha256:source.sourceSnapshotSha256}};
    const {registrySha256:unused,...body}=initial;
    body.entries=[entry];
    const registry={...body,registrySha256:stable(body)};
    const file=runner.registryPath(files.historicalDirectRewriteRegistryDir,work,1);
    const registryFile=path.join(root,'snapshot.json'),planFile=path.join(files.historicalDirectRewritePlanDir,'work.json');
    saveJSON(file,registry);
    const producer={paperId,runId,manifestSha256:staging.pageStaging.manifestSha256};
    const proof={registry:{fileSha256:saveJSON(registryFile,registry),registrySha256:registry.registrySha256},
        plan:{fileSha256:saveJSON(planFile,work),planSha256:work.planSha256},
        stages:[{...producer,stagingBindingSha256:staging.stagingBindingSha256}]};
    const dir=path.join(files.historicalDirectPublicationDir,publicationId);
    const plan={authorityProof:proof,files:[{...page,source:{kind:'direct-page-staging'},producers:[producer]}]};
    const generationSha256=sha('generation'),protocolSha256=sha('protocol');
    const family='historical-direct-semantic-review-request';
    const request={...codec.recordHeader(codec.contract(family),family),publicationId,generationSha256,
        bundleRoot:path.join(dir,'generation','bundle'),reviewProtocolFingerprint:sha('fingerprint'),
        files:[page],fileSetSha256:stable([page]),semanticProtocol:{protocolSha256}};
    const requestSha256=saveJSON(path.join(dir,'semantic-review-request.json'),request);
    const failed={unit:'text',index:0,kind:'content',file:'attempt-001.json',attemptSha256:sha('attempt'),
        fileSha256:sha('attempt-bytes'),inputSha256:sha('text'),issues:[{severity:'error',description:'结论需核源'}]};
    const evidence={requestSha256,protocolSha256,rows:[{...page,missing:[],failed:[failed]}]};
    for(let n=1;n<count;n++){
        const id='2601.'+(12345+n),peerId='arxiv:'+id,peerRun=crypto.randomUUID();
        const peer={...item,runId:peerRun,paperId:peerId,route:{...item.route,arxivId:id}};
        work.queue.push(peer);
        const location=path.join(files.historicalDirectRewriteExecutionDir,peerRun,source.sourceRunIdentitySha256);
        const record={...parent,arxivId:id,directPaperId:peerId,freshRewriteProvenance:{runId:peerRun}};
        const priorSHA=saveJSON(path.join(location,'analysis.json'),record);
        fs.mkdirSync(path.join(location,'reader-attempts'));
        const saved=runner.writeAnalysisRecovery({executionDirectory:location,item:peer,sourceDescriptor:source,record,updatedAt:now()});
        const name=rel.replace('paper',id);
        const peerPage={paperId:peerId,path:name,sha256:save(path.join(stagedDir,'pages',name),'rejected')};
        const peerProducer={...producer,paperId:peerId,runId:peerRun};
        proof.stages.push({...peerProducer,stagingBindingSha256:staging.stagingBindingSha256});
        registry.entries.push({...entry,paperId:peerId,runId:peerRun,
            staging:{...staging,analysisArtifact:{analysisRecordSha256:stable(record)}},
            analysis:{...entry.analysis,directory:location,analysisFileSha256:priorSHA,analysisRecordSha256:stable(record),recovery:saved}});
        plan.files.push({...peerPage,source:{kind:'direct-page-staging'},producers:[peerProducer]});
        request.files.push(peerPage);
        evidence.rows.push({...peerPage,missing:[],failed:[{...failed,attemptSha256:sha(peerId)}]});
    }
    registry.registrySha256=stable(body);
    saveJSON(file,registry);
    proof.registry={fileSha256:saveJSON(registryFile,registry),registrySha256:registry.registrySha256};
    proof.plan.fileSha256=saveJSON(planFile,work);
    request.fileSetSha256=stable(request.files);
    evidence.requestSha256=saveJSON(path.join(dir,'semantic-review-request.json'),request);
    const stub=(module,key,fn)=>t.mock.method(module,key,fn);
    stub(publication,'loadPlan',()=>({directory:dir,plan,fileSha256:stable(plan)}));
    stub(publication,'loadGeneration',()=>({fileSha256:sha('generation-file'),manifest:{generationSha256,files:request.files}}));
    stub(planner,'normalizePlan',a=>a);
    stub(publication,'sharedReviewCheckpointDir',()=>root);
    stub(child,'execFileSync',(_command,args)=>{
        assert.ok(args[2].endsWith('historical_review_attempts.py'));
        return Buffer.from(JSON.stringify(evidence));
    });
    const modulePath=require.resolve('../scripts/lib/historical-review-recovery');
    delete require.cache[modulePath];
    const api=require(modulePath);
    t.after(()=>{ delete require.cache[modulePath]; });
    const sourceDetails={text:'fulltext'};
    stub(fresh,'readFreshArxivRewriteSource',()=>source);
    stub(runner,'publicationSourceFor',()=>({authors:['A']}));
    stub(runner,'replayHistoricalReaderPdfSourceForStaging',()=>({sourceDetails,readerPdfSourceHandle:{}}));
    stub(runner,'replayCompletedAnalysisForStaging',({active})=>{
        const analysis=load(path.join(active.analysis.directory,'analysis.json'));
        assert.equal(stable(analysis),active.analysis.analysisRecordSha256);
        return {analysis,sourceDetails,sourceDescriptor:source,readerPdfSourceHandle:{}};
    });
    stub(freshContext,'prepareVerifiedHistoricalBundleAuthorSource',()=>{});
    stub(freshContext,'withVerifiedBundleReaderAuthorSource',(_d,fn)=>fn());
    stub(directContext,'withDirectRewriteAnalysisSource',(_d,fn)=>fn());
    stub(directContext,'getDirectRewriteSource',()=>sourceDetails);
    stub(engine,'withPaperAnalysisLock',async(p,fn)=>{assert.ok(work.queue.some(q=>q.route.arxivId===p.arxivId));return fn();});
    const control={sent:0,stopAfterSave:false,omitResponse:false,peak:0,active:0,unchangedAnalysis:null,badCandidateTrace:null,missingUsageStart:false,badFigure:null,badStorage:false,badPageRender:null,badReady:null};
    const marker=()=>guard.marker(files.historicalDirectRewriteExecutionDir,runId)?.value;
    stub(runner,'defaultAnalyze',async({item,executionDirectory})=>{
        control.sent++;
        const arxivId=item.route.arxivId;
        const parent=load(path.join(executionDirectory,'parent-analysis.json'));
        const state=guard.marker(files.historicalDirectRewriteExecutionDir,item.runId).value;
        control.peak=Math.max(control.peak,++control.active);
        await new Promise(resolve=>setImmediate(resolve));
        control.active--;
        if (arxivId===control.paperFailure) return {error:'local failure'};
        if (arxivId===control.serviceFailure) return {latestAnalysisAttemptErrorScope:'run',latestAnalysisAttemptErrorStatus:401};

        assert.equal(state.status,'pending');
        assert.equal(usage.usageContext().runId,state.dispatchId);
        if(control.omitResponse) throw new Error('interrupted after dispatch');
        const at=now();
        const common={...usage.usageEventHeader(),runtime:'node',workflow:'history',runId:state.dispatchId,at,paperId:arxivId};
        function write(row) { saveJSON(path.join(files.llmUsageDir,crypto.randomUUID()+'.json'),row); }
        function paid(stage){
            const base={...common,stage,eventId:crypto.randomUUID(),inputSha256:sha(stage)};
            if (!(control.missingUsageStart && stage==='primaryAnalysis')) write({...base,kind:'request_started',outcome:'result_unknown'});
            const response={...base,kind:'request',outcome:'completed',outputTextSha256:sha('response'+stage)};
            write(response);
            return response;
        }
        paid('primaryAnalysis');
        paid('scoringAudit');
        const response=paid('apiReaderArticle');
        write({...common,stage:response.stage,eventId:crypto.randomUUID(),kind:'disposition',disposition:'accepted',
            requestEventId:response.eventId,outputTextSha256:response.outputTextSha256});
        const trace={articleSha256:sha('article'),planSha256:sha('plan'),events:[{kind:'response',disposition:'accepted',
            stage:response.stage,eventId:response.eventId,outputTextSha256:response.outputTextSha256}]};
        if (arxivId===control.badCandidateTrace) trace.events[0].disposition='rejected';
        const next={...parent,analysis:'amended',apiReaderArticleSha256:trace.articleSha256,apiReaderPlanSha256:trace.planSha256,
            analysisManifest:{stages:{primaryAnalysis:{updatedAt:at},scoringAudit:{updatedAt:at},apiReaderArticle:{candidateTrace:trace}}}};
        if (arxivId===control.unchangedAnalysis) next.analysis=parent.analysis;
        runner.writeAnalysisRecovery({executionDirectory,item,sourceDescriptor:source,record:next,updatedAt:at});
        if(control.stopAfterSave) throw new Error('interrupted after save');
        return next;
    });
    stub(runner,'stageDirectExecution',({analysis})=>{
        if(analysis.arxivId===control.badFigure) throw new Error('PDF 论文图处理失败：未能从封存 PDF 渲染论文图裁切像素');
        if(analysis.arxivId===control.badPageRender) throw new Error('Command failed: bash scripts/python-runtime.sh scripts/historical-page-render.py --input-file /tmp/packet.json\n固定本地出版重放未完整完成；退出码、超时及输出摘要已保留。');
        if(analysis.arxivId===control.badReady) throw new Error(`${analysis.directPaperId||'arxiv:'+analysis.arxivId} API Reader/provenance is incomplete; refusing staging`);
        if(control.badStorage) throw new Error('写入磁盘失败：模拟保存故障');
        const directory=path.join(files.historicalDirectRewriteStagingDir,'child',analysis.arxivId);
        save(path.join(directory,'pages',request.files.find(f=>f.paperId===analysis.directPaperId).path),'amended');
        return {...staging,directory,analysisArtifact:{analysisRecordSha256:stable(analysis),
            analysisFileSha256:sha(JSON.stringify(canonical(analysis),null,2)+'\n')}};
    });
    const common={generation:1,publicationId,planFile,registryFile};
    const prepare=async()=>{
        const report=await api.recover({...common,mode:'inspect'});
        const routingFile=path.join(root,'routing.json');
        saveJSON(routingFile,{header:report.header,routes:report.issues.map(({key})=>({key,action:'upstream'}))});
        const manifest=await api.recover({...common,mode:'prepare',routingFile});
        const invoke=()=>api.recover({...common,mode:'apply',manifestFile:manifest.file,paperId,routingFile});
        const batch=concurrency=>api.recover({...common,mode:'batch',manifestFile:manifest.file,concurrency,routingFile});
        return {invoke,batch,transaction:path.join(directory,'review-corrections',manifest.manifestSha256)};
    };
    return {prepare,marker,control,original,file,registryFile,parent,evidence,files};
}

test('暂存后复跑不得另发，重放费用必须仍然有效',async t=>{
    const f=fixture(t);
    const {invoke,transaction}=await f.prepare();
    assert.equal((await invoke()).status,'staged');
    assert.equal(f.marker().status,'accepted');
    assert.equal(load(f.file).entries[0].attempts,5);
    assert.deepEqual(load(path.join(transaction,'parent-analysis.json')),f.parent);
    assert.equal(load(f.registryFile).entries[0].attempts,4);
    assert.equal((await invoke()).status,'already-adopted');
    fs.unlinkSync(path.join(f.files.llmUsageDir,fs.readdirSync(f.files.llmUsageDir)[0]));
    await assert.rejects(invoke());
    assert.equal(f.control.sent,1);
});
test('派发后缺响应保留原稿和未结义务',async t=>{
    const f=fixture(t);
    const {invoke}=await f.prepare();
    f.control.omitResponse=true;
    await assert.rejects(invoke(),/interrupted after dispatch/);
    await assert.rejects(invoke());
    assert.equal(f.control.sent,1);
    assert.equal(f.marker().status,'pending');
    assert.deepEqual(load(f.original),f.parent);
});
test('已落盘响应从中断恢复，不需要再次派发',async t=>{
    const f=fixture(t);
    const {invoke}=await f.prepare();
    f.control.stopAfterSave=true;
    await assert.rejects(invoke(),/interrupted after save/);
    assert.equal((await invoke()).status,'staged');
    assert.equal(f.control.sent,1);
});
test('拒稿证据改变或预存外来稿件都不能派发',async t=>{
    const f=fixture(t);
    const {invoke,transaction}=await f.prepare();
    f.evidence.rows[0].missing.push(['text',1,sha('other')]);
    await assert.rejects(invoke());
    f.evidence.rows[0].missing=[];
    saveJSON(path.join(transaction,'analysis-recovery.json'),{});
    await assert.rejects(invoke(),/派发前已有外来稿件/);
    assert.equal(f.control.sent,0);
});
for(const edge of ['analysis-recovery.json','registry','review-obligation.json']) {
    test('中断于替换 '+edge+' 前，沿原采纳凭证恢复',async t=>{
        const f=fixture(t);
        const {invoke}=await f.prepare();
        const rename=fs.renameSync;
        const stop=t.mock.method(fs,'renameSync',(from,to)=>{
            const match=edge==='registry'?to===f.file:path.basename(to)===edge;
            if(match && path.basename(from).startsWith('.historical-cas-')) throw new Error('interrupted at commit');
            return rename(from,to);
        });
        await assert.rejects(invoke(),/interrupted at commit/);
        stop.mock.restore();
        assert.equal(f.marker().status,'pending');
        assert.equal((await invoke()).status,'staged');
        assert.equal(f.marker().status,'accepted');
        assert.equal(f.control.sent,1);
        assert.equal(load(f.file).entries[0].attempts,5);
        assert.equal((await invoke()).status,'already-adopted');
    });
}
test('替换前若旧稿或旧次数变化，保留未结状态且不覆盖',async t=>{
    const f=fixture(t);
    const {invoke}=await f.prepare();
    f.control.stopAfterSave=true;
    await assert.rejects(invoke(),/interrupted after save/);
    saveJSON(f.original,{...f.parent,analysis:'elsewhere'});
    await assert.rejects(invoke());
    assert.equal(load(f.original).analysis,'elsewhere');
    assert.equal(f.marker().status,'pending');
    assert.equal(f.control.sent,1);
});
test('采纳后冷读仍核验费用、父稿、派发与原义务，缺少任一文件均拒绝',async t=>{
    const f=fixture(t);
    const {invoke,transaction}=await f.prepare();
    await invoke();
    const accepted=f.marker();
    const root=f.files.historicalDirectRewriteExecutionDir;
    const cold=()=>guard.requireCurrent(root,accepted.runId,accepted.paperId,accepted.acceptedFileSha256);
    assert.doesNotThrow(cold);
    assert.throws(()=>guard.requireCurrent(root,accepted.runId,accepted.paperId,accepted.parentFileSha256));
    for (const file of [path.join(f.files.llmUsageDir,fs.readdirSync(f.files.llmUsageDir)[0]),
        guard.filename(root,accepted.runId),...['dispatch.json','ready.json','parent-entry.json','parent-analysis.json',
            'parent-recovery.json','prior-budget.json','analysis.json','analysis-recovery.json'].map(n=>path.join(transaction,n))]){
        const original=fs.readFileSync(file);
        fs.unlinkSync(file);
        assert.throws(cold);
        fs.writeFileSync(file,original);
        assert.doesNotThrow(cold);
    }
});
test('派发后原稿未替换，丢失待核义务仍须阻断',async t=>{
    const f=fixture(t);
    const {invoke}=await f.prepare();
    f.control.omitResponse=true;
    await assert.rejects(invoke());
    const pending=f.marker(),root=f.files.historicalDirectRewriteExecutionDir;
    fs.unlinkSync(guard.filename(root,pending.runId));
    assert.throws(()=>guard.requireCurrent(root,pending.runId,pending.paperId,pending.parentFileSha256));
    await assert.rejects(invoke());
    assert.equal(f.control.sent,1);
});
test('并发重写保留每篇变更和旧次数，复跑只核验不重派',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    await assert.rejects(batch(0));
    await assert.rejects(batch(9));
    const report=await batch(2);
    assert.equal(report.status,'staged');
    assert.equal(f.control.peak,2);
    assert.equal(report.finished,3);
    assert.deepEqual(load(f.file).entries.map(e=>e.attempts),[5,5,5]);
    const replay=await batch(3);
    assert.equal(replay.values.filter(r=>r.status==='already-adopted').length,3);
    assert.equal(f.control.sent,3);
});
test('单篇模型失败保留未结义务，继续其他论文',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.paperFailure='2601.12345';
    const report=await batch(2);
    assert.equal(report.status,'blocked');
    assert.equal(report.finished,3);
    assert.equal(report.failed,1);
    assert.deepEqual(load(f.file).entries.map(e=>e.attempts),[4,5,5]);
    assert.equal(f.marker().status,'pending');
});
test('单篇页面渲染命令失败保留未结义务，继续其他论文',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.badPageRender='2601.12345';
    const report=await batch(2);
    assert.equal(report.status,'blocked');
    assert.equal(report.finished,3);
    assert.equal(report.failed,1);
    assert.equal(f.control.sent,3);
    assert.equal(f.marker().status,'pending');
});

test('单篇分析完整性校验拒绝保留未结义务，继续其他论文',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.badReady='2601.12345';
    const report=await batch(2);
    assert.equal(report.status,'blocked');
    assert.equal(report.finished,3);
    assert.equal(report.failed,1);
    assert.equal(f.control.sent,3);
    assert.equal(f.marker().status,'pending');
});

test('单篇论文图处理失败保留未结义务，继续其他论文',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.badFigure='2601.12345';
    const report=await batch(2);
    assert.equal(report.status,'blocked');
    assert.equal(report.finished,3);
    assert.equal(report.failed,1);
    assert.equal(f.control.sent,3);
    assert.equal(f.marker().status,'pending');
});

test('单篇暂存保存故障仍中止整轮',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.badStorage=true;
    await assert.rejects(()=>batch(2), /写入磁盘失败/);
});

test('单篇 Reader 候选轨迹异常保留未结义务，继续其他论文',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.badCandidateTrace='2601.12345';
    const report=await batch(2);
    assert.equal(report.status,'blocked');
    assert.equal(report.finished,3);
    assert.equal(report.failed,1);
    assert.equal(f.control.sent,3);
    assert.equal(f.marker().status,'pending');
});

test('单篇费用账本缺请求开始仍停止整轮',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.missingUsageStart=true;
    await assert.rejects(()=>batch(2), /历史修订派发与费用不符|请求、终态或采纳不完整/);
});

test('单篇内容校验失败保留未结义务，继续其他论文',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.unchangedAnalysis='2601.12345';
    const report=await batch(2);
    assert.equal(report.status,'blocked');
    assert.equal(report.finished,3);
    assert.equal(report.failed,1);
    assert.equal(f.control.sent,3);
    assert.deepEqual(load(f.file).entries.map(e=>e.attempts),[4,5,5]);
    assert.equal(f.marker().status,'pending');
});
test('普通鉴权错误停止整轮后续派发',async t=>{
    const f=fixture(t,3);
    const {batch}=await f.prepare();
    f.control.serviceFailure='2601.12345';
    await assert.rejects(batch(1));
    assert.equal(f.control.sent,1);
    assert.equal(f.marker().status,'pending');
});
