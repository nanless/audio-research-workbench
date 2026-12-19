'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
test.mock.method(require('../scripts/env-loader'), 'loadProjectEnv', () => {
    const environment = {
        PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor', PAPER_ANALYZER_ENDPOINT: 'https://invalid.example/v1',
        PAPER_ANALYZER_API_KEY: 'unused-test-no-network', PAPER_ANALYZER_FALLBACK_API_KEYS: '',
        PAPER_ANALYZER_SECONDARY_MODEL: 'muse-spark-1.3-contributor', PAPER_ANALYZER_SECONDARY_ENDPOINT: 'https://invalid.example/v1',
        PAPER_ANALYZER_SECONDARY_API_KEY: 'unused-test-no-network', PAPER_ANALYZER_SECONDARY_FALLBACK_API_KEYS: '',
        PAPER_ANALYZER_TERTIARY_FALLBACK_API_KEY: '', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9'
    };
    Object.assign(process.env, environment);
    return environment;
});
const facts = require('../scripts/lib/daily-fact-review');
const daily = require('../scripts/lib/daily-fresh-source-plan');
const saved = require('../scripts/lib/saved-fact-feedback');
const engine = require('../scripts/analysis-engine');
const deep = require('../scripts/deep-analyzer');
const { createReviewedReaderSample } = require('./reviewed-reader-sample');

function readerOnly(sample, changes = {}) {
    const old = sample.feedback;
    return {
        ...structuredClone(old),
        primaryFeedback: '', rejectedPrimaryClaims: [],
        coreFeedback: '', rejectedCoreClaims: [],
        readerFeedback: old.readerFeedback + '\n只按来源修正资源可用性表述。',
        rejectedReaderClaims: [...old.rejectedReaderClaims, '旧资源表述错误'],
        sourceQuotes: [...old.sourceQuotes],
        ...changes,
    };
}

test('同证明 primary+Reader 上游允许严格 reader-only 父上下文，其余形态仍拒', async t => {
    const sample = await createReviewedReaderSample(t);
    const paper = sample.paper;
    const readerProof = paper.analysisManifest.stages.apiReaderArticle.factReview;
    assert.ok(readerProof);
    paper.analysisManifest.stages.primaryAnalysis.factReview = readerProof;
    paper.analysisManifest.stages.coreSummaryRepair.factReview = {
        ...readerProof, feedbackSha256: 'b'.repeat(64),
    };
    const parentFile = path.join(daily.factFeedbackDirectory(sample.plan), readerProof.feedbackSha256 + '.json');
    fs.mkdirSync(path.dirname(parentFile), { recursive: true });
    fs.writeFileSync(parentFile, JSON.stringify(sample.feedback), { mode: 0o600 });
    assert.equal(facts.proofFor(sample.feedback).feedbackSha256, readerProof.feedbackSha256);
    const feedback = readerOnly(sample);
    assert.equal(saved.readSavedFeedback(paper, sample.plan), null);
    assert.equal(saved.sameProofReaderParentAllowed(paper, sample.plan, feedback), true);

    const missingParent = structuredClone(paper);
    delete missingParent.analysisManifest.stages.primaryAnalysis.factReview;
    assert.equal(saved.sameProofReaderParentAllowed(missingParent, sample.plan, feedback), false);
    const differentParent = structuredClone(paper);
    differentParent.analysisManifest.stages.primaryAnalysis.factReview = {
        ...readerProof, feedbackSha256: 'c'.repeat(64),
    };
    assert.equal(saved.sameProofReaderParentAllowed(differentParent, sample.plan, feedback), false);
    const missingReader = structuredClone(paper);
    delete missingReader.analysisManifest.stages.apiReaderArticle.factReview;
    assert.equal(saved.sameProofReaderParentAllowed(missingReader, sample.plan, feedback), false);
    const readerFailed = structuredClone(paper);
    readerFailed.analysisManifest.stages.apiReaderArticle.status = 'failed';
    assert.equal(saved.sameProofReaderParentAllowed(readerFailed, sample.plan, feedback), false);
    const incompleteUpstream = structuredClone(paper);
    incompleteUpstream.analysisManifest.stages.scoringAudit.status = 'failed';
    assert.equal(saved.sameProofReaderParentAllowed(incompleteUpstream, sample.plan, feedback), false);
    const notReaderOnly = readerOnly(sample, {
        primaryFeedback: '夹带主文修正', rejectedPrimaryClaims: ['旧主文句'],
    });
    assert.equal(saved.sameProofReaderParentAllowed(paper, sample.plan, notReaderOnly), false);
    const badBinding = readerOnly(sample, { coreAnalysisSha256: 'a'.repeat(64) });
    assert.throws(() => saved.sameProofReaderParentAllowed(paper, sample.plan, badBinding),
        /事实反馈绑定检查未通过/);
    const badSource = readerOnly(sample, { sourceFiles: { ...sample.feedback.sourceFiles, 'source.txt': 'd'.repeat(64) } });
    assert.throws(() => saved.sameProofReaderParentAllowed(paper, sample.plan, badSource),
        /事实反馈绑定检查未通过/);
    const checkpointMismatch = structuredClone(paper);
    checkpointMismatch.analysisCheckpoint = checkpointMismatch.analysis + 'x';
    assert.equal(saved.sameProofReaderParentAllowed(checkpointMismatch, sample.plan, feedback), false);

    const oldReader = paper.analysisManifest.stages.apiReaderArticle.factReview;
    const missingInheritance = readerOnly(sample, {
        readerFeedback: '只写新的资源修正，不带旧Reader约束。',
        rejectedReaderClaims: ['旧资源表述错误'],
        sourceQuotes: ['missing'],
    });
    await daily.withDailyFreshAnalysisContext(sample.plan, () =>
        engine.withPaperAnalysisLock(paper, () => assert.rejects(
            saved.analyzeWithRecoveredFeedback(paper, sample.plan, () => assert.fail('不得退回完整分析'), missingInheritance),
            error => error.code === 'DAILY_FACT_REVIEW_INTEGRITY'
                && /Reader|事实约束|来源/.test(error.message))));

    const sentinel = new Error('mock reader refresh reached');
    let observedScope = null;
    t.mock.method(deep, 'refreshApiReaderArticleFromSource', async (target) => {
        const activeScope = facts.current(sample.id);
        let preflightError = null;
        try {
            const source = require('../scripts/lib/model-text-sanitization').currentModelInputSource(target);
            require('../scripts/lib/reader-parent-upstream-preflight').inspectSavedReaderParentUpstream(target, source);
        } catch (error) { preflightError = error; }
        observedScope = { readerOnly: activeScope?.readerOnly,
            sameProofReaderParent: activeScope?.sameProofReaderParent, preflightError };
        throw sentinel;
    });
    const bytes = fs.readFileSync(parentFile);
    fs.unlinkSync(parentFile);
    await daily.withDailyFreshAnalysisContext(sample.plan, () =>
        engine.withPaperAnalysisLock(paper, () => assert.rejects(
            saved.analyzeWithRecoveredFeedback(paper, sample.plan, () => assert.fail('不得退回完整分析'), feedback),
            { code: 'READER_PARENT_FEEDBACK_MISSING' })));
    fs.writeFileSync(parentFile, bytes, { mode: 0o600 });
    await daily.withDailyFreshAnalysisContext(sample.plan, () =>
        engine.withPaperAnalysisLock(paper, () => assert.rejects(
            saved.analyzeWithRecoveredFeedback(paper, sample.plan, () => assert.fail('不得退回完整分析'), feedback),
            error => error === sentinel || error.code === 'READER_RETURN_PROTECTION_REJECTED')));
    assert.equal(observedScope.readerOnly, true);
    assert.equal(observedScope.sameProofReaderParent, true);
    assert.ok(!observedScope.preflightError
        || !/Reader父阶段预检须在当前日更论文锁/.test(observedScope.preflightError.message),
    `同证明 Reader 作用域不应被上游预检拒绝：${observedScope.preflightError?.message}`);
});

test('严格同证明 Reader 作用域保护已完成固定上游以兼容恢复检查点错位，损坏上游仍拒', async t => {
    const sample = await createReviewedReaderSample(t);
    const paper = sample.paper;
    const readerProof = paper.analysisManifest.stages.apiReaderArticle.factReview;
    paper.analysisManifest.stages.primaryAnalysis.factReview = readerProof;
    paper.analysisManifest.stages.coreSummaryRepair.factReview = {
        ...readerProof, feedbackSha256: 'b'.repeat(64),
    };
    const parentFile = path.join(daily.factFeedbackDirectory(sample.plan), readerProof.feedbackSha256 + '.json');
    fs.mkdirSync(path.dirname(parentFile), { recursive: true });
    fs.writeFileSync(parentFile, JSON.stringify(sample.feedback), { mode: 0o600 });
    const feedback = readerOnly(sample);
    const sentinel = new Error('mock same-proof reader refresh reached');
    let observed = null;
    let brokenObserved = null;
    t.mock.method(deep, 'refreshApiReaderArticleFromSource', async target => {
        const activeScope = facts.current(sample.id);
        const source = require('../scripts/lib/model-text-sanitization').currentModelInputSource(target);
        require('./helpers/normal-reader-parent-fingerprints').installCurrentParentFingerprints(target, source);
        target.analysisStageCheckpoints.primaryAnalysis = 'rolled-over checkpoint that no longer matches saved openSourceScan input';
        let preflightError = null;
        try {
            const proof = require('../scripts/lib/reader-parent-upstream-preflight')
                .inspectSavedReaderParentUpstream(target, source);
            observed = { sameProofReaderParent: activeScope?.sameProofReaderParent,
                current: proof.current, prerequisiteCurrent: proof.prerequisiteCurrent,
                invalidatedStages: proof.invalidatedStages };
        } catch (error) { preflightError = error; observed = { preflightError }; }
        const broken = structuredClone(target);
        broken.analysisManifest.stages.scoringAudit.status = 'failed';
        try {
            const proof = require('../scripts/lib/reader-parent-upstream-preflight')
                .inspectSavedReaderParentUpstream(broken, source);
            brokenObserved = { current: proof.current, prerequisiteCurrent: proof.prerequisiteCurrent };
        } catch (error) { brokenObserved = { error: error.message }; }
        throw sentinel;
    });
    await daily.withDailyFreshAnalysisContext(sample.plan, () =>
        engine.withPaperAnalysisLock(paper, () => assert.rejects(
            saved.analyzeWithRecoveredFeedback(paper, sample.plan, () => assert.fail('不得退回完整分析'), feedback),
            error => error === sentinel || error.code === 'READER_RETURN_PROTECTION_REJECTED')));
    assert.equal(observed.sameProofReaderParent, true);
    assert.equal(observed.preflightError, undefined,
        `严格同证明上游保护不得被预检拒绝：${observed.preflightError?.message}`);
    assert.equal(observed.current, true);
    assert.equal(observed.prerequisiteCurrent, true);
    assert.deepEqual(observed.invalidatedStages, []);
    assert.equal(brokenObserved.current, false,
        `已完成上游损坏时仍须拒绝：${JSON.stringify(brokenObserved)}`);
});
