'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runFailureRounds } = require('../scripts/lib/analysis-failure-rounds.js');
const { CHILD_ENV_PASSTHROUGH_KEYS, buildChildProcessEnv } = require('../scripts/env-loader.js');
const usageReport = require('../scripts/llm-usage-report.js');
const verifyWeb = require('../scripts/verify-web.js');
const deep = require('../scripts/deep-analyzer.js');

test('Round 3: runFailureRounds supports LPT scheduling while preserving original outcomes array order', async () => {
    const items = [
        { id: 'small-1', weight: 10 },
        { id: 'huge-2', weight: 1000 },
        { id: 'mid-3', weight: 200 },
        { id: 'big-4', weight: 800 }
    ];
    const dispatchOrder = [];
    const result = await runFailureRounds(items, {
        concurrency: 1,
        maxRounds: 1,
        getItemWeight: item => item.weight,
        runItem: async item => {
            dispatchOrder.push(item.id);
            return { success: true, id: item.id };
        }
    });
    assert.deepEqual(dispatchOrder, ['huge-2', 'big-4', 'mid-3', 'small-1']);
    assert.deepEqual(result.outcomes.map(o => o.id), ['small-1', 'huge-2', 'mid-3', 'big-4']);

    // Default (no getItemWeight) preserves FIFO dispatch order
    const fifoOrder = [];
    await runFailureRounds(items, {
        concurrency: 1,
        maxRounds: 1,
        runItem: async item => {
            fifoOrder.push(item.id);
            return { success: true, id: item.id };
        }
    });
    assert.deepEqual(fifoOrder, ['small-1', 'huge-2', 'mid-3', 'big-4']);
});

test('Round 3: CHILD_ENV_PASSTHROUGH_KEYS propagates PD_PYTHON_RUNTIME_VERIFIED_BIN to child processes', () => {
    assert.ok(CHILD_ENV_PASSTHROUGH_KEYS.includes('PD_PYTHON_RUNTIME_VERIFIED_BIN'));
    const prev = process.env.PD_PYTHON_RUNTIME_VERIFIED_BIN;
    try {
        process.env.PD_PYTHON_RUNTIME_VERIFIED_BIN = '/opt/venv/bin/python';
        const childEnv = buildChildProcessEnv();
        assert.equal(childEnv.PD_PYTHON_RUNTIME_VERIFIED_BIN, '/opt/venv/bin/python');
    } finally {
        if (prev === undefined) delete process.env.PD_PYTHON_RUNTIME_VERIFIED_BIN;
        else process.env.PD_PYTHON_RUNTIME_VERIFIED_BIN = prev;
    }
});

test('Round 3: llm-usage-report skips unrelated date shards when --date is set and supports --fast daily index', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-r3-usage-'));
    try {
        const usageDir = path.join(tmpDir, 'llm-usage');
        const dailyDir = path.join(tmpDir, 'llm-usage-daily');
        fs.mkdirSync(path.join(usageDir, '2026-12-01'), { recursive: true });
        fs.mkdirSync(path.join(usageDir, '2026-12-13'), { recursive: true });
        fs.mkdirSync(dailyDir, { recursive: true });

        const header = require('../scripts/lib/llm-usage-format.js').usageEventHeader();
        const mkEvent = (id, at) => ({
            ...header,
            kind: 'request',
            eventId: id,
            at,
            runtime: 'node',
            stage: 'primaryAnalysis',
            paperId: '2612.00001',
            protocol: 'openai_responses',
            model: 'muse-spark-1.3-contributor',
            outcome: 'completed',
            statusCode: 200,
            durationMs: 1200,
            usage: { status: 'reported', inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedInputTokens: 0 }
        });

        // Put a corrupted JSON file inside an unrelated 2026-12-01 shard to prove it is NOT read when querying 2026-12-13!
        fs.writeFileSync(path.join(usageDir, '2026-12-01', 'bad.json'), '{not-valid-json');
        const targetEv = mkEvent('00000000-0000-4000-8000-000000000001', '2026-12-13T04:00:00.000Z');
        fs.writeFileSync(path.join(usageDir, '2026-12-13', 'ev1.json'), JSON.stringify(targetEv));

        const events = usageReport.readUsageEvents(usageDir, { date: '2026-12-13' });
        assert.equal(events.length, 1);
        assert.equal(events[0].eventId, targetEv.eventId);

        // --fast reads llm-usage-daily/<date>.jsonl without scanning flat/shard json files
        const fastEv = mkEvent('00000000-0000-4000-8000-000000000002', '2026-12-13T05:00:00.000Z');
        fs.writeFileSync(path.join(dailyDir, '2026-12-13.jsonl'), JSON.stringify(fastEv) + '\n');
        const fastEvents = usageReport.readUsageEvents(usageDir, { date: '2026-12-13', fast: true, dailyIndexDir: dailyDir });
        assert.equal(fastEvents.length, 1);
        assert.equal(fastEvents[0].eventId, fastEv.eventId);

        // P1 regression: if <D-1>.jsonl exists but target <D>.jsonl is missing, --fast MUST fall back to usageDir (never silently return 0)
        const neighborOnlyEv = mkEvent('00000000-0000-4000-8000-000000000003', '2026-12-14T05:00:00.000Z');
        fs.mkdirSync(path.join(usageDir, '2026-12-14'), { recursive: true });
        fs.writeFileSync(path.join(usageDir, '2026-12-14', 'ev3.json'), JSON.stringify(neighborOnlyEv));
        const fallbackEvents = usageReport.readUsageEvents(usageDir, { date: '2026-12-14', fast: true, dailyIndexDir: dailyDir });
        assert.ok(fallbackEvents.some(ev => ev.eventId === neighborOnlyEv.eventId), '--fast must fall back when target date jsonl is missing');

        // P2 regression: broken symlink dailyDir must throw instead of silently falling back
        const brokenLink = path.join(tmpDir, 'broken-daily');
        fs.symlinkSync(path.join(tmpDir, 'nonexistent-target'), brokenLink);
        assert.throws(
            () => usageReport.readUsageEvents(usageDir, { date: '2026-12-13', fast: true, dailyIndexDir: brokenLink }),
            /符号链接/
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Round 3: verify-web waitForDeploy uses adaptive polling when pollIntervalMs is omitted and honors explicit pollIntervalMs', async () => {
    const sleptAdaptive = [];
    const responses = [
        { status: 0, stdout: JSON.stringify([{ headSha: 'a'.repeat(40), status: 'queued', conclusion: null, url: 'https://example.com/r/1', workflowName: 'Deploy', event: 'push', databaseId: 1 }]) },
        { status: 0, stdout: JSON.stringify([{ headSha: 'a'.repeat(40), status: 'in_progress', conclusion: null, url: 'https://example.com/r/1', workflowName: 'Deploy', event: 'push', databaseId: 1 }]) },
        { status: 0, stdout: JSON.stringify([{ headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', url: 'https://example.com/r/1', workflowName: 'Deploy', event: 'push', databaseId: 1 }]) },
        { status: 0, stdout: JSON.stringify({ jobs: [{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'deploy', status: 'completed', conclusion: 'success' }] }) }
    ];
    let callIdx = 0;
    const spawnSync = () => responses[callIdx++];
    const res = await verifyWeb.waitForDeploy('a'.repeat(40), {
        spawnSync,
        repository: 'nanless/audio-research-portal',
        waitSeconds: 300,
        sleep: async ms => sleptAdaptive.push(ms)
    });
    assert.equal(res.deploy.status, 'completed');
    assert.equal(res.deploy.jobVerified, true);
    assert.deepEqual(sleptAdaptive, [12000, 6000], 'adaptive polling should use 12s while queued and 6s while in_progress');
});

test('Round 3: checkAndFixTables short-circuits at $0 when deterministic column capping resolves >8 metric columns', async () => {
    const analysis = [
        '## 机器摘要',
        'document_type: empirical',
        '',
        '## 实验结果',
        '本实验重点验证模型在 LibriSpeech 干净与噪声语音测试集上的识别误差与主观音质提升是否同时成立。',
        '',
        '| 方法 | WER ↓ | CER ↓ | MOS ↑ | PESQ ↑ | STOI ↑ | SI-SDR ↑ | FAD ↓ | RTF ↓ | MCD ↓ |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        '| Baseline-A | 5.2 | 2.1 | 3.8 | 2.9 | 0.85 | 12.1 | 1.9 | 0.35 | 6.4 |',
        '| Baseline-B | 4.8 | 1.9 | 3.9 | 3.0 | 0.87 | 13.0 | 1.6 | 0.30 | 5.9 |',
        '| Ours | 4.1 | 1.6 | 4.2 | 3.3 | 0.91 | 14.8 | 1.1 | 0.21 | 4.7 |',
        '',
        '表 1 对比了 Ours 与 Baseline-A、Baseline-B 在 LibriSpeech 上的核心指标，Ours 的 WER 降至 4.1%、MOS 提升至 4.2；该优势主要在英文单说话人条件下成立，强混响与跨语种场景的泛化边界仍待进一步验证。'
    ].join('\n');
    const sourceText = 'Table 1: Baseline-A WER 5.2 CER 2.1 MOS 3.8 PESQ 2.9 STOI 0.85 SI-SDR 12.1 FAD 1.9 RTF 0.35 MCD 6.4; Baseline-B WER 4.8 CER 1.9 MOS 3.9 PESQ 3.0 STOI 0.87 SI-SDR 13.0 FAD 1.6 RTF 0.30 MCD 5.9; Ours WER 4.1 CER 1.6 MOS 4.2 PESQ 3.3 STOI 0.91 SI-SDR 14.8 FAD 1.1 RTF 0.21 MCD 4.7 on LibriSpeech.';
    let modelCalls = 0;
    const result = await deep.checkAndFixTables(
        { title: 'Audio Paper', arxivId: '2612.00001' },
        analysis,
        sourceText,
        null,
        {
            callModelFn: async () => {
                modelCalls += 1;
                throw new Error('should not invoke LLM when deterministic column cap already fixes table');
            }
        }
    );
    assert.equal(modelCalls, 0, 'deterministic capExperimentTableMetricColumns should avoid paid tableRepair call');
    assert.notEqual(result, analysis, 'preNormalized table with capped metric columns should be returned');

    // Already-clean table with compact spacing must return identical analysis so tableRepair stays not_needed
    const cleanCompact = [
        '## 机器摘要',
        'document_type: empirical',
        '',
        '## 实验结果',
        '本实验重点验证模型在 LibriSpeech 干净与噪声语音测试集上的识别误差与主观音质提升是否同时成立。',
        '',
        '|方法|WER ↓|MOS ↑|',
        '|---|---|---|',
        '|Baseline-A|5.2|3.8|',
        '|Baseline-B|4.8|3.9|',
        '|Ours|4.1|4.2|',
        '',
        '表 1 对比了 Ours 与 Baseline-A、Baseline-B 在 LibriSpeech 上的核心指标，Ours 的 WER 降至 4.1%、MOS 提升至 4.2；该优势在英文单说话人条件下成立，强混响场景的适用边界仍待验证。'
    ].join('\n');
    const cleanResult = await deep.checkAndFixTables(
        { title: 'Audio Paper', arxivId: '2612.00001' },
        cleanCompact,
        sourceText,
        null,
        { callModelFn: async () => { throw new Error('must not call LLM on clean table'); } }
    );
    assert.equal(cleanResult, cleanCompact, 'already-clean table must be returned unchanged so tableRepair stays not_needed');
});
