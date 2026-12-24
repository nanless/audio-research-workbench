'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const { factStatus } = require('../scripts/lib/publication-fact-status');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
        : value;
const stable = value => hash(JSON.stringify(canonical(value)));

function fixture(t, { coreStatus = 'not_needed', primaryStatus = 'complete', tamperProof = false,
    withdrawn = false, tagOnly = false, tagInput = 'c'.repeat(64), tagOutput = 'c'.repeat(64),
    tagStatus = 'not_needed', omitTagProof = false } = {}) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'publication-fact-status-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const runId = '22222222-2222-4222-8222-222222222222';
    const runDir = path.join(root, runId);
    const paperId = '2612.90001';
    const date = '2026-12-17';
    const sourceFiles = {
        'source.txt': hash('source text'), 'source.pdf': hash('source pdf'),
        'source-runtime.json': hash('source runtime'), 'source-manifest.json': hash('source manifest')
    };
    const analysis = '## 核心摘要\n\n修正后的正文。\n';
    const article = '### 正文\n\n修正后的读者文章。\n';
    const planSha = hash('plan');
    const feedback = {
        contract: 'daily-bound-fact-review-v1', paperId, batchDate: date, runId, sourceFiles,
        coreAnalysisSha256: hash(analysis), coreSummarySha256: hash('summary'),
        ...(tagOnly ? { coreFeedback: '', readerFeedback: '', tagFeedback: '按来源修正标签。',
            rejectedCoreClaims: [], rejectedReaderClaims: [], rejectedTagClaims: ['错误标签'] }
            : { primaryFeedback: '按来源修正主文原句。', coreFeedback: '按来源修正核心摘要原句。',
                readerFeedback: '', rejectedPrimaryClaims: ['错误主文原句'], rejectedCoreClaims: ['错误摘要原句'],
                rejectedReaderClaims: [] }),
        sourceQuotes: ['来源引文']
    };
    const feedbackSha256 = stable(feedback);
    const proof = { contract: 'daily-bound-fact-review-v1', paperId, runId, batchDate: date, sourceFiles,
        coreAnalysisSha256: feedback.coreAnalysisSha256, coreSummarySha256: feedback.coreSummarySha256,
        feedbackSha256 };
    const stageProof = field => {
        const value = structuredClone(proof);
        if (tamperProof && field === 'core') value.feedbackSha256 = 'f'.repeat(64);
        return value;
    };
    const paper = {
        arxivId: `${paperId}v1`, sourceSha256: sourceFiles['source.txt'],
        batchDate: date, freshRewriteProvenance: { runId, sourceManifestSha256: sourceFiles['source-manifest.json'] },
        analysis, apiReaderArticle: article, apiReaderPlanSha256: planSha,
        analysisManifest: { stages: tagOnly ? {
            tagSelection: { status: tagStatus, inputAnalysisSha256: tagInput, outputAnalysisSha256: tagOutput,
                ...(omitTagProof ? {} : { factReview: stageProof('tag') }) }
        } : {
            primaryAnalysis: { status: primaryStatus, factReview: stageProof('primary') },
            coreSummaryRepair: { status: coreStatus, factReview: stageProof('core') },
            scoringAudit: { status: 'complete', factReview: stageProof('scoring') },
            apiReaderArticle: { status: 'complete', factReview: stageProof('reader') }
        } }
    };
    fs.mkdirSync(path.join(runDir, 'fact-feedback'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runDir, 'fact-feedback', feedbackSha256 + '.json'),
        JSON.stringify(feedback), { mode: 0o600 });
    const directory = path.join(runDir, 'fact-dispositions', paperId);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const sourceDigest = stable(sourceFiles);
    const claims = ['claim'];
    const articleSha = hash(article.trim());
    const analysisSha = hash(analysis);
    const base = {
        contract: 'daily-fact-disposition-v1', paperId, runId, batchDate: date,
        feedbackSha256, sourceFiles, claims, parentArticleSha256: articleSha,
        articleSha256: articleSha, planSha256: planSha, analysisSha256: analysisSha
    };
    const firstBody = { ...base, kind: 'registered', generation: 1, previousSha256: null };
    const first = { ...firstBody, sha256: stable(firstBody) };
    const secondBody = withdrawn
        ? { ...base, kind: 'withdrawn', generation: 2, previousSha256: first.sha256,
            withdrawalRecordSha256: 'a'.repeat(64), withdrawalId: '22222222-2222-4222-8222-222222222222' }
        : { ...base, kind: 'verified', generation: 2, previousSha256: first.sha256 };
    const second = { ...secondBody, sha256: stable(secondBody) };
    fs.writeFileSync(path.join(directory, '00000001.json'), JSON.stringify(first) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(directory, '00000002.json'), JSON.stringify(second) + '\n', { mode: 0o600 });
    // 防止辅助摘要被误改：第一/第二记录必须保持相同来源摘要。
    assert.equal(stable(first.sourceFiles), sourceDigest);
    return { runDir, paper, date };
}

test('核心摘要阶段 not_needed 且阶段证明同反馈可登记 verified', t => {
    const f = fixture(t);
    assert.equal(factStatus(f.runDir, f.paper, f.date).status, 'verified');
});

test('核心摘要阶段 not_needed 的宽限不适用于其他阶段', t => {
    const f = fixture(t, { primaryStatus: 'not_needed' });
    assert.equal(factStatus(f.runDir, f.paper, f.date).reason, '缺少同稿阶段反馈证明');
});

test('tag-only真实模型局部修复后正文未变：仅同反馈证明且输入输出SHA相等登记verified', t => {
    const positive = fixture(t, { tagOnly: true });
    assert.equal(factStatus(positive.runDir, positive.paper, positive.date).status, 'verified');
    for (const [label, options, mutate] of [
        ['input≠output', { tagOnly: true, tagOutput: 'd'.repeat(64) }, p => p],
        ['status失败', { tagOnly: true, tagStatus: 'failed' }, p => p],
        ['缺少SHA', { tagOnly: true, tagInput: '' }, p => p],
        ['缺少factReview', { tagOnly: true, omitTagProof: true }, p => p],
        ['错误反馈证明', { tagOnly: true }, p => { p.analysisManifest.stages.tagSelection.factReview.feedbackSha256 = 'f'.repeat(64); }]
    ]) {
        const negative = fixture(t, options);
        mutate(negative.paper);
        assert.equal(factStatus(negative.runDir, negative.paper, negative.date).reason,
            '缺少同稿阶段反馈证明', label);
    }
});

test('核心摘要阶段证明被篡改仍拒绝', t => {
    const f = fixture(t, { tamperProof: true });
    assert.equal(factStatus(f.runDir, f.paper, f.date).reason, '缺少同稿阶段反馈证明');
});

test('官方撤回的未完成反馈解除阻塞但不冒充 verified', t => {
    const f = fixture(t, { withdrawn: true });
    const status = factStatus(f.runDir, f.paper, f.date);
    assert.equal(status.status, 'withdrawn');
    assert.equal(status.blocked, false);
    assert.equal(status.reason, undefined);
});

test('撤回后当前稿变化或仍有事实义务仍拒绝', t => {
    const f = fixture(t, { withdrawn: true });
    assert.equal(factStatus(f.runDir, { ...f.paper, analysis: f.paper.analysis + 'x' }, f.date).reason,
        '处置与当前正式稿不同');
    assert.equal(factStatus(f.runDir, { ...f.paper, analysisFactReviewObligation: { feedbackSha256: 'f'.repeat(64) } },
        f.date).reason, '正式稿仍有事实待办');
});

test('图片排除v3视图按原Reader哈希核验事实处置，伪造来源哈希仍拒', t => {
    const f = fixture(t);
    const view = { version: 3, sourceApiReaderArticleSha256: hash(f.paper.apiReaderArticle.trim()),
        sourceApiReaderPlanSha256: f.paper.apiReaderPlanSha256 };
    const excluded = { ...f.paper, apiReaderArticle: f.paper.apiReaderArticle + '\n派生不含图块',
        apiReaderArticleSha256: 'a'.repeat(64), apiReaderPlanSha256: 'b'.repeat(64),
        publishImageExclusionView: view };
    assert.equal(factStatus(f.runDir, excluded, f.date).status, 'verified');
    assert.equal(factStatus(f.runDir, { ...excluded,
        publishImageExclusionView: { ...view, sourceApiReaderArticleSha256: '0'.repeat(64) } },
        f.date).reason, '处置与当前正式稿不同');
    assert.equal(factStatus(f.runDir, { ...excluded,
        publishImageExclusionView: { ...view, version: 2 } }, f.date).reason, '处置与当前正式稿不同');
});
