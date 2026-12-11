'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const env = { PAPER_ANALYZER_MODEL:'muse-spark-1.3-contributor', PAPER_ANALYZER_ENDPOINT:'https://example.invalid/v1', PAPER_ANALYZER_API_KEY:'test-never-sent', HTTPS_PROXY:'http://127.0.0.1:1' };
Object.assign(process.env, env);
const utils = require('../scripts/utils');
utils.loadEnvFile = () => Object.assign(process.env, env);
utils.requestLlmJson = () => { throw Error('本测试禁止网络'); };
const deep = require('../scripts/deep-analyzer');
const quality = require('../scripts/editorial-quality');
function issues(text) { return quality.findQuantitativeChineseNumerals(text).map(value => ({ code:'quantitative_chinese_numeral', ...value })); }

test('普通数量中文保持原字，不以阿拉伯排版门槛要求重写', () => {
    for (const text of ['模型在两个数据集上评估。','网络采用三层编码器。','每次只调用一次前向传播。','实验使用四核处理器。','训练持续一千步。']) {
        const found = issues(text);
        assert.equal(found.length, 1, text);
        assert.equal(deep.isAllowedReaderNarrativeNumeralIssue(found[0], text), true, text);
        assert.equal(deep.normalizeReaderProseFormatting(text, found), text);
    }
});

test('百分比小数范围配比物理单位和混写仍不豁免', () => {
    for (const text of ['准确率是百分之九十九。','误差为零点九十九。','配比为三比一。','时延十五毫秒。','幅度为四分贝。','得分介于三到五分。','一千零二十四两种设置。']) {
        assert.ok(issues(text).length, text);
        for (const issue of issues(text)) assert.equal(deep.isAllowedReaderNarrativeNumeralIssue(issue, text), false, text);
    }
    const claim = { datasetOrSetting:'Test', splitOrCondition:'test', method:'Ours', baseline:'Base', metric:'Accuracy', value:'99%', unit:'%', direction:'higher', sourceQuote:'Ours accuracy is 95% on the test set.' };
    let result = quality.validateResultClaims([claim], claim.sourceQuote, { minimumClaims:1 });
    assert.ok(result.errors.some(message => /数值 99 未出现在/.test(message)));
    result = quality.validateResultClaims([{ ...claim, value:'百分之九十九' }], claim.sourceQuote, { minimumClaims:1 });
    assert.ok(result.errors.some(message => /value 必须包含可核对的完整数字/.test(message)));
});

test('真实完整Reader解析保留自然计数，表格与来源核验仍执行', () => {
    const sample = require('./reader-signed-draft-fixture').fixture({ noFigures:true });
    const draft = structuredClone(sample.draft);
    const text = '网络采用三层编码器，每次调用一次前向传播，在两个数据集上评估。';
    draft.sections[0].body += '\n\n' + text;
    const options = { requireSourceBindings:true, sourceText:sample.sourceDetails.text, structuredArtifacts:sample.sourceDetails.structuredArtifacts, availableFigureOrdinals:[], allowDeterministicQuoteRepair:true, allowDeterministicUnsupportedClaimPruning:true };
    const result = deep.parseApiReaderArticleResult(JSON.stringify(draft), options);
    assert.ok(result.article.includes(text));
    const broken = structuredClone(draft);
    broken.tableBindings[0].sourceQuotes = ['This quote is not in the sealed source.'];
    assert.throws(() => deep.parseApiReaderArticleResult(JSON.stringify(broken), { ...options, allowDeterministicQuoteRepair:false }), /引文|sourceQuote|source_quotes|来源/);
});

// 2026-12-09 事故根因之一：封印（生成侧 parseCandidate 传 compileCurrent:true、不带
// compiledPlanHeader）与冷重放（compilationOptionsForSavedPlan 当前头带 compileCurrent:true
// + compiledPlanHeader）对 isAllowedReaderNarrativeNumeralIssue 的历史纪元判定必须一致。
// 旧实现仅凭 compiledPlanHeader 把当前重放误判为历史纪元，走窄豁免集把「三组」改写成
// 「3 组」，与生成侧保留「三组」的宽豁免集冲突，cold replay 逐字节失配（"cold
// compiler/parser/final display differs"）。这里用当前纪元头的完整草稿分别按两种选项
// 解析，锁定当前编译的生成与冷重放逐字节一致，且自然计数不被改写。
test('当前编译的生成与冷重放选项对自然计数同规则：封印/冷重放逐字节一致', () => {
    const codec = require('../scripts/lib/protocol-codec');
    const readerFormat = require('../scripts/lib/reader-record-format');
    const sample = require('./reader-signed-draft-fixture').fixture({ noFigures: true });
    const draft = { ...codec.recordHeader('reader-draft', 'reader-draft'),
        ...structuredClone(sample.draft) };
    delete draft.version;
    const keepKinds = ['background', 'problem', 'method_overview', 'component', 'training',
        'result', 'ablation', 'limitation', 'synthesis'];
    draft.sections = draft.sections.filter(section => keepKinds.includes(section.kind));
    for (const section of draft.sections) {
        section.body = section.body.replace(/\[\[CONCEPT_BRIDGE_\d+\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
        section.body = section.body.split(/\n\n+/).filter(block => !block.startsWith('| 比较条件')).join('\n\n');
    }
    draft.conceptBridges = draft.conceptBridges.slice(0, 2)
        .map((bridge, index) => ({ ...bridge, marker: `[[CONCEPT_BRIDGE_${index + 1}]]` }));
    draft.sections.find(section => section.kind === 'method_overview').body
        += '\n\n[[CONCEPT_BRIDGE_1]]\n\n[[CONCEPT_BRIDGE_2]]';
    draft.tableBindings = draft.tableBindings.slice(0, 1);
    const pad = '补充说明：这一节在核对时还要确认比较对象是否处于同一数据划分，指标是否按同一方向读取，'
        + '失败案例是否覆盖训练、验证和部署三种场景；只有这些前提一致，后续差异才可以归因到方法本身，'
        + '而不是口径或采样噪声。';
    for (const section of draft.sections) section.body += '\n\n' + pad;
    draft.sections.find(section => section.kind === 'problem').body
        += '\n\n实验把对照拆成三组数字逐批核对，另设一组复核。';
    const base = {
        requireSourceBindings: true, sourceText: sample.sourceDetails.text,
        structuredArtifacts: sample.sourceDetails.structuredArtifacts,
        availableFigureOrdinals: [], allowDeterministicQuoteRepair: true,
        allowDeterministicUnsupportedClaimPruning: true
    };
    // 生成侧（parseCandidate 形状）：compileCurrent 显式传入，不带 compiledPlanHeader。
    const generated = deep.parseApiReaderArticleResult(JSON.stringify(draft),
        { ...base, compileCurrent: true, requiredProfile: 'integrated-article' });
    assert.ok(generated.article.includes('三组数字'),
        'generation parse must keep the natural-count surface');
    // 冷重放侧（replayNormalCompletion 形状）：compilationOptionsForSavedPlan 当前头。
    const replayOptions = { ...base, ...readerFormat.compilationOptionsForSavedPlan(generated.plan) };
    assert.equal(replayOptions.legacyNarrativeNumeralReplay === true, false,
        'current-header replay must not be classified as legacy era');
    const replayed = deep.parseApiReaderArticleResult(JSON.stringify(draft), replayOptions);
    assert.equal(replayed.article, generated.article,
        'cold replay of a current compile must be byte-identical to generation');
    assert.ok(replayed.article.includes('三组数字'),
        'cold replay must not rewrite natural-count numerals that generation kept');
    // 显式历史纪元重放仍走窄豁免集（行为不回退）。
    const legacyReplayed = deep.parseApiReaderArticleResult(JSON.stringify(draft),
        { ...replayOptions, legacyNarrativeNumeralReplay: true });
    assert.ok(!legacyReplayed.article.includes('三组数字'),
        'legacy replay keeps the narrow natural-count set');
});
