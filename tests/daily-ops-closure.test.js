'use strict';

// Wave 4 Section 5.1 — Daily Ops Closure 单测：
//   1. scripts/digest-run-report.js 紧凑记分卡回归摘要与告警（300s 断流、Reader 重试率、账号池偏斜、papers.json > 30MB、优雅降级）
//   2. run-daily-digest.sh --wait-deploy 发布后调度（语法校验、--help、默认行为 100% 不变、--wait-deploy 串联与失败中止）

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const scriptPath = path.join(ROOT, 'run-daily-digest.sh');
const {
    buildCompactScorecardSummary,
    formatDigestRunSummary,
    SCORECARD_THRESHOLDS
} = require('../scripts/digest-run-report.js');

const ACCT_A = 'a'.repeat(64);
const ACCT_B = 'b'.repeat(64);

function sampleReportWithScorecard(scorecard) {
    return {
        batchDate: '2026-12-09',
        overallStatus: 'complete',
        errors: [],
        readProblems: [],
        fetch: { complete: true, rawCandidateCount: 10 },
        filter: { complete: true, selectedCount: 5, totalCandidates: 10, pendingDecisions: 0 },
        analysis: { complete: true, successful: 5, total: 5, expected: 5, missing: 0, skipped: 0, waived: 0, failed: 0 },
        blog: { complete: true, strictReview: true, remoteOidVerified: true, publicationVerified: true },
        visuals: { waived: true, gateComplete: true, status: 'waived', complete: 0, total: 0, pending: 0, failed: 0 },
        cover: { waived: true, complete: true, status: 'waived' },
        scorecard
    };
}

describe('digest-run-report 紧凑记分卡回归摘要与告警', () => {
    it('健康遥测且 papers.json <= 30 MB 时零告警', () => {
        const events = [
            { stage: 'primaryAnalysis', outcome: 'completed', durationMs: 42000, accountId: ACCT_A },
            { stage: 'primaryAnalysis', outcome: 'completed', durationMs: 39000, accountId: ACCT_B },
            { stage: 'apiReaderArticle', outcome: 'completed', durationMs: 55000, accountId: ACCT_A },
            { stage: 'apiReaderArticle', outcome: 'completed', durationMs: 61000, accountId: ACCT_B },
            { stage: 'apiReaderArticle', outcome: 'completed', durationMs: 48000, accountId: ACCT_A },
            { stage: 'apiReaderArticle', outcome: 'completed', durationMs: 51000, accountId: ACCT_B }
        ];
        const summary = buildCompactScorecardSummary('2026-12-09', {
            events,
            papersBytes: 12 * 1024 * 1024
        });
        assert.equal(summary.available, true);
        assert.equal(summary.telemetryAvailable, true);
        assert.equal(summary.streamCutoff300sCount, 0);
        assert.equal(summary.readerRetryRatePct, 0);
        assert.equal(summary.accountPoolSkew.skewed, false);
        assert.equal(summary.papersLedgerMb, 12);
        assert.deepEqual(summary.warnings, []);

        const text = formatDigestRunSummary(sampleReportWithScorecard(summary));
        assert.match(text, /记分卡 请求=6 \| 300s断流=0 \| Reader重试率=0% \(0\/4\) \| 账号最高占比=50% \(2槽\) \| papers\.json=12MB/);
        assert.doesNotMatch(text, /记分卡告警/);
        assert.doesNotMatch(text, new RegExp(ACCT_A));
        assert.doesNotMatch(text, new RegExp(ACCT_B));
    });

    it('保留旧指标与阈值覆盖，缺传输序号时提示未知，旧报告不补造分项', () => {
        const events = [
            { stage: 'apiReaderArticle', outcome: 'transport_error', durationMs: 200000, errorCode: 'TIMEOUT' },
            { stage: 'apiReaderArticle', outcome: 'completed', transportAttempt: 2 },
            { stage: 'apiReaderRepair', outcome: 'completed', transportAttempt: 1 },
            { stage: 'apiReaderRepair', outcome: 'transport_error', transportAttempt: 2,
                errorCode: 'READER_EXPLICIT_ROUND_BUDGET_EXHAUSTED' }
        ];
        const summary = buildCompactScorecardSummary('2026-12-11', {
            events, papersBytes: 0, thresholds: { streamCutoffMinMs: 200000 }
        });
        assert.equal(summary.readerRetryRatePct, 75);
        assert.equal(summary.readerRetries, 3);
        assert.equal(summary.readerUnknownTransportAttempts, 1);
        assert.equal(summary.streamCutoff300sCount, 1);
        const text = formatDigestRunSummary(sampleReportWithScorecard(summary));
        assert.match(text, /传输重试=1（另有 1 条传输序号未知）.*修复请求=1.*疑似300s断流=1.*发送前拦截=1/);
        const old = { available: true, telemetryAvailable: true, readerRetries: 3, readerRequests: 4, readerRetryRatePct: 75 };
        const oldText = formatDigestRunSummary(sampleReportWithScorecard(old));
        assert.match(oldText, /旧口径说明.*Reader重试率合并修复、未完成/);
        assert.match(oldText, /75% \(3\/4\)/);
        assert.doesNotMatch(oldText, /Reader 分项|undefined/);
        assert.match(oldText, /缺批次标签 未知，坏记录 未知/);
    });

    it('紧凑记分卡和完整记分卡按相同价目、窗口与批次规则统计', () => {
        const base = { kind: 'request', eventId:'a', at:'2026-12-09T01:00:00Z', batchDate:'2026-12-09',
            workflow:'daily', stage:'apiReaderArticle', outcome:'completed', durationMs:30,
            model:'demo', transportAttempt:1, usage:{status:'reported',totalTokens:11},
            runId:'r',paperId:'p',readerWindowSha256:'a'.repeat(64) };
        const events = [base, { ...base, eventId:'b', outcome:'incomplete', batchDate:'2026-11-31',
            readerWindowSha256:null, usage:{status:'reported',totalTokens:13} }];
        const prices = [{ model:'demo',version:'v1',mode:'subscription',from:'2026-12-01',until:'2027-01-01' }];
        const compact = buildCompactScorecardSummary('2026-12-09', {events,prices,papersBytes:0});
        const full = require('../scripts/digest-scorecard').buildScorecard(events, {prices, dates:['2026-12-09']});
        assert.deepEqual(compact.costBreakdown,full.costBreakdown);
        assert.equal(compact.costBreakdown.cumulative.subscription,2);
        assert.equal(compact.unknownBatch,full.byBatchDate.unknown);
        assert.match(formatDigestRunSummary(sampleReportWithScorecard(compact)),
            /累计已知令牌 24，.*最后观测窗口已知令牌 11，无法定位窗口 1 笔/);
    });

    it('新告警排除纯截断和本地拦截，区分全阶段与 Reader 的提前断流', () => {
        const summarize = events => buildCompactScorecardSummary('2026-12-11', { events, papersBytes: 0 });
        const reader = { stage: 'apiReaderArticle', transportAttempt: 1 };
        const truncated = summarize([{ ...reader, outcome: 'incomplete', durationMs: 301000 }]);
        assert.equal(truncated.streamCutoff300sCount, 1);
        assert.equal(truncated.transportStreamCutoff300sCount, 0);
        assert.equal(truncated.readerStreamCutoff300sCount, 0);
        assert.ok(!truncated.warnings.some(w => w.code === 'stream_cutoff_300s'));
        assert.match(formatDigestRunSummary(sampleReportWithScorecard(truncated)), /全阶段疑似300s断流=0/);

        const early = { ...reader, outcome: 'transport_error', errorCode: 'STREAM_300S_CUTOFF', durationMs: 275000 };
        const summary = summarize([early, { ...early, stage: 'primaryAnalysis' },
            { ...early, transportStarted: false }, { ...early, errorCode: 'ECONNRESET' }]);
        assert.equal(summary.streamCutoff300sCount, 0);
        assert.equal(summary.transportStreamCutoff300sCount, 2);
        assert.equal(summary.readerStreamCutoff300sCount, 1);
        assert.match(summary.warnings.find(w => w.code === 'stream_cutoff_300s').message, /检测到 2 次/);
        assert.match(formatDigestRunSummary(sampleReportWithScorecard(summary)), /全阶段疑似300s断流=2/);
    });

    it('精准触发 300s 断流、高 Reader 重试率、账号池偏斜与 papers.json > 30 MB 全部 4 类告警且绝不泄露原始凭据指纹', () => {
        const events = [
            // 2 次 300s 断流（含 1 次 ECONNRESET @ 300.2s 与 1 次 incomplete @ 298s）
            { stage: 'apiReaderArticle', outcome: 'transport_error', errorCode: 'ECONNRESET', durationMs: 300200, accountId: ACCT_A },
            { stage: 'apiReaderRepair', outcome: 'incomplete', durationMs: 298000, accountId: ACCT_A },
            { stage: 'apiReaderArticle', outcome: 'completed', durationMs: 45000, accountId: ACCT_A },
            { stage: 'apiReaderArticle', outcome: 'completed', durationMs: 46000, accountId: ACCT_A },
            { stage: 'primaryAnalysis', outcome: 'completed', durationMs: 50000, accountId: ACCT_A },
            { stage: 'primaryAnalysis', outcome: 'completed', durationMs: 52000, accountId: ACCT_A },
            { stage: 'primaryAnalysis', outcome: 'completed', durationMs: 51000, accountId: ACCT_A },
            { stage: 'primaryAnalysis', outcome: 'completed', durationMs: 49000, accountId: ACCT_B }
        ];
        const summary = buildCompactScorecardSummary('2026-12-09', {
            events,
            papersBytes: SCORECARD_THRESHOLDS.papersLedgerWarnBytes + 5 * 1024 * 1024
        });
        assert.equal(summary.streamCutoff300sCount, 2);
        assert.equal(summary.readerRequests, 4);
        assert.equal(summary.readerRetries, 2);
        assert.equal(summary.readerRetryRatePct, 50);
        assert.equal(summary.accountPoolSkew.skewed, true);
        assert.equal(summary.accountPoolSkew.maxSharePct, 87.5);
        assert.deepEqual(summary.accountPoolSkew.distribution, { 'acct#1': 7, 'acct#2': 1 });

        const codes = summary.warnings.map(w => w.code).sort();
        assert.deepEqual(codes, [
            'account_pool_skew',
            'papers_ledger_oversize',
            'reader_retry_rate_high',
            'stream_cutoff_300s'
        ]);

        const text = formatDigestRunSummary(sampleReportWithScorecard(summary));
        assert.match(text, /记分卡告警 \[stream_cutoff_300s\]/);
        assert.match(text, /记分卡告警 \[reader_retry_rate_high\]/);
        assert.match(text, /记分卡告警 \[account_pool_skew\]/);
        assert.match(text, /记分卡告警 \[papers_ledger_oversize\].*papers:compact/);
        assert.doesNotMatch(text, new RegExp(ACCT_A));
        assert.doesNotMatch(text, new RegExp(ACCT_B));
    });

    it('可选遥测目录与 papers.json 均缺失时平稳降级且不抛异常', t => {
        const missingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-scorecard-missing-'));
        t.after(() => fs.rmSync(missingRoot, { recursive: true, force: true }));
        const summary = buildCompactScorecardSummary('2026-12-09', {
            usageDir: path.join(missingRoot, 'no-usage'),
            papersFile: path.join(missingRoot, 'no-papers.json')
        });
        assert.equal(summary.available, false);
        assert.equal(summary.telemetryAvailable, false);
        assert.equal(summary.requests, 0);
        assert.equal(summary.papersLedgerBytes, null);
        assert.deepEqual(summary.warnings, []);

        const text = formatDigestRunSummary(sampleReportWithScorecard(summary));
        assert.doesNotMatch(text, /记分卡告警/);
    });

    it('仅存在 llm-usage-daily 索引目录（无平铺 usageDir）时也能跨午夜读取 targetDate 与次日分片中的同批请求', t => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-scorecard-midnight-'));
        t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
        const usageDir = path.join(tmpRoot, 'llm-usage'); // 故意不创建，模拟纯日索引部署
        const dailyIndexDir = path.join(tmpRoot, 'llm-usage-daily');
        fs.mkdirSync(dailyIndexDir, { recursive: true });

        const { usageEventHeader } = require('../scripts/lib/llm-usage-format.js');
        const header = usageEventHeader();
        const day1Event = {
            ...header,
            kind: 'request',
            eventId: 'ev-day1-1',
            at: '2026-12-09T23:55:00+08:00',
            batchDate: '2026-12-09',
            workflow: 'daily',
            stage: 'primaryAnalysis',
            outcome: 'completed',
            durationMs: 42000,
            accountId: ACCT_A
        };
        const day2CrossMidnightEvent = {
            ...header,
            kind: 'request',
            eventId: 'ev-day2-cross-midnight',
            at: '2026-12-10T00:15:00+08:00',
            batchDate: '2026-12-09',
            workflow: 'daily',
            stage: 'apiReaderArticle',
            outcome: 'transport_error',
            errorCode: 'ECONNRESET',
            durationMs: 300100,
            accountId: ACCT_B
        };
        const day2OtherBatchEvent = {
            ...header,
            kind: 'request',
            eventId: 'ev-day2-other-batch',
            at: '2026-12-10T08:00:00+08:00',
            batchDate: '2026-12-10',
            workflow: 'daily',
            stage: 'apiReaderArticle',
            outcome: 'completed',
            durationMs: 40000,
            accountId: ACCT_A
        };

        fs.writeFileSync(path.join(dailyIndexDir, '2026-12-09.jsonl'), `${JSON.stringify(day1Event)}\n`);
        fs.writeFileSync(
            path.join(dailyIndexDir, '2026-12-10.jsonl'),
            `${JSON.stringify(day2CrossMidnightEvent)}\n${JSON.stringify(day2OtherBatchEvent)}\n`
        );

        const summary = buildCompactScorecardSummary('2026-12-09', {
            usageDir,
            papersFile: path.join(tmpRoot, 'no-papers.json')
        });
        assert.equal(summary.available, true);
        assert.equal(summary.telemetryAvailable, true);
        assert.equal(summary.source, 'daily-index-fast');
        assert.equal(summary.requests, 2);
        assert.equal(summary.completed, 1);
        assert.equal(summary.streamCutoff300sCount, 1);
        assert.ok(summary.warnings.some(w => w.code === 'stream_cutoff_300s'));
    });
});

describe('run-daily-digest.sh --wait-deploy 闭环', () => {
    it('通过 bash -n 语法检查，--help 记录 --wait-deploy，且拒绝重复 --wait-deploy', () => {
        const syntax = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
        assert.equal(syntax.status, 0, syntax.stderr);

        const help = spawnSync('bash', [scriptPath, '--help'], { encoding: 'utf8' });
        assert.equal(help.status, 0, help.stderr);
        assert.match(help.stdout, /--wait-deploy/);

        const dup = spawnSync('bash', [scriptPath, '2026-12-09', '--from', 'push', '--wait-deploy', '--wait-deploy'], {
            encoding: 'utf8'
        });
        assert.equal(dup.status, 2);
        assert.match(dup.stderr, /--wait-deploy 不能重复使用/);
    });

    it('默认不传 --wait-deploy 保持原行为；传入 --wait-deploy 串联 verify:web --wait 与最终 digest:status', t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-wait-deploy-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const logPath = path.join(dir, 'commands.log');
        for (const command of ['python3.11', 'node']) {
            const fake = path.join(dir, command);
            fs.writeFileSync(fake, [
                '#!/bin/sh',
                `printf '%s %s\\n' '${command}' "$*" >> '${logPath}'`,
                'case "$*" in *verify-web.js*) exit "${TEST_VERIFY_EXIT:-0}";; *waive-post-publish-visuals.js*) exit "${TEST_WAIVER_EXIT:-0}";; *digest-run-report.js*) exit "${TEST_STATUS_EXIT:-0}";; esac'
            ].join('\n') + '\n');
            fs.chmodSync(fake, 0o755);
        }
        const env = {
            ...process.env,
            PATH: `${dir}:${process.env.PATH || ''}`,
            PD_PYTHON_RUNTIME_DISABLE_VENV: '1'
        };

        // 默认不传 --wait-deploy：不调用 verify-web.js / digest-run-report.js
        const defaultRun = spawnSync('bash', [scriptPath, '2026-12-09', '--from', 'push'], {
            cwd: ROOT, env, encoding: 'utf8'
        });
        assert.equal(defaultRun.status, 0, defaultRun.stderr);
        const defaultLog = fs.readFileSync(logPath, 'utf8');
        assert.match(defaultLog, /push-blog\.py --date 2026-12-09 --require-production-receipt/);
        assert.match(defaultLog, /waive-post-publish-visuals\.js --date 2026-12-09/);
        assert.doesNotMatch(defaultLog, /verify-web\.js/);
        assert.doesNotMatch(defaultLog, /digest-run-report\.js/);

        // 传入 --wait-deploy：顺序串联 push -> verify-web --wait -> waive -> digest-run-report
        fs.writeFileSync(logPath, '');
        const waitRun = spawnSync('bash', [scriptPath, '2026-12-09', '--from', 'push', '--wait-deploy'], {
            cwd: ROOT, env, encoding: 'utf8'
        });
        assert.equal(waitRun.status, 0, waitRun.stderr);
        const stageLines = fs.readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(line => /\bscripts\/(?:push-blog\.py|waive-post-publish-visuals\.js|verify-web\.js|digest-run-report\.js)\b/.test(line));
        assert.equal(stageLines.length, 4);
        assert.match(stageLines[0], /scripts\/push-blog\.py --date 2026-12-09 --require-production-receipt/);
        assert.match(stageLines[1], /scripts\/verify-web\.js --date 2026-12-09 --wait/);
        assert.match(stageLines[2], /scripts\/waive-post-publish-visuals\.js --date 2026-12-09/);
        assert.match(stageLines[3], /scripts\/digest-run-report\.js --date 2026-12-09/);
        assert.match(waitRun.stdout, /逐页核对完整标题/);
        assert.doesNotMatch(waitRun.stdout, /已完成日更 6 项/);

        // verify-web --wait 失败时保留退出码且不执行最终 digest-run-report
        fs.writeFileSync(logPath, '');
        const failedVerify = spawnSync('bash', [scriptPath, '2026-12-09', '--from', 'push', '--wait-deploy'], {
            cwd: ROOT, env: { ...env, TEST_VERIFY_EXIT: '17' }, encoding: 'utf8'
        });
        assert.equal(failedVerify.status, 17);
        assert.match(failedVerify.stderr, /阶段失败: 等待 GitHub Pages 部署并逐页核验上线（退出码 17/);
        assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /waive-post-publish-visuals\.js|digest-run-report\.js/);

        const verify = 'verify-web', waive = 'waive-post-publish-visuals', status = 'digest-run-report';
        for (const [flags, failure, exit, expected] of [
            [[], {}, 0, [waive]],
            [['--wait-deploy'], {}, 0, [verify, waive, status]],
            [['--wait-deploy'], { TEST_VERIFY_EXIT: '17' }, 17, [verify]],
            [['--wait-deploy'], { TEST_WAIVER_EXIT: '29' }, 29, [verify, waive]],
            [['--wait-deploy'], { TEST_STATUS_EXIT: '31' }, 31, [verify, waive, status]]
        ]) {
            fs.writeFileSync(logPath, '');
            const resumed = spawnSync('bash', [scriptPath, '2026-12-09', '--from', 'visual', ...flags], {
                cwd: ROOT, env: { ...env, ...failure }, encoding: 'utf8'
            });
            assert.equal(resumed.status, exit, resumed.stderr);
            if (exit) assert.doesNotMatch(resumed.stdout, /已完成网页自动核验/);
            const commands = fs.readFileSync(logPath, 'utf8');
            assert.deepEqual([...commands.matchAll(/scripts\/([\w-]+)\.(?:js|py)\b/g)].map(m => m[1]), expected);
        }
    });
});
