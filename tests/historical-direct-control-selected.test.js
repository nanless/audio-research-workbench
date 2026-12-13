'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const control = require('../scripts/lib/historical-direct-control');
const cli = require('../scripts/historical-direct-control');
const local = require('../scripts/lib/historical-conference-local-sources');
const catalogApi = require('../scripts/lib/historical-direct-rewrite-input-catalog');
const mappings = require('../scripts/lib/historical-conference-page-projections');
const plans = require('../scripts/lib/historical-direct-rewrite-plan');
const aggregate = require('../scripts/lib/historical-direct-aggregate');
const hash = control.stableHash;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const id = 'conference:icassp:2026:icassp-arnumber:12345';

function fixture(t, { singleConference = false } = {}) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'history-selected-status-'));
    t.after(() => fs.rmSync(root, {recursive:true, force:true}));
    const roots = Object.fromEntries(['sourceRoot','registryRoot','aggregateRoot','aggregateProjectionRoot']
        .map(key => [key, path.join(root, key)]));
    for (const dir of Object.values(roots)) fs.mkdirSync(dir);
    const metadataPath = path.join(root,'metadata.json'), pdf = path.join(root,'speech.pdf');
    write(metadataPath, [{arnumber:'12345',title:'Speech decoding'}]);
    fs.writeFileSync(pdf,'%PDF-1.4\nexample\n%%EOF\n');
    const conferenceManifest = path.join(root,'manifest.json');
    write(conferenceManifest, local.buildLocalSourcesManifest({sourceSets:[{
        conference:{slug:'icassp',year:2026}, sourceSet:'retained-local', provenance:'retained-local',
        scheme:'icassp-arnumber', idFields:['arnumber'], shape:'array', metadataPath, pdfPath:()=>pdf
    }]}));
    fs.mkdirSync(path.join(root,'content/posts'),{recursive:true});
    const pages = ['paper','paper','conference-summary','conference-task'].map((kind,i)=>{
        const file = 'content/posts/item'+i+'.md';
        const raw = '---\ntitle: "'+(i ? 'Other '+i : 'Speech decoding')+'"\npaper_digest_conference_id: "icassp-2026"\n'
            + 'paper_digest_paper_id: "'+(i ? id+i : id)+'"\n---\n';
        fs.writeFileSync(path.join(root,file),raw);
        return {pageId:'page:'+sha(file),kind,path:file,contentSha256:sha(raw),primaryUrl:'https://example.org/item'+i+'/',
            cohortDate:'2026-12-01',scope:{type:'conference',key:'icassp-2026'},identityHints:{status:'none',candidates:[]}};
    });
    if (singleConference) {
        pages.splice(1,1);
        pages.pop();
    }
    const inventory = {pages,counts:{},pageSetSha256:hash(pages)};
    inventory.ledgerSha256 = hash(inventory);
    const inventoryFile = path.join(root,'inventory.json');
    write(inventoryFile,inventory);
    const catalog = catalogApi.buildScopedCatalog({conferenceManifest,inventoryFile,blogRoot:root,conferencePaperIds:[id]});
    const args = {catalog,inventory,blogRoot:root,catalogFileSha256:sha(catalogApi.prettyBytes(catalog))};
    const plan = plans.buildDirectRewritePlan({...args,conferencePageProjections:mappings.buildConferencePageMappings(args)});
    const projection = aggregate.buildAggregateProjection({plan,inventory,scoped:true});
    const planFile = path.join(root,'plan.json'), file = path.join(roots.aggregateProjectionRoot,'selected.json');
    write(planFile,plan);
    const status = () => control.buildStatus({planFile,...roots},{currentRendererImplementationSha256:'d'.repeat(64)});
    return {root,plan,projection,planFile,file,roots,status,inventory};
}
const codes = snapshot => snapshot.completion.blockers.map(b=>b.code);

test('选篇只在完整保留投影通过后消除全库覆盖阻断，仍要求来源、暂存和发布', t=>{
    const f = fixture(t);
    const missing = f.status();
    assert.ok(codes(missing).includes('aggregate-projection-missing'));
    assert.ok(codes(missing).includes('uncovered-paper-pages'));
    assert.equal(missing.aggregates.expected.total,0);
    write(f.file,f.projection);
    const result = f.status();
    assert.equal(result.conferenceTasks.projectionPresent,true);
    assert.equal(result.plan.coverage.uncoveredFrozenPaperPages,1);
    assert.equal(result.conferenceTasks.pageCoverage.outOfScopeRetainedPageCount,3);
    assert.equal(result.aggregates.expected.total,0);
    for (const code of ['uncovered-paper-pages','aggregates-missing','aggregate-projection-missing'])
        assert.ok(!codes(result).includes(code));
    for (const code of ['source-checkpoint-missing','execution-not-started','historical-publication-not-selected'])
        assert.ok(codes(result).includes(code));
    assert.equal(result.completion.complete,false);
    assert.equal(cli.parseArgs(['status','--plan',f.planFile]).planFile,f.planFile);
});

test('保留页范围、同计划坏副本和跨计划投影不能冒充完整的选篇投影', t=>{
    const f = fixture(t);
    const other = {...f.projection,planSha256:'f'.repeat(64)};
    write(f.file,other);
    assert.ok(codes(f.status()).includes('aggregate-projection-missing'));
    const bad = structuredClone(f.projection);
    const page = bad.outOfScopeRetainedPages.find(p=>p.kind==='paper');
    page.scope.key = 'other-2026';
    bad.outOfScopeRetainedPageSetSha256 = bad.pageCoverage.outOfScopeRetainedPageSetSha256 = hash(bad.outOfScopeRetainedPages);
    bad.pageCoverageSha256 = hash(bad.pageCoverage);
    delete bad.projectionSha256;
    bad.projectionSha256 = hash(bad);
    write(f.file,bad);
    assert.ok(codes(f.status()).includes('aggregate-projection-corrupt'));
    write(path.join(f.roots.aggregateProjectionRoot,'valid.json'),f.projection);
    for (const wrong of [bad,{...f.projection,version:2},{...f.projection,outOfScopeRetainedPages:[]},
        {...f.projection,conference:[{}]},{...f.projection,projectionSha256:'0'.repeat(64)}]) {
        write(f.file,wrong);
        assert.ok(codes(f.status()).includes('aggregate-projection-corrupt'));
    }
});

test('同计划额外日更、会议或任务汇总必须阻断，其他计划不计入', t=>{
    const f = fixture(t);
    write(f.file,f.projection);
    const dir = path.join(f.roots.aggregateRoot,'run');
    fs.mkdirSync(dir);
    for (const scope of ['daily','conference','conference-task']) {
        const file = path.join(dir,scope+'-unexpected.json');
        const row = {...require('../scripts/lib/protocol-codec').recordHeader(aggregate.CONTRACT,'historical-direct-aggregate'),
            scope, key:'unexpected', status:'complete', source:{planSha256:f.plan.planSha256}};
        const stagedPath='pages/content/posts/unexpected.md';
        fs.mkdirSync(path.dirname(path.join(dir,stagedPath)),{recursive:true});
        fs.writeFileSync(path.join(dir,stagedPath),'unexpected');
        row.outputPage={stagedPath,contentSha256:sha('unexpected')};
        row.manifestSha256=hash(row);
        write(file,row);
        assert.ok(codes(f.status()).includes('aggregate-artifact-errors'));
        write(file,{...row,source:{planSha256:'a'.repeat(64)}});
    }
    assert.ok(!codes(f.status()).includes('aggregate-artifact-errors'));
});

test('选篇发布必须核对当前登记、选定论文、实际文件及保留集合，不能只信完成标记', t=>{
    const f = fixture(t);
    const runner = require('../scripts/lib/historical-direct-rewrite-runner');
    const publication = require('../scripts/lib/historical-direct-publication');
    const renderer = 'd'.repeat(64);
    const {plan,projection,roots} = f;
    write(f.file,projection);
    control.loadOrCreateSourceStatus({...roots,plan,apply:true});
    control.updateSourceStatus({...roots,plan,event:{paperId:id,status:'ready'}});
    const registry = runner.initialRegistry(plan,'2026-12-01T00:00:00.000Z');
    const pageStaging={manifestSha256:sha('manifest'),pageSetSha256:sha('pages'),assetSetSha256:sha('assets')};
    const stagingBindingSha256=sha('binding');
    Object.assign(registry.entries[0],{status:'staged',staging:{stagingBindingSha256,
        pageStaging:{...pageStaging,rendererImplementationSha256:renderer}}});
    delete registry.registrySha256;
    registry.registrySha256=hash(registry);
    write(control.controlPaths({...roots,plan}).registryFile,registry);
    const target = plan.projectedPages[0];
    const record = {path:target.pagePath,baselineSha256:target.pageContentSha256,sha256:sha('new page'),
        producers:[{kind:'direct-page-staging',paperId:id,runId:target.runId,manifestSha256:sha('manifest')}],source:{kind:'direct-page-staging'}};
    const scope = {publicationScope:'selected-sample',selectedPaperIds:[id]};
    const stages=[{paperId:id,runId:target.runId,...pageStaging,stagingBindingSha256}];
    const good = {...scope,planSha256:sha('published'),files:[record],
        authorityProof:{...scope,plan:{planSha256:plan.planSha256},registry:{registrySha256:registry.registrySha256},
            projection:{projectionSha256:projection.projectionSha256},aggregates:[],
            stages,stageSetSha256:hash(stages),
            artifacts:[record],artifactSetSha256:hash([record])},
        retainedDisposition:{pageCoverageSha256:projection.pageCoverageSha256},
        retainedPageSetSha256:hash(projection.outOfScopeRetainedPages.map(row=>({
            pageKey:row.pageKey,path:row.path,baselineSha256:row.previousContentSha256,reason:row.reason
        })))};
    // 先以真实发布计划写入器和状态读取器核对字段，所有文件只在夹具目录中。
    const publicationId='12345678-1234-4123-8123-123456789abc';
    const publicationRoot=path.join(f.root,'publication');
    const proofBody={...good.authorityProof,retainedDisposition:{
        retainedCount:0,outOfScopeRetainedCount:3,rewrittenPageCount:1,pageCoverage:projection.pageCoverage,
        pageCoverageSha256:projection.pageCoverageSha256,retainedPageSetSha256:projection.retainedPageSetSha256,
        outOfScopeRetainedPageSetSha256:projection.outOfScopeRetainedPageSetSha256
    }};
    const authority={...scope,plan,projection,artifacts:[record],retainedPages:projection.outOfScopeRetainedPages,
        proof:{...proofBody,proofSha256:hash(proofBody)},visualDisposition:publication.buildStandingWaiveVisualDisposition({
            plan,scope:'selected-sample-publication'
        })};
    const transaction=publication.buildPlan({publicationId,blogRepo:f.root},{
        loadAuthority:()=>authority,sourceBytes:()=>Buffer.from('new page'),
        blogState:()=>({head:'1'.repeat(40),treeOid:'2'.repeat(40),contentTreeOid:'3'.repeat(40),
            branch:'main',clean:true,remoteName:'origin',remoteIdentitySha256:'4'.repeat(64),
            remoteOid:'1'.repeat(40),hugoConfig:{path:'hugo.yaml',sha256:'5'.repeat(64)}}),
        gitBlob:(_,head,file)=>fs.readFileSync(path.join(f.root,file)),
        worktreeSha:(_,file)=>sha(fs.readFileSync(path.join(f.root,file)))
    });
    publication.writePlan({outputRoot:publicationRoot,plan:transaction});
    const actual=control.buildStatus({planFile:f.planFile,...roots,publicationId,publicationRoot,liveRemote:false},
        {currentRendererImplementationSha256:renderer});
    assert.equal(actual.publication.planMatchesHistory,true);
    assert.deepEqual(codes(actual),['historical-publication-incomplete']);

    // 再模拟发布端返回完成，验证范围、集合或身份漂移不会被完成标记覆盖。
    let saved = good;
    t.mock.method(publication,'loadPlan',()=>({plan:saved}));
    const status = () => control.buildStatus({planFile:f.planFile,...roots,publicationId,liveRemote:true},{currentRendererImplementationSha256:renderer,publicationStatus:()=>({
            complete:true,rewritePlanSha256:plan.planSha256,publicationPlanSha256:good.planSha256
        })});
    assert.deepEqual(status().completion.blockers,[]);
    assert.equal(status().completion.complete,true);
    for (const change of [
        p=>{p.selectedPaperIds=[id+'9'];},p=>{p.authorityProof.selectedPaperIds=[];},
        p=>{p.publicationScope='full-history';},p=>{p.authorityProof.registry.registrySha256=sha('previous');},
        p=>{p.retainedPageSetSha256=sha('different');},p=>{p.authorityProof.projection.projectionSha256=sha('different');},
        p=>{p.authorityProof.stages[0].assetSetSha256=sha('different');
            p.authorityProof.stageSetSha256=hash(p.authorityProof.stages);},
        p=>{p.files[0].path='content/posts/not-selected.md';},p=>{p.files[0].producers[0].paperId=id+'9';},
        p=>{p.files.push({...record,path:'content/posts/extra.md'});},p=>{p.files=[];}
    ]) {
        saved=structuredClone(good);
        change(saved);
        const result=status();
        assert.equal(result.completion.complete,false);
        assert.ok(codes(result).includes('historical-publication-selection-mismatch'));
    }
});

test('普通全库计划不因目录里出现 scoped 投影而免除整会汇总', t=>{
    const f = fixture(t,{singleConference:true});
    const full=structuredClone(f.plan);
    delete full.selectedConferencePaperIds;
    delete full.selectedRetainedSha256;
    delete full.planSha256;
    full.planSha256=hash(full);
    write(f.planFile,plans.normalizePlan(full));
    write(f.file,{...f.projection,planSha256:full.planSha256});
    const rejected=f.status();
    assert.equal(rejected.conferenceTasks.projectionPresent,false);
    assert.deepEqual(rejected.aggregates.missing.conference,['icassp-2026']);
    write(f.file,aggregate.buildAggregateProjection({plan:full,inventory:f.inventory}));
    const normal=f.status();
    assert.equal(normal.conferenceTasks.projectionPresent,true);
    assert.equal(normal.aggregates.expected.conference,1);
    assert.ok(codes(normal).includes('aggregates-missing'));
});
