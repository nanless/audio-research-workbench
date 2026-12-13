'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const Config = require('../scripts/config.js');
const deepAnalyzer = require('../scripts/deep-analyzer.js');
const pool = require('../scripts/llm-account-pool.js');
const utils = require('../scripts/utils.js');
const fetchPapers = require('../scripts/fetch-papers.js');
const fullFetch = require('../scripts/full-fetch.js');
const dailyPlan = require('../scripts/lib/daily-fresh-source-plan.js');
const arxivSource = require('../scripts/lib/fresh-arxiv-rewrite-source.js');
const filterScopeEvidence = require('../scripts/lib/filter-scope-evidence.js');
const stopControl = require('../scripts/lib/analysis-stop-control.js');
const analysisEngine = require('../scripts/analysis-engine.js');
const digestStatus = require('../scripts/digest-status.js');
const doctor = require('../scripts/doctor.js');

function sha256(bufOrText) {
    return crypto.createHash('sha256').update(bufOrText).digest('hex');
}

function makeTempDir(prefix) {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ═══════════════════════════════════════════════════════
// Deliverable 1: Dual-Branch Parallelism (deep-analyzer.js)
// ═══════════════════════════════════════════════════════

test('D1-1: executeDualBranchAnalysisAndReader runs Branch A and Branch B concurrently and merges cleanly', async () => {
    const events = [];
    let branchAResolved = false;
    let branchBStartedBeforeAFinished = false;

    const result = await deepAnalyzer.executeDualBranchAnalysisAndReader({
        runBranchA: async () => {
            events.push('A:start');
            await sleep(45);
            branchAResolved = true;
            events.push('A:end');
            return { ok: 'A' };
        },
        runBranchB: async () => {
            events.push('B:start');
            if (!branchAResolved) branchBStartedBeforeAFinished = true;
            await sleep(20);
            events.push('B:end');
            return { ok: 'B' };
        },
        onMerge: ({ branchAOutcome, branchBOutcome }) => {
            events.push(`merge:${branchAOutcome.status}:${branchBOutcome.status}`);
        }
    });

    assert.equal(branchBStartedBeforeAFinished, true, 'Branch B must start before Branch A completes');
    assert.deepEqual(result, { branchA: { ok: 'A' }, branchB: { ok: 'B' } });
    assert.equal(events.at(-1), 'merge:fulfilled:fulfilled');
});

test('D1-1: mergeDualBranchStateToCanonical merges disjoint Branch A and Branch B stages without clobbering', () => {
    const targetPaper = { arxivId: '2611.10001' };
    const targetManifest = { stages: { existingStage: { status: 'complete' } }, contracts: {} };

    const branchAState = {
        analysisCheckpoint: '## 机器摘要\nBranch A analysis',
        analysisStageCheckpoints: {
            primaryAnalysis: 'draft-a',
            revision: 'rev-a',
            coreSummaryRepair: 'core-a'
        },
        analysisManifest: {
            stages: {
                primaryAnalysis: { status: 'complete', fingerprint: 'fp-a1' },
                revision: { status: 'complete', fingerprint: 'fp-a2' },
                coreSummaryRepair: { status: 'complete', fingerprint: 'fp-a3' },
                // Should NOT overwrite Branch B stage even if stale copy exists in A
                apiReaderArticle: { status: 'pending', fingerprint: 'stale-a' }
            },
            contracts: {
                coreSummary: { contract: 'core-summary-v3' },
                apiReaderArticle: { contract: 'stale-reader-contract' }
            }
        }
    };

    const branchBState = {
        paper: {
            apiReaderArticle: '# Reader Article Body',
            apiReaderPlan: { sections: [] },
            apiReaderFigures: [{ ordinal: 1 }],
            apiReaderAuthors: { authors: [] },
            apiReaderResources: { identitySha256: 'res-sha-b', resources: [] },
            apiReaderArticleSha256: 'art-sha-b',
            apiReaderPlanSha256: 'plan-sha-b'
        },
        analysisManifest: {
            stages: {
                // Should NOT clobber Branch A stages
                primaryAnalysis: { status: 'pending', fingerprint: 'stale-b' },
                apiReaderArticle: { status: 'complete', articleSha256: 'art-sha-b' }
            },
            contracts: {
                apiReaderArticle: { contract: 'reader-v3' },
                apiReaderResourceIdentity: { contract: 'resource-id-v1' },
                coreSummary: { contract: 'stale-b-core' }
            }
        }
    };

    deepAnalyzer.mergeDualBranchStateToCanonical(targetPaper, targetManifest, branchAState, branchBState);

    assert.equal(targetPaper.analysisCheckpoint, '## 机器摘要\nBranch A analysis');
    assert.equal(targetPaper.analysisStageCheckpoints.coreSummaryRepair, 'core-a');
    assert.equal(targetPaper.apiReaderArticle, '# Reader Article Body');
    assert.equal(targetPaper.apiReaderArticleSha256, 'art-sha-b');
    assert.equal(targetPaper.apiReaderResources.identitySha256, 'res-sha-b');
    assert.equal(targetManifest.stages.existingStage.status, 'complete');
    assert.equal(targetManifest.stages.primaryAnalysis.fingerprint, 'fp-a1');
    assert.equal(targetManifest.stages.coreSummaryRepair.fingerprint, 'fp-a3');
    assert.equal(targetManifest.stages.apiReaderArticle.status, 'complete');
    assert.equal(targetManifest.stages.apiReaderArticle.articleSha256, 'art-sha-b');
    assert.equal(targetManifest.contracts.coreSummary.contract, 'core-summary-v3');
    assert.equal(targetManifest.contracts.apiReaderArticle.contract, 'reader-v3');
    assert.equal(targetManifest.contracts.apiReaderResourceIdentity.contract, 'resource-id-v1');
});

test('D1-1: executeDualBranchAnalysisAndReader preserves fulfilled sibling checkpoint on partial failure and prioritizes run-scope error', async () => {
    let merged = null;
    const errA = Object.assign(new Error('Branch A transient failure'), { code: 'TRANSIENT' });
    await assert.rejects(
        () => deepAnalyzer.executeDualBranchAnalysisAndReader({
            runBranchA: async () => {
                await sleep(10);
                throw errA;
            },
            runBranchB: async () => ({ readerSaved: true }),
            onMerge: outcomes => { merged = outcomes; }
        }),
        error => error === errA
    );
    assert.equal(merged.branchAOutcome.status, 'rejected');
    assert.equal(merged.branchBOutcome.status, 'fulfilled');
    assert.deepEqual(merged.branchBOutcome.value, { readerSaved: true });

    const runScopeErrB = Object.assign(new Error('Auth failed'), { scope: 'run', status: 401 });
    await assert.rejects(
        () => deepAnalyzer.executeDualBranchAnalysisAndReader({
            runBranchA: async () => { throw errA; },
            runBranchB: async () => { throw runScopeErrB; }
        }),
        error => error === runScopeErrB
    );
});

test('D1-1 (Blocker #4.3): executeDualBranchAnalysisAndReader immediately triggers stop-control on scope=run and never swallows primaryFailureResult.errorScope=run', async () => {
    // Case A: Branch A returns primaryFailureResult with errorScope='run' while Branch B fails with paper-scope or ANALYSIS_STOP_REQUESTED
    let stopReasonA = null;
    let siblingSawStop = false;
    const primaryRunOutcome = await stopControl.withAnalysisStopControl(async () => {
        return deepAnalyzer.executeDualBranchAnalysisAndReader({
            runBranchA: async () => ({
                primaryFailureResult: { error: '401 invalid key', errorCode: 'MODEL_AUTH_ERROR', errorScope: 'run' }
            }),
            runBranchB: async () => {
                await sleep(15);
                siblingSawStop = stopControl.isAnalysisStopRequested();
                stopControl.assertMayStartRequest();
                return { shouldNotReach: true };
            },
            requestStop: reason => {
                stopReasonA = reason;
                stopControl.requestAnalysisStop(reason);
            }
        });
    });
    assert.equal(stopReasonA, 'MODEL_AUTH_ERROR');
    assert.equal(siblingSawStop, true, 'sibling branch must observe stop-control immediately');
    assert.equal(primaryRunOutcome.branchA.primaryFailureResult.errorScope, 'run');
    assert.equal(primaryRunOutcome.branchB, null);

    // Case B: Branch B throws root scope='run' error while Branch A throws secondary ANALYSIS_STOP_REQUESTED
    const rootAuthErrB = Object.assign(new Error('HTTP 401 unauthorized'), { code: 'MODEL_AUTH_ERROR', scope: 'run', status: 401 });
    await stopControl.withAnalysisStopControl(async () => {
        await assert.rejects(
            () => deepAnalyzer.executeDualBranchAnalysisAndReader({
                runBranchA: async () => {
                    await sleep(15);
                    stopControl.assertMayStartRequest();
                },
                runBranchB: async () => {
                    throw rootAuthErrB;
                }
            }),
            err => err === rootAuthErrB
        );
    });
});

test('D1-1: classifyModelRequestError honors non-retryable transport errors and primaryFailureResult is not masked by Branch B', async () => {
    const sentinel = Object.assign(new Error('non-retryable sentinel'), { retryable: false });
    let calls = 0;
    await assert.rejects(
        () => deepAnalyzer.callModelWithConfig([{ role: 'user', content: 'offline' }], 128, 3, {
            endpoint: 'https://model.example/v1', model: 'muse-spark-1.3-contributor', key: 'offline-test-key',
            overallTimeoutMs: 5000, sleepFn: async () => assert.fail('non-retryable error must not back off'),
            requestFn: async () => { calls++; throw sentinel; }
        }),
        error => error.code === 'MODEL_REQUEST_FAILED' && error.retryable === false && error.scope !== 'run'
    );
    assert.equal(calls, 1);

    const primaryFailureResult = { error: 'non-retryable sentinel', errorCode: 'MODEL_REQUEST_FAILED', errorScope: null };
    const merged = await deepAnalyzer.executeDualBranchAnalysisAndReader({
        runBranchA: async () => ({ primaryFailureResult }),
        runBranchB: async () => {
            await sleep(5);
            throw Object.assign(new Error('non-retryable sentinel'), { code: 'MODEL_REQUEST_FAILED', scope: 'paper' });
        }
    });
    assert.equal(merged.branchA.primaryFailureResult, primaryFailureResult);
    assert.equal(merged.branchB, null);
});

test('D1-1 (Blocker #4.2): saveAnalysisCheckpoint with omitStageKeys and empty analysis never stamps apiReaderArticle checkpoint', () => {
    const paper = { arxivId: '2611.10099' };
    const manifest = {
        stages: {
            apiReaderArticle: { status: 'complete', articleSha256: 'abc' },
            primaryAnalysis: { status: 'complete' }
        }
    };
    deepAnalyzer.saveAnalysisCheckpoint(paper, 'pre-scoring draft', manifest, null, {
        omitStageKeys: ['apiReaderArticle']
    });
    assert.equal(paper.analysisStageCheckpoints.primaryAnalysis, 'pre-scoring draft');
    assert.equal(paper.analysisStageCheckpoints.apiReaderArticle, undefined, 'pre-scoring onMerge must not stamp apiReaderArticle checkpoint');

    // Empty analysis also never stamps apiReaderArticle even without omitStageKeys
    const paperEmpty = { arxivId: '2611.10100' };
    deepAnalyzer.saveAnalysisCheckpoint(paperEmpty, '', manifest, null);
    assert.equal(paperEmpty.analysisStageCheckpoints.apiReaderArticle, undefined, 'empty analysis must not stamp apiReaderArticle checkpoint');
});

test('D1-1: isParallelReaderBranchEnabled defaults true and respects PD_PARALLEL_READER_BRANCH=0 opt-out', () => {
    assert.equal(deepAnalyzer.isParallelReaderBranchEnabled({}), true);
    assert.equal(deepAnalyzer.isParallelReaderBranchEnabled({ PD_PARALLEL_READER_BRANCH: '1' }), true);
    assert.equal(deepAnalyzer.isParallelReaderBranchEnabled({ PD_PARALLEL_READER_BRANCH: '0' }), false);
    assert.equal(deepAnalyzer.isParallelReaderBranchEnabled({ PD_PARALLEL_READER_BRANCH: 'false' }), false);
    assert.equal(deepAnalyzer.isParallelReaderBranchEnabled({ PD_PARALLEL_READER_BRANCH: 'off' }), false);
});

// 2026-12-09 日更（80 篇）首轮在第 1 组被批量中止：双分支并行 Branch B 里
// readerManifest 是 structuredClone 的独立对象，完成 stage 写在其中，而
// sealCompletion 从 targetPaper.analysisManifest（克隆时刻的旧阶段，首轮缺失、
// 续跑为 invalid_output）读取，报 "final article/plan stage not ready"（scope=run）
// 中止整批；npm run batch 续跑同一错误确定性复现。中毒论文 2612.12673v1 /
// 2612.12166v1 的保存稿与封存 request-diagnostics 完整，以下用真实材料复刻
// Branch B 的封印时序：先证旧机制必然失败（反例），再证生产修复路径
// bindReaderCompletionManifest 封印成功（正例），最后证门对不一致仍拒（门反例）。
const INCIDENT_RUN_ID = 'f8f2a03e-2c1d-42a7-92a7-3494cbd79cc5';
const INCIDENT_CASES = [
    { paperId: '2612.12673v1', candidate: '2af8cc7e164935e5c375b298d6e83b75f03590e8e9f2c583d7527eeeb7144121.json' },
    { paperId: '2612.12166v1', candidate: '587d3ded83706df889360edb91cb717a780d21cfbd7019ebb1efeb08d29db758.json' }
];

function incidentMaterialsAvailable() {
    const ledger = require('../scripts/lib/llm-usage-ledger');
    const usageDir = path.resolve(Config.FILES.llmUsageDir);
    const runDir = path.join(__dirname, '..', 'data/runtime/daily-fresh-source-runs', INCIDENT_RUN_ID);
    let savedPapers;
    try {
        const saved = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data/current/deep-analysis-result.json'), 'utf8'));
        savedPapers = Array.isArray(saved) ? saved : saved.papers;
    } catch { return false; }
    for (const { paperId, candidate } of INCIDENT_CASES) {
        const entry = savedPapers.find(paper => paper.arxivId === paperId);
        if (!entry?.apiReaderArticle || !entry?.apiReaderPlan
            || entry.analysisManifest?.stages?.apiReaderArticle?.status !== 'invalid_output') return false;
        const candidatePath = path.join(runDir, 'reader-attempts', candidate);
        if (!fs.existsSync(candidatePath) || !fs.existsSync(path.join(runDir, 'run.json'))) return false;
        const record = JSON.parse(fs.readFileSync(candidatePath, 'utf8')).payload?.ordinalPatchCompilations?.[0];
        if (!record) return false;
        const sealPath = path.join(runDir, 'reader-attempts', 'request-diagnostics', record.requestId + '.ordinal-seal.json');
        if (!fs.existsSync(sealPath)) return false;
        const seal = JSON.parse(fs.readFileSync(sealPath, 'utf8'));
        if (!Array.isArray(seal.usageRecords) || !seal.usageRecords.every(ref =>
            ledger.isUsageLedgerFile(ledger.resolveUsageLedgerFile(usageDir, ref.file), usageDir))) return false;
    }
    return true;
}

test('D1-1 (2026-12-09 生产事故): Branch B 封印前必须绑定 targetManifest，否则误报 stage not ready 中止整批', {
    skip: !incidentMaterialsAvailable() && '2026-12-09 saved poisoned papers/candidates/diagnostics are not present'
}, (t) => {
    const fresh = require('../scripts/lib/fresh-analysis-context');
    const repair = require('../scripts/lib/reader-repair');
    const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
    const saved = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data/current/deep-analysis-result.json'), 'utf8'));
    const savedPapers = Array.isArray(saved) ? saved : saved.papers;
    const realRunDir = path.join(__dirname, '..', 'data/runtime/daily-fresh-source-runs', INCIDENT_RUN_ID);
    const workspace = makeTempDir('phase-d-20261209-seal-');
    const originalRunsDir = Config.FILES.dailyFreshSourceRunsDir;
    t.after(() => {
        Config.FILES.dailyFreshSourceRunsDir = originalRunsDir;
        fs.rmSync(workspace, { recursive: true, force: true });
    });

    for (const { paperId, candidate } of INCIDENT_CASES) {
        const entry = savedPapers.find(paper => paper.arxivId === paperId);
        const canonicalId = paperId.replace(/v\d+$/, '');
        const runDir = path.join(workspace, INCIDENT_RUN_ID);
        const attempts = path.join(runDir, 'reader-attempts');
        const diagnostics = path.join(attempts, 'request-diagnostics');
        fs.mkdirSync(diagnostics, { recursive: true, mode: 0o700 });
        fs.cpSync(path.join(realRunDir, 'run.json'), path.join(runDir, 'run.json'));
        fs.cpSync(path.join(realRunDir, 'sources', canonicalId), path.join(runDir, 'sources', canonicalId), { recursive: true });
        const candidatePayload = JSON.parse(fs.readFileSync(path.join(realRunDir, 'reader-attempts', candidate), 'utf8'));
        const record = candidatePayload.payload.ordinalPatchCompilations[0];
        for (const name of fs.readdirSync(path.join(realRunDir, 'reader-attempts', 'request-diagnostics'))) {
            if (name.startsWith(record.requestId)) {
                fs.cpSync(path.join(realRunDir, 'reader-attempts', 'request-diagnostics', name), path.join(diagnostics, name));
            }
        }
        // seal 记录里的 witness 绝对路径随材料一起搬迁，字节 pin 同步重算；真实付费
        // 请求、响应、编译记录、witness 内容与费用账本本身不改写。
        const sealFile = path.join(diagnostics, record.requestId + '.ordinal-seal.json');
        const seal = JSON.parse(fs.readFileSync(sealFile, 'utf8'));
        for (const witness of seal.witnesses) witness.path = path.join(diagnostics, path.basename(witness.path));
        fs.writeFileSync(sealFile, JSON.stringify(seal, null, 2) + '\n', { mode: 0o600 });
        record.pins = { ...record.pins, sealSha256: sha256(fs.readFileSync(sealFile)) };

        Config.FILES.dailyFreshSourceRunsDir = workspace;
        const lockMock = test.mock.method(analysisEngine, 'paperAnalysisLockHeld', () => true);
        try {
            const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
            fresh.withFreshAnalysisContext({ runDir, runId: INCIDENT_RUN_ID, sourceExpectations: run.sourceExpectations }, () => {
                const source = fresh.readFreshSource(runDir, { arxivId: paperId },
                    { runId: INCIDENT_RUN_ID, sourceExpectations: run.sourceExpectations });
                const paper = { arxivId: paperId, freshRewriteProvenance: entry.freshRewriteProvenance,
                    analysisManifest: { freshRewriteProvenance: entry.freshRewriteProvenance, contracts: {}, stages: {} } };
                fresh.attachFreshSourceRecord(paper, paper.analysisManifest, source);
                const pixelFigureOrdinals = (candidatePayload.payload.imageEvidence || [])
                    .filter(image => image?.kind === 'figure').map(image => image.ordinal);
                const compilation = JSON.parse(fs.readFileSync(
                    path.join(diagnostics, record.requestId + '.ordinal-compiled.json'), 'utf8'));
                const normalized = {};
                deepAnalyzer.normalizeApiReaderRecoveryDraftForSource(structuredClone(compilation.afterDraft), [], {
                    paperId, sourceText: source.text, structuredArtifacts: source.structuredArtifacts,
                    pixelFigureOrdinals, draftOrderMappings: []
                }, normalized);
                repair.saveFailedCandidate(attempts, candidatePayload.identity, {
                    ...structuredClone(candidatePayload.payload), draft: normalized.draft,
                    rawDraft: JSON.stringify(normalized.draft), ordinalPatchCompilations: [record]
                });

                // 复刻 Branch B finalization（deep-analyzer.js 双分支路径）：
                // readerPaper/readerManifest 为独立克隆，完成 stage 只写 readerManifest。
                const makeBranchBState = () => {
                    const readerPaper = structuredClone(entry);
                    const readerManifest = structuredClone(entry.analysisManifest);
                    delete readerManifest.stages.apiReaderArticle;
                    const article = entry.apiReaderArticle, plan = entry.apiReaderPlan;
                    readerPaper.apiReaderArticle = article;
                    readerPaper.apiReaderPlan = plan;
                    readerPaper.apiReaderArticleSha256 = sha256(article);
                    readerPaper.apiReaderPlanSha256 = deepAnalyzer.stableFingerprint(plan);
                    readerManifest.stages.apiReaderArticle = {
                        status: 'complete', articleSha256: sha256(article),
                        planSha256: deepAnalyzer.stableFingerprint(plan), updatedAt: '2026-12-10T00:00:00.000+08:00'
                    };
                    const result = { article, plan, ordinalPatchCompilations: [record] };
                    ordinal.attachSavedOrigin({ paper: readerPaper, identity: candidatePayload.identity,
                        directory: attempts, draft: normalized.draft, records: [record] },
                        result, { issues: [], pixelFigureOrdinals });
                    return { readerPaper, readerManifest, result };
                };

                // 反例：未绑定（事故前行为）——封印读到克隆旧阶段 invalid_output，scope=run。
                const unbound = makeBranchBState();
                assert.throws(() => ordinal.sealCompletion(unbound.readerPaper, unbound.result), error => {
                    assert.equal(error.code, 'READER_TARGET_ORDINAL_REJECTED');
                    assert.equal(error.scope, 'run');
                    return /final article\/plan stage not ready/.test(error.message);
                }, `${paperId}: unbound seal must fail exactly like the 2026-12-09 incident`);

                // 正例：生产修复路径——executeApiReaderStageInto 封印前调用
                // bindReaderCompletionManifest，把 targetManifest 绑回 targetPaper。
                const bound = makeBranchBState();
                deepAnalyzer.bindReaderCompletionManifest(bound.readerPaper, bound.readerManifest);
                const ref = ordinal.sealCompletion(bound.readerPaper, bound.result);
                assert.ok(fs.existsSync(ref.path), `${paperId}: completion index must be written`);
                const completion = JSON.parse(fs.readFileSync(ref.path, 'utf8'));
                assert.equal(completion.articleSha256, sha256(bound.result.article));
                assert.equal(bound.readerManifest.stages.apiReaderArticle.ordinalPatchContract, ordinal.CONTRACT);
                assert.equal(bound.readerPaper.analysisManifest.contracts.readerTargetOrdinalPatch, ordinal.CONTRACT);

                // 门反例：绑定后 stage/article/plan/SHA 不一致仍必须拒绝（不得放宽封印校验）。
                const tampered = makeBranchBState();
                deepAnalyzer.bindReaderCompletionManifest(tampered.readerPaper, tampered.readerManifest);
                tampered.result.plan = { ...tampered.result.plan, tamperedMarker: true };
                assert.throws(() => ordinal.sealCompletion(tampered.readerPaper, tampered.result), error => {
                    assert.equal(error.code, 'READER_TARGET_ORDINAL_REJECTED');
                    assert.equal(error.scope, 'run');
                    return /final article\/plan stage not ready/.test(error.message);
                }, `${paperId}: seal gate must still refuse inconsistent article/plan after the fix`);

                // 封印后由跨阶段一致性检查补写的 crossStageWarnings 诊断注释不得破坏
                // 完成证明（2026-12-09 第二类快速失败的根因之一）；注释以外的字节被
                // 篡改仍必须拒绝。
                bound.readerManifest.stages.apiReaderArticle.ordinalCompletionProof = ref;
                bound.readerManifest.stages.apiReaderArticle.crossStageWarnings = ['[cross-stage:demo] 诊断注释'];
                assert.doesNotThrow(() => ordinal.validateCompletion(bound.readerPaper),
                    `${paperId}: post-seal crossStageWarnings annotation must not break the completion`);
                bound.readerManifest.stages.apiReaderArticle.articleSha256 = '0'.repeat(64);
                assert.throws(() => ordinal.validateCompletion(bound.readerPaper), /differs/,
                    `${paperId}: tampered stage bytes must still be refused`);
            });
        } finally {
            lockMock.mock.restore();
        }
    }
});

test('D1-1 (2026-12-09 合同丢失): mergeDualBranchStateToCanonical 必须合并 Branch B 封印写入的 readerTargetOrdinalPatch 合同', () => {
    const targetPaper = { arxivId: '2612.10001' };
    const targetManifest = {
        stages: { apiReaderArticle: { status: 'complete', ordinalPatchContract: 'reader-target-ordinal-patch' } },
        contracts: { apiReaderArticle: { contract: 'reader-v3' } }
    };
    const branchBState = {
        paper: { apiReaderArticle: '# 正文\n', apiReaderArticleSha256: 'a'.repeat(64) },
        analysisManifest: {
            stages: { apiReaderArticle: { status: 'complete', ordinalPatchContract: 'reader-target-ordinal-patch' } },
            contracts: {
                apiReaderArticle: { contract: 'reader-v3' },
                // sealCompletion 写在 Branch B 克隆 manifest 上的合同（deep-analyzer.js sealCompletion）。
                readerTargetOrdinalPatch: 'reader-target-ordinal-patch'
            }
        }
    };
    deepAnalyzer.mergeDualBranchStateToCanonical(targetPaper, targetManifest, null, branchBState);
    assert.equal(targetManifest.contracts.readerTargetOrdinalPatch, 'reader-target-ordinal-patch',
        'branch B ordinal contract must survive the canonical merge');
    // 未封印的 Branch B 没有该合同，合并不得凭空添加。
    const quietManifest = { stages: { apiReaderArticle: { status: 'complete' } }, contracts: {} };
    deepAnalyzer.mergeDualBranchStateToCanonical(targetPaper, quietManifest, null, {
        paper: {}, analysisManifest: { stages: { apiReaderArticle: { status: 'complete' } }, contracts: {} }
    });
    assert.equal(quietManifest.contracts.readerTargetOrdinalPatch, undefined,
        'unsealed branch B must not gain the ordinal contract');
});

// 2026-12-09 事故善后：48 篇封印成功的论文因合并清单缺键，canonical manifest 丢失
// readerTargetOrdinalPatch 合同，下一轮被 matchesStage 拒成 "normal final
// completion/source/stage differs" 并快速失败。restoreDroppedReaderOrdinalContract
// 在恢复前先用完整冷核（validateCompletion，含逐字节 cold replay）验证这份阶段记录；
// 只有验证通过才恢复常量绑定，绝不放宽门。以下用真实保存稿（2612.10625v1，门诊断
// 确认除合同外全部一致）做正/反两面回归。
test('D1-1 (2026-12-09 善后): restoreDroppedReaderOrdinalContract 冷核通过后恢复合同，冷核不过不动字节', {
    skip: !incidentMaterialsAvailable() && '2026-12-09 saved run materials are not present'
}, (t) => {
    const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
    const saved = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data/current/deep-analysis-result.json'), 'utf8'));
    const savedPapers = Array.isArray(saved) ? saved : saved.papers;
    const entry = savedPapers.find(paper => paper.arxivId === '2612.10625v1');
    assert.ok(entry, 'real saved paper entry must exist');
    const stage = entry.analysisManifest?.stages?.apiReaderArticle;
    assert.ok(stage && stage.status === 'complete' && stage.ordinalPatchContract
        && stage.ordinalCompletionProof, 'saved paper must carry a sealed ordinal completion');
    if (entry.analysisManifest.contracts?.readerTargetOrdinalPatch !== undefined) {
        return; // 已被后续运行恢复，纯逻辑面由下方合成用例覆盖。
    }

    // 正例：恢复函数在完整冷核通过后写回合同绑定。
    const healedManifest = structuredClone(entry.analysisManifest);
    const healedPaper = { ...structuredClone(entry), analysisManifest: healedManifest };
    assert.equal(deepAnalyzer.restoreDroppedReaderOrdinalContract(healedPaper, healedManifest), true);
    assert.equal(healedManifest.contracts.readerTargetOrdinalPatch, stage.ordinalPatchContract);
    assert.doesNotThrow(() => ordinal.validateCompletion(healedPaper),
        'restored contract must pass the full completion validation');

    // 反例：正文被篡改时冷核不过，合同不得恢复，字节保持原样。
    const brokenManifest = structuredClone(entry.analysisManifest);
    const brokenPaper = { ...structuredClone(entry), analysisManifest: brokenManifest };
    brokenPaper.apiReaderArticle += ' 篡改';
    assert.equal(deepAnalyzer.restoreDroppedReaderOrdinalContract(brokenPaper, brokenManifest), false);
    assert.equal(brokenManifest.contracts.readerTargetOrdinalPatch, undefined,
        'contract must stay absent when the completion does not validate');

    // 反例：无完成标记的论文不触碰。
    const plainManifest = { stages: { apiReaderArticle: { status: 'complete' } }, contracts: {} };
    const plainPaper = { arxivId: '2612.10002', analysisManifest: plainManifest };
    assert.equal(deepAnalyzer.restoreDroppedReaderOrdinalContract(plainPaper, plainManifest), false);
    assert.equal(plainManifest.contracts.readerTargetOrdinalPatch, undefined);
});

test('D1-1: canUseDeterministicOpenSourceScan allows unambiguous papers and falls back to LLM when ambiguous', () => {
    const cleanPaper = { arxivId: '2611.10002', title: 'Speech Acoustic Modeling' };
    const cleanText = 'We evaluate our speech recognition architecture on LibriSpeech. Reference: https://arxiv.org/abs/2401.00001 and https://doi.org/10.1109/TASLP.2025.12345.';
    assert.equal(deepAnalyzer.canUseDeterministicOpenSourceScan(cleanPaper, cleanText), true);

    assert.equal(
        deepAnalyzer.canUseDeterministicOpenSourceScan(cleanPaper, `${cleanText} Code: https://github.com/org/repo`),
        false
    );
    assert.equal(
        deepAnalyzer.canUseDeterministicOpenSourceScan(cleanPaper, `${cleanText} Code will be released upon acceptance.`),
        false
    );
    assert.equal(
        deepAnalyzer.canUseDeterministicOpenSourceScan(cleanPaper, `${cleanText} Project page: https://example.org/demo`),
        false
    );
    assert.equal(
        deepAnalyzer.canUseDeterministicOpenSourceScan({ ...cleanPaper, hf_github_repo: 'https://github.com/org/repo' }, cleanText),
        false
    );
    assert.equal(
        deepAnalyzer.canUseDeterministicOpenSourceScan(cleanPaper, ''),
        false
    );

    // Blocker #7: broadened release commitments & supplementary hosting mentions must fail safe to LLM
    const ambiguousPhrases = [
        'We will release our training and evaluation scripts publicly.',
        'The code and checkpoints will be made available upon acceptance.',
        'We make our evaluation dataset available upon publication.',
        'Audio demos are hosted on our companion website.',
        'Listening to our sound examples reveals clearer prosody.',
        'We publish the source code for reproducibility.',
        'Samples hosted at sites.google.com/view/my-speech-demo.',
        'Anonymous repository at 4open.science/r/audio-1234.',
        'Supplementary files on drive.google.com/file/d/abc.',
        'Artifacts archived at osf.io/xyz12 and figshare.com/articles/123.'
    ];
    for (const phrase of ambiguousPhrases) {
        assert.equal(
            deepAnalyzer.canUseDeterministicOpenSourceScan(cleanPaper, `${cleanText} ${phrase}`),
            false,
            `must fail safe to LLM for: ${phrase}`
        );
    }
});

test('D1-1: runDemoLinkScanProbes probes demo pages concurrently via Promise.allSettled and isolates transient failures', async () => {
    const paper = {
        arxivId: '2611.10003',
        title: 'DemoProbeNet: Fast Speech Synthesis'
    };
    const analysis = [
        '## 开源详情',
        '- 代码：未提及',
        '- Demo 页面：https://demoprobenet-a.example.org/demo',
        '- 项目主页：https://demoprobenet-b.example.org/demo'
    ].join('\n');

    let inFlight = 0;
    let peakInFlight = 0;
    const outcome = await deepAnalyzer.runDemoLinkScanProbes(paper, analysis, {
        inspectDemoPageDetailed: async url => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await sleep(25);
            inFlight -= 1;
            if (url.includes('demoprobenet-a')) {
                const err = new Error('transient 503');
                err.code = 'DEMO_TRANSIENT_FAILURE';
                throw err;
            }
            return {
                finalUrl: url,
                reachable: true,
                links: ['https://github.com/team/demoprobenet'],
                audioDemo: { audioTagCount: 2, audioSampleCount: 2, hasBaselineComparison: false, spaceStatuses: [] }
            };
        },
        probeRepositoryArtifactsDetailed: async url => ({
            url,
            platform: 'github',
            ok: true,
            rateLimited: false
        })
    });

    assert.equal(peakInFlight, 2, 'demo pages should be probed concurrently');
    assert.equal(outcome.demoScanFailures.length, 1);
    assert.match(outcome.demoScanFailures[0].url, /demoprobenet-a/);
    assert.deepEqual(outcome.demoFoundLinks, ['https://github.com/team/demoprobenet']);
    assert.equal(outcome.audioDemoProbes.length, 1);
    assert.equal(outcome.artifactProbes.length, 1);
});

test('D1-1: runDemoLinkScanProbes short-circuits subsequent GitHub artifact probes on rateLimited while running non-GitHub probes in parallel', async () => {
    const paper = { arxivId: '2611.10004', title: 'ArtifactProbeNet' };
    const analysis = [
        '## 开源详情',
        '- 代码：https://github.com/org/repo-one 与 https://github.com/org/repo-two',
        '- 模型：https://huggingface.co/org/model-one'
    ].join('\n');

    const probedUrls = [];
    const outcome = await deepAnalyzer.runDemoLinkScanProbes(paper, analysis, {
        inspectDemoPageDetailed: async () => ({ reachable: false, links: [], audioDemo: null }),
        probeRepositoryArtifactsDetailed: async url => {
            probedUrls.push(url);
            await sleep(10);
            if (url.includes('repo-one')) {
                return { url, platform: 'github', ok: false, rateLimited: true };
            }
            return { url, platform: 'huggingface', ok: true, rateLimited: false };
        }
    });

    assert.ok(probedUrls.some(u => u.includes('repo-one')));
    assert.ok(probedUrls.some(u => u.includes('huggingface.co/org/model-one')));
    assert.equal(probedUrls.some(u => u.includes('repo-two')), false, 'second GitHub repo must be skipped after rateLimited');
    assert.equal(outcome.artifactProbes.length, 2);
});

// ═══════════════════════════════════════════════════════
// Deliverable 2: Narrow scoringAudit Consensus Trigger
// ═══════════════════════════════════════════════════════

test('D1-2: shouldTriggerScoringConsensus skips redundant pass when <7.0, only deterministic caps, and margin >= 0.4', () => {
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 5.2,
        previousRunScore: null,
        capsApplied: [{ rule: 'multi_component_without_direct_ablation' }]
    }), false);
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 6.5,
        previousRunScore: null,
        capsApplied: [
            'internal_evaluation_without_sample_scale',
            { rule: 'engineering_claim_without_measured_or_reusable_evidence' }
        ]
    }), false);
    // Exact 0.4 margin from 6.0 (5.6 and 6.4) and from 7.5 (6.9 is 0.6 away)
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 5.6,
        previousRunScore: null,
        capsApplied: ['system_internal_without_measured_deployment']
    }), false);
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 6.9,
        previousRunScore: null,
        capsApplied: ['multi_component_with_partial_ablation']
    }), false);
});

test('D1-2: shouldTriggerScoringConsensus keeps consensus for borderline, >=7.0, non-deterministic caps, >=8.0, or large previous shift', () => {
    // Within 0.4 of 6.0 boundary (even if > 0.2)
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 6.3,
        previousRunScore: null,
        capsApplied: ['multi_component_without_direct_ablation']
    }), true);
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 5.7,
        previousRunScore: null,
        capsApplied: ['multi_component_without_direct_ablation']
    }), true);
    // Score >= 7.0 with deterministic cap still requires consensus
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 7.0,
        previousRunScore: null,
        capsApplied: ['multi_component_without_direct_ablation']
    }), true);
    // Unknown / non-deterministic cap rule keeps consensus
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 5.2,
        previousRunScore: null,
        capsApplied: ['no_baseline_cap']
    }), true);
    // High score >= 8.0
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 8.1,
        previousRunScore: null,
        capsApplied: []
    }), true);
    // Previous run shift > 0.5
    assert.equal(deepAnalyzer.shouldTriggerScoringConsensus({
        firstScore: 5.2,
        previousRunScore: 6.0,
        capsApplied: ['multi_component_without_direct_ablation']
    }), true);
});

// ═══════════════════════════════════════════════════════
// Deliverable 3: Paper-Sticky Prompt Cache Prefix Ordering
// ═══════════════════════════════════════════════════════

test('D1-3: buildStagePromptCacheKey derives paper-sticky stage-family keys and preserves stage fallback when paperId absent', () => {
    const model = 'muse-spark-1.3-contributor';
    const primaryKey = deepAnalyzer.buildStagePromptCacheKey({
        model,
        reasoningStage: 'primaryAnalysis',
        usageContext: { paperId: '2611.12345', stage: 'primaryAnalysis' }
    });
    const revisionKey = deepAnalyzer.buildStagePromptCacheKey({
        model,
        reasoningStage: 'revision',
        usageContext: { paperId: '2611.12345', stage: 'revision' }
    });
    const readerKey = deepAnalyzer.buildStagePromptCacheKey({
        model,
        reasoningStage: 'apiReaderArticle',
        usageContext: { paperId: '2611.12345', stage: 'apiReaderArticle' }
    });
    const readerRepairKey = deepAnalyzer.buildStagePromptCacheKey({
        model,
        reasoningStage: 'apiReaderRepair',
        usageContext: { paperId: '2611.12345', stage: 'apiReaderRepair' }
    });
    const otherPaperKey = deepAnalyzer.buildStagePromptCacheKey({
        model,
        reasoningStage: 'primaryAnalysis',
        usageContext: { paperId: '2611.99999', stage: 'primaryAnalysis' }
    });
    const noPaperKey = deepAnalyzer.buildStagePromptCacheKey({
        model,
        reasoningStage: 'primaryAnalysis'
    });

    assert.equal(primaryKey, revisionKey, 'primaryAnalysis and revision should share paper-sticky analysis cache key');
    assert.match(primaryKey, /^pd:paper:2611\.12345:analysis:/);
    assert.ok(primaryKey.length <= 64);
    assert.equal(readerKey, readerRepairKey, 'apiReaderArticle and apiReaderRepair should share paper-sticky reader cache key');
    assert.match(readerKey, /^pd:paper:2611\.12345:reader:/);
    assert.notEqual(primaryKey, readerKey);
    assert.notEqual(primaryKey, otherPaperKey);
    assert.equal(noPaperKey, 'pd:primaryAnalysis:muse-spark-1.3-contribut');

    // Blocker #5a: long conference IDs sharing >24-char prefix must NEVER collide in cache key AND keep full untrimmed affinityKey
    const confId1 = 'conference:icml:2026:openreview-forum-id:n1mAjfRDZ6';
    const confId2 = 'conference:icml:2026:openreview-forum-id:z9kBpqWXY2';
    const cacheId1 = deepAnalyzer.resolvePromptCachePaperId({ usageContext: { paperId: confId1 } });
    const cacheId2 = deepAnalyzer.resolvePromptCachePaperId({ usageContext: { paperId: confId2 } });
    assert.notEqual(cacheId1, cacheId2, 'conference promptCachePaperId must be collision-free');
    assert.ok(cacheId1.length <= 24 && cacheId2.length <= 24);

    const confKey1 = deepAnalyzer.buildStagePromptCacheKey({ model, reasoningStage: 'primaryAnalysis', usageContext: { paperId: confId1, stage: 'primaryAnalysis' } });
    const confKey2 = deepAnalyzer.buildStagePromptCacheKey({ model, reasoningStage: 'primaryAnalysis', usageContext: { paperId: confId2, stage: 'primaryAnalysis' } });
    assert.notEqual(confKey1, confKey2, 'conference prompt_cache_key must never collide');
    assert.ok(confKey1.length <= 64 && confKey2.length <= 64);

    assert.equal(deepAnalyzer.resolveRawPaperAffinityId({ usageContext: { paperId: confId1 } }), confId1, 'affinityKey must preserve full untrimmed conference ID');
    assert.equal(deepAnalyzer.resolveRawPaperAffinityId({ usageContext: { paperId: 'arxiv:2611.12345v2' } }), '2611.12345');
});

test('D1-3: orderPaperStickyPromptPrefix places immutable paper evidence before dynamic draft or validation feedback (including real tag-repair.md)', () => {
    const gapFillPrompt = [
        '系统指令',
        '<paper_input>',
        '论文标题：Test Paper',
        '',
        '已有分析：',
        '',
        '## 机器摘要\n动态旧草稿',
        '',
        '论文原文：',
        '',
        'Immutable paper full text evidence here.',
        '</paper_input>'
    ].join('\n');

    const orderedGapFill = deepAnalyzer.orderPaperStickyPromptPrefix(gapFillPrompt);
    assert.ok(
        orderedGapFill.indexOf('论文原文：') < orderedGapFill.indexOf('已有分析：'),
        '论文原文 must precede dynamic 已有分析 for prefix cache reuse'
    );
    assert.ok(orderedGapFill.includes('Immutable paper full text evidence here.'));
    assert.ok(orderedGapFill.includes('动态旧草稿'));

    // Blocker #5b: test against real prompts/current/tag-repair.md (which uses "论文原文证据：\n")
    const realTagPrompt = utils.loadPrompt('prompts/current/tag-repair.md', {
        tagPromptText: 'task.asr | method.transformer',
        title: 'Real Tag Repair Paper',
        arxivId: '2611.12345',
        validationFeedback: '标签数超过上限',
        textForAnalysis: 'Immutable real source text evidence for tag repair.'
    });
    const orderedRealTag = deepAnalyzer.orderPaperStickyPromptPrefix(realTagPrompt);
    assert.ok(
        orderedRealTag.indexOf('论文原文证据：') >= 0
        && orderedRealTag.indexOf('当前标签校验错误：') >= 0
        && orderedRealTag.indexOf('论文原文证据：') < orderedRealTag.indexOf('当前标签校验错误：'),
        'real tag-repair.md must reorder 论文原文证据 before 当前标签校验错误'
    );
    assert.ok(orderedRealTag.includes('Immutable real source text evidence for tag repair.'));
    assert.ok(orderedRealTag.includes('标签数超过上限'));
});

test('D1-3: buildConfiguredModelRequestBody honors PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY=0 opt-out', () => {
    const prevCacheKey = process.env.PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY;
    const prevStream = process.env.PD_OPENAI_RESPONSES_STREAM;
    try {
        process.env.PD_OPENAI_RESPONSES_STREAM = '1';
        delete process.env.PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY;
        const bodyEnabled = deepAnalyzer.buildConfiguredModelRequestBody(
            [{ role: 'user', content: 'hello' }],
            4096,
            {
                model: 'muse-spark-1.3-contributor',
                endpoint: 'https://opencode.ai/zen/go/v1/responses',
                reasoningStage: 'apiReaderArticle',
                usageContext: { paperId: '2611.22222', stage: 'apiReaderArticle' }
            },
            'openai_responses'
        );
        assert.match(bodyEnabled.prompt_cache_key, /^pd:paper:2611\.22222:reader:/);

        process.env.PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY = '0';
        const bodyDisabled = deepAnalyzer.buildConfiguredModelRequestBody(
            [{ role: 'user', content: 'hello' }],
            4096,
            {
                model: 'muse-spark-1.3-contributor',
                endpoint: 'https://opencode.ai/zen/go/v1/responses',
                reasoningStage: 'apiReaderArticle',
                usageContext: { paperId: '2611.22222', stage: 'apiReaderArticle' }
            },
            'openai_responses'
        );
        assert.equal(bodyDisabled.prompt_cache_key, undefined);
    } finally {
        if (prevCacheKey === undefined) delete process.env.PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY;
        else process.env.PD_OPENAI_RESPONSES_PROMPT_CACHE_KEY = prevCacheKey;
        if (prevStream === undefined) delete process.env.PD_OPENAI_RESPONSES_STREAM;
        else process.env.PD_OPENAI_RESPONSES_STREAM = prevStream;
    }
});

// ═══════════════════════════════════════════════════════
// Deliverable 4: STREAM_300S_CUTOFF & xhigh -> high Fallback
// ═══════════════════════════════════════════════════════

test('D1-4: classifyStreamCutoffError classifies premature streaming drops >= 270s and rejects short/non-stream errors', () => {
    assert.equal(utils.STREAM_300S_CUTOFF_THRESHOLD_MS, 270_000);

    const dropErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const classified = utils.classifyStreamCutoffError(dropErr, {
        isStreamedRequest: true,
        elapsedActiveMs: 285_400
    });
    assert.equal(classified.code, 'STREAM_300S_CUTOFF');
    assert.equal(classified.originalCode, 'ECONNRESET');
    assert.equal(classified.retryable, true);
    assert.equal(classified.elapsedActiveMs, 285_400);
    assert.match(classified.message, /STREAM_300S_CUTOFF/);

    // Negative: elapsed < 270s
    const earlyErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    utils.classifyStreamCutoffError(earlyErr, { isStreamedRequest: true, elapsedActiveMs: 120_000 });
    assert.equal(earlyErr.code, 'ECONNRESET');

    // Negative: non-streaming request
    const nonStreamErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    utils.classifyStreamCutoffError(nonStreamErr, { isStreamedRequest: false, elapsedActiveMs: 300_000 });
    assert.equal(nonStreamErr.code, 'ECONNRESET');

    // Negative: non-drop error (e.g. validation error) & Non-blocking #2 hardening (retryable=false / scope=run / 4xx)
    const http400 = Object.assign(new Error('HTTP 400 Bad Request'), { code: 'HTTP_400', status: 400 });
    utils.classifyStreamCutoffError(http400, { isStreamedRequest: true, elapsedActiveMs: 300_000 });
    assert.equal(http400.code, 'HTTP_400');

    const nonRetryableDrop = Object.assign(new Error('ECONNRESET auth revoked'), { code: 'ECONNRESET', retryable: false });
    utils.classifyStreamCutoffError(nonRetryableDrop, { isStreamedRequest: true, elapsedActiveMs: 300_000 });
    assert.equal(nonRetryableDrop.code, 'ECONNRESET');
    assert.equal(nonRetryableDrop.retryable, false);

    const runScopeDrop = Object.assign(new Error('ECONNRESET run stop'), { code: 'ECONNRESET', scope: 'run' });
    utils.classifyStreamCutoffError(runScopeDrop, { isStreamedRequest: true, elapsedActiveMs: 300_000 });
    assert.equal(runScopeDrop.code, 'ECONNRESET');

    const status401Drop = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', statusCode: 401 });
    utils.classifyStreamCutoffError(status401Drop, { isStreamedRequest: true, elapsedActiveMs: 300_000 });
    assert.equal(status401Drop.code, 'ECONNRESET');
});

test('D1-4: requestJson detects premature SSE drop after threshold and classifies as STREAM_300S_CUTOFF', async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n');
        setTimeout(() => {
            // Destroy socket prematurely without response.completed
            res.socket?.destroy();
        }, 75);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        await assert.rejects(
            () => utils.requestJson(
                `http://127.0.0.1:${port}/v1/responses`,
                { model: 'muse-spark-1.3-contributor', stream: true, input: [] },
                {},
                { timeoutMs: 5000, stream300sCutoffThresholdMs: 40 }
            ),
            err => {
                assert.equal(err.code, 'STREAM_300S_CUTOFF');
                assert.equal(err.retryable, true);
                assert.ok(err.elapsedActiveMs >= 40);
                return true;
            }
        );
    } finally {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
    }
});

test('D1-4: callModelWithConfig steps xhigh down to high on retry after STREAM_300S_CUTOFF for both apiReaderArticle and primaryAnalysis', async () => {
    const prevEffort = process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT;
    const prevTiered = process.env.PD_TIERED_REASONING_EFFORT;
    const prevStream = process.env.PD_OPENAI_RESPONSES_STREAM;

    const seenEffortsByStage = { apiReaderArticle: [], primaryAnalysis: [] };
    const attemptCounterByStage = { apiReaderArticle: 0, primaryAnalysis: 0 };

    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const parsed = JSON.parse(raw);
            const stage = parsed.prompt_cache_key?.includes(':reader:') ? 'apiReaderArticle' : 'primaryAnalysis';
            seenEffortsByStage[stage].push(parsed.reasoning?.effort || null);
            attemptCounterByStage[stage] += 1;
            if (attemptCounterByStage[stage] === 1) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
                res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n');
                setTimeout(() => { res.socket?.destroy(); }, 60);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            const completed = {
                type: 'response.completed',
                response: {
                    id: 'r2',
                    status: 'completed',
                    output_text: `ok:${stage}:${parsed.reasoning?.effort}`,
                    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
                }
            };
            res.write(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
            res.end();
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT = 'xhigh';
        process.env.PD_TIERED_REASONING_EFFORT = '1';
        process.env.PD_OPENAI_RESPONSES_STREAM = '1';

        assert.equal(utils.STREAM_300S_CUTOFF_THRESHOLD_MS, 270_000);

        for (const stage of ['apiReaderArticle', 'primaryAnalysis']) {
            const resp = await deepAnalyzer.callModelWithConfig(
                [{ role: 'user', content: `test ${stage}` }],
                8192,
                2,
                {
                    model: 'muse-spark-1.3-contributor',
                    endpoint: `http://127.0.0.1:${port}/v1/responses`,
                    key: 'sk-test-local-dummy-key',
                    reasoningStage: stage,
                    usageContext: { paperId: '2611.30001', stage },
                    sleepFn: async () => {},
                    requestFn: (apiUrl, _endpoint, _model, bodyObj, headers, opts) => utils.requestJson(
                        apiUrl,
                        bodyObj,
                        headers,
                        { ...opts, stream300sCutoffThresholdMs: 35 }
                    )
                }
            );
            assert.equal(resp, `ok:${stage}:high`);
        }
        assert.deepEqual(seenEffortsByStage.apiReaderArticle, ['xhigh', 'high']);
        assert.deepEqual(seenEffortsByStage.primaryAnalysis, ['xhigh', 'high']);

        // Positive & Negative: isPrimaryStreamCutoffRetry
        assert.equal(deepAnalyzer.isPrimaryStreamCutoffRetry({
            stages: { primaryAnalysis: { status: 'transient_failure', errorCode: 'STREAM_300S_CUTOFF' } }
        }), true);
        assert.equal(deepAnalyzer.isPrimaryStreamCutoffRetry({
            stages: { primaryAnalysis: { status: 'transient_failure', errorCode: 'ETIMEDOUT', error: 'timeout' } }
        }), false);
        assert.equal(deepAnalyzer.isPrimaryStreamCutoffRetry({
            stages: { primaryAnalysis: { status: 'complete', errorCode: 'STREAM_300S_CUTOFF' } }
        }), false);
    } finally {
        if (prevEffort === undefined) delete process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT;
        else process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT = prevEffort;
        if (prevTiered === undefined) delete process.env.PD_TIERED_REASONING_EFFORT;
        else process.env.PD_TIERED_REASONING_EFFORT = prevTiered;
        if (prevStream === undefined) delete process.env.PD_OPENAI_RESPONSES_STREAM;
        else process.env.PD_OPENAI_RESPONSES_STREAM = prevStream;
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
    }
});

// ═══════════════════════════════════════════════════════
// Deliverable 5: Soft-Bucketed expiry_priority + Inflight + Affinity
// ═══════════════════════════════════════════════════════

test('D1-5: soft-bucketed expiry_priority spreads concurrent traffic by lowest inflight count and paperId affinity while excluding unhealthy/later-expiry accounts', () => {
    const tmpDir = makeTempDir('d1-pool-');
    const stateFile = path.join(tmpDir, 'pool.json');
    const nowMs = Date.parse('2026-12-09T10:00:00+08:00');
    const keys = [
        'sk-test-acct-1-aaaaaaaa',
        'sk-test-acct-2-bbbbbbbb',
        'sk-test-acct-3-cccccccc',
        'sk-test-acct-4-lowquota',
        'sk-test-acct-5-laterexp'
    ];
    const endpoint = 'https://opencode.ai/zen/go/v1';
    const idOf = k => pool.getAccountId(k);

    pool.setAccountQuota(keys[0], endpoint, {
        monthlyExpiry: '2026-12-20',
        monthlyRemainingPct: 92,
        weeklyRemainingPct: 90,
        rolling5hRemainingPct: 95
    }, stateFile, { nowMs });
    pool.setAccountQuota(keys[1], endpoint, {
        monthlyExpiry: '2026-12-20',
        monthlyRemainingPct: 75,
        weeklyRemainingPct: 90,
        rolling5hRemainingPct: 95
    }, stateFile, { nowMs });
    pool.setAccountQuota(keys[2], endpoint, {
        monthlyExpiry: '2026-12-20',
        monthlyRemainingPct: 55,
        weeklyRemainingPct: 90,
        rolling5hRemainingPct: 95
    }, stateFile, { nowMs });
    // Below SOFT_BUCKET_HEALTHY_MIN_PCT (10%) -> excluded from healthy soft bucket
    pool.setAccountQuota(keys[3], endpoint, {
        monthlyExpiry: '2026-12-20',
        monthlyRemainingPct: 4,
        weeklyRemainingPct: 90,
        rolling5hRemainingPct: 95
    }, stateFile, { nowMs });
    // Later expiry day -> excluded from 2026-12-20 soft bucket
    pool.setAccountQuota(keys[4], endpoint, {
        monthlyExpiry: '2026-12-28',
        monthlyRemainingPct: 99,
        weeklyRemainingPct: 95,
        rolling5hRemainingPct: 95
    }, stateFile, { nowMs });

    pool.resetInflightCounts();

    const prevStrategy = process.env.PD_LLM_ACCOUNT_POOL_STRATEGY;
    try {
        process.env.PD_LLM_ACCOUNT_POOL_STRATEGY = 'expiry_priority';

        // 1) Concurrent inflight balancing across the 3 healthy same-expiry accounts
        const selected3 = [];
        for (let i = 0; i < 3; i++) {
            const sel = pool.selectApiKey(keys, endpoint, stateFile, {
                nowMs,
                affinityKey: 'same-paper-2611.00001'
            });
            pool.acquireInflight(sel);
            selected3.push(sel);
        }
        const uniquePickedIds = new Set(selected3.map(s => s.accountId));
        assert.equal(uniquePickedIds.size, 3, '3 concurrent requests must spread across all 3 healthy same-expiry accounts');
        assert.equal(uniquePickedIds.has(idOf(keys[3])), false, 'unhealthy <10% account must not be picked ahead of healthy bucket');
        assert.equal(uniquePickedIds.has(idOf(keys[4])), false, 'later-expiry account must not be picked ahead of earlier expiry bucket');

        for (const sel of selected3) {
            assert.equal(pool.getInflightCount(sel.accountId, sel.serviceId), 1, 'inflight must be 1 while acquired');
        }
        for (const sel of selected3) pool.releaseInflight(sel);
        for (const sel of selected3) {
            assert.equal(pool.getInflightCount(sel.accountId, sel.serviceId), 0, 'inflight must return to 0 after release');
        }

        // 2) Sticky affinityKey hashing across the healthy soft bucket when inflight=0
        const affinityDistribution = new Set();
        const stickyFirst = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: '2611.55555' }).accountId;
        const stickySecond = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: '2611.55555' }).accountId;
        assert.equal(stickyFirst, stickySecond, 'same affinityKey must stick to the same account when inflight ties');

        for (let i = 0; i < 30; i++) {
            const sel = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: `2611.${10000 + i}` });
            affinityDistribution.add(sel.accountId);
            assert.notEqual(sel.accountId, idOf(keys[3]));
            assert.notEqual(sel.accountId, idOf(keys[4]));
        }
        assert.equal(affinityDistribution.size, 3, 'distinct paperIds should distribute across all 3 healthy soft-bucket accounts');

        // 3) equal_rotation remains intact
        process.env.PD_LLM_ACCOUNT_POOL_STRATEGY = 'equal_rotation';
        const rot1 = pool.selectApiKey(keys.slice(0, 3), endpoint, stateFile, { nowMs });
        const rot2 = pool.selectApiKey(keys.slice(0, 3), endpoint, stateFile, { nowMs });
        assert.notEqual(rot1.accountId, rot2.accountId, 'equal_rotation must continue rotating');
    } finally {
        pool.resetInflightCounts();
        if (prevStrategy === undefined) delete process.env.PD_LLM_ACCOUNT_POOL_STRATEGY;
        else process.env.PD_LLM_ACCOUNT_POOL_STRATEGY = prevStrategy;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('D1-5 (Non-blocking #4): multi-key requestLlmJson increments inflight during live request, releases in finally on throw, and never leaks keys', async () => {
    const tmpDir = makeTempDir('d1-inflight-leak-');
    const stateFile = path.join(tmpDir, 'pool.json');
    const secretKeyA = 'sk-super-secret-do-not-leak-aaaaa1';
    const secretKeyB = 'sk-super-secret-do-not-leak-bbbbb2';
    const endpoint = 'https://opencode.ai/zen/go/v1';
    const identity = pool.getPoolIdentity([secretKeyA, secretKeyB], endpoint);
    const serviceId = identity.serviceId;
    const acctA = pool.getAccountId(secretKeyA);
    const acctB = pool.getAccountId(secretKeyB);
    pool.resetInflightCounts();

    let observedInflightDuringCall = 0;
    let selectedAccountDuringCall = null;
    try {
        let caught = null;
        try {
            await utils.requestLlmJson(
                `${endpoint}/chat/completions`,
                endpoint,
                'mimo-v2.6-flash',
                { model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: 'hi' }] },
                {},
                {
                    apiKeys: [secretKeyA, secretKeyB],
                    accountPoolStateFile: stateFile,
                    affinityKey: '2611.77777',
                    timeoutMs: 5000,
                    recordUsage: false,
                    transportRequestFn: async (_url, _body, headers) => {
                        const usedKey = String(headers.Authorization || '').replace(/^Bearer\s+/i, '');
                        selectedAccountDuringCall = pool.getAccountId(usedKey);
                        observedInflightDuringCall = pool.getInflightCount(selectedAccountDuringCall, serviceId);
                        throw Object.assign(new Error('synthetic transport failure'), { code: 'ECONNRESET' });
                    }
                }
            );
        } catch (err) {
            caught = err;
        }
        assert.ok(caught, 'requestLlmJson should propagate transport error');
        assert.equal(observedInflightDuringCall, 1, 'inflight count must be 1 while multi-key request is executing');
        assert.equal(pool.getInflightCount(acctA, serviceId), 0, 'account A inflight must return to 0 in finally');
        assert.equal(pool.getInflightCount(acctB, serviceId), 0, 'account B inflight must return to 0 in finally');
        assert.equal(String(caught.message || '').includes(secretKeyA), false, 'error must never leak key A');
        assert.equal(String(caught.message || '').includes(secretKeyB), false, 'error must never leak key B');
    } finally {
        pool.resetInflightCounts();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

// ═══════════════════════════════════════════════════════
// Deliverable 6: Fetch/Filter/Capture Pipelining & Same-Run Reuse
// ═══════════════════════════════════════════════════════

test('D1-6: fetchArxivAndHuggingFaceConcurrently overlaps arXiv and HF and skips HF on immediate arXiv fatal error', async () => {
    let arxivDone = false;
    let hfStartedWhileArxivRunning = false;
    const out = await fullFetch.fetchArxivAndHuggingFaceConcurrently({
        fetchArxiv: async () => {
            await sleep(40);
            arxivDone = true;
            return ['a1'];
        },
        fetchHuggingFace: async () => {
            if (!arxivDone) hfStartedWhileArxivRunning = true;
            await sleep(15);
            return ['h1'];
        }
    });
    assert.equal(hfStartedWhileArxivRunning, true, 'HF must start concurrently while arXiv is running');
    assert.deepEqual(out.arxiv, ['a1']);
    assert.equal(out.huggingface.ok, true);
    assert.deepEqual(out.huggingface.value, ['h1']);

    // Negative: immediate arXiv error on tick 0 aborts before deferred HF starts
    let hfCalled = 0;
    const fatalErr = new Error('arXiv xml bridge fatal');
    await assert.rejects(
        () => fullFetch.fetchArxivAndHuggingFaceConcurrently({
            fetchArxiv: async () => { throw fatalErr; },
            fetchHuggingFace: async () => { hfCalled += 1; return []; }
        }),
        err => err === fatalErr
    );
    assert.equal(hfCalled, 0, 'immediate arXiv fatal failure must not launch HF fetch');
});

test('D1-6: filterPapersWithLLM skips already-decided scopeTargets on resume and pipelines non-scope candidates concurrently', async () => {
    const decidedScopePaper = {
        arxivId: '2611.40001',
        title: 'General Latent Optimization with Audio Benchmark',
        abstract: 'We propose a general optimization method evaluated on vision, text, and an audio benchmark.',
        categories: ['cs.LG']
    };
    const pendingScopePaper = {
        arxivId: '2611.40002',
        title: 'General Representation Learning with Audio Evaluation',
        abstract: 'We propose a general framework for representation learning evaluated on vision, text, and an audio benchmark.',
        categories: ['cs.LG']
    };
    const nonScopePaper1 = {
        arxivId: '2611.40003',
        title: 'Streaming Speech Recognition with Conformer',
        abstract: 'We improve automatic speech recognition latency using a streaming conformer encoder.',
        categories: ['eess.AS']
    };
    const nonScopePaper2 = {
        arxivId: '2611.40004',
        title: 'Neural Audio Codec at Ultra-Low Bitrate',
        abstract: 'We propose a residual vector quantization neural audio codec for speech compression.',
        categories: ['cs.SD']
    };

    const makeScopeOverrides = (recordList, delayMs = 0) => ({
        fetchText: async id => {
            if (recordList) recordList.push(id);
            if (delayMs > 0) await sleep(delayMs);
            const text = (`Speech and audio waveform spectrogram acoustic modeling details for ${id}. `).repeat(120);
            const artifacts = {
                version: 1,
                source: 'html',
                flattenedTextSha256: sha256(text),
                tables: [],
                formulas: [],
                figures: []
            };
            artifacts.payloadSha256 = sha256(JSON.stringify(artifacts));
            return {
                text,
                source: 'html',
                sourceId: `${id}v1`,
                url: `https://arxiv.org/html/${id}v1`,
                fetchedAt: new Date().toISOString(),
                imageInfos: [],
                structuredArtifacts: artifacts,
                readerAuthors: { authors: [] },
                htmlAvailability: 'available',
                htmlAttempts: 1,
                warnings: []
            };
        },
        fetchPdf: async id => ({
            bytes: Buffer.from(`%PDF-1.7\n${id}\n%%EOF\n`),
            url: `https://arxiv.org/pdf/${id}.pdf`,
            fetchedAt: new Date().toISOString()
        })
    });

    const scopeRequestedIds = [];
    let scopeFinished = false;
    let nonScopeFinishedBeforeScope = false;
    let maxFilterInFlight = 0;
    let filterInFlight = 0;

    const prevKey = process.env.PAPER_ANALYZER_API_KEY;
    const prevEndpoint = process.env.PAPER_ANALYZER_ENDPOINT;
    const prevModel = process.env.PAPER_ANALYZER_MODEL;
    const prevFreshSourcesDir = Config.FILES.freshArxivFetchedSourcesDir;
    const tmpScopeRoot = makeTempDir('d1-filter-scope-');
    try {
        Config.FILES.freshArxivFetchedSourcesDir = tmpScopeRoot;
        process.env.PAPER_ANALYZER_API_KEY = 'sk-test-filter';
        process.env.PAPER_ANALYZER_ENDPOINT = 'https://example.invalid/v1/chat/completions';
        process.env.PAPER_ANALYZER_MODEL = 'muse-spark-1.3-contributor';

        // Pass 1: produce a genuine verified decision with real filterScopeEvidence for decidedScopePaper
        let seedDecisions = {};
        await fetchPapers.filterPapersWithLLM(
            [decidedScopePaper],
            {
                batchSize: 1,
                concurrency: 1,
                scopeConcurrency: 1,
                useKeywordPreFilter: true,
                decisionMetadata: { batchDate: '2026-12-09' },
                decisionOptions: {
                    scopeSourceOverrides: {
                        rootDir: tmpScopeRoot,
                        ...makeScopeOverrides(null, 0)
                    }
                },
                decisionFn: async () => ({
                    related: false,
                    reason: 'Already decided in pass 1',
                    parseSource: 'json',
                    retryable: false,
                    fallback: false
                }),
                onBatchComplete: async ({ decisions }) => { seedDecisions = decisions; }
            }
        );
        assert.ok(seedDecisions['2611.40001']?.filterScopeEvidence, 'pass 1 must seal filterScopeEvidence');

        // Pass 2 (resume): decidedScopePaper must be skipped from scopeTargets, while non-scope candidates pipeline ahead of pendingScopePaper
        const pass2Overrides = makeScopeOverrides(scopeRequestedIds, 70);
        const origFetchText = pass2Overrides.fetchText;
        pass2Overrides.fetchText = async id => {
            const res = await origFetchText(id);
            scopeFinished = true;
            return res;
        };

        const filtered = await fetchPapers.filterPapersWithLLM(
            [decidedScopePaper, pendingScopePaper, nonScopePaper1, nonScopePaper2],
            {
                batchSize: 2,
                concurrency: 3,
                scopeConcurrency: 1,
                delayBetweenBatches: 5000, // Sliding pool must NOT wait 5s between items
                useKeywordPreFilter: true,
                pipelineScopeWithFilter: true,
                initialDecisions: seedDecisions,
                decisionMetadata: { batchDate: '2026-12-09' },
                decisionOptions: {
                    scopeSourceOverrides: {
                        rootDir: tmpScopeRoot,
                        ...pass2Overrides
                    }
                },
                decisionFn: async paper => {
                    filterInFlight += 1;
                    maxFilterInFlight = Math.max(maxFilterInFlight, filterInFlight);
                    await sleep(15);
                    filterInFlight -= 1;
                    if (paper.arxivId === '2611.40003' && !scopeFinished) {
                        nonScopeFinishedBeforeScope = true;
                    }
                    return {
                        related: paper.arxivId !== '2611.40002',
                        reason: 'mock decision',
                        parseSource: 'json',
                        retryable: false,
                        fallback: false
                    };
                }
            }
        );

        assert.deepEqual(scopeRequestedIds, ['2611.40002'], 'already-decided scope paper 2611.40001 must be skipped on resume');
        assert.equal(nonScopeFinishedBeforeScope, true, 'non-scope candidate must enter filter pool without blocking behind scopeTargets');
        assert.ok(maxFilterInFlight >= 2, `sliding pool should run concurrently (peak=${maxFilterInFlight})`);
        assert.deepEqual(filtered.map(p => p.arxivId), ['2611.40003', '2611.40004']);

        // Blocker #6a: if decidedScopePaper's decision has a mismatched inputSha256 (scope or pdf_404), resume MUST NOT skip scopeTargets
        const stalePdf404Decision = {
            '2611.40001': {
                id: '2611.40001',
                paper_id: '2611.40001',
                arxivId: '2611.40001',
                title: decidedScopePaper.title,
                related: false,
                retryable: false,
                fallback: false,
                parseSource: 'official_pdf_404_skipped',
                errorCode: 'ARXIV_PDF_NOT_FOUND',
                errorStatus: 404,
                error: '2611.40001 PDF 404',
                inputSha256: '0'.repeat(64)
            }
        };
        const refetchScopeIds = [];
        let reDecidedCount = 0;
        const prevFreshForStale = Config.FILES.freshArxivFetchedSourcesDir;
        const tmpScopeStale = makeTempDir('d1-filter-scope-stale-');
        try {
            Config.FILES.freshArxivFetchedSourcesDir = tmpScopeStale;
            await fetchPapers.filterPapersWithLLM(
                [decidedScopePaper],
                {
                    batchSize: 1,
                    concurrency: 1,
                    scopeConcurrency: 1,
                    useKeywordPreFilter: true,
                    initialDecisions: stalePdf404Decision,
                    decisionMetadata: { batchDate: '2026-12-09' },
                    decisionOptions: {
                        scopeSourceOverrides: makeScopeOverrides(refetchScopeIds, 0)
                    },
                    decisionFn: async () => {
                        reDecidedCount += 1;
                        return {
                            related: false,
                            reason: 're-decided after inputSha256 mismatch',
                            parseSource: 'json',
                            retryable: false,
                            fallback: false
                        };
                    }
                }
            );
            assert.deepEqual(refetchScopeIds, ['2611.40001'], 'scope paper with mismatched inputSha256 must NOT skip scopeTargets');
            assert.equal(reDecidedCount, 1);
        } finally {
            Config.FILES.freshArxivFetchedSourcesDir = prevFreshForStale;
            fs.rmSync(tmpScopeStale, { recursive: true, force: true });
        }

        // Blocker #6b: checkpointError in onBatchComplete must immediately halt dispatch (no runaway paid LLM calls)
        let dispatchedAfterCheckpointFailure = 0;
        const checkpointBurstPapers = Array.from({ length: 6 }, (_, idx) => ({
            arxivId: `2611.4100${idx}`,
            title: `Streaming Speech Recognition Model ${idx}`,
            abstract: 'Automatic speech recognition conformer acoustic modeling.',
            categories: ['eess.AS']
        }));
        await assert.rejects(
            () => fetchPapers.filterPapersWithLLM(checkpointBurstPapers, {
                batchSize: 1,
                concurrency: 1,
                useKeywordPreFilter: false,
                pipelineScopeWithFilter: false,
                decisionMetadata: { batchDate: '2026-12-09' },
                decisionFn: async () => {
                    dispatchedAfterCheckpointFailure += 1;
                    return { related: true, reason: 'ok', parseSource: 'json', retryable: false, fallback: false };
                },
                onBatchComplete: async () => {
                    throw new Error('ENOSPC checkpoint write failed');
                }
            }),
            /ENOSPC checkpoint write failed/
        );
        assert.equal(dispatchedAfterCheckpointFailure, 1, 'must stop dispatching remaining papers immediately after checkpointError');
    } finally {
        Config.FILES.freshArxivFetchedSourcesDir = prevFreshSourcesDir;
        if (prevKey === undefined) delete process.env.PAPER_ANALYZER_API_KEY;
        else process.env.PAPER_ANALYZER_API_KEY = prevKey;
        if (prevEndpoint === undefined) delete process.env.PAPER_ANALYZER_ENDPOINT;
        else process.env.PAPER_ANALYZER_ENDPOINT = prevEndpoint;
        if (prevModel === undefined) delete process.env.PAPER_ANALYZER_MODEL;
        else process.env.PAPER_ANALYZER_MODEL = prevModel;
        fs.rmSync(tmpScopeRoot, { recursive: true, force: true });
    }
});

test('D1-6: captureDailyFreshSources reuses verified same-run filterScopeEvidence (0 network calls) and rejects cross-day/SHA/URL tampering', async () => {
    const tmpDir = makeTempDir('d1-scope-reuse-');
    const batchDate = '2026-12-09';
    const batchId = 'batch-same-run-001';
    const arxivId = '2611.50001';
    const paper = {
        arxivId,
        title: 'Same-Run Sealed Source Reuse Test',
        abstract: 'Audio speech model with verified full text evidence.',
        categories: ['cs.CV']
    };

    const candidateInputSha256 = fetchPapers.buildFilterInputSha256(paper);
    const scopeBaseDir = path.join(tmpDir, 'runtime');
    const scopeRunDir = path.join(scopeBaseDir, 'filter-scope-v1', batchDate, candidateInputSha256);
    fs.mkdirSync(scopeRunDir, { recursive: true, mode: 0o700 });

    const text = (`Verified official arXiv source text for ${arxivId}. `).repeat(160);
    const artifacts = {
        version: 1,
        source: 'html',
        flattenedTextSha256: sha256(text),
        tables: [],
        formulas: [],
        figures: []
    };
    artifacts.payloadSha256 = sha256(JSON.stringify(artifacts));
    const pdfBytes = Buffer.from(`%PDF-1.7\n${arxivId}\n%%EOF\n`);

    const capturedScope = await arxivSource.captureFreshArxivRewriteSource(
        { rootDir: scopeRunDir, arxivId, generation: 1 },
        {
            fetchText: async () => ({
                text,
                source: 'html',
                sourceId: `${arxivId}v1`,
                url: `https://arxiv.org/html/${arxivId}v1`,
                fetchedAt: '2026-12-09T02:00:00.000Z',
                imageInfos: [],
                structuredArtifacts: artifacts,
                readerAuthors: { authors: [] },
                htmlAvailability: 'available',
                htmlAttempts: 1,
                warnings: []
            }),
            fetchPdf: async () => ({
                bytes: pdfBytes,
                url: `https://arxiv.org/pdf/${arxivId}.pdf`,
                fetchedAt: '2026-12-09T02:00:00.000Z'
            })
        }
    );

    // Blocker #2a: use REAL buildFilterScopeEvidence output (official-modality-scope header, no synthetic status field)
    const validEvidence = filterScopeEvidence.buildFilterScopeEvidence(paper, batchDate, capturedScope);
    assert.equal(validEvidence.status, undefined, 'real filterScopeEvidence does not carry a status field');

    // Verify fullFetch.buildSameRunFilterScopeEvidenceMap accepts real buildFilterScopeEvidence & rejects missing/mismatched batchDate
    const builtMap = fullFetch.buildSameRunFilterScopeEvidenceMap(
        [paper],
        { [arxivId]: { id: arxivId, batchDate, filterScopeEvidence: validEvidence } },
        { batchDate, batchId }
    );
    assert.equal(builtMap.size, 1, 'buildSameRunFilterScopeEvidenceMap must accept real official-modality-scope evidence');
    assert.equal(
        fullFetch.buildSameRunFilterScopeEvidenceMap(
            [paper],
            { [arxivId]: { id: arxivId, batchDate, filterScopeEvidence: { ...validEvidence, batchDate: undefined } } },
            { batchDate, batchId }
        ).size,
        0,
        'evidence missing batchDate must be rejected'
    );
    assert.equal(
        fullFetch.buildSameRunFilterScopeEvidenceMap(
            [paper],
            { [arxivId]: { id: arxivId, batchDate: '2026-12-08', filterScopeEvidence: { ...validEvidence, batchDate: '2026-12-08' } } },
            { batchDate, batchId }
        ).size,
        0,
        'cross-day evidence must be rejected'
    );

    const prevDailyRunsDir = Config.FILES.dailyFreshSourceRunsDir;
    const runsDir = path.join(tmpDir, 'runtime', 'daily-fresh-source-runs');
    Config.FILES.dailyFreshSourceRunsDir = runsDir;

    try {
        const plan = dailyPlan.createDailyFreshSourcePlan({
            batchDate,
            batchId,
            papers: [paper]
        });

        // Positive: same-run reuse triggers 0 network captures and seals identical 4 files
        let networkCaptures = 0;
        const outcome = await dailyPlan.captureDailyFreshSources(plan, {
            bindArxivOriginConcurrency: true,
            scopeSourcesRootDir: scopeBaseDir,
            sameRunScopeEvidenceById: builtMap,
            capture: async () => {
                networkCaptures += 1;
                throw new Error('network capture should not run when same-run filterScopeEvidence is valid');
            }
        });
        assert.equal(networkCaptures, 0);
        assert.equal(outcome.results.length, 1);
        assert.equal(outcome.results[0].status, 'reused_filter_scope');
        assert.equal(outcome.results[0].sourceManifestSha256, capturedScope.sourceManifestSha256);

        // Positive (Blocker #2c): versioned fallback PDF source (https://arxiv.org/pdf/<id>v1.pdf) is accepted
        const pdfPaper = {
            arxivId: '2611.50002',
            title: 'Versioned PDF Fallback Reuse Test',
            abstract: 'Audio speech model with PDF-only fallback evidence.',
            categories: ['cs.LG']
        };
        const pdfCandidateSha = fetchPapers.buildFilterInputSha256(pdfPaper);
        const pdfScopeRunDir = path.join(scopeBaseDir, 'filter-scope-v1', batchDate, pdfCandidateSha);
        fs.mkdirSync(pdfScopeRunDir, { recursive: true, mode: 0o700 });
        const pdfText = (`Verified official arXiv PDF fallback text for ${pdfPaper.arxivId}. `).repeat(160);
        const pdfArtifacts = {
            version: 1,
            source: 'pdf',
            flattenedTextSha256: sha256(pdfText),
            tables: [],
            formulas: [],
            figures: []
        };
        pdfArtifacts.payloadSha256 = sha256(JSON.stringify(pdfArtifacts));
        const capturedPdfScope = await arxivSource.captureFreshArxivRewriteSource(
            { rootDir: pdfScopeRunDir, arxivId: pdfPaper.arxivId, generation: 1 },
            {
                fetchText: async () => ({
                    text: '',
                    source: 'unavailable',
                    htmlAvailability: 'unavailable',
                    htmlAttempts: 1,
                    warnings: []
                }),
                extractPdfText: async () => ({
                    text: pdfText,
                    imageInfos: [],
                    readerAuthors: { authors: [] },
                    htmlAvailability: 'unavailable',
                    htmlAttempts: 1,
                    warnings: []
                }),
                fetchPdf: async () => ({
                    bytes: Buffer.from(`%PDF-1.7\n${pdfPaper.arxivId}v1\n%%EOF\n`),
                    url: `https://arxiv.org/pdf/${pdfPaper.arxivId}v1.pdf`,
                    sourceId: `${pdfPaper.arxivId}v1`,
                    currentPdfUnavailable: true,
                    currentPdfStatus: 404,
                    fetchedAt: '2026-12-09T02:00:00.000Z'
                })
            }
        );
        const pdfEvidence = filterScopeEvidence.buildFilterScopeEvidence(pdfPaper, batchDate, capturedPdfScope);
        const pdfPlan = dailyPlan.createDailyFreshSourcePlan({
            batchDate,
            batchId: 'batch-pdf-versioned-001',
            papers: [pdfPaper]
        });
        const pdfOutcome = await dailyPlan.captureDailyFreshSources(pdfPlan, {
            bindArxivOriginConcurrency: true,
            scopeSourcesRootDir: scopeBaseDir,
            sameRunScopeEvidenceById: new Map([[pdfPaper.arxivId, { paper: pdfPaper, evidence: pdfEvidence, batchDate, batchId: 'batch-pdf-versioned-001' }]]),
            capture: async () => { throw new Error('versioned PDF should be reused without network capture'); }
        });
        assert.equal(pdfOutcome.results[0].status, 'reused_filter_scope');

        // Negative (Blocker #2b): symlink escape for evidence.rootDir MUST be rejected via safeDirectory
        const outsideDir = makeTempDir('d1-outside-symlink-');
        const symlinkRoot = path.join(outsideDir, 'link-to-scope');
        fs.symlinkSync(scopeRunDir, symlinkRoot);
        try {
            const planSymlink = dailyPlan.createDailyFreshSourcePlan({
                batchDate,
                batchId: 'batch-symlink-001',
                papers: [paper]
            });
            assert.throws(
                () => dailyPlan.reuseSameRunFilterScopeSource(
                    planSymlink,
                    arxivId,
                    { paper, evidence: { ...validEvidence, rootDir: symlinkRoot }, batchDate, batchId: 'batch-symlink-001' },
                    { scopeSourcesRootDir: scopeBaseDir }
                ),
                /符号链接|不安全/
            );
        } finally {
            fs.rmSync(outsideDir, { recursive: true, force: true });
        }

        // Negative 1: Cross-day batchDate rejected
        const planOtherDay = dailyPlan.createDailyFreshSourcePlan({
            batchDate: '2026-12-10',
            batchId: 'batch-next-day',
            papers: [paper]
        });
        assert.throws(
            () => dailyPlan.reuseSameRunFilterScopeSource(
                planOtherDay,
                arxivId,
                { paper, evidence: validEvidence, batchDate, batchId: 'batch-next-day' },
                { scopeSourcesRootDir: scopeBaseDir }
            ),
            /跨日|batchDate/
        );

        // Negative 2: Mismatched batchId rejected
        assert.throws(
            () => dailyPlan.reuseSameRunFilterScopeSource(
                plan,
                arxivId,
                { paper, evidence: validEvidence, batchDate, batchId: 'different-batch-id' },
                { scopeSourcesRootDir: scopeBaseDir }
            ),
            /batchId/
        );

        // Negative 3: Non-arxiv URL rejected
        assert.throws(
            () => dailyPlan.reuseSameRunFilterScopeSource(
                plan,
                arxivId,
                {
                    paper,
                    evidence: { ...validEvidence, officialUrl: `https://evil.example.com/html/${arxivId}v1` },
                    batchDate,
                    batchId
                },
                { scopeSourcesRootDir: scopeBaseDir }
            ),
            /arxiv|官方|URL/i
        );

        // Negative 4: Tampered source.txt SHA-256 rejected
        const planTamper = dailyPlan.createDailyFreshSourcePlan({
            batchDate,
            batchId: 'batch-tamper',
            papers: [paper]
        });
        fs.writeFileSync(path.join(capturedScope.directory, arxivSource.TEXT_NAME), 'TAMPERED BYTES', { mode: 0o600 });
        assert.throws(
            () => dailyPlan.reuseSameRunFilterScopeSource(
                planTamper,
                arxivId,
                { paper, evidence: validEvidence, batchDate, batchId: 'batch-tamper' },
                { scopeSourcesRootDir: scopeBaseDir }
            ),
            /SHA|摘要|篡改|不匹配|校验/i
        );

        // Blocker #3: PD_ARXIV_MAX_CONCURRENCY only binds when bindArxivOriginConcurrency === true
        const prevArxivConc = process.env.PD_ARXIV_MAX_CONCURRENCY;
        const prevAnalysisConc = Config.ANALYSIS_CONFIG.concurrency;
        try {
            Config.ANALYSIS_CONFIG.concurrency = 10;
            process.env.PD_ARXIV_MAX_CONCURRENCY = '3';
            assert.equal(dailyPlan.resolveDailyCaptureConcurrency({}), 8, 'direct callers without bindArxivOriginConcurrency must keep cap 8 even when PD_ARXIV_MAX_CONCURRENCY=3');
            assert.equal(dailyPlan.resolveDailyCaptureConcurrency({ bindArxivOriginConcurrency: true }), 3);
            process.env.PD_ARXIV_MAX_CONCURRENCY = '12';
            assert.equal(dailyPlan.resolveDailyCaptureConcurrency({ bindArxivOriginConcurrency: true }), 6);
            process.env.PD_ARXIV_MAX_CONCURRENCY = '2';
            assert.equal(dailyPlan.resolveDailyCaptureConcurrency({ bindArxivOriginConcurrency: true }), 2);
            delete process.env.PD_ARXIV_MAX_CONCURRENCY;
            assert.equal(dailyPlan.resolveDailyCaptureConcurrency({ bindArxivOriginConcurrency: true }), 3);
        } finally {
            Config.ANALYSIS_CONFIG.concurrency = prevAnalysisConc;
            if (prevArxivConc === undefined) delete process.env.PD_ARXIV_MAX_CONCURRENCY;
            else process.env.PD_ARXIV_MAX_CONCURRENCY = prevArxivConc;
        }
    } finally {
        Config.FILES.dailyFreshSourceRunsDir = prevDailyRunsDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

// ═══════════════════════════════════════════════════════
// Deliverable 7: Coalesced Checkpoints, Batched Ledger Writes & >30 MiB Warning
// ═══════════════════════════════════════════════════════

test('D1-7: createAnalysisCheckpointCoalescer flushes first write immediately, coalesces bursts, and fails fast on ENOSPC', () => {
    const tmpDir = makeTempDir('d1-coalesce-');
    const filePath = path.join(tmpDir, 'deep-analysis-result.json');
    try {
        let now = 1000;
        const batches = [];
        const coalescer = analysisEngine.createAnalysisCheckpointCoalescer(filePath, {
            coalesceWindowMs: 500,
            nowFn: () => now,
            persistBatch: (_fp, batch) => {
                batches.push(batch.map(p => `${p.arxivId}:${p.analysisCheckpoint}`));
            }
        });

        // 1st write flushes immediately
        coalescer.enqueue({ arxivId: '2611.60001', analysisCheckpoint: 's1' });
        assert.equal(batches.length, 1);
        assert.deepEqual(batches[0], ['2611.60001:s1']);

        // Rapid burst within coalesceWindowMs is buffered and deduplicated by paperId
        now = 1100;
        coalescer.enqueue({ arxivId: '2611.60001', analysisCheckpoint: 's2' });
        now = 1200;
        coalescer.enqueue({ arxivId: '2611.60002', analysisCheckpoint: 's1' });
        now = 1300;
        coalescer.enqueue({ arxivId: '2611.60001', analysisCheckpoint: 's3' });
        assert.equal(batches.length, 1, 'rapid updates within coalesce window should be coalesced');

        // Explicit flush / dispose writes coalesced batch in one call with latest states
        coalescer.dispose();
        assert.equal(batches.length, 2);
        assert.deepEqual(batches[1].sort(), ['2611.60001:s3', '2611.60002:s1']);

        // Negative: ENOSPC on first write fails fast immediately
        let failWrites = 0;
        const failing = analysisEngine.createAnalysisCheckpointCoalescer(filePath, {
            coalesceWindowMs: 500,
            persistBatch: () => {
                failWrites += 1;
                const err = new Error('no space left on device');
                err.code = 'ENOSPC';
                throw err;
            }
        });
        assert.throws(
            () => failing.enqueue({ arxivId: '2611.60003', analysisCheckpoint: 'x' }),
            err => err.code === 'ENOSPC'
        );
        assert.equal(failWrites, 1);
        failing.dispose({ ignoreError: true });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('D1-7: createBatchedDigestStatusUpdater coalesces per-paper ledger updates to round boundaries', () => {
    const calls = [];
    const batcher = fullFetch.createBatchedDigestStatusUpdater({
        batchDate: '2026-12-09',
        updateFn: (papers, opts) => {
            calls.push({ ids: papers.map(p => p.arxivId), batchDate: opts.batchDate, states: papers.map(p => p.state) });
        }
    });

    batcher.queue({ arxivId: '2611.70001v1', state: 'failed' });
    batcher.queue({ arxivId: '2611.70002', state: 'ok' });
    batcher.queue({ arxivId: '2611.70001v2', state: 'ok' }); // Same normalizedId -> supersedes older state
    assert.equal(calls.length, 0);
    assert.equal(batcher.pendingCount(), 2);

    const flushed = batcher.flush();
    assert.equal(flushed, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].batchDate, '2026-12-09');
    assert.deepEqual(calls[0].ids, ['2611.70001v2', '2611.70002']);
    assert.deepEqual(calls[0].states, ['ok', 'ok']);
    assert.equal(batcher.flush(), 0);

    // Non-blocking #3: failed flush retains pending papers so retry writes them cleanly
    let shouldFail = true;
    const retryCalls = [];
    const retryBatcher = fullFetch.createBatchedDigestStatusUpdater({
        batchDate: '2026-12-09',
        updateFn: papers => {
            if (shouldFail) throw new Error('temporary lock busy');
            retryCalls.push(papers.map(p => p.arxivId));
        }
    });
    retryBatcher.queue({ arxivId: '2611.70009' });
    assert.throws(() => retryBatcher.flush(), /temporary lock busy/);
    assert.equal(retryBatcher.pendingCount(), 1, 'failed flush must retain pending papers');
    shouldFail = false;
    assert.equal(retryBatcher.flush(), 1);
    assert.deepEqual(retryCalls, [['2611.70009']]);
    assert.equal(retryBatcher.pendingCount(), 0);
});

test('D1-7: papers.json > 30 MiB triggers advisory warning in digest-status.js and doctor.js without changing healthy check count', async () => {
    const warnBytes = 30 * 1024 * 1024;
    assert.equal(digestStatus.PAPERS_LEDGER_WARN_BYTES, warnBytes);
    assert.equal(doctor.PAPERS_LEDGER_WARN_BYTES, warnBytes);

    const makeFakeFs = size => ({
        lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size })
    });

    // Under threshold -> ok, no warning
    const smallInfo = digestStatus.inspectPapersLedgerSize('/fake/papers.json', { fs: makeFakeFs(20 * 1024 * 1024) });
    assert.equal(smallInfo.exceedsWarn, false);
    assert.equal(digestStatus.formatPapersLedgerSizeWarning(smallInfo), null);

    // Over 30 MiB -> warn recommending npm run papers:compact -- --write
    const largeInfo = digestStatus.inspectPapersLedgerSize('/fake/papers.json', { fs: makeFakeFs(35 * 1024 * 1024) });
    assert.equal(largeInfo.exceedsWarn, true);
    const warningMsg = digestStatus.formatPapersLedgerSizeWarning(largeInfo);
    assert.match(warningMsg, /35\.0 MiB/);
    assert.match(warningMsg, /npm run papers:compact -- --write/);

    // doctor.js evaluation
    const okDocCheck = doctor.evaluatePapersLedgerSize(doctor.measurePapersLedgerSize('/fake', { fs: makeFakeFs(25 * 1024 * 1024) }));
    assert.equal(okDocCheck.ok, 'ok');

    const warnDocCheck = doctor.evaluatePapersLedgerSize(doctor.measurePapersLedgerSize('/fake', { fs: makeFakeFs(34 * 1024 * 1024) }));
    assert.equal(warnDocCheck.ok, 'warn');
    assert.equal(warnDocCheck.label, '论文台账体积');
    assert.equal(warnDocCheck.hint, 'npm run papers:compact -- --write');

    // runDoctor preserves 16 checks when healthy and adds 1 warn row when papers.json > 30 MiB
    const baseDeps = {
        nodeVersion: () => '22.14.0',
        readEnvFile: () => ({
            exists: true,
            mode: 0o600,
            isSymlink: false,
            entries: {
                PAPER_ANALYZER_API_KEY: 'sk-test-primary-1234',
                PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
                PAPER_ANALYZER_ENDPOINT: 'https://opencode.ai/zen/go/v1',
                PAPER_ANALYZER_SECONDARY_API_KEY: 'sk-test-secondary-5678',
                PAPER_ANALYZER_SECONDARY_MODEL: 'muse-spark-1.3-contributor',
                PAPER_ANALYZER_SECONDARY_ENDPOINT: 'https://opencode.ai/zen/go/v1/responses',
                HTTPS_PROXY: 'http://127.0.0.1:7897',
                PAPER_DIGEST_BLOG_REPO: '/Users/tester/blog'
            }
        }),
        checkPython: () => ({ status: 0, stdout: '3.12.2\nOpenSSL 3.2.1 1 Jan 2026\n', stderr: '', error: null }),
        pathKind: () => 'directory',
        readWorkspaceRole: () => ({ ok: true, role: 'daily' }),
        measureDisk: () => [
            { key: 'data/current', exists: true, complete: true, bytes: 1024, files: 1, entries: 3, budgetMs: 100 },
            { key: 'data/runtime', exists: true, complete: true, bytes: 2048, files: 2, entries: 4, budgetMs: 100 },
            { key: 'logs', exists: true, complete: true, bytes: 4096, files: 3, entries: 5, budgetMs: 100 }
        ],
        measureDiskSpace: () => ({
            ok: true,
            path: '/fake/project',
            totalBytes: 1000 * 1024 ** 3,
            availableBytes: 500 * 1024 ** 3,
            availablePercent: 50
        }),
        inspectBlog: () => ({
            repoPath: '/Users/tester/blog',
            exists: true,
            postsExists: true,
            isGitRepo: true,
            git: { status: 0, stdout: '', stderr: '', error: null, timedOut: false }
        }),
        readAccountPool: () => ({ exists: false, valid: true }),
        measureTmpEnvBackups: () => ({ exists: false, files: [], totalBytes: 0, truncated: false, error: null }),
        measureLlmUsageFlatBacklog: () => ({ exists: false, flatJsonFiles: 0, exceeded: false, threshold: 50000, error: null }),
        measureStaleWorkflowLocks: () => ({ staleLocks: [], scanned: 0, truncated: false, error: null })
    };

    const healthyRun = await doctor.runDoctor({
        argv: ['--offline'],
        platform: 'darwin',
        processEnv: {},
        deps: {
            ...baseDeps,
            measurePapersLedger: () => ({ exists: true, bytes: 12 * 1024 * 1024, warnBytes, exceedsWarn: false, isSymlink: false, error: null })
        }
    });
    assert.equal(healthyRun.checks.length, 16);
    assert.equal(healthyRun.checks.some(c => c.label === '论文台账体积'), false);

    const bloatedRun = await doctor.runDoctor({
        argv: ['--offline'],
        platform: 'darwin',
        processEnv: {},
        deps: {
            ...baseDeps,
            measurePapersLedger: () => ({ exists: true, bytes: 36 * 1024 * 1024, warnBytes, exceedsWarn: true, isSymlink: false, error: null })
        }
    });
    assert.equal(bloatedRun.checks.length, 17);
    const ledgerRow = bloatedRun.checks.find(c => c.label === '论文台账体积');
    assert.ok(ledgerRow);
    assert.equal(ledgerRow.ok, 'warn');
    assert.equal(ledgerRow.hint, 'npm run papers:compact -- --write');
    assert.equal(bloatedRun.exitCode, 0, 'advisory ledger size warning must not fail doctor exit code');
});

test('D01 合并缺字段仅在验证器确认正文及来源后恢复，拒绝不改变父稿', t => {
    const row = require('./fixtures/reader-recovery/merge.json');
    const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    // 只隔离合同恢复的控制流。完整封签重放仍由上面的实稿测试负责。
    const verify = t.mock.method(ordinal, 'validateCompletion', paper => {
        assert.deepEqual(paper.analysisManifest.contracts, row.after);
        assert.equal(hash(paper.apiReaderArticle), row.articleSha256);
        assert.equal(hash(paper.source), row.sourceSha256);
    });
    for (const delta of [{}, { apiReaderArticle: row.article + '变' }, { source: 'different' }]) {
        const manifest = { contracts: { ...row.before }, stages: { apiReaderArticle: {
            status: 'complete', ordinalPatchContract: row.contract, ordinalCompletionProof: { fixture: true }
        } } };
        const paper = { apiReaderArticle: row.article, source: row.source, analysisManifest: manifest, ...delta };
        const before = structuredClone(paper);
        const ok = !Object.keys(delta).length;
        assert.equal(deepAnalyzer.restoreDroppedReaderOrdinalContract(paper, manifest), ok);
        if (ok) assert.deepEqual(manifest.contracts, row.after);
        else assert.deepEqual(paper, before);
    }
    assert.equal(verify.mock.callCount(), 3);
});
