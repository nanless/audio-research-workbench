'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const binding = require('../scripts/lib/reader-resource-binding');
const resources = require('../scripts/lib/public-resource-probe');
const claims = require('../scripts/lib/reader-resource-claims');
const rubric = require('../scripts/lib/scoring-audit-contract');
const { stableFingerprint } = resources;
const { header } = require('../scripts/lib/reader-identity-format');

const code = 'https://github.com/0daycloud/spero-1';
const model = 'https://huggingface.co/cloud0day3/spero-1';
const detector = 'https://huggingface.co/cloud0day3/tts-contamination-detector';
const dataset = 'https://huggingface.co/datasets/cloud0day3/emilia-yodas-tts-contamination';
const service = 'https://spero.audio';
const unresolved = `${model}/resolve/main`;
const roles = new Map([[code, 'code'], [model, 'model'], [detector, 'model'], [dataset, 'dataset']]);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
// Reduced fixture from the sealed title/availability evidence of arXiv:2612.08475v1.
const headerText = [
    'TECHNICAL REPORT December 2026', 'Spero-1',
    'An open-weight English text-to-speech system: zero-MOS',
    'post-training, defect-gated synthesis, and lossless Triton serving',
    `Weights (Hugging Face) (${model})  Code (GitHub) (${code})  Contamination detector (${detector})  Emilia audit dataset (${dataset})  API and playground`,
    'ABSTRACT',
    'Spero-1 is an open-weight English text-to-speech system released under Apache-2.0 with its full serving stack.'
].join('\n');
const table = [
    'Availability',
    'All released Spero-1 weights, standalone inference code, demo audio, contamination detector weights, and the full Emilia-YODAS synthetic-speech audit are publicly accessible as of December 5, 2026:',
    'Artifact', 'License', 'Public URL and scope',
    'Spero-1 weights & demos', 'Apache-2.0', `${model} (81 files, 471.6 MB; 461.8 MB FP32 safetensors, 658.9 KiB wheel, 8 lossless 24 kHz WAV samples)`,
    'Spero-1 inference stack', 'Apache-2.0', `${code} (68 files, 4.94 MB; spero_tts, BF16 Triton kernels, OpenAI-compatible server, CI)`,
    'Contamination detector', 'Apache-2.0', `${detector} (197 kB head + standalone detector.py)`,
    'Emilia-YODAS audit', 'CC-BY-4.0', `${dataset} (8,091,785 clip scores, 448,394 video scores)`,
    'Hosted playground & API', 'Commercial', `${service} (OpenAI SDK compatible)`
].join('\n');
const sourceText = `${headerText}\n${table}\nCredits\npip install git+${code}.git\nHF="${unresolved}"`;
const observedUrls = [code, `${code}.git`, model, detector, dataset, service, unresolved];
const analysis = ['## 机器摘要', 'has_code: 否', 'has_model: 否', 'has_dataset: 否', '## 开源详情',
    `- 其他资源链接：${observedUrls.map(url => `<${url}>`).join('、')}`].join('\n');

function observed(url) {
    const status = url === unresolved ? 404 : 200;
    const finalUrl = url === `${code}.git` ? code : url;
    return { originalUrl: url, finalUrl, status,
        redirects: finalUrl === url ? [] : [{ from: url, to: finalUrl, status: 301 }],
        availability: status === 200 ? 'available' : 'unavailable', retryable: false };
}

function oldResourceIdentity() {
    const oldRows = observedUrls.map(url => {
        const quote = sourceText.split('\n').find(line => line.includes(url));
        return { type: 'third_party', origin: 'paper_source', sourceQuote: quote,
            sourceQuoteSha256: sha(quote), ...observed(url) };
    });
    const body = { ...header('resources'), sourceTextSha256: sha(sourceText), resources: oldRows };
    return { ...body, identitySha256: stableFingerprint(body) };
}

test('核对当篇发布表的四种资源角色，原记录按原字节冷核，新资源保留原观测', async () => {
    const old = oldResourceIdentity();
    const snapshot = JSON.stringify(old);
    assert.equal(old.resources.filter(r => r.type === 'third_party' && r.status === 200).length, 6);
    assert.equal(claims.replayVerifiedReaderResourceIdentity(old, sourceText), old);
    const seen = new Set();
    const identity = await resources.buildApiReaderResourceIdentity(analysis, sourceText, {}, {
        paper: { arxivId: '2612.08475v1' },
        verifyUrlImpl: async url => { seen.add(url); return observed(url); },
        documentationInspector: async () => null
    });
    assert.deepEqual([...seen].sort(), [...observedUrls].sort());
    assert.equal(claims.replayVerifiedReaderResourceIdentity(identity, sourceText), identity);
    for (const [url, type] of roles) {
        const row = identity.resources.find(item => item.originalUrl === url);
        assert.equal(row?.type, type);
        assert.equal(row?.sourceQuote, table);
        assert.equal(row?.sourceQuoteSha256, sha(table));
        assert.equal(row?.availability, 'available');
        assert.equal(binding.resourceClassificationIsCurrent(row, sourceText), true);
        assert.equal(binding.resourceClassificationIsCurrent(old.resources.find(item => item.originalUrl === url), sourceText), false);
        assert.equal(binding.paperSourceQuoteBindsOriginalUrl({ ...row, type: 'demo' }), false);
    }
    for (const url of [`${code}.git`, service, unresolved]) {
        const { type, origin, sourceQuote, sourceQuoteSha256, ...verification } = identity.resources.find(r => r.originalUrl === url);
        assert.equal(type, 'third_party');
        assert.equal(origin, 'paper_source');
        assert.ok(sourceText.includes(sourceQuote));
        assert.equal(sha(sourceQuote), sourceQuoteSha256);
        assert.deepEqual(verification, observed(url));
    }
    assert.equal(JSON.stringify(old), snapshot);
    const canonical = resources.applyApiReaderResourceAvailability(analysis, identity);
    for (const field of ['has_code', 'has_model', 'has_dataset']) assert.match(canonical, new RegExp(`${field}: 是`));
    const base = { rubricVersion: 'type-aware', documentType: '系统技术报告', confidence: '中', dimensions: Object.fromEntries(
        rubric.SCORING_DIMENSIONS.map(({ key: name }) => [name, { score: name === 'openSource' ? 0 : 7,
            reason: '[A_RESULTS] 评测、训练和工程证据的评分理由保留，开源维度按核验结果归一。' }])) };
    const artifactProbes = [
        { url: code, canonicalUrl: code, hasCodeFiles: true, fileCount: 68, ok: true, placeholderSuspected: false },
        { url: model, canonicalUrl: model, hasWeightFiles: true, fileCount: 81, ok: true, gated: false },
        { url: detector, canonicalUrl: detector, hasWeightFiles: true, fileCount: 6, ok: true, gated: false },
        { url: dataset, canonicalUrl: dataset, hasDatasetFiles: true, fileCount: 4, ok: true }
    ];
    const priorScore = rubric.validateScoringAuditAgainstAnalysis(analysis, base, old, sourceText, { artifactProbes });
    const repairedScore = rubric.validateScoringAuditAgainstAnalysis(canonical, base, identity, sourceText, { artifactProbes });
    assert.equal(priorScore.dimensions.openSource.score, 0);
    assert.equal(repairedScore.dimensions.openSource.score, 6);
    assert.deepEqual(Object.fromEntries(Object.entries(repairedScore.dimensions).filter(([name]) => name !== 'openSource')),
        Object.fromEntries(Object.entries(priorScore.dimensions).filter(([name]) => name !== 'openSource')));
});

test('引用、同名第三方、未来发布、撤回与不完整表不构成当前论文的开放证据', () => {
    const alternatives = [
        `Other work\n${table}`, table,
        `${headerText}\nWe quote the following statement:\n${table}`,
        `${headerText}\nReferences\n${table}`,
        `${headerText}\n\x60\x60\x60\n${table}\n\x60\x60\x60`,
        `${headerText}\n${table}\nThe above resources are third-party.`,
        `${headerText}\n${table.replace('are publicly accessible as of December 5, 2026:', 'will be publicly accessible after publication:')}`,
        `${headerText}\n${table.replace('are publicly accessible as of December 5, 2026:', 'are not publicly accessible:')}`,
        `${headerText}\n${table.replace('Emilia-YODAS audit\nCC-BY-4.0\n','Emilia-YODAS audit\nCommercial\n')}`
    ];
    for (const source of alternatives) {
        for (const url of roles.keys()) assert.deepEqual(binding.paperSourceResourceFacets(source, url), ['third_party']);
    }
    const otherCode = 'https://github.com/thirdparty/spero-1';
    const mismatched = sourceText.replace(`${code} (68 files`, `${otherCode} (68 files`);
    assert.deepEqual(binding.paperSourceResourceFacets(mismatched, code), ['third_party']);
    assert.deepEqual(binding.paperSourceResourceFacets(mismatched, otherCode), ['third_party']);
    assert.deepEqual(binding.paperSourceResourceFacets(mismatched, model), ['model']);
    const foreignPaper = `Independent comparison of TTS systems\nWe quote the following statement:\n${table}`;
    const forged = { ...header('resources'), sourceTextSha256: sha(foreignPaper), resources: [{
        type: 'code', origin: 'paper_source', sourceQuote: table, sourceQuoteSha256: sha(table), ...observed(code)
    }] };
    assert.throws(() => claims.replayVerifiedReaderResourceIdentity(
        { ...forged, identitySha256: stableFingerprint(forged) }, foreignPaper), { code: 'READER_RESOURCE_IDENTITY_INVALID' });
});
