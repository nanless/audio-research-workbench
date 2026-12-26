'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs } = require('../scripts/fact-feedback-new.js');

test('fact-feedback:new 支持主分析与评分反馈选项并保持默认字段', () => {
    const options = parseArgs([
        '--paper', '2612.28142',
        '--scoring-feedback', '修正评分证据方向',
        '--reject-scoring', '原评分证据句',
        '--primary-feedback', '修正主分析开源详情',
        '--reject-primary', '原主分析句',
        '--quote', '4.06'
    ]);
    assert.equal(options.paper, '2612.28142');
    assert.equal(options.scoringFeedback, '修正评分证据方向');
    assert.deepEqual(options.rejectedScoringClaims, ['原评分证据句']);
    assert.equal(options.primaryFeedback, '修正主分析开源详情');
    assert.deepEqual(options.rejectedPrimaryClaims, ['原主分析句']);
    assert.deepEqual(options.sourceQuotes, ['4.06']);
    const plain = parseArgs(['--paper', '2612.28142', '--core-feedback', '核心句']);
    assert.equal(plain.primaryFeedback, '');
    assert.equal(plain.scoringFeedback, '');
    assert.deepEqual(plain.rejectedPrimaryClaims, []);
    assert.deepEqual(plain.rejectedScoringClaims, []);
});

test('fact-feedback:new 拒绝缺少值或未知的主分析/评分参数', () => {
    assert.throws(() => parseArgs(['--paper', '2612.28142', '--scoring-feedback']),
        /--scoring-feedback 需要非空参数值/);
    assert.throws(() => parseArgs(['--paper', '2612.28142', '--reject-scoring', '--quote', 'x']),
        /--reject-scoring 需要非空参数值/);
    assert.throws(() => parseArgs(['--paper', '2612.28142', '--unknown-scoring', 'x']),
        /未知参数/);
});

test('fact-feedback:new 支持成对标签事实反馈并保持其他反馈默认关闭', () => {
    const options = parseArgs([
        '--paper', '2612.35302',
        '--tag-feedback', '主任务应改为健康时序表示学习，不能标为音频特征提取。',
        '--reject-tag', '音频特征提取',
        '--quote', '核心并不是音频或语音任务'
    ]);
    assert.equal(options.tagFeedback, '主任务应改为健康时序表示学习，不能标为音频特征提取。');
    assert.deepEqual(options.rejectedTagClaims, ['音频特征提取']);
    assert.equal(options.readerFeedback, '');
    assert.equal(options.coreFeedback, '');
    assert.equal(options.primaryFeedback, '');
    assert.equal(options.scoringFeedback, '');
    assert.deepEqual(options.sourceQuotes, ['核心并不是音频或语音任务']);
    assert.throws(() => parseArgs(['--paper', '2612.35302', '--tag-feedback']),
        /--tag-feedback 需要非空参数值/);
    assert.throws(() => parseArgs(['--paper', '2612.35302', '--reject-tag', '--quote', 'x']),
        /--reject-tag 需要非空参数值/);
    assert.throws(() => parseArgs(['--paper', '2612.35302', '--unknown-tag', 'x']),
        /未知参数/);
});
