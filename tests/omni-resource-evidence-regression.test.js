'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const binding = require('../scripts/lib/reader-resource-binding');
const probe = require('../scripts/lib/public-resource-probe');
const { publicationFacts } = require('../scripts/lib/resource-publication');
const { publicationScore } = require('../scripts/lib/publication-score');

const repo = 'https://github.com/Omni-Verses/Omni-Agent';
const page = 'https://omni-verses.github.io/Omni-Agent';
const source = `\u0080 Project Page: ${page}\n § Code: ${repo}[cs.CV]\narXiv:2612.35524v1\n PERCEIVE UNDERSTAND REASON`;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

test('PDF装饰头前的官方Code/Project Page徽章可核源，装饰符不豁免正文或第三方归属', () => {
    assert.deepEqual(binding.paperSourceResourceFacets(source, repo), ['code']);
    assert.deepEqual(binding.paperSourceResourceFacets(source, page), ['demo']);
    const attribution = binding.compareResourceAttribution({
        paperId: '2612.35524', sourceText: source, sourceSha256: sha256(source),
        resource: { originalUrl: repo, type: 'code' }, probe: { ok: true, url: repo }
    });
    assert.equal(attribution.owner, 'author');
    assert.deepEqual(attribution.roles, ['code']);
    assert.equal(attribution.review, 'check-facets');
    assert.equal(attribution.mentions[0].badge, true);
    for (const rejected of [
        `§ Baseline Code: ${repo}`,
        `\u0080 Third-party Code: ${repo}`,
        `We adopt Baseline code: ${repo}`,
        `More text § Code: ${repo}`,
        `\u009f Our previous baseline implementation Code: ${repo}`
    ]) {
        const denied = binding.compareResourceAttribution({
            paperId: '2612.35524', sourceText: rejected, sourceSha256: sha256(rejected),
            resource: { originalUrl: repo, type: 'code' }, probe: { ok: true, url: repo }
        });
        assert.notEqual(denied.mentions[0].badge, true, rejected);
        assert.notEqual(denied.owner, 'author', rejected);
    }
});

test('demo资产不被算作第一方权重；真实权重扩展名保持识别', () => {
    const demo = probe.collectArtifactFileSignals([
        'omni_agent/mcp/server.py', 'bench/tasks/B01/truth.json', 'examples/data/tones.wav',
        'examples/data/sensor.csv', 'page/assets/demo/dem.bin', 'demo/app/demo_model.pt',
        'demos/latest/sample.nemo', 'LICENSE', 'README.md'
    ]);
    assert.equal(demo.hasCodeFiles, true);
    assert.equal(demo.hasDatasetFiles, true);
    assert.equal(demo.hasWeightFiles, false);
    assert.deepEqual(demo.weightExtensions, []);
    assert.equal(demo.fileCount, 9);
    const weights = probe.collectArtifactFileSignals([
        'checkpoints/model.bin', 'weights/model.safetensors', 'examples/model.pt',
        'releases/train.onnx', 'exports/checkpoint.ckpt'
    ]);
    assert.equal(weights.hasWeightFiles, true);
    assert.deepEqual(weights.weightExtensions, ['.bin', '.ckpt', '.onnx', '.pt', '.safetensors']);
    // demo 名字不能因包含 demo 子串而误伤真实模型文件
    assert.equal(probe.collectArtifactFileSignals(['weights/demonstration_model.pt']).hasWeightFiles, true);
});

test('Omni实证重算为partial（代码/数据/基准MIT），不是0或8', () => {
    const signals = probe.collectArtifactFileSignals([
        'omni_agent/mcp/server.py', 'bench/tasks/B01/truth.json', 'examples/data/tones.wav',
        'examples/data/sensor.csv', 'page/assets/demo/dem.bin', 'LICENSE', 'README.md'
    ]);
    const githubProbe = {
        platform: 'github', url: repo, canonicalUrl: repo, ok: true, status: 200,
        defaultBranch: 'main', archived: false, privateRepo: false, spdxLicense: 'MIT',
        ...signals, treeTruncated: false, fileListingStatus: 'complete', placeholderSuspected: false
    };
    const demoProbe = { platform: 'github', url: page, canonicalUrl: page, ok: false };
    const resources = [
        { type: 'code', origin: 'paper_source', originalUrl: repo, finalUrl: repo, availability: 'available', sourceUrlToken: repo },
        { type: 'demo', origin: 'paper_source', originalUrl: page, finalUrl: page, availability: 'available', sourceUrlToken: page }
    ];
    const sourceSha256 = sha256(source);
    const facts = resources.map(resource => publicationFacts(resource, [githubProbe, demoProbe], {
        sourceText: source, sourceSha256, paperId: '2612.35524'
    }));
    assert.equal(facts[0].owner, 'author');
    assert.equal(facts[0].status, 'files-observed');
    assert.equal(facts[0].license, 'MIT');
    assert.deepEqual(facts[0].files, ['code', 'dataset']);
    assert.equal(facts[1].type, 'demo');
    assert.equal(facts[1].status, 'demo');
    const score = publicationScore('系统技术报告', { sourceTextSha256: sourceSha256, resources }, source, [githubProbe, demoProbe]);
    assert.equal(score.score, 6);
    assert.match(score.reason, /已核实代码可访问且检出对应文件/);
    assert.match(score.reason, /尚未核实全部核心产物/);
    assert.doesNotMatch(score.reason, /模型权重.*已.*核实/);
});
