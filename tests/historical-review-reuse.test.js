'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { usageEventHeader } = require('../scripts/lib/llm-usage-format');
const { stableHash } = require('../scripts/lib/historical-direct-publication');
const api = require('../scripts/historical-review-reuse');
const hash = 'a'.repeat(64);
const name = hash + '.json';
const paperId = 'arxiv:2611.12345';
const page = {path:'content/posts/paper.md', sha256:hash, paperId, paper:{title:'A'}, sourceFigureNote:'图注'};
const sample = {identity:{runId:'run',stagingBindingSha256:hash},page,assets:[['asset.png',hash]],eligible:true};
const completed = {missing:0,pending:[],issues:[]};
const pairs = v => new Map([[paperId,v]]);
function tmp(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'history-reuse-test-')));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    return dir;
}

test('参数要求完整新包摘要、规范绝对路径和唯一动作',()=>{
    const args=['--dry-run','--publication-id',randomUUID(),'--generation-sha256',hash,
        '--plan-file','/plan.json','--registry-file','/reg.json','--manifest-file','/old.json'];
    assert.equal(api.parse(args).apply,false);
    for(const alt of [args.slice(0,-2),args.concat('--apply'),['--invalid',...args.slice(1)],
        args.map(x=>x===hash?'bad':x),args.map(x=>x==='/old.json'?'relative.json':x),
        args.map(x=>x==='--manifest-file'?'--plan-file':x)]) assert.throws(()=>api.parse(alt));
});
test('允许来源相同且未改字节的通过页，未结与失败均阻断',()=>{
    assert.deepEqual(api.eligible(pairs(sample),pairs(structuredClone(sample)),completed),[page]);
    assert.throws(()=>api.eligible(pairs(sample),pairs(sample),{...completed,missing:1}));
    assert.throws(()=>api.eligible(pairs(sample),pairs(sample),{...completed,pending:[page.path]}));
    for(const issue of [{path:page.path},{paperId}]) {
        assert.deepEqual(api.eligible(pairs(sample),pairs(sample),{...completed,issues:[issue]}),[]);
    }
});
for(const [label,change] of [
    ['路径',x=>x.page.path='other.md'],['页面摘要',x=>x.page.sha256='0'.repeat(64)],
    ['题名',x=>x.page.paper.title='B'],['图注上下文',x=>x.page.sourceFigureNote='新图'],
    ['附件路径',x=>x.assets[0][0]='extra.png'],['附件内容',x=>x.assets[0][1]='b'.repeat(64)],
    ['附加资产',x=>x.assets.push(['extra.png',hash])],['来源签名',x=>x.identity.stagingBindingSha256='b'.repeat(64)],
    ['运行身份',x=>x.identity.runId='new'],['资格',x=>x.eligible=false]]) {
    test('同页的'+label+'改变后不复用',()=>{
        const changed=structuredClone(sample);change(changed);
        assert.deepEqual(api.eligible(pairs(sample),pairs(changed),completed),[]);
    });
}
test('除实现摘要外，审查协议须与原来一致',()=>{
    const bind=fields=>({...fields,protocolSha256:stableHash(fields)});
    const p={implementationSha256:hash,model:'old',promptSha256:hash,budgets:{chunkChars:20000}};
    const current={...p,implementationSha256:'b'.repeat(64)};
    api.compatibleProtocol(bind(p),bind(current));
    for(const patch of [{model:'other'},{promptSha256:'b'.repeat(64)},{budgets:{chunkChars:19000}}]) {
        assert.throws(()=>api.compatibleProtocol(bind(p),bind({...current,...patch})));
    }
    assert.throws(()=>api.compatibleProtocol(bind(p),{...bind(current),protocolSha256:hash}));
});

function fixture() {
    const common={...usageEventHeader(),runtime:'python',workflow:'history',eventId:randomUUID(),stage:'publish.text',
        transportAttempt:1,logicalRequestId:randomUUID(),paperId:'2611.12345',inputSha256:hash};
    const start={...common,kind:'request_started',at:'2026-01-01T00:00:01Z',outcome:'result_unknown'};
    const end={...common,kind:'request',at:'2026-01-01T00:00:02Z',outcome:'completed',outputTextSha256:hash};
    return {start,end};
}
test('原账必须同身份、唯一、有开始和完成、时序正确',()=>{
    const {start,end}=fixture();
    const ok=arr=>api.decision(arr.map(value=>({value})),end,start.paperId);
    assert(ok([end,start]));
    for(const alternate of [[start],[end],[start,start,end],[start,end,end]]) assert(!ok(alternate));
    for(const change of [{outputTextSha256:null},{stage:'publish.figure'},{eventId:randomUUID()},
        {inputSha256:'b'.repeat(64)},{paperId:'2611.00001'},{logicalRequestId:randomUUID()},
        {transportAttempt:2},{workflow:'daily'},{outcome:'transport_error'},{runtime:'node'},
        {at:'2026-01-01T00:00:00Z'},{at:'2099-01-01T00:00:00Z'}]) assert(!ok([start,{...end,...change}]));
});
test('缺费用记录时本页留待审查，同一决定不能重复计入',t=>{
    const root=tmp(t),{start,end}=fixture();
    const row={path:page.path,sha256:hash,decisions:[end]};
    const save=e=>fs.writeFileSync(path.join(root,randomUUID()+'.json'),JSON.stringify(e));
    assert.deepEqual(api.verifiedLedger(root,[page],[row]),[]);
    save(start); assert.deepEqual(api.verifiedLedger(root,[page],[row]),[]);
    save(end); assert.equal(api.verifiedLedger(root,[page],[row])[0].usage.length,2);
    assert.throws(()=>api.verifiedLedger(root,[page],[row,row]));
});
test('无合格证据及只读检查不写入任何记录',t=>{
    const root=tmp(t),files=new Map([[name,Buffer.from('original bytes')]]);
    assert.equal(api.install(root,{},new Map(),true),'no-evidence');
    assert.equal(api.install(root,{},files,false),'dry-run');
    assert.deepEqual(fs.readdirSync(root),[]);
});
test('复制始终保留原字节，重启只接受完全相同的输入',t=>{
    const root=tmp(t),bytes=Buffer.from('original bytes\n'),files=new Map([[name,bytes]]);
    const file=path.join(root,'semantic-review-checkpoints',name);
    assert.equal(api.install(root,{},files,true),'imported');
    assert(fs.readFileSync(file).equals(bytes));
    assert.equal(api.install(root,{},files,true),'already-imported');
    assert.throws(()=>api.install(root,{drift:true},files,true));
    fs.writeFileSync(file,'tampered');
    assert.throws(()=>api.install(root,{},files,true));
});
for(const existing of ['semantic-review-request.json','semantic-review.json','review.json','activation','commit.json','publication.json']){
    test('已有 '+existing+' 不得覆盖',t=>{
        const root=tmp(t);fs.writeFileSync(path.join(root,existing),'old');
        assert.throws(()=>api.install(root,{},new Map([[name,Buffer.from('test')]]),true));
        assert.deepEqual(fs.readdirSync(root),[existing]);
    });
}
test('本地共享原件丢失清单、串批或代次变化均拒绝',t=>{
    const dir=tmp(t),cp=path.join(dir,'semantic-review-checkpoints'),generation={root:path.join(dir,'generation'),
        fileSha256:hash,manifest:{publicationId:randomUUID(),generationSha256:hash}};
    fs.mkdirSync(cp);fs.writeFileSync(path.join(cp,name),JSON.stringify({unit:'page',sharedCacheKey:hash}));
    assert.throws(()=>api.verifyInstalled(generation,{}),/缺少复用清单/);
    const proof={publicationId:randomUUID(),generationSha256:hash,generationFileSha256:hash};
    fs.writeFileSync(path.join(cp,'.review-reuse'),JSON.stringify({...proof,proofSha256:stableHash(proof)}));
    assert.throws(()=>api.verifyInstalled(generation,{}),/不匹配/);
});
test('已有目录或符号链接不允许替代受控检查点',t=>{
    const root=tmp(t),dst=path.join(root,'semantic-review-checkpoints');
    fs.mkdirSync(path.join(root,'unrelated'));fs.symlinkSync(path.join(root,'unrelated'),dst);
    assert.throws(()=>api.install(root,{},new Map([[name,Buffer.from('bytes')]]),true));
    assert.deepEqual(fs.readdirSync(path.join(root,'unrelated')),[]);
});

test('隔离新批从真实读取到原件导入和冷核，随后拒绝漂移或扩大范围',t=>{
    const pub=require('../scripts/lib/historical-direct-publication');
    const recovery=require('../scripts/lib/historical-review-recovery');
    const child=require('node:child_process');
    const root=tmp(t), id=randomUUID(),other=randomUUID();
    const outputRoot=path.join(root,'pub'), source=path.join(outputRoot,other), dst=path.join(outputRoot,id);
    const ledger=path.join(root,'usage'),shared=path.join(root,'shared'),sharedKey='5'.repeat(64);
    const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
    const save=(fn,item)=>{const raw=Buffer.from(JSON.stringify(item));fs.writeFileSync(fn,raw);return sha(raw);};
    for(const dir of [source,dst,ledger,path.join(shared,'55')]) fs.mkdirSync(dir,{recursive:true});
    const {start,end}=fixture();
    save(path.join(ledger,randomUUID()+'.json'),start);
    const last=path.join(ledger,randomUUID()+'.json');save(last,end);
    const original=Buffer.from('{"unit":"page","sharedCacheKey":"'+sharedKey+'"}\n');
    fs.writeFileSync(path.join(shared,'55',sharedKey+'.json'),original);
    const row={path:page.path,sha256:page.sha256,page:{key:sharedKey,fileSha256:sha(original)},units:[],decisions:[end]};
    const protocol=key=>{const body={implementationSha256:key};return {...body,protocolSha256:stableHash(body)};};
    const requestFileSha256=save(path.join(source,'semantic-review-request.json'),{semanticProtocol:protocol('1'.repeat(64))});
    const header={generationSha256:hash,sourceGeneration:1,requestFileSha256};
    const manifest={manifestSha256:hash,header,routes:[]}, manifestFile=path.join(source,'recovery-'+hash+'.json');
    save(manifestFile,manifest);
    const targetSha256='4'.repeat(64),runId=randomUUID(),next='7'.repeat(64);
    const build=(target,signature)=>{
        const stages=[{paperId,manifestSha256:signature,runId,stagingBindingSha256:hash}];
        const artifacts=[{path:page.path,sha256:page.sha256,source:{kind:'direct-page-staging'},producers:[{paperId,manifestSha256:signature,runId}]}];
        const body={stages,stageSetSha256:stableHash(stages),artifacts,artifactSetSha256:stableHash(artifacts),plan:{planSha256:hash}};
        const plan={publicationScope:'selected-sample',selectedPaperIds:[paperId],files:artifacts,authorityProof:{...body,proofSha256:stableHash(body)}};
        const gen={fileSha256:signature,manifest:{files:[structuredClone(page)],publicationId:target? id:other,generationSha256:target?targetSha256:hash},root:path.join(target?dst:source,'generation')};
        return {directory:target?dst:source,plan,fileSha256:signature,gen};
    };
    const old=build(false,hash),target=build(true,next);
    const config={FILES:{historicalDirectPublicationDir:outputRoot,llmUsageDir:ledger}};
    const options={manifestFile,publicationId:id,targetSha256,registryFile:path.join(root,'registry.json'),planFile:path.join(root,'plan.json')};
    const report=structuredClone(completed);
    t.mock.method(recovery,'inspect',()=>({header,dir:source,report}));
    t.mock.method(recovery,'makeManifest',()=>manifest);
    t.mock.method(pub,'loadPlan',o=>o.publicationId===id?target:old);
    t.mock.method(pub,'loadGeneration',o=>o.gen);
    t.mock.method(pub,'sharedReviewCheckpointDir',()=>shared);
    t.mock.method(pub,'semanticReviewProtocol',()=>protocol('2'.repeat(64)));
    t.mock.method(pub,'reviewProtocolFingerprint',()=>hash);
    t.mock.method(child,'execFileSync',(_cmd,_args,opts)=>Buffer.from(JSON.stringify(JSON.parse(opts.input).paths.length?[row]:[])));
    const {identity,files}=api.prepare(config,options);
    const key=sha([page.path,'page','0',page.sha256].join('\0'))+'.json';
    const confirmed=api.originalBytes(identity.pages[0],shared,files.llmUsageDir);
    assert(confirmed.equals(original));
    assert.equal(api.install(dst,identity,new Map([[key,confirmed]]),true),'imported');
    api.verifyInstalled(target.gen,config);
    assert.throws(()=>api.prepare(config,{...options,targetSha256:hash}));
    report.missing=1;assert.throws(()=>api.verifyInstalled(target.gen,config));report.missing=0;
    report.issues=[{paperId}];assert.throws(()=>api.verifyInstalled(target.gen,config));report.issues=[];
    target.gen.manifest.files[0].paper.title='New';
    assert.throws(()=>api.verifyInstalled(target.gen,config));
    target.gen.manifest.files[0].paper.title='A';
    save(last,{...end,outputTextSha256:'b'.repeat(64)});
    assert.throws(()=>api.verifyInstalled(target.gen,config));
    save(last,end);
    api.verifyInstalled(target.gen,config);
    const cp=path.join(dst,'semantic-review-checkpoints'), backup=path.join(dst,'moved');
    fs.renameSync(cp,backup);assert.throws(()=>api.verifyInstalled(target.gen,config),/目录缺失/);
    fs.renameSync(backup,cp);
    const record=path.join(dst,'review-reuse.json'),previous=fs.readFileSync(record);
    fs.writeFileSync(record,'changed');assert.throws(()=>api.verifyInstalled(target.gen,config),/见证/);
    fs.writeFileSync(record,previous);
    fs.writeFileSync(path.join(dst,'semantic-review-checkpoints',key),'changed');
    assert.throws(()=>api.verifyInstalled(target.gen,config));
});
