'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const verifyWeb = require('../scripts/verify-web');

const DATE = '2099-03-14';
const OID = 'b'.repeat(40);

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-web-retry-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeManifest(dir, date, slugs) {
    fs.writeFileSync(path.join(dir, `blog-generation-manifest-${date}.json`), JSON.stringify({
        date,
        files: slugs.map(slug => ({ path: `content/posts/${slug}.md` }))
    }));
}

function fakeOkResponse(cb, html) {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.resume = () => {};
    res.destroy = () => {};
    cb(res);
    res.emit('data', Buffer.from(html));
    res.emit('end');
}

test('pinned HTTPS 请求超时（VERIFY_REQUEST_TIMEOUT）必须触发重试并成功恢复', async () => {
    let attempts = 0;
    const sleeps = [];
    const fetched = await verifyWeb.fetchPage('https://public.example.com/posts/2099-03-14/', {
        env: {},
        timeoutMs: 25,
        retryBaseDelayMs: 1,
        random: () => 0.5,
        sleep: async ms => { sleeps.push(ms); },
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        httpsRequestImpl: (_reqOpts, cb) => {
            attempts += 1;
            const req = new EventEmitter();
            req.destroyed = false;
            req.destroy = () => { req.destroyed = true; };
            req.end = () => {
                if (attempts === 1) {
                    // 不响应，触发 requestPinnedHttpsPage 内置 timeoutMs 定时器（VERIFY_REQUEST_TIMEOUT）
                    return;
                }
                fakeOkResponse(cb, '<html><title>2099-03-14 | 音频研究门户</title></html>');
            };
            return req;
        }
    });
    assert.equal(attempts, 2);
    assert.equal(sleeps.length, 1);
    assert.deepEqual(fetched, { status: 200, title: '2099-03-14 | 音频研究门户', finalUrl: null });
});

test('pinned HTTPS 连接提前关闭（VERIFY_PREMATURE_CLOSE）必须触发重试并成功恢复', async () => {
    let attempts = 0;
    const sleeps = [];
    const fetched = await verifyWeb.fetchPage('https://public.example.com/posts/2099-03-14/', {
        env: {},
        retryBaseDelayMs: 1,
        random: () => 0.5,
        sleep: async ms => { sleeps.push(ms); },
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        httpsRequestImpl: (_reqOpts, cb) => {
            attempts += 1;
            const req = new EventEmitter();
            req.destroyed = false;
            req.destroy = () => { req.destroyed = true; };
            req.end = () => {
                if (attempts === 1) {
                    const res = new EventEmitter();
                    res.statusCode = 200;
                    res.headers = {};
                    res.resume = () => {};
                    res.destroy = () => {};
                    cb(res);
                    res.emit('data', Buffer.from('<html><title>partial'));
                    res.emit('close');
                    return;
                }
                fakeOkResponse(cb, '<html><title>2099-03-14 | 音频研究门户</title></html>');
            };
            return req;
        }
    });
    assert.equal(attempts, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.title, '2099-03-14 | 音频研究门户');
});

test('CDN 传播期 404 / 429 按有界次数退避重试，支持自定义 maxRetries 与 sleep', async () => {
    // 1) 404 → 404 → 429 → 200（默认最多 3 次重试 = 共 4 次请求）
    let calls = 0;
    const sleeps = [];
    const recovered = await verifyWeb.fetchPage('https://public.example.com/posts/2099-03-14/', {
        retryBaseDelayMs: 10,
        random: () => 0.5,
        sleep: async ms => { sleeps.push(ms); },
        fetchImpl: async () => {
            calls += 1;
            if (calls <= 2) return { status: 404, text: async () => '<title>404</title>' };
            if (calls === 3) return { status: 429, text: async () => '<title>rate limited</title>' };
            return { status: 200, text: async () => '<title>2099-03-14 | 音频研究门户</title>' };
        }
    });
    assert.equal(calls, 4);
    assert.deepEqual(sleeps, [10, 20, 40]);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.title, '2099-03-14 | 音频研究门户');

    // 2) 持续 404 在自定义 maxRetries=1 时仅请求 2 次并返回 404
    let persistentCalls = 0;
    const persistentSleeps = [];
    const still404 = await verifyWeb.fetchPage('https://public.example.com/posts/2099-03-14/', {
        maxRetries: 1,
        retryBaseDelayMs: 5,
        random: () => 0.5,
        sleep: async ms => { persistentSleeps.push(ms); },
        fetchImpl: async () => {
            persistentCalls += 1;
            return { status: 404, text: async () => '<title>404</title>' };
        }
    });
    assert.equal(persistentCalls, 2);
    assert.deepEqual(persistentSleeps, [5]);
    assert.equal(still404.status, 404);
});

test('VERIFY_POLICY_DENIED 与策略阻断错误绝不重试', async () => {
    const policyErr = Object.assign(new Error('custom policy block'), { code: 'VERIFY_POLICY_DENIED' });
    assert.equal(verifyWeb.isRetryableFetchPageError(policyErr), false);
    assert.equal(
        verifyWeb.isRetryableFetchPageError(Object.assign(new Error('网页核验请求超时 (500ms): https://example.com'), { code: 'VERIFY_REQUEST_TIMEOUT' })),
        true
    );
    assert.equal(
        verifyWeb.isRetryableFetchPageError(Object.assign(new Error('网页核验连接在完整读取前关闭'), { code: 'VERIFY_PREMATURE_CLOSE' })),
        true
    );

    // 1) DNS 解析到私网 IP 时立刻失败且 0 次重试
    let lookupCalls = 0;
    const sleeps = [];
    await assert.rejects(
        verifyWeb.fetchPage('https://rebind.example.com/posts/', {
            env: {},
            maxRetries: 3,
            retryBaseDelayMs: 1,
            sleep: async ms => { sleeps.push(ms); },
            lookupImpl: async () => {
                lookupCalls += 1;
                return [{ address: '169.254.169.254', family: 4 }];
            },
            httpsRequestImpl: () => { throw new Error('must not dial'); }
        }),
        error => error.code === 'VERIFY_POLICY_DENIED' && /非公网 IP/.test(error.message)
    );
    assert.equal(lookupCalls, 1);
    assert.deepEqual(sleeps, []);

    // 2) 非 HTTPS URL 直接以 VERIFY_POLICY_DENIED 失败且不重试
    await assert.rejects(
        verifyWeb.fetchPage('http://example.com/posts/', {
            maxRetries: 3,
            retryBaseDelayMs: 1,
            sleep: async ms => { sleeps.push(ms); }
        }),
        error => error.code === 'VERIFY_POLICY_DENIED'
    );
    assert.deepEqual(sleeps, []);

    // 3) 超过最大重定向次数以 VERIFY_REDIRECT_LIMIT_EXCEEDED 立即停止且不重试
    let redirectCalls = 0;
    await assert.rejects(
        verifyWeb.fetchPage('https://loop.example.com/posts/', {
            env: {},
            maxRetries: 3,
            retryBaseDelayMs: 1,
            sleep: async ms => { sleeps.push(ms); },
            lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
            httpsRequestImpl: (_reqOpts, cb) => {
                redirectCalls += 1;
                const req = new EventEmitter();
                req.destroyed = false;
                req.destroy = () => { req.destroyed = true; };
                req.end = () => {
                    const res = new EventEmitter();
                    res.statusCode = 302;
                    res.headers = { location: 'https://loop.example.com/posts/' };
                    res.resume = () => {};
                    res.destroy = () => {};
                    cb(res);
                };
                return req;
            }
        }),
        error => error.code === 'VERIFY_REDIRECT_LIMIT_EXCEEDED'
    );
    assert.equal(redirectCalls, 6); // 1 initial + 5 hops, 0 outer retries
    assert.deepEqual(sleeps, []);

    // 4) 畸形 Location 重定向头直接抛出 VERIFY_POLICY_DENIED 且 0 次重试
    let malformedCalls = 0;
    await assert.rejects(
        verifyWeb.fetchPage('https://public.example.com/posts/', {
            env: {},
            maxRetries: 3,
            retryBaseDelayMs: 1,
            sleep: async ms => { sleeps.push(ms); },
            lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
            httpsRequestImpl: (_reqOpts, cb) => {
                malformedCalls += 1;
                const req = new EventEmitter();
                req.destroyed = false;
                req.destroy = () => { req.destroyed = true; };
                req.end = () => {
                    const res = new EventEmitter();
                    res.statusCode = 302;
                    res.headers = { location: 'http://[::1' };
                    res.resume = () => {};
                    res.destroy = () => {};
                    cb(res);
                };
                return req;
            }
        }),
        error => error.code === 'VERIFY_POLICY_DENIED' && /重定向目标 URL 不合法/.test(error.message)
    );
    assert.equal(malformedCalls, 1);
    assert.deepEqual(sleeps, []);
});

test('在线页面 HTML 含 <code class="math-fallback"> 时 verify 与 historical 核验均必须失败', async t => {
    assert.equal(verifyWeb.htmlHasMathFallback('<p><code class="math-fallback">x^2</code></p>'), true);
    assert.equal(verifyWeb.htmlHasMathFallback('<code data-k="1" class="expr math-fallback">x</code>'), true);
    assert.equal(verifyWeb.htmlHasMathFallback('<span class="katex">x^2</span>'), false);

    const dir = tempDir(t);
    writeManifest(dir, DATE, [DATE, `${DATE}-bad-math`]);
    const summary = await verifyWeb.verify(DATE, {
        currentDir: dir,
        noWrite: true,
        env: { PAPER_DIGEST_BLOG_URL: 'https://example.com/posts' },
        fetchImpl: async url => ({
            status: 200,
            url,
            text: async () => url.endsWith(`/${DATE}/`)
                ? `<html><title>${DATE} 汇总 | 音频研究门户</title><body><span class="katex">x</span></body></html>`
                : '<html><title>Paper Detail Title | 音频研究门户</title><body><code class="math-fallback">\\badcmd</code></body></html>'
        })
    });
    assert.equal(summary.ok, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.partial, true);
    const bad = summary.results.find(item => item.file.includes('-bad-math'));
    assert.equal(bad.titleOk, true);
    assert.equal(bad.redirectOk, true);
    assert.equal(bad.mathFallback, true);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /math-fallback/);

    // 历史发布事务核验同样拦截 math-fallback
    const pubRoot = path.join(dir, 'publications');
    const pubId = '12345678-1234-4123-8123-123456789def';
    const txDir = path.join(pubRoot, pubId);
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(path.join(txDir, 'plan.json'), JSON.stringify({
        publicationId: pubId,
        planSha256: 'c'.repeat(64),
        files: [{ path: `content/posts/${DATE}-paper.md`, operation: 'modify', sha256: 'd'.repeat(64) }]
    }));
    fs.writeFileSync(path.join(txDir, 'publication.json'), JSON.stringify({
        publicationId: pubId,
        publicationCommit: OID,
        remoteVerifiedOid: OID
    }));
    const { summary: hist } = await verifyWeb.verifyHistoricalPublication(pubId, {
        publicationRoot: pubRoot,
        noWrite: true,
        env: { PAPER_DIGEST_BLOG_URL: 'https://example.com/posts' },
        deploy: { available: true, status: 'completed', conclusion: 'success', jobVerified: true },
        fetchImpl: async url => ({
            status: 200,
            url,
            text: async () => '<html><title>Historical Paper | 音频研究门户</title><code class="math-fallback">\\foo</code></html>'
        })
    });
    assert.equal(hist.ok, 0);
    assert.equal(hist.failed, 1);
    assert.equal(hist.webVerified, false);
    assert.equal(hist.results[0].mathFallback, true);
    assert.equal(hist.results[0].ok, false);
});

test('math-fallback 仅对 date >= 2026-11-26 生效，历史早于 2026-11-26 的页面允许放行', async t => {
    assert.equal(verifyWeb.MATH_FALLBACK_ZERO_SINCE, '2026-11-26');
    assert.equal(verifyWeb.requiresZeroMathFallback('2026-11-25'), false);
    assert.equal(verifyWeb.requiresZeroMathFallback('2026-11-26'), true);
    assert.equal(verifyWeb.requiresZeroMathFallback('2026-12-01'), true);
    assert.equal(verifyWeb.requiresZeroMathFallback(null), false);

    const dir = tempDir(t);
    const preCutoff = '2026-11-25';
    const onCutoff = '2026-11-26';
    writeManifest(dir, preCutoff, [preCutoff, `${preCutoff}-paper`]);
    writeManifest(dir, onCutoff, [onCutoff, `${onCutoff}-paper`]);

    const fallbackFetch = async url => ({
        status: 200,
        url,
        text: async () => `<html><title>${url.includes(preCutoff) ? preCutoff : onCutoff} Paper | 音频研究门户</title><code class="math-fallback">\\legacy</code></html>`
    });

    // 1) verify(date): pre-2026-11-26 允许，2026-11-26 及以后阻断
    const preSummary = await verifyWeb.verify(preCutoff, {
        currentDir: dir,
        noWrite: true,
        env: { PAPER_DIGEST_BLOG_URL: 'https://example.com/posts' },
        fetchImpl: fallbackFetch
    });
    assert.equal(preSummary.ok, 2);
    assert.equal(preSummary.failed, 0);
    assert.equal(preSummary.results.every(r => r.ok && !r.mathFallback), true);

    const onSummary = await verifyWeb.verify(onCutoff, {
        currentDir: dir,
        noWrite: true,
        env: { PAPER_DIGEST_BLOG_URL: 'https://example.com/posts' },
        fetchImpl: fallbackFetch
    });
    assert.equal(onSummary.ok, 0);
    assert.equal(onSummary.failed, 2);
    assert.equal(onSummary.results.every(r => !r.ok && r.mathFallback === true), true);

    // 2) verifyHistoricalPublication: 同时验证 slug 日期与 HTML 发布日期（无日期前缀 slug）
    const pubRoot = path.join(dir, 'publications');
    const pubId = '12345678-1234-4123-8123-123456789abc';
    const txDir = path.join(pubRoot, pubId);
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(path.join(txDir, 'plan.json'), JSON.stringify({
        publicationId: pubId,
        planSha256: 'c'.repeat(64),
        files: [
            { path: 'content/posts/2026-11-25-legacy-paper.md', operation: 'modify', sha256: 'd'.repeat(64) },
            { path: 'content/posts/2026-11-26-modern-paper.md', operation: 'modify', sha256: 'e'.repeat(64) },
            { path: 'content/posts/custom-meta-pre.md', operation: 'modify', sha256: 'f'.repeat(64) },
            { path: 'content/posts/custom-meta-post.md', operation: 'modify', sha256: '0'.repeat(64) }
        ]
    }));
    fs.writeFileSync(path.join(txDir, 'publication.json'), JSON.stringify({
        publicationId: pubId,
        publicationCommit: OID,
        remoteVerifiedOid: OID
    }));
    const { summary: hist } = await verifyWeb.verifyHistoricalPublication(pubId, {
        publicationRoot: pubRoot,
        noWrite: true,
        env: { PAPER_DIGEST_BLOG_URL: 'https://example.com/posts' },
        deploy: { available: true, status: 'completed', conclusion: 'success', jobVerified: true },
        fetchImpl: async url => {
            let meta = '';
            if (url.endsWith('/custom-meta-pre/')) {
                meta = '<meta property="article:published_time" content="2026-11-25T10:00:00+08:00">';
            } else if (url.endsWith('/custom-meta-post/')) {
                meta = '<meta property="article:published_time" content="2026-11-26T10:00:00+08:00">';
            }
            return {
                status: 200,
                url,
                text: async () => `<html><head>${meta}<title>Historical Page | 音频研究门户</title></head><body><code class="math-fallback">\\foo</code></body></html>`
            };
        }
    });
    assert.equal(hist.ok, 2);
    assert.equal(hist.failed, 2);
    const byFile = Object.fromEntries(hist.results.map(item => [path.basename(item.file), item]));
    assert.equal(byFile['2026-11-25-legacy-paper.md'].ok, true);
    assert.equal(byFile['2026-11-26-modern-paper.md'].ok, false);
    assert.equal(byFile['2026-11-26-modern-paper.md'].mathFallback, true);
    assert.equal(byFile['custom-meta-pre.md'].ok, true);
    assert.equal(byFile['custom-meta-post.md'].ok, false);
    assert.equal(byFile['custom-meta-post.md'].mathFallback, true);
});
