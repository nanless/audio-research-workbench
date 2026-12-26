'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
// 2026-11-09 日更批次 2611.07361v1 在 sealCompletion() 因
// "normal in-memory completion origin missing" 以运行级错误中止整批。
// 根因：最后一笔被接受的修复是原子表格追加（非序号补丁），ordinalCapability
// 为空，结果仍带着更早的付费序号链却没有 origin。本测试用该篇真实保存稿、
// 封存四源与 request/response/compilation/seal 记录复现并锁定四类路径：
//   ① 终态链（origin 存在、快照与数组一致）能正常 seal；
//   ② 快照后数组被追加必须可判定拒绝，而不是误杀/整批中止；
//   ③ 有 compilations 无 origin 必须给出内容级可判定错误；
//   ④ 保存候选恢复路径只在链仍派生当前草稿时挂 origin。
// 真实材料缺失时（干净检出）跳过，纯逻辑用例始终执行。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const stableSha = value => {
    const sorted = item => Array.isArray(item) ? item.map(sorted)
        : item && typeof item === 'object'
            ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted(item[key])]))
            : item;
    return sha(JSON.stringify(sorted(value)));
};
const RUN_ID = '3e4ef3f4-1c7a-491b-92d3-e17e98619c8f';
const PAPER_ID = '2611.07361v1';
const REAL_ROOT = path.join(ROOT, 'data/runtime/daily-fresh-source-runs');
const REAL_RUN = path.join(REAL_ROOT, RUN_ID);
const REAL_ATTEMPTS = path.join(REAL_RUN, 'reader-attempts');
const REAL_CANDIDATE = path.join(REAL_ATTEMPTS, 'ef4e4ef23ad439975487596be2f890378cb79333148765b3ca34e9fad8adf956.json');
const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
const deep = require('../scripts/deep-analyzer');

test('正常费用序号链允许握手前重试：3/4 段合法，5 段、缺终态或双 disposition 拒绝', () => {
    const shape = (n, ends = n, dispositions = 1) => [
        Array.from({ length: n }), Array.from({ length: ends }), Array.from({ length: dispositions })
    ];
    // 真实复现：2 次 ECONNRESET（其中一次为 pre-TLS 握手重试）后第 3 次 200 成功。
    assert.equal(ordinal.normalFeeTransportChainShapeValid(...shape(3)), true);
    assert.equal(ordinal.normalFeeTransportChainShapeValid(...shape(4)), true);
    assert.equal(ordinal.normalFeeTransportChainShapeValid(...shape(5)), false);
    assert.equal(ordinal.normalFeeTransportChainShapeValid(...shape(3, 2)), false);
    assert.equal(ordinal.normalFeeTransportChainShapeValid(...shape(3, 3, 2)), false);
    assert.equal(ordinal.normalFeeTransportChainShapeValid(...shape(0)), false);
});

function readSavedPaperById(arxivId, archiveDate) {
    const candidates = [path.join(ROOT, 'data/current/deep-analysis-result.json')];
    if (archiveDate) candidates.push(path.join(ROOT, 'data/archive', archiveDate, 'deep-analysis-result.json'));
    for (const file of candidates) {
        if (!fs.existsSync(file)) continue;
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        const papers = Array.isArray(saved) ? saved : saved.papers;
        const found = papers.find(paper => paper.arxivId === arxivId);
        if (found) return found;
    }
    return null;
}

test('superseded ordinal chain history is recorded without any completion marker', () => {
    const stage = { status: 'complete', articleSha256: 'a'.repeat(64), planSha256: 'b'.repeat(64) };
    const records = [{
        contract: ordinal.COMPILATION_CONTRACT, identity: { paperId: PAPER_ID },
        requestId: '5ec2344f-e3e1-4f7c-8ab2-aa374781cc1c',
        pins: { requestSha256: '1'.repeat(64), responseSha256: '2'.repeat(64),
            compilationSha256: '3'.repeat(64), sealSha256: '4'.repeat(64) }
    }];
    assert.equal(ordinal.recordSupersededOrdinalChain(stage, records), true);
    assert.equal(stage.ordinalPatchHistory.reason, ordinal.SUPERSEDED_ORDINAL_CHAIN_REASON);
    assert.deepEqual(stage.ordinalPatchHistory.compilations, records);
    assert.equal(stage.ordinalPatchHistory.previousCompletionProof, null);
    assert.equal(stage.ordinalPatchContract, undefined);
    assert.equal(stage.ordinalPatchCompilations, undefined);
    assert.equal(stage.ordinalCompletionProof, undefined);
    assert.equal(ordinal.recordSupersededOrdinalChain(stage, []), false);
    assert.equal(ordinal.recordSupersededOrdinalChain(null, records), false);
});

test('重分析清阶段前把序号完成证明登记为接替历史，不再误报 completion index/marker removed', () => {
    const stage = { status: 'complete', articleSha256: 'a'.repeat(64), planSha256: 'b'.repeat(64),
        ordinalPatchCompilations: [{ contract: ordinal.COMPILATION_CONTRACT, requestId: '5ec2344f-e3e1-4f7c-8ab2-aa374781cc1c' }],
        ordinalCompletionProof: { path: '/tmp/ordinal-completions/2611.11507-00000001.json', sha256: 'c'.repeat(64) } };
    const paper = { arxivId: PAPER_ID, freshRewriteProvenance: {}, analysisManifest: { stages: { apiReaderArticle: stage } } };
    assert.equal(ordinal.supersedeOrdinalCompletionBeforeReset(paper), true);
    const history = paper.readerRevisionHistory;
    assert.equal(history.contract, 'daily-reader-revision-history-v1');
    assert.equal(history.reason, 'stage-invalidated');
    assert.deepEqual(history.completionProof, stage.ordinalCompletionProof);
    assert.equal(history.previousArticleSha256, stage.articleSha256);
    assert.equal(history.previousPlanSha256, stage.planSha256);
    assert.deepEqual(history.previousOrdinalPatchCompilations, stage.ordinalPatchCompilations);
    // 重复调用保持同一指针，不增加新历史。
    const snapshot = JSON.stringify(paper.readerRevisionHistory);
    assert.equal(ordinal.supersedeOrdinalCompletionBeforeReset(paper), true);
    assert.equal(JSON.stringify(paper.readerRevisionHistory), snapshot);
});

test('resetReaderForSelectedReanalysis 先登记接替历史再清 Reader 阶段', () => {
    const reset = require('../scripts/lib/reanalysis-helpers');
    const stage = { status: 'complete', articleSha256: 'a'.repeat(64), planSha256: 'b'.repeat(64),
        ordinalCompletionProof: { path: '/tmp/ordinal-completions/2611.11507-00000001.json', sha256: 'c'.repeat(64) } };
    const next = reset.resetReaderForSelectedReanalysis({
        arxivId: PAPER_ID, freshRewriteProvenance: {},
        analysisManifest: { stages: { apiReaderArticle: stage }, contracts: {} },
    });
    assert.equal(next.analysisManifest.stages.apiReaderArticle, undefined);
    assert.equal(next.readerRevisionHistory.completionProof.sha256, 'c'.repeat(64));
    assert.equal(next.readerRevisionHistory.previousArticleSha256, 'a'.repeat(64));
});

test('完成来源缺失/不一致在生成后处理中保持可重试的内容级错误', () => {
    for (const code of ['READER_ORDINAL_ORIGIN_MISSING', 'READER_ORDINAL_ORIGIN_MISMATCH']) {
        const error = Object.assign(new Error('Reader ordinal patch refused: completion index/marker removed'), { code });
        const kept = deep.preserveReaderPostProcessingRetryability(error);
        assert.equal(kept.retryable, true, code);
        assert.equal(kept.scope, undefined, code);
    }
});

test('a result with compilations but no completion origin is a determinate content failure', () => {
    const records = [{ contract: ordinal.COMPILATION_CONTRACT, requestId: '5ec2344f-e3e1-4f7c-8ab2-aa374781cc1c' }];
    const paper = { arxivId: PAPER_ID, analysisManifest: { stages: {} } };
    assert.throws(() => ordinal.sealCompletion(paper, { article: 'x', plan: {}, ordinalPatchCompilations: records }), error => {
        // 可判定：稳定错误码 + 内容级（不带 scope=run），论文按普通失败继续，不中止整批。
        assert.equal(error.code, 'READER_ORDINAL_ORIGIN_MISSING');
        assert.equal(error.scope, undefined);
        assert.equal(error.retryable, undefined);
        return /normal in-memory completion origin missing/.test(error.message);
    });
});

// 2026-12-09 生产事故回归（纯逻辑层）：封印先查 origin、再查
// targetPaper.analysisManifest 上的阶段与 article/plan/SHA 一致性，而 finalization
// 把完成 stage 写在传入的 targetManifest 上。二者是同一对象时封印正常；双分支并行
// Branch B 的 structuredClone 会让二者分叉，封印读到克隆时刻的旧阶段（invalid_output/
// 缺失）并以 scope=run 中止整批。修复是在封印前用 deep.bindReaderCompletionManifest
// 把 targetManifest 绑回 targetPaper；带真实 origin 的 stage 误读复现与门校验见
// tests/phase-d-daily-speedup.test.js 的 2026-12-09 真实材料用例。
test('2026-12-09 incident: bindReaderCompletionManifest keeps seal reading the finalized manifest', () => {
    const deep = require('../scripts/deep-analyzer');
    const article = '# 正文\n', plan = { sections: [] };
    const readerPaper = {
        arxivId: PAPER_ID,
        freshRewriteProvenance: {},
        analysisManifest: { stages: { apiReaderArticle: {
            status: 'invalid_output',
            error: 'Reader ordinal patch refused: final article/plan stage not ready',
            fingerprint: 'f'.repeat(64), updatedAt: '2026-12-10T01:20:49.204+08:00'
        } }, contracts: {} }
    };
    const readerManifest = structuredClone(readerPaper.analysisManifest);
    delete readerManifest.stages.apiReaderArticle;
    readerPaper.apiReaderArticle = article;
    readerPaper.apiReaderPlan = plan;
    readerPaper.apiReaderArticleSha256 = sha(article);
    readerPaper.apiReaderPlanSha256 = stableSha(plan);
    readerManifest.stages.apiReaderArticle = {
        status: 'complete', articleSha256: sha(article), planSha256: stableSha(plan)
    };
    const records = [{ contract: ordinal.COMPILATION_CONTRACT, requestId: '5ec2344f-e3e1-4f7c-8ab2-aa374781cc1c' }];

    // 双分支克隆分叉是事故前提；绑定后封印读到的就是刚写完的 complete stage。
    assert.notEqual(readerPaper.analysisManifest, readerManifest,
        'branch B clones must be distinct objects, otherwise the incident cannot occur');
    deep.bindReaderCompletionManifest(readerPaper, readerManifest);
    assert.equal(readerPaper.analysisManifest, readerManifest);
    assert.equal(readerPaper.analysisManifest.stages.apiReaderArticle.status, 'complete');

    // 无 origin 时封印仍按内容级 origin 缺失拒绝（先查 origin，不中止整批）。
    assert.throws(() => ordinal.sealCompletion(readerPaper, { article, plan, ordinalPatchCompilations: records }), error => {
        assert.equal(error.code, 'READER_ORDINAL_ORIGIN_MISSING');
        assert.equal(error.scope, undefined);
        return /origin missing/.test(error.message);
    });

    // 绑定是幂等空操作：顺序路径下 targetPaper.analysisManifest 本就与 targetManifest 同一。
    const sequentialPaper = { arxivId: PAPER_ID, analysisManifest: { stages: {}, contracts: {} } };
    const sequentialManifest = sequentialPaper.analysisManifest;
    deep.bindReaderCompletionManifest(sequentialPaper, sequentialManifest);
    assert.equal(sequentialPaper.analysisManifest, sequentialManifest);

    // 入参防御：缺 paper/manifest 必须直接报错，不能静默跳过绑定。
    assert.throws(() => deep.bindReaderCompletionManifest(null, {}), /Reader 完成封印需要/);
});

function realMaterialsAvailable() {
    if (!fs.existsSync(REAL_CANDIDATE) || !fs.existsSync(path.join(REAL_RUN, 'run.json'))) return false;
    const candidate = JSON.parse(fs.readFileSync(REAL_CANDIDATE, 'utf8'));
    const record = candidate.payload?.ordinalPatchCompilations?.[0];
    if (!record) return false;
    const diagnostics = path.join(REAL_ATTEMPTS, 'request-diagnostics');
    for (const suffix of ['.request.json', '.response.json', '.ordinal-compiled.json', '.ordinal-seal.json',
        '.ordinal-parent.json', '.ordinal-input-1.json']) {
        if (!fs.existsSync(path.join(diagnostics, record.requestId + suffix))) return false;
    }
    const seal = JSON.parse(fs.readFileSync(path.join(diagnostics, record.requestId + '.ordinal-seal.json'), 'utf8'));
    const usage = require('../scripts/config').FILES.llmUsageDir;
    return Array.isArray(seal.usageRecords) && seal.usageRecords.every(ref =>
        path.dirname(path.resolve(ref.file)) === path.resolve(usage) && fs.existsSync(ref.file));
}

test('2026-11-09 saved ordinal candidate: non-terminal chain is refused, terminal chain seals', {
    skip: !realMaterialsAvailable() && '2026-11-09 real saved candidate/source/diagnostics are not present'
}, (t) => {
    const testApi = require('node:test');
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordinal-completion-origin-')));
    const Config = require('../scripts/config');
    const fresh = require('../scripts/lib/fresh-analysis-context');
    const engine = require('../scripts/analysis-engine');
    const repair = require('../scripts/lib/reader-repair');
    const deep = require('../scripts/deep-analyzer');
    const originalRoots = { dailyFreshSourceRunsDir: Config.FILES.dailyFreshSourceRunsDir, llmUsageDir: Config.FILES.llmUsageDir };
    t.after(() => {
        Config.FILES.dailyFreshSourceRunsDir = originalRoots.dailyFreshSourceRunsDir;
        Config.FILES.llmUsageDir = originalRoots.llmUsageDir;
        fs.rmSync(workspace, { recursive: true, force: true });
    });
    // 生产数据只读：把该篇封存运行复制到临时根，完成索引/候选改写都落在临时目录。
    const runDir = path.join(workspace, RUN_ID);
    const attempts = path.join(runDir, 'reader-attempts');
    const diagnostics = path.join(attempts, 'request-diagnostics');
    fs.mkdirSync(diagnostics, { recursive: true, mode: 0o700 });
    fs.cpSync(path.join(REAL_RUN, 'run.json'), path.join(runDir, 'run.json'));
    fs.cpSync(path.join(REAL_RUN, 'sources'), path.join(runDir, 'sources'), { recursive: true });
    const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    const candidate = JSON.parse(fs.readFileSync(REAL_CANDIDATE, 'utf8'));
    const record = candidate.payload.ordinalPatchCompilations[0];
    for (const name of fs.readdirSync(path.join(REAL_ATTEMPTS, 'request-diagnostics'))) {
        if (name.startsWith(record.requestId)) {
            fs.cpSync(path.join(REAL_ATTEMPTS, 'request-diagnostics', name), path.join(diagnostics, name));
        }
    }
    // seal 记录里的 witness 绝对路径随材料一起搬迁，字节 pin 同步重算；真实付费
    // 请求、响应、编译记录、witness 内容与费用账本本身不改写。
    const sealFile = path.join(diagnostics, record.requestId + '.ordinal-seal.json');
    const seal = JSON.parse(fs.readFileSync(sealFile, 'utf8'));
    for (const witness of seal.witnesses) witness.path = path.join(diagnostics, path.basename(witness.path));
    fs.writeFileSync(sealFile, JSON.stringify(seal, null, 2) + '\n', { mode: 0o600 });
    record.pins = { ...record.pins, sealSha256: sha(fs.readFileSync(sealFile)) };
    Config.FILES.dailyFreshSourceRunsDir = workspace;
    Config.FILES.llmUsageDir = originalRoots.llmUsageDir;
    // 真实分析锁会写生产目录；本用例只读重放，显式按已持锁处理。
    testApi.mock.method(engine, 'paperAnalysisLockHeld', () => true);
    const resultPaper = readSavedPaperById(PAPER_ID, '2026-11-09');
    assert.ok(resultPaper?.freshRewriteProvenance, 'actual failing paper provenance must exist');
    const provenance = resultPaper.freshRewriteProvenance;
    const paper = { arxivId: PAPER_ID, freshRewriteProvenance: provenance,
        analysisManifest: { freshRewriteProvenance: provenance, contracts: {}, stages: {} } };
    fresh.withFreshAnalysisContext({ runDir, runId: RUN_ID, sourceExpectations: run.sourceExpectations }, () => {
        const source = fresh.readFreshSource(runDir, paper, { runId: RUN_ID, sourceExpectations: run.sourceExpectations });
        const pixelFigureOrdinals = (candidate.payload.imageEvidence || [])
            .filter(image => image?.kind === 'figure').map(image => image.ordinal);
        const compilation = JSON.parse(fs.readFileSync(
            path.join(diagnostics, record.requestId + '.ordinal-compiled.json'), 'utf8'));
        const normalized = {};
        deep.normalizeApiReaderRecoveryDraftForSource(structuredClone(compilation.afterDraft), [], {
            paperId: PAPER_ID, sourceText: source.text, structuredArtifacts: source.structuredArtifacts,
            pixelFigureOrdinals, draftOrderMappings: []
        }, normalized);
        // 真实失败稿的最后一笔编译不再派生当前草稿：原子表格追加改写了基线。
        assert.notDeepEqual(normalized.draft, candidate.payload.draft);
        // ④ 保存候选恢复：链已不派生当前草稿，必须可判定拒绝，不能挂 origin 伪造完成。
        repair.saveFailedCandidate(attempts, candidate.identity, structuredClone(candidate.payload));
        const nonTerminalResult = { article: '# 正文\n', plan: { sections: [] }, ordinalPatchCompilations: [record] };
        assert.throws(() => ordinal.attachSavedOrigin({
            paper, identity: candidate.identity, directory: attempts,
            draft: candidate.payload.draft, records: [record]
        }, nonTerminalResult, { issues: [], pixelFigureOrdinals }), error => {
            assert.equal(error.code, 'READER_ORDINAL_ORIGIN_MISMATCH');
            assert.equal(error.scope, undefined);
            return /does not derive the active draft/.test(error.message);
        });
        // ① 终态链：把候选恢复成最后一笔编译实际派生的草稿，origin 必须被认出并正常 seal。
        const terminalPayload = structuredClone(candidate.payload);
        terminalPayload.draft = normalized.draft;
        terminalPayload.rawDraft = JSON.stringify(normalized.draft);
        terminalPayload.ordinalPatchCompilations = [record];
        repair.saveFailedCandidate(attempts, candidate.identity, terminalPayload);
        const result = { article: '# 正文\n', plan: { sections: [] }, ordinalPatchCompilations: [record] };
        ordinal.attachSavedOrigin({
            paper, identity: candidate.identity, directory: attempts,
            draft: terminalPayload.draft, records: [record]
        }, result, { issues: [], pixelFigureOrdinals });
        const stage = { status: 'complete', articleSha256: sha(result.article), planSha256: stableSha(result.plan) };
        paper.analysisManifest.stages.apiReaderArticle = stage;
        paper.apiReaderArticle = result.article;
        paper.apiReaderPlan = result.plan;
        const ref = ordinal.sealCompletion(paper, result);
        assert.ok(fs.existsSync(ref.path));
        const completion = JSON.parse(fs.readFileSync(ref.path, 'utf8'));
        assert.deepEqual(completion.records, [record]);
        assert.equal(completion.articleSha256, sha(result.article));
        assert.equal(stage.ordinalPatchContract, ordinal.CONTRACT);
        assert.equal(paper.analysisManifest.contracts.readerTargetOrdinalPatch, ordinal.CONTRACT);
        // ② 快照后数组被追加：origin 不再等于最终数组，必须可判定拒绝（内容级，不是运行级）。
        const appended = [...result.ordinalPatchCompilations, {
            ...record, requestId: '00000000-0000-4000-8000-000000000000'
        }];
        result.ordinalPatchCompilations = appended;
        assert.throws(() => ordinal.sealCompletion(paper, result), error => {
            assert.equal(error.code, 'READER_ORDINAL_ORIGIN_MISMATCH');
            assert.equal(error.scope, undefined);
            return /completion origin no longer matches/.test(error.message);
        });
        // ③ 有 compilations 无 origin：内容级可判定错误（同一断言在纯逻辑用例里也有覆盖）。
        assert.throws(() => ordinal.sealCompletion(paper, {
            article: result.article, plan: result.plan, ordinalPatchCompilations: [record]
        }), error => {
            assert.equal(error.code, 'READER_ORDINAL_ORIGIN_MISSING');
            assert.equal(error.scope, undefined);
            return /origin missing/.test(error.message);
        });
    });
});

test('normalized candidate write-back updates active envelope before attachSavedOrigin and cold completion replay', () => {
    const RUN_20261120 = '7c002250-94e3-4988-9018-f38ee7733a27';
    const PAPER_20261120 = '2611.25808v1';
    const runSrc = path.join(REAL_ROOT, RUN_20261120);
    const candSrc = path.join(runSrc, 'reader-attempts/dd2a6409d8256d9038e86a7938b9f19e755e9a45cf4182212ec7d533260788a5.json');
    if (!fs.existsSync(candSrc) || !fs.existsSync(path.join(runSrc, 'run.json'))) return;

    const candidate = JSON.parse(fs.readFileSync(candSrc, 'utf8'));
    const record = candidate.payload?.ordinalPatchCompilations?.[0];
    if (!record) return;
    const diagSrc = path.join(runSrc, 'reader-attempts/request-diagnostics');
    const usageDir = require('../scripts/config').FILES.llmUsageDir;
    const sealCheck = JSON.parse(fs.readFileSync(path.join(diagSrc, record.requestId + '.ordinal-seal.json'), 'utf8'));
    if (!Array.isArray(sealCheck.usageRecords) || !sealCheck.usageRecords.every(ref => fs.existsSync(ref.file)
        && path.dirname(path.resolve(ref.file)) === path.resolve(usageDir))) return;

    const testApi = require('node:test');
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordinal-norm-origin-')));
    const Config = require('../scripts/config');
    const fresh = require('../scripts/lib/fresh-analysis-context');
    const daily = require('../scripts/lib/daily-fresh-source-plan');
    const engine = require('../scripts/analysis-engine');
    const repair = require('../scripts/lib/reader-repair');
    const normWriterMod = require('../scripts/lib/reader-candidate-normalization');
    const originalRunsDir = Config.FILES.dailyFreshSourceRunsDir;
    try {
        const runDir = path.join(workspace, RUN_20261120);
        const attempts = path.join(runDir, 'reader-attempts');
        const diagnostics = path.join(attempts, 'request-diagnostics');
        fs.mkdirSync(diagnostics, { recursive: true, mode: 0o700 });
        fs.cpSync(path.join(runSrc, 'run.json'), path.join(runDir, 'run.json'));
        fs.cpSync(path.join(runSrc, 'sources/2611.25808'), path.join(runDir, 'sources/2611.25808'), { recursive: true });
        for (const name of fs.readdirSync(diagSrc)) {
            if (name.startsWith(record.requestId)) fs.cpSync(path.join(diagSrc, name), path.join(diagnostics, name));
        }
        const sealFile = path.join(diagnostics, record.requestId + '.ordinal-seal.json');
        const seal = JSON.parse(fs.readFileSync(sealFile, 'utf8'));
        for (const witness of seal.witnesses) witness.path = path.join(diagnostics, path.basename(witness.path));
        fs.writeFileSync(sealFile, JSON.stringify(seal, null, 2) + '\n', { mode: 0o600 });
        record.pins = { ...record.pins, sealSha256: sha(fs.readFileSync(sealFile)) };

        Config.FILES.dailyFreshSourceRunsDir = workspace;
        const lockMock = testApi.mock.method(engine, 'paperAnalysisLockHeld', () => true);
        try {
            const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
            const plan = daily.readDailyFreshSourcePlan(daily.dailyFreshSourceReference({ ...run, runDir }));
            const compilation = JSON.parse(fs.readFileSync(path.join(diagnostics, record.requestId + '.ordinal-compiled.json'), 'utf8'));

            // 模拟同轮 attempt=3 序号补丁保存了未归一化 afterDraft，attempt=4 归一化写回后再 attachSavedOrigin
            const preNormPayload = structuredClone(candidate.payload);
            preNormPayload.draft = structuredClone(compilation.afterDraft);
            preNormPayload.rawDraft = JSON.stringify(compilation.afterDraft);
            preNormPayload.ordinalPatchCompilations = [record];
            repair.saveFailedCandidate(attempts, candidate.identity, preNormPayload);

            const beforeEnv = repair.readFailedCandidateEnvelope(attempts, candidate.identity);
            let active = true;
            const writer = normWriterMod.createWriter({ directory: attempts, identity: candidate.identity, isActive: () => active });
            daily.withDailyFreshAnalysisContext(plan, () => {
                const source = fresh.readFreshSource(runDir, { arxivId: PAPER_20261120 }, { runId: RUN_20261120, sourceExpectations: run.sourceExpectations });
                const paper = {
                    arxivId: PAPER_20261120,
                    analysisManifest: { contracts: {}, stages: {} }
                };
                fresh.attachFreshSourceRecord(paper, paper.analysisManifest, source);
                return fresh.withFreshPaperContext(paper, () => {
                    const pixelFigureOrdinals = (candidate.payload.imageEvidence || [])
                        .filter(image => image?.kind === 'figure' && image.status === 'ready').map(image => image.ordinal);
                    const state = {};
                    deep.normalizeApiReaderRecoveryDraftForSource(structuredClone(compilation.afterDraft), preNormPayload.issues, {
                        paperId: PAPER_20261120, sourceText: source.text, structuredArtifacts: source.structuredArtifacts,
                        pixelFigureOrdinals, draftOrderMappings: []
                    }, state);
                    writer.queue({
                        expectedEnvelopeSha256: beforeEnv.envelopeSha256,
                        draft: state.draft,
                        draftOrderMappings: state.draftOrderMappings,
                        issues: preNormPayload.issues
                    });
                    active = false;
                    writer.flush();

                    const result = { article: '# 测试正文\n', plan: { sections: [] }, ordinalPatchCompilations: [record] };
                    ordinal.attachSavedOrigin({
                        paper, identity: candidate.identity, directory: attempts,
                        draft: state.draft, records: [record]
                    }, result, { issues: preNormPayload.issues, pixelFigureOrdinals });
                    const stage = { status: 'complete', articleSha256: sha(result.article), planSha256: stableSha(result.plan) };
                    paper.analysisManifest.stages.apiReaderArticle = stage;
                    paper.apiReaderArticle = result.article;
                    paper.apiReaderPlan = result.plan;
                    const ref = ordinal.sealCompletion(paper, result);
                    assert.ok(fs.existsSync(ref.path));
                });
            });
        } finally {
            lockMock.mock.restore();
        }
    } finally {
        Config.FILES.dailyFreshSourceRunsDir = originalRunsDir;
        fs.rmSync(workspace, { recursive: true, force: true });
    }
});

// 2026-12-10 顽固项恢复回归（三处 gate 缺陷修复的正反两面）：
//  ①退休候选（未解决付费序号链）是付费历史提示，不是 operator 完成证明：
//    readVerifiedCompletion 不得把它当 operator 完成要求 validateSavedCompletion；
//    显式登记的 operator 完成路径行为保持不变。
//  ②scientific 表选择显示（渲染表是原表行列子集）与生成端语义一致：坐标逐格
//    可回溯与字节一致仍严格，渲染坐标必须唯一且完整覆盖正文渲染表。
const INCIDENT_RUN_1210 = 'f8f2a03e-2c1d-42a7-92a7-3494cbd79cc5';
function retainedCandidateMaterialsAvailable() {
    const runDir = path.join(REAL_ROOT, INCIDENT_RUN_1210);
    return fs.existsSync(path.join(runDir, 'run.json'))
        && Boolean(readSavedPaperById('2612.12673v1', '2026-12-09'));
}
test('2026-12-10 缺陷①: 退休候选不再误判 operator 完成，无完成证明按内容级继续', {
    skip: !retainedCandidateMaterialsAvailable() && '2026-12-09 saved run materials are not present'
}, () => {
    const Config = require('../scripts/config');
    const repair = require('../scripts/lib/reader-repair');
    const entry = readSavedPaperById('2612.12673v1', '2026-12-09');
    assert.ok(entry?.freshRewriteProvenance?.runId, 'real saved paper provenance must exist');
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ordinal-retained-candidate-')));
    const originalRunsDir = Config.FILES.dailyFreshSourceRunsDir;
    try {
        const runDir = path.join(workspace, INCIDENT_RUN_1210);
        const attempts = path.join(runDir, 'reader-attempts');
        fs.mkdirSync(attempts, { recursive: true, mode: 0o700 });
        fs.cpSync(path.join(REAL_ROOT, INCIDENT_RUN_1210, 'run.json'), path.join(runDir, 'run.json'));
        Config.FILES.dailyFreshSourceRunsDir = workspace;
        // 退休候选：带一笔付费序号编译的 source-only 失败稿（从未登记 operator 修正）。
        const identity = { paperId: '2612.12673v1', sourceSha256: entry.sourceSha256,
            freshAnalysis: { runId: INCIDENT_RUN_1210, sourceOnly: true } };
        repair.saveFailedCandidate(attempts, identity, { status: 'failed', draft: null, rawDraft: '',
            issues: [], attempts: 2, fullAttempts: 1, transportFailures: 0, noProgress: 0,
            validationFailureStreak: 0, failureSignature: '',
            ordinalPatchCompilations: [{ contract: ordinal.COMPILATION_CONTRACT,
                requestId: '5ec2344f-e3e1-4f7c-8ab2-aa374781cc1c' }] });
        // 中毒形态：阶段未 complete、无封印标记、完成索引为空。
        const paper = { arxivId: '2612.12673v1', sourceSha256: entry.sourceSha256,
            freshRewriteProvenance: structuredClone(entry.freshRewriteProvenance),
            analysisManifest: { freshRewriteProvenance: structuredClone(entry.freshRewriteProvenance),
                stages: { apiReaderArticle: { status: 'invalid_output', error: '历史失败',
                    fingerprint: 'f'.repeat(64), updatedAt: '2026-12-10T00:00:00.000+08:00' } },
                contracts: {} },
            apiReaderArticle: '# 正文\n', apiReaderPlan: { sections: [] } };
        // 正例：退休链只提示付费历史——按"无完成证明"处理，可重新生成（修复前
        // 在此处抛出 "Daily operator completion refused: actual local execution/provenance missing"）。
        assert.equal(ordinal.hasActiveCompletion(paper), false);
        assert.equal(ordinal.validateCompletion(paper), true);
        // 反例：显式登记 operator 完成标记的论文仍走 operator 校验并拒绝非 operator 形态。
        const operatorMarked = structuredClone(paper);
        operatorMarked.analysisManifest.stages.apiReaderArticle.operatorProvenance = { contract: 'daily-reader-operator-correction' };
        assert.throws(() => ordinal.validateCompletion(operatorMarked), /Daily operator completion refused/);
    } finally {
        Config.FILES.dailyFreshSourceRunsDir = originalRunsDir;
        fs.rmSync(workspace, { recursive: true, force: true });
    }
});

test('2026-12-10 缺陷②: scientific 表选择显示与生成端同规则；篡改坐标或字节仍拒', {
    skip: !retainedCandidateMaterialsAvailable() && '2026-12-09 saved run materials are not present'
}, () => {
    const entry = readSavedPaperById('2612.12656v1', '2026-12-09');
    const stage = entry?.analysisManifest?.stages?.apiReaderArticle;
    if (!entry?.apiReaderArticle || stage?.status !== 'complete' || !stage?.ordinalCompletionProof
        || !fs.existsSync(stage.ordinalCompletionProof.path)) return;
    const engine = require('../scripts/analysis-engine');
    // 正例：真实 12656 选择显示稿（28/70 格，sourceRow 3/6/9→renderedRow 1/2/3）通过完整门。
    assert.equal(engine.hasValidIntegratedApiReaderRecords(structuredClone(entry)), true,
        '12656 real selection-display article must pass the integrated gate after the fix');
    // 反例 1：源单元格字节被篡改（matrix 与 sourceText 不一致）。
    const tamperedBytes = structuredClone(entry);
    tamperedBytes.apiReaderPlan.tableBindings[1].cellBindings[0].sourceText = '篡改后的字节';
    const diagsBytes = engine.getIntegratedApiReaderRecordDiagnostics(tamperedBytes);
    assert.ok(diagsBytes.some(d => /Scientific DOM display must retain/.test(d.message)),
        'tampered source cell bytes must still be refused');
    // 反例 2：渲染坐标重复（覆盖缺口）。
    const dup = structuredClone(entry);
    dup.apiReaderPlan.tableBindings[1].cellBindings[1] = {
        ...dup.apiReaderPlan.tableBindings[1].cellBindings[1],
        renderedRow: dup.apiReaderPlan.tableBindings[1].cellBindings[0].renderedRow,
        renderedColumn: dup.apiReaderPlan.tableBindings[1].cellBindings[0].renderedColumn
    };
    const diagsDup = engine.getIntegratedApiReaderRecordDiagnostics(dup);
    assert.ok(diagsDup.some(d => /rendered coordinates must exactly cover/.test(d.message)),
        'duplicated rendered coordinates must still be refused');
    // 反例 3：源坐标被改成指向别的原表行（来源可回溯性被破坏）。
    const moved = structuredClone(entry);
    moved.apiReaderPlan.tableBindings[1].cellBindings[0].sourceRow = 4;
    const diagsMoved = engine.getIntegratedApiReaderRecordDiagnostics(moved);
    assert.ok(diagsMoved.some(d => /Scientific DOM display must retain/.test(d.message)),
        'moved source coordinates must still be refused');
});

test('2026-12-10 缺陷③: scientific 全表绑定含 rowspan 覆盖格时逐格可回溯，共享覆盖格合法', {
    skip: !retainedCandidateMaterialsAvailable() && '2026-12-09 saved run materials are not present'
}, () => {
    const engine = require('../scripts/analysis-engine');
    const entry = readSavedPaperById('2612.12656v1', '2026-12-09');
    const stage = entry?.analysisManifest?.stages?.apiReaderArticle;
    assert.ok(entry?.apiReaderArticle && stage?.status === 'complete',
        '12656 saved entry must be complete for this regression test');
    assert.ok(fs.existsSync(path.join(REAL_ROOT, INCIDENT_RUN_1210,
            'sources', '2612.12656', 'generation-000001', 'source-runtime.json')),
        'sealed source-runtime.json must be present');
    const runtime = JSON.parse(fs.readFileSync(path.join(REAL_ROOT, INCIDENT_RUN_1210,
        'sources', '2612.12656', 'generation-000001', 'source-runtime.json'), 'utf8'));
    const bindingIndex = entry.apiReaderPlan.tableBindings
        .findIndex(item => item && item.sourceType === 'artifact_table');
    assert.ok(bindingIndex >= 0, 'plan must contain an artifact_table binding');
    const binding = entry.apiReaderPlan.tableBindings[bindingIndex];
    const sealed = runtime.structuredArtifacts.tables
        .filter(table => table.ordinal === binding.sourceTableOrdinal
            && table.sourceDomSha256 === binding.sourceTableDomSha256);
    assert.equal(sealed.length, 1, 'sealed source table must be unique');
    const table = sealed[0];
    assert.ok((table.cells || []).some(cell => Number(cell.rowspan || 1) > 1),
        'sealed table must actually contain rowspan cells');
    // 完整显示变体：正文第一张表换成原表完整展开矩阵，绑定逐格 1:1。
    const markdown = table.matrix.map((row, index) => {
        const line = `| ${row.map(value => String(value)).join(' | ')} |`;
        return index === 0
            ? `${line}\n| ${row.map(() => '---').join(' | ')} |` : line;
    }).join('\n');
    const lines = entry.apiReaderArticle.split('\n');
    const start = lines.findIndex(line => /^\s*\|.*\|\s*$/.test(line));
    let end = start;
    while (end < lines.length && /^\s*\|.*\|\s*$/.test(lines[end])) end += 1;
    assert.ok(start >= 0 && end > start + 1, 'article must contain the rendered table');
    const complete = structuredClone(entry);
    complete.apiReaderArticle = [...lines.slice(0, start), ...markdown.split('\n'),
        ...lines.slice(end)].join('\n');
    complete.apiReaderPlan.tableBindings[bindingIndex] = {
        tableIndex: binding.tableIndex, sourceType: 'artifact_table',
        sourceTableOrdinal: binding.sourceTableOrdinal,
        sourceTableDomSha256: binding.sourceTableDomSha256,
        sourceQuotes: [],
        cellBindings: table.matrix.flatMap((row, sourceRow) => row.map((text, sourceColumn) => {
            const owner = table.cells.find(item => sourceRow >= item.row
                && sourceRow < item.row + Number(item.rowspan || 1)
                && sourceColumn >= item.column
                && sourceColumn < item.column + Number(item.colspan || 1));
            return { renderedRow: sourceRow, renderedColumn: sourceColumn,
                renderedText: text, sourceRow, sourceColumn, sourceText: text,
                sourceDomSha256: owner.sourceDomSha256 };
        }))
    };
    complete.apiReaderArticleSha256 = sha(complete.apiReaderArticle);
    complete.apiReaderPlan.tableBindings[bindingIndex].renderedTableSha256 = sha(
        require('../scripts/analysis-contract')
            .extractMarkdownTables(complete.apiReaderArticle)[binding.tableIndex - 1].markdown);
    complete.apiReaderPlanSha256 = stableSha(complete.apiReaderPlan);
    const completeStage = complete.analysisManifest.stages.apiReaderArticle;
    completeStage.articleSha256 = complete.apiReaderArticleSha256;
    completeStage.planSha256 = complete.apiReaderPlanSha256;
    // 变体改写了正文与计划，operator 完成证明不再适用；摘除后按无完成证明的内容级校验继续。
    delete completeStage.operatorProvenance;
    delete completeStage.ordinalPatchHistory;
    assert.deepEqual(engine.getIntegratedApiReaderRecordDiagnostics(complete), [],
        'complete display with rowspan-shared span owners must pass the gate');
    // 反例：共享覆盖格的其中一格字节被篡改仍拒绝（覆盖格共享不豁免逐字一致）。
    const tampered = structuredClone(complete);
    const shared = tampered.apiReaderPlan.tableBindings[bindingIndex].cellBindings
        .find(cell => cell.sourceRow === 2 && cell.sourceColumn === 0);
    shared.sourceText = `${shared.sourceText} `;
    const diags = engine.getIntegratedApiReaderRecordDiagnostics(tampered);
    assert.ok(diags.some(d => /Scientific DOM display must retain/.test(d.message)),
        'tampered bytes inside a rowspan-shared cell must still be refused');
});
