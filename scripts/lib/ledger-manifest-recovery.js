'use strict';
// Narrow recovery for the 2026-12-23 interrupted in-flight checkpoint.
// No intermediate checkpoint bytes are invented: a frozen ledger record
// authenticates the completed 14-stage manifest for those five papers only.
const crypto = require('node:crypto');
const CONTRACT = 'daily-ledger-manifest-recovery-v1';
const FIELD = 'ledgerManifestRecoveryProof';
const HISTORY = 'ledgerManifestRecoveryHistory';
const LEDGER_FILE_SHA256 = 'b0bad15e3de030c59cf153baeb599c0e80b0a6149a0f5897368381bfaa8f3821';
const RUN_ID = 'd10b4bef-c0a7-4113-a049-5bda3aa7d7ca';
const FROZEN_RECORDS = Object.freeze({
    '2612.33359': Object.freeze({ record: '287a48c3a70297a9c6cdfc0d1d55e327f1a81a0d69e2e305c22be4c937a3f588', manifest: 'f9cfc76b687e598f1dc87063002bd71b9ce5d7bf4df731591a09f427eeb5e92a' }),
    '2612.33695': Object.freeze({ record: '715596379948886e357295b8217a81d6f0c62297323f18e1a55eddb0551d6c22', manifest: '49d7e670ef8dff6ca2cdb24c074c9766c0b3f7172e6af30e02fea8fae744adb6' }),
    '2612.35372': Object.freeze({ record: 'd24eefd39d8eca81ec5bc005b70f6be7f44a9c8876426adf25300a0156b57e3e', manifest: '1b5050785481b676619d62e50aaff9e16569b530c92c2f6a36cc72809d06d4f9' }),
    '2612.33277': Object.freeze({ record: '7d609ba611d0a1146c758b9df318cab409037e8303bf39b33fb19836b704b7bc', manifest: '5f688ea3ed2a3103536947730955079c52f06aa53eba4343e33b2ba19852c065' }),
    '2612.35317': Object.freeze({ record: '9b14d28d9bf0b4533666d5a2b213411e3824c14e5b3772cdcde3e6bec2603c5e', manifest: '1c75b82dbfaac76665ab58164f963901f93f7b741388aa02c368606552dc78ef' }),
});
const STAGES = Object.freeze(['imageDiscovery', 'imageDownload', 'primaryAnalysis', 'openSourceScan', 'demoLinkScan', 'revision', 'tableRepair', 'methodRepair', 'structureRepair', 'tagSelection', 'coreSummaryRepair', 'scoringAudit', 'apiReaderArticle', 'imageSupplement']);
const TERMINAL = new Set(['complete', 'not_needed', 'skipped', 'no_candidates']);
const PROOF_KEYS = Object.freeze(['contract', 'ledgerFileSha256', 'paperId', 'runId', 'batchDate', 'recordSha256', 'manifestSha256', 'analysisSha256', 'parsedSha256', 'readerArticleSha256', 'readerPlanSha256', 'readerFiguresSha256', 'sourceSha256', 'finalScoringOutputSha256', 'recoveredAt']);
function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function stableFingerprint(value) {
    const normalize = item => {
        if (Array.isArray(item)) return item.map(normalize);
        if (!item || typeof item !== 'object') return item;
        return Object.fromEntries(Object.keys(item).sort().map(key => [key, normalize(item[key])]));
    };
    return sha(JSON.stringify(normalize(value)));
}
function normalizedId(value) { return String(value?.arxivId || value || '').replace(/v\d+$/, ''); }
function runnerId(paper) { return paper?.freshRewriteProvenance?.runId || paper?.analysisManifest?.freshRewriteProvenance?.runId || paper?.analysisManifest?.sourceAcquisition?.runId; }
function recoverable(paper, proof) {
    if (!paper || !proof || typeof proof !== 'object' || Array.isArray(proof)
        || Object.keys(proof).length !== PROOF_KEYS.length || PROOF_KEYS.some(key => !Object.hasOwn(proof, key))) return null;
    const id = normalizedId(paper);
    const frozen = FROZEN_RECORDS[id];
    if (!frozen || proof.contract !== CONTRACT || proof.paperId !== id
        || proof.ledgerFileSha256 !== LEDGER_FILE_SHA256 || proof.recordSha256 !== frozen.record
        || proof.runId !== RUN_ID || runnerId(paper) !== RUN_ID
        || paper.fetchBatchDate !== proof.batchDate
        || proof.manifestSha256 !== frozen.manifest
        || proof.sourceSha256 !== paper.sourceSha256
        || proof.sourceSha256 !== paper.analysisManifest?.sourceAcquisition?.sourceSha256
        || proof.finalScoringOutputSha256 !== proof.analysisSha256
        || typeof proof.recoveredAt !== 'string' || !proof.recoveredAt) return null;
    const exactRestoredState = stableFingerprint(paper.analysisManifest) === proof.manifestSha256
        && proof.analysisSha256 === sha(paper.analysis || '')
        && proof.parsedSha256 === stableFingerprint(paper.parsed)
        && proof.readerArticleSha256 === sha(paper.apiReaderArticle || '')
        && proof.readerPlanSha256 === stableFingerprint(paper.apiReaderPlan)
        && paper.apiReaderPlanSha256 === proof.readerPlanSha256
        && proof.readerFiguresSha256 === stableFingerprint(paper.apiReaderFigures)
        && proof.finalScoringOutputSha256 === paper.analysisManifest?.stages?.scoringAudit?.outputAnalysisSha256;
    // After the strict standalone scoring refresh actually succeeds, only the
    // scoring stage/analysis/parsed may evolve, under the signed scoring
    // receipt. The ledger proof remains the frozen baseline for this paper.
    const scoring = paper.analysisManifest?.stages?.scoringAudit;
    const recoveredCore = paper.analysisManifest?.stages?.coreSummaryRepair?.factReview;
    let completedScoringEvolution = false;
    if (!exactRestoredState && scoring?.status === 'complete' && scoring.scoringFactReview) {
        try {
            require('./daily-fact-review').validateProof(scoring.scoringFactReview);
            completedScoringEvolution = sha(paper.analysis || '') === scoring.outputAnalysisSha256
                && paper.analysisManifest?.stages?.coreSummaryRepair?.status === 'complete';
        } catch (_) { completedScoringEvolution = false; }
    }
    // Strict core-only repair can finish the core/summary/scoring/Reader layers
    // without a scoring-only receipt. Its new core proof still binds the
    // restored ledger baseline analysis as its input.
    if (!exactRestoredState && !completedScoringEvolution && scoring?.status === 'complete' && recoveredCore) {
        try {
            require('./daily-fact-review').validateProof(recoveredCore);
            completedScoringEvolution = sha(paper.analysis || '') === scoring.outputAnalysisSha256
                && paper.analysisManifest?.stages?.coreSummaryRepair?.status === 'complete'
                && recoveredCore.coreAnalysisSha256 === proof.analysisSha256;
        } catch (_) { completedScoringEvolution = false; }
    }
    if (!exactRestoredState && !completedScoringEvolution) return null;
    const history = paper[HISTORY];
    if (!Array.isArray(history) || !history.some(entry => entry?.contract === CONTRACT && entry?.status === 'complete'
        && entry?.proof && stableFingerprint(entry.proof) === stableFingerprint(proof))) return null;
    return proof;
}
function validateLedgerRecoveryProof(paper, options = {}) {
    const proof = paper?.[FIELD];
    const verified = recoverable(paper, proof);
    if (!verified) return false;
    if (options.plan && (normalizedId(paper) !== options.paperId || options.plan.runId !== RUN_ID
        || options.plan.batchDate !== proof.batchDate)) return false;
    return true;
}
function allowsMissingIntermediateCheckpoints(paper, stage) {
    if (!validateLedgerRecoveryProof(paper)) return false;
    if (stage === 'tagSelection' || stage === 'structureRepair' || stage === 'scoringAudit') return true;
    return false;
}
function fail(message) { const error = new Error(`受控ledger恢复被拒绝：${message}`); error.code = 'DAILY_LEDGER_MANIFEST_RESTORE_REJECTED'; error.retryable = false; throw error; }
function restorePaperFromLedger(paper, record, plan, options = {}) {
    const daily = require('./daily-fresh-source-plan');
    const facts = require('./daily-fact-review');
    const id = normalizedId(paper);
    if (!paper || !record || !plan || !FROZEN_RECORDS[id]) fail('不是冻结恢复名单中的论文');
    if (options.ledgerFileSha256 !== LEDGER_FILE_SHA256) fail('papers.json整文件SHA不匹配冻结ledger');
    if (normalizedId(record) !== id || daily.stableHash(record) !== stableFingerprint(record)
        || stableFingerprint(record) !== FROZEN_RECORDS[id].record) fail('ledger记录身份或内容摘要不匹配冻结值');
    if (plan.runId !== RUN_ID || plan.batchDate !== '2026-12-23'
        || record.freshRewriteProvenance?.runId !== RUN_ID || paper.freshRewriteProvenance?.runId !== RUN_ID
        || stableFingerprint(record.freshRewriteProvenance) !== stableFingerprint(paper.freshRewriteProvenance)
        || !daily.isPaperBoundToPlan(paper, plan)) fail('ledger与当前论文来源run/source provenance不同');
    const manifest = record.analysisManifest;
    if (!manifest || manifest.contract !== 'analysis-stage-manifest' || !manifest.stages || !manifest.contracts
        || stableFingerprint(manifest) !== FROZEN_RECORDS[id].manifest) fail('ledger manifest摘要不匹配');
    for (const stage of STAGES) {
        const value = manifest.stages[stage];
        if (!value || !TERMINAL.has(value.status)) fail(`ledger缺少终态阶段 ${stage}`);
        for (const proof of [value.factReview, value.scoringFactReview].filter(Boolean)) {
            try { facts.validateProof(proof); } catch (error) { fail(`阶段 ${stage} 原事实证明无效：${error.message}`); }
        }
    }
    if (Object.keys(manifest.stages).length !== STAGES.length || manifest.stages.scoringAudit.status !== 'complete') fail('ledger阶段集合或评分阶段不完整');
    if (record.analysis !== paper.analysis || !paper.parsed || daily.stableHash(record.parsed) !== stableFingerprint(paper.parsed)) fail('当前analysis或parsed与ledger字节不一致');
    if (record.apiReaderArticle !== paper.apiReaderArticle || record.apiReaderArticleSha256 !== sha(paper.apiReaderArticle)) fail('当前Reader正文与ledger字节不一致');
    if (record.apiReaderPlanSha256 !== paper.apiReaderPlanSha256 || paper.apiReaderPlanSha256 !== stableFingerprint(paper.apiReaderPlan)) fail('当前Reader计划绑定与ledger不一致');
    if (sha(record.analysis) !== manifest.stages.scoringAudit.outputAnalysisSha256 || record.sourceSha256 !== paper.sourceSha256) fail('最终评分输出或来源SHA不匹配');
    const engine = require('../analysis-engine');
    if (!engine.hasValidIntegratedApiReaderRecords({ ...paper, analysisManifest: manifest })) fail('当前Reader集成记录冷核未通过');
    if (record.sourceSha256 !== manifest.sourceAcquisition?.sourceSha256) fail('ledger来源SHA与manifest不同');
    const time = options.now || new Date().toISOString();
    const proof = {
        contract: CONTRACT, ledgerFileSha256: LEDGER_FILE_SHA256, paperId: id, runId: RUN_ID,
        batchDate: plan.batchDate, recordSha256: FROZEN_RECORDS[id].record,
        manifestSha256: FROZEN_RECORDS[id].manifest, analysisSha256: sha(record.analysis),
        parsedSha256: stableFingerprint(record.parsed), readerArticleSha256: sha(record.apiReaderArticle),
        readerPlanSha256: stableFingerprint(paper.apiReaderPlan), readerFiguresSha256: stableFingerprint(paper.apiReaderFigures),
        sourceSha256: record.sourceSha256, finalScoringOutputSha256: manifest.stages.scoringAudit.outputAnalysisSha256,
        recoveredAt: time,
    };
    const restored = structuredClone(paper);
    restored.analysisManifest = structuredClone(manifest);
    delete restored.analysisCheckpoint;
    delete restored.analysisStageCheckpoints;
    for (const field of ['latestAnalysisAttemptError', 'latestAnalysisAttemptAt', 'latestAnalysisAttemptErrorCode',
        'latestAnalysisAttemptErrorRetryable', 'latestAnalysisAttemptErrorCategory', 'latestAnalysisAttemptErrorStatus',
        'latestAnalysisAttemptErrorScope']) delete restored[field];
    if (restored.error === paper.latestAnalysisAttemptError) restored.error = null;
    restored[FIELD] = proof;
    restored[HISTORY] = [...(Array.isArray(paper[HISTORY]) ? paper[HISTORY] : []), { contract: CONTRACT, status: 'complete', proof, ledgerFileSha256: LEDGER_FILE_SHA256, restoredAt: time }];
    if (!validateLedgerRecoveryProof(restored, { plan, paperId: id })) fail('恢复后证明自验未通过');
    return restored;
}
module.exports = { CONTRACT, FIELD, HISTORY, LEDGER_FILE_SHA256, RUN_ID, FROZEN_RECORDS, STAGES, stableFingerprint, validateLedgerRecoveryProof, allowsMissingIntermediateCheckpoints, restorePaperFromLedger };
