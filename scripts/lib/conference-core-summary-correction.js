'use strict';
// Operator-authored, source-evidence-bound corrections of the *core summary only*
// in a completed conference analysis. This module never edits blog pages or old
// analysis bytes: a fresh child execution is produced and the exact edits,
// sealed-source quotes and scoring-audit revalidation are recorded in its
// coreSummaryRepair stage. No model/network call is made here.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MANIFEST_CONTRACT = 'conference-core-summary-correction-manifest';
const PROVENANCE_CONTRACT = 'conference-core-summary-correction-v1';
const SCOPE_KIND = 'conference_core_summary_operator';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;

function fail(message) {
    throw Object.assign(new Error('会议核心摘要受控修正拒绝：' + message), {
        code: 'CONFERENCE_CORE_SUMMARY_CORRECTION_REJECTED', scope: 'run', retryable: false
    });
}

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function stable(value) {
    if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort()
            .filter(key => value[key] !== undefined)
            .map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
}

function stableSha256(value) { return sha256(stable(value)); }

function protectedParsedForCoreCorrection(value) {
    const out = structuredClone(value);
    delete out.summary;
    // registrySha256 only identifies which tag catalog the parser reported
    // against; it is not a tag assignment or a non-summary content change.
    // Compare the actual validation result and all ids unchanged.
    if (out.tagValidation && typeof out.tagValidation === 'object' && !Array.isArray(out.tagValidation)) {
        const { registrySha256, ...rest } = out.tagValidation;
        out.tagValidation = rest;
    }
    return out;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
    if (!isPlainObject(value) || Object.keys(value).sort().join('\0') !== keys.slice().sort().join('\0')) {
        fail(`${label} 字段不合法`);
    }
}

function coreSummaryOf(analysis) {
    // Same boundary as deep-analyzer.extractSectionByTitle('核心摘要'): the
    // section body without its heading, keeping every interior byte intact.
    const heading = '## 核心摘要';
    const start = analysis.indexOf(heading);
    if (start < 0) fail('分析正文缺少“## 核心摘要”章节');
    let bodyStart = start + heading.length;
    if (analysis[bodyStart] === '\r') bodyStart += 1;
    if (analysis[bodyStart] === '\n') bodyStart += 1;
    const rest = analysis.slice(bodyStart);
    const next = rest.search(/\n## /);
    return (next < 0 ? rest : rest.slice(0, next)).trim();
}

// Pure replay of operator edits. Each `before` must occur exactly once at the
// moment it is applied; no regex, wildcard or silent partial replacement.
function applyCoreEdits(summary, edits) {
    if (typeof summary !== 'string' || !summary.trim()) fail('原核心摘要为空');
    if (!Array.isArray(edits) || edits.length < 1 || edits.length > 8) fail('核心修正必须为 1–8 条显式编辑');
    let current = summary;
    for (let index = 0; index < edits.length; index += 1) {
        const edit = edits[index];
        exactKeys(edit, ['before', 'after', 'reason', 'evidence'], `edits[${index}]`);
        if (typeof edit.before !== 'string' || !edit.before.trim() || typeof edit.after !== 'string' || !edit.after.trim()) {
            fail(`edits[${index}] 缺少明确的替换前后文本`);
        }
        if (edit.before.length > 4000 || edit.after.length > 4000) fail(`edits[${index}] 超过单条替换边界`);
        if (typeof edit.reason !== 'string' || !edit.reason.trim() || edit.reason.length > 1000) fail(`edits[${index}] 缺少修正理由`);
        if (!Array.isArray(edit.evidence) || edit.evidence.length < 1 || edit.evidence.length > 8) fail(`edits[${index}] 缺少封存来源证据`);
        const parts = current.split(edit.before);
        if (parts.length !== 2) fail(`edits[${index}] 的原句在待修正位置出现 ${parts.length - 1} 次，必须唯一`);
        current = parts[0] + edit.after + parts[1];
    }
    if (current === summary) fail('修正后核心摘要没有变化');
    return current;
}

function validateEvidence(evidence, sourceText, label) {
    if (!Array.isArray(evidence) || evidence.length < 1) fail(`${label} 缺少来源证据`);
    for (const item of evidence) {
        if (!isPlainObject(item) || typeof item.quote !== 'string' || !item.quote.length) fail(`${label} 证据引文为空`);
        if (!Number.isSafeInteger(item.startUtf16) || !Number.isSafeInteger(item.endUtf16)
            || item.startUtf16 < 0 || item.endUtf16 <= item.startUtf16) fail(`${label} 证据偏移不合法`);
        if (typeof sourceText !== 'string' || sourceText.slice(item.startUtf16, item.endUtf16) !== item.quote) {
            fail(`${label} 证据引文不是封存全文在该 UTF-16 区间的原字节`);
        }
        if (item.note !== undefined && (typeof item.note !== 'string' || item.note.length > 500)) fail(`${label} 证据说明不合法`);
        const allowed = item.note === undefined ? ['startUtf16', 'endUtf16', 'quote'] : ['startUtf16', 'endUtf16', 'quote', 'note'];
        exactKeys(item, allowed, `${label} 证据`);
    }
}

function reverseEdits(afterCore, edits) {
    let current = afterCore;
    for (let index = edits.length - 1; index >= 0; index -= 1) {
        const edit = edits[index];
        const parts = current.split(edit.after);
        if (parts.length !== 2) return null;
        current = parts[0] + edit.before + parts[1];
    }
    return current;
}

function manifestFormat(record, index) {
    exactKeys(record, ['paperId', 'parentExecutionId', 'parentAnalysisFileSha256', 'parentRunFileSha256',
        'parentSourceFileSha256', 'childExecutionId', 'beforeSummarySha256', 'afterSummarySha256',
        'appliedAt', 'edits'], `records[${index}]`);
    if (typeof record.paperId !== 'string' || !record.paperId.startsWith('conference:')) fail('记录缺少规范会议论文 ID');
    if (!UUID.test(record.parentExecutionId || '') || !UUID.test(record.childExecutionId || '')
        || record.parentExecutionId === record.childExecutionId) fail('父/子执行 ID 不合法');
    for (const key of ['parentAnalysisFileSha256', 'parentRunFileSha256', 'parentSourceFileSha256',
        'beforeSummarySha256', 'afterSummarySha256']) {
        if (!SHA.test(record[key] || '')) fail(`记录 ${key} 不是 SHA-256`);
    }
    if (!Number.isFinite(Date.parse(record.appliedAt))) fail('记录 appliedAt 不是日期');
    if (!Array.isArray(record.edits) || record.edits.length < 1) fail('记录没有编辑');
}

function validateManifest(value, rawSha256) {
    exactKeys(value, ['contract', 'version', 'processId', 'conferenceId', 'stateFileSha256', 'stateSha256',
        'createdAt', 'instruction', 'records'], '清单');
    if (value.contract !== MANIFEST_CONTRACT || value.version !== 1) fail('清单合同或版本不符');
    if (!UUID.test(value.processId || '') || typeof value.conferenceId !== 'string' || !value.conferenceId) fail('清单会议/进程身份不符');
    if (!SHA.test(value.stateFileSha256 || '') || !SHA.test(value.stateSha256 || '') || !SHA.test(rawSha256 || '')) fail('清单状态绑定缺失');
    if (typeof value.instruction !== 'string' || !value.instruction.trim() || value.instruction.length > 4000) fail('清单缺少操作指令');
    if (!Number.isFinite(Date.parse(value.createdAt))) fail('清单 createdAt 不合法');
    if (!Array.isArray(value.records) || value.records.length < 1 || value.records.length > 15) fail('清单须覆盖 1–15 篇');
    const ids = new Set();
    for (let index = 0; index < value.records.length; index += 1) {
        const record = value.records[index];
        manifestFormat(record, index);
        if (ids.has(record.paperId)) fail('清单论文重复');
        ids.add(record.paperId);
    }
    return value;
}

function buildCorrectedRecord({ record, parentPaper, sourceText, manifest, manifestSha256, manifestPath,
                                sourceSnapshotSha256 = null }) {
    const deep = require('../deep-analyzer');
    const contract = require('../analysis-contract');
    const coreSummaryFormat = require('./core-summary-format');
    const beforeCore = deep.extractSectionByTitle(parentPaper.analysis, '核心摘要');
    const oldStage = parentPaper.analysisManifest?.stages?.coreSummaryRepair;
    const oldOrdinary = oldStage && ['complete', 'not_needed'].includes(oldStage.status)
        && oldStage.executionKind !== 'operator' && oldStage.sourceCoreCorrection === undefined;
    const oldControlled = oldStage && oldStage.status === 'complete' && oldStage.executionKind === 'operator'
        && oldStage.model === 'operator-local' && oldStage.protocol === 'local_operator'
        && oldStage.newApiRequests === 0 && oldStage.conferenceCoreSummaryCorrection?.contract === PROVENANCE_CONTRACT
        && oldStage.sourceCoreCorrection === undefined && oldStage.operatorProvenance === undefined
        && oldStage.operatorHistory === undefined;
    if (!oldOrdinary && !oldControlled) {
        fail('原核心阶段不是可受控修正的普通已完成阶段');
    }
    if (oldControlled) {
        const previousIssue = verifyStage(parentPaper, oldStage, { sourceText });
        if (previousIssue) fail('前一轮受控核心修正阶段已不能重放：' + previousIssue);
    }
    if (sha256(beforeCore) !== record.beforeSummarySha256) fail('修正前核心摘要 SHA 与清单不符');
    const afterCore = applyCoreEdits(beforeCore, record.edits);
    if (sha256(afterCore) !== record.afterSummarySha256) fail('修正后核心摘要 SHA 与清单不符');
    for (let index = 0; index < record.edits.length; index += 1) validateEvidence(record.edits[index].evidence, sourceText, `edits[${index}]`);
    const fmt = parentPaper.analysisManifest?.contracts?.coreSummary;
    const summaryHeader = coreSummaryFormat.readDeclaration(fmt);
    if (!summaryHeader) fail('原核心摘要协议声明无效');
    const tag = require('./tag-stage-record').readTagStageRecord(parentPaper.analysisManifest, parentPaper.analysisStageCheckpoints);
    const upstream = parentPaper.analysisStageCheckpoints?.[tag.checkpointKey];
    if (typeof upstream !== 'string' || sha256(upstream) !== oldStage.inputAnalysisSha256
        || sha256(upstream) !== tag.stage?.outputAnalysisSha256) fail('原标签阶段上游检查点与核心阶段不闭合');
    const coreCheckpoint = deep.mergeSectionByTitle(upstream, '核心摘要', afterCore);
    const coreMain = deep.mergeSectionByTitle(parentPaper.analysis, '核心摘要', afterCore);
    const masked = contract.hashAnalysisWithMaskedCoreSummary;
    if (masked(coreMain) !== masked(parentPaper.analysis)) fail('核心修正改变了其它十二节');
    // Re-run the same scoring-audit normalization used by normal finalization.
    // A changed normalized audit (or any score/reason change) needs separate
    // review and is not silently accepted by this narrow operator path.
    const oldScore = parentPaper.analysisManifest?.stages?.scoringAudit;
    if (!oldScore || oldScore.status !== 'complete' || oldScore.auditSha256 !== stableSha256(oldScore.audit)) {
        fail('原评分审计缺失或其 SHA 不成立');
    }
    // Normal scoring sees the sealed public-resource probe block as part of its
    // evidence ledger (e.g. [A_ARTIFACT_PROBE]). Revalidation of an unchanged
    // audit needs that identical ledger; it never adds IDs from anywhere else.
    const scoringEvidenceOpts = Array.isArray(parentPaper.analysisManifest?.stages?.demoLinkScan?.artifactProbes)
        && parentPaper.analysisManifest.stages.demoLinkScan.artifactProbes.length > 0
        ? { artifactProbes: parentPaper.analysisManifest.stages.demoLinkScan.artifactProbes } : {};
    const evidenceCtx = deep.buildStageEvidenceContext('scoringAudit', parentPaper.analysis, sourceText, scoringEvidenceOpts);
    const ids = new Set([...evidenceCtx.matchAll(/^\[([A-Z][A-Z0-9_/-]*)\]/gm)].map(match => match[1]));
    const restoreCaps = (strict, original) => ({ ...strict,
        ...(Array.isArray(original.capsApplied) ? { capsApplied: structuredClone(original.capsApplied) } : {}) });
    let strictOriginal, canonicalBefore, canonicalAfter;
    try {
        strictOriginal = restoreCaps(deep.revalidateScoringAudit(structuredClone(oldScore.audit), ids), oldScore.audit);
        const canonical = analysis => {
            const normalized = deep.validateScoringAuditAgainstAnalysis(analysis,
                structuredClone(oldScore.audit), parentPaper.apiReaderResources, sourceText);
            const context = deep.buildStageEvidenceContext('scoringAudit', analysis, sourceText, scoringEvidenceOpts);
            const contextIds = new Set([...context.matchAll(/^\[([A-Z][A-Z0-9_/-]*)\]/gm)].map(match => match[1]));
            return restoreCaps(deep.revalidateScoringAudit(normalized, contextIds), normalized);
        };
        canonicalBefore = canonical(parentPaper.analysis);
        canonicalAfter = canonical(coreMain);
    } catch (error) { fail('重新核验原评分审计失败：' + error.message); }
    if (stableSha256(strictOriginal) !== stableSha256(oldScore.audit)) fail('原八维评分审计未通过当前严格重验');
    if (stableSha256(canonicalBefore) !== stableSha256(canonicalAfter)) fail('核心修正改变了正常归一评分或理由，需独立审查');
    const audit = structuredClone(oldScore.audit);
    const analysis = deep.applyScoringAuditResult(coreMain, audit);
    if (masked(analysis) !== masked(parentPaper.analysis)) fail('评分归一应用改变了其它十二节');
    if (deep.extractSectionByTitle(analysis, '核心摘要') !== afterCore) fail('最终分析核心摘要与修正稿不符');
    const parsed = require('../utils').parseAnalysis(analysis);
    const protectedParsed = protectedParsedForCoreCorrection;
    if (stableSha256(protectedParsed(parsed)) !== stableSha256(protectedParsed(parentPaper.parsed))) {
        fail('核心修正改变了非 summary 解析字段');
    }
    const semanticIssue = contract.validateCoreSummarySemanticContract(analysis, { sourceText, summaryHeader });
    if (semanticIssue) fail('修正后的核心摘要仍未通过当前语义合同：' + semanticIssue);
    const body = deep.buildCoreSummaryBindingBody(upstream, coreCheckpoint, fmt);
    const provenance = {
        contract: PROVENANCE_CONTRACT, scopeKind: SCOPE_KIND,
        conferenceId: manifest.conferenceId, processId: manifest.processId,
        executionId: record.childExecutionId, parentExecutionId: record.parentExecutionId,
        manifestSha256, manifestPath, correctionSha256: stableSha256(record),
        parentAnalysisFileSha256: record.parentAnalysisFileSha256,
        parentRunFileSha256: record.parentRunFileSha256,
        parentSourceFileSha256: record.parentSourceFileSha256,
        sourceSha256: sha256(sourceText),
        ...(sourceSnapshotSha256 ? { sourceSnapshotSha256 } : {}),
        beforeSummarySha256: record.beforeSummarySha256, afterSummarySha256: record.afterSummarySha256,
        upstreamCheckpointSha256: sha256(upstream),
        edits: structuredClone(record.edits),
        scoringAuditRevalidation: {
            originalAuditStrictSha256: stableSha256(strictOriginal),
            validationCanonicalSha256: stableSha256(canonicalBefore),
            unchangedScoresSha256: stableSha256(Object.fromEntries(Object.entries(oldScore.audit.dimensions || {})
                .map(([key, value]) => [key, value?.score])))
        },
        newApiRequests: 0, appliedAt: record.appliedAt
    };
    // The stage binding keeps the tag-stage upstream input identity (as the
    // current core contract requires); provenance.beforeSummarySha256 records
    // the immediate previous controlled correction's output that was edited.
    const coreStage = { status: 'complete', executionKind: 'operator', model: 'operator-local',
        protocol: 'local_operator', newApiRequests: 0, ...body,
        bindingSha256: contract.manualSha256(body),
        fingerprint: stableSha256(provenance), conferenceCoreSummaryCorrection: provenance,
        originApiStage: structuredClone(oldStage), updatedAt: record.appliedAt };
    const paper = structuredClone(parentPaper);
    const stages = structuredClone(paper.analysisManifest.stages);
    stages.coreSummaryRepair = coreStage;
    const scoring = { ...stages.scoringAudit };
    scoring.coreSummaryInputAnalysisSha256 = coreStage.outputAnalysisSha256;
    scoring.inputCoreSummarySha256 = coreStage.summarySha256;
    scoring.outputCoreSummarySha256 = coreStage.summarySha256;
    scoring.outputAnalysisSha256 = sha256(analysis);
    stages.scoringAudit = scoring;
    paper.analysisManifest = { ...paper.analysisManifest, stages, updatedAt: record.appliedAt };
    paper.analysis = analysis;
    paper.parsed = parsed;
    paper.analysisStageCheckpoints = { ...paper.analysisStageCheckpoints, coreSummaryRepair: coreCheckpoint };
    delete paper.sourceResourceCorrection;
    return { paper, provenance, coreStage };
}

// Pure replay used by analysis-contract during generation, publication and the
// Python publisher's real Node stage replay. `sourceText` is mandatory for the
// source-bound replay; absent it, only structural bindings are checked.
function verifyStage(paper, stage, options = {}) {
    if (!isPlainObject(stage) || !isPlainObject(stage.conferenceCoreSummaryCorrection)) return '核心摘要本地操作记录缺失';
    if (stage.status !== 'complete' || stage.executionKind !== 'operator' || stage.model !== 'operator-local'
        || stage.protocol !== 'local_operator' || stage.newApiRequests !== 0) return '核心摘要本地阶段身份不合法';
    const p = stage.conferenceCoreSummaryCorrection;
    if (p.contract !== PROVENANCE_CONTRACT || p.scopeKind !== SCOPE_KIND || p.newApiRequests !== 0) return '核心摘要受控修正来源声明不合法';
    if (stage.fingerprint !== stableSha256(p)) return '核心摘要受控修正指纹不一致';
    const summary = coreSummaryOf(paper.analysis);
    if (sha256(summary) !== stage.summarySha256 || sha256(summary) !== p.afterSummarySha256) return '修正后核心摘要与阶段摘要 SHA 不一致';
    if (!Array.isArray(p.edits) || p.edits.length < 1) return '修正记录缺少编辑';
    let after = summary;
    for (const edit of p.edits) {
        if (!isPlainObject(edit) || typeof edit.before !== 'string' || typeof edit.after !== 'string'
            || typeof edit.reason !== 'string' || !edit.reason.trim()) return '修正编辑结构不合法';
    }
    const rebuiltBefore = reverseEdits(after, p.edits);
    if (rebuiltBefore === null || sha256(rebuiltBefore) !== p.beforeSummarySha256) return '修正记录无法从结果唯一反演到原摘要';
    if (applyCoreEdits(rebuiltBefore, p.edits) !== after) return '修正记录正向重放不一致';
    for (let index = 0; index < p.edits.length; index += 1) {
        const evidence = p.edits[index].evidence;
        if (!Array.isArray(evidence) || !evidence.length) return '修正编辑缺少来源证据';
        for (const item of evidence) {
            if (!isPlainObject(item) || typeof item.quote !== 'string' || !item.quote.length
                || !Number.isSafeInteger(item.startUtf16) || !Number.isSafeInteger(item.endUtf16)
                || item.startUtf16 < 0 || item.endUtf16 <= item.startUtf16) return '来源证据偏移不合法';
            if (typeof options.sourceText === 'string') {
                if (sha256(options.sourceText) !== p.sourceSha256) return '重放来源全文 SHA 与修正记录不一致';
                if (options.sourceText.slice(item.startUtf16, item.endUtf16) !== item.quote) return '来源证据引文与封存全文原字节不一致';
            }
        }
    }
    const manifest = paper.analysisManifest || {};
    const checkpoints = paper.analysisStageCheckpoints || {};
    const tag = require('./tag-stage-record').readTagStageRecord(manifest, checkpoints);
    const upstream = checkpoints[tag.checkpointKey];
    const upstreamCore = checkpoints[tag.stageKey];
    if (typeof upstream !== 'string' || sha256(upstream) !== stage.inputAnalysisSha256
        || sha256(upstream) !== p.upstreamCheckpointSha256
        || sha256(upstream) !== tag.stage?.outputAnalysisSha256) return '受控修正的上游检查点不闭合';
    const coreCheckpoint = checkpoints.coreSummaryRepair;
    if (typeof coreCheckpoint !== 'string' || sha256(coreCheckpoint) !== stage.outputAnalysisSha256
        || sha256(coreCheckpoint) !== sha256(require('../deep-analyzer').mergeSectionByTitle(upstream, '核心摘要', after))) {
        return '受控修正的核心检查点与上游/修正正文不闭合';
    }
    const masked = require('../analysis-contract').hashAnalysisWithMaskedCoreSummary;
    if (stage.inputStructureProjectionSha256 !== stage.outputStructureProjectionSha256
        || masked(coreCheckpoint) !== stage.outputStructureProjectionSha256
        || masked(upstream) !== stage.inputStructureProjectionSha256) return '受控修正改变了受保护的其它章节';
    const declared = manifest.contracts?.coreSummary;
    const header = require('./core-summary-format').readStage(declared, stage);
    if (!header) return '受控修正核心阶段格式声明不匹配';
    const body = {
        ...require('./core-summary-format').stageFields(header),
        inputAnalysisSha256: stage.inputAnalysisSha256,
        outputAnalysisSha256: stage.outputAnalysisSha256,
        inputSummarySha256: stage.inputSummarySha256,
        summarySha256: stage.summarySha256,
        inputStructureProjectionSha256: stage.inputStructureProjectionSha256,
        outputStructureProjectionSha256: stage.outputStructureProjectionSha256
    };
    if (stage.bindingSha256 !== require('../analysis-contract').manualSha256(body)) return '受控修正阶段绑定哈希不一致';
    const scoring = manifest.stages?.scoringAudit;
    if (!isPlainObject(scoring) || scoring.coreSummaryInputAnalysisSha256 !== stage.outputAnalysisSha256
        || scoring.inputCoreSummarySha256 !== stage.summarySha256
        || scoring.outputCoreSummarySha256 !== stage.summarySha256
        || scoring.outputAnalysisSha256 !== sha256(paper.analysis)) return '受控修正与评分阶段 SHA 绑定不一致';
    return null;
}

function readManifest(manifestPath) {
    const absolute = path.resolve(String(manifestPath || ''));
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024 || stat.size < 2) fail('清单必须是单链接普通文件');
    const bytes = fs.readFileSync(absolute);
    const sha = sha256(bytes);
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { fail('清单不是合法 JSON'); }
    validateManifest(value, sha);
    return { path: absolute, bytes, sha256: sha, value };
}

module.exports = { MANIFEST_CONTRACT, PROVENANCE_CONTRACT, SCOPE_KIND, sha256, stable, stableSha256,
    coreSummaryOf, applyCoreEdits, validateEvidence, reverseEdits, validateManifest, buildCorrectedRecord,
    protectedParsedForCoreCorrection,
    verifyStage, readManifest, fail };
