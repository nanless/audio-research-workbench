'use strict';

// 锁内登记未完成的事实核查，完成前阻断原分析、汇总和发布。
const path = require('node:path');
const fs = require('node:fs');
const { strictJson, readRegular } = require('./publication-file-primitives');
const { stableHash } = require('./historical-conference-page-projections');
const sha = /^[a-fA-F0-9]{64}$/;
function rejectOpenPaper(paper) {
    if (!paper || Object.hasOwn(paper,'analysisFactReviewObligation') || paper.latestAnalysisAttemptError
        || paper.error) throw new Error('父稿仍有未结事实反馈或最新失败');
}
function filename(root, runId) {
    if (!path.isAbsolute(root) || !/^[a-f0-9-]{36}$/.test(runId)) throw new Error('历史恢复路径不合法');
    return path.join(root, runId, 'review-obligation.json');
}
function check(ok) {
    if(!ok) throw new Error('历史修订原据、采纳或费用记录漂移');
}
function json(file) {
    const saved=readRegular(file);
    return {...saved,value:strictJson(saved.bytes,file)};
}
function checkNoLostMarker(directory) {
    if (!fs.lstatSync(directory,{throwIfNoEntry:false})) return;
    for(const source of fs.readdirSync(directory)) {
        if (!sha.test(source)) continue;
        const proofs=path.join(directory,source,'review-corrections');
        if (!fs.lstatSync(proofs,{throwIfNoEntry:false})) continue;
        require('./historical-conference-page-projections').safeDirectory(proofs,'旧修订目录');
        for(const manifest of fs.readdirSync(proofs)) {
            if (!sha.test(manifest)) continue;
            for(const name of ['dispatch.json','ready.json']) {
                if (fs.lstatSync(path.join(proofs,manifest,name),{throwIfNoEntry:false})) {
                    throw new Error('历史拒稿已有派发或采纳证据，缺少锁内状态文件');
                }
            }
        }
    }
}
function verifyAccepted(root,state,archive=null) {
    const directory=path.join(root,state.runId,state.sourceRunIdentitySha256);
    const transaction=path.join(directory,'review-corrections',state.manifestSha256);
    const read=name=>json(path.join(transaction,name));
    const {receiptSha256,...receipt}=read('ready.json').value;
    const next=read('analysis.json');
    const entry=receipt.entry;
    const prior=read('parent-entry.json').value;
    const dispatch=read('dispatch.json').value;
    check(receiptSha256===state.receiptSha256 && stableHash(receipt)===state.receiptSha256
        && receipt.manifestSha256===state.manifestSha256 && stableHash(prior)===receipt.parentEntrySha256
        && prior.analysis.analysisFileSha256===state.parentFileSha256
        && read('parent-analysis.json').sha256===state.parentFileSha256
        && read('parent-recovery.json').sha256===prior.analysis.recovery.fileSha256
        && read('prior-budget.json').sha256===state.priorBudgetFileSha256
        && entry.runId===state.runId && entry.paperId===state.paperId
        && entry.source.sourceRunIdentitySha256===state.sourceRunIdentitySha256
        && entry.source.sourceSnapshotSha256===state.sourceSnapshotSha256
        && stableHash(entry)===state.acceptedEntrySha256
        && entry.analysis.analysisFileSha256===state.acceptedFileSha256
        && read('analysis-recovery.json').sha256===entry.analysis.recovery.fileSha256
        && next.sha256===state.acceptedFileSha256 && stableHash(next.value)===entry.analysis.analysisRecordSha256
        && readRegular(archive ? path.join(archive,'parent-analysis.json') : path.join(directory,'analysis.json')).sha256===state.acceptedFileSha256
        && readRegular(archive ? path.join(archive,'parent-recovery.json') : path.join(directory,'analysis-recovery.json')).sha256===entry.analysis.recovery.fileSha256
        && dispatch.runId===state.dispatchId && dispatch.paperId===state.paperId
        && dispatch.createdAt===state.startedAt && dispatch.manifestSha256===state.manifestSha256
        && dispatch.parentEntrySha256===receipt.parentEntrySha256 && dispatch.targetSha256===state.fulfilledTargetSha256
        && stableHash(dispatch)===receipt.usage.dispatchSha256);
    const usageRoot=require('../config').FILES.llmUsageDir;
    const ledger=require('./llm-usage-ledger');
    const events=receipt.usage.refs.map(ref=>{
        const absolute=path.join(usageRoot,ref.relativePath);
        check(path.relative(usageRoot,absolute)===ref.relativePath && ledger.isUsageLedgerFile(absolute,usageRoot));
        const record=json(absolute);
        check(record.sha256===ref.fileSha256 && record.value.eventId===ref.eventId && record.value.kind===ref.kind);
        return record.value;
    });
    const summary=require('./historical-review-usage').prove(events,dispatch,next.value);
    check(stableHash(summary)===stableHash(receipt.usage.summary));
}
function marker(root, runId) {
    const file = filename(root, runId);
    if (!fs.lstatSync(file,{ throwIfNoEntry:false })) {
        checkNoLostMarker(path.dirname(file));
        return null;
    }
    const record = readRegular(file);
    const { stateSha256, ...value } = strictJson(record.bytes, file);
    if (value.contract !== 'historical-direct-review-obligation-v1' || value.runId !== runId
        || !['pending','accepted'].includes(value.status) || stableHash(value) !== stateSha256
        || !Number.isSafeInteger(value.generation) || value.generation < 1 || !sha.test(value.manifestSha256)
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.dispatchId)
        || !sha.test(value.sourceRunIdentitySha256) || !sha.test(value.priorBudgetFileSha256)
        || (value.status==='pending' && !sha.test(value.analysisFactReviewObligation))
        || (value.status==='accepted' && (!sha.test(value.acceptedEntrySha256) || !sha.test(value.receiptSha256)))
        || !sha.test(value.parentFileSha256) || !sha.test(value.sourceSnapshotSha256)) throw new Error('历史拒稿状态无效');
    if (Object.hasOwn(value,'residualPriorSha256')) {
        const dir=path.join(root,runId,value.sourceRunIdentitySha256,'review-corrections',value.manifestSha256);
        const previous=json(path.join(dir,'prior-state.json'));
        const {stateSha256:oldSha,...parent}=previous.value;
        check(previous.sha256===value.residualPriorSha256 && oldSha===stableHash(parent)
            && parent.status==='accepted' && parent.runId===runId && parent.paperId===value.paperId
            && parent.generation===1 && value.generation===2
            && parent.sourceRunIdentitySha256===value.sourceRunIdentitySha256
            && parent.sourceSnapshotSha256===value.sourceSnapshotSha256
            && parent.acceptedFileSha256===value.parentFileSha256
            && parent.acceptedEntrySha256===stableHash(json(path.join(dir,'parent-entry.json')).value)
            && parent.dispatchId!==value.dispatchId && parent.manifestSha256!==value.manifestSha256);
        verifyAccepted(root,parent,dir);
    }
    if (value.status==='accepted') {
        check(!value.latestFailure && !Object.hasOwn(value,'analysisFactReviewObligation')
            && sha.test(value.fulfilledTargetSha256));
        verifyAccepted(root,value);
    }
    return { value, sha:record.sha256 };
}
function requireCurrent(root, runId, paperId, analysisFileSha256) {
    if (!root) return;
    const state = marker(root,runId)?.value;
    if (!state) return;
    if (state.status !== 'accepted' || Object.hasOwn(state,'analysisFactReviewObligation')
        || state.latestFailure || state.paperId !== paperId || !sha.test(state.acceptedFileSha256)
        || state.acceptedFileSha256 !== analysisFileSha256) throw new Error(paperId + ' 仍有未结事实义务或旧稿已经被替换');
}
module.exports = { rejectOpenPaper, filename, marker, requireCurrent };
