'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const probe = require('../scripts/lib/public-resource-probe.js');

const URL_OK = 'https://huggingface.co/kkcc-x/Alice-Live';
const PUBLIC_IP = '203.0.113.7';

function validated(url, overrides = {}) {
    return Object.assign(new URL(url), {
        validatedAddress: PUBLIC_IP,
        validatedHostname: 'huggingface.co',
        validationMode: 'global'
    }, overrides);
}

function harness(outcomes) {
    const agents = [];
    const requests = [];
    const dependencies = {
        validateUrlImpl: async () => validated(URL_OK),
        detectProxyImpl: () => 'http://127.0.0.1:7897',
        createAgentImpl: (proxy, target, port, servername) => {
            const agent = { proxy, target, port, servername, destroyed: false, destroy() { agent.destroyed = true; } };
            agents.push(agent);
            return agent;
        },
        requestImpl: (options, callback) => {
            const agent = options.agent;
            requests.push({ target: agent.target, hostname: options.hostname, port: options.port,
                method: options.method, hostHeader: options.headers?.Host });
            const request = new EventEmitter();
            request.destroyed = false;
            request.destroy = () => { request.destroyed = true; };
            request.setTimeout = () => {};
            request.end = () => {
                setImmediate(() => {
                    const outcome = outcomes[agent.target];
                    if (outcome && outcome.error) {
                        request.emit('error', Object.assign(new Error(outcome.error), { code: outcome.error }));
                        return;
                    }
                    const response = new EventEmitter();
                    response.statusCode = outcome?.status ?? 200;
                    response.headers = {};
                    response.destroyed = false;
                    response.destroy = () => { response.destroyed = true; };
                    callback(response);
                });
            };
            return request;
        }
    };
    return { agents, requests, dependencies };
}

describe('资源探针受控 hostname CONNECT 回退', () => {
    it('pinned-IP CONNECT 被重置后，对同一已验 hostname 经同一代理重试一次并保持 Host/SNI，审计两次尝试', async () => {
        const { agents, requests, dependencies } = harness({
            [PUBLIC_IP]: { error: 'ECONNRESET' },
            'huggingface.co': { status: 200 }
        });
        const audits = [];
        const result = await probe.requestPinnedPublicHttps(URL_OK, {
            allowHostnameConnectFallback: true,
            responseBodyMode: 'headers_only',
            onHostnameConnectFallbackAudit: entry => audits.push(entry)
        }, dependencies);
        assert.equal(result.status, 200);
        assert.equal(result.ok, true);
        assert.deepEqual(agents.map(agent => agent.target), [PUBLIC_IP, 'huggingface.co']);
        assert.deepEqual(agents.map(agent => agent.port), [443, 443]);
        assert.deepEqual(agents.map(agent => agent.servername), ['huggingface.co', 'huggingface.co']);
        assert.deepEqual(agents.map(agent => agent.proxy), ['http://127.0.0.1:7897', 'http://127.0.0.1:7897']);
        assert.deepEqual(requests.map(item => item.hostname), ['huggingface.co', 'huggingface.co']);
        assert.deepEqual(requests.map(item => item.hostHeader), ['huggingface.co', 'huggingface.co']);
        assert.deepEqual(audits.map(item => [item.stage, item.attempt, item.targetHost, item.errorCode ?? item.status]), [
            ['pinned_ip_failed', 'pinned_ip', PUBLIC_IP, 'ECONNRESET'],
            ['hostname_connect_succeeded', 'hostname', 'huggingface.co', 200]
        ]);
    });

    it('默认及显式关闭回退时，pinned-IP 失败直接拒绝', async () => {
        for (const options of [{}, { allowHostnameConnectFallback: false }]) {
            const { agents, dependencies } = harness({ [PUBLIC_IP]: { error: 'ECONNRESET' } });
            await assert.rejects(() => probe.requestPinnedPublicHttps(URL_OK, {
                ...options, responseBodyMode: 'headers_only'
            }, dependencies), error => error.code === 'ECONNRESET');
            assert.deepEqual(agents.map(agent => agent.target), [PUBLIC_IP]);
        }
    });

    it('私网/未验 host 由原 URL 校验拒绝，且不发生任何 CONNECT', async () => {
        const { agents, dependencies } = harness({ [PUBLIC_IP]: { error: 'ECONNRESET' } });
        dependencies.validateUrlImpl = async () => { throw new Error('URL 指向非公网 IP: 127.0.0.1'); };
        await assert.rejects(() => probe.requestPinnedPublicHttps(URL_OK, {
            allowHostnameConnectFallback: true
        }, dependencies), /非公网 IP/);
        assert.equal(agents.length, 0);

        const mismatched = harness({ [PUBLIC_IP]: { error: 'ECONNRESET' } });
        mismatched.dependencies.validateUrlImpl = async () => validated(URL_OK, { validatedHostname: 'other.example' });
        await assert.rejects(() => probe.requestPinnedPublicHttps(URL_OK, {
            allowHostnameConnectFallback: true, responseBodyMode: 'headers_only'
        }, mismatched.dependencies), error => error.code === 'ECONNRESET');
        assert.deepEqual(mismatched.agents.map(agent => agent.target), [PUBLIC_IP]);

        const ipHost = harness({ [PUBLIC_IP]: { error: 'ECONNRESET' } });
        ipHost.dependencies.validateUrlImpl = async () => validated('https://8.8.8.8/resource', {
            hostname: '8.8.8.8', validatedHostname: '8.8.8.8'
        });
        await assert.rejects(() => probe.requestPinnedPublicHttps('https://8.8.8.8/resource', {
            allowHostnameConnectFallback: true, responseBodyMode: 'headers_only'
        }, ipHost.dependencies), error => error.code === 'ECONNRESET');
        assert.deepEqual(ipHost.agents.map(agent => agent.target), [PUBLIC_IP]);
    });

    it('TLS 证书/主机名校验错误不触发回退；hostname 尝试失败同样拒绝并保留两次审计', async () => {
        const cert = harness({ [PUBLIC_IP]: { error: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
        await assert.rejects(() => probe.requestPinnedPublicHttps(URL_OK, {
            allowHostnameConnectFallback: true, responseBodyMode: 'headers_only'
        }, cert.dependencies), error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
        assert.deepEqual(cert.agents.map(agent => agent.target), [PUBLIC_IP]);

        const both = harness({
            [PUBLIC_IP]: { error: 'PROXY_CONNECT_CLOSED' },
            'huggingface.co': { error: 'ECONNRESET' }
        });
        const audits = [];
        await assert.rejects(() => probe.requestPinnedPublicHttps(URL_OK, {
            allowHostnameConnectFallback: true,
            responseBodyMode: 'headers_only',
            onHostnameConnectFallbackAudit: entry => audits.push(entry)
        }, both.dependencies), error => error.code === 'ECONNRESET' && error.pinnedIpFailureCode === 'PROXY_CONNECT_CLOSED');
        assert.deepEqual(both.agents.map(agent => agent.target), [PUBLIC_IP, 'huggingface.co']);
        assert.deepEqual(audits.map(item => item.stage), ['pinned_ip_failed', 'hostname_connect_failed']);

        const fallbackCert = harness({
            [PUBLIC_IP]: { error: 'ECONNRESET' },
            'huggingface.co': { error: 'ERR_TLS_CERT_ALTNAME_INVALID' }
        });
        await assert.rejects(() => probe.requestPinnedPublicHttps(URL_OK, {
            allowHostnameConnectFallback: true, responseBodyMode: 'headers_only'
        }, fallbackCert.dependencies), error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
    });
});
