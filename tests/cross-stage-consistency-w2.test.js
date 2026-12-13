'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { checkMetricScaleDrift, checkOpenSourceConsistency } = require('../scripts/lib/cross-stage-consistency.js');
const { buildReaderContractNotice, readerRequirements } = require('../scripts/lib/reader-contract.js');

describe('跨阶段开源核对区分声明与声明限制', () => {
    const analysis = [
        '## 机器摘要', 'has_code: 否', 'has_model: 否', 'has_dataset: 否',
        '## 开源详情', '- 代码：论文中未提及代码链接', '- 模型权重：论文中未提及',
        '- 数据集：论文中未提及训练集之外的新数据集发布，评测用 200 个 YouTube 视频未给列表与获取方式'
    ].join('\n');
    const check = text => checkOpenSourceConsistency(analysis, {
        implementationSpecs: { openSourceArtifacts: text }
    });

    it('2612.12604 原稿不报警，去掉限定语后仍报告权重冲突', () => {
        const saved = '本次证据未绑定可验证的作者资源链接，不可声称代码、权重、数据或系统已公开，原文提及补充材料与项目网页但未给出可验证地址';
        assert.deepEqual(check(saved), []);
        const issues = check(saved.replace('不可声称', ''));
        assert.deepEqual(issues.map(i => [i.code, i.stage, i.field]), [
            ['cross_stage_opensource_contradiction', 'implementationSpecs.openSourceArtifacts', 'has_model']
        ]);
    });

    it('可下载性仍待确认时不宣称已发布，同时保留独立的肯定陈述', () => {
        const uncertain = '作者代码与权重是否可下载尚不能确认';
        assert.deepEqual(check(uncertain), []);
        assert.deepEqual(check('作者代码与权重可下载').map(i => i.field).sort(), ['has_code','has_model']);
        assert.deepEqual(check(uncertain + '，但完整数据集已公开').map(i => i.field), ['has_dataset']);
        assert.deepEqual(check('代码已公开，权重是否可下载尚不能确认').map(i => i.field), ['has_code']);
    });

    it('两种词序和核心摘要均按声明范围识别否定', () => {
        for (const text of ['不得声称作者已开源代码', '不能声称完整数据集已公开', '不应声称模型权重可下载']) {
            assert.deepEqual(check(text), [], text);
            assert.deepEqual(checkOpenSourceConsistency(analysis + '\n## 核心摘要\n' + text), [], text);
        }
        const core = checkOpenSourceConsistency(analysis + '\n## 核心摘要\n作者已开源代码');
        assert.deepEqual(core.map(i => [i.stage, i.field]), [['coreSummary', 'has_code']]);
    });

    it('不让限制语掩盖前后独立的肯定声明，也不把前一个发布动词套到受限资源上', () => {
        for (const [text, field] of [
            ['不可声称代码已公开，但模型权重已发布', 'has_model'],
            ['不可声称代码已公开且作者已发布权重', 'has_model'],
            ['不可声称代码已公开且完整数据集已发布', 'has_dataset'],
            ['作者已开源代码，不可声称模型权重已公开', 'has_code'],
            ['代码已开源且不可声称模型权重已公开', 'has_code'],
            ['模型权重已公开且不可声称可商用', 'has_model']
        ]) {
            assert.deepEqual(check(text).map(i => i.field), [field], text);
        }
    });
});

describe('PC-P2-3: cross-stage-consistency checkMetricScaleDrift [1, 10)% vs <0.1 decimal check', () => {
    const analysisOf = summary => `## 核心摘要\n${summary}\n\n## 方法概述和架构\n正文。`;

    it('detects 100x decimal-vs-percent drift in [1, 10)% when larger carries % and smaller is bare <0.1', () => {
        const forward = checkMetricScaleDrift(
            analysisOf('模型在测试集上取得 WER 为 0.052。'),
            '实验表明模型 WER 为 5.2%。'
        );
        assert.equal(forward.length, 1);
        assert.equal(forward[0].code, 'cross_stage_metric_scale_drift');
        assert.equal(forward[0].metric, 'WER');

        const reverse = checkMetricScaleDrift(
            analysisOf('模型在中文测试集上 CER 达到 3.8%。'),
            '实验表明模型 CER 为 0.038。'
        );
        assert.equal(reverse.length, 1);
        assert.equal(reverse[0].metric, 'CER');

        const withinTol = checkMetricScaleDrift(
            analysisOf('说话人验证 EER 为 0.043。'),
            '说话人验证 EER 为 4.35%。'
        );
        assert.equal(withinTol.length, 1);
    });

    it('avoids false positives when larger lacks %, smaller has %, or discrepancy exceeds 0.002', () => {
        assert.deepEqual(
            checkMetricScaleDrift(
                analysisOf('模型 WER 为 0.052。'),
                '实验表明模型 WER 为 5.2。'
            ),
            []
        );
        assert.deepEqual(
            checkMetricScaleDrift(
                analysisOf('模型 WER 为 0.05%。'),
                '实验表明模型 WER 为 5.0%。'
            ),
            []
        );
        assert.deepEqual(
            checkMetricScaleDrift(
                analysisOf('模型 WER 为 0.050。'),
                '实验表明模型 WER 为 5.3%。'
            ),
            []
        );
    });
});

describe('PC-P3-2: reader-contract buildReaderContractNotice renders minimumProseChineseChars directly', () => {
    it('renders exact minimumProseChineseChars for short, compact, and normal v5 sources as well as legacy compact', () => {
        const shortNotice = buildReaderContractNotice({ sourceTextChars: 10000 });
        assert.equal(readerRequirements({ sourceTextChars: 10000 }).minimumProseChineseChars, 2800);
        assert.match(shortNotice, /建议不少于 2800 个/);

        const compactNotice = buildReaderContractNotice({ sourceTextChars: 25000 });
        assert.equal(readerRequirements({ sourceTextChars: 25000 }).minimumProseChineseChars, 3400);
        assert.match(compactNotice, /建议不少于 3400 个/);

        const normalNotice = buildReaderContractNotice({ sourceTextChars: 60000 });
        assert.equal(readerRequirements({ sourceTextChars: 60000 }).minimumProseChineseChars, 4500);
        assert.match(normalNotice, /建议不少于 4500 个/);

        const legacyCompactNotice = buildReaderContractNotice({ profile: 'compact-article' });
        assert.match(legacyCompactNotice, /建议不少于 2520 个/);
    });
});
