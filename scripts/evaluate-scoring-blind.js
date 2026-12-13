'use strict';
const { check, distinctReviewers, ordered, mean, pairedInterval, readExperiment } = require('./lib/evaluation-statistics');
const { stableSha256, sha256 } = require('./lib/paper-identity');
const rubric = require('../config/scoring-rubric.json');
const groups = Object.keys(rubric.documentTypes).filter(t=>t!=='理论研究');
const arms = ['source','neutral','draft'];
const dims = rubric.dimensionDisplayOrder;
function sample(papers, seed) {
    check(Array.isArray(papers) && new Set(papers.map(p=>p.id)).size === papers.length,'论文编号缺失或重复');
    return groups.flatMap(type=>{
        const pool = ordered(papers.filter(p=>p.type===type),seed,p=>p.id);
        check(pool.length>=4 && pool.every(p=>p.id && typeof p.reviewed==='boolean'),type+' 样本或复审状态不完整');
        const picks = [];
        for (const reviewed of [true,false]) picks.push(...pool.filter(p=>p.reviewed===reviewed).slice(0,2));
        return [...picks,...pool.filter(p=>!picks.includes(p))].slice(0,4);
    });
}
function plan({papers,seed,model,budget}) {
    check(typeof seed==='string' && seed && typeof model==='string' && model && Number.isSafeInteger(budget) && budget>0,'需固定种子、模型和预算');
    const selected=sample(papers,seed);
    const key=[], requests=[];
    for (const p of selected) {
        check(typeof p.source==='string' && p.source.trim() && sha256(p.source)===p.sourceSha256,'原文摘要不符');
        // Research prose can legitimately contain confidence intervals and fractions.
        check(!/(?:rank_bucket|rubric_version|评分理由|总分)["'”]?\s*[:：=]/iu.test(p.source),'原文材料含旧评分字段');
        check([p.neutral,p.draft].every(s=>typeof s==='string' && s.trim()) &&
            Array.from(p.neutral).length===Array.from(p.draft).length,'缺中性复述或两段长度不一致');
        check(!/(?:总分|评分理由|rank_bucket|confidence|rubric_version|前(?:10|25|50)%|后50%|[0-9]\s*\/\s*10\b)/iu.test(
            p.draft+'\n'+p.neutral),'复述含旧评分痕迹');
        for (const arm of arms) for (const hint of [false,true]) for (let trial=1;trial<=3;trial++) {
            const body={source:p.source, context:arm==='source'?'':p[arm], typeHint:hint?p.type:null, budget,model};
            const token=stableSha256([seed,p.id,arm,hint,trial,body]);
            requests.push({token,body});
            key.push({token,id:p.id,arm,hint,trial,reviewed:p.reviewed,sourceSha256:p.sourceSha256,bodySha256:stableSha256(body)});
        }
    }
    return {mode:'plan',requests:ordered(requests,seed,r=>r.token),key,requestsSent:0,
        sample:selected.map(({id,type,reviewed})=>({id,type,reviewed}))};
}
function report(input) {
    const {key,sample}=plan(input);
    const {judgments,seed}=input;
    const byToken=new Map(judgments.map(x=>[x.token,x]));
    check(byToken.size===key.length && judgments.length===key.length,'条件缺失或有重复响应，不作配对推断');
    const records=key.map(k=>{
        const j=byToken.get(k.token);
        check(j && j.bodySha256===k.bodySha256 && j.sourceSha256===k.sourceSha256 &&
            Object.hasOwn(rubric.documentTypes,j.type),'评判与请求不匹配');
        check(typeof j.agree==='boolean' && distinctReviewers(j.reviewers,!j.agree,j.arbiter),
            '须由两人分别核验，分歧另裁');
        check(Number.isSafeInteger(j.claims) && j.claims>0 && Number.isSafeInteger(j.errors) && j.errors>=0 &&
            j.errors<=j.claims && Array.isArray(j.evidence) && j.evidence.length && j.evidence.every(e=>typeof e==='string' && e.trim()) && Number.isFinite(j.cost) && j.cost>=0,'事实、出处或费用不完整');
        check(dims.every(d=>Number.isInteger(j.scores?.[d]*10) && Number.isFinite(j.scores[d]) &&
            j.scores[d]>=0 && j.scores[d]<=10) && rubric.openSourceDimension.anchors.includes(j.scores.openSource),'八维分数无效');
        const total=require('./lib/scoring-rubric').calculateWeightedTotal(j.type,j.scores).total;
        return {...k, ...{type:j.type, scores:j.scores,total,error:j.errors/j.claims,cost:j.cost}};
    });
    const pairs=[];
    for (const [left,right,axis] of [
        ...[false,true].flatMap(h=>[['source','neutral',h],['neutral','draft',h]]),
        ...arms.map(a=>[a,a,'hint'])]) {
        const stats=sample.map(({id})=>{
            const group=records.filter(r=>r.id===id);
            const rows=(arm,hint)=>group.filter(r=>r.arm===arm && r.hint===hint);
            const a=rows(left,axis==='hint'?false:axis), b=rows(right,axis==='hint'?true:axis);
            const avg=f=>mean(a.map((row,i)=>f(row,b[i])));
            return {error:avg((x,y)=>y.error-x.error),typeChanged:avg((x,y)=>Number(x.type!==y.type)),
                crossed:avg((x,y)=>Number([6,7,7.5,8,8.5].some(t=>(x.total>=t)!==(y.total>=t)))),
                ...Object.fromEntries(dims.map(d=>[d,avg((x,y)=>y.scores[d]-x.scores[d])]))};
        });
        pairs.push({left,right,axis,metrics:Object.fromEntries(Object.keys(stats[0]).map(k=>[k,pairedInterval(stats.map(x=>x[k]),seed)]))});
    }
    const conditions=arms.flatMap(arm=>[false,true].map(hint=>{
        const subset=records.filter(r=>r.arm===arm && r.hint===hint);
        return {arm,hint,runs:subset.length,errorRate:mean(subset.map(r=>r.error)),cost:subset.reduce((s,r)=>s+r.cost,0)};
    }));
    return {mode:'analysis',model:input.model,sample,pairs,conditions,
        disputes:judgments.filter(j=>!j.agree).length,cost:records.reduce((s,r)=>s+r.cost,0),requestsSent:0};
}
function evaluate(input) { return input.judgments ? report(input) : plan(input); }
if (require.main===module) readExperiment(evaluate);
module.exports={sample,plan,report,evaluate};
