'use strict';

// Cohesive prompt-cache key routing, paper-sticky prefix ordering,
// tiered reasoning effort capping / 300s cutoff downgrade ladder,
// and scoring-consensus trigger policy extracted from scripts/deep-analyzer.js.

const crypto = require('node:crypto');
const { reasoningEffortsFor, normalizeReasoningEffort } = require('../utils.js');

const EXTRACTION_REPAIR_STAGES = new Set([
    'openSourceScan', 'tagSelection', 'tagSelectionRetry', 'tableRepair', 'structureRepair',
    'methodRepair', 'coreSummaryRepair', 'apiReaderConceptTerms'
]);
const EXTRACTION_REPAIR_TEMPERATURE = 0.1;

function resolveConfiguredStageTemperature(config, defaultTemperature = 0.2) {
    if (Number.isFinite(config?.temperature)) return config.temperature;
    const stage = config?.reasoningStage || config?.usageContext?.stage;
    if (typeof stage === 'string' && EXTRACTION_REPAIR_STAGES.has(stage)) {
        return EXTRACTION_REPAIR_TEMPERATURE;
    }
    return defaultTemperature;
}

const PAPER_STICKY_CACHE_STAGE_FAMILIES = Object.freeze({
    primaryAnalysis: 'analysis',
    primaryFactRepair: 'analysis',
    revision: 'analysis',
    tableRepair: 'analysis',
    methodRepair: 'analysis',
    structureRepair: 'analysis',
    coreSummaryRepair: 'analysis',
    tagSelection: 'analysis',
    tagSelectionRetry: 'analysis',
    openSourceScan: 'opensource',
    scoringAudit: 'scoring',
    scoreCalibration: 'scoring',
    apiReaderArticle: 'reader',
    apiReaderRepair: 'reader',
    apiReaderFactLocal: 'reader',
    apiReaderConceptTerms: 'reader',
    apiReaderImageProbe: 'reader'
});

const CROSS_PAPER_FIRST_CALL_STAGES = Object.freeze(new Set([
    'primaryAnalysis',
    'openSourceScan',
    'tagSelection',
    'tableRepair',
    'methodRepair',
    'structureRepair',
    'coreSummaryRepair',
    'scoringAudit',
    'apiReaderArticle'
]));

const REASONING_EFFORT_ORDER = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const CUTOFF_EFFORT_DOWNGRADE = Object.freeze({
    xhigh: 'high',
    high: 'medium',
    medium: 'low'
});
const CUTOFF_DOWNGRADE_STAGES = Object.freeze(new Set([
    'primaryAnalysis',
    'apiReaderArticle',
    'revision',
    'apiReaderRepair',
    'scoringAudit',
    'structureRepair'
]));

function capReasoningEffort(baseEffort, capEffort) {
    const base = String(baseEffort || '').trim().toLowerCase();
    const cap = String(capEffort || '').trim().toLowerCase();
    if (!base) return '';
    if (!cap) return base;
    const baseIdx = REASONING_EFFORT_ORDER.indexOf(base);
    const capIdx = REASONING_EFFORT_ORDER.indexOf(cap);
    if (baseIdx < 0 || capIdx < 0) return base;
    return capIdx < baseIdx ? cap : base;
}

// 300s 截断后的降档目标必须仍是该模型支持的合法档位，且严格低于当前档。
// CUTOFF_EFFORT_DOWNGRADE 表面向 muse-spark 的 xhigh/high/medium 阶梯；
// deepseek-v4.1-flash 只接受 low/high/max，primaryAnalysis 与 apiReaderArticle
// 的上限是 max（查旧表为空→每次重试仍以 max 发送并再次撞 300s），
// high 查表得到的 medium 也会被白名单丢弃而停在 high。这里优先使用显式
// 映射，映射缺失（max）或映射档不合法（high→medium）时退到最近一个合法低档。
function nextCutoffReasoningEffort(currentEffort, model) {
    const allowed = reasoningEffortsFor(model);
    const raw = String(currentEffort || '').trim().toLowerCase();
    if (!raw) return '';
    const current = allowed.includes(raw) ? raw : normalizeReasoningEffort(raw, model);
    if (!current) return '';
    const mapped = CUTOFF_EFFORT_DOWNGRADE[current];
    if (mapped) {
        const normalized = normalizeReasoningEffort(mapped, model);
        if (normalized && allowed.indexOf(normalized) < allowed.indexOf(current)) return normalized;
    } else if (current !== 'max') {
        return '';
    }
    const index = allowed.indexOf(current);
    return index > 0 ? allowed[index - 1] : '';
}

function resolveRawPaperAffinityId(config) {
    let raw = (typeof config?.affinityKey === 'string' && config.affinityKey.trim())
        || (typeof config?.usageContext?.paperId === 'string' && config.usageContext.paperId.trim())
        || '';
    if (!raw) {
        try {
            const scoped = require('./llm-usage.js').usageContext(config?.usageContext)?.paperId;
            if (typeof scoped === 'string' && scoped.trim()) raw = scoped.trim();
        } catch (_) { /* ignore */ }
    }
    if (!raw) return '';
    return raw
        .replace(/^arxiv:/i, '')
        .replace(/^(\d{4}\.\d{4,5})v\d+$/i, '$1');
}

function resolvePromptCachePaperId(config) {
    const raw = (typeof config?.usageContext?.paperId === 'string' && config.usageContext.paperId.trim())
        || (typeof config?.affinityKey === 'string' && config.affinityKey.trim())
        || resolveRawPaperAffinityId(config);
    if (!raw) return '';
    const withoutArxivPrefix = raw.replace(/^arxiv:/i, '');
    const cleaned = withoutArxivPrefix.replace(/[^A-Za-z0-9._-]/g, '');
    // 标准短 arXiv ID（如 2611.12345）直接保留可读形式；会议长 ID 或含冒号/非 ASCII 字符的 ID 使用无碰撞哈希后缀，避免前 24 字符全部冲突。
    if (cleaned && cleaned.length <= 24 && cleaned === withoutArxivPrefix) {
        return cleaned;
    }
    const prefix = cleaned.slice(0, 7) || 'p';
    const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    return `${prefix}-${digest}`;
}

function buildStagePromptCacheKey(config) {
    const rawStage = config?.reasoningStage || config?.usageContext?.stage;
    const stage = typeof rawStage === 'string' ? rawStage.trim() : '';
    if (!stage) return undefined;
    const modelTag = String(config?.model || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 24);
    const contentAttempt = config?.usageContext?.contentAttempt;
    const transportAttempt = config?.usageContext?.transportAttempt;
    const isFirstPaperCall = contentAttempt === 1
        && (transportAttempt === undefined || transportAttempt === null || transportAttempt <= 1)
        && config?.cacheScope !== 'paper';
    if (isFirstPaperCall && CROSS_PAPER_FIRST_CALL_STAGES.has(stage)) {
        // 首次调用尚未缓存本篇原文，使用跨论文同阶段前缀键共享 4K–42K 静态指令/词表 KV 缓存。
        return `pd:${stage}:${modelTag}`.slice(0, 64);
    }
    const stageFamily = PAPER_STICKY_CACHE_STAGE_FAMILIES[stage];
    const paperId = stageFamily ? resolvePromptCachePaperId(config) : '';
    if (paperId && stageFamily) {
        // 同篇论文多阶段与重试共享 paper-sticky 前缀键，配对账号池 paperId 亲和路由提升 KV 缓存命中。
        return `pd:paper:${paperId}:${stageFamily}:${modelTag}`.slice(0, 64);
    }
    // 同阶段跨论文共享静态提示词前缀；无 paperId 时保持原阶段前缀键。
    return `pd:${stage}:${modelTag}`.slice(0, 64);
}

function orderPaperStickyPromptPrefix(prompt) {
    const text = String(prompt || '');
    if (!text) return text;
    // gap-fill.md: 把不可变的「论文原文」排在动态「已有分析」之前，使多轮审校与主分析共享稳定前缀。
    const paperInputRe = /(<paper_input>[\s\S]*?\n\n)(已有分析：\n\n[\s\S]*?)(\n\n)(论文原文：\n\n[\s\S]*?)(\n<\/paper_input>)/;
    if (paperInputRe.test(text)) {
        return text.replace(paperInputRe, (_m, head, existingBlock, sep, sourceBlock, tail) =>
            `${head}${sourceBlock}${sep}${existingBlock}${tail}`
        );
    }
    // method-fill.md: 把不可变的「## 论文原文」排在动态「## 已有方法说明」之前，不改动提示词源文件字节。
    const methodFillRe = /(<paper_input>[\s\S]*?\n\n)(## 已有方法说明\n\n[\s\S]*?)(\n\n)(## 论文原文\n\n[\s\S]*?)(\n<\/paper_input>)/;
    if (methodFillRe.test(text)) {
        return text.replace(methodFillRe, (_m, head, methodBlock, sep, sourceBlock, tail) =>
            `${head}${sourceBlock}${sep}${methodBlock}${tail}`
        );
    }
    // tag-repair.md: 把不可变的「论文原文证据：」/「论文原文：」排在动态「当前标签校验错误：」之前。
    const tagRepairRe = /(当前标签校验错误：[\s\S]*?)(\n\n)(论文原文(?:证据)?：\n[\s\S]*?)(\n<\/paper_input>)/;
    if (tagRepairRe.test(text)) {
        return text.replace(tagRepairRe, (_m, feedbackBlock, sep, sourceBlock, tail) =>
            `${sourceBlock}${sep}${feedbackBlock}${tail}`
        );
    }
    return text;
}

function shouldTriggerScoringConsensus({ firstScore, previousRunScore = null, capsApplied = [] }, stabilityThreshold = 0.3) {
    if (!Number.isFinite(firstScore)) return false;
    if (firstScore >= 8.0) return true;
    const tierBoundaries = [6.0, 7.5, 8.5];
    if (tierBoundaries.some(boundary => Math.abs(firstScore - boundary) <= 0.2 + 1e-9)) return true;
    if (Number.isFinite(previousRunScore) && Math.abs(firstScore - previousRunScore) > stabilityThreshold) {
        return true;
    }
    if (Array.isArray(capsApplied) && capsApplied.length > 0) {
        const deterministicCapRules = new Set([
            'multi_component_without_direct_ablation',
            'multi_component_with_partial_ablation',
            'internal_evaluation_without_sample_scale',
            'engineering_claim_without_measured_or_reusable_evidence',
            'system_internal_without_measured_deployment'
        ]);
        const onlyDeterministicCaps = capsApplied.every(cap => {
            const rule = typeof cap === 'string' ? cap : cap?.rule;
            return typeof rule === 'string' && deterministicCapRules.has(rule);
        });
        const farFromBoundaries = tierBoundaries.every(boundary => Math.abs(firstScore - boundary) >= 0.4 - 1e-9);
        if (firstScore < 7.0 && onlyDeterministicCaps && farFromBoundaries) {
            return false;
        }
        return true;
    }
    return false;
}

module.exports = {
    EXTRACTION_REPAIR_STAGES,
    EXTRACTION_REPAIR_TEMPERATURE,
    resolveConfiguredStageTemperature,
    PAPER_STICKY_CACHE_STAGE_FAMILIES,
    CROSS_PAPER_FIRST_CALL_STAGES,
    REASONING_EFFORT_ORDER,
    CUTOFF_EFFORT_DOWNGRADE,
    CUTOFF_DOWNGRADE_STAGES,
    capReasoningEffort,
    nextCutoffReasoningEffort,
    resolveRawPaperAffinityId,
    resolvePromptCachePaperId,
    buildStagePromptCacheKey,
    orderPaperStickyPromptPrefix,
    shouldTriggerScoringConsensus
};
