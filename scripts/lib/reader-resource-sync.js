'use strict';
const codec = require('./protocol-codec');

const crypto = require('node:crypto');
const { parseAnalysis } = require('../utils.js');
const { stableHash } = require('./fresh-rewrite-run.js');
const { scoringAuditBindsFinalAnalysis, hasValidIntegratedApiReaderRecords } = require('../analysis-engine.js');
const { paperSourceQuoteBindsOriginalUrl } = require('./reader-resource-binding.js');
const CONTRACT = 'reader-resource-availability-sync';
const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const identityBody = identity => { const { identitySha256, ...body } = identity || {}; return body; };
const protectedReaderKeys = ['apiReaderArticle','apiReaderPlan','apiReaderFigures','apiReaderAuthors','apiReaderResources',
    'apiReaderArticleSha256','apiReaderPlanSha256'];

function readerResourceIdentityRebind(paper, manifest, resources) {
    const stage = manifest.stages.apiReaderArticle;
    if (stage?.status !== 'complete' || hasValidIntegratedApiReaderRecords(paper)) return null;
    if (stage.resourceCount !== resources.resources.length) {
        throw new Error('读者文章与正式分析的绑定无效，不能仅靠同步资源状态修复。');
    }
    const reboundStages = structuredClone(manifest.stages);
    reboundStages.apiReaderArticle.resourceIdentitySha256 = resources.identitySha256;
    const rebound = {
        ...paper,
        analysisManifest: { ...manifest, stages: reboundStages }
    };
    if (!hasValidIntegratedApiReaderRecords(rebound)) {
        throw new Error('读者文章与正式分析的绑定无效，不能仅靠同步资源状态修复。');
    }
    return {
        ...codec.recordHeader('reader-resource-identity-rebind', 'reader-resource-identity-rebind'),
        previousIdentitySha256: stage.resourceIdentitySha256,
        currentIdentitySha256: resources.identitySha256,
        resourceCount: resources.resources.length
    };
}

function normalizeRestoredDerivedParsed(paper) {
    const manifest = paper?.analysisManifest, scoring = manifest?.stages?.scoringAudit;
    const originalParsed = parseAnalysis(paper?.analysis);
    const scoreFields = ['score','documentType','innovationScore','technicalRigorScore','experimentalSufficiencyScore',
        'clarityScore','impactScore','openSourceScore','reproducibilityScore','engineeringScore','scoringReason'];
    if (!paper?.parsed || !originalParsed
        || !scoreFields.some(field => stableHash(paper.parsed[field] ?? null)
            !== stableHash(originalParsed[field] ?? null))) return false;
    const restored = Array.isArray(paper.staleSnapshotRecoveryHistory)
        && paper.staleSnapshotRecoveryHistory.some(entry => entry?.contract === 'stale-analysis-snapshot-restore-v1'
            && typeof entry.restoredAt === 'string' && entry.restoredAt.trim());
    const finalScoreText = String(scoring?.finalScore ?? '').trim();
    const parsedScoreText = String(originalParsed?.score ?? '').trim();
    const finalScoreNumber = Number(finalScoreText), parsedScoreNumber = Number(parsedScoreText);
    const scoreMatches = Boolean(finalScoreText && parsedScoreText
        && (Number.isFinite(finalScoreNumber) && Number.isFinite(parsedScoreNumber)
            ? finalScoreNumber === parsedScoreNumber : finalScoreText === parsedScoreText));
    if (!restored || !parsedScoreText || scoring?.status !== 'complete'
        || scoring.outputAnalysisSha256 !== sha(paper.analysis)
        || scoring.auditSha256 !== stableHash(scoring.audit)
        || !scoringAuditBindsFinalAnalysis(paper)
        || !scoreMatches
        || typeof scoring.audit?.documentType !== 'string'
        || scoring.audit.documentType !== originalParsed.documentType) return false;
    // The validated stale-snapshot restore used to leave the derived parsed
    // view from the pre-restore body. Rebuild only that derived view from the
    // bound scoring analysis after proving its score audit matches; never
    // change the analysis, score or audit.
    paper.parsed = originalParsed;
    if (typeof originalParsed.scoringRubricVersion === 'string' && originalParsed.scoringRubricVersion.trim())
        paper.scoringRubricVersion = originalParsed.scoringRubricVersion;
    return true;
}

function alignRestoredOpenSourceResourceBinding(paper) {
    const manifest = paper?.analysisManifest, stage = manifest?.stages?.openSourceScan;
    const resources = paper?.apiReaderResources;
    const restored = Array.isArray(paper?.staleSnapshotRecoveryHistory)
        && paper.staleSnapshotRecoveryHistory.some(entry => entry?.contract === 'stale-analysis-snapshot-restore-v1'
            && typeof entry.restoredAt === 'string' && entry.restoredAt.trim());
    const format = require('./reader-identity-format');
    if (!restored || stage?.status !== 'complete' || !resources
        || !format.hasIdentity(resources, 'resources')
        || resources.identitySha256 !== stableHash(identityBody(resources))
        || !format.openSourceBinding(stage, resources)
        || stage.resourceEvidenceSha256 === resources.identitySha256) return false;
    stage.resourceEvidenceSha256 = resources.identitySha256;
    return true;
}

function rebindReaderResourcesFromVerifiedBundle(paper, sourceDetails, resourceIdentitySha256) {
    const engine = require('../analysis-engine.js'), deep = require('../deep-analyzer.js');
    const format = require('./reader-identity-format');
    const quoteBinding = require('./reader-resource-binding');
    const fail = message => { throw new Error(`Reader 资源身份重绑未通过：${message}`); };
    if (!engine.paperAnalysisLockHeld(paper)) fail('须持真实论文锁');
    if (!/^[a-f0-9]{64}$/.test(String(resourceIdentitySha256 || ''))) fail('资源身份 SHA 不合法');
    const sourceText = String(sourceDetails?.text || '');
    if (!sourceText || sha(sourceText) !== paper.sourceSha256
        || sha(sourceText) !== paper.analysisManifest?.sourceAcquisition?.sourceSha256
        || !engine.hasValidIntegratedApiReaderRecords(paper)
        || Object.hasOwn(paper, 'analysisFactReviewObligation')
        || paper.latestAnalysisAttemptError) fail('当前稿或封存来源不是完整成功记录');
    const matches = (paper.apiReaderFailedBundleHistory || []).filter(packet => {
        const resources = packet?.fields?.apiReaderResources;
        return resources?.identitySha256 === resourceIdentitySha256
            && packet.sourceSha256 === paper.sourceSha256
            && resources.sourceTextSha256 === paper.sourceSha256;
    });
    const unique = new Map(matches.map(packet => [stableHash(packet.fields.apiReaderResources), packet]));
    if (unique.size !== 1) fail('已保存失败资源束不唯一或不存在');
    const resources = [...unique.values()][0].fields.apiReaderResources;
    if (!format.hasIdentity(resources, 'resources')
        || resources.identitySha256 !== stableHash(identityBody(resources))
        || !Array.isArray(resources.resources) || !resources.resources.length) fail('资源身份头或摘要不合法');
    deep.replayVerifiedReaderResourceIdentity(resources, sourceText);
    for (const item of resources.resources) {
        if (!quoteBinding.resourceClassificationIsCurrent(item, sourceText)
            || (item.origin === 'paper_source' && !sourceText.includes(item.sourceQuote))) fail('资源分类或逐字引文不合法');
        if (item.origin === 'validated_demo') {
            const links = paper.analysisManifest?.stages?.demoLinkScan?.discoveredLinks;
            if (!Array.isArray(links) || !links.includes(item.originalUrl)) fail('Demo 链接未在原扫描记录中');
        }
    }
    const stage = paper.analysisManifest?.stages?.openSourceScan;
    if (stage?.status !== 'complete' || !format.openSourceBinding(stage, resources)) fail('资源与既有 openSourceScan 契约不同');
    const currentResources = paper.apiReaderResources;
    if (stage.resourceEvidenceSha256 !== currentResources?.identitySha256) fail('当前上游资源绑定已不一致');
    if (deep.applyApiReaderResourceAvailability(paper.analysis, resources) !== paper.analysis) fail('资源摘要与固定核心正文不一致');
    deep.enforceReaderResourceClaims(deep.readerResourceClaimDraftFromArticle(paper.apiReaderPlan, paper.apiReaderArticle),
        resources, sourceText);
    const updated = structuredClone(paper);
    const reader = updated.analysisManifest.stages.apiReaderArticle;
    Object.assign(updated.analysisManifest.stages.openSourceScan, format.assignOpenSourceBinding({ ...stage }, resources));
    updated.analysisManifest.stages.openSourceScan.resourceEvidenceSha256 = resources.identitySha256;
    updated.apiReaderResources = structuredClone(resources);
    reader.resourceIdentitySha256 = resources.identitySha256;
    reader.resourceCount = resources.resources.length;
    if (Object.hasOwn(reader, 'readerIdentityProtocols'))
        Object.assign(reader, format.stageFields(updated.apiReaderAuthors, resources));
    if (!engine.hasValidIntegratedApiReaderRecords(updated) || !engine.isSuccessfulAnalysisRecord(updated)) {
        fail('重绑后的完整集成记录或成功资格未通过');
    }
    const left = structuredClone(paper), right = structuredClone(updated);
    left.apiReaderResources = right.apiReaderResources = null;
    left.analysisManifest.stages.openSourceScan.resourceEvidenceSha256 = null;
    right.analysisManifest.stages.openSourceScan.resourceEvidenceSha256 = null;
    left.analysisManifest.stages.apiReaderArticle.resourceIdentitySha256 = null;
    right.analysisManifest.stages.apiReaderArticle.resourceIdentitySha256 = null;
    left.analysisManifest.stages.apiReaderArticle.resourceCount = null;
    right.analysisManifest.stages.apiReaderArticle.resourceCount = null;
    const rightProtocols = right.analysisManifest.stages.apiReaderArticle.readerIdentityProtocols;
    left.analysisManifest.stages.apiReaderArticle.readerIdentityProtocols = null;
    right.analysisManifest.stages.apiReaderArticle.readerIdentityProtocols = null;
    if (stableHash(left) !== stableHash(right)) fail('重绑改变了允许派生绑定以外的字段');
    if (updated.apiReaderResources.identitySha256 !== resourceIdentitySha256
        || stableHash(updated.apiReaderResources) === stableHash(paper.apiReaderResources)) fail('资源身份未按指定核验束更新');
    if (Object.hasOwn(paper.analysisManifest.stages.apiReaderArticle, 'readerIdentityProtocols')
        && stableHash(rightProtocols) !== stableHash(format.stageFields(paper.apiReaderAuthors, resources).readerIdentityProtocols)) {
        fail('Reader 身份协议派生字段不受支持');
    }
    return updated;
}

// 根据已保存并通过核验的资源记录更新正文中的可达状态，不联网、不调用模型，也不改变评分。
// 本函数只修改传入的论文对象，锁和文件保存由调用方负责。资源状态若影响评分依据，
// 必须重新审查评分，不能只改绑定记录来继续发布。
function synchronizeReaderResourceAvailability(paper, sourceDetails, options = {}) {
    const deep = require('../deep-analyzer.js');
    const sourceText = String(sourceDetails?.text || '');
    const resources = paper?.apiReaderResources;
    const manifest = paper?.analysisManifest;
    if (!paper || typeof paper.analysis !== 'string' || manifest?.stages?.scoringAudit?.status !== 'complete'
        || manifest.stages.scoringAudit.auditSha256
            !== stableHash(manifest.stages.scoringAudit.audit)
        || !scoringAuditBindsFinalAnalysis(paper)
        || !sourceText || sha(sourceText) !== paper.sourceSha256
        || sha(sourceText) !== manifest.sourceAcquisition?.sourceSha256
        || !require('./reader-identity-format').hasIdentity(resources, 'resources')
        || resources.sourceTextSha256 !== paper.sourceSha256
        || resources.identitySha256 !== stableHash(identityBody(resources))
        || !Array.isArray(resources.resources) || resources.resources.some(resource => (
            resource.sourceQuoteSha256 !== sha(resource.sourceQuote)
            || (resource.origin === 'paper_source'
                ? !sourceText.includes(resource.sourceQuote) || !paperSourceQuoteBindsOriginalUrl(resource, sourceText)
                : resource.origin !== 'validated_demo'
                    || !manifest.stages.demoLinkScan?.discoveredLinks?.includes(resource.originalUrl))
        ))
        || manifest.stages.openSourceScan?.resourceEvidenceSha256 !== resources.identitySha256) {
        throw new Error('评分审查、全文或资源核验记录未通过同步前检查。');
    }
    const originalParsed = parseAnalysis(paper.analysis);
    const scoreFields = ['score','documentType','innovationScore','technicalRigorScore','experimentalSufficiencyScore',
        'clarityScore','impactScore','openSourceScore','reproducibilityScore','engineeringScore','scoringReason'];
    if (paper.parsed && scoreFields.some(field => stableHash(paper.parsed[field] ?? null)
        !== stableHash(originalParsed?.[field] ?? null)) && !normalizeRestoredDerivedParsed(paper)) {
        throw new Error('已保存的解析评分、文档类型或评分理由与重新解析正文的结果不同；请先重新审查评分。');
    }
    const updatedAnalysis = deep.applyApiReaderResourceAvailability(paper.analysis, resources);
    // 如果同步后的正文与原文相同，就返回原对象，不尝试修复读者文章的绑定。
    // 最终是否可以继续使用这份记录，仍由调用方的正式分析校验决定。
    if (updatedAnalysis === paper.analysis) {
        if (options.preserveUpstream === true && !hasValidIntegratedApiReaderRecords(paper)) {
            throw new Error('保留 Reader 上游需要原评分与当前 Reader 的完整绑定仍然有效。');
        }
        return paper;
    }
    const readerIdentityRebind = readerResourceIdentityRebind(paper, manifest, resources);
    const updatedParsed = parseAnalysis(updatedAnalysis);
    for (const field of ['hasCode','hasModel','hasDataset']) {
        if (originalParsed?.[field] !== updatedParsed?.[field]) {
            throw new Error(`资源状态更新会改变 ${field}；必须重新审查评分。`);
        }
    }
    const withoutOpenSource = parsed => { const { opensource, ...rest } = parsed || {}; return rest; };
    if (stableHash(withoutOpenSource(originalParsed)) !== stableHash(withoutOpenSource(updatedParsed))) {
        throw new Error('资源状态更新会改变开源详情以外的解析结果，不能仅靠同步资源状态继续。');
    }
    const beforeReader = stableHash(Object.fromEntries(protectedReaderKeys.map(key => [key, paper[key]])));
    const audit = manifest.stages.scoringAudit.audit;
    const auditSha = stableHash(audit);
    const checkpointChanges = [];
    const checkpoints = { ...(paper.analysisStageCheckpoints || {}) };
    const syncCheckpoint = (value, name) => {
        const updated = deep.applyApiReaderResourceAvailability(value, resources);
        const oldParsed = parseAnalysis(value), nextParsed = parseAnalysis(updated);
        if (stableHash(withoutOpenSource(oldParsed)) !== stableHash(withoutOpenSource(nextParsed))) {
            throw new Error(`资源状态更新会改变检查点 ${name} 中开源详情以外的解析结果。`);
        }
        if (updated !== value) checkpointChanges.push({ path: name, beforeSha256: sha(value), afterSha256: sha(updated) });
        return updated;
    };
    for (const stage of ['scoringAudit','apiReaderArticle','imageSupplement']) {
        if (typeof checkpoints[stage] === 'string') checkpoints[stage] = syncCheckpoint(checkpoints[stage], `analysisStageCheckpoints.${stage}`);
    }
    let checkpoint;
    if (typeof paper.analysisCheckpoint === 'string') {
        const terminal = new Set([paper.analysis, ...['scoringAudit','apiReaderArticle','imageSupplement']
            .map(stage => paper.analysisStageCheckpoints?.[stage]).filter(value => typeof value === 'string')]);
        if (!terminal.has(paper.analysisCheckpoint)) throw new Error('当前活动检查点不是正式正文或允许更新的最终阶段正文，不能同步资源状态。');
        checkpoint = syncCheckpoint(paper.analysisCheckpoint, 'analysisCheckpoint');
    }
    const stages = structuredClone(manifest.stages);
    if (readerIdentityRebind) {
        stages.apiReaderArticle.resourceIdentitySha256 = resources.identitySha256;
    }
    const beforeSha256 = sha(paper.analysis), afterSha256 = sha(updatedAnalysis);
    const scoringBefore = stages.scoringAudit.outputAnalysisSha256;
    if (scoringBefore === beforeSha256) stages.scoringAudit.outputAnalysisSha256 = afterSha256;
    else if (stages.imageSupplement?.status === 'complete' && stages.imageSupplement.outputAnalysisSha256 === beforeSha256) {
        stages.imageSupplement.outputAnalysisSha256 = afterSha256;
        const scoringCheckpoint = paper.analysisStageCheckpoints?.scoringAudit;
        if (typeof scoringCheckpoint === 'string' && sha(scoringCheckpoint) === scoringBefore) {
            stages.scoringAudit.outputAnalysisSha256 = sha(checkpoints.scoringAudit);
            stages.imageSupplement.inputAnalysisSha256 = stages.scoringAudit.outputAnalysisSha256;
        }
    } else throw new Error('评分审查与最终正文之间的哈希对应关系不符合要求，不能同步资源状态。');
    const provenance = { ...codec.recordHeader(CONTRACT, CONTRACT), executionKind: 'deterministic_resource_projection',
        sourceSha256: paper.sourceSha256, resourceIdentitySha256: resources.identitySha256,
        beforeAnalysisSha256: beforeSha256, afterAnalysisSha256: afterSha256,
        originalScoringOutputAnalysisSha256: scoringBefore, checkpointChanges, newApiRequests: 0,
        ...(readerIdentityRebind ? { readerResourceIdentityRebind: readerIdentityRebind } : {}) };
    stages.scoringAudit.resourceAvailabilitySynchronizations = [
        ...(stages.scoringAudit.resourceAvailabilitySynchronizations || []), provenance
    ];
    const next = { ...paper, analysis: updatedAnalysis, parsed: updatedParsed,
        analysisManifest: { ...manifest, stages },
        ...(paper.analysisStageCheckpoints ? { analysisStageCheckpoints: checkpoints } : {}),
        ...(checkpoint !== undefined ? { analysisCheckpoint: checkpoint } : {}) };
    if (stableHash(stages.scoringAudit.audit) !== auditSha
        || stableHash(Object.fromEntries(protectedReaderKeys.map(key => [key, next[key]]))) !== beforeReader
        || !scoringAuditBindsFinalAnalysis(next)) {
        throw new Error('同步资源状态后，评分审查内容、读者文章内容或阶段绑定未能保持要求。');
    }
    if (options.preserveUpstream === true) {
        // A saved paid Reader was generated from these exact upstream bytes.
        // Validate the usual projection, including unchanged scoring facts,
        // but do not rewrite its source analysis, score receipt or checkpoints.
        if (!scoringAuditBindsFinalAnalysis(paper) || !hasValidIntegratedApiReaderRecords(paper)) {
            throw new Error('保留 Reader 上游需要原评分与当前 Reader 的完整绑定仍然有效。');
        }
        return paper;
    }
    if (stages.apiReaderArticle?.status === 'complete' && !hasValidIntegratedApiReaderRecords(next)) {
        throw new Error('同步资源状态后，读者文章内容或阶段绑定未能保持要求。');
    }
    Object.assign(paper, next);
    return paper;
}

module.exports = { CONTRACT, normalizeRestoredDerivedParsed, alignRestoredOpenSourceResourceBinding, rebindReaderResourcesFromVerifiedBundle, synchronizeReaderResourceAvailability };
