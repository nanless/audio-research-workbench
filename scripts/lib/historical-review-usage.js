'use strict';

// 逐项核对本轮派发、收费记录与最终 Reader 采用的原始响应。
const fs=require('node:fs');
const path=require('node:path');
const { isUsageEventFormat,usagePaperKey }=require('./llm-usage');
const { reconcileUsage }=require('./usage-reconciliation');
const { listUsageLedgerFiles }=require('./llm-usage-ledger');
const { strictJson,readRegular }=require('./publication-file-primitives');
const { stableHash }=require('./historical-conference-page-projections');
const check=(ok,msg)=>{if(!ok)throw new Error('历史修订派发与费用不符：'+msg);};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function prove(events,dispatch,analysis) {
    check(uuid.test(dispatch.runId) && usagePaperKey(dispatch.paperId)
        && Number.isFinite(Date.parse(dispatch.createdAt)), '派发 ID 或时间无效');
    check(events.length>0 && events.every(e=>isUsageEventFormat(e) && e.runtime==='node' && e.workflow==='history'
        && e.runId===dispatch.runId && e.paperId===usagePaperKey(dispatch.paperId)
        && uuid.test(e.eventId) && Date.parse(e.at)>=Date.parse(dispatch.createdAt) && Date.parse(e.at)<=Date.now()
        && ['request_started','request','disposition'].includes(e.kind)), '费用归属或时间不符');
    check(new Set(events.map(e=>e.kind+'-'+e.eventId)).size===events.length, '重复费用记录');
    const {requests,summary,adoption}=reconcileUsage(events);
    check(summary.starts>0 && !summary.missingStart && !summary.openStarts && !summary.inconsistentIds
        && !summary.unmatchedDispositions && !summary.completedDispositions.conflicting
        && !summary.completedDispositions.ambiguous, '请求、终态或采纳不完整');
    const started=new Map(events.filter(e=>e.kind==='request_started').map(e=>[e.eventId,Date.parse(e.at)]));
    for (const response of requests.values()) {
        check(started.has(response.eventId) && started.get(response.eventId)<=Date.parse(response.at), '终态时刻无效');
    }
    const trace=analysis.analysisManifest?.stages?.apiReaderArticle?.candidateTrace;
    check(trace && /^[a-f0-9]{64}$/.test(trace.planSha256) && trace.planSha256===analysis.apiReaderPlanSha256
        && trace.articleSha256===analysis.apiReaderArticleSha256 && Array.isArray(trace.events),
        'Reader 采纳轨迹与子稿字节不符');
    const accepted=trace.events.filter(e=>e.kind==='response' && e.disposition==='accepted');
    // 末次模型响应被内容检查拒绝后，可经确定性规范化直接通过整篇校验；
    // 此时候选来自规范化，轨迹没有 accepted 响应但仍有唯一最终正文。
    const normalizedAfterRejection=trace.events.some(e=>e.kind==='normalization')
        && trace.events.some(e=>e.kind==='response' && e.disposition==='rejected');
    check(accepted.length===1 || (accepted.length===0 && normalizedAfterRejection), 'Reader 采纳不唯一');
    const readerStages=['apiReaderArticle','apiReaderRepair'];
    const completed=[...requests.values()].filter(e=>readerStages.includes(e.stage) && e.outcome==='completed');
    const recorded=trace.events.filter(e=>e.kind==='response');
    const decisions=events.filter(e=>e.kind==='disposition' && readerStages.includes(e.stage));
    check(completed.length===decisions.length && new Set(recorded.map(e=>e.eventId)).size===recorded.length
        && recorded.every(r=>completed.some(c=>c.eventId===r.eventId)), 'Reader 响应、处置或轨迹数量不符');
    for(const r of recorded) {
        const response=requests.get(r.eventId);
        const decision=decisions.find(e=>e.requestEventId===r.eventId);
        check(response?.outcome==='completed' && decision && Date.parse(decision.at)>=Date.parse(response.at)
            && readerStages.includes(r.stage) && decision.disposition===r.disposition && response.outputTextSha256===r.outputTextSha256
            && response.stage===r.stage && adoption(r.eventId)===r.disposition, 'Reader 轨迹未对应本次真实响应');
    }
    // 同一次派发内 Reader 阶段可因评分/资源指纹变化被整体失效并重建；
    // 重建前已结算的响应仍有真实处置与采纳记录，但不再属于最终候选轨迹。
    for(const response of completed) {
        const decision=decisions.find(e=>e.requestEventId===response.eventId);
        check(decision && Date.parse(decision.at)>=Date.parse(response.at)
            && decision.disposition===adoption(response.eventId)
            && decision.outputTextSha256===response.outputTextSha256, 'Reader 轨迹未对应本次真实响应');
    }
    const stages=new Set([...requests.values()].filter(e=>e.outcome==='completed').map(e=>e.stage));
    if(dispatch.action==='upstream') {
        check(stages.has('primaryAnalysis') && stages.has('scoringAudit'), '上游重分析缺主分析或评分请求');
        for(const stage of ['primaryAnalysis','scoringAudit']) {
            const updated=Date.parse(analysis.analysisManifest.stages[stage]?.updatedAt);
            check(updated<=Date.now() && [...requests.values()].some(e=>e.stage===stage
                && e.outcome==='completed' && Date.parse(e.at)<=updated),
                '主分析或评分早于本次派发');
        }
    } else check(dispatch.action==='reader' && !stages.has('primaryAnalysis') && !stages.has('scoringAudit'),
        '仅修 Reader 时发生了主分析或评分');
    return summary;
}
function receipt(root,dispatch,analysis) {
    const events=[], refs=[];
    for(const {file,relativePath} of listUsageLedgerFiles(root)) {
        if(fs.lstatSync(file).mtimeMs < Date.parse(dispatch.createdAt)-5000) continue;
        const record=readRegular(file,4*1024*1024);
        if(!record.bytes.includes(dispatch.runId))continue;
        const event=strictJson(record.bytes,path.basename(file));
        if(event.runId!==dispatch.runId)continue;
        events.push(event);
        refs.push({relativePath,fileSha256:record.sha256,eventId:event.eventId,kind:event.kind});
    }
    return {dispatchSha256:stableHash(dispatch),refs,summary:prove(events,dispatch,analysis)};
}
module.exports={prove,receipt};
