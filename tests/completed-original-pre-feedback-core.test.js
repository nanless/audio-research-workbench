'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.PAPER_ANALYZER_MODEL ||= 'muse-spark-1.3-contributor';
process.env.PAPER_ANALYZER_ENDPOINT ||= 'https://invalid.example/v1';
process.env.PAPER_ANALYZER_API_KEY ||= 'unused-test-no-network';
const deep = require('../scripts/deep-analyzer');
const facts = require('../scripts/lib/daily-fact-review');
const sanitization = require('../scripts/lib/model-text-sanitization');
const engine = require('../scripts/analysis-engine');
test.mock.method(sanitization, 'canReuseModelTextInputs', () => true);
test.mock.method(engine, 'getIncompleteAnalysisContentReason', () => null);
function originalPaper() {
    const sourceText = 'raw observed source text';
    const sha = require('node:crypto').createHash('sha256').update(sourceText).digest('hex');
    const stages = Object.fromEntries(['primaryAnalysis', 'openSourceScan', 'revision', 'coreSummaryRepair',
        'scoringAudit', 'apiReaderArticle'].map(name => [name, { status: 'complete' }]));
    return { source: { text: sourceText }, paper: { sourceSha256: sha, analysisManifest: {
        sourceAcquisition: { sourceSha256: sha }, sourceAcquisitionFormats: { modelText: { contract: 'x' } }, stages } } };
}
test('deep original no-feedback core qualification accepts source-bound completed original only', () => {
    const { paper, source } = originalPaper();
    paper.analysis = '## 核心摘要\n原文未提供可核对的关键定量结果。';
    assert.equal(deep.completedOriginalPreFeedbackCore(paper, source), true);
    assert.equal(deep.completedOriginalPreFeedbackCore({ ...paper, sourceSha256: '0'.repeat(64) }, source), false);
    const withProof = structuredClone(paper); withProof.analysisManifest.stages.coreSummaryRepair.factReview = { feedbackSha256: 'a'.repeat(64) };
    assert.equal(deep.completedOriginalPreFeedbackCore(withProof, source), false);
    assert.equal(deep.prepareCompletedCoreRecovery(paper, source), false, 'ordinary path without coreOnly scope is not enabled');
});
