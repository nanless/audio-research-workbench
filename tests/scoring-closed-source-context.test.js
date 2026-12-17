'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const scoring = require('../scripts/lib/scoring-audit-contract.js');
const scoringFormat = require('../scripts/lib/scoring-record-format.js');

const ALLOWED = new Set(['A_METHOD', 'A_RESULTS', 'A_OPEN', 'A_SUMMARY', 'A_LIMITS']);

function makePayload() {
    const header = scoringFormat.currentEvidenceProfileHeader();
    return {
        documentType: '方法研究',
        confidence: '高',
        evidenceProfile: {
            ...header,
            multiComponentClaimed: false,
            ablationStatus: 'not_applicable',
            targetEvaluation: 'public',
            sampleScaleReported: true,
            deploymentMeasured: false,
            publicGeneralizationEvaluated: true,
            engineeringEvidence: 'reusable_pipeline',
            evidenceBoundary: '[A_RESULTS] 论文覆盖公开基准，但缺少端到端流式硬件延迟实测。',
            evidenceIds: ['A_METHOD', 'A_RESULTS', 'A_OPEN', 'A_LIMITS'],
            primaryStrengths: ['[A_METHOD] 提出了结构清晰的声学表征解耦机制。'],
            primaryDefects: ['[A_RESULTS] 缺少端到端流式硬件部署实测。']
        },
        dimensions: {
            innovation: { reason: '[A_METHOD] 提出针对流式声学建模的结构化机制创新。', score: 7.5 },
            technicalRigor: { reason: '[A_METHOD] 推导与损失函数定义自洽，边界假设明确。', score: 7.5 },
            experimentalSufficiency: { reason: '[A_RESULTS] 公开基准对比完整，实验设计合理。', score: 7.5 },
            clarity: { reason: '[A_SUMMARY] 章节组织清晰紧凑，图表符号一致。', score: 7.2 },
            impact: { reason: '[A_SUMMARY] 对低延迟音频生成与语音建模具备参考价值。', score: 7.4 },
            openSource: { reason: '[A_OPEN] 代码已开源但权重未公开，按部分开放计分。', score: 6.0 },
            reproducibility: { reason: '[A_METHOD] 披露核心超参数、数据预处理与评测协议。', score: 7.2 },
            engineering: { reason: '[A_METHOD] 给出可复用软件推理管线，但缺少实时延迟实测。', score: 6.5 }
        }
    };
}

test('开放与闭源选流对照语境不按本人闭源产物误判', () => {
    const cases = [
        ['technicalRigor', '[A_METHOD] 报告文本相似度0.796至0.842、双人质检与固定选项排列，但干扰时长差异未隔离、性别配置固定且开放与闭源选流不对称，语言差异的因果解释仍受混淆限制'],
        ['technicalRigor', '[A_LIMITS] 语义相似度、时长与分离质量等混淆仅联合报告未隔离，且开放与闭源选流机制不对称、性别配置固定，使语言差异的因果解释与跨组比较受限'],
        ['technicalRigor', '[A_METHOD] 文本嵌入相似度0.796至0.842、两名标注者质控与三固定选项排列提供了可比性控制，但非英语干扰时长差异未隔离，且开放与闭源两阶段选流机制不对称，削弱语言归因严谨性'],
        ['technicalRigor', '[A_LIMITS] 双标注质控与相似度统计较严谨，但目标恒男性、干扰恒女性，开放置信度选流与闭源顺序提示不对称，且非英语时长混淆未隔离，韩语结论对Gemini反向'],
        ['experimentalSufficiency', '[A_RESULTS] 覆盖六模型、三种设置与五档SNR并报告错误构成，但样本仅200条、开放与闭源选流不对称、单一分离器且时长等混淆未隔离，子组与跨组比较受限']
    ];
    for (const [dimension, reason] of cases) {
        const payload = makePayload();
        payload.dimensions[dimension].reason = reason;
        assert.doesNotThrow(
            () => scoring.parseScoringAuditResult(JSON.stringify(payload), ALLOWED),
            `${dimension}: ${reason}`
        );
    }
});

test('可复现性中闭源模型参数与版本未披露按披露不足处理', () => {
    const payload = makePayload();
    payload.dimensions.reproducibility.reason = '[A_LIMITS] 闭源模型解码参数与分离器版本配置未说明，部分开放模型采样参数不完整，关键复现配置缺失较多';
    assert.doesNotThrow(() => scoring.parseScoringAuditResult(JSON.stringify(payload), ALLOWED));
});

test('仍拒绝本文自身闭源或未开源扣分，以及非可复现性维度的闭源参数跨维扣分', () => {
    const cases = [
        ['technicalRigor', '[A_METHOD] 本文系统属于闭源模型，技术严谨性难以独立检验。'],
        ['technicalRigor', '[A_METHOD] 本文模型闭源且权重未公开，无法独立核验技术结论。'],
        ['technicalRigor', '[A_METHOD] 闭源模型解码参数未说明，技术严谨性因此受限。'],
        ['reproducibility', '[A_LIMITS] 本文模型闭源且权重未公开，关键复现配置无法核验。'],
        ['reproducibility', '[A_LIMITS] 本文未开源代码与权重，复现步骤不完整。']
    ];
    for (const [dimension, reason] of cases) {
        const payload = makePayload();
        payload.dimensions[dimension].reason = reason;
        assert.throws(
            () => scoring.parseScoringAuditResult(JSON.stringify(payload), ALLOWED),
            /其他维度的扣分事实/,
            `${dimension}: ${reason}`
        );
    }
});
