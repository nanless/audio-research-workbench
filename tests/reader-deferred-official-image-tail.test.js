'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');

// 只隔离双模型环境。来源封存、论文锁、父阶段指纹和签名校验均走正常实现。
test.mock.method(require('../scripts/env-loader'), 'loadProjectEnv', () => {
    const environment = {
        PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor', PAPER_ANALYZER_ENDPOINT: 'https://invalid.example/v1',
        PAPER_ANALYZER_API_KEY: 'unused-test-no-network', PAPER_ANALYZER_FALLBACK_API_KEYS: '',
        PAPER_ANALYZER_SECONDARY_MODEL: 'muse-spark-1.3-contributor', PAPER_ANALYZER_SECONDARY_ENDPOINT: 'https://invalid.example/v1',
        PAPER_ANALYZER_SECONDARY_API_KEY: 'unused-test-no-network', PAPER_ANALYZER_SECONDARY_FALLBACK_API_KEYS: '',
        PAPER_ANALYZER_TERTIARY_FALLBACK_API_KEY: '', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9'
    };
    Object.assign(process.env, environment);
    return environment;
});
const { createReviewedReaderSample } = require('./reviewed-reader-sample');
const deep = require('../scripts/deep-analyzer');
const daily = require('../scripts/lib/daily-fresh-source-plan');
const fresh = require('../scripts/lib/fresh-analysis-context');
const engine = require('../scripts/analysis-engine');
const deepFile = require.resolve('../scripts/deep-analyzer');
const internals = new Module(deepFile, module);
internals.filename = deepFile; internals.paths = module.paths;
internals._compile(fs.readFileSync(deepFile, 'utf8') + '\nmodule.exports.testNormalImageFingerprints={buildImageDownloadFingerprint,buildImageSupplementBaseFingerprint};', deepFile);
const normal = internals.exports.testNormalImageFingerprints;
const forbidden = require('../scripts/lib/analysis-stop-control').withModelRequestsForbidden;

async function sample(t, { noFigures = false, sourceCandidate = false } = {}) {
    const imageInfos = noFigures && !sourceCandidate ? [] : [
        { url: 'https://arxiv.org/html/2609.12345v1/figure.png', caption: 'Official figure' }
    ];
    const f = await createReviewedReaderSample(t, { noFigures, imageInfos });
    assert.equal(f.paper.apiReaderFigures.length, noFigures ? 0 : 1);
    assert.equal(f.source.imageInfos.length, imageInfos.length);
    delete f.paper.analysisManifest.stages.apiReaderArticle.factReview;
    delete f.paper.analysisManifest.stages.apiReaderArticle.reviewFeedbackSha256;
    f.paper.analysisStageCheckpoints.scoringAudit = f.paper.analysis;
    if (noFigures) Object.assign(f.paper.analysisManifest.stages.apiReaderArticle,
        { imageEvidenceCount: 0, imageEvidenceSha256: deep.stableFingerprint([]) });
    delete f.paper.analysisManifest.stages.imageSupplement;
    const candidates = deep.selectImageCandidates(deep.normalizeImageInfos(f.source.imageInfos), 20);
    f.paper.analysisManifest.stages.imageDownload = { status: 'pending',
        reason: 'deferred_until_legacy_image_supplement', attempted: 0, downloaded: 0, outcomes: [],
        fingerprint: normal.buildImageDownloadFingerprint(candidates) };
    f.paper.paidResponseHistory = [{ stage: 'apiReaderArticle', attempts: 5, fullAttempts: 1, cost: 1.25 }];
    f.run = fn => forbidden(() => daily.withDailyFreshAnalysisContext(f.plan, () =>
        engine.withPaperAnalysisLock(f.paper, () => fresh.withFreshPaperContext(f.paper, () =>
            daily.withDailyFreshPaperSource(f.plan, f.paper, source => fn(f.paper, source))))));
    return f;
}
function withoutTail(paper) {
    const clone = structuredClone(paper);
    delete clone.analysisManifest.stages.imageDownload;
    delete clone.analysisManifest.stages.imageSupplement;
    delete clone.analysisManifest.updatedAt;
    return clone;
}

test('正常封存来源和已签Reader用相同正常指纹结束deferred图片，仅变两尾阶段且零模型', async t => {
    const f = await sample(t), before = withoutTail(f.paper);
    await f.run((paper, source) => {
        assert.equal(deep.finalizeDeferredDailyReaderImages(paper, source), true);
        const stages = paper.analysisManifest.stages;
        const candidates = deep.selectImageCandidates(deep.normalizeImageInfos(source.imageInfos), 20);
        const contract = deep.currentPromptTextContract('imageSupplement');
        assert.equal(stages.imageDownload.fingerprint, normal.buildImageDownloadFingerprint(candidates));
        assert.equal(stages.imageSupplement.fingerprint, deep.buildImageSupplementFingerprint(
            normal.buildImageSupplementBaseFingerprint(contract), candidates, [], paper.analysis));
        assert.equal(stages.imageSupplement.promptTextContract, contract);
        assert.equal(stages.imageDownload.status, 'skipped');
        assert.equal(stages.imageSupplement.status, 'skipped');
        assert.equal(stages.imageSupplement.officialFiguresSha256, deep.stableFingerprint(paper.apiReaderFigures));
        assert.equal(engine.hasValidIntegratedApiReaderRecords(paper), true);
        assert.deepEqual(withoutTail(paper), before);
        assert.equal(deep.finalizeDeferredDailyReaderImages(paper, source), false);
    });
});

test('无日更作用域不收尾，缺论文锁的当前日更拒绝且原状态不变', async t => {
    const f = await sample(t), before = structuredClone(f.paper);
    assert.equal(deep.finalizeDeferredDailyReaderImages(f.paper, f.source), false);
    await daily.withDailyFreshAnalysisContext(f.plan, () => fresh.withFreshPaperContext(f.paper, () => {
        assert.throws(() => deep.finalizeDeferredDailyReaderImages(f.paper, f.source));
    }));
    assert.deepEqual(f.paper, before);
});

test('封存零来源图/零候选/明确签名零像素的构造Reader按原正常空图绑定收尾', async t => {
    const f = await sample(t, { noFigures: true }), before = withoutTail(f.paper);
    await f.run((paper, source) => {
        assert.deepEqual(source.structuredArtifacts.figures, []);
        assert.deepEqual(source.imageInfos, []);
        assert.deepEqual(paper.apiReaderFigures, []);
        assert.equal(engine.hasValidIntegratedApiReaderRecords(paper), true);
        assert.equal(deep.finalizeDeferredDailyReaderImages(paper, source), true);
        assert.equal(paper.analysisManifest.stages.imageSupplement.officialFigureCount, 0);
        assert.equal(paper.analysisManifest.stages.imageSupplement.officialFiguresSha256, deep.stableFingerprint([]));
        assert.deepEqual(withoutTail(paper), before);
    });
});

for (const [name, alter] of Object.entries({
    '缺原像素数': p => { delete p.analysisManifest.stages.apiReaderArticle.imageEvidenceCount; },
    '缺原像素SHA': p => { delete p.analysisManifest.stages.apiReaderArticle.imageEvidenceSha256; },
    '错误空像素SHA': p => { p.analysisManifest.stages.apiReaderArticle.imageEvidenceSha256 = '0'.repeat(64); },
    '实际观察过像素': p => { p.analysisManifest.stages.apiReaderArticle.imageEvidenceCount = 1; },
    '曾排除来源像素': p => { p.analysisManifest.stages.apiReaderArticle.providerImageExclusionCount = 1; },
    '非空排除记录': p => { p.analysisManifest.stages.apiReaderArticle.providerImageExclusions = [{ ordinal: 1 }]; }
})) test(`零图分支拒${name}，缺失证明不等于实际零`, async t => {
    const f = await sample(t, { noFigures: true });
    await f.run((paper, source) => {
        alter(paper); const before = structuredClone(paper);
        assert.throws(() => deep.finalizeDeferredDailyReaderImages(paper, source));
        assert.deepEqual(paper, before);
    });
});

test('来源无正式figure但存在正常图片候选仍不能按零图收尾', async t => {
    const f = await sample(t, { noFigures: true, sourceCandidate: true });
    await f.run((paper, source) => {
        assert.deepEqual(source.structuredArtifacts.figures, []);
        assert.equal(deep.selectImageCandidates(deep.normalizeImageInfos(source.imageInfos), 20).length, 1);
        const before = structuredClone(paper);
        assert.throws(() => deep.finalizeDeferredDailyReaderImages(paper, source));
        assert.deepEqual(paper, before);
    });
});

for (const [name, alter] of Object.entries({
    'Reader正文损坏': p => { p.apiReaderArticle += '不属于已签稿'; },
    '官方图绑定损坏': p => { p.apiReaderFigures[0].caption += '篡改'; },
    '没有官方图': p => { p.apiReaderFigures = []; },
    '原请求计数非零': p => { p.analysisManifest.stages.imageDownload.attempted = 1; },
    '原下载非零': p => { p.analysisManifest.stages.imageDownload.downloaded = 1; },
    '原下载指纹不符': p => { p.analysisManifest.stages.imageDownload.fingerprint = '0'.repeat(64); },
    '资源绑定损坏': p => { p.apiReaderResources.identitySha256 = '0'.repeat(64); },
    '评分绑定损坏': p => { p.analysisManifest.stages.scoringAudit.outputAnalysisSha256 = '0'.repeat(64); },
    '评分原稿损坏': p => { p.analysisStageCheckpoints.scoringAudit += '伪造'; },
    '上游阶段变旧': p => { p.analysisManifest.stages.openSourceScan.fingerprint = '0'.repeat(64); },
    '已有插图阶段': p => { p.analysisManifest.stages.imageSupplement = { status: 'pending' }; }
})) test(`拒绝${name}，不补签或修改任何原记录`, async t => {
    const f = await sample(t);
    await f.run((paper, source) => {
        alter(paper); const before = structuredClone(paper);
        assert.throws(() => deep.finalizeDeferredDailyReaderImages(paper, source));
        assert.deepEqual(paper, before);
    });
});

test('不能借同正文替换来源图片元数据或四源身份', async t => {
    const f = await sample(t);
    await f.run((paper, source) => {
        const before = structuredClone(paper);
        for (const bad of [{ ...source, imageInfos: [] }, { ...source, text: source.text + 'changed' },
            { ...source, freshSourceDescriptor: { ...source.freshSourceDescriptor, sourceSha256: '0'.repeat(64) } }]) {
            assert.throws(() => deep.finalizeDeferredDailyReaderImages(paper, bad));
            assert.deepEqual(paper, before);
        }
    });
});

test('封存来源图元为空时按原pending的前供图候选同源收尾，篡改候选仍拒', async t => {
    const f = await createReviewedReaderSample(t, { noFigures: false, imageInfos: [] });
    assert.equal(f.paper.apiReaderFigures.length, 1);
    assert.deepEqual(f.source.imageInfos, []);
    delete f.paper.analysisManifest.stages.apiReaderArticle.factReview;
    delete f.paper.analysisManifest.stages.apiReaderArticle.reviewFeedbackSha256;
    f.paper.analysisStageCheckpoints.scoringAudit = f.paper.analysis;
    delete f.paper.analysisManifest.stages.imageSupplement;
    const preprovided = deep.normalizeImageInfos([{
        url: `https://arxiv.org/html/${f.id}v1/figure.png`,
        caption: 'Figure 1: An overview of the evidence model.'
    }]);
    f.paper.imageManifest = { candidates: preprovided };
    const pendingCandidates = deep.selectImageCandidates(deep.normalizeImageInfos(preprovided), 20);
    assert.equal(pendingCandidates.length, 1);
    f.paper.analysisManifest.stages.imageDownload = { status: 'pending',
        reason: 'deferred_until_legacy_image_supplement', attempted: 0, downloaded: 0, outcomes: [],
        fingerprint: normal.buildImageDownloadFingerprint(pendingCandidates) };
    f.run = fn => forbidden(() => daily.withDailyFreshAnalysisContext(f.plan, () =>
        engine.withPaperAnalysisLock(f.paper, () => fresh.withFreshPaperContext(f.paper, () =>
            daily.withDailyFreshPaperSource(f.plan, f.paper, source => fn(f.paper, source))))));
    await f.run((paper, source) => {
        assert.deepEqual(source.imageInfos, []);
        const tampered = structuredClone(paper);
        tampered.imageManifest.candidates[0].url = 'https://example.invalid/tampered.png';
        const beforeTampered = structuredClone(tampered);
        assert.throws(() => deep.finalizeDeferredDailyReaderImages(tampered, source));
        assert.deepEqual(tampered, beforeTampered);
        assert.equal(deep.finalizeDeferredDailyReaderImages(paper, source), true);
        assert.equal(paper.analysisManifest.stages.imageDownload.status, 'skipped');
        assert.equal(paper.analysisManifest.stages.imageSupplement.status, 'skipped');
        assert.equal(paper.analysisManifest.stages.imageSupplement.officialFigureCount, 1);
    });
});
