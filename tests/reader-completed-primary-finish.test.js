'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Config = require('../scripts/config');
const daily = require('../scripts/lib/daily-fresh-source-plan');
const fresh = require('../scripts/lib/fresh-analysis-context');
const sourceApi = require('../scripts/lib/fresh-arxiv-rewrite-source');
const facts = require('../scripts/lib/daily-fact-review');
const deep = require('../scripts/deep-analyzer');
const engine = require('../scripts/analysis-engine');
const { validAnalysisPaper } = require('./valid-analysis-fixture');

const failure =
    '局部事实纠错没有当前错误原句，也没有同反馈已完成证明；不能扩大为完整主文请求';

async function createReviewedReaderSample(t) {
    const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'reviewed-reader-seed-'),
    );
    const previous = Config.FILES.dailyFreshSourceRunsDir;
    Config.FILES.dailyFreshSourceRunsDir = path.join(root, 'runs');
    t.after(() => {
        Config.FILES.dailyFreshSourceRunsDir = previous;
        fs.rmSync(root, { recursive: true, force: true });
    });
    const signed = require('./reader-signed-draft-fixture').fixture({
        noFigures: true,
    });
    const id = signed.paper.arxivId.replace(/v\d+$/, '');
    const plan = daily.createDailyFreshSourcePlan({
        batchDate: '2026-10-11',
        batchId: 'reader-seed',
        papers: [
            {
                arxivId: signed.paper.arxivId,
                title: '正文已纠正的修订参考',
                authors: signed.paper.authors,
            },
        ],
    });
    await daily.captureDailyFreshSources(plan, {
        concurrency: 1,
        capture: (options) =>
            sourceApi.captureFreshArxivRewriteSource(options, {
                fetchText: async (sourceId) => ({
                    ...signed.sourceDetails,
                    source: 'html',
                    htmlAvailability: 'available',
                    htmlAttempts: 1,
                    warnings: [],
                    sourceId,
                    url: `https://arxiv.org/html/${sourceId}`,
                    fetchedAt: '2026-10-11T00:00:00.000Z',
                }),
                fetchPdf: async (sourceId) => ({
                    bytes: Buffer.from('%PDF-1.7\n%%EOF\n'),
                    url: `https://arxiv.org/pdf/${sourceId}`,
                    fetchedAt: '2026-10-11T00:00:00.000Z',
                }),
            }),
    });
    const paper = {
        ...validAnalysisPaper(signed.paper.arxivId, {}, signed.paper.analysis),
        ...signed.paper,
    };
    const validManifest = validAnalysisPaper(
        signed.paper.arxivId,
        {},
        signed.paper.analysis,
    ).analysisManifest;
    paper.analysisManifest.contracts = {
        ...validManifest.contracts,
        ...paper.analysisManifest.contracts,
    };
    paper.analysisManifest.stages = {
        ...validManifest.stages,
        ...paper.analysisManifest.stages,
    };
    paper.analysisManifest.stages.taxonomySeal =
        validManifest.stages.taxonomySeal;
    paper.analysisManifest.stages.coreSummaryRepair =
        validManifest.stages.coreSummaryRepair;
    paper.analysisManifest.stages.structureRepair =
        validManifest.stages.structureRepair;
    delete paper.analysisManifest.stages.tagSelection;
    for (const key of [
        'coreSummaryInputAnalysisSha256',
        'inputCoreSummarySha256',
        'outputCoreSummarySha256',
    ]) {
        paper.analysisManifest.stages.scoringAudit[key] =
            validManifest.stages.scoringAudit[key];
    }
    paper.analysisManifest.contracts.taxonomy =
        validManifest.contracts.taxonomy;
    paper.analysisManifest.contracts.coreSummary =
        validManifest.contracts.coreSummary;
    paper.analysisManifest.stages.scoringAudit.scoringContract =
        'api-scoring-audit-v2';
    paper.analysisManifest.stages.scoringAudit.audit = {};
    paper.analysisManifest.stages.scoringAudit.auditSha256 =
        deep.stableFingerprint({});
    paper.analysisManifest.stages.scoringAudit.outputAnalysisSha256 = facts.sha(
        paper.analysis,
    );
    paper.latestAnalysisAttemptError = failure;
    paper.digestStatus = { latestAttemptStatus: 'analysis_failed' };
    const source = daily.readDailyFreshSource(plan, paper);
    await daily.withDailyFreshAnalysisContext(plan, () =>
        fresh.attachFreshSourceRecord(paper, paper.analysisManifest, source),
    );
    const folder = path.join(plan.sourcesDir, id, 'generation-000001');
    const feedback = {
        contract: facts.CONTRACT,
        paperId: id,
        runId: plan.runId,
        batchDate: plan.batchDate,
        sourceFiles: Object.fromEntries(
            [
                'source.txt',
                'source.pdf',
                'source-runtime.json',
                'source-manifest.json',
            ].map((name) => [
                name,
                facts.sha(fs.readFileSync(path.join(folder, name))),
            ]),
        ),
        coreAnalysisSha256: facts.sha(paper.analysis),
        coreSummarySha256: facts.sha(
            deep.extractSectionByTitle(paper.analysis, '核心摘要'),
        ),
        primaryFeedback: '保留已经纠正的主文，只按原证据解释。',
        coreFeedback: '',
        readerFeedback: '只修本次明确的读者文章问题。',
        rejectedPrimaryClaims: ['原来的错误已消失'],
        rejectedCoreClaims: [],
        rejectedReaderClaims: ['已纠正的旧Reader错误'],
        sourceQuotes: [source.text.slice(0, 100)],
    };
    const bound = facts.validateFeedback(feedback, plan, paper);
    paper.analysisManifest.stages.primaryAnalysis.factReview = bound.proof;
    paper.analysisManifest.stages.scoringAudit.factReview = bound.proof;
    return { paper, plan, source, feedback, bound, id };
}

function successfulRefreshSample(sample) {
    sample.paper.analysisManifest.version = 1;
    sample.paper.analysisManifest.stages.openSourceScan.status = 'complete';
    sample.paper.latestAnalysisAttemptAt = '2026-10-11T00:00:00.000Z';
    const updated = structuredClone(sample.paper);
    updated.analysisManifest.stages.apiReaderArticle.factReview = sample.bound.proof;
    updated.analysisManifest.stages.apiReaderArticle.reviewFeedbackSha256 =
        facts.sha(sample.feedback.readerFeedback);
    updated.analysisManifest.stages.apiReaderArticle.refreshedAt =
        '2026-10-12T00:00:00.000Z';
    return updated;
}

test('核心摘要未改动时 not_needed 仅在原句确已消失且同反馈证明齐全时算完成', async (t) => {
    const sample = await createReviewedReaderSample(t);
    const detail = require('../scripts/analysis-contract').extractSection(String(sample.paper.analysis || ''), '核心摘要');
    const absent = '当前核心摘要中不存在的受拒原句';
    const present = detail.slice(0, 12);
    const withFeedback = (rejectedCoreClaims) => ({
        ...sample.feedback,
        primaryFeedback: '', readerFeedback: '', rejectedPrimaryClaims: [], rejectedReaderClaims: [],
        coreFeedback: '仅核对核心摘要是否已满足事实约束。', rejectedCoreClaims,
        sourceQuotes: [...sample.feedback.sourceQuotes],
    });
    const positive = withFeedback([absent]);
    const boundPositive = facts.validateFeedback(positive, sample.plan, sample.paper);
    const positivePaper = structuredClone(sample.paper);
    positivePaper.analysisManifest.stages.coreSummaryRepair = {
        status: 'not_needed', factReview: boundPositive.proof,
    };
    const completed = require('../scripts/lib/completed-bound-fact-feedback');
    assert.equal(completed.hasCompletedBoundFactFeedbackStages(positivePaper, positive, sample.plan), true,
        '原句已消失且 not_needed 保存同反馈证明时应视为完成');
    const missingProof = structuredClone(sample.paper);
    missingProof.analysisManifest.stages.coreSummaryRepair = { status: 'not_needed' };
    assert.equal(completed.hasCompletedBoundFactFeedbackStages(missingProof, positive, sample.plan), false,
        'not_needed 缺少同反馈证明不得算完成');
    const feedbackDir = daily.factFeedbackDirectory(sample.plan);
    fs.mkdirSync(feedbackDir, { recursive: true, mode: 0o700 });
    const saveFeedback = feedback => {
        fs.writeFileSync(path.join(feedbackDir, facts.proofFor(feedback).feedbackSha256 + '.json'),
            JSON.stringify(feedback), { mode: 0o600 });
    };
    const combined = withFeedback([absent]);
    combined.coreFeedback = positive.coreFeedback + ' 另请保持原意。';
    combined.sourceQuotes = [...positive.sourceQuotes];
    saveFeedback(combined);
    const boundCombined = facts.validateFeedback(combined, sample.plan, sample.paper);
    const combinedPaper = structuredClone(sample.paper);
    combinedPaper.analysisManifest.stages.coreSummaryRepair = {
        status: 'not_needed', factReview: boundCombined.proof,
    };
    assert.equal(completed.hasCompletedBoundFactFeedbackStages(combinedPaper, positive, sample.plan), true,
        '阶段证明来自覆盖旧约束的合并反馈时应视为旧反馈完成');
    const weaker = withFeedback(['另一句未覆盖旧约束的原句']);
    weaker.coreFeedback = positive.coreFeedback + ' 另一种附加要求。';
    saveFeedback(weaker);
    const boundWeaker = facts.validateFeedback(weaker, sample.plan, sample.paper);
    const weakerPaper = structuredClone(sample.paper);
    weakerPaper.analysisManifest.stages.coreSummaryRepair = {
        status: 'not_needed', factReview: boundWeaker.proof,
    };
    assert.equal(completed.hasCompletedBoundFactFeedbackStages(weakerPaper, positive, sample.plan), false,
        '新反馈未包含旧受拒原句时不得替代旧反馈完成');
    const negative = withFeedback([present]);
    const boundNegative = facts.validateFeedback(negative, sample.plan, sample.paper);
    const negativePaper = structuredClone(sample.paper);
    negativePaper.analysisManifest.stages.coreSummaryRepair = {
        status: 'not_needed', factReview: boundNegative.proof,
    };
    assert.equal(completed.hasCompletedBoundFactFeedbackStages(negativePaper, negative, sample.plan), false,
        '受拒原句仍在当前摘要时 not_needed 仍必须失败');
    const failedStatus = structuredClone(sample.paper);
    failedStatus.analysisManifest.stages.coreSummaryRepair = {
        status: 'transient_failure', factReview: boundPositive.proof,
    };
    assert.equal(completed.hasCompletedBoundFactFeedbackStages(failedStatus, positive, sample.plan), false,
        '失败状态不得因同反馈证明或 not_needed 规则被当成完成');
});

test('源锁定图注 alt 不误报旧句，模型正文或非官方图 URL 仍拒绝', async (t) => {
    const sample = await createReviewedReaderSample(t);
    const claim = 'Training dynamics of English WER (left) and Chinese WER (right)';
    const figure = {
        ordinal: 4, label: 'Figure 4',
        caption: 'Fig. 4. Training dynamics of English WER (left) and Chinese WER (right) under the DiTAR-style Flow Matching setting.',
        url: 'https://arxiv.org/pdf/2612.21896.pdf#pd-pdf-figure-4-363cd7b4cfbfaf45',
        sourceLocationUrl: 'https://arxiv.org/pdf/2612.21896.pdf#pd-pdf-figure-4-363cd7b4cfbfaf45'
    };
    sample.paper.apiReaderFigures = [figure];
    const feedback = { ...sample.feedback, rejectedReaderClaims: [claim] };
    const bound = facts.validateFeedback(feedback, sample.plan, sample.paper);
    const alt = deep.readerFigureAlt(figure);
    assert.ok(alt.includes(claim), '测试夹具 alt 必须包含受拒原句');
    const altOnly = `正文与图注一致。\n\n![${alt}](${figure.url})\n`;
    const bodyRepeat = `正文再次引用 ${claim}。\n\n![${alt}](${figure.url})\n`;
    const wrongImageUrl = `正文与图注一致。\n\n![${alt}](https://example.invalid/not-source.png)\n`;
    facts.withFactReview(bound, () => {
        assert.doesNotThrow(() => facts.validateRepairedClaims('apiReaderArticle', altOnly, sample.id),
            '程序按源 PDF 图注锁定的官方图 alt 不应被当作模型正文');
        assert.throws(() => facts.validateRepairedClaims('apiReaderArticle', bodyRepeat, sample.id),
            /模型输出仍包含已证实错误的原句/, '模型可控正文仍含旧句必须拒绝');
        assert.throws(() => facts.validateRepairedClaims('apiReaderArticle', wrongImageUrl, sample.id),
            /模型输出仍包含已证实错误的原句/, '非官方/非源锁定图 URL 的 alt 不得豁免');
    });
});

test('同反馈主文已完成且全内容有效时，公共收尾归档原失败并保主文和付费阶段', async (t) => {
    const sample = await createReviewedReaderSample(t);
    const updated = successfulRefreshSample(sample);
    const before = JSON.stringify(updated);
    const refresh = require('../scripts/refresh-api-reader');
    const reason = engine.getIncompleteAnalysisContentReason(updated);
    assert.equal(reason, null);
    facts.withFactReview(sample.bound, () => {
        const result = refresh.finishReviewedPrimaryReaderRefresh(
            sample.paper,
            updated,
            sample.plan,
            { reviewFeedback: sample.feedback.readerFeedback },
        );
        assert.equal(engine.isSuccessfulAnalysisRecord(result), true);
        assert.equal(result.latestAnalysisAttemptError, undefined);
        assert.equal(
            result.readerCompletedPrimaryRecoveryHistory[0].failure
                .latestAnalysisAttemptError,
            failure,
        );
        assert.equal(result.analysis, sample.paper.analysis);
        assert.deepEqual(
            result.analysisManifest.stages,
            updated.analysisManifest.stages,
        );
        assert.equal(JSON.stringify(updated), before);
    });
});

test('公共收尾拒一般失败、未完成正文、坏Reader、变化的其他阶段和残留错误原句', async (t) => {
    const sample = await createReviewedReaderSample(t);
    const updated = successfulRefreshSample(sample);
    const refresh = require('../scripts/refresh-api-reader');
    facts.withFactReview(sample.bound, () => {
        for (const alter of [
            (paper) => {
                paper.analysis = '不完整正文';
            },
            (paper) => {
                paper.parsed = { score: '10.0' };
            },
            (paper) => {
                paper.analysisCheckpoint = '新进度';
            },
            (paper) => {
                paper.latestAnalysisAttemptAt = '2026-10-11T01:00:00.000Z';
            },
            (paper) => {
                paper.digestStatus.error = '不同失败';
            },
            (paper) => {
                paper.error = '不同错误';
            },
            (paper) => {
                paper.analysisManifest.stages.apiReaderArticle.reviewFeedbackSha256 =
                    'c'.repeat(64);
            },
            (paper) => {
                paper.apiReaderArticle += '已纠正的旧Reader错误';
            },
            (paper) => {
                paper.analysisManifest.stages.scoringAudit.outputAnalysisSha256 =
                    'a'.repeat(64);
            },
            (paper) => {
                paper.analysisManifest.stages.apiReaderArticle.articleSha256 =
                    'b'.repeat(64);
            },
            (paper) => {
                paper.analysisManifest.stages.apiReaderArticle.refreshedAt =
                    '2026-10-10T00:00:00.000Z';
            },
        ]) {
            const changed = structuredClone(updated);
            alter(changed);
            const before = JSON.stringify(changed);
            assert.throws(() =>
                refresh.finishReviewedPrimaryReaderRefresh(
                    sample.paper,
                    changed,
                    sample.plan,
                    { reviewFeedback: sample.feedback.readerFeedback },
                ),
            );
            assert.equal(JSON.stringify(changed), before);
        }
        const ordinary = structuredClone(sample.paper);
        ordinary.latestAnalysisAttemptError = '普通网络失败';
        assert.throws(() =>
            refresh.finishReviewedPrimaryReaderRefresh(
                ordinary,
                updated,
                sample.plan,
                { reviewFeedback: sample.feedback.readerFeedback },
            ),
        );
    });
});
