'use strict';

// 跨批次只复制核实过的单篇审查原件，保留原始协议和费用归属。发布仍走正式审查入口。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const child = require('node:child_process');
const { isDeepStrictEqual: same } = require('node:util');
const { requireExternalRuntime } = require('./env-loader');
const pub = require('./lib/historical-direct-publication');
const recovery = require('./lib/historical-review-recovery');
const io = require('./lib/historical-conference-page-projections');
const { strictJson, writeExact } = require('./lib/publication-file-primitives');
const { listUsageLedgerFiles, isUsageLedgerFile } = require('./lib/llm-usage-ledger');
const { isUsageEventFormat } = require('./lib/llm-usage');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const { stableHash } = pub;
const SHA = /^[a-f0-9]{64}$/;
const exists = name => !!fs.lstatSync(name, { throwIfNoEntry: false });
const read = name => io.readStableFile(name, '原审查证据', 128 * 1024 * 1024);
const json = name => strictJson(read(name).bytes, name);
function check(ok, detail) { if (!ok) throw new Error('历史审查复用中止，' + detail); }

function parse(argv) {
    const [action, ...rest] = argv;
    const keys = new Map([['--publication-id','publicationId'], ['--generation-sha256','targetSha256'],
        ['--manifest-file','manifestFile'], ['--plan-file','planFile'], ['--registry-file','registryFile']]);
    check(['--dry-run','--apply'].includes(action) && rest.length === keys.size * 2, '参数不完整');
    const args = { apply: action === '--apply' };
    for (let i = 0; i < rest.length; i += 2) {
        const k = keys.get(rest[i]), value = rest[i+1];
        check(k && !Object.hasOwn(args, k) && value, '参数无效或重复');
        if (k.endsWith('File')) check(path.isAbsolute(value) && path.normalize(value) === value
            && path.extname(value) === '.json', '文件必须为规范绝对路径');
        args[k] = value;
    }
    check(pub.UUID_RE.test(args.publicationId) && SHA.test(args.targetSha256), '目标批次或生成摘要无效');
    return args;
}

function compatibleProtocol(oldProtocol, nextProtocol) {
    const strip = protocol => {
        const { protocolSha256, ...body } = protocol;
        check(SHA.test(body.implementationSha256) && stableHash(body) === protocolSha256, '审查协议摘要无效');
        delete body.implementationSha256;
        return body;
    };
    check(same(strip(oldProtocol),strip(nextProtocol)), '审查方式、模型、提示、路由或预算不同');
}

function snapshot(loaded, generation) {
    const authority = loaded.plan.authorityProof;
    const { proofSha256, ...body } = authority;
    check(!authority.supplement && stableHash(body) === proofSha256
        && stableHash(authority.stages) === authority.stageSetSha256
        && stableHash(authority.artifacts) === authority.artifactSetSha256, '来源证明漂移或涉及补充计划');
    const stages = new Map(authority.stages.map(item => [item.paperId, item]));
    const planned = new Map(loaded.plan.files.map(f => [f.path, f]));
    check(stages.size === authority.stages.length && planned.size === generation.manifest.files.length,
        '暂存论文或文件集合不唯一');
    const artifacts = new Map(authority.artifacts.map(a => [a.path,a]));
    const entries = new Map();
    for (const file of generation.manifest.files) {
        const original = planned.get(file.path);
        check(original && original.sha256 === file.sha256, '实际生成内容不匹配');
        if (original.source.kind === 'direct-aggregate-page') continue;
        for (const producer of original.producers) {
            const stage = stages.get(producer.paperId);
            check(stage?.runId === producer.runId && stage.manifestSha256 === producer.manifestSha256,
                '暂存标识与发布文件不符');
            let row = entries.get(stage.paperId);
            if (!row) {
                const { manifestSha256, ...identity } = stage;
                row = { identity, assets: [], eligible: true };
                entries.set(stage.paperId,row);
            }
            const artifact = artifacts.get(file.path);
            if (original.producers.length !== 1 || !artifact || artifact.sha256 !== file.sha256
                || !same(artifact.producers, original.producers) || !same(artifact.source,original.source)) row.eligible = false;
            if (file.path.endsWith('.md')) {
                check(!row.page && file.paperId === stage.paperId, '同篇页面不唯一');
                const { operation, baselineSha256, ...page } = file;
                row.page = page;
                if (original.source.kind !== 'direct-page-staging' || original.source.geometryTargetSha256) row.eligible = false;
            } else {
                if (original.source.kind !== 'direct-page-asset') row.eligible = false;
                row.assets.push([file.path,file.sha256]);
            }
        }
    }
    return entries;
}

function eligible(old, next, report) {
    check(report.missing === 0 && !report.pending.length, '原轮未完整结算');
    const bad = new Set(report.issues.flatMap(i => [i.path,i.paperId]));
    const result = [];
    for (const [id,row] of next) {
        if (!/^arxiv:\d{4}\.\d{4,5}$/.test(id) || !row.page || !row.eligible
            || !same(row,old.get(id)) || bad.has(id) || bad.has(row.page.path)) continue;
        result.push(row.page);
    }
    return result.sort((a,b) => a.path.localeCompare(b.path));
}

function verifiedPages(root, shared, targetProtocol, pages) {
    const raw = child.execFileSync('bash',[path.join(__dirname,'python-runtime.sh'),'-B',
        path.join(__dirname,'historical_review_reuse.py')],{
        cwd:path.resolve(__dirname,'..'),timeout:240000,maxBuffer:64*1024*1024,
        input:JSON.stringify({root,shared,targetProtocol,paths:pages.map(p=>p.path)}) });
    return strictJson(raw,'审查单元核对结果');
}

function decision(events, expected, aid) {
    const start = events.filter(x => x.value.kind === 'request_started');
    const end = events.filter(x => x.value.kind === 'request');
    if (events.length !== 2 || start.length !== 1 || end.length !== 1) return false;
    const a = start[0].value, b = end[0].value;
    return [a,b].every(e => isUsageEventFormat(e) && e.workflow === 'history' && e.runtime === 'python'
        && e.paperId === aid && e.eventId === expected.eventId && pub.UUID_RE.test(e.eventId)
        && e.stage === expected.stage && ['publish.text','publish.figure'].includes(e.stage)
        && e.logicalRequestId === expected.logicalRequestId && pub.UUID_RE.test(e.logicalRequestId)
        && e.transportAttempt === expected.transportAttempt && e.inputSha256 === expected.inputSha256
        && SHA.test(e.inputSha256)) && a.outcome === 'result_unknown' && b.outcome === 'completed'
        && b.outputTextSha256 === expected.outputTextSha256 && SHA.test(b.outputTextSha256)
        && Date.parse(a.at) <= Date.parse(b.at) && Date.parse(b.at) <= Date.now();
}

function verifiedLedger(root, pages, rows) {
    const requests = new Map();
    const all = rows.flatMap(r => r.decisions.map(e => e.eventId));
    check(new Set(all).size === all.length, '不同审查单元重复使用事件');
    const wanted = new Set(all);
    if (!wanted.size) return [];
    for (const {file,relativePath} of listUsageLedgerFiles(root)) {
        const record = read(file), event = strictJson(record.bytes,'历史费用事件');
        if (!wanted.has(event.eventId)) continue;
        if (!requests.has(event.eventId)) requests.set(event.eventId,[]);
        requests.get(event.eventId).push({value:event, relativePath, fileSha256:record.fileSha256});
    }
    const byPath = new Map(pages.map(p => [p.path,p]));
    const verified = [];
    for (const row of rows) {
        const page = byPath.get(row.path);
        check(page && page.sha256 === row.sha256 && byPath.delete(row.path), '核对结果不属于候选页');
        if (!row.decisions.length || !row.decisions.every(e =>
            decision(requests.get(e.eventId)||[],e,page.paperId.slice(6)))) continue;
        const usage = row.decisions.flatMap(e => requests.get(e.eventId)
            .map(({relativePath,fileSha256})=>({relativePath,fileSha256})));
        verified.push({...row,usage});
    }
    return verified;
}

function originalBytes(row, shared, ledger) {
    let page;
    for (const ref of [row.page,...row.units]) {
        check(SHA.test(ref.key), '检查点寻址无效');
        const record = read(path.join(shared,ref.key.slice(0,2),ref.key+'.json'));
        check(record.fileSha256 === ref.fileSha256, '原检查点已变化');
        if (ref === row.page) page = record.bytes;
    }
    for (const ref of row.usage) {
        const name = path.join(ledger,ref.relativePath);
        check(isUsageLedgerFile(name,ledger) && read(name).fileSha256 === ref.fileSha256,
            '原费用事件已变化');
    }
    return page;
}

function fresh(directory) {
    for (const name of ['semantic-review-request.json','semantic-review.json','semantic-review-cache-proofs.json',
        'review.json','activation','commit.json','publication.json']) {
        check(!exists(path.join(directory,name)), '目标批次已开始审查或发布');
    }
}

function install(directory, proof, files, apply) {
    fresh(directory);
    const dst = path.join(directory,'semantic-review-checkpoints');
    const archive = path.join(dst,'.review-reuse');
    const witness = path.join(directory,'review-reuse.json');
    const bytes = Buffer.from(JSON.stringify({...proof,proofSha256:stableHash(proof)},null,2)+'\n');
    if (exists(witness)) check(read(witness).bytes.equals(bytes),'导入见证与当前复用输入不同');
    if (exists(dst)) {
        io.safeDirectory(dst,'本次检查点');
        check(exists(archive) && read(archive).bytes.equals(bytes)
            && same(fs.readdirSync(dst).sort(),['.review-reuse',...files.keys()].sort()),
            '本次已有不属于清单的检查点');
        for (const [name,raw] of files) check(read(path.join(dst,name)).bytes.equals(raw),'本次检查点变化');
        check(exists(witness),'已有检查点缺少独立导入见证');
        return 'already-imported';
    }
    if (!files.size) return 'no-evidence';
    if (!apply) return 'dry-run';
    const temporary = fs.mkdtempSync(path.join(directory,'.review-reuse-'));
    fs.chmodSync(temporary,0o700);
    for (const [name,raw] of files) {
        check(/^[a-f0-9]{64}\.json$/.test(name), '非法本地检查点名');
        writeExact(path.join(temporary,name),raw);
    }
    fresh(directory);
    writeExact(path.join(temporary,'.review-reuse'),bytes);
    writeExact(witness,bytes);
    check(!exists(dst),'本次检查点目录发生变化');
    fs.renameSync(temporary,dst);
    const fd=fs.openSync(directory,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return 'imported';
}

function prepare(config,args,installed=false) {
    const files = config.FILES, outputRoot = files.historicalDirectPublicationDir;
    const originalId = path.basename(path.dirname(args.manifestFile));
    check(pub.UUID_RE.test(originalId) && originalId !== args.publicationId
        && path.dirname(args.manifestFile) === path.join(outputRoot,originalId)
        && /^recovery-[a-f0-9]{64}\.json$/.test(path.basename(args.manifestFile)), '原恢复清单位置无效');
    const prior = read(args.manifestFile), manifest = strictJson(prior.bytes, '原恢复清单');
    const source = recovery.inspect({publicationId:originalId,planFile:args.planFile,registryFile:args.registryFile,
        generation:manifest.header.sourceGeneration},files);
    check(same(recovery.makeManifest(source,{header:manifest.header,routes:manifest.routes}),manifest)
        && path.basename(args.manifestFile)==='recovery-'+manifest.manifestSha256+'.json','原批次未结算或恢复清单漂移');
    const oldPlan = pub.loadPlan({outputRoot,publicationId:originalId});
    const old = pub.loadGeneration(oldPlan);
    const targetPlan = pub.loadPlan({outputRoot,publicationId:args.publicationId});
    const next = pub.loadGeneration(targetPlan,{forPublication:true});
    if (!installed) fresh(targetPlan.directory);
    check(old.manifest.generationSha256 === source.header.generationSha256
        && next.manifest.generationSha256 === args.targetSha256
        && next.manifest.publicationId === args.publicationId
        && same(oldPlan.plan.authorityProof.plan,targetPlan.plan.authorityProof.plan)
        && same(oldPlan.plan.selectedPaperIds,targetPlan.plan.selectedPaperIds)
        && same(oldPlan.plan.publicationScope,targetPlan.plan.publicationScope),
    '新旧发布范围、计划或生成包不匹配');
    const oldRequest=read(path.join(source.dir,'semantic-review-request.json'));
    check(oldRequest.fileSha256 === source.header.requestFileSha256,'原审查请求变化');
    const previous=strictJson(oldRequest.bytes,'原审查请求').semanticProtocol;
    const current=pub.semanticReviewProtocol();
    compatibleProtocol(previous,current);
    check(previous.protocolSha256!==current.protocolSha256,'协议相同应直接由原生审查器读取共享检查点');
    const candidates=eligible(snapshot(oldPlan,old),snapshot(targetPlan,next),source.report);
    const shared=pub.sharedReviewCheckpointDir(outputRoot);
    const rows=verifiedPages(source.dir,shared,current,candidates);
    const verified=verifiedLedger(files.llmUsageDir,candidates,rows);
    const protocol=pub.reviewProtocolFingerprint();
    const identity={contract:'historical-direct-review-reuse-v1',
        source:source.header,input:{manifestFile:args.manifestFile,planFile:args.planFile,registryFile:args.registryFile},
        sourceManifestFileSha256:prior.fileSha256,publicationId:args.publicationId,
        planFileSha256:targetPlan.fileSha256,generationFileSha256:next.fileSha256,generationSha256:args.targetSha256,
        reviewProtocolFingerprint:protocol,semanticProtocolSha256:current.protocolSha256,
        pages:verified};
    return {identity, targetPlan, next, shared, candidates, files};
}

function reuse(config,args) {
    const {identity,targetPlan,next,shared,candidates,files}=prepare(config,args);
    const total=next.manifest.files.filter(e=>e.path.endsWith('.md')).length;
    if (args.apply && identity.pages.length && !exists(path.join(targetPlan.directory,'review-reuse.json'))) {
        const gate=pub.review({outputRoot:files.historicalDirectPublicationDir,publicationId:args.publicationId,
            blogRepo:config.PUBLISH_CONFIG.blogRepo,remoteName:config.PUBLISH_CONFIG.githubRemote||'origin',apply:false});
        check(gate.status==='dry-run' && gate.hugoGate.status==='passed', '正式入口未完成新包静态或 Hugo 核查');
    }
    const local=new Map();
    for (const row of identity.pages) {
        const key=digest([row.path,'page','0',row.sha256].join('\0'))+'.json';
        check(!local.has(key),'同一页面重复导入');
        local.set(key,originalBytes(row,shared,files.llmUsageDir));
    }
    const reopen=pub.loadPlan({outputRoot:files.historicalDirectPublicationDir,publicationId:args.publicationId});
    check(reopen.fileSha256===identity.planFileSha256
        && pub.loadGeneration(reopen,{forPublication:true}).fileSha256===identity.generationFileSha256
        && pub.reviewProtocolFingerprint()===identity.reviewProtocolFingerprint
        && pub.semanticReviewProtocol().protocolSha256===identity.semanticProtocolSha256
        && read(args.manifestFile).fileSha256===identity.sourceManifestFileSha256,'核验期间材料发生变化');
    const status=install(targetPlan.directory,identity,local,args.apply);
    return {status, publicationId:args.publicationId, pages:total, matchingPages:candidates.length,
        verifiedPages:local.size, remaining:total-local.size, strictReview:false, publicationAuthorized:false};
}

function verifyInstalled(generation,config) {
    const directory=path.dirname(generation.root);
    const dst=path.join(directory,'semantic-review-checkpoints');
    const witness=path.join(directory,'review-reuse.json');
    if (!exists(dst)) {
        check(!exists(witness),'复用检查点目录缺失');
        return;
    }
    io.safeDirectory(dst,'复用检查点');
    const archive=path.join(dst,'.review-reuse');
    if (!exists(archive)) {
        check(!exists(witness),'复用清单缺失');
        for (const name of fs.readdirSync(dst)) {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
            const saved=json(path.join(dst,name));
            check(!(saved.unit==='page' && saved.sharedCacheKey),'本地共享原件缺少复用清单');
        }
        return;
    }
    check(exists(witness) && read(witness).bytes.equals(read(archive).bytes),'独立导入见证与复用清单不匹配');
    const {proofSha256,...proof}=json(archive);
    check(stableHash(proof)===proofSha256 && proof.publicationId===generation.manifest.publicationId
        && proof.generationFileSha256===generation.fileSha256
        && proof.generationSha256===generation.manifest.generationSha256 && proof.pages?.length>0
        && same(Object.keys(proof.input||{}).sort(),['manifestFile','planFile','registryFile'])
        && path.join(config.FILES.historicalDirectPublicationDir,proof.publicationId)===directory,
    '复用清单及目标包不匹配');
    const args=parse(['--dry-run','--publication-id',proof.publicationId,'--generation-sha256',proof.generationSha256,
        '--manifest-file',proof.input.manifestFile,'--plan-file',proof.input.planFile,'--registry-file',proof.input.registryFile]);
    const {identity,shared,files}=prepare(config,args,true);
    check(same(identity,proof),'原审查、实现、目标或费用证据漂移');
    const allowed=new Set();
    for (const row of proof.pages) {
        const key=digest([row.path,'page','0',row.sha256].join('\0'))+'.json';
        allowed.add(key);
        check(originalBytes(row,shared,files.llmUsageDir).equals(read(path.join(dst,key)).bytes),
            '复用记录不再是通过页原件');
    }
    for (const name of fs.readdirSync(dst)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name) || allowed.has(name)) continue;
        const saved=json(path.join(dst,name));
        check(!(saved.unit==='page' && saved.sharedCacheKey),'复用清单外存在其他共享原件');
    }
}

function main(argv) {
    requireExternalRuntime('historical-review-reuse.js');
    const args=parse(argv),config=require('./config');
    check(!args.apply || pub.verifiesReviewReuse === true,'正式入口未安装复用核验，不能写入');
    const run=()=>reuse(config,args);
    const result=args.apply ? pub.withManagedBlogPublicationLock(config.PUBLISH_CONFIG.blogRepo,run) : run();
    console.log(JSON.stringify(result));
}
if (require.main===module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(require('./lib/historical-direct-rewrite-runner').safeErrorText(error));process.exitCode=1; }
}
module.exports={parse, compatibleProtocol, snapshot, eligible, verifiedPages, verifiedLedger, decision, originalBytes, install, prepare, verifyInstalled};
