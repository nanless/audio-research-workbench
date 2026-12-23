'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.PAPER_ANALYZER_MODEL ||= 'muse-spark-1.3-contributor';
process.env.PAPER_ANALYZER_ENDPOINT ||= 'https://invalid.example/v1';
process.env.PAPER_ANALYZER_API_KEY ||= 'unused-test-no-network';
const deep = require('../scripts/deep-analyzer');
const feedback = { rejectedPrimaryClaims: ['原文未提供可核对的关键定量结果'] };
test('stale rejected core checkpoint cannot hide the rejected sentence in saved parent analysis', () => {
    const completed = '核心摘要：原文未提供可核对的关键定量结果。其余正文。';
    const staleCheckpoint = '核心摘要：已经改成不含原句的拒绝稿。';
    assert.equal(deep.selectPrimaryLocalFactRepairInput({ analysis: completed, analysisCheckpoint: staleCheckpoint }, feedback), completed);
});
test('normal checkpoint remains preferred and completed text is fallback', () => {
    const completed = '核心摘要：原文未提供可核对的关键定量结果。';
    const currentCheckpoint = '核心摘要：原文未提供可核对的关键定量结果。已保存段落。';
    assert.equal(deep.selectPrimaryLocalFactRepairInput({ analysis: completed, analysisCheckpoint: currentCheckpoint }, feedback), currentCheckpoint);
    assert.equal(deep.selectPrimaryLocalFactRepairInput({ analysis: completed }, feedback), completed);
});
