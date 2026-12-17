'use strict';
// Reader 子反馈继承旧评分反馈时，完成核验须能同时识别 scoringAudit 父包。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const daily = require('../scripts/lib/daily-fresh-source-plan');
const facts = require('../scripts/lib/daily-fact-review');
const engine = require('../scripts/analysis-engine');
const contract = require('../scripts/analysis-contract');
const scoringRecord = require('../scripts/lib/scoring-record-format');
const utils = require('../scripts/utils');
const saved = require('../scripts/lib/saved-fact-feedback');

test('评分反馈父包之后的新Reader子反馈可被完成核验识别', t => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reader-after-scoring-'));
    try {
        const parentProof = {
            contract: 'daily-bound-fact-review-v1', paperId: '2612.24746',
            runId: '11111111-1111-4111-8111-111111111111', batchDate: '2026-12-16',
            feedbackSha256: 'a'.repeat(64), coreAnalysisSha256: 'c'.repeat(64),
            coreSummarySha256: 'd'.repeat(64),
            sourceFiles: { 'source.txt': 'e'.repeat(64), 'source.pdf': 'f'.repeat(64) }
        };
        const readerProof = {
            ...parentProof, feedbackSha256: 'b'.repeat(64)
        };
        const parentFeedback = {
            paperId: '2612.24746', scoringFeedback: '评分明细须注明消融基线属于表 4 Base 行。',
            primaryFeedback: '', coreFeedback: '', readerFeedback: '', tagFeedback: '',
            rejectedScoringClaims: ['旧评分错句'], rejectedPrimaryClaims: [], rejectedCoreClaims: [],
            rejectedReaderClaims: [], rejectedTagClaims: [], sourceQuotes: ['Base 3.04 3.34 1.74']
        };
        const readerFeedback = {
            ...parentFeedback, scoringFeedback: '', readerFeedback: '删除无法修正的 artifact 表。',
            rejectedScoringClaims: [], rejectedReaderClaims: ['旧表'], sourceQuotes: []
        };
        const stages = Object.fromEntries(contract.REQUIRED_RECOVERY_STAGES.map(stage => [stage,
            { status: 'complete' }]));
        stages.scoringAudit = { status: 'complete', scoringFactReview: parentProof };
        stages.apiReaderArticle = { status: 'complete', factReview: readerProof };
        const paper = {
            arxivId: '2612.24746v1', id: '2612.24746', analysis: '正文', analysisManifest: { stages }
        };
        const plan = { runId: parentProof.runId, batchDate: parentProof.batchDate, runDir: temp };
        fs.writeFileSync(path.join(temp, `${parentProof.feedbackSha256}.json`), '{}\n');
        fs.writeFileSync(path.join(temp, `${readerProof.feedbackSha256}.json`), '{}\n');
        t.mock.method(daily, 'factFeedbackDirectory', () => temp);
        t.mock.method(daily, 'isPaperBoundToPlan', () => true);
        t.mock.method(facts, 'validateProof', proof => proof);
        t.mock.method(facts, 'readFeedback', filename => {
            return filename.endsWith(`${parentProof.feedbackSha256}.json`) ? parentFeedback : readerFeedback;
        });
        t.mock.method(facts, 'validateFeedback', feedback => ({
            feedback,
            proof: feedback.readerFeedback ? readerProof : parentProof
        }));
        t.mock.method(engine, 'hasValidAnalysisBody', () => true);
        t.mock.method(engine, 'scoringAuditBindsFinalAnalysis', () => true);
        t.mock.method(engine, 'scoringStabilityIsResolved', () => true);
        t.mock.method(contract, 'validateTagStageProof', () => null);
        t.mock.method(contract, 'validateCoreSummaryStageBinding', () => null);
        t.mock.method(scoringRecord, 'hasScoringAuditFormat', () => true);
        t.mock.method(utils, 'parseAnalysis', () => ({}));

        const recovered = saved.readSavedFeedback(paper, plan);
        assert.ok(recovered, '应恢复评分父包与Reader子包');
        assert.equal(recovered.savedParentStage, 'scoringAudit');
        assert.equal(recovered.feedback, parentFeedback);
        assert.equal(recovered.readerFeedback, readerFeedback);
        assert.equal(recovered.paper, paper);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('评分父包混入非评分反馈或缺少评分反馈时不得冒充Reader父包', t => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reader-after-scoring-bad-'));
    try {
        const parentProof = {
            contract: 'daily-bound-fact-review-v1', paperId: '2612.24746',
            runId: '11111111-1111-4111-8111-111111111111', batchDate: '2026-12-16',
            feedbackSha256: 'a'.repeat(64), coreAnalysisSha256: 'c'.repeat(64),
            coreSummarySha256: 'd'.repeat(64),
            sourceFiles: { 'source.txt': 'e'.repeat(64), 'source.pdf': 'f'.repeat(64) }
        };
        const readerProof = { ...parentProof, feedbackSha256: 'b'.repeat(64) };
        const parentFeedback = {
            paperId: '2612.24746', scoringFeedback: '评分反馈',
            primaryFeedback: '', coreFeedback: '', readerFeedback: '', tagFeedback: '',
            rejectedScoringClaims: [], rejectedPrimaryClaims: [], rejectedCoreClaims: [],
            rejectedReaderClaims: [], rejectedTagClaims: [], sourceQuotes: []
        };
        const readerFeedback = {
            ...parentFeedback, scoringFeedback: '', readerFeedback: 'Reader子反馈',
            rejectedReaderClaims: ['旧表'], sourceQuotes: []
        };
        const stages = Object.fromEntries(contract.REQUIRED_RECOVERY_STAGES.map(stage => [stage,
            { status: 'complete' }]));
        stages.scoringAudit = { status: 'complete', scoringFactReview: parentProof };
        stages.apiReaderArticle = { status: 'complete', factReview: readerProof };
        const paper = {
            arxivId: '2612.24746v1', id: '2612.24746', analysis: '正文', analysisManifest: { stages }
        };
        const plan = { runId: parentProof.runId, batchDate: parentProof.batchDate, runDir: temp };
        fs.writeFileSync(path.join(temp, `${parentProof.feedbackSha256}.json`), '{}\n');
        fs.writeFileSync(path.join(temp, `${readerProof.feedbackSha256}.json`), '{}\n');
        t.mock.method(daily, 'factFeedbackDirectory', () => temp);
        t.mock.method(daily, 'isPaperBoundToPlan', () => true);
        t.mock.method(facts, 'validateProof', proof => proof);
        t.mock.method(facts, 'readFeedback', filename => filename.endsWith(`${parentProof.feedbackSha256}.json`)
            ? parentFeedback : readerFeedback);
        t.mock.method(facts, 'validateFeedback', feedback => ({
            feedback, proof: feedback.readerFeedback ? readerProof : parentProof
        }));
        t.mock.method(engine, 'hasValidAnalysisBody', () => true);
        t.mock.method(engine, 'scoringAuditBindsFinalAnalysis', () => true);
        t.mock.method(engine, 'scoringStabilityIsResolved', () => true);
        t.mock.method(contract, 'validateTagStageProof', () => null);
        t.mock.method(contract, 'validateCoreSummaryStageBinding', () => null);
        t.mock.method(scoringRecord, 'hasScoringAuditFormat', () => true);
        t.mock.method(utils, 'parseAnalysis', () => ({}));

        assert.ok(saved.readSavedFeedback(paper, plan));
        parentFeedback.coreFeedback = '不该混入';
        assert.equal(saved.readSavedFeedback(paper, plan), null);
        parentFeedback.coreFeedback = '';
        parentFeedback.scoringFeedback = '';
        assert.equal(saved.readSavedFeedback(paper, plan), null);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});
