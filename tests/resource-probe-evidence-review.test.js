'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const probe = require('../scripts/lib/public-resource-probe.js');
const { publicationFacts } = require('../scripts/lib/resource-publication.js');
const { publicationScore, preflightPublication } = require('../scripts/lib/publication-score.js');
const envSchema = require('../scripts/lib/env-schema.js');
const deepAnalyzer = require('../scripts/deep-analyzer.js');

const ROOT = path.resolve(__dirname, '..');
const mockValidate = async url => new URL(url);

function makeResponse(status, body = '', headers = {}) {
    const normalizedHeaders = new Map(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    return {
        status,
        headers: {
            get(name) {
                return normalizedHeaders.get(String(name).toLowerCase()) || null;
            }
        },
        body: { async cancel() {} },
        async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
    };
}

function makeEmbeddedGitHubHtml(items, refName = 'main', extraHtml = '', shape = 'legacy') {
    const payload = shape === 'codeViewRepoRoute'
        ? { payload: { codeViewRepoRoute: { refInfo: { name: refName }, tree: { items } } } }
        : shape === 'codeViewTreeRoute'
            ? { payload: { codeViewTreeRoute: { refInfo: { name: refName }, tree: { items } } } }
            : { payload: { refInfo: { name: refName }, tree: { items } } };
    return `<!doctype html><html><body>${extraHtml}<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify(payload)}</script></body></html>`;
}

describe('Fix 1: Zenodo deterministic openSourceScan, canonical URL matching, and pre-scoringAudit probe supplementation', () => {
    it('extracts first-party Zenodo URLs in buildDeterministicOpenSourceScan without promoting third-party or unbounded tokens', () => {
        const sourceText = [
            'Our new speech corpus is publicly released at https://zenodo.org/records/11223344 for academic research.',
            'We also release our model checkpoints at https://doi.org/10.5281/zenodo.55667788.',
            'Our code is hosted at https://zenodo.org/record/99887766.',
            'We compare against the baseline dataset from third-party work at https://zenodo.org/records/44444444.',
            'Additional weights will be released upon acceptance at https://zenodo.org/records/33333333.',
            'Unbounded token https://zenodo.org/records/12345678/files/data.tar.gz should not match as a bare record.'
        ].join('\n');

        const md = deepAnalyzer.buildDeterministicOpenSourceScan(sourceText);
        assert.match(md, /- 数据集：.*https:\/\/zenodo\.org\/records\/11223344/);
        assert.match(md, /- 模型权重：.*https:\/\/doi\.org\/10\.5281\/zenodo\.55667788/);
        assert.match(md, /- 代码：.*https:\/\/zenodo\.org\/record\/99887766/);
        assert.match(md, /- 其他资源链接：.*https:\/\/zenodo\.org\/records\/44444444/);
        assert.match(md, /- 其他资源链接：.*https:\/\/zenodo\.org\/records\/33333333/);
        assert.doesNotMatch(md, /- 数据集：.*44444444/);
        assert.doesNotMatch(md, /- 模型权重：.*33333333/);
        assert.ok(!md.includes('12345678'), 'unbounded Zenodo file subpath must not be extracted as bare record');
    });

    it('matches GitHub/HF/Zenodo URLs canonically in publicationFacts while preserving generic URL equality', () => {
        const cases = [
            {
                resource: { type: 'code', originalUrl: 'https://www.github.com/AudioLab/Codec/tree/main', availability: 'available' },
                probe: { platform: 'github', canonicalUrl: 'https://github.com/audiolab/codec', ok: true, hasCodeFiles: true }
            },
            {
                resource: { type: 'code', originalUrl: 'http://github.com/AudioLab/Codec.git', availability: 'available' },
                probe: { platform: 'github', canonicalUrl: 'https://github.com/AudioLab/Codec', ok: true, hasCodeFiles: true }
            },
            {
                resource: { type: 'model', originalUrl: 'https://huggingface.co/models/AudioLab/Model-v1/tree/main', availability: 'available' },
                probe: { platform: 'huggingface', resourceKind: 'model', canonicalUrl: 'https://huggingface.co/AudioLab/Model-v1', ok: true, hasWeightFiles: true }
            },
            {
                resource: { type: 'dataset', originalUrl: 'https://huggingface.co/datasets/AudioLab/Data-v1/tree/main', availability: 'available' },
                probe: { platform: 'huggingface', resourceKind: 'dataset', canonicalUrl: 'https://huggingface.co/datasets/AudioLab/Data-v1', ok: true, hasDatasetFiles: true }
            },
            {
                resource: { type: 'dataset', originalUrl: 'https://doi.org/10.5281/zenodo.778899', availability: 'available' },
                probe: { platform: 'zenodo', canonicalUrl: 'https://zenodo.org/records/778899', ok: true, hasDatasetFiles: true }
            },
            {
                resource: { type: 'dataset', originalUrl: 'https://zenodo.org/record/778899', availability: 'available' },
                probe: { platform: 'zenodo', canonicalUrl: 'https://zenodo.org/records/778899', ok: true, hasDatasetFiles: true }
            },
            {
                resource: { type: 'code', originalUrl: 'https://example.org/custom-code', availability: 'available' },
                probe: { url: 'https://example.org/custom-code', ok: true, hasCodeFiles: true }
            }
        ];
        for (const c of cases) {
            const fact = publicationFacts(c.resource, [c.probe]);
            assert.equal(fact.status, 'files-observed', `Expected files-observed for ${c.resource.originalUrl}`);
            assert.equal(fact.probeOk, true);
        }
    });

    it('supplementMissingArtifactProbes probes missing/failed/incomplete/unlinked URLs, caps at 20, never downgrades ok:true, and makes 0 calls when complete', async () => {
        const resources = [
            // Already complete GitHub code-only -> must NOT re-probe
            { type: 'code', originalUrl: 'https://github.com/Lab/CompleteCode', availability: 'available' },
            // Existing GitHub code+model missing readmeLinkedChecked -> MUST re-probe with probeReadmeLinkedArtifacts=true
            { type: 'code', originalUrl: 'https://github.com/Lab/HubRepo', availability: 'available' },
            { type: 'model', originalUrl: 'https://github.com/Lab/HubRepo', availability: 'available' },
            // Existing failed HF probe -> MUST re-probe
            { type: 'model', originalUrl: 'https://huggingface.co/Lab/FailedModel', availability: 'available' },
            // Missing Zenodo probe -> MUST probe
            { type: 'dataset', originalUrl: 'https://doi.org/10.5281/zenodo.9001', availability: 'available' },
            // Unavailable / third_party / demo -> must NOT probe
            { type: 'code', originalUrl: 'https://github.com/Lab/Unavailable', availability: 'unavailable' },
            { type: 'third_party', originalUrl: 'https://github.com/Other/ThirdParty', availability: 'available' },
            { type: 'demo', originalUrl: 'https://huggingface.co/spaces/Lab/Demo', availability: 'available' }
        ];
        const existing = [
            { platform: 'github', canonicalUrl: 'https://github.com/Lab/CompleteCode', ok: true, hasCodeFiles: true, fileListingStatus: 'complete' },
            { platform: 'github', canonicalUrl: 'https://github.com/Lab/HubRepo', ok: true, hasCodeFiles: true, hasWeightFiles: false, fileListingStatus: 'complete' },
            { platform: 'huggingface', resourceKind: 'model', canonicalUrl: 'https://huggingface.co/Lab/FailedModel', ok: false, rateLimited: true }
        ];

        const called = [];
        const out = await probe.supplementMissingArtifactProbes({ resources }, existing, {
            probeRepositoryArtifactsDetailed: async (url, opts) => {
                called.push({ url, opts });
                if (url.includes('HubRepo')) {
                    return {
                        platform: 'github',
                        canonicalUrl: 'https://github.com/Lab/HubRepo',
                        ok: true,
                        hasCodeFiles: true,
                        hasWeightFiles: false,
                        fileListingStatus: 'complete',
                        readmeLinkedChecked: true,
                        linkedArtifactProbes: []
                    };
                }
                if (url.includes('FailedModel')) {
                    return {
                        platform: 'huggingface',
                        resourceKind: 'model',
                        canonicalUrl: 'https://huggingface.co/Lab/FailedModel',
                        ok: true,
                        hasWeightFiles: true
                    };
                }
                return {
                    platform: 'zenodo',
                    canonicalUrl: 'https://zenodo.org/records/9001',
                    ok: true,
                    hasDatasetFiles: true
                };
            }
        });

        assert.equal(out.supplemented, true);
        assert.equal(called.length, 3);
        assert.ok(!called.some(c => c.url.includes('CompleteCode')));
        assert.ok(!called.some(c => c.url.includes('Unavailable')));
        assert.ok(!called.some(c => c.url.includes('ThirdParty')));
        const hubCall = called.find(c => c.url.includes('HubRepo'));
        assert.equal(hubCall.opts.probeReadmeLinkedArtifacts, true);
        assert.deepEqual([...hubCall.opts.requestedTypes].sort(), ['code', 'model']);
        assert.equal(out.probes.length, 4);
        assert.equal(out.probes.find(p => p.canonicalUrl.includes('HubRepo')).readmeLinkedChecked, true);
        assert.equal(out.probes.find(p => p.canonicalUrl.includes('FailedModel')).ok, true);
        assert.equal(out.probes.find(p => p.canonicalUrl.includes('9001')).hasDatasetFiles, true);

        // Second pass with already-complete probes -> ZERO network calls
        let secondCalls = 0;
        const noop = await probe.supplementMissingArtifactProbes({ resources }, out.probes, {
            probeRepositoryArtifactsDetailed: async () => {
                secondCalls += 1;
                return { platform: 'github', ok: true };
            }
        });
        assert.equal(secondCalls, 0);
        assert.equal(noop.supplemented, false);

        // Never downgrade ok:true probe to ok:false on re-probe failure
        const noDowngrade = await probe.supplementMissingArtifactProbes(
            { resources: [{ type: 'model', originalUrl: 'https://github.com/Lab/HubRepo', availability: 'available' }] },
            [{ platform: 'github', canonicalUrl: 'https://github.com/Lab/HubRepo', ok: true, hasCodeFiles: true, fileListingStatus: 'complete' }],
            {
                probeRepositoryArtifactsDetailed: async () => ({
                    platform: 'github',
                    canonicalUrl: 'https://github.com/Lab/HubRepo',
                    ok: false,
                    rateLimited: true,
                    error: 'rate_limited'
                })
            }
        );
        assert.equal(noDowngrade.supplemented, false);
        assert.equal(noDowngrade.probes[0].ok, true);
        assert.equal(noDowngrade.probes[0].hasCodeFiles, true);

        // Positive: 8 valid repos (e.g. 6 already probed + 2 missing, mirroring MTVEdit-Bench / 2612.20174)
        // ALL get supplemented instead of starving #7/#8 into unknown -> preflightPublication passes cleanly.
        assert.equal(probe.MAX_SUPPLEMENTED_ARTIFACT_PROBES, 20);
        const eightRepos = Array.from({ length: 8 }, (_, idx) => ({
            type: idx < 2 ? 'model' : 'dataset',
            originalUrl: idx < 2
                ? `https://huggingface.co/lovartai/Model${idx}`
                : `https://huggingface.co/datasets/lovartai/Dataset${idx}`,
            availability: 'available'
        }));
        const existingSix = eightRepos.slice(0, 6).map(res => ({
            platform: 'huggingface',
            resourceKind: res.type === 'model' ? 'model' : 'dataset',
            canonicalUrl: res.originalUrl,
            ok: true,
            hasWeightFiles: res.type === 'model',
            hasDatasetFiles: res.type === 'dataset'
        }));
        const missingTwoCalls = [];
        const eightSupplemented = await probe.supplementMissingArtifactProbes(
            { resources: eightRepos },
            existingSix,
            {
                probeRepositoryArtifactsDetailed: async url => {
                    missingTwoCalls.push(url);
                    return {
                        platform: 'huggingface',
                        resourceKind: 'dataset',
                        canonicalUrl: url,
                        ok: true,
                        hasDatasetFiles: true
                    };
                }
            }
        );
        assert.equal(eightSupplemented.supplemented, true);
        assert.deepEqual(missingTwoCalls, [eightRepos[6].originalUrl, eightRepos[7].originalUrl]);
        assert.equal(eightSupplemented.probes.length, 8);
        const mtvSource = 'We release our benchmark models and datasets: ' + eightRepos.map(r => r.originalUrl).join(' ');
        const mtvHash = crypto.createHash('sha256').update(mtvSource).digest('hex');
        const preflightRows = preflightPublication(
            { resources: eightRepos, sourceTextSha256: mtvHash },
            mtvSource,
            eightSupplemented.probes
        );
        assert.equal(preflightRows.length, 8);
        assert.ok(preflightRows.every(({ fact }) => fact.status === 'files-observed'));

        // Negative: abusive page with >20 repos MUST still cap safely at MAX_SUPPLEMENTED_ARTIFACT_PROBES (20)
        const manyResources = Array.from({ length: 25 }, (_, idx) => ({
            type: 'model',
            originalUrl: `https://huggingface.co/Lab/Model${idx}`,
            availability: 'available'
        }));
        const cappedCalls = [];
        const capped = await probe.supplementMissingArtifactProbes({ resources: manyResources }, [], {
            probeRepositoryArtifactsDetailed: async url => {
                cappedCalls.push(url);
                return { platform: 'huggingface', resourceKind: 'model', canonicalUrl: url, ok: true, hasWeightFiles: true };
            }
        });
        assert.equal(cappedCalls.length, 20);
        assert.equal(capped.probes.length, 20);
    });

    it('enforces assertMayAccessNetwork in supplementMissingArtifactProbes and keeps strict cold-replay guards in deep-analyzer', async t => {
        const operatorCorrection = require('../scripts/lib/conference-reader-operator-correction.js');
        const opMock = t.mock.method(operatorCorrection, 'assertMayAccessNetwork', () => {
            throw new Error('人工修正禁止网络请求');
        });
        try {
            await assert.rejects(
                probe.supplementMissingArtifactProbes(
                    { resources: [{ type: 'code', originalUrl: 'https://github.com/Lab/Repo', availability: 'available' }] },
                    [],
                    { probeRepositoryArtifactsDetailed: async () => { throw new Error('should not run'); } }
                ),
                /人工修正禁止网络请求/
            );
        } finally {
            opMock.mock.restore();
        }

        // Source-level cold-replay & zero-network guard verification in deep-analyzer.js
        const deepSrc = fs.readFileSync(path.join(ROOT, 'scripts/deep-analyzer.js'), 'utf8');
        assert.match(deepSrc, /if \(!isRecoveryStageComplete\(analysisManifest, 'scoringAudit'\) && !savedScoringCandidate\)\s*\{[\s\S]{0,400}supplementMissingArtifactProbes\(/);
        assert.match(deepSrc, /if \(!options\.readerReviewParentSeedHandle && !scoringOnly\)\s*\{[\s\S]{0,400}supplementMissingArtifactProbes\(/);
    });
});

describe('Fix 2: env-schema GITHUB_TOKEN/GH_TOKEN, larger tree budget, 1-level subdir expansion, and host-locked HTML fallback', () => {
    it('registers GITHUB_TOKEN and GH_TOKEN as optional secret strings in env-schema', () => {
        assert.equal(envSchema.secret('GITHUB_TOKEN'), true);
        assert.equal(envSchema.secret('GH_TOKEN'), true);
        const result = envSchema.validateEntries({
            PAPER_ANALYZER_API_KEY: 'sk-test-123',
            PAPER_ANALYZER_MODEL: envSchema.EXPECTED_MODEL,
            PAPER_ANALYZER_ENDPOINT: 'https://opencode.ai/zen/go/v1',
            HTTPS_PROXY: 'http://127.0.0.1:7897',
            GITHUB_TOKEN: 'ghp_test_token_value',
            GH_TOKEN: 'github_pat_fallback_value'
        });
        const ghItems = result.items.filter(item => item.name === 'GITHUB_TOKEN' || item.name === 'GH_TOKEN');
        assert.equal(ghItems.length, 2);
        assert.ok(ghItems.every(item => item.ok === 'ok' && item.secret === true && item.required === false));
        assert.equal(result.unknown.length, 0);
        assert.equal(result.spelling.length, 0);
        assert.ok(!JSON.stringify(result).includes('ghp_test_token_value'));
        assert.ok(!JSON.stringify(result).includes('github_pat_fallback_value'));
    });

    it('uses GH_TOKEN fallback, passes 4MB maxBytes for tree probe, and never leaks token to non-api.github.com hosts', async () => {
        const prevGh = process.env.GH_TOKEN;
        const prevGithub = process.env.GITHUB_TOKEN;
        process.env.GITHUB_TOKEN = '';
        process.env.GH_TOKEN = 'ghp_env_fallback_secret_42';
        const seen = [];
        try {
            const res = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/EnvTokenRepo', {
                validateUrlImpl: mockValidate,
                detectProxyImpl: () => '',
                requestedTypes: ['code', 'model'],
                probeReadmeLinkedArtifacts: true,
                requestImpl: async (url, reqOpts) => {
                    seen.push({ url, auth: reqOpts.headers?.Authorization || '', maxBytes: reqOpts.maxBytes });
                    if (url === 'https://api.github.com/repos/AudioLab/EnvTokenRepo') {
                        return makeResponse(200, { default_branch: 'main', size: 100, license: { spdx_id: 'MIT' } });
                    }
                    if (url.includes('/git/trees/main?recursive=1')) {
                        return makeResponse(200, { truncated: false, tree: [{ path: 'src/model.py', type: 'blob' }] });
                    }
                    if (url.includes('/releases?per_page=5')) {
                        return makeResponse(200, []);
                    }
                    if (url.startsWith('https://raw.githubusercontent.com/')) {
                        return makeResponse(200, '# EnvTokenRepo\n## Model Weights\nhttps://huggingface.co/AudioLab/EnvTokenRepo');
                    }
                    if (url === 'https://huggingface.co/api/models/AudioLab/EnvTokenRepo') {
                        return makeResponse(200, { gated: false, siblings: [{ rfilename: 'model.safetensors' }] });
                    }
                    return makeResponse(404, {});
                }
            });
            assert.equal(res.ok, true);
            assert.equal(res.hasCodeFiles, true);
            assert.equal(res.readmeLinkedChecked, true);
            assert.equal(res.linkedArtifactProbes.length, 1);

            const apiCalls = seen.filter(s => s.url.startsWith('https://api.github.com/'));
            const nonApiCalls = seen.filter(s => !s.url.startsWith('https://api.github.com/'));
            assert.ok(apiCalls.length >= 3);
            assert.ok(apiCalls.every(c => c.auth === 'Bearer ghp_env_fallback_secret_42'));
            assert.ok(nonApiCalls.length >= 2);
            assert.ok(nonApiCalls.every(c => c.auth === ''), 'Token must NEVER be sent to raw.githubusercontent.com or huggingface.co');
            const treeCall = seen.find(s => s.url.includes('/git/trees/'));
            assert.equal(treeCall.maxBytes, 4 * 1024 * 1024);
            const metaCall = seen.find(s => s.url.endsWith('/EnvTokenRepo'));
            assert.equal(metaCall.maxBytes, 256 * 1024);
        } finally {
            if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
            else process.env.GITHUB_TOKEN = prevGithub;
            if (prevGh === undefined) delete process.env.GH_TOKEN;
            else process.env.GH_TOKEN = prevGh;
        }
    });

    it('expands bounded prioritized 1-level /contents/{dir} when /git/trees overflows, skips noise dirs, and never infers code from dir names alone', async () => {
        const hitUrls = [];
        const found = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/LargeRepo', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                hitUrls.push(url);
                if (url.endsWith('/LargeRepo')) {
                    return makeResponse(200, { default_branch: 'main', size: 200000, license: { spdx_id: 'MIT' } });
                }
                if (url.includes('/git/trees/')) {
                    const err = new Error('response body 5.0MB exceeds limit');
                    err.code = 'RESPONSE_TOO_LARGE';
                    throw err;
                }
                if (url.endsWith('/contents')) {
                    return makeResponse(200, [
                        { name: 'README.md', type: 'file' },
                        { name: '.github', type: 'dir' },
                        { name: 'docs', type: 'dir' },
                        { name: 'images', type: 'dir' },
                        { name: 'zzz_misc', type: 'dir' },
                        { name: 'src', type: 'dir' }
                    ]);
                }
                if (url.endsWith('/contents/src')) {
                    return makeResponse(200, [{ name: 'train.py', type: 'file' }]);
                }
                return makeResponse(404, {});
            }
        });
        assert.equal(found.ok, true);
        assert.equal(found.hasCodeFiles, true);
        assert.equal(found.treeTruncated, true, 'skipped noise dirs + unvisited zzz_misc must keep treeTruncated=true');
        assert.equal(found.fileListingStatus, 'truncated');
        assert.ok(hitUrls.some(u => u.endsWith('/contents/src')), 'src must be prioritized before zzz_misc');
        assert.ok(!hitUrls.some(u => u.endsWith('/contents/docs')));
        assert.ok(!hitUrls.some(u => u.endsWith('/contents/.github')));
        assert.ok(!hitUrls.some(u => u.endsWith('/contents/images')));
        assert.ok(!hitUrls.some(u => u.endsWith('/contents/zzz_misc')), 'must stop early once code files found');

        // Directory named "src" containing only markdown/txt must NEVER set hasCodeFiles=true
        const noCode = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/DocsInSrc', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.endsWith('/DocsInSrc')) return makeResponse(200, { default_branch: 'main', size: 500 });
                if (url.includes('/git/trees/')) return makeResponse(500, {});
                if (url.endsWith('/contents')) return makeResponse(200, [{ name: 'src', type: 'dir' }]);
                if (url.endsWith('/contents/src')) return makeResponse(200, [{ name: 'README.md', type: 'file' }]);
                return makeResponse(404, {});
            }
        });
        assert.equal(noCode.hasCodeFiles, false, 'dir name alone must NEVER imply hasCodeFiles=true');
    });

    it('falls back to host-locked structured HTML on 403/429 rate-limit, blocks Coming-Soon HTML spoofing, and never leaks Bearer token', async () => {
        const seenHeaders = [];
        const recovered = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/RateLimitedReal', {
            githubToken: 'ghp_secret_must_stay_on_api',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async (url, reqOpts) => {
                seenHeaders.push({ url, auth: reqOpts.headers?.Authorization || '' });
                if (url.startsWith('https://api.github.com/')) {
                    return makeResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
                }
                if (url === 'https://github.com/AudioLab/RateLimitedReal') {
                    return makeResponse(200, makeEmbeddedGitHubHtml([
                        { name: 'README.md', path: 'README.md', contentType: 'file' },
                        { name: 'docs', path: 'docs', contentType: 'directory' },
                        { name: 'src', path: 'src', contentType: 'directory' }
                    ], 'main'));
                }
                if (url === 'https://github.com/AudioLab/RateLimitedReal/tree/main/src') {
                    return makeResponse(200, makeEmbeddedGitHubHtml([
                        { name: 'infer.py', path: 'src/infer.py', contentType: 'file' }
                    ], 'main'));
                }
                return makeResponse(404, '');
            }
        });
        assert.equal(recovered.ok, true);
        assert.equal(recovered.fileListingStatus, 'html_fallback');
        assert.equal(recovered.hasCodeFiles, true);
        assert.equal(recovered.treeTruncated, true);
        assert.equal(recovered.placeholderSuspected, false);
        assert.equal(Boolean(recovered.rateLimited), false);
        assert.ok(seenHeaders.filter(h => h.url.startsWith('https://github.com/')).every(h => h.auth === ''), 'NO Authorization header on github.com');

        // GitHub's newer codeViewRepoRoute payload shape must also recover from API rate limiting.
        const recoveredNewShape = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/RateLimitedNewShape', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async (url) => {
                if (url.startsWith('https://api.github.com/')) {
                    return makeResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
                }
                if (url === 'https://github.com/AudioLab/RateLimitedNewShape') {
                    return makeResponse(200, makeEmbeddedGitHubHtml([
                        { name: 'README.md', path: 'README.md', contentType: 'file' },
                        { name: 'src', path: 'src', contentType: 'directory' }
                    ], 'main', '', 'codeViewRepoRoute'));
                }
                if (url === 'https://github.com/AudioLab/RateLimitedNewShape/tree/main/src') {
                    return makeResponse(200, makeEmbeddedGitHubHtml([
                        { name: 'train.py', path: 'src/train.py', contentType: 'file' }
                    ], 'main', '', 'codeViewTreeRoute'));
                }
                return makeResponse(404, '');
            }
        });
        assert.equal(recoveredNewShape.ok, true);
        assert.equal(recoveredNewShape.fileListingStatus, 'html_fallback');
        assert.equal(recoveredNewShape.hasCodeFiles, true);
        assert.equal(recoveredNewShape.fileCount, 2);
        // Prose remains non-authoritative even when the page uses the newer JSON shape.
        const spoofNewShape = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/SpoofNewShape', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.startsWith('https://api.github.com/')) return makeResponse(429, { message: 'rate limit' });
                if (url === 'https://github.com/AudioLab/SpoofNewShape') {
                    return makeResponse(200, makeEmbeddedGitHubHtml([
                        { name: 'README.md', path: 'README.md', contentType: 'file' }
                    ], 'main', '<article>Coming soon: train.py</article>', 'codeViewRepoRoute'));
                }
                return makeResponse(404, '');
            }
        });
        assert.equal(spoofNewShape.ok, true);
        assert.equal(spoofNewShape.fileListingStatus, 'html_fallback');
        assert.equal(spoofNewShape.hasCodeFiles, false);

        // Anti-spoofing negative test: Coming-Soon HTML mentioning "train.py" & "model.safetensors" in prose without embeddedData tree MUST fail closed
        const spoofNoJson = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/SpoofProse', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.startsWith('https://api.github.com/')) {
                    return makeResponse(429, { message: 'rate limit' });
                }
                return makeResponse(200, '<html><body><article>Coming soon! We will release train.py and model.safetensors here.</article></body></html>');
            }
        });
        assert.equal(spoofNoJson.ok, false);
        assert.equal(spoofNoJson.status, 429);
        assert.equal(spoofNoJson.rateLimited, true);

        // Anti-spoofing negative test: embeddedData has ONLY README.md while prose mentions train.py -> hasCodeFiles MUST stay false
        const spoofReadmeOnly = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/SpoofEmbedded', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.startsWith('https://api.github.com/')) {
                    return makeResponse(403, { message: 'rate limit' }, { 'x-ratelimit-remaining': '0' });
                }
                return makeResponse(200, makeEmbeddedGitHubHtml(
                    [{ name: 'README.md', path: 'README.md', contentType: 'file' }],
                    'main',
                    '<article>Coming soon: train.py and checkpoint.safetensors</article>'
                ));
            }
        });
        assert.equal(spoofReadmeOnly.ok, true);
        assert.equal(spoofReadmeOnly.fileListingStatus, 'html_fallback');
        assert.equal(spoofReadmeOnly.hasCodeFiles, false);
        assert.equal(spoofReadmeOnly.hasWeightFiles, false);

        // Off-host redirect from github.com -> fails closed and returns original rateLimited API result
        const badHtmlRedirect = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/BadRedir', {
            githubToken: '',
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.startsWith('https://api.github.com/')) {
                    return makeResponse(403, {}, { 'x-ratelimit-remaining': '0' });
                }
                return makeResponse(302, '', { location: 'https://evil.example/AudioLab/BadRedir' });
            }
        });
        assert.equal(badHtmlRedirect.ok, false);
        assert.equal(badHtmlRedirect.rateLimited, true);
    });
});

describe('Fix 3: GitHub Releases, README-linked HF/Zenodo probing, and JS/Python not-observed parity', () => {
    it('fetches GitHub release assets ONLY when model/dataset requested and inspects asset names only (ignoring release body prose)', async () => {
        let hitReleases = false;
        // Code-only request -> 0 release requests
        await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/CodeOnly', {
            githubToken: '',
            requestedTypes: ['code'],
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.includes('/releases')) hitReleases = true;
                if (url.endsWith('/CodeOnly')) return makeResponse(200, { default_branch: 'main', size: 100 });
                return makeResponse(200, { truncated: false, tree: [{ path: 'train.py', type: 'blob' }] });
            }
        });
        assert.equal(hitReleases, false, 'code-only repo must make 0 /releases requests');

        // Model requested -> detects uploaded .nemo asset, ignores body prose mentioning .safetensors
        const withAsset = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/ReleaseWeights', {
            githubToken: '',
            requestedTypes: ['code', 'model'],
            validateUrlImpl: mockValidate,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url.endsWith('/ReleaseWeights')) return makeResponse(200, { default_branch: 'main', size: 100 });
                if (url.includes('/git/trees/')) return makeResponse(200, { truncated: false, tree: [{ path: 'train.py', type: 'blob' }] });
                if (url.includes('/releases?per_page=5')) {
                    return makeResponse(200, [
                        { body: 'Pretend model.safetensors in body only', assets: [{ name: 'speech_model.nemo' }] }
                    ]);
                }
                return makeResponse(404, {});
            }
        });
        assert.equal(withAsset.hasCodeFiles, true);
        assert.equal(withAsset.hasWeightFiles, true);
        assert.deepEqual(withAsset.weightExtensions, ['.nemo']);
    });

    it('extractGitHubReadmeLinkedArtifactCandidates accepts genuine first-party HF/Zenodo links and rejects third-party/upstream/deferred links', () => {
        const parsedRepo = probe.parseValidGitHubRepoUrl('https://github.com/AudioLab/StreamCodec');
        const readme = [
            '# StreamCodec',
            '[Weights](https://huggingface.co/AudioLab/StreamCodec-24kHz) | [Demo](https://huggingface.co/spaces/AudioLab/StreamCodecDemo)',
            '',
            '## Installation',
            '```bash',
            'pip install -r requirements.txt',
            'python infer.py --input sample.wav',
            '```',
            '',
            '## Prerequisites',
            '- Download Whisper backbone: https://huggingface.co/openai/whisper-large-v3',
            '- Download wav2vec2 base model: https://huggingface.co/facebook/wav2vec2-base-960h',
            '- Download LibriSpeech dataset: https://huggingface.co/datasets/openslr/librispeech_asr',
            '- Built on https://huggingface.co/OtherTeam/BaseEncoder',
            '',
            '## Model Weights & Datasets',
            '- Cross-org repo-name match: https://huggingface.co/MirrorOrg/StreamCodec-v2',
            '- Zenodo corpus: https://zenodo.org/records/1234567',
            '- [ ] Future checkpoint: https://huggingface.co/AudioLab/StreamCodec-Large',
            '- Multilingual weights coming soon at https://huggingface.co/AudioLab/StreamCodec-Multi',
            '- TBD: https://zenodo.org/records/7654321',
            '',
            '## Acknowledgements',
            'Thanks to https://huggingface.co/SomeoneElse/UnrelatedRepo and https://zenodo.org/records/9999999.'
        ].join('\n');

        const cands = probe.extractGitHubReadmeLinkedArtifactCandidates(readme, parsedRepo, ['model', 'dataset']);
        const urls = cands.map(c => c.canonicalUrl);
        assert.deepEqual(urls, [
            'https://huggingface.co/AudioLab/StreamCodec-24kHz',
            'https://huggingface.co/MirrorOrg/StreamCodec-v2',
            'https://zenodo.org/records/1234567'
        ]);
        assert.equal(cands[0].linkReason, 'owner_match');
        assert.equal(cands[1].linkReason, 'repo_name_match');
        assert.equal(cands[2].linkReason, 'readme_release_section');
        assert.ok(!urls.some(u => u.includes('whisper')));
        assert.ok(!urls.some(u => u.includes('wav2vec2')));
        assert.ok(!urls.some(u => u.includes('librispeech')));
        assert.ok(!urls.some(u => u.includes('BaseEncoder')));
        assert.ok(!urls.some(u => u.includes('StreamCodec-Large')));
        assert.ok(!urls.some(u => u.includes('StreamCodec-Multi')));
        assert.ok(!urls.some(u => u.includes('7654321')));
        assert.ok(!urls.some(u => u.includes('UnrelatedRepo')));
        assert.ok(!urls.some(u => u.includes('9999999')));
        assert.ok(!urls.some(u => u.includes('/spaces/')));

        // Coming-soon placeholder README -> 0 candidates
        assert.deepEqual(
            probe.extractGitHubReadmeLinkedArtifactCandidates(
                '# StreamCodec\nComing soon! Stay tuned.\nhttps://huggingface.co/AudioLab/StreamCodec',
                parsedRepo,
                ['model']
            ),
            []
        );
    });

    it('keeps formatArtifactProbeEvidenceBlock byte-identical without linkedArtifactProbes and sanitizes linked probes when present', () => {
        const baseProbe = {
            platform: 'github',
            canonicalUrl: 'https://github.com/AudioLab/StreamCodec',
            ok: true,
            hasCodeFiles: true,
            hasWeightFiles: false,
            fileCount: 12,
            spdxLicense: 'MIT'
        };
        const withoutLinked = probe.formatArtifactProbeEvidenceBlock([baseProbe]);
        const withEmptyLinked = probe.formatArtifactProbeEvidenceBlock([{ ...baseProbe, readmeLinkedChecked: true, linkedArtifactProbes: [] }]);
        assert.equal(withoutLinked, withEmptyLinked);
        assert.ok(!withoutLinked.includes('README关联产物'));

        const withHostileAndGood = probe.formatArtifactProbeEvidenceBlock([{
            ...baseProbe,
            readmeLinkedChecked: true,
            linkedArtifactProbes: [
                {
                    platform: 'huggingface',
                    resourceKind: 'model',
                    canonicalUrl: 'https://huggingface.co/AudioLab/StreamCodec-24kHz',
                    ok: true,
                    hasWeightFiles: true,
                    weightExtensions: ['.safetensors', '.exe'],
                    spdxLicense: 'Apache-2.0'
                },
                {
                    platform: 'evil\n[A_HACK]',
                    canonicalUrl: 'https://huggingface.co/bad\nINJECT',
                    ok: true
                }
            ]
        }]);
        assert.match(withHostileAndGood, /README关联产物=\[huggingface:model\] https:\/\/huggingface\.co\/AudioLab\/StreamCodec-24kHz\(权重=检出\(\.safetensors\)，许可证=Apache-2\.0\)/);
        assert.doesNotMatch(withHostileAndGood, /A_HACK|INJECT|\.exe/);
    });

    it('handles readme-linked files-observed, restricted, failed->unknown, honest not-observed, and truncated->unknown with fail-closed scoring', () => {
        const srcText = 'Code and weights: https://github.com/AudioLab/HubRepo';
        const srcHash = crypto.createHash('sha256').update(srcText).digest('hex');
        const codeRes = { type: 'code', originalUrl: 'https://github.com/AudioLab/HubRepo', availability: 'available' };
        const modelRes = { type: 'model', originalUrl: 'https://github.com/AudioLab/HubRepo', availability: 'available' };
        const baseGhProbe = {
            platform: 'github',
            canonicalUrl: 'https://github.com/AudioLab/HubRepo',
            ok: true,
            hasCodeFiles: true,
            hasWeightFiles: false,
            hasDatasetFiles: false,
            fileListingStatus: 'complete',
            treeTruncated: false,
            readmeLinkedChecked: true
        };

        // 1. Linked open HF weights -> files-observed with observedVia & linkedUrl -> score 8.0 (missingDocs)
        const linkedOpenProbe = {
            ...baseGhProbe,
            linkedArtifactProbes: [{
                platform: 'huggingface',
                resourceKind: 'model',
                canonicalUrl: 'https://huggingface.co/AudioLab/HubRepo-Weights',
                ok: true,
                gated: false,
                privateRepo: false,
                hasWeightFiles: true
            }]
        };
        const linkedFact = publicationFacts(modelRes, [linkedOpenProbe]);
        assert.equal(linkedFact.status, 'files-observed');
        assert.equal(linkedFact.observedVia, 'readme-linked-artifact');
        assert.equal(linkedFact.linkedUrl, 'https://huggingface.co/AudioLab/HubRepo-Weights');
        assert.equal(
            publicationScore('方法研究', { resources: [codeRes, modelRes], sourceTextSha256: srcHash }, srcText, [linkedOpenProbe], null, () => true).score,
            8
        );

        // 2. Linked GATED HF weights -> restricted -> non-blocking honest degradation: 0 credit for model (partial score 6.0 from open code only)
        const linkedGatedProbe = {
            ...baseGhProbe,
            linkedArtifactProbes: [{
                platform: 'huggingface',
                resourceKind: 'model',
                canonicalUrl: 'https://huggingface.co/AudioLab/HubRepo-Gated',
                ok: true,
                gated: true,
                hasWeightFiles: true
            }]
        };
        assert.equal(publicationFacts(modelRes, [linkedGatedProbe]).status, 'restricted');
        assert.equal(
            publicationScore('方法研究', { resources: [codeRes, modelRes], sourceTextSha256: srcHash }, srcText, [linkedGatedProbe], null, () => true).score,
            6
        );
        // Restricted model alone without open code gets 0 open-source score
        assert.equal(
            publicationScore('方法研究', { resources: [modelRes], sourceTextSha256: srcHash }, srcText, [linkedGatedProbe], null, () => true).score,
            0
        );

        // 3. Linked FAILED HF probe -> unknown -> preflightPublication throws PUBLICATION_EVIDENCE_REVIEW
        const linkedFailedProbe = {
            ...baseGhProbe,
            linkedArtifactProbes: [{
                platform: 'huggingface',
                resourceKind: 'model',
                canonicalUrl: 'https://huggingface.co/AudioLab/HubRepo-Err',
                ok: false,
                rateLimited: true
            }]
        };
        assert.equal(publicationFacts(modelRes, [linkedFailedProbe]).status, 'unknown');
        assert.throws(
            () => preflightPublication({ resources: [codeRes, modelRes], sourceTextSha256: srcHash }, srcText, [linkedFailedProbe]),
            { code: 'PUBLICATION_EVIDENCE_REVIEW' }
        );

        // 4. Complete GitHub code repo + readmeLinkedChecked + no weights anywhere -> honest 'not-observed' -> partial score 6.0 (no review crash!)
        const notObservedProbe = { ...baseGhProbe, linkedArtifactProbes: [] };
        assert.equal(publicationFacts(codeRes, [notObservedProbe]).status, 'files-observed');
        assert.equal(publicationFacts(modelRes, [notObservedProbe]).status, 'not-observed');
        assert.equal(
            publicationScore('方法研究', { resources: [codeRes, modelRes], sourceTextSha256: srcHash }, srcText, [notObservedProbe], null, () => true).score,
            6
        );

        // 5. Truncated / html_fallback / unchecked GitHub repo -> MUST remain 'unknown' (fail closed!)
        for (const limitedProbe of [
            { ...notObservedProbe, treeTruncated: true },
            { ...notObservedProbe, fileListingStatus: 'html_fallback' },
            { ...notObservedProbe, fileListingStatus: 'truncated' },
            { ...notObservedProbe, fileListingStatus: 'rate_limited' },
            { ...notObservedProbe, fileListingStatus: 'failed' },
            { ...baseGhProbe, readmeLinkedChecked: false }
        ]) {
            assert.equal(publicationFacts(modelRes, [limitedProbe]).status, 'unknown');
            assert.throws(
                () => preflightPublication({ resources: [codeRes, modelRes], sourceTextSha256: srcHash }, srcText, [limitedProbe]),
                { code: 'PUBLICATION_EVIDENCE_REVIEW' }
            );
        }
    });
});

describe('official git-tree fallback', () => {
    it('supplies a complete commit-bound listing only when verifiable', async () => {
    const commitSha = 'a'.repeat(40), treeSha = 'b'.repeat(40);
    const rateLimitedRequest = async () => makeResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    const optionsFor = files => ({
        githubToken: '',
        validateUrlImpl: mockValidate,
        detectProxyImpl: () => '',
        requestImpl: rateLimitedRequest,
        gitTreeLister: async () => ({ ok: true, commitSha, treeSha, defaultBranch: 'main', files })
    });
    const noCode = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/SiteOnly', optionsFor([
        'README.md', 'docs/guide.md'
    ]));
    assert.equal(noCode.ok, true);
    assert.equal(noCode.fileListingStatus, 'complete');
    assert.equal(noCode.treeTruncated, false);
    assert.equal(noCode.fileCount, 2);
    assert.equal(noCode.hasCodeFiles, false);
    assert.equal(noCode.placeholderSuspected, true);
    assert.equal(noCode.commitSha, commitSha);
    assert.equal(noCode.treeSha, treeSha);
    assert.equal(noCode.revision, commitSha);
    assert.equal(noCode.fileListingSource, 'git-tree');
    assert.equal(noCode.fileListSha256, crypto.createHash('sha256').update(['README.md', 'docs/guide.md'].join('\0')).digest('hex'));
    const noCodeFact = publicationFacts({ type: 'code', originalUrl: 'https://github.com/AudioLab/SiteOnly', availability: 'available' }, [noCode]);
    assert.equal(noCodeFact.limited, false);
    assert.equal(noCodeFact.status, 'placeholder');

    const hasCode = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/CodeAndSite', optionsFor([
        'README.md', 'scripts/train.py'
    ]));
    assert.equal(hasCode.ok, true);
    assert.equal(hasCode.fileListingStatus, 'complete');
    assert.equal(hasCode.hasCodeFiles, true);
    assert.equal(hasCode.placeholderSuspected, false);
    const codeFact = publicationFacts({ type: 'code', originalUrl: 'https://github.com/AudioLab/CodeAndSite', availability: 'available' }, [hasCode]);
    assert.equal(codeFact.limited, false);
    assert.equal(codeFact.status, 'files-observed');

    // Invalid commit binding, unsafe paths and failed listings must stay limited/failed, never forged complete.
    for (const bad of [
        { ok: true, commitSha: 'short', treeSha, files: ['README.md'] },
        { ok: true, commitSha, treeSha, files: ['../outside'] },
        { ok: false, commitSha, treeSha, files: ['README.md'] }
    ]) {
        const failed = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/UnverifiedTree', {
            githubToken: '', validateUrlImpl: mockValidate, detectProxyImpl: () => '',
            requestImpl: rateLimitedRequest,
            gitTreeLister: async () => bad
        });
        assert.equal(failed.ok, false);
        assert.equal(failed.rateLimited, true);
        assert.notEqual(failed.fileListingStatus, 'complete');
    }

    // Subdirectory/tree-ref URLs are not allowed to borrow the whole default-branch tree.
    const subdir = await probe.probeGitHubRepositoryMetadata('https://github.com/AudioLab/SubdirRepo/tree/main/src', {
        githubToken: '', validateUrlImpl: mockValidate, detectProxyImpl: () => '',
        requestImpl: rateLimitedRequest,
        gitTreeLister: async () => ({ ok: true, commitSha, treeSha, files: ['README.md', 'src/train.py'] })
    });
    assert.equal(subdir.ok, false);
    assert.equal(subdir.fileListingStatus, undefined);
});
});
