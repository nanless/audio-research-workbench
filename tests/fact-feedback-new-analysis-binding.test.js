'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fb = require('../scripts/fact-feedback-new');
const claims = { rejectedPrimaryClaims: ['原文未提供可核对的关键定量结果'], rejectedCoreClaims: [] };
test('feedback builder binds completed parent when rejected sentence is only there', () => {
    const paper = { analysis: '已完成正文：原文未提供可核对的关键定量结果。', analysisCheckpoint: '拒绝稿：不含原句。' };
    assert.equal(fb.selectCurrentFactFeedbackAnalysis(paper, claims), paper.analysis);
});
test('feedback builder keeps checkpoint when it contains claimant or parent lacks it', () => {
    const withClaim = { analysis: '已完成正文：原文未提供可核对的关键定量结果。', analysisCheckpoint: '当前续跑：原文未提供可核对的关键定量结果。' };
    assert.equal(fb.selectCurrentFactFeedbackAnalysis(withClaim, claims), withClaim.analysisCheckpoint);
    const unrelated = { analysis: '已完成正文。', analysisCheckpoint: '拒绝稿。' };
    assert.equal(fb.selectCurrentFactFeedbackAnalysis(unrelated, { rejectedPrimaryClaims: ['不存在'] }), unrelated.analysisCheckpoint);
});
