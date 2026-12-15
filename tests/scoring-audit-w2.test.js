'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const scoring = require('../scripts/lib/scoring-audit-contract.js');
const scoringFormat = require('../scripts/lib/scoring-record-format.js');
const readerIdentityFormat = require('../scripts/lib/reader-identity-format.js');
const { stableFingerprint } = require('../scripts/lib/public-resource-probe.js');

const ALLOWED = new Set(['A_METHOD', 'A_RESULTS', 'A_OPEN', 'A_SUMMARY']);

function makePayload(overrides = {}) {
    const header = scoringFormat.currentEvidenceProfileHeader();
    return {
        documentType: overrides.documentType || '方法研究',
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
            evidenceBoundary: overrides.evidenceBoundary || '[A_RESULTS] 论文覆盖公开基准，但缺少端到端流式硬件延迟实测。',
            evidenceIds: overrides.evidenceIds || ['A_METHOD', 'A_RESULTS', 'A_OPEN'],
            primaryStrengths: ['[A_METHOD] 提出了结构清晰的声学表征解耦机制。'],
            primaryDefects: ['[A_RESULTS] 缺少端到端流式硬件部署实测。']
        },
        dimensions: {
            innovation: { reason: overrides.innovationReason || '[A_METHOD] 提出针对流式声学建模的结构化机制创新。', score: 7.5 },
            technicalRigor: { reason: '[A_METHOD] 推导与损失函数定义自洽，边界假设明确。', score: 7.5 },
            experimentalSufficiency: { reason: overrides.expReason || '[A_RESULTS] 公开基准对比完整，实验设计合理。', score: 7.5 },
            clarity: { reason: '[A_SUMMARY] 章节组织清晰紧凑，图表符号一致。', score: 7.2 },
            impact: { reason: overrides.impactReason || '[A_SUMMARY] 对低延迟音频生成与语音建模具备参考价值。', score: 7.4 },
            openSource: { reason: overrides.openSourceReason || '[A_OPEN] 代码已开源但权重未公开，按部分开放计分。', score: overrides.openSourceScore ?? 6.0 },
            reproducibility: { reason: '[A_METHOD] 披露核心超参数、数据预处理与评测协议。', score: 7.2 },
            engineering: { reason: overrides.engineeringReason || '[A_METHOD] 给出可复用软件推理管线，但缺少实时延迟实测。', score: 6.5 }
        }
    };
}

describe('PC-P1-6 + NEW-P1-5: scoring-audit-contract precision & guardrails', () => {
    it('allows missing deployment/inference/real-time/streaming hardware in engineering while keeping training hardware & hyperparams forbidden', () => {
        const allowedEngineeringReasons = [
            '[A_METHOD] 给出推理管线，但未提供部署硬件配置与吞吐实测。',
            '[A_METHOD] 仅测离线质量，缺少实时硬件配置与端到端延迟数据。',
            '[A_METHOD] 流式推理场景下硬件配置未披露，工程落地成本不明确。',
            '[A_METHOD] 缺少实测延迟与推理硬件配置，无法判断线上吞吐。'
        ];
        for (const engineeringReason of allowedEngineeringReasons) {
            assert.doesNotThrow(
                () => scoring.parseScoringAuditResult(JSON.stringify(makePayload({ engineeringReason })), ALLOWED),
                `Should allow deployment/inference hardware critique in engineering: ${engineeringReason}`
            );
        }

        const forbiddenEngineeringReasons = [
            '[A_METHOD] 给出推理管线，但缺少训练硬件配置与完整训练脚本。',
            '[A_METHOD] 未提供硬件配置与完整复现步骤，影响工程判断。',
            '[A_METHOD] 缺少超参数与部署硬件配置，导致落地评估受限。',
            '[A_METHOD] 缺少训练与部署硬件配置，难以复现实验结果。',
            '[A_METHOD] 推理延迟未测，且缺少训练硬件配置。'
        ];
        for (const engineeringReason of forbiddenEngineeringReasons) {
            assert.throws(
                () => scoring.parseScoringAuditResult(JSON.stringify(makePayload({ engineeringReason })), ALLOWED),
                /其他维度的扣分事实/,
                `Must keep training hardware/hyperparams forbidden in engineering: ${engineeringReason}`
            );
        }

        // Non-engineering dimensions MUST remain strict even on deployment hardware
        assert.throws(
            () => scoring.parseScoringAuditResult(
                JSON.stringify(makePayload({ expReason: '[A_RESULTS] 评测充分，但未提供部署硬件配置。' })),
                ALLOWED
            ),
            /其他维度的扣分事实/
        );
    });

    it('broadens OPEN_SOURCE_DEFICIT non-deduction mask for closed-source comparison baselines without weakening self-closed-source detection', () => {
        const allowedComparisonReasons = [
            '[A_RESULTS] 在多项语音任务上逼近闭源商业模型，整体表现稳健。',
            '[A_RESULTS] 与闭源系统进行了公平对比，覆盖公开测试集。',
            '[A_RESULTS] 在长音频理解上超越闭源 API 与主流商用方案。',
            '[A_METHOD] 相比闭源商业服务，本地推理架构具备更低延迟。',
            '[A_RESULTS] 在闭源数据集基准上验证了跨领域泛化能力。',
            '[A_RESULTS] 对比闭源方案及闭源商业产品均取得稳定增益。'
        ];
        for (const expReason of allowedComparisonReasons) {
            assert.doesNotThrow(
                () => scoring.parseScoringAuditResult(JSON.stringify(makePayload({ expReason })), ALLOWED),
                `Should allow closed-source comparison mention: ${expReason}`
            );
        }

        const forbiddenSelfClosedReasons = [
            '[A_RESULTS] 由于本文采用闭源模型，实验可信度与价值受限。',
            '[A_RESULTS] 本文系统属于闭源商业产品，难以独立检验。',
            '[A_RESULTS] 与闭源系统相比表现相当，但本文自身不开源。',
            '[A_RESULTS] 本文的闭源模型基准分数较低，影响说服力。'
        ];
        for (const expReason of forbiddenSelfClosedReasons) {
            assert.throws(
                () => scoring.parseScoringAuditResult(JSON.stringify(makePayload({ expReason })), ALLOWED),
                /其他维度的扣分事实/,
                `Must still reject self closed-source deduction: ${expReason}`
            );
        }
    });

    it('accepts the strongest closed comparator in an impact reason while rejecting the paper’s own closed status', () => {
        const evidenceIds = new Set([...ALLOWED, 'A_LIMITS']);
        const actualReason = '[A_SUMMARY] 在说话人定位漏检率与Hard识别及LRS3音视频识别上显著优于同尺度开源基线并在When指标超越闭源最强，[A_LIMITS] 残余47.1%中身份误归约25%且人数增至3时退化表明仍是细分赛道扎实推进，属音视频说话人核心贡献';
        const parseImpact = impactReason => scoring.parseScoringAuditResult(
            JSON.stringify(makePayload({ impactReason })), evidenceIds
        ).dimensions.impact.reason;

        assert.equal(parseImpact(actualReason), actualReason);
        const explicitModel = '[A_SUMMARY] 在When指标上超越闭源最强模型，推进了音视频说话人识别。';
        assert.equal(parseImpact(explicitModel), explicitModel);
        assert.throws(() => parseImpact(`${actualReason}，但本文闭源且未提供代码。`), /其他维度的扣分事实/);
        assert.throws(() => parseImpact('[A_SUMMARY] 本文闭源最强模型尚未开放，影响其使用范围。'), /其他维度的扣分事实/);
    });

    it('accepts exact numeric and terminal closed comparators in a saved impact reason', () => {
        const evidenceIds = new Set([...ALLOWED, 'SCORING_SOURCE_14/25']);
        const actualReason = '[SCORING_SOURCE_14/25] 在定位0.8%大幅低于Qwen3-Omni-flash的2.8%与Gemini3-Pro的12.8%及难集识别21.1%低于对照33.2%上刷新开源表现并在LRS3上逼近专用Auto-AVSR，[A_SUMMARY] 但整体VR-SDR的47.1%仍落后闭源36.6%且验证落后闭源，属细分赛道扎实推进而非跨任务范式外溢';
        const parseImpact = impactReason => scoring.parseScoringAuditResult(
            JSON.stringify(makePayload({ impactReason })), evidenceIds
        ).dimensions.impact.reason;

        assert.equal(parseImpact(actualReason), actualReason);
        for (const comparison of [
            '验证仍落后闭源。',
            '整体47.1%落后闭源36.6%。',
            '验证落后闭源，仍有改进空间。',
            '但整体仍落后闭源且三人重叠明显退化，外溢有限'
        ]) {
            assert.equal(parseImpact(`[A_SUMMARY] ${comparison}`), `[A_SUMMARY] ${comparison}`);
        }
        for (const selfStatus of [
            `${actualReason}，本文仍闭源。`,
            '[A_SUMMARY] 但整体仍落后闭源且本文自身尚未开源，影响其使用范围。',
            '[A_SUMMARY] 但整体仍落后闭源且本文仍闭源，限制了影响范围。',
            '[A_SUMMARY] 验证结果仍落后，且本文仍闭源。',
            '[A_SUMMARY] 整体结果落后，闭源36.6%的数据限制论文的独立复现。'
        ]) {
            assert.throws(() => parseImpact(selfStatus), /其他维度的扣分事实/);
        }
    });

    it('accepts a named closed comparator in an explicitly identified baseline list', () => {
        const baselineList = '[A_RESULTS] 主基准纳入Gemini3-Pro闭源最强与OLA/VITA/Qwen系列及同尺度SFT基线，[SCORING_SOURCE_18/25] 表5给出仅基础、仅增量、双流与管线的直接受控对照，[A_RESULTS] 覆盖VoxMM Hard集与LRS2/LRS3及LibriSpeech多集';
        const evidenceIds = new Set([...ALLOWED, 'SCORING_SOURCE_18/25']);
        const parseExperiments = expReason => scoring.parseScoringAuditResult(
            JSON.stringify(makePayload({ expReason })), evidenceIds
        ).dimensions.experimentalSufficiency.reason;

        assert.equal(parseExperiments(baselineList), baselineList);
        assert.throws(() => parseExperiments(`${baselineList}，但本文数据集未公开。`), /其他维度的扣分事实/);
        assert.throws(() => parseExperiments('[A_RESULTS] 本文纳入Gemini3-Pro闭源最强系统生成预测，代码未提供。'), /其他维度的扣分事实/);
    });

    it('accepts benchmark closed-vs-open cohort split and sampling critiques without masking genuine self-closed-source deductions', () => {
        const evidenceIds = new Set([...ALLOWED, 'A_LIMITS']);
        const parseDim = (dim, reason) => {
            const payload = makePayload({ documentType: '数据集与基准' });
            payload.dimensions[dim].reason = reason;
            return scoring.parseScoringAuditResult(JSON.stringify(payload), evidenceIds).dimensions[dim].reason;
        };

        const allowedBenchmarkCohortReasons = [
            ['experimentalSufficiency', '[A_RESULTS] 覆盖17模型三任务同任务同划分比较并保留JavisDiT0.2938高于JavisDiT++0.2844负结果及三嵌入稳健性与74人评，[A_LIMITS] 但闭源100对与开源337组划分不同不宜直接排名且是否共用抽样未说明，人评盲测与置信区间等协议细节当前证据不足待核'],
            ['experimentalSufficiency', '[A_RESULTS] 同划分内保留JavisDiT 0.2938与JavisDiT++ 0.2844退化负结果及MOVA 0.3613、MMAudio 0.4003等多任务基线与三种嵌入稳健性及74人PVR-MOS相关分析，但闭源100对抽样与开源337组全量划分不同且共用性未说明致跨组对比需限定，人评抽样提示数有效回答数与盲测方差置信区间披露不全'],
            ['technicalRigor', '[A_LIMITS] 但CPRS依赖通用音频嵌入方向代理物理变化未直接验证频率衰减等物理量，长尾样本悬殊，且闭源抽样与开源全量协议与抽样共用说明不足致外推假设受限'],
            ['experimentalSufficiency', '[A_RESULTS] 在同任务同划分同指标下覆盖17模型三任务与三种嵌入稳健性及74人PVR-MOS相关分析并保留JavisDiT 0.2938高于JavisDiT++ 0.2844负结果，但[A_RESULTS] 闭源抽样100对与开源全量337组划分不同不宜直接等同，公平对照受限'],
            ['technicalRigor', '[A_LIMITS] 物理接地缺少声学量真值校验，且闭源与开源划分不同限制了因果归因强度。'],
            ['experimentalSufficiency', '[A_RESULTS] 覆盖17个模型与三任务，保留负结果，但闭源抽样与人评抽样范围有限。'],
            ['experimentalSufficiency', '[A_LIMITS] 且闭源模型仅抽样 100 对提示评估，与开源模型的全量 337 组划分不同，跨组直接比较受限。'],
            ['reproducibility', '[A_METHOD] 披露五阶段流程、配对设计原则与编码器检查点，但缺采集设备细节、闭源抽样随机种子与训练无关配置。'],
            ['reproducibility', '[A_METHOD] 评测协议披露主要参数，但抽样是否跨闭源模型共用同一100对未说明。']
        ];
        for (const [dim, reason] of allowedBenchmarkCohortReasons) {
            assert.equal(parseDim(dim, reason), reason, `Should allow benchmark cohort critique in ${dim}: ${reason}`);
        }

        const forbiddenSelfClosedReasons = [
            ['experimentalSufficiency', '[A_LIMITS] 但闭源100对与开源337组划分不同，且本文闭源未提供代码。'],
            ['experimentalSufficiency', '[A_LIMITS] 但闭源100对与开源337组划分不同，且本模型闭源难以验证。'],
            ['experimentalSufficiency', '[A_LIMITS] 但闭源100对与开源337组划分不同，且数据集未提供。'],
            ['technicalRigor', '[A_LIMITS] 本文闭源抽样数据未公开，限制外推结论。'],
            ['technicalRigor', '[A_LIMITS] 本论文闭源与开源划分不同，导致结论可信度不足。'],
            ['technicalRigor', '[A_LIMITS] 但闭源导致外界无法独立验证物理接地结论。'],
            ['reproducibility', '[A_LIMITS] 且闭源限制了社区复现与二次验证。'],
            ['reproducibility', '[A_METHOD] 披露流程，但本文采用闭源抽样评测且权重未提供。'],
            ['reproducibility', '[A_SUMMARY] 整体结果落后，闭源36.6%的数据限制论文的独立复现。']
        ];
        for (const [dim, reason] of forbiddenSelfClosedReasons) {
            assert.throws(
                () => parseDim(dim, reason),
                /其他维度的扣分事实/,
                `Must still reject genuine open-source deduction in ${dim}: ${reason}`
            );
        }
    });

    it('preserves truthful partial-release openSource reason while still overwriting false denial of verified available resources or below-partial score', () => {
        const srcText = 'Code is publicly available at https://github.com/AudioLab/OpenCode.';
        const idBody = {
            ...readerIdentityFormat.header('resources'),
            sourceTextSha256: crypto.createHash('sha256').update(srcText).digest('hex'),
            resources: [{
                type: 'code',
                originalUrl: 'https://github.com/AudioLab/OpenCode',
                finalUrl: 'https://github.com/AudioLab/OpenCode',
                availability: 'available'
            }]
        };
        const codeIdentity = { ...idBody, identitySha256: stableFingerprint(idBody) };
        const analysisText = '## 机器摘要\nhas_code: 是\nhas_model: 否\nhas_dataset: 否\n## 开源详情\n- 代码：https://github.com/AudioLab/OpenCode';

        // Positive: truthful partial release ("代码已开源但权重未公开") WITHOUT artifactProbes MUST be preserved
        const truthfulReason = '[A_OPEN] 代码已开源但权重未公开，暂不构成完整核心产物开放，按部分开放计 6.0 分。';
        const auditTruthful = scoring.parseScoringAuditResult(
            JSON.stringify(makePayload({ openSourceScore: 6.0, openSourceReason: truthfulReason })),
            ALLOWED
        );
        const validatedTruthful = scoring.validateScoringAuditAgainstAnalysis(analysisText, auditTruthful, codeIdentity, srcText);
        assert.equal(validatedTruthful.dimensions.openSource.score, 6.0);
        assert.equal(validatedTruthful.dimensions.openSource.reason, truthfulReason);

        // Negative 1: falsely denying verified available code MUST still be overwritten
        const falseDenyReason = '[A_OPEN] 论文代码未公开且模型权重未公开，暂计部分开放。';
        const auditFalseDeny = scoring.parseScoringAuditResult(
            JSON.stringify(makePayload({ openSourceScore: 6.0, openSourceReason: falseDenyReason })),
            ALLOWED
        );
        const validatedFalseDeny = scoring.validateScoringAuditAgainstAnalysis(analysisText, auditFalseDeny, codeIdentity, srcText);
        assert.notEqual(validatedFalseDeny.dimensions.openSource.reason, falseDenyReason);
        assert.match(validatedFalseDeny.dimensions.openSource.reason, /已由论文来源中的精确链接/);

        // Negative 2: score below partial floor (3.0 < 6.0) MUST still be raised and normalized
        const auditLowScore = scoring.parseScoringAuditResult(
            JSON.stringify(makePayload({ openSourceScore: 3.0, openSourceReason: truthfulReason })),
            ALLOWED
        );
        const validatedLowScore = scoring.validateScoringAuditAgainstAnalysis(analysisText, auditLowScore, codeIdentity, srcText);
        assert.equal(validatedLowScore.dimensions.openSource.score, 6.0);
        assert.notEqual(validatedLowScore.dimensions.openSource.reason, truthfulReason);
    });

    it('rejects unknown [FAKE_ID] bracket tokens in evidenceBoundary outside allowedEvidenceIds', () => {
        const badPayload = makePayload({
            evidenceBoundary: '[A_RESULTS] 论文覆盖公开基准，同时引用了伪造账本项 [FAKE_ID] 作为依据。'
        });
        assert.throws(
            () => scoring.parseScoringAuditResult(JSON.stringify(badPayload), ALLOWED),
            /evidenceBoundary 引用了账本外 ID: FAKE_ID/
        );

        const validMultiId = makePayload({
            evidenceBoundary: '[A_RESULTS] 论文覆盖公开基准，并结合 [A_METHOD] 说明方法边界与假设。'
        });
        assert.doesNotThrow(
            () => scoring.parseScoringAuditResult(JSON.stringify(validMultiId), ALLOWED)
        );
    });
});

it('新评分拒绝重复键和越界原值，旧回读使用原数值协议', () => {
    const raw = JSON.stringify(makePayload());
    const parse = text => scoring.parseScoringAuditResult(text, ALLOWED, {strictResponse:true});
    assert.equal(parse(raw).documentType,'方法研究');
    assert.throws(()=>parse(raw.replace('"score":7.5','"score":1,"score":7.5')),/重复/);
    for (const value of ['7.0004','-0.0004','10.0004']) {
        const changed = raw.replace('"score":7.5','"score":'+value);
        assert.throws(()=>parse(changed), /越界|一位小数/);
    }
    assert.equal(parse(raw.replace('"score":7.5','"score":10')).dimensions.innovation.score,10);
});
