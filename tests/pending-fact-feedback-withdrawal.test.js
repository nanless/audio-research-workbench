process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

test.mock.method(require('../scripts/env-loader'), 'loadProjectEnv', () => {
    const environment = {
        PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
        PAPER_ANALYZER_ENDPOINT: 'https://invalid.example/v1',
        PAPER_ANALYZER_API_KEY: 'unused-test-no-network',
        PAPER_ANALYZER_FALLBACK_API_KEYS: '',
        PAPER_ANALYZER_SECONDARY_MODEL: 'muse-spark-1.3-contributor',
        PAPER_ANALYZER_SECONDARY_ENDPOINT: 'https://invalid.example/v1',
        PAPER_ANALYZER_SECONDARY_API_KEY: 'unused-test-no-network',
        PAPER_ANALYZER_SECONDARY_FALLBACK_API_KEYS: '',
        PAPER_ANALYZER_TERTIARY_FALLBACK_API_KEY: '',
        HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9'
    };
    Object.assign(process.env, environment);
    return environment;
});

const daily = require('../scripts/lib/daily-fresh-source-plan');
const withdrawal = require('../scripts/lib/pending-fact-feedback-withdrawal');
const dispositions = require('../scripts/lib/daily-fact-dispositions');

const PAPER_ID = '2612.99999';
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const BATCH_DATE = '2026-12-16';
const sourceFiles = {
    'source.txt': 'a'.repeat(64), 'source.pdf': 'b'.repeat(64),
    'source-runtime.json': 'c'.repeat(64), 'source-manifest.json': 'd'.repeat(64)
};

function fixture(overrides = {}) {
    const feedback = {
        contract: 'daily-bound-fact-review-v1', paperId: PAPER_ID, batchDate: BATCH_DATE,
        runId: RUN_ID, sourceFiles: { ...sourceFiles },
        coreAnalysisSha256: 'e'.repeat(64), coreSummarySha256: 'f'.repeat(64),
        coreFeedback: '', readerFeedback: '只修正旧句。', rejectedCoreClaims: [],
        rejectedReaderClaims: ['旧句'], sourceQuotes: ['来源逐字引文']
    };
    const feedbackSha256 = daily.stableHash(feedback);
    const proof = {
        contract: 'daily-bound-fact-review-v1', paperId: PAPER_ID, runId: RUN_ID,
        batchDate: BATCH_DATE, sourceFiles: { ...sourceFiles },
        coreAnalysisSha256: 'e'.repeat(64), coreSummarySha256: 'f'.repeat(64),
        feedbackSha256
    };
    const oldProof = {
        ...proof, feedbackSha256: '9'.repeat(64)
    };
    const paper = {
        arxivId: `${PAPER_ID}v1`, id: PAPER_ID, sourceSha256: sourceFiles['source.txt'],
        fetchBatchDate: BATCH_DATE, freshRewriteProvenance: { runId: RUN_ID },
        analysis: '主文正文', apiReaderArticle: '旧句仍在的正文',
        apiReaderPlan: { contract: 'x' }, apiReaderPlanSha256: '1'.repeat(64),
        apiReaderArticleSha256: '2'.repeat(64), apiReaderFigures: [], apiReaderAuthors: {},
        apiReaderResources: {}, apiReaderFailedBundleHistory: [{ evidence: 'keep' }],
        analysisManifest: {
            contracts: { apiReaderArticle: 'x' },
            stages: {
                primaryAnalysis: { status: 'complete' },
                apiReaderArticle: { status: 'complete', factReview: oldProof },
                scoringAudit: { status: 'complete' }
            }
        },
        analysisFactReviewObligation: proof,
        latestAnalysisAttemptError: '当前来源绑定的事实反馈尚未完成，保留原成功正文与失败记录。',
        latestAnalysisAttemptAt: '2026-12-17T09:10:08.369+08:00',
        latestAnalysisAttemptErrorCode: null, latestAnalysisAttemptRetryable: true,
        latestAnalysisAttemptErrorCategory: null, latestAnalysisAttemptErrorStatus: null,
        latestAnalysisAttemptErrorScope: null
    };
    Object.assign(paper, overrides.paper || {});
    const entry = {
        paperId: PAPER_ID, feedbackSha256, reason: '误把源表注入内容或原文正确说明列为全局必删句。',
        expectedPaperSha256: daily.stableHash(paper)
    };
    Object.assign(entry, overrides.entry || {});
    const manifest = {
        contract: withdrawal.MANIFEST_CONTRACT,
        schemaFingerprint: withdrawal.MANIFEST_FINGERPRINT,
        batchDate: BATCH_DATE, runId: RUN_ID,
        authorization: '用户明确要求完成日更，授权撤回未完成且未消费的误反馈义务。',
        authorizedAt: '2026-12-17T11:07:00+08:00',
        withdrawals: [entry]
    };
    const candidates = overrides.candidates || [{
        file: 'candidate.json', sha256: '3'.repeat(64), status: 'failed', attempts: 2,
        fullAttempts: 2, issuesCount: 2, failureSignature: 'sig'
    }];
    const plan = {
        runId: RUN_ID, batchDate: BATCH_DATE, runDir: '/private/tmp/run',
        readerAttemptsDir: '/private/tmp/attempts'
    };
    return { feedback, proof, paper, entry, manifest, candidates, plan,
        feedbackFile: '/private/tmp/feedback.json', feedbackFileSha256: '4'.repeat(64) };
}

function build(f = fixture(), overrides = {}) {
    return withdrawal.buildWithdrawal({
        paper: f.paper, plan: f.plan, manifest: f.manifest, entry: f.entry,
        feedback: f.feedback, feedbackFile: f.feedbackFile,
        feedbackFileSha256: f.feedbackFileSha256, pendingProof: f.proof,
        candidates: f.candidates, now: f.manifest.authorizedAt,
        manifestFile: '/private/tmp/manifest.json', manifestSha256: '5'.repeat(64),
        ...overrides
    });
}

test('A 撤回正例：只解除未消费 pending 与匹配失败元数据，保留原稿/阶段/候选/历史', () => {
    const f = fixture();
    const before = structuredClone(f.paper);
    const built = build(f);
    assert.deepEqual(f.paper, before, '不得原地修改当前论文对象');
    assert.equal(built.beforePaperSha256, daily.stableHash(f.paper));
    assert.equal(built.afterPaper.analysisFactReviewObligation, undefined);
    assert.equal(built.afterPaper.latestAnalysisAttemptError, undefined);
    assert.equal(built.afterPaper.analysis, f.paper.analysis);
    assert.equal(built.afterPaper.apiReaderArticle, f.paper.apiReaderArticle);
    assert.deepEqual(built.afterPaper.analysisManifest, f.paper.analysisManifest);
    assert.deepEqual(built.afterPaper.apiReaderFailedBundleHistory, f.paper.apiReaderFailedBundleHistory);
    assert.deepEqual(built.afterPaper.apiReaderFigures, f.paper.apiReaderFigures);
    assert.equal(built.afterPaper.analysisFactFeedbackWithdrawals.length, 1);
    assert.equal(built.afterPaper.analysisFactFeedbackWithdrawals[0].withdrawalId, built.withdrawalId);
    assert.equal(built.record.contract, withdrawal.RECORD_CONTRACT);
    assert.equal(built.record.schemaFingerprint, withdrawal.RECORD_FINGERPRINT);
    assert.equal(built.record.feedbackSha256, f.entry.feedbackSha256);
    assert.equal(built.record.parentPaperSha256, built.beforePaperSha256);
    assert.equal(built.record.afterPaperSha256, built.afterPaperSha256);
    assert.deepEqual(built.record.failedCandidates, f.candidates);
    assert.equal(built.record.latestFailureSnapshot.latestAnalysisAttemptError,
        f.paper.latestAnalysisAttemptError);
    assert.equal(built.record.authorization, f.manifest.authorization);
    const { recordSha256, ...body } = built.record;
    assert.equal(recordSha256, daily.stableHash(body));
    assert.equal(JSON.parse(built.recordBytes.toString('utf8')).recordSha256, recordSha256);
});

test('A 反例：稿 CAS、obligation、消费证明、候选状态、终态失败、已完成或重复撤回任一不符均拒绝', () => {
    const changedPaper = fixture();
    changedPaper.entry.expectedPaperSha256 = '0'.repeat(64);
    assert.throws(() => build(changedPaper), /父稿 CAS/);

    const consumed = fixture();
    consumed.paper.analysisManifest.stages.apiReaderArticle.factReview = {
        ...consumed.proof
    };
    assert.throws(() => build(consumed), /已被阶段消费/);

    const fullConsumed = fixture();
    fullConsumed.paper.fullStageReanalysis = { currentFeedbackProof: { ...fullConsumed.proof } };
    assert.throws(() => build(fullConsumed), /已被阶段消费/);

    const noPending = fixture();
    delete noPending.paper.analysisFactReviewObligation;
    assert.throws(() => build(noPending), /没有未完成事实反馈义务/);

    const successfulCandidate = fixture();
    successfulCandidate.candidates = [{ ...successfulCandidate.candidates[0], status: 'success' }];
    assert.throws(() => build(successfulCandidate), /并非终态失败/);

    const noCandidate = fixture();
    noCandidate.candidates = [];
    assert.throws(() => build(noCandidate), /缺少 Reader 候选/);

    const unrelatedFailure = fixture();
    unrelatedFailure.paper.latestAnalysisAttemptError = '某个无关错误';
    unrelatedFailure.paper.latestAnalysisAttemptErrorCode = 'OTHER_CODE';
    unrelatedFailure.entry.expectedPaperSha256 = daily.stableHash(unrelatedFailure.paper);
    assert.throws(() => build(unrelatedFailure), /最新失败不是该 Reader/);

    const wrongFeedback = fixture();
    wrongFeedback.feedback.readerFeedback = '别的反馈';
    wrongFeedback.entry.feedbackSha256 = daily.stableHash(wrongFeedback.feedback);
    wrongFeedback.paper.analysisFactReviewObligation = {
        ...wrongFeedback.paper.analysisFactReviewObligation,
        feedbackSha256: wrongFeedback.entry.feedbackSha256
    };
    assert.throws(() => build(wrongFeedback), /未完成义务与撤回目标反馈不一致/);

    const repeated = fixture();
    repeated.paper.analysisFactFeedbackWithdrawals = [{
        withdrawalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        feedbackSha256: repeated.entry.feedbackSha256
    }];
    repeated.entry.expectedPaperSha256 = daily.stableHash(repeated.paper);
    assert.throws(() => build(repeated), /已经登记撤回/);
});

test('A 清单校验：字段、结构指纹、权限与 0600 私有清单约束', () => {
    const { manifest } = fixture();
    withdrawal.validateManifestValue(manifest);
    const badSchema = structuredClone(manifest);
    badSchema.schemaFingerprint = '0'.repeat(64);
    assert.throws(() => withdrawal.validateManifestValue(badSchema), /结构指纹/);
    const unknown = structuredClone(manifest);
    unknown.extra = true;
    assert.throws(() => withdrawal.validateManifestValue(unknown), /字段不完整/);
    const noAuth = structuredClone(manifest);
    noAuth.authorization = '';
    assert.throws(() => withdrawal.validateManifestValue(noAuth), /明确授权/);
    const duplicate = structuredClone(manifest);
    duplicate.withdrawals.push({ ...duplicate.withdrawals[0] });
    assert.throws(() => withdrawal.validateManifestValue(duplicate), /不能重复论文/);
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'withdraw-manifest-'));
    try {
        const file = path.join(temp, 'manifest.json');
        fs.writeFileSync(file, JSON.stringify(manifest));
        fs.chmodSync(file, 0o600);
        const read = withdrawal.readManifest(file);
        assert.equal(read.manifest.authorization, manifest.authorization);
        fs.chmodSync(file, 0o644);
        assert.throws(() => withdrawal.readManifest(file), /0600/);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('A 候选清单：只接受当前 run 的终态失败候选，任一成功候选即阻断', () => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'withdraw-candidates-'));
    try {
        const attempts = path.join(temp, 'reader-attempts');
        fs.mkdirSync(attempts);
        const plan = { runId: RUN_ID, batchDate: BATCH_DATE, runDir: temp, readerAttemptsDir: attempts };
        const envelope = (paperId, status) => JSON.stringify({
            identity: { paperId, freshAnalysis: { runId: RUN_ID } },
            payload: { status, attempts: 2, fullAttempts: 2, issues: [] }
        });
        fs.writeFileSync(path.join(attempts, 'a.json'), envelope(`${PAPER_ID}v1`, 'failed'));
        fs.writeFileSync(path.join(attempts, 'other.json'), envelope('2612.11111v1', 'success'));
        const list = withdrawal.readAllCandidates(plan, PAPER_ID);
        assert.equal(list.length, 1);
        assert.equal(list[0].status, 'failed');
        assert.equal(list[0].attempts, 2);
        fs.writeFileSync(path.join(attempts, 'b.json'), envelope(`${PAPER_ID}v1`, 'success'));
        assert.throws(() => withdrawal.readAllCandidates(plan, PAPER_ID), /并非终态失败/);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('A 不可变撤回记录：0600、同字节幂等、异字节拒绝', () => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'withdraw-record-'));
    try {
        const file = path.join(temp, 'withdrawals', 'record.json');
        const bytes = Buffer.from('{"a":1}\n');
        withdrawal.writeRecord(file, bytes);
        assert.deepEqual(fs.readFileSync(file), bytes);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        withdrawal.writeRecord(file, bytes);
        assert.throws(() => withdrawal.writeRecord(file, Buffer.from('{"a":2}\n')), /字节不同/);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('A 处置链：registered 后只能由同一反馈的 withdrawn 衔接，畸形/越权链拒绝', () => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'withdraw-disposition-'));
    try {
        const runDir = path.join(temp, RUN_ID);
        const dir = path.join(runDir, 'fact-dispositions', PAPER_ID);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const canonical = value => Array.isArray(value) ? value.map(canonical)
            : value && typeof value === 'object'
                ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
                : value;
        const digest = value => crypto.createHash('sha256')
            .update(JSON.stringify(canonical(value))).digest('hex');
        const base = {
            contract: 'daily-fact-disposition-v1', paperId: PAPER_ID, runId: RUN_ID,
            batchDate: BATCH_DATE, feedbackSha256: '6'.repeat(64),
            sourceFiles: { ...sourceFiles }, parentArticleSha256: '7'.repeat(64),
            claims: [], analysisSha256: '8'.repeat(64), articleSha256: '7'.repeat(64),
            planSha256: '1'.repeat(64), at: '2026-12-17T03:00:00.000Z'
        };
        const first = { ...base, kind: 'registered', generation: 1, previousSha256: null };
        const firstRecord = { ...first, sha256: digest(first) };
        fs.writeFileSync(path.join(dir, '00000001.json'), JSON.stringify(firstRecord));
        const second = { ...base, kind: 'withdrawn', generation: 2,
            previousSha256: firstRecord.sha256, withdrawalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            withdrawalRecordSha256: '9'.repeat(64) };
        const secondRecord = { ...second, sha256: digest(second) };
        fs.writeFileSync(path.join(dir, '00000002.json'), JSON.stringify(secondRecord));
        const history = dispositions.readHistory(runDir, PAPER_ID);
        assert.equal(history.at(-1).kind, 'withdrawn');
        const broken = { ...second, withdrawalId: 'bad', sha256: '' };
        delete broken.sha256;
        broken.sha256 = digest(broken);
        fs.writeFileSync(path.join(dir, '00000002.json'), JSON.stringify(broken));
        assert.throws(() => dispositions.readHistory(runDir, PAPER_ID), /身份、代次或摘要/);
        const outOfOrder = { ...second, generation: 3, previousSha256: firstRecord.sha256 };
        const outRecord = { ...outOfOrder, sha256: digest(outOfOrder) };
        fs.writeFileSync(path.join(dir, '00000002.json'), JSON.stringify(secondRecord));
        fs.writeFileSync(path.join(dir, '00000003.json'), JSON.stringify(outRecord));
        assert.throws(() => dispositions.readHistory(runDir, PAPER_ID), /身份、代次或摘要/);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('B 核心反馈在请求前缺少原核心包失败且零 Reader 候选时，可按受控撤回清除误建 pending', () => {
    const f = fixture();
    const coreFeedback = {
        ...f.feedback,
        coreFeedback: '只修正核心摘要中的错误数值句。',
        readerFeedback: '', rejectedReaderClaims: [], rejectedCoreClaims: ['错误句']
    };
    f.feedback = coreFeedback;
    f.entry.feedbackSha256 = daily.stableHash(coreFeedback);
    f.proof = { ...f.proof, feedbackSha256: f.entry.feedbackSha256 };
    f.paper.analysisFactReviewObligation = f.proof;
    f.paper.latestAnalysisAttemptErrorCode = 'DAILY_FACT_REVIEW_INTEGRITY';
    f.paper.latestAnalysisAttemptError = '事实反馈绑定检查未通过：核心纠错缺少原核心事实反馈包';
    f.paper.latestAnalysisAttemptRetryable = false;
    f.candidates = [];
    f.entry.expectedPaperSha256 = daily.stableHash(f.paper);
    const built = build(f);
    assert.deepEqual(built.record.failedCandidates, []);
    assert.equal(Object.hasOwn(built.afterPaper, 'analysisFactReviewObligation'), false);
    assert.equal(Object.hasOwn(built.afterPaper, 'latestAnalysisAttemptError'), false);
    assert.equal(built.afterPaper.analysis, '主文正文');
    assert.equal(built.record.pendingProofSha256, daily.stableHash(f.proof));
});

test('B 负例：Reader 反馈零候选仍不能按核心请求前失败撤回', () => {
    const f = fixture();
    f.candidates = [];
    f.entry.expectedPaperSha256 = daily.stableHash(f.paper);
    assert.throws(() => build(f), /缺少 Reader 候选核对/);
});
