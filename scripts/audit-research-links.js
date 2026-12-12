#!/usr/bin/env node
'use strict';
if (require.main === module) require('./env-loader').requireExternalRuntime('audit-research-links.js');
// Does not grant retrieval, publication, source reuse or billing authority.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const links = require('./lib/research-links');
const {strictJson} = require('./lib/strict-json');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function read(file, sha) {
    const bytes = fs.readFileSync(file);
    if (sha && hash(bytes) !== sha) throw Error('证据字节变化 ' + file);
    return JSON.parse(bytes);
}
function pageIndex(root, dates, venue) {
    const pages = new Map();
    for (const filename of fs.readdirSync(root)) {
        if (!filename.endsWith('.md') || (!dates.has(filename.slice(0,10)) && !filename.startsWith('conference-'+venue+'-'))) continue;
        const text = fs.readFileSync(path.join(root,filename),'utf8');
        const meta = text.split(/\r?\n---\r?\n/,1)[0];
        if (!/^paper_digest_page_type: paper\s*$/m.test(meta) || !/^draft: false\s*$/m.test(meta)) continue;
        const raw = meta.match(/^paper_digest_arxiv_id: "?([\d.]+)/m);
        const id = raw ? 'arxiv:'+raw[1] : meta.match(/^paper_digest_paper_id: "?([^"\s]+)/m)?.[1];
        if (!id) continue;
        if (pages.has(id)) throw Error('独立页身份重复 ' + id);
        const score = meta.match(/^paper_digest_score: ([\d.]+)/m)?.[1] || text.match(/\*\*([\d.]+)\/10\*\*/)?.[1];
        const title = (meta.match(/^paper_digest_original_title: (.+)$/m) || meta.match(/^title: (.+)$/m))?.[1] || '';
        pages.set(id,{page:filename,score:score ? Number(score) : null,pageSha256:hash(text),pageTitle:title});
    }
    return pages;
}
function audit({data, posts, filterId, threshold=8, reviews={}}) {
    if (!/^[a-f0-9-]{36}$/.test(filterId)) throw Error('筛选编号无效');
    const runtime=path.join(data,'runtime');
    const stateRoot=path.join(runtime,'conference-filters',filterId);
    const state=read(path.join(stateRoot,'state.json'));
    const receipt=read(path.join(stateRoot,'selection-receipt.json'));
    const venue=state.input.conferenceId, run=state.input.evidence.runId;
    if (!/^[a-z0-9-]+-\d{4}$/.test(venue) || !/^[a-f0-9-]{36}$/.test(run)
        || state.filterId!==filterId || receipt.filterId!==filterId || receipt.stateSha256!==state.stateSha256
        || state.completion.status!=='complete') throw Error('会议决定不完整');
    const evidence=path.join(runtime,'conference-filter-evidence-runs',run);
    const proof=read(path.join(evidence,'evidence-catalog.json'));
    const catalog=read(path.join(runtime,'conference-discovery-catalogs',venue+'.json'),state.input.catalogSha256);
    if (proof.catalogSha256!==state.input.evidence.catalogSha256) throw Error('证据目录不匹配');
    const selected=new Set(receipt.included.map(r=>r.paperId));
    const byName=new Map(), byId=new Map();
    for (const item of proof.members) {
        if (!/^items\/[a-f0-9]{64}\/evidence-receipt\.json$/.test(item.receiptPath)) throw Error('取证位置不合法');
        if (byId.has(item.paperId)) throw Error('重复会议身份');
        byId.set(item.paperId,item);
    }
    if (byId.size!==catalog.members.length || byId.size!==Object.keys(state.decisions).length) throw Error('会议全集不符');
    for (const member of catalog.members) {
        const identity=require('./lib/paper-identity').canonicalConferencePaperId(catalog.conference,member.identity);
        const decision=state.decisions[identity], item=byId.get(identity);
        if (!item || !['included','excluded'].includes(decision.status)
            || selected.has(identity)!==(decision.status==='included')) throw Error('选择回执不一致');
        const key=links.titleKey(member.title);
        if (!byName.has(key)) byName.set(key,[]);
        byName.get(key).push({member,identity,decision,item});
    }
    const dates=new Set(), skipped=[], matches=[], ids=new Set();
    let total=0;
    const folders=fs.readdirSync(path.join(data,'archive')).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort().map(d=>path.join(data,'archive',d)).concat(path.join(data,'current'));
    for (const dir of folders) {
        const file=path.join(dir,'filter-decisions.json');
        if (!fs.existsSync(file)) continue;
        const saved=read(file), date=saved.batchDate;
        if (!saved.stats.complete) {skipped.push(date);continue;}
        const raw=read(path.join(dir,'raw-candidates.json'));
        if (dates.has(date) || raw.batchDate!==date || raw.batchId!==saved.batchId
            || raw.papers.length!==Object.keys(saved.decisions).length) throw Error('日更集合或批次不匹配 '+date);
        dates.add(date);
        const seen=new Set();
        for (const p of raw.papers) {
            const original=p.arxivId || p.paper_id || p.id;
            const id=original.replace(/v\d+$/,'');
            const decision=saved.decisions[id];
            if (seen.has(id) || typeof decision?.related!=='boolean' || decision.retryable || decision.fallback) throw Error('非正式决定 '+id);
            seen.add(id); ids.add(id); total++;
            for (const other of byName.get(links.titleKey(p.title)) || []) {
                matches.push({p,original,id,date,decision,other});
            }
        }
    }
    const pages=pageIndex(posts,dates,venue);
    const pairs=matches.map(({p,original,id,date,decision,other})=>{
        const {member,item,identity,decision:conference}=other;
        const receiptFile=path.join(evidence,item.receiptPath);
        const evidenceRow=read(receiptFile,item.receiptFileSha256);
        const dir=path.dirname(receiptFile);
        const metadata=read(path.join(dir,'metadata.json')).metadataRecord;
        const pdfHash=hash(fs.readFileSync(path.join(dir,'paper.pdf')));
        if (member.match.candidates.length!==1 || pdfHash!==member.match.candidates[0].sha256
            || metadata.id!==member.identity.value || metadata.title!==member.title || evidenceRow.paperId!==identity
            || evidenceRow.discovery.pdfSha256!==pdfHash) throw Error('会议取证与题名或PDF不符 '+identity);
        const day=decision.related ? pages.get('arxiv:'+id) : undefined;
        return links.propose({identity:'arxiv:'+original+'@'+date,baseId:id,versionedId:original,date,
            accepted:decision.related,title:p.title,authors:p.authors,sourceSha256:hash(JSON.stringify(p)),
            links:[p.absLink,p.hf_github_repo].filter(Boolean), reason:decision.reason,...day},
        {identity,title:member.title,authors:metadata.authors,accepted:conference.status==='included',
            links:[metadata.recordUrl,metadata.pdfUrl].filter(Boolean),sourceSha256:pdfHash,
            reason:conference.reason,...pages.get(identity)});
    });
    const qualified=pairs.filter(p=>p.sameAuthors);
    const both=qualified.filter(p=>p.left.accepted && p.right.accepted);
    const titles=source=>new Set([...pages.entries()].filter(([id])=>id.startsWith(source)).map(([,p])=>links.normalize(p.pageTitle)));
    const daily=titles('arxiv:'), conf=titles('conference:');
    return {dailyBatches:dates.size,skipped,total,uniqueDaily:ids.size,conferenceMembers:byId.size,
        exactNormalized:pairs.filter(p=>links.normalize(p.left.title)===links.normalize(p.right.title)).length,
        normalized:pairs.length,orderedAuthors:qualified.length,both:both.length,
        reversePageTitles:[...daily].filter(k=>conf.has(k)).length,
        splitThresholds:[7,8].map(t=>both.filter(({left:l,right:r})=>Number.isFinite(l.score)&&Number.isFinite(r.score)
            && (l.score>=t)!==(r.score>=t)).length),
        ...links.summarize(pairs,reviews,threshold)};
}
module.exports={audit};
if (require.main===module) {
    const [data,posts,filterId,reviewFile]=process.argv.slice(2);
    const reviews=reviewFile ? strictJson(fs.readFileSync(reviewFile),'关联处置') : {};
    console.log(JSON.stringify(audit({data,posts,filterId,reviews})));
}
