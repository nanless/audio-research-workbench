'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const deep = require('../scripts/deep-analyzer');
const engine = require('../scripts/analysis-engine');
const { validAnalysisText } = require('./valid-analysis-fixture');
const original = validAnalysisText();
const paper = { arxivId: '2610.90089', title: '标签重试测试' };
const evidence = 'The paper classifies musical instruments with a CNN under low-resource conditions.';
const validSelection = JSON.stringify({ primaryTaskId: 'task.audio-classification', primaryMethodId: 'method.cnn',
    conceptIds: ['task.audio-classification', 'method.cnn', 'setting.low-resource'] });

test('两次标签内容修复被拒后，整篇层不再重新发起相同修复', async () => {
    let calls = 0;
    const result = await engine.analyzePaperWithRetry(paper, {
        maxRetries: 2, retryDelayMs: 0,
        analyzeFn: item => deep.repairTagSelection(item, original, evidence, '修正标签', {
            callModelFn: async () => { calls += 1; return '{}'; }
        })
    });
    assert.equal(result.success, false);
    assert.equal(calls, 2);
    assert.equal(result.result.latestAnalysisAttemptErrorCode, 'CONTRACT_REJECTED');
    assert.equal(result.result.latestAnalysisAttemptRetryable, false);
});

test('标签请求传输失败仍按既有整篇策略重试', async () => {
    let calls = 0;
    const result = await engine.analyzePaperWithRetry(paper, {
        maxRetries: 2, retryDelayMs: 0,
        analyzeFn: item => deep.repairTagSelection(item, original, evidence, '修正标签', {
            callModelFn: async () => {
                calls += 1;
                throw Object.assign(new Error('测试网络暂时不可用'), { code: 'ENOTFOUND', retryable: true });
            }
        })
    });
    assert.equal(result.success, false);
    assert.equal(calls, 3);
    assert.equal(result.result.latestAnalysisAttemptRetryable, true);
});

test('第二次标签修复通过原检查时正常返回，其他正文不变', async () => {
    let calls = 0;
    const result = await deep.repairTagSelection(paper, original, evidence, '修正标签', {
        callModelFn: async () => { calls += 1; return calls === 1 ? '{}' : validSelection; }
    });
    assert.equal(calls, 2);
    assert.equal(deep.parseAnalysis(result).tagValidation.valid, true);
    assert.equal(deep.maskClassificationFields(result), deep.maskClassificationFields(original));
});

test('标签节标题与标签之间有空行时局部修复仍通过且标签节外正文不变', async () => {
    const blankAfterHeading = original.replace('## 标签\n', '## 标签\n\n');
    const normalizedProjection = text => deep.maskClassificationFields(text)
        .replace(/\n(?:[ \t]*\n)+__TAXONOMY_SECTION__/gu, '\n__TAXONOMY_SECTION__');
    assert.notEqual(deep.maskClassificationFields(blankAfterHeading), deep.maskClassificationFields(original));
    const result = await deep.repairTagSelection(paper, blankAfterHeading, evidence, '修正标签', {
        callModelFn: async () => validSelection
    });
    assert.equal(deep.parseAnalysis(result).tagValidation.valid, true);
    assert.equal(normalizedProjection(result), normalizedProjection(blankAfterHeading));
    assert.notEqual(
        normalizedProjection(result.replace('这份测试正文省略了作者与机构信息。', '标签节外正文被改动。')),
        normalizedProjection(blankAfterHeading)
    );
});

test('主任务与下级任务冲突时，修复提示明确列出冲突对并在第二次尝试升档至 low 推理', async () => {
    const utils = require('../scripts/utils');
    const cachePolicy = require('../scripts/lib/deep-prompt-cache-and-cutoff');
    const conflictingAnalysis = original
        .replace(/## 标签\n[\s\S]*?(?=\n##|$)/u, [
            '## 标签',
            '#音频伪造检测 #伪造片段定位 #多模态学习 #指令微调',
            '主任务标签：#音频伪造检测',
            '主方法标签：#多模态学习',
            '补充标签：#伪造片段定位 #指令微调',
            ''
        ].join('\n'))
        .replace(/^primary_task_tag:.*$/mu, 'primary_task_tag: #音频伪造检测')
        .replace(/^primary_method_tag:.*$/mu, 'primary_method_tag: #多模态学习');

    // 主任务为祖先时机械裁剪必须继续返回 null，交由带明确冲突提示的模型修复。
    assert.equal(deep.normalizeRedundantTagAncestors(conflictingAnalysis), null);

    // parseTagRepairResult 拒绝上下级冲突时应点明具体冲突对；非层级冲突不应误报上下级引导。
    assert.throws(
        () => deep.parseTagRepairResult(JSON.stringify({
            primaryTaskId: 'task.audio-forgery',
            primaryMethodId: 'method.multimodal-learning',
            conceptIds: ['task.audio-forgery', 'task.forgery-localization', 'method.multimodal-learning', 'method.instruction-tuning']
        })),
        err => {
            assert.equal(err.code, 'CONTRACT_REJECTED');
            assert.match(err.message, /task\.audio-forgery（#音频伪造检测）与下级概念 task\.forgery-localization（#伪造片段定位）冲突/);
            assert.match(err.message, /primaryTaskId 改为 task\.forgery-localization/);
            return true;
        }
    );
    assert.throws(
        () => deep.parseTagRepairResult(JSON.stringify({
            primaryTaskId: 'task.speech-synthesis',
            primaryMethodId: 'method.transformer',
            conceptIds: ['task.speech-synthesis', 'task.voice-cloning', 'task.av-generation', 'task.audio-understanding', 'method.transformer']
        })),
        err => {
            assert.equal(err.code, 'CONTRACT_REJECTED');
            assert.match(err.message, /任务标签须有 1–3 个/);
            assert.doesNotMatch(err.message, /与下级概念/);
            return true;
        }
    );

    const seenCalls = [];
    const repaired = await deep.repairTagSelection(
        { arxivId: 'conference:acmmm:2026:conference-paper-id:acmmm2026-3835017', title: 'ThinkOmni' },
        conflictingAnalysis,
        'ThinkOmni performs joint audio forgery detection and temporal forgery localization via multimodal instruction tuning.',
        '标签不符合当前词表要求： 主任务标签必须是所选任务中最具体的概念。',
        {
            callModelFn: async (messages, _maxTokens, callOptions) => {
                seenCalls.push({ prompt: messages[0].content, callOptions });
                if (seenCalls.length === 1) {
                    return JSON.stringify({
                        primaryTaskId: 'task.audio-forgery',
                        primaryMethodId: 'method.multimodal-learning',
                        conceptIds: ['task.audio-forgery', 'task.forgery-localization', 'method.multimodal-learning', 'method.instruction-tuning']
                    });
                }
                return JSON.stringify({
                    primaryTaskId: 'task.forgery-localization',
                    primaryMethodId: 'method.multimodal-learning',
                    conceptIds: ['task.forgery-localization', 'method.multimodal-learning', 'method.instruction-tuning']
                });
            }
        }
    );

    assert.equal(seenCalls.length, 2);
    // 第一次尝试已注入原文草稿的具体冲突对，且保持默认 minimal 档位（不设 reasoningStage）。
    assert.match(seenCalls[0].prompt, /task\.audio-forgery（#音频伪造检测）与下级概念 task\.forgery-localization（#伪造片段定位）冲突/);
    assert.equal(seenCalls[0].callOptions.usageContext.stage, 'tagSelection');
    assert.equal(seenCalls[0].callOptions.reasoningStage, undefined);
    // 第二次尝试收到第一次失败的冲突反馈，并升档至 tagSelectionRetry（low），保持温度 0.1 与 analysis 缓存族。
    assert.match(seenCalls[1].prompt, /标签修复结果未通过词表校验/);
    assert.match(seenCalls[1].prompt, /task\.audio-forgery（#音频伪造检测）与下级概念 task\.forgery-localization（#伪造片段定位）冲突/);
    assert.equal(seenCalls[1].callOptions.usageContext.stage, 'tagSelection');
    assert.equal(seenCalls[1].callOptions.reasoningStage, 'tagSelectionRetry');
    assert.equal(utils.STAGE_REASONING_EFFORT_TIERS.tagSelectionRetry, 'low');
    assert.equal(utils.resolveStageReasoningEffort('xhigh', 'muse-spark-1.3-contributor', 'tagSelectionRetry'), 'low');
    assert.equal(utils.resolveStageReasoningEffort('minimal', 'muse-spark-1.3-contributor', 'tagSelectionRetry'), 'minimal');
    assert.equal(cachePolicy.resolveConfiguredStageTemperature({ reasoningStage: 'tagSelectionRetry' }), 0.1);
    assert.equal(cachePolicy.PAPER_STICKY_CACHE_STAGE_FAMILIES.tagSelectionRetry, 'analysis');

    const parsedRepaired = deep.parseAnalysis(repaired);
    assert.equal(parsedRepaired.tagValidation.valid, true);
    assert.equal(parsedRepaired.tagValidation.primaryTaskId, 'task.forgery-localization');
    assert.deepEqual(parsedRepaired.tagValidation.conceptIds, [
        'task.forgery-localization', 'method.multimodal-learning', 'method.instruction-tuning'
    ]);
    assert.equal(deep.maskClassificationFields(repaired), deep.maskClassificationFields(conflictingAnalysis));

    // 无冲突草稿的普通修复不附加无关的上下级冲突文案。
    let cleanPrompt = '';
    await deep.repairTagSelection(paper, original, evidence, '纠正错误场景任务', {
        callModelFn: async messages => {
            cleanPrompt = messages[0].content;
            return validSelection;
        }
    });
    assert.doesNotMatch(cleanPrompt, /与下级概念/);
});
