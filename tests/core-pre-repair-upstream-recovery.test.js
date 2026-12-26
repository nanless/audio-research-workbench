'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.PAPER_ANALYZER_MODEL ||= 'muse-spark-1.3-contributor';
process.env.PAPER_ANALYZER_ENDPOINT ||= 'https://invalid.example/v1';
process.env.PAPER_ANALYZER_API_KEY ||= 'unused-test-no-network';
const deep = require('../scripts/deep-analyzer');
const sanitization = require('../scripts/lib/model-text-sanitization');
const engine = require('../scripts/analysis-engine');
test.mock.method(sanitization, 'canReuseModelTextInputs', () => true);
test.mock.method(engine, 'hasValidAnalysisBody', () => true);

function fixture() {
    const source = { text: 'sealed source text' };
    const sha = require('node:crypto').createHash('sha256').update(source.text).digest('hex');
    const stages = Object.fromEntries(['primaryAnalysis', 'openSourceScan', 'demoLinkScan', 'revision',
        'tableRepair', 'methodRepair', 'structureRepair', 'tagSelection', 'apiReaderArticle']
        .map(name => [name, { status: 'complete', fingerprint: name.padEnd(64, '0').slice(0, 64) }]));
    stages.coreSummaryRepair = { status: 'contract_rejected' };
    return { source, paper: { sourceSha256: sha, analysis: 'old core with rejected sentence',
        analysisManifest: { sourceAcquisition: { sourceSha256: sha }, stages } } };
}

test('core-only pre-repair recovery accepts completed upstream from a rejected-core snapshot only', () => {
    const { paper, source } = fixture();
    assert.equal(deep.completedCorePreRepairUpstream(paper, source), true);
    const completeCore = structuredClone(paper);
    completeCore.analysisManifest.stages.coreSummaryRepair.status = 'complete';
    assert.equal(deep.completedCorePreRepairUpstream(completeCore, source), false,
        'completed old core stays on the ordinary strict same-proof path');
    const scored = structuredClone(paper);
    scored.analysisManifest.stages.scoringAudit = { status: 'complete' };
    assert.equal(deep.completedCorePreRepairUpstream(scored, source), false);
    const missing = structuredClone(paper);
    delete missing.analysisManifest.stages.openSourceScan;
    assert.equal(deep.completedCorePreRepairUpstream(missing, source), false);
    const wrongSource = structuredClone(paper);
    wrongSource.sourceSha256 = '0'.repeat(64);
    assert.equal(deep.completedCorePreRepairUpstream(wrongSource, source), false);
    const failedPrimary = structuredClone(paper);
    failedPrimary.analysisManifest.stages.primaryAnalysis.status = 'transient_failure';
    assert.equal(deep.completedCorePreRepairUpstream(failedPrimary, source), false);
});
