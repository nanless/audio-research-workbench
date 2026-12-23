'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
process.env.PAPER_ANALYZER_MODEL ||= 'muse-spark-1.3-contributor';
process.env.PAPER_ANALYZER_ENDPOINT ||= 'https://invalid.example/v1';
process.env.PAPER_ANALYZER_API_KEY ||= 'unused-test-no-network';
const recovery = require('../scripts/lib/ledger-manifest-recovery');
const engine = require('../scripts/analysis-engine');
const daily = require('../scripts/lib/daily-fresh-source-plan');
const deep = require('../scripts/deep-analyzer');
const facts = require('../scripts/lib/daily-fact-review');
const ledgerRaw = fs.readFileSync('data/runtime/r9-recovery-backups-2044/papers.registry.pre-restore.json');
const ledgerSha = crypto.createHash('sha256').update(ledgerRaw).digest('hex');
const ledger = JSON.parse(ledgerRaw).papers;
const result = JSON.parse(fs.readFileSync('data/runtime/r9-recovery-backups-2044/deep-analysis-result.pre-restore.json'));
const papers = Object.fromEntries(result.papers.map(p => [p.arxivId.replace(/v\d+$/, ''), p]));
const plan = daily.requireDailyFreshSourceRecoveryPlan(result);
const ID = '2612.35317';
test('冻结ledger manifest受控恢复：当前字节与最终层匹配、零重建checkpoint、窄证明可冷核', () => {
    const paper = structuredClone(papers[ID]);
    const realReaderCheck = engine.hasValidIntegratedApiReaderRecords;
    engine.hasValidIntegratedApiReaderRecords = () => true; // mutable ordinal runtime; restore fixture is the frozen backup
    let restored;
    try { restored = recovery.restorePaperFromLedger(paper, ledger[ID], plan, { ledgerFileSha256: ledgerSha, now: '2026-12-23T20:40:00.000+08:00' }); }
    finally { engine.hasValidIntegratedApiReaderRecords = realReaderCheck; }
    assert.equal(Object.keys(restored.analysisManifest.stages).length, 14);
    assert.equal(restored.analysisStageCheckpoints, undefined);
    assert.equal(restored.analysisCheckpoint, undefined);
    assert.deepEqual(restored.analysisFactReviewObligation, paper.analysisFactReviewObligation);
    assert.deepEqual(restored.analysisStaleSnapshots, paper.analysisStaleSnapshots);
    assert.equal(restored.analysis, paper.analysis);
    assert.equal(recovery.validateLedgerRecoveryProof(restored, { plan, paperId: ID }), true);

    const badLedger = structuredClone(paper);
    assert.throws(() => recovery.restorePaperFromLedger(badLedger, ledger[ID], plan, { ledgerFileSha256: '0'.repeat(64) }), /ledger.*SHA/);
    const badText = structuredClone(paper); badText.analysis += 'x';
    assert.throws(() => recovery.restorePaperFromLedger(badText, ledger[ID], plan, { ledgerFileSha256: ledgerSha }), /当前analysis|字节不一致/);
    const badRecord = structuredClone(ledger[ID]); badRecord.analysis += 'x';
    assert.throws(() => recovery.restorePaperFromLedger(paper, badRecord, plan, { ledgerFileSha256: ledgerSha }), /记录.*摘要|不一致/);
    const badPlan = { ...plan, runId: 'other-run' };
    assert.throws(() => recovery.restorePaperFromLedger(paper, ledger[ID], badPlan, { ledgerFileSha256: ledgerSha }), /run|来源/);
    const badStage = structuredClone(ledger[ID]); badStage.analysisManifest.stages.tableRepair.status = 'pending';
    assert.throws(() => recovery.restorePaperFromLedger(paper, badStage, plan, { ledgerFileSha256: ledgerSha }), /摘要|终态阶段|不完整/);
    const forged = structuredClone(restored); forged.ledgerManifestRecoveryProof.runId = 'other-run';
    assert.equal(engine.getIncompleteAnalysisContentReason(forged), '标签阶段记录未通过核验：标签阶段的正文检查点缺失，或正文、受保护内容和标签的哈希与阶段记录不符。');
    const ordinary = structuredClone(paper); delete ordinary.ledgerManifestRecoveryProof; delete ordinary.ledgerManifestRecoveryHistory;
    ordinary.analysisManifest = structuredClone(ledger[ID].analysisManifest); delete ordinary.analysisStageCheckpoints;
    assert.match(engine.getIncompleteAnalysisContentReason(ordinary), /标签阶段记录未通过核验/);
});

test('ledger恢复稿core-only保护：清coreSummaryRepair时保留已设主文checkpoint，普通无恢复记录仍删除', async () => {
    const paper = structuredClone(papers[ID]);
    const realReaderCheck = engine.hasValidIntegratedApiReaderRecords;
    engine.hasValidIntegratedApiReaderRecords = () => true; // frozen backup fixture; live ordinal runtime has later completions
    let restored;
    try { restored = recovery.restorePaperFromLedger(paper, ledger[ID], plan, { ledgerFileSha256: ledgerSha, now: '2026-12-23T21:30:00.000+08:00' }); }
    finally { engine.hasValidIntegratedApiReaderRecords = realReaderCheck; }
    const fb = facts.readFeedback('data/runtime/fact-feedback-r9-35317-coreonly/fact-feedback-2612.35317-2026-12-23-r9-coreonly.json');
    restored.analysisFactReviewObligation = facts.proofFor(fb); delete restored.analysisCheckpoint; delete restored.analysisStageCheckpoints;
    const source = daily.readDailyFreshSource(plan, restored);
    await engine.withPaperAnalysisLock(restored, async () => {
        const bound = facts.validateFeedback(fb, plan, restored);
        facts.withCoreSummaryFactReview(bound, restored, () => {
            assert.equal(deep.prepareCompletedCoreRecovery(restored, source), true);
            assert.equal(restored.analysisCheckpoint, restored.analysis);
            assert.equal(deep.invalidateRecoveryStageIfChanged(restored, restored.analysisManifest,
                'coreSummaryRepair', 'f'.repeat(64)), true);
            assert.equal(restored.analysisCheckpoint, restored.analysis);
            assert.equal(restored.analysisManifest.stages.primaryAnalysis.status, 'complete');
            assert.equal(restored.analysisManifest.stages.coreSummaryRepair, undefined);
            assert.equal(restored.analysisManifest.stages.scoringAudit, undefined);
            const ordinary = structuredClone(paper);
            ordinary.analysisManifest = structuredClone(ledger[ID].analysisManifest);
            delete ordinary.analysisStageCheckpoints;
            ordinary.analysisCheckpoint = ordinary.analysis;
            assert.equal(deep.invalidateRecoveryStageIfChanged(ordinary, ordinary.analysisManifest,
                'coreSummaryRepair', 'f'.repeat(64)), true);
            assert.equal(Object.hasOwn(ordinary, 'analysisCheckpoint'), false);
        });
    });
});
