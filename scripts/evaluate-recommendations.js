'use strict';
const { check, ordered, mean, pairedInterval, readExperiment } = require('./lib/evaluation-statistics');
const { identitySha256, stableSha256, isSha256 } = require('./lib/paper-identity');

const tasks = ['code','deployment','method'];
function relevance(row, query) {
    if (query.task==='code') return row.authorCode === 'verified-files' && row.restricted === false;
    if (query.task==='deployment') return row.measured === true && row.device === query.device;
    return row.comparisonVerified === true;
}
function validQuery(q) {
    return typeof q.id==='string' && q.id && tasks.includes(q.task) &&
        Array.isArray(q.tags) && q.tags.length && q.tags.every(s=>typeof s==='string' && s) &&
        Number.isFinite(q.minScore) && q.minScore>=0 && q.minScore<=10 &&
        (q.task!=='deployment' || (typeof q.device==='string' && q.device));
}
function rank(rows, query, method) {
    check(validQuery(query),'查询缺少任务、直接标签、目标设备或分数线');
    const eligible=rows.filter(r=>r.score>=query.minScore && query.tags.every(k=>r.tags.includes(k)));
    const tie=(a,b)=>a.versionKey<b.versionKey?-1:a.versionKey>b.versionKey?1:0;
    const weight=r=>method==='evidence'?Number(relevance(r,query)):0;
    const score=r=>method==='calibrated'?r.suggestion:r.score;
    eligible.sort((a,b)=>weight(b)-weight(a)||score(b)-score(a)||tie(a,b));
    const seen=new Set();
    return eligible.filter(r=>{
        if (seen.has(r.group)) return false;
        seen.add(r.group);
        return true;
    }).slice(0,5);
}

function evaluate({seed,asOf,queries,versions,judgments,coverage}) {
    check(typeof seed==='string' && seed && Number.isFinite(Date.parse(asOf)),'需提供固定种子和截点');
    check(Array.isArray(queries) && queries.length && new Set(queries.map(q=>q.id)).size===queries.length,'查询重复或为空');
    const suggestions=new Map();
    if (coverage) {
        const {sha256,...body}=coverage;
        check(stableSha256(body)===sha256,'校准报告摘要不符');
        for (const r of coverage.papers) {
            if (r.eligible && r.consistentOpponents>=2 && Number.isFinite(r.suggestedScore)
                && r.suggestedScore>=0 && r.suggestedScore<=10) suggestions.set(r.paperId,r.suggestedScore);
        }
    }
    const methods=coverage?['original','evidence','calibrated']:['original','evidence'];
    const ids=new Set();
    const rows=versions.map(v=>{
        const identity=identitySha256(v.identity);
        check(typeof v.version==='string' && v.version && isSha256(v.recordSha256)
            && Array.isArray(v.tags) && Number.isFinite(v.score) && v.score>=0 && v.score<=10
            && Date.parse(v.observedAt)<=Date.parse(asOf),'版本、日期、原分或摘要无效');
        const versionKey=stableSha256([identity,v.version,v.recordSha256]);
        check(!ids.has(versionKey),'重复导读'); ids.add(versionKey);
        // A title collision never grants a cross-workflow association.
        const group=v.link?.confirmed===true && isSha256(v.link.evidenceSha256)
            ? 'link:'+v.link.evidenceSha256 : identity;
        const suggestion=suggestions.get(versionKey)??v.score;
        return {...v,versionKey,group,suggestion};
    });
    if (coverage) check(coverage.papers.every(p=>ids.has(p.paperId)),'校准对象需绑定同一导读版本，不能按标题或论文编号套用');
    const digest=stableSha256({seed,asOf,versions,queries,coverage:coverage?.sha256??null});
    const blind=[],key=[];
    for (const q of queries) {
        const unique=new Map(),lists={};
        for (const method of methods) lists[method]=rank(rows,q,method).map(r=>{
            const token=stableSha256([digest,q.id,r.versionKey]);
            unique.set(token,{token,query:q.id,task:q.task,tags:q.tags,device:q.device||null,
                source:r.identity.canonicalId,version:r.version,recordSha256:r.recordSha256});
            return {token,versionKey:r.versionKey,group:r.group,supported:relevance(r,q),
                reason:relevance(r,q)?({code:'已核作者代码文件',deployment:'有目标设备实测',method:'已核对同条件比较'})[q.task]:'仅满足查询与分数线'};
        });
        blind.push(...unique.values());
        key.push({query:q.id,task:q.task,lists});
    }
    if (!judgments) return {mode:'plan',digest,blind:ordered(blind,seed,x=>x.token),key};
    const labels=new Map(judgments.map(j=>[j.token,j]));
    check(labels.size===judgments.length && labels.size===blind.length,'评判缺失或重复');
    for (const r of blind) {
        const j=labels.get(r.token);
        check(j && Array.isArray(j.reviewers) && j.reviewers.length===2 && j.reviewers.every(x=>typeof x==='string'&&x)
            && j.reviewers[0]!==j.reviewers[1] && Array.isArray(j.votes) && j.votes.length===2 && j.votes.every(v=>typeof v==='boolean')
            && typeof j.falsePromise==='boolean','需双人盲判及错误承诺标记');
        if (j.votes[0]!==j.votes[1]) check(j.arbiter && !j.reviewers.includes(j.arbiter)
            && typeof j.verdict==='boolean','评判不一致，需第三人裁定');
    }
    const perQuery=key.map(({query,task,lists})=>{
        const metrics={};
        for (const [method,list] of Object.entries(lists)) {
            const js=list.map(r=>labels.get(r.token));
            const hits=js.filter(j=>j.votes[0]===j.votes[1]?j.votes[0]:j.verdict).length;
            metrics[method]={hits,precisionAtFive:hits/5,returned:list.length,
                falsePromises:js.filter((j,i)=>list[i].supported && j.falsePromise).length};
        }
        return {query,task,metrics,delta:metrics.evidence.precisionAtFive-metrics.original.precisionAtFive};
    });
    const byTask=tasks.map(task=>{
        const subset=perQuery.filter(q=>q.task===task);
        return {task,n:subset.length,summary:Object.fromEntries(methods.map(name=>{
            const ms=subset.map(q=>q.metrics[name]);
            return [name,{precisionAtFive:ms.length?mean(ms.map(x=>x.precisionAtFive)):null,
                emptyRate:ms.length?ms.filter(x=>!x.returned).length/ms.length:null,
                uniqueStudies:new Set(key.filter(q=>q.task===task).flatMap(q=>q.lists[name].map(x=>x.group))).size,
                falsePromises:ms.reduce((s,x)=>s+x.falsePromises,0)}];
        })),delta:subset.length?mean(subset.map(q=>q.delta)):null};
    });
    const overall=pairedInterval(perQuery.map(q=>q.delta),seed);
    return {mode:'analysis',digest,byTask,perQuery,overall,
        disputes:judgments.filter(j=>j.votes[0]!==j.votes[1]).length,
        pilotEligible:overall.ci95?.[0]>0 && byTask.every(t=>t.n>=10 && t.delta>=0 && t.summary.evidence.falsePromises===0)};
}
if (require.main===module) readExperiment(evaluate);
module.exports={rank,evaluate};
