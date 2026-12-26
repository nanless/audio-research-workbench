'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const utils = require('../scripts/utils.js');
const deep = require('../scripts/deep-analyzer.js');
const pool = require('../scripts/llm-account-pool.js');
const envSchema = require('../scripts/lib/env-schema.js');

test('Round 2: tiered reasoning effort includes scoreCalibration, primaryFactRepair, and apiReaderFactLocal', () => {
    const prevTiered = process.env.PD_TIERED_REASONING_EFFORT;
    try {
        delete process.env.PD_TIERED_REASONING_EFFORT;
        assert.equal(utils.STAGE_REASONING_EFFORT_TIERS.scoreCalibration, 'medium');
        assert.equal(utils.STAGE_REASONING_EFFORT_TIERS.primaryFactRepair, 'medium');
        assert.equal(utils.STAGE_REASONING_EFFORT_TIERS.apiReaderFactLocal, 'medium');
        for (const stage of ['scoreCalibration', 'primaryFactRepair', 'apiReaderFactLocal']) {
            assert.equal(
                utils.resolveStageReasoningEffort('xhigh', 'muse-spark-1.3-contributor', stage),
                'medium',
                `${stage} should resolve to medium under xhigh ceiling`
            );
            assert.equal(
                utils.resolveStageReasoningEffort('low', 'muse-spark-1.3-contributor', stage),
                'low',
                `${stage} must never exceed configured ceiling`
            );
        }
    } finally {
        if (prevTiered === undefined) delete process.env.PD_TIERED_REASONING_EFFORT;
        else process.env.PD_TIERED_REASONING_EFFORT = prevTiered;
    }
});

test('Round 2: buildStagePromptCacheKey shares static prefix across papers on first call and switches to paper-sticky on retry/consensus/repair', () => {
    const model = 'muse-spark-1.3-contributor';
    // First-call across different papers shares stage cache key
    const p1First = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00001', stage: 'primaryAnalysis', contentAttempt: 1, transportAttempt: 1 }
    });
    const p2First = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00002', stage: 'primaryAnalysis', contentAttempt: 1, transportAttempt: 1 }
    });
    assert.equal(p1First, p2First);
    assert.match(p1First, /^pd:primaryAnalysis:/);

    // Same for tagSelection & apiReaderArticle & scoringAudit first pass
    const tag1 = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00001', stage: 'tagSelection', contentAttempt: 1 }
    });
    const tag2 = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00002', stage: 'tagSelection', contentAttempt: 1 }
    });
    assert.equal(tag1, tag2);
    assert.match(tag1, /^pd:tagSelection:/);

    // Retry (contentAttempt > 1 or transportAttempt > 1) or consensus (cacheScope: 'paper') switches to paper-sticky
    const tagRetry = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00001', stage: 'tagSelection', contentAttempt: 2 }
    });
    assert.match(tagRetry, /^pd:paper:2612\.00001:analysis:/);

    const transportRetry = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00001', stage: 'primaryAnalysis', contentAttempt: 1, transportAttempt: 2 }
    });
    assert.match(transportRetry, /^pd:paper:2612\.00001:analysis:/);

    const scoringConsensus = deep.buildStagePromptCacheKey({
        model,
        cacheScope: 'paper',
        usageContext: { paperId: '2612.00001', stage: 'scoringAudit', contentAttempt: 1 }
    });
    assert.match(scoringConsensus, /^pd:paper:2612\.00001:scoring:/);

    // apiReaderRepair & revision always remain paper-sticky even on attempt 1
    const readerRepair = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00001', stage: 'apiReaderRepair', contentAttempt: 1 }
    });
    assert.match(readerRepair, /^pd:paper:2612\.00001:reader:/);

    const revision = deep.buildStagePromptCacheKey({
        model,
        usageContext: { paperId: '2612.00001', stage: 'revision', contentAttempt: 1 }
    });
    assert.match(revision, /^pd:paper:2612\.00001:analysis:/);
});

test('Round 2: orderPaperStickyPromptPrefix reorders real method-fill.md without changing prompt template bytes', () => {
    const rendered = utils.loadPrompt('prompts/current/method-fill.md', {
        title: 'Audio Codec Paper',
        arxivId: '2612.11111',
        methodSection: '旧方法节内容太短。',
        textForAnalysis: 'Immutable full paper text with encoder and decoder details.'
    });
    const ordered = deep.orderPaperStickyPromptPrefix(rendered);
    assert.ok(ordered.includes('## 论文原文\n\nImmutable full paper text'));
    assert.ok(ordered.includes('## 已有方法说明\n\n旧方法节内容太短。'));
    assert.ok(
        ordered.indexOf('## 论文原文') < ordered.indexOf('## 已有方法说明'),
        'method-fill.md should place immutable 论文原文 before dynamic 已有方法说明'
    );
});

test('Round 2: buildTaskEvidenceContext preserves task-focused-v1 by default and de-weights trailing References on explicit opt-in', () => {
    const intro = 'Abstract and Introduction: our audio model improves WER to 3.2%.\n' + 'A'.repeat(2800);
    const method = '\n\n2. Method\nArchitecture uses causal convolution with 12 layers.\n' + 'B'.repeat(2800);
    const exp = '\n\n3. Experiments\nResults show MOS 4.45 and WER 2.9% on LibriSpeech.\n' + 'C'.repeat(2800);
    const conclusion = '\n\n4. Conclusion\nSummary of limitations and boundary conditions.\n' + 'D'.repeat(2800);
    const refs = '\n\nReferences\n' + Array.from({ length: 80 }, (_, i) =>
        i === 10
            ? `[11] Smith et al.\nAppendix to the 2024 Proceedings of ICASSP, pp. 10-12, https://arxiv.org/abs/2501.00010\n`
            : `[${i + 1}] Author ${i}, Paper Title 202${i % 6}, pp. 100-112, https://arxiv.org/abs/2501.${String(i).padStart(5, '0')}\n`
    ).join('');
    const source = intro + method + exp + conclusion + refs;

    // Wrapped bibliography line "Appendix to the 2024 Proceedings..." must NOT prematurely end refRange
    const range = deep.findTrailingReferencesRange(source);
    assert.ok(range && range.start > source.length * 0.5 && range.end === source.length);

    const budget = 14000;
    // Default (no deweightReferences) stays cold-replay compatible with task-focused-v1
    const defaultContext = deep.buildTaskEvidenceContext(source, budget, undefined, 'PRIMARY', false);
    const legacyContext = deep.buildTaskEvidenceContext(source, budget, undefined, 'PRIMARY', true);
    assert.equal(defaultContext, legacyContext, 'default buildTaskEvidenceContext must remain byte-identical for cold-replay compatibility');

    // Explicit opt-in de-weights trailing References and preserves Conclusion
    const optInContext = deep.buildTaskEvidenceContext(source, budget, undefined, 'PRIMARY', false, { deweightReferences: true });
    assert.ok(optInContext.length <= budget);
    assert.ok(optInContext.includes('4. Conclusion'), 'deweightReferences must preserve Conclusion instead of picking trailing References as tail anchor');

    // With genuine Appendix heading after References, Appendix is NOT inside refRange
    const appendix = '\n\nAppendix A: Additional Ablations\nDetailed hyperparameter sweep and 8-GPU training cost.\n' + 'E'.repeat(2500);
    const sourceWithAppendix = source + appendix;
    const rangeWithAppendix = deep.findTrailingReferencesRange(sourceWithAppendix);
    assert.ok(rangeWithAppendix && rangeWithAppendix.end < sourceWithAppendix.length);
    const optInWithAppendix = deep.buildTaskEvidenceContext(sourceWithAppendix, budget, undefined, 'PRIMARY', false, { deweightReferences: true });
    assert.ok(optInWithAppendix.includes('Appendix A: Additional Ablations'), 'Appendix after References must still be eligible as tail anchor');
});

test('Round 2: capReasoningEffort, generalized CUTOFF_EFFORT_DOWNGRADE ladder, and callModel forwarding', () => {
    assert.equal(deep.capReasoningEffort('xhigh', 'high'), 'high');
    assert.equal(deep.capReasoningEffort('high', 'medium'), 'medium');
    assert.equal(deep.capReasoningEffort('minimal', 'high'), 'minimal');
    assert.equal(deep.capReasoningEffort('medium', 'high'), 'medium');
    assert.equal(deep.capReasoningEffort('max', 'high'), 'high');
    assert.equal(deep.capReasoningEffort('max', 'low'), 'low');
    assert.equal(deep.capReasoningEffort('high', ''), 'high');
    assert.equal(deep.capReasoningEffort('', 'high'), '', 'empty base effort must never be upgraded to cap');

    assert.deepEqual(deep.CUTOFF_EFFORT_DOWNGRADE, { xhigh: 'high', high: 'medium', medium: 'low' });
    for (const stage of ['primaryAnalysis', 'apiReaderArticle', 'revision', 'apiReaderRepair', 'scoringAudit', 'structureRepair']) {
        assert.ok(deep.CUTOFF_DOWNGRADE_STAGES.has(stage), `CUTOFF_DOWNGRADE_STAGES should include ${stage}`);
    }
    // deepseek-v4.1-flash 合法档为 low/high/max；max 阶段必须能合法降档。
    assert.equal(deep.nextCutoffReasoningEffort('max', 'deepseek-v4.1-flash'), 'high');
    assert.equal(deep.nextCutoffReasoningEffort('high', 'deepseek-v4.1-flash'), 'low');
    assert.equal(deep.nextCutoffReasoningEffort('low', 'deepseek-v4.1-flash'), '');
    assert.equal(deep.nextCutoffReasoningEffort('', 'deepseek-v4.1-flash'), '');
    assert.equal(deep.nextCutoffReasoningEffort('medium', 'deepseek-v4.1-flash'), '');
    // 旧 muse-spark 阶梯保持原行为，不得降到 low 以下。
    assert.equal(deep.nextCutoffReasoningEffort('xhigh', 'muse-spark-1.3-contributor'), 'high');
    assert.equal(deep.nextCutoffReasoningEffort('high', 'muse-spark-1.3-contributor'), 'medium');
    assert.equal(deep.nextCutoffReasoningEffort('medium', 'muse-spark-1.3-contributor'), 'low');
    assert.equal(deep.nextCutoffReasoningEffort('low', 'muse-spark-1.3-contributor'), '');

    // Verify callModel forwards both cacheScope and onEffortDowngraded to callModelWithConfig
    const callModelSrc = deep.callModel.toString();
    assert.match(callModelSrc, /options\.cacheScope/, 'callModel must forward cacheScope');
    assert.match(callModelSrc, /options\.onEffortDowngraded/, 'callModel must forward onEffortDowngraded');
});

test('Round 2: Node account pool respects PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT overflow spreading and affinity hysteresis', () => {
    assert.ok(envSchema.SCHEMA_BY_NAME.has('PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT'));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-r2-pool-'));
    const prevEnv = {
        strategy: process.env.PD_LLM_ACCOUNT_POOL_STRATEGY,
        cap: process.env.PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT,
        window: process.env.PD_LLM_ACCOUNT_POOL_EXPIRY_BUCKET_DAYS,
        liveSync: process.env.PD_LLM_ACCOUNT_POOL_LIVE_SYNC
    };
    try {
        process.env.PD_LLM_ACCOUNT_POOL_STRATEGY = 'expiry_priority';
        process.env.PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT = '2';
        process.env.PD_LLM_ACCOUNT_POOL_EXPIRY_BUCKET_DAYS = '0';
        process.env.PD_LLM_ACCOUNT_POOL_LIVE_SYNC = '0';
        pool.resetInflightCounts();

        const stateFile = path.join(tmpDir, 'pool-state.json');
        const keys = ['key-alpha-111111', 'key-beta-222222'];
        const endpoint = 'https://opencode.ai/zen/go/v1';
        const nowMs = Date.parse('2026-12-13T10:00:00Z');
        const alphaId = pool.getAccountId(keys[0]);
        const betaId = pool.getAccountId(keys[1]);
        pool.setAccountQuota(keys[0], endpoint, {
            monthlyExpiry: '2026-12-20',
            monthlyRemainingPct: 80,
            weeklyRemainingPct: 80,
            rolling5hRemainingPct: 80
        }, stateFile, { nowMs });
        pool.setAccountQuota(keys[1], endpoint, {
            monthlyExpiry: '2026-12-30',
            monthlyRemainingPct: 80,
            weeklyRemainingPct: 80,
            rolling5hRemainingPct: 80
        }, stateFile, { nowMs });

        // First 2 concurrent acquisitions go to earlier-expiring alpha (cap=2)
        const sel1 = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: '2612.00001' });
        assert.equal(sel1.accountId, alphaId);
        pool.acquireInflight(sel1);

        const sel2 = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: '2612.00002' });
        assert.equal(sel2.accountId, alphaId);
        pool.acquireInflight(sel2);

        // 3rd concurrent request overflows from saturated alpha (inflight=2 >= cap=2) to beta (inflight=0)!
        const sel3 = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: '2612.00003' });
        assert.equal(sel3.accountId, betaId, 'should overflow to non-saturated account when softBucket hits maxInflightPerAccount');
        pool.acquireInflight(sel3);

        // Affinity hysteresis: while alpha is at inflight=2 (at cap), even a paper with affinity to alpha overflows
        const sel4 = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, affinityKey: '2612.00001' });
        assert.equal(sel4.accountId, betaId, 'affinity must not override per-account inflight cap');

        pool.releaseInflight(sel1);
        pool.releaseInflight(sel2);
        pool.releaseInflight(sel3);
        assert.equal(pool.getInflightCount(alphaId, sel1.serviceId), 0);
        assert.equal(pool.getInflightCount(betaId, sel3.serviceId), 0);

        // Explicit options.maxInflightPerAccount override works even when env var is unset
        delete process.env.PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT;
        const optSel1 = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, maxInflightPerAccount: 1 });
        assert.equal(optSel1.accountId, alphaId);
        pool.acquireInflight(optSel1);
        const optSel2 = pool.selectApiKey(keys, endpoint, stateFile, { nowMs, maxInflightPerAccount: 1 });
        assert.equal(optSel2.accountId, betaId, 'options.maxInflightPerAccount must override default cap without env var');
        pool.releaseInflight(optSel1);
    } finally {
        pool.resetInflightCounts();
        for (const [k, envName] of [
            ['strategy', 'PD_LLM_ACCOUNT_POOL_STRATEGY'],
            ['cap', 'PD_LLM_ACCOUNT_POOL_MAX_INFLIGHT_PER_ACCOUNT'],
            ['window', 'PD_LLM_ACCOUNT_POOL_EXPIRY_BUCKET_DAYS'],
            ['liveSync', 'PD_LLM_ACCOUNT_POOL_LIVE_SYNC']
        ]) {
            if (prevEnv[k] === undefined) delete process.env[envName];
            else process.env[envName] = prevEnv[k];
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
