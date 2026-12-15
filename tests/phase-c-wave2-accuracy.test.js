'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const resourceClaims = require('../scripts/lib/reader-resource-claims.js');
const publicProbe = require('../scripts/lib/public-resource-probe.js');
const tableExtrema = require('../scripts/lib/table-extrema-verifier.js');
const evidenceBinding = require('../scripts/lib/reader-source-evidence-binding.js');
const analysisContract = require('../scripts/analysis-contract.js');
const crossStage = require('../scripts/lib/cross-stage-consistency.js');
const readerContract = require('../scripts/lib/reader-contract.js');
const readerRepair = require('../scripts/lib/reader-repair.js');
const editorialQuality = require('../scripts/editorial-quality.js');
const proseNorm = require('../scripts/lib/reader-prose-normalization.js');
const readerFormat = require('../scripts/lib/reader-record-format.js');
const readerIdentityFormat = require('../scripts/lib/reader-identity-format.js');
const coreSummaryFormat = require('../scripts/lib/core-summary-format.js');

const sha = value => crypto.createHash('sha256').update(String(value || '')).digest('hex');

function stableFingerprint(value) {
    const normalize = item => {
        if (Array.isArray(item)) return item.map(normalize);
        if (!item || typeof item !== 'object') return item;
        return Object.fromEntries(Object.keys(item).sort().map(key => [key, normalize(item[key])]));
    };
    return sha(JSON.stringify(normalize(value)));
}

function buildResourceIdentity(sourceText, resources) {
    const body = {
        ...readerIdentityFormat.header('resources'),
        sourceTextSha256: sha(sourceText),
        resources: resources.map(r => ({
            type: r.type,
            origin: r.origin || 'paper_source',
            sourceQuote: r.sourceQuote,
            sourceQuoteSha256: sha(r.sourceQuote),
            originalUrl: r.originalUrl,
            finalUrl: r.finalUrl || r.originalUrl,
            redirects: r.redirects || [],
            status: r.status !== undefined ? r.status : (r.availability === 'available' ? 200 : r.availability === 'unavailable' ? 404 : null),
            availability: r.availability,
            retryable: r.availability === 'temporarily_unreachable',
            ...(r.sourceUrlToken ? { sourceUrlToken: r.sourceUrlToken } : {})
        }))
    };
    return { ...body, identitySha256: stableFingerprint(body) };
}

// ═══════════════════════════════════════════════════════
// W2-1: reader-resource-claims.js & public-resource-probe.js
// ═══════════════════════════════════════════════════════

test('W2-1: catches 可达 on unavailable third_party and typed resources anchored by URL or distinctive repo/domain', () => {
    const sourceText = [
        'We evaluate on ParsVoice corpus referenced at https://github.com/persiannlp/ParsVoice.',
        'Project mirror hosted at https://parsvoice-corpus.org/download.',
        'Our audio demo is available at https://authorlab.github.io/VoiceBenchDemo.'
    ].join('\n');
    const identity = buildResourceIdentity(sourceText, [
        {
            type: 'third_party',
            sourceQuote: 'We evaluate on ParsVoice corpus referenced at https://github.com/persiannlp/ParsVoice.',
            originalUrl: 'https://github.com/persiannlp/ParsVoice',
            availability: 'unavailable',
            status: 404
        },
        {
            type: 'third_party',
            sourceQuote: 'Project mirror hosted at https://parsvoice-corpus.org/download.',
            originalUrl: 'https://parsvoice-corpus.org/download',
            availability: 'temporarily_unreachable',
            status: null
        },
        {
            type: 'demo',
            sourceQuote: 'Our audio demo is available at https://authorlab.github.io/VoiceBenchDemo.',
            originalUrl: 'https://authorlab.github.io/VoiceBenchDemo',
            availability: 'available',
            status: 200
        }
    ]);

    // Positive 1: EMNLP 48 / ParsVoice exact URL described as "当前可达"
    const exactUrlIssues = resourceClaims.readerResourceClaimIssues({
        sections: [{ kind: 'reproduction', body: '论文引用的 https://github.com/persiannlp/ParsVoice 链接当前可达。' }]
    }, identity, sourceText);
    assert.ok(exactUrlIssues.length >= 1, 'must flag unavailable third_party exact URL claimed 当前可达');
    assert.equal(exactUrlIssues[0].code, 'reader_resource_availability_claim');
    // Clean feedback message must NOT contain internal jargon that causes workflow_leakage ping-pong
    assert.doesNotMatch(exactUrlIssues[0].message, /资源身份记录|已核验资源契约|available 状态/);

    // Positive 2: distinctive repo name ParsVoice described as "当前可达" without repeating full URL
    const repoNameIssues = resourceClaims.readerResourceClaimIssues({
        sections: [{ kind: 'reproduction', body: '语料仓库 ParsVoice 当前可达，读者可直接下载。' }]
    }, identity, sourceText);
    assert.ok(repoNameIssues.length >= 1, 'must flag unavailable third_party distinctive repo name claimed 当前可达');

    // Positive 3: distinctive custom domain parsvoice-corpus.org described as "可访问"
    const domainIssues = resourceClaims.readerResourceClaimIssues({
        sections: [{ kind: 'reproduction', body: '镜像站点 parsvoice-corpus.org 目前可访问。' }]
    }, identity, sourceText);
    assert.ok(domainIssues.length >= 1, 'must flag temporarily_unreachable custom domain claimed 可访问');

    // Negative 1: accurately reporting unavailable / unverified status must pass
    const qualifiedIssues = resourceClaims.readerResourceClaimIssues({
        sections: [{
            kind: 'reproduction',
            body: '论文提到 https://github.com/persiannlp/ParsVoice，但该链接当前不可达；parsvoice-corpus.org 暂未能确认可达。演示页面 https://authorlab.github.io/VoiceBenchDemo 当前可达。'
        }]
    }, identity, sourceText);
    assert.deepEqual(qualifiedIssues, []);

    // Negative 2: mentioning ParsVoice as a benchmark without claiming reachability must pass
    const benchmarkMentionIssues = resourceClaims.readerResourceClaimIssues({
        sections: [{
            kind: 'result',
            body: '实验在 ParsVoice 语料上测试了说话人识别准确率，并报告了基线对比。'
        }]
    }, identity, sourceText);
    assert.deepEqual(benchmarkMentionIssues, []);

    // Verify clean anti-leakage guidance injected into buildRepairContext for resource claim issues
    const draft = {
        readerTitle: '测试标题用于资源修复上下文检验',
        oneSentenceThesis: '测试一句总结用于验证资源声明修复上下文不会注入内部流程术语。',
        sections: [{ kind: 'reproduction', heading: '复现细节与资源情况', body: '本文代码当前可达。' }],
        conceptBridges: [],
        figurePlacements: [],
        tableBindings: [],
        formulaBindings: []
    };
    const repairCtx = readerRepair.buildRepairContext(draft, exactUrlIssues, '', sourceText);
    assert.match(repairCtx.targetGuidance, /尚无法确认|当前无法访问/);
    assert.match(repairCtx.targetGuidance, /严禁在正文中复述/);
});

test('W2-1: verifyApiReaderResourceUrl retries transient failures with backoff, sends Accept, falls back HEAD->GET, and classifies anti-bot 403', async () => {
    // 1. 2 jittered backoff retries on transient failures (network error -> 503 -> 200)
    let attempts = 0;
    const sleeps = [];
    const seenHeaders = [];
    const recovered = await publicProbe.verifyApiReaderResourceUrl('https://github.com/example/flaky-repo', {
        validateUrlImpl: async raw => new URL(raw),
        sleepImpl: async ms => { sleeps.push(ms); },
        randomImpl: () => 0.5,
        retryBaseDelayMs: 100,
        requestImpl: async (_url, opts) => {
            attempts += 1;
            seenHeaders.push(opts.headers);
            if (attempts === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
            if (attempts === 2) return { status: 503, headers: { get: () => null } };
            return { status: 200, headers: { get: () => null } };
        }
    });
    assert.equal(recovered.availability, 'available');
    assert.equal(recovered.status, 200);
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [100, 200]);
    assert.match(seenHeaders[0].Accept, /text\/html/);
    assert.match(seenHeaders[0].Accept, /application\/json/);

    // 2. HEAD -> GET fallback on 405, 403, and 501
    for (const headStatus of [405, 403, 501]) {
        const methods = [];
        const res = await publicProbe.verifyApiReaderResourceUrl('https://example.org/resource', {
            method: 'HEAD',
            validateUrlImpl: async raw => new URL(raw),
            sleepImpl: async () => {},
            requestImpl: async (_url, opts) => {
                methods.push(opts.method);
                if (opts.method === 'HEAD') return { status: headStatus, headers: { get: () => null } };
                return { status: 200, headers: { get: () => null } };
            }
        });
        assert.equal(res.availability, 'available', `HEAD ${headStatus} must fall back to GET 200`);
        assert.deepEqual(methods, ['HEAD', 'GET']);
    }

    // 3. Anti-bot 403 (Cloudflare / WAF / HTML wall) -> temporarily_unreachable (status: null, retryable: true, failureCode)
    for (const headerMap of [
        { 'cf-mitigated': 'challenge', server: 'cloudflare' },
        { 'x-amzn-waf-action': 'BLOCK' },
        { 'content-type': 'text/html; charset=utf-8' }
    ]) {
        let count = 0;
        const res = await publicProbe.verifyApiReaderResourceUrl('https://protected.example.org/repo', {
            validateUrlImpl: async raw => new URL(raw),
            sleepImpl: async () => {},
            requestImpl: async () => {
                count += 1;
                return {
                    status: 403,
                    headers: { get: name => headerMap[name.toLowerCase()] || null }
                };
            }
        });
        assert.equal(res.availability, 'temporarily_unreachable');
        assert.equal(res.retryable, true);
        assert.equal(res.status, null);
        assert.equal(res.failureCode, 'RESOURCE_ANTI_BOT_403');
        assert.equal(count, 3, 'anti-bot 403 should retry 2 times before returning temporarily_unreachable');
    }

    // 4. Genuine auth-gated JSON 403 (www-authenticate + application/json) remains permanent unavailable
    const authForbidden = await publicProbe.verifyApiReaderResourceUrl('https://api.example.org/private', {
        validateUrlImpl: async raw => new URL(raw),
        sleepImpl: async () => {},
        requestImpl: async () => ({
            status: 403,
            headers: {
                get: name => ({
                    'www-authenticate': 'Bearer realm="private"',
                    'content-type': 'application/json'
                })[name.toLowerCase()] || null
            }
        })
    });
    assert.equal(authForbidden.availability, 'unavailable');
    assert.equal(authForbidden.status, 403);
    assert.equal(authForbidden.retryable, false);
});

// ═══════════════════════════════════════════════════════
// W2-3: table-extrema-verifier.js
// ═══════════════════════════════════════════════════════

test('比较同一指标在不同参数下的结果时，匹配指标值并在新分句中更新主语', () => {
    const line = 'VQ 上 s 为 2.0 的 3.354 略高于 s 为 1.5 的 3.332，'
        + 'AQ 上 s 为 2.0 的 5.353 略低于 s 为 1.5 的 5.376，'
        + 'JavisScore 上 s 为 2.0 的 0.229 亦低于 s 为 1.5 的 0.232。';
    const pairs = text => tableExtrema.findPairwiseComparisonIssues(text)
        .map(issue => [issue.claimedLeft, issue.claimedRight]);
    assert.deepEqual(pairs(line), []);
    assert.deepEqual(pairs(line.replace('略高于', '略低于')), [['3.354', '3.332']]);
    assert.deepEqual(pairs(line.replace('略低于', '略高于')), [['5.353', '5.376']]);
    assert.deepEqual(pairs(line.replace('亦低于', '亦高于')), [['0.229', '0.232']]);
    assert.deepEqual(pairs('延迟 120 ms 低于 k=4 的 0.085 s。'), [['120 ms', '0.085 s']]);
    assert.deepEqual(pairs('延迟 85 ms 低于 k=4 的 0.12 s。'), []);
    assert.deepEqual(pairs('结果 3.2 低于 s 为 1.5。'), [['3.2', '1.5']]);
    assert.deepEqual(pairs('结果 3.2 低于 s 为 1.5 的 2 个模型。'), []);
    assert.deepEqual(pairs('结果 3.2 低于 s 为 1.5 的 4.5，也低于基线的 3.1。'), [['3.2', '3.1']]);
});

test('W2-3: pairwise scalar & parallel-vector comparator catches EMNLP 665 60.0 < 60.7 with zero FP on deltas', () => {
    // Positive 1: EMNLP 665 scalar contradiction (60.0 < 60.7 written as 略高于)
    const emnlp665 = tableExtrema.findPairwiseComparisonIssues(
        '在对话评测中，Ours（60.0%）略高于 Baseline（60.7%）。'
    );
    assert.equal(emnlp665.length, 1);
    assert.equal(emnlp665[0].code, 'table_pairwise_comparison_contradiction');
    assert.equal(emnlp665[0].claimedLeft, '60.0%');
    assert.equal(emnlp665[0].claimedRight, '60.7%');

    // Positive 2: copula/possessive scalar & reversed lower check
    const copula = tableExtrema.findPairwiseComparisonIssues(
        'Ours 的 F1 为 60.0，略高于基线的 60.7。推理延迟 120 ms 低于基线的 85 ms。'
    );
    assert.equal(copula.length, 2);

    // Positive 3: equal-length parallel vector comparator
    const vecBad = tableExtrema.findPairwiseComparisonIssues(
        '方法 A（60.0 / 72.1 / 81.3）均高于方法 B（60.7 / 70.5 / 80.1）。'
    );
    assert.equal(vecBad.length, 1);
    assert.equal(vecBad[0].vectorIndex, 0);

    // Negative 1: valid scalar, valid vector, valid delta ("高于基线 3.4 个百分点"), and negated comparison
    const safeCases = [
        '在对话评测中，Ours（60.7%）略高于 Baseline（60.0%）。',
        'Ours 达到 85.2%，高于基线 3.4 个百分点，且超过基线 5%。',
        '方法 A（65.0 / 72.1 / 81.3）均高于方法 B（60.7 / 70.5 / 80.1）。',
        'Ours（60.0%）并非高于 Baseline（60.7%）。',
        '延迟 85 ms 低于基线的 0.12 s。'
    ];
    for (const sent of safeCases) {
        assert.deepEqual(tableExtrema.findPairwiseComparisonIssues(sent), [], `unexpected FP: ${sent}`);
    }
});

test('W2-3: universal-column superiority verifier respects column polarity and scopes 除...外 strictly', () => {
    const eccvTable = [
        '| Method | FAD ↓ | FVD ↓ | CLAP ↑ | DeSync ↓ | IB ↑ |',
        '| --- | ---: | ---: | ---: | ---: | ---: |',
        '| BaseA | 1.80 | 118.5 | 0.41 | 0.55 | 0.31 |',
        '| BaseB | 1.65 | 130.2 | 0.44 | 0.49 | 0.33 |',
        '| Ours | 1.20 | 142.3 | 0.48 | 0.42 | 0.37 |'
    ].join('\n');

    // Positive 1: universal claim across all 5 metrics fails because FVD ↓ (142.3) trails BaseA (118.5)
    const universalBad = tableExtrema.findTableExtremaIssues(
        `### 主实验结果\n\n${eccvTable}\n\nOurs 在全部 5 项指标上均排名第一。`
    );
    assert.equal(universalBad.length, 1);
    assert.equal(universalBad[0].code, 'table_universal_superiority_contradiction');
    assert.equal(universalBad[0].columnHeader, 'FVD ↓');
    assert.equal(universalBad[0].claimedValue, 142.3);
    assert.equal(universalBad[0].bestValue, 118.5);

    // Negative 1: scoped exception "除 FVD 外" passes when FVD is the ONLY trailing metric
    const scopedPass = tableExtrema.findTableExtremaIssues(
        `### 主实验结果\n\n${eccvTable}\n\n除 FVD 外，Ours 在其余全部指标上均领先基线。`
    );
    assert.deepEqual(scopedPass, []);

    // Positive 2: scoped exception "除 FAD 外" MUST STILL CATCH trailing FVD!
    const scopedStillBad = tableExtrema.findTableExtremaIssues(
        `### 主实验结果\n\n${eccvTable}\n\n除 FAD 外，Ours 在其余全部指标上均领先基线。`
    );
    assert.equal(scopedStillBad.length, 1);
    assert.equal(scopedStillBad[0].columnHeader, 'FVD ↓');
});

// ═══════════════════════════════════════════════════════
// W2-4: reader-source-evidence-binding.js & analysis-contract.js
// ═══════════════════════════════════════════════════════

test('W2-4: detects EMNLP 1287 adjacent-table digit glue and ungrounded prose decimals while sparing deltas', () => {
    const article = [
        '### 主实验结果',
        '',
        '| Model | Overlap ↑ | WER ↓ |',
        '| --- | ---: | ---: |',
        '| Base | 0.1420 | 12.4% |',
        '| Ours | 0.1764 | 9.2% |',
        '',
        '实验表明 Ours 在 0.17644 元组重叠指标上显著领先基线，并在隐藏测试集达到 73.84%，相对提升 3.2 个百分点。'
    ].join('\n');
    const sourceText = 'Table 1 reports 4-gram overlap of 0.1764 for Ours vs 0.1420 for Base, and WER 9.2% vs 12.4%.';

    const glueIssues = evidenceBinding.findReaderProseDigitGlueIssues(article, { sourceText });
    assert.equal(glueIssues.length, 1);
    assert.equal(glueIssues[0].code, 'reader_prose_digit_glue');
    assert.equal(glueIssues[0].token, '0.17644');
    assert.equal(glueIssues[0].expectedTableValue, '0.1764');
    assert.equal(glueIssues[0].gluedDigit, '4');

    const groundingIssues = evidenceBinding.findReaderProseNumericGroundingIssues(article, sourceText);
    const codes = new Set(groundingIssues.map(i => i.code));
    assert.ok(codes.has('reader_prose_digit_glue'));
    assert.ok(codes.has('reader_prose_ungrounded_number'));
    // Must flag 73.84% (fabricated) and NOT flag 3.2 (delta "提升 3.2 个百分点")
    const ungroundedTokens = groundingIssues.filter(i => i.code === 'reader_prose_ungrounded_number').map(i => i.token);
    assert.deepEqual(ungroundedTokens, ['73.84%']);

    // Clean prose with proper separation "0.1764（4 元组重叠）" passes with zero issues
    const cleanArticle = article
        .replace('0.17644 元组重叠', '0.1764（4 元组重叠）')
        .replace('达到 73.84%', '将 WER 降至 9.2%');
    assert.deepEqual(evidenceBinding.findReaderProseDigitGlueIssues(cleanArticle, { sourceText }), []);
    assert.deepEqual(evidenceBinding.findReaderProseNumericGroundingIssues(cleanArticle, sourceText), []);
});

test('W2-4: analysis-contract enforces +-40-char time-unit proximity grounding and recognizes statistical/audio metrics', () => {
    const groundedCheck = analysisContract.validateCoreSummarySemanticContract.validateCoreSummarySourceGroundedClaims;

    // Positive 1: fabricated time units on real source numbers (2612.02041 / 03887 pattern)
    const srcNoTime = 'Our transformer has 15 layers and achieves a CER of 0.22 on the test split.';
    assert.match(
        String(groundedCheck('模型仅需 15 min 即可完成全量训练。', srcNoTime)),
        /±40 字符邻域内无依据/
    );
    assert.match(
        String(groundedCheck('单句推理耗时 0.22 s。', srcNoTime)),
        /±40 字符邻域内无依据/
    );
    assert.match(
        String(groundedCheck('音频训练总时长为 15 分钟。', srcNoTime)),
        /±40 字符邻域内无依据/
    );

    // Negative 1: genuinely time-grounded numbers & table headers & decades pass cleanly
    const srcWithTime = 'Training converges in 15 minutes with latency 0.22 seconds on 2 hours of audio. Table 2 Latency (ms): Ours 18.4. Data spans the 2020s.';
    assert.equal(
        groundedCheck('训练耗时 15 min（15 分钟），延迟 0.22 s（0.22 秒），语料 2 h（2 小时），表 2 延迟 18.4 ms，覆盖 2020s 录音。', srcWithTime),
        null
    );

    // Metric vocabulary recognition: Cohen's κ/kappa, Spearman ρ/rho, Pearson r, ICC, EER, MOS/SMOS
    const summaryCases = [
        '在临床评测集上，本文方法将 Cohen\'s κ 从基线的 0.62 提升至 0.81。',
        '在主观听测基准上，Spearman ρ 从基线的 0.71 提升至 0.88。',
        '在跨语种验证集上，Pearson r 达到 0.91，高于基线的 0.78。',
        '在多评分者一致性基准上，ICC(2,1) 从基线的 0.68 提升至 0.86。',
        '在声纹验证测试集上，等错误率 EER 从基线的 4.2% 降至 2.1%。',
        '在语音合成基准上，SMOS 达到 4.15，高于基线的 3.72。'
    ];
    for (const sentence of summaryCases) {
        const res = analysisContract.validateCoreSummarySemanticContract(
            `## 核心摘要\n${sentence}`,
            { sourceText: '', summaryHeader: null }
        );
        const msg = String(res || '');
        const missingMetric = msg.includes('缺少：指标名称') || msg.includes('缺少完整关键定量结果');
        assert.equal(missingMetric, false, `must recognize metric in: ${sentence} -> ${msg}`);
    }
});

// ═══════════════════════════════════════════════════════
// W2-5: cross-stage-consistency.js (4 new post-Reader checks)
// ═══════════════════════════════════════════════════════

test('W2-5: cross-stage-consistency catches cross-artifact extrema, open-source 0.0 vs HTTP 200, missing embedded figure, and URL reachability/typo drift', () => {
    const analysis = [
        '## 机器摘要',
        'rubric_version: type-aware-v2',
        'open_source: 0.0',
        'has_code: 是',
        'has_model: 否',
        'has_dataset: 否',
        '',
        '## 核心摘要',
        '**关键实验与核心代价：** 见下文图 7 所示，Ours 在全部 5 项指标上均排名第一。',
        '',
        '## 评分理由',
        '- 实验充分性：Ours 在全部 5 项指标上均领先基线。',
        '',
        '## 开源详情',
        '- 代码：https://github.com/Dextergal4/AudioModel',
        '- 论文中引用的开源项目：https://github.com/persiannlp/ParsVoice（当前不可用，HTTP 404）',
        '- 资源可达性验证：code=available(HTTP 200); third_party=unavailable(HTTP 404)'
    ].join('\n');

    const apiReaderArticle = [
        '### 主实验结果',
        '',
        '| Method | FAD ↓ | FVD ↓ | CLAP ↑ | DeSync ↓ | IB ↑ |',
        '| --- | ---: | ---: | ---: | ---: | ---: |',
        '| BaseA | 1.80 | 118.5 | 0.41 | 0.55 | 0.31 |',
        '| Ours | 1.20 | 142.3 | 0.48 | 0.42 | 0.37 |',
        '',
        '*论文图 1：系统架构。*',
        '',
        '作者代码位于 https://github.com/Dexterga14/AudioModel，语料链接 https://github.com/persiannlp/ParsVoice 当前可达。'
    ].join('\n');

    const apiReaderPlan = {
        sections: [{ kind: 'result', heading: '主实验结果', body: '...' }],
        figurePlacements: [{ figureOrdinal: 1, marker: '[[FIGURE_1]]' }],
        implementationSpecs: {
            openSourceArtifacts: '作者已公开代码仓库 https://github.com/Dextergal4/AudioModel。'
        }
    };

    const scoringAudit = {
        dimensions: {
            openSource: { score: 0.0, reason: '未发现可用开源资源。' }
        },
        highlights: ['Ours 在全部 5 项指标上均排名第一。']
    };

    const apiReaderResources = {
        resources: [
            { type: 'code', originalUrl: 'https://github.com/Dextergal4/AudioModel', availability: 'available', status: 200 },
            { type: 'third_party', originalUrl: 'https://github.com/persiannlp/ParsVoice', availability: 'unavailable', status: 404 }
        ]
    };

    const issues = crossStage.checkCrossStageConsistency({
        analysis,
        apiReaderArticle,
        apiReaderPlan,
        scoringAudit,
        apiReaderResources
    });
    const codes = new Set(issues.map(i => i.code));
    assert.ok(codes.has('cross_stage_extrema_contradiction'), `missing extrema check: ${JSON.stringify(issues)}`);
    assert.ok(codes.has('cross_stage_opensource_score_conflict'), `missing open-source 0.0 check: ${JSON.stringify(issues)}`);
    assert.ok(codes.has('cross_stage_missing_embedded_figure'), `missing embedded figure check: ${JSON.stringify(issues)}`);
    assert.ok(codes.has('cross_stage_url_reachability_contradiction'), `missing URL reachability check: ${JSON.stringify(issues)}`);
    assert.ok(codes.has('cross_stage_url_typo_drift'), `missing URL typo drift check: ${JSON.stringify(issues)}`);

    // Clean consistent case (including sibling repos model-v1 & model-v2, figure 1 embedded, open_source 7.0,除 FVD 外) -> 0 issues!
    const cleanAnalysis = [
        '## 机器摘要',
        'open_source: 7.0',
        'has_code: 是',
        'has_model: 否',
        'has_dataset: 否',
        '',
        '## 核心摘要',
        '**关键实验与核心代价：** 如图 1 所示，除 FVD 外，Ours 在其余全部指标上均领先基线。原论文图 7（未嵌入）给出更多消融。',
        '',
        '## 开源详情',
        '- 代码：https://github.com/Dextergal4/AudioModel-v1',
        '- 论文中引用的开源项目：https://github.com/Dextergal4/AudioModel-v2',
        '- 资源可达性验证：code=available(HTTP 200)'
    ].join('\n');
    const cleanArticle = apiReaderArticle
        .replace('https://github.com/Dexterga14/AudioModel', 'https://github.com/Dextergal4/AudioModel-v1')
        .replace('https://github.com/persiannlp/ParsVoice 当前可达', 'https://github.com/Dextergal4/AudioModel-v2 作为对比仓库');
    const cleanPlan = {
        sections: [{ kind: 'result', heading: '主实验结果', body: '...' }],
        figurePlacements: [{ figureOrdinal: 1, marker: '[[FIGURE_1]]' }],
        implementationSpecs: {
            openSourceArtifacts: '作者已公开代码仓库 https://github.com/Dextergal4/AudioModel-v1。'
        }
    };
    const cleanIssues = crossStage.checkCrossStageConsistency({
        analysis: cleanAnalysis,
        apiReaderArticle: cleanArticle,
        apiReaderPlan: cleanPlan,
        scoringAudit: { dimensions: { openSource: { score: 7.0, reason: '已开源代码。' } } },
        apiReaderResources: {
            resources: [
                { type: 'code', originalUrl: 'https://github.com/Dextergal4/AudioModel-v1', availability: 'available', status: 200 },
                { type: 'third_party', originalUrl: 'https://github.com/Dextergal4/AudioModel-v2', availability: 'available', status: 200 }
            ]
        }
    });
    assert.deepEqual(cleanIssues, []);
});

// ═══════════════════════════════════════════════════════
// Item 6: reader-contract.js Reference-tail stripping
// ═══════════════════════════════════════════════════════

test('Item 6: reader-contract strips References/Bibliography/参考文献 tail when selecting length tier while preserving legacy cold-replay', () => {
    const body = 'This is substantive audio methodology and experiment text. '.repeat(520); // ~30,160 chars
    const refs = '\n\nReferences\n' + '[1] Author et al. Conference Proceedings on Audio Modeling, 2025.\n'.repeat(350); // ~22,750 chars
    const combined = body + refs; // ~52,910 chars (>45,000 raw, but ~30,160 body -> compact tier!)

    assert.ok(combined.length > 45000);
    const stripped = readerContract.stripSourceReferencesTail(combined);
    assert.ok(stripped.length < 32000 && stripped.length > 29000);

    const v5Req = readerContract.readerRequirements({
        editorialProfile: readerFormat.STRUCTURED_EDITORIAL,
        sourceText: combined,
        sourceTextChars: combined.length
    });
    assert.equal(v5Req.minimumChineseChars, 3800);
    assert.equal(v5Req.minimumProseChineseChars, 3400);

    // Chinese 参考文献 + Appendix after References: strips References block while keeping Appendix!
    const shortBody = '本文提出端到端语音建模方法并在公开测试集开展系统实验。'.repeat(500); // ~13,000 chars
    const zhRefs = '\n\n参考文献\n' + '[1] 张三等，语音研究进展，2025。\n'.repeat(600);
    const appendix = '\n\n附录 A\n' + '详细超参数设置与额外消融实验记录。'.repeat(120);
    const withAppendix = shortBody + zhRefs + appendix;
    const strippedAppendix = readerContract.stripSourceReferencesTail(withAppendix);
    assert.ok(strippedAppendix.includes('附录 A'), 'Appendix after References must be retained');
    assert.ok(!strippedAppendix.includes('张三等'), 'References block must be stripped');
    const v5ShortReq = readerContract.readerRequirements({
        editorialProfile: readerFormat.STRUCTURED_EDITORIAL,
        sourceText: withAppendix
    });
    assert.equal(v5ShortReq.minimumChineseChars, 3200);

    // Legacy COHESIVE_EDITORIAL & LEGACY_INTEGRATED remain completely unchanged (5000 floor)
    const v4Req = readerContract.readerRequirements({
        editorialProfile: readerFormat.COHESIVE_EDITORIAL,
        sourceText: combined
    });
    assert.equal(v4Req.minimumChineseChars, 5000);
    const legacyReq = readerContract.readerRequirements({
        editorialProfile: readerFormat.LEGACY_INTEGRATED,
        sourceText: combined
    });
    assert.equal(legacyReq.minimumChineseChars, 5000);
});

// ═══════════════════════════════════════════════════════
// Item 7: reader-repair.js schemaFingerprint live injection & field diagnostics
// ═══════════════════════════════════════════════════════

test('Item 7: reader-repair canonically injects live schemaFingerprint when draftSha256 and all oldSha256 match 100%, and emits field-level diagnostics on mismatch', () => {
    const draft = {
        readerTitle: '原始标题',
        oneSentenceThesis: '原始一句话总结，满足字符长度要求用于补丁测试。',
        sections: [{ kind: 'problem', heading: '问题定义', body: '旧正文内容。' }],
        conceptBridges: [],
        figurePlacements: [],
        tableBindings: [],
        formulaBindings: []
    };
    const draftSha = readerRepair.hashDraft(draft);
    const oldBodySha = readerRepair.hashDraft(draft.sections[0].body);
    const currentHeader = readerRepair.currentNodePatchHeader();

    // Positive 1: typo'd schemaFingerprint (even arbitrary wrong hex) repaired when currentDraft + all oldSha256 match 100%
    const typoPatch = {
        contract: currentHeader.contract,
        schemaFingerprint: 'deadbeef'.repeat(8),
        draftSha256: draftSha,
        replacements: [{ path: '/sections/0/body', oldSha256: oldBodySha, value: '修复后的新正文内容。' }]
    };
    const res1 = readerRepair.normalizeLiveModelNodePatchHeader(typoPatch, draftSha, draft);
    assert.equal(res1.typoFixed, true);
    assert.equal(res1.patch.schemaFingerprint, currentHeader.schemaFingerprint);
    assert.deepEqual(res1.diagnostics, []);

    // Positive 2: omitted schemaFingerprint deterministically injected when draftSha256 + all oldSha256 match 100%
    const omittedFpPatch = {
        contract: currentHeader.contract,
        draftSha256: draftSha,
        replacements: [{ path: '/sections/0/body', oldSha256: oldBodySha, value: '修复后的新正文内容。' }]
    };
    const res2 = readerRepair.normalizeLiveModelNodePatchHeader(omittedFpPatch, draftSha, draft);
    assert.equal(res2.typoFixed, true);
    assert.equal(res2.injected, true);
    assert.equal(res2.patch.schemaFingerprint, currentHeader.schemaFingerprint);

    // Positive 3: applyReaderPatch with canonicalizeLiveSchemaFingerprint applies cleanly
    const updated = readerRepair.applyReaderPatch(draft, typoPatch, ['/sections/0/body'], {
        canonicalizeLiveSchemaFingerprint: true
    });
    assert.equal(updated.sections[0].body, '修复后的新正文内容。');

    // Negative 1: stale oldSha256 MUST NOT inject schemaFingerprint and returns actionable field-level diagnostics
    const staleNodePatch = {
        contract: currentHeader.contract,
        schemaFingerprint: 'deadbeef'.repeat(8),
        draftSha256: draftSha,
        replacements: [{ path: '/sections/0/body', oldSha256: '0'.repeat(64), value: '不应接受' }]
    };
    const resBad = readerRepair.normalizeLiveModelNodePatchHeader(staleNodePatch, draftSha, draft);
    assert.equal(resBad.typoFixed, false);
    assert.ok(resBad.diagnostics.some(d => d.includes('stale oldSha256') && d.includes('/sections/0/body')));

    // Negative 2: applyReaderPatch error emits precise actionable field-level diagnostics
    assert.throws(
        () => readerRepair.applyReaderPatch(draft, {
            contract: currentHeader.contract,
            schemaFingerprint: '0'.repeat(64),
            draftSha256: '1'.repeat(64),
            replacements: []
        }, ['/sections/0/body']),
        err => /invalid shape or stale draft SHA/.test(err.message)
            && /schemaFingerprint/.test(err.message)
            && /stale draftSha256/.test(err.message)
            && /replacements count 0/.test(err.message)
    );
});

// ═══════════════════════════════════════════════════════
// Item 8: Clause-local comparison_unit_missing & naturalCount & opt-in small Chinese numeral normalization
// ═══════════════════════════════════════════════════════

test('Item 8: editorial-quality binds comparison_unit_missing to nearest clause-local predecessor metric', () => {
    const check = text => editorialQuality.validateEditorialQuality(
        { summary: '', method: text, innovations: '', results: '', details: '', limits: '' },
        { editorialProfile: readerFormat.STRUCTURED_EDITORIAL }
    ).issues.filter(i => i.code === 'comparison_unit_missing');

    // Zero-FP cases: nearest predecessor metric in the same clause is non-percentage (PSNR / FID / PPL / 困惑度 / 延迟)
    for (const safe of [
        '准确率稳定提升，PSNR 从 26.4 提高到 31.2。',
        '在提高准确率的同时将 FID 从 24.5 降到 14.2。',
        '词错误率明显改善，模型困惑度从 14.2 降至 9.8。',
        '准确率保持 85.0% 的同时，PPL 降至 18.5。',
        'PSNR 达到 32.4，随后在所有基准上准确率提升。'
    ]) {
        assert.deepEqual(check(safe), [], `unexpected comparison_unit_missing FP on: ${safe}`);
    }

    // True-positive cases: nearest predecessor metric IS a percentage metric without unit -> MUST STILL CATCH!
    for (const bad of [
        'PSNR 达到 32.4，WER 从 12.4 降至 8.3。',
        '准确率从 72.1 提升到 84.3。',
        '在 100% 干净语音条件下，WER 从 12.4 降至 8.3。'
    ]) {
        assert.ok(check(bad).length >= 1, `must catch missing unit on: ${bad}`);
    }
});

test('Item 8: reader-prose-normalization expands naturalCount classifiers and provides safe opt-in small Chinese numeral normalization', () => {
    // 1. Expanded naturalCount classifiers allowed in Reader narrative
    const allowedSamples = [
        '实验对比了三组配置。',
        '模型包含四类特征。',
        '采用两套独立解码器。',
        '评估覆盖五项核心指标。',
        '训练分为三阶段进行。',
        '架构包含四个模块与两分支结构。',
        '模型使用八通道声学前端与三基准评测。',
        '消融考察两场景与四设置。',
        '方法按三步骤推进并从两视角分析四维度表现。'
    ];
    for (const text of allowedSamples) {
        const found = editorialQuality.findQuantitativeChineseNumerals(text).map(i => ({
            code: 'quantitative_chinese_numeral', ...i
        }));
        for (const issue of found) {
            assert.equal(proseNorm.isAllowedReaderNarrativeNumeralIssue(issue, text), true, `expected allowed: ${text} (${issue.match})`);
        }
    }

    // Guard preserved: "模型只在一个任务上评测。" remains non-exempt
    const strictOneTask = '模型只在一个任务上评测。';
    const oneTaskIssues = editorialQuality.findQuantitativeChineseNumerals(strictOneTask).map(i => ({
        code: 'quantitative_chinese_numeral', ...i
    }));
    assert.equal(proseNorm.isAllowedReaderNarrativeNumeralIssue(oneTaskIssues[0], strictOneTask), false);

    // 2. Opt-in small Chinese numeral normalization (NEVER mutates default legacy cold-replay!)
    const raw = '本文对比三组基线、四个模块与十项指标，保留一个模型、第三组、每两组，以及 `三组` 与 “三组” 和 | 三组 |。';
    assert.equal(proseNorm.normalizeReaderProseFormatting(raw), '本文对比三组基线、四个模块与十项指标，保留一个模型、第三组、每两组，以及 `三组` 与 “三组” 和 | 三组 |。');
    const optIn = proseNorm.normalizeReaderProseFormatting(raw, [], { normalizeSmallChineseNumerals: true });
    assert.ok(optIn.includes('对比 3 组基线'), `expected 3 组: ${optIn}`);
    assert.ok(optIn.includes('4 个模块'), `expected 4 个模块: ${optIn}`);
    assert.ok(optIn.includes('10 项指标'), `expected 10 项指标: ${optIn}`);
    assert.ok(optIn.includes('保留一个模型'), `must not rewrite 一个: ${optIn}`);
    assert.ok(optIn.includes('第三组'), `must not rewrite ordinal 第三组: ${optIn}`);
    assert.ok(optIn.includes('每两组'), `must not rewrite 每两组: ${optIn}`);
    assert.ok(optIn.includes('`三组`'), `must protect inline code: ${optIn}`);
    assert.ok(optIn.includes('“三组”'), `must protect quotes: ${optIn}`);
    assert.equal(proseNorm.normalizeSmallChineseNumeralClassifiers('三组对照与两层融合'), '3 组对照与 2 层融合');
});

// ═══════════════════════════════════════════════════════
// Phase C Adversarial Corpus Regressions (emnlp-2026 / eccv-2026 / 2026-12-08)
// ═══════════════════════════════════════════════════════

test('Regression #1 (reader-resource-claims): zero FP on all 7 real emnlp-2026 verification/third-party disclaimers + metric ceiling 可达 while still catching EMNLP 48 ParsVoice', () => {
    const sourceText = [
        'We release evaluation scripts at https://github.com/AmphionTeam/FlexiSLM and https://github.com/Grimoid/LEAF.',
        'Our audio demo is available at https://muimage-demo.org/samples.',
        'We evaluate ParsVoice at https://github.com/persiannlp/ParsVoice.'
    ].join('\n');
    const identity = buildResourceIdentity(sourceText, [
        {
            type: 'third_party',
            sourceQuote: 'We release evaluation scripts at https://github.com/AmphionTeam/FlexiSLM and https://github.com/Grimoid/LEAF.',
            originalUrl: 'https://github.com/AmphionTeam/FlexiSLM',
            availability: 'temporarily_unreachable',
            status: null
        },
        {
            type: 'third_party',
            sourceQuote: 'We release evaluation scripts at https://github.com/AmphionTeam/FlexiSLM and https://github.com/Grimoid/LEAF.',
            originalUrl: 'https://github.com/Grimoid/LEAF',
            availability: 'temporarily_unreachable',
            status: null
        },
        {
            type: 'demo',
            sourceQuote: 'Our audio demo is available at https://muimage-demo.org/samples.',
            originalUrl: 'https://muimage-demo.org/samples',
            availability: 'temporarily_unreachable',
            status: null
        },
        {
            type: 'third_party',
            sourceQuote: 'We evaluate ParsVoice at https://github.com/persiannlp/ParsVoice.',
            originalUrl: 'https://github.com/persiannlp/ParsVoice',
            availability: 'unavailable',
            status: 404
        }
    ]);

    const realSafeExcerpts = [
        // 2026.emnlp-main.1380
        '原文给出 GitHub 代码链接但本次未核验可达与许可，附录含评测细节。',
        // 2026.emnlp-main.2157
        '原文给出代码仓库链接，但本次未能验证链接可达与权重数据公开状态，不作已公开断言。',
        // 2026.emnlp-main.2248
        '原文称在数据集平台发布合成对话与评测脚本，本次未完成链接可达验证。',
        // 2026.emnlp-main.1355
        '论文给出代码地址并称将公开，本次第三方存档显示链接可达，但第三方可达不等于作者已开源，需以实际仓库为准。',
        // 2026.emnlp-main.2663
        '论文正文给出代码托管链接，第三方存档显示链接可达但本次证据未确认归属为作者维护。',
        // 2026.emnlp-main.497
        '论文给出代码与数据链接 https://github.com/AmphionTeam/FlexiSLM 与编解码器仓库链接，本次收到资源清单标为 third_party 可达，未确认为作者资源直接可用。',
        // 2026.findings-emnlp.1327
        '论文正文给出 https://github.com/Grimoid/LEAF 链接，第三方存档显示当前可访问并返回 200，但归属未确认为作者资源，不宜写成作者已开源或可直接运行。',
        // 2026.emnlp-main.1608 + eccv2026-3607 metric ceiling "可达 <num>"
        '微型检查点增量可达 4 个百分点以上，但 MuImage 级联可达 87.2 分，MelBench 级联可达 80.6 分。'
    ];
    for (const excerpt of realSafeExcerpts) {
        const issues = resourceClaims.readerResourceClaimIssues({
            implementationSpecs: { openSourceArtifacts: excerpt },
            sections: [{ kind: 'result', body: excerpt }]
        }, identity, sourceText);
        assert.deepEqual(issues, [], `false positive on real safe excerpt: ${excerpt}`);
    }

    // True positive still caught: EMNLP 48 / ParsVoice unavailable link claimed "当前可达"
    const tp = resourceClaims.readerResourceClaimIssues({
        sections: [{ kind: 'reproduction', body: '语料链接 https://github.com/persiannlp/ParsVoice 当前可达。' }]
    }, identity, sourceText);
    assert.ok(tp.length >= 1, 'must still catch unavailable ParsVoice claimed 当前可达');
});

test('Regression #2 (reader-source-evidence-binding): excludes decimal ratio 倍, requires >=2 decimal prefix, aligns section offsets 1-to-1, and masks multi-line display math', () => {
    const articleWithMultiLineMathAndTable = [
        '### 引言与背景',
        '',
        '加速比达到 3.56 倍与 1.37 倍，显存占比 0.45 倍。',
        '',
        '| Method | Score | Ratio |',
        '| --- | ---: | ---: |',
        '| Base | 3.5 | 0.4 |',
        '| Ours | 0.1764 | 1.3 |',
        '',
        '```python',
        'val = 0.17644  # inside code fence must be ignored',
        '```',
        '',
        '$$',
        '\\mathcal{L} = 0.17644 \\cdot \\text{4-gram} + 0.99999',
        '$$',
        '',
        '\\[',
        '\\Delta = 0.17644 \\cdot \\text{4-gram}',
        '\\]',
        '',
        '### 结果分析',
        '',
        '真实粘连位于第二节：在自动评估中，Ours 取得 0.17644 元组重叠指标表现。'
    ].join('\n');

    const sections = [
        { heading: '引言与背景', kind: 'problem' },
        { heading: '结果分析', kind: 'result' }
    ];
    const issues = evidenceBinding.findReaderProseDigitGlueIssues(articleWithMultiLineMathAndTable, {
        sourceText: 'Table 1 reports 0.1764 for 4-gram overlap, speedup 3.56x, 1.37x, 0.45x.',
        sections
    });
    assert.equal(issues.length, 1, `expected exactly 1 digit-glue hit (ignoring 3.56 倍 / 1.37 倍 / 0.45 倍 & multi-line math): ${JSON.stringify(issues)}`);
    assert.equal(issues[0].token, '0.17644');
    assert.equal(issues[0].expectedTableValue, '0.1764');
    assert.equal(issues[0].gluedDigit, '4');
    // Offset alignment check: MUST resolve to sectionIndex 1 (/sections/1/body), NOT shifted to section 0!
    assert.equal(issues[0].sectionIndex, 1);
    assert.equal(issues[0].path, '/sections/1/body');

    // Also verify 2-decimal prose token is never peeled to an unrelated 1-decimal table value
    const twoDecimalSafe = [
        '### 架构说明',
        '',
        '| Layer | Metric |',
        '| --- | ---: |',
        '| A | 3.5 |',
        '',
        '网络在 3.56 维特征空间做连续投影。'
    ].join('\n');
    assert.deepEqual(evidenceBinding.findReaderProseDigitGlueIssues(twoDecimalSafe, {}), []);

    // Multi-line display math numbers must NOT trigger findReaderProseNumericGroundingIssues
    const groundedWithMath = [
        '### 损失函数',
        '',
        '$$',
        'y = 0.77777 x + 12.3456',
        '$$',
        '',
        '\\[',
        'z = 0.88888 w',
        '\\]',
        '',
        '原文测得 WER 为 5.2%。'
    ].join('\n');
    assert.deepEqual(
        evidenceBinding.findReaderProseNumericGroundingIssues(groundedWithMath, 'The model achieves 5.2% WER.'),
        []
    );
});

test('Regression #3 (table-extrema-verifier): fixes all 6 real-corpus FP & polarity bugs while still catching EMNLP 665 & ECCV 3459', () => {
    // (3.1) Polarity on ↓ column: eccv2026-3954 FVD ↓ with 全面超过 & 均高于
    const eccv3954Table = [
        '| Method | FVD ↓ | IB-Score ↑ |',
        '| --- | ---: | ---: |',
        '| w/o BTR | 268.4 | 0.28 |',
        '| MAVIN | 241.9 | 0.34 |'
    ].join('\n');
    assert.deepEqual(
        tableExtrema.findTableExtremaIssues(
            eccv3954Table + '\n\nMAVIN 在全部指标上全面超过 w/o BTR。\n\nMAVIN 在偏好投票中获得 36.8%、42.2%、66.4% 和 64.6%，均高于各基线不足 10% 的水平。'
        ),
        []
    );

    // (3.2) ± σ & parenthesized (σ) std-dev
    const stdDevSafe = [
        '相似度平均意见分（SMOS）中 MELD 为 3.89 ± 0.06，高于编解码基线的 3.72 ± 0.15。',
        'M0TET 按声道音高 F1 为 .813±.014，高于次优 VoasCLSTM 的 .746±.011，交叉区为 .808±.027，高于分离级联的 .712±.046。',
        '重打分后为 19.4 ± 0.3%，仍高于混合流程的 17.4%。',
        'ParaCalib 的 Macro-F1 均值为 71.9% (4.9%)，高于复现最强基线 HAREN-C 的 57.9% (3.1%)。'
    ].join('\n');
    assert.deepEqual(tableExtrema.findPairwiseComparisonIssues(stdDevSafe), []);
    // True positive with ± σ: 3.60 ± 0.06 written as 高于 3.72 ± 0.15 MUST still be caught!
    const stdDevBad = tableExtrema.findPairwiseComparisonIssues('MELD 为 3.60 ± 0.06，高于编解码基线的 3.72 ± 0.15。');
    assert.equal(stdDevBad.length, 1);
    assert.equal(stdDevBad[0].claimedLeft, '3.60');
    assert.equal(stdDevBad[0].claimedRight, '3.72');

    // (3.3) Unparenthesized parallel tuples & multi-number RHS skip
    const tupleSafe = [
        '美学分数 3.29 / 4.85 / 3.19 / 5.75 略低于 Xcodec 的 3.58 / 5.06 / 4.72 / 6.01。',
        '分段串联流程的 64.2% 与 39.3% 明显高于端到端完整模型的 47.1% 与 28.5%。',
        '在理解任务为 83.25%，在生成任务为 72.90%，高于闪速版的 80.85% 与 69.90%，也高于专业版的 82.90% 与 71.70%。',
        'SPRI-3B 平均达 80.57 COMET 与 24.43 BLEU，明显高于 Qwen2.5-Omni-3B 的 68.07 与 13.86，也高于其微调版的 76.59 与 19.95。'
    ].join('\n');
    assert.deepEqual(tableExtrema.findPairwiseComparisonIssues(tupleSafe), []);
    // True positive unparenthesized parallel tuple contradiction MUST be caught!
    const tupleBad = tableExtrema.findPairwiseComparisonIssues('美学分数 3.90 / 4.85 略低于 Xcodec 的 3.58 / 5.06。');
    assert.equal(tupleBad.length, 1);
    assert.equal(tupleBad[0].claimedLeft, '3.90');
    assert.equal(tupleBad[0].claimedRight, '3.58');

    // (3.4) Chained comparisons (never compare Baseline B vs Baseline C)
    const chainedSafe = [
        '表情 FD 为 13.86，低于随机引导的 15.21，也低于固定句级引导的 14.15。',
        'Flowley 为 89.37，低于 Frieren 的 97.13 且略低于 MMAudio 的 89.73。',
        'AVSCap-7B 总分 60.44% 高于 Qwen2.5-Omni-7B 的 21.53%，高于开源专用模型 AVoCaDO-7B 的 49.31%。',
        'LyCodec 梅尔频谱距离为 0.01296，低于 DAC-S 的 0.04976，平均绝对误差为 0.00333，低于 DAC-S 的 0.00517。'
    ].join('\n');
    assert.deepEqual(tableExtrema.findPairwiseComparisonIssues(chainedSafe), []);
    // True positive chained contradiction: Flowley 90.5 written as 略低于 MMAudio 89.73 MUST be caught!
    const chainedBad = tableExtrema.findPairwiseComparisonIssues('Flowley 为 90.5，低于 Frieren 的 97.13 且略低于 MMAudio 的 89.73。');
    assert.equal(chainedBad.length, 1);
    assert.equal(chainedBad[0].claimedLeft, '90.5');
    assert.equal(chainedBad[0].claimedRight, '89.73');

    // (3.5) Comma-grouped thousands in counts & values
    const commaSafe = [
        '表中访谈在校准与评测中分别贡献 415 与 1,016 个槽，远高于教学的 160 与 383 个槽。',
        '模型参数量达 256,000，远高于其余两种的 8,192。'
    ].join('\n');
    assert.deepEqual(tableExtrema.findPairwiseComparisonIssues(commaSafe), []);

    // (3.6) Conditioning param, secondary verbs/conjunctions, 除...外 RHS, range endpoint & "降低为" final value
    const clauseSafe = [
        '在噪声水平 0.5 时，系统输出低于 -0.134 的阈值。',
        '三系统均低于录音但系统间两两差的校正 p 值均为 1.0 而不显著。',
        '在 CREMA-D 上则为 49.637，低于音频驱动基线但高于 EDTalk 的 42.376。',
        '视频到音频的 gFAD 为 49.47，低于除 MMAudio 的 17.09 之外其余基线的 80.06 至 210.07。',
        '说话人定位漏检率从 3.0% 降低为 0.8%，低于 Qwen3-Omni-flash 的 2.8%。',
        'GPT-5.4 为 46.7%，高于基线的 36.4%，仍低于人类上限从共情维度的 43.0% 至言语流畅性维度的 64.0% 区间。'
    ].join('\n');
    assert.deepEqual(tableExtrema.findPairwiseComparisonIssues(clauseSafe), []);

    // True positive EMNLP 665 still caught!
    const emnlp665 = tableExtrema.findPairwiseComparisonIssues('Ours 的 F1 为 60.0，略高于 Baseline 的 60.7。');
    assert.equal(emnlp665.length, 1);
    assert.equal(emnlp665[0].claimedLeft, '60.0');
    assert.equal(emnlp665[0].claimedRight, '60.7');
});

test('Regression #4 (cross-stage-consistency): checkEmbeddedFigureReferences requires explicit embedded/downstream cue and avoids FP on original paper Figure 5/6', () => {
    const readerArticle = '### 实验结果\n\n*论文图 1：框架图。*\n*论文图 2：消融结果。*\n*论文图 3：定性对比。*\n*论文图 4：鲁棒性曲线。*\n';
    const plan = { figurePlacements: [1, 2, 3, 4].map(n => ({ figureOrdinal: n, marker: `[[FIGURE_${n}]]` })) };

    // Negative: coreSummary citing original paper's Figure 5 / Figure 6 without embedded cue -> 0 FP!
    const origPaperRef = '## 核心摘要\n**关键实验与核心代价：** 如图 5 与图 6 所示，模型在跨语种场景保持稳健，Figure 7 补充了消融。\n';
    assert.deepEqual(crossStage.checkEmbeddedFigureReferences(origPaperRef, readerArticle, plan), []);

    // Positive: explicit downstream/embedded cue pointing to unembedded 图 7 -> STILL caught!
    for (const badSummary of [
        '## 核心摘要\n**关键实验与核心代价：** 见下文图 7 所示的消融曲线。\n',
        '## 核心摘要\n**关键实验与核心代价：** 结合正文图 7 可见延迟下降趋势。\n',
        '## 核心摘要\n**关键实验与核心代价：** 详见下方嵌入的图 7 与长文图 8。\n'
    ]) {
        const hits = crossStage.checkEmbeddedFigureReferences(badSummary, readerArticle, plan);
        assert.ok(hits.length >= 1 && hits[0].code === 'cross_stage_missing_embedded_figure', `must catch: ${badSummary}`);
    }
});
