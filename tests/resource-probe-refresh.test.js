'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const probe = require('../scripts/lib/public-resource-probe.js');

const MODEL_URL = 'https://huggingface.co/kkcc-x/Alice-Live';
const CODE_URL = 'https://github.com/kkcc-1/Alicization';
const OLD_TRANSIENT = {
    platform: 'huggingface', resourceKind: 'model', url: MODEL_URL, canonicalUrl: MODEL_URL,
    ok: false, status: null, error: 'ECONNRESET'
};
const OLD_OK = {
    platform: 'github', url: CODE_URL, canonicalUrl: CODE_URL,
    ok: true, status: 200, hasCodeFiles: true, fileCount: 12
};

function targetResources() {
    return {
        resources: [
            { type: 'model', originalUrl: MODEL_URL, finalUrl: MODEL_URL, availability: 'temporarily_unreachable' },
            { type: 'code', originalUrl: CODE_URL, finalUrl: CODE_URL, availability: 'available' }
        ]
    };
}

describe('显式 temporarily_unreachable 资源重探', () => {
    it('真实 200 新探针恢复可达并保留旧探针历史，只重探目标 URL', async () => {
        const calls = [];
        const fresh = {
            platform: 'huggingface', resourceKind: 'model', url: MODEL_URL, canonicalUrl: MODEL_URL,
            ok: true, status: 200, hasWeightFiles: true, fileCount: 4
        };
        const result = await probe.refreshTemporarilyUnreachableResourceProbes(
            targetResources(), [OLD_TRANSIENT, OLD_OK], {
                refreshedAt: '2026-12-19T01:00:00.000Z',
                probeRepositoryArtifactsDetailed: async (url, options) => {
                    calls.push({ url, options });
                    return fresh;
                }
            }
        );
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, MODEL_URL);
        assert.deepEqual(calls[0].options.requestedTypes, ['model']);
        assert.equal(result.refreshed, 1);
        assert.equal(result.probes.length, 2);
        assert.deepEqual(result.probes[0], fresh);
        assert.deepEqual(result.probes[1], OLD_OK);
        assert.equal(result.history.length, 1);
        assert.equal(result.history[0].accepted, true);
        assert.equal(result.history[0].outcome, 'reachable_200');
        assert.deepEqual(result.history[0].previousProbes, [OLD_TRANSIENT]);
        assert.deepEqual(result.history[0].freshProbe, fresh);
        assert.deepEqual(result.history[0].requestedTypes, ['model']);
    });

    it('稳定 401/404/410 不可达可记录为复验状态并保留旧失败史', async () => {
        for (const status of [401, 404, 410]) {
            const fresh = {
                platform: 'huggingface', resourceKind: 'model', url: MODEL_URL, canonicalUrl: MODEL_URL,
                ok: false, status, error: 'huggingface_probe_failed'
            };
            const result = await probe.refreshTemporarilyUnreachableResourceProbes(
                targetResources(), [OLD_TRANSIENT, OLD_OK], {
                    probeRepositoryArtifactsDetailed: async () => fresh
                }
            );
            assert.equal(result.refreshed, 1);
            assert.deepEqual(result.probes[0], fresh);
            assert.equal(result.history[0].accepted, true);
            assert.equal(result.history[0].outcome, 'stable_unavailable');
            assert.deepEqual(result.history[0].previousProbes, [OLD_TRANSIENT]);
            assert.deepEqual(result.history[0].freshProbe, fresh);
        }
    });

    it('仍瞬时失败（连接重置/超时/可重试 5xx）保持原 probes，不当成可用', async () => {
        const outcomes = [
            { platform: 'huggingface', resourceKind: 'model', url: MODEL_URL, canonicalUrl: MODEL_URL,
                ok: false, status: null, error: 'ECONNRESET', retryable: true },
            { platform: 'huggingface', resourceKind: 'model', url: MODEL_URL, canonicalUrl: MODEL_URL,
                ok: false, status: 503, error: 'service_unavailable', retryable: true }
        ];
        for (const fresh of outcomes) {
            const result = await probe.refreshTemporarilyUnreachableResourceProbes(
                targetResources(), [OLD_TRANSIENT, OLD_OK], {
                    probeRepositoryArtifactsDetailed: async () => fresh
                }
            );
            assert.equal(result.refreshed, 0);
            assert.deepEqual(result.probes, [OLD_TRANSIENT, OLD_OK]);
            assert.equal(result.history[0].accepted, false);
            assert.equal(result.history[0].outcome, 'transient');
            assert.deepEqual(result.history[0].previousProbes, [OLD_TRANSIENT]);
            assert.deepEqual(result.history[0].freshProbe, fresh);
        }
        const thrown = await probe.refreshTemporarilyUnreachableResourceProbes(
            targetResources(), [OLD_TRANSIENT, OLD_OK], {
                probeRepositoryArtifactsDetailed: async () => { throw Object.assign(new Error('deadline'), { code: 'TIMEOUT' }); }
            }
        );
        assert.equal(thrown.refreshed, 0);
        assert.deepEqual(thrown.probes, [OLD_TRANSIENT, OLD_OK]);
        assert.equal(thrown.history[0].accepted, false);
        assert.equal(thrown.history[0].outcome, 'transient');
        assert.equal(thrown.history[0].reason, 'TIMEOUT');
    });

    it('伪造/缺证结果仍拒绝：缺 URL、主机/平台不符、非 200 ok、缺状态或非整数状态', async () => {
        const forged = [
            null,
            {},
            { platform: 'huggingface', ok: true, status: 200 },
            { platform: 'github', url: MODEL_URL, canonicalUrl: MODEL_URL, ok: true, status: 200 },
            { platform: 'huggingface', url: 'https://evil.example/kkcc-x/Alice-Live', canonicalUrl: 'https://evil.example/kkcc-x/Alice-Live', ok: true, status: 200 },
            { platform: 'huggingface', url: MODEL_URL, canonicalUrl: MODEL_URL, ok: true, status: 201 },
            { platform: 'huggingface', url: MODEL_URL, canonicalUrl: MODEL_URL, ok: true },
            { platform: 'huggingface', url: MODEL_URL, canonicalUrl: MODEL_URL, ok: true, status: '200' },
            { platform: 'huggingface', url: MODEL_URL, canonicalUrl: MODEL_URL, ok: false, status: 404, retryable: true }
        ];
        for (const fresh of forged) {
            const result = await probe.refreshTemporarilyUnreachableResourceProbes(
                targetResources(), [OLD_TRANSIENT, OLD_OK], {
                    probeRepositoryArtifactsDetailed: async () => fresh
                }
            );
            assert.equal(result.refreshed, 0, JSON.stringify(fresh));
            assert.deepEqual(result.probes, [OLD_TRANSIENT, OLD_OK]);
            assert.equal(result.history[0].accepted, false);
            assert.equal(result.history[0].outcome, fresh === null ? 'invalid'
                : (fresh.ok === false && fresh.retryable === true ? 'transient' : 'invalid'), JSON.stringify(fresh));
        }
    });
});
