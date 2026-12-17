'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Config = require('../scripts/config.js');
const daily = require('../scripts/lib/daily-fresh-source-plan.js');
const skip = require('../scripts/lib/daily-source-skip.js');
const versionSkip = require('../scripts/lib/daily-source-version-skip.js');

const ID = '2612.90001', CANDIDATE = ID + 'v1';
const PDF = Buffer.from('%PDF-1.7\nbounded source version skip fixture\n');
const apiXml = (entry = CANDIDATE) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
<opensearch:totalResults>1</opensearch:totalResults><entry><id>https://arxiv.org/abs/${entry}</id>
<link href="https://arxiv.org/pdf/${entry}" rel="related" type="application/pdf"/></entry></feed>`;
const absHtml = `<html><head><meta name="citation_arxiv_id" content="${ID}"></head><body><a href="/abs/${CANDIDATE}">v1</a></body></html>`;

function responseFor(url, state = {}) {
    if (url.startsWith('https://export.arxiv.org/api/query')) return new Response(state.apiXml || apiXml(), { status: 200 });
    if (url === `https://arxiv.org/abs/${CANDIDATE}`) return new Response(state.absHtml || absHtml, { status: 200 });
    if (url === `https://arxiv.org/html/${ID}`) return new Response('', { status: state.htmlBaseStatus ?? 404 });
    if (url === `https://arxiv.org/html/${CANDIDATE}`) return new Response('', { status: state.htmlVersionedStatus ?? 404 });
    if (url === `https://arxiv.org/pdf/${ID}.pdf`) return new Response(state.basePdf || PDF, { status: 200, headers: { 'content-type': 'application/pdf' } });
    if (url === `https://arxiv.org/pdf/${CANDIDATE}.pdf`) return new Response(state.versionedPdf || PDF, { status: 200, headers: { 'content-type': 'application/pdf' } });
    throw new Error(`unexpected fetch ${url}`);
}

function collect(overrides = {}) {
    const state = overrides.state || {};
    return versionSkip.collectVersionEvidenceUnavailable({
        arxivId: ID, candidateId: CANDIDATE, pdfBytes: PDF, pdfEvidence: { firstPage: [], xmp: [] },
        rawText: { source: 'unavailable', htmlAvailability: 'permanent_miss' },
        fetchImpl: async url => responseFor(url, state), ...overrides.options
    });
}

function ev() {
    return {
        contract: versionSkip.CONTRACT, candidateId: CANDIDATE,
        api: { url: `https://export.arxiv.org/api/query?id_list=${ID}`, httpStatus: 200, totalResults: 1, entryId: CANDIDATE },
        abs: { url: `https://arxiv.org/abs/${CANDIDATE}`, httpStatus: 200, metadataId: ID, versionedId: CANDIDATE },
        html: { baseUrl: `https://arxiv.org/html/${ID}`, baseHttpStatus: 404,
            versionedUrl: `https://arxiv.org/html/${CANDIDATE}`, versionedHttpStatus: 404 },
        pdf: { baseUrl: `https://arxiv.org/pdf/${ID}.pdf`, baseHttpStatus: 200,
            baseBytes: PDF.length, baseSha256: require('node:crypto').createHash('sha256').update(PDF).digest('hex'),
            versionedUrl: `https://arxiv.org/pdf/${CANDIDATE}.pdf`, versionedHttpStatus: 200,
            versionedBytes: PDF.length, versionedSha256: require('node:crypto').createHash('sha256').update(PDF).digest('hex'),
            bytesIdentical: true },
        pdfEvidence: { firstPage: [], xmp: [] }
    };
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-version-skip-'));
    const previous = Config.FILES.dailyFreshSourceRunsDir;
    Config.FILES.dailyFreshSourceRunsDir = path.join(root, 'daily-runs');
    t.after(() => { Config.FILES.dailyFreshSourceRunsDir = previous; fs.rmSync(root, { recursive: true, force: true }); });
    return root;
}

function planFor(ids) {
    return daily.createDailyFreshSourcePlan({ batchDate: '2026-12-17', batchId: 'version-skip-test',
        bindCandidateVersions: true, papers: ids.map(id => ({ arxivId: id + 'v1' })) });
}

test('版号不可用跳过正例：官方 API/abs 唯一同版本、双 HTML 404、base/v1 PDF 字节一致且无版号', async () => {
    const evidence = await collect();
    assert.ok(evidence);
    assert.equal(evidence.candidateId, CANDIDATE);
    assert.equal(evidence.api.entryId, CANDIDATE);
    assert.equal(evidence.html.baseHttpStatus, 404);
    assert.equal(evidence.html.versionedHttpStatus, 404);
    assert.equal(evidence.pdf.bytesIdentical, true);
    assert.deepEqual(evidence.pdfEvidence, { firstPage: [], xmp: [] });
    assert.equal(versionSkip.validateEvidence(evidence, { arxivId: ID }).candidateId, CANDIDATE);
});

test('版号不可用跳过负例：API 非唯一、abs 不同版、HTML 可用、PDF 字节不同、PDF 有版号、缺字段均拒绝', async () => {
    assert.equal(await collect({ state: { apiXml: apiXml().replace('</feed>', '<entry><id>https://arxiv.org/abs/2612.90001v2</id></entry></feed>') } }), null);
    assert.equal(await collect({ state: { apiXml: apiXml(ID + 'v2') } }), null);
    assert.equal(await collect({ state: { absHtml: absHtml.replace('/abs/' + CANDIDATE, '/abs/' + ID + 'v2') } }), null);
    assert.equal(await collect({ state: { htmlBaseStatus: 200 } }), null);
    assert.equal(await collect({ state: { htmlVersionedStatus: 500 } }), null);
    assert.equal(await collect({ state: { basePdf: Buffer.from(PDF.toString() + 'extra') } }), null);
    assert.equal(await collect({ options: { pdfEvidence: { firstPage: [{ id: CANDIDATE }], xmp: [] } } }), null);
    assert.equal(await collect({ options: { pdfBytes: Buffer.from('%PDF-other') } }), null);
    assert.equal(await collect({ options: { rawText: { source: 'html', htmlAvailability: 'available' } } }), null);
    const missing = ev(); delete missing.pdf.baseSha256;
    assert.throws(() => versionSkip.validateEvidence(missing, { arxivId: ID }), /字段/);
    const conflict = ev(); conflict.api.totalResults = 2;
    assert.throws(() => versionSkip.validateEvidence(conflict, { arxivId: ID }), /唯一/);
});

test('第二条有界跳过写入 daily-source-skips：旧 404 记录格式仍兼容，拒绝缺失/错配证据与超限', t => {
    fixture(t);
    const plan = planFor([ID, '2612.90002']);
    const item = { arxivId: ID, errorCode: skip.VERSION_EVIDENCE_UNAVAILABLE,
        reason: skip.VERSION_SKIP_REASON, message: 'arXiv 官方 PDF 未检出版号且无 HTML 版，按用户授权有界跳过待核：' + ID,
        evidence: ev() };
    const record = skip.writeDailySourceSkips(plan, [item]);
    assert.equal(record.count, 1);
    assert.equal(record.papers[0].errorCode, 'ARXIV_VERSION_EVIDENCE_UNAVAILABLE');
    assert.equal(record.papers[0].evidence.candidateId, CANDIDATE);
    assert.deepEqual(skip.readDailySourceSkips(plan), record);
    assert.equal(skip.isSkippableSourceError({ code: skip.VERSION_EVIDENCE_UNAVAILABLE, evidence: ev() }), false);

    const bad = structuredClone(item); delete bad.evidence.abs;
    assert.throws(() => skip.writeDailySourceSkips(planFor(['2612.90003']), [posted(bad, '2612.90003')]), /版号不可用|证据/);
    const planOne = planFor(['2612.90004']);
    const wrongCandidate = ev(); wrongCandidate.candidateId = '2612.90004v2';
    assert.throws(() => skip.writeDailySourceSkips(planOne, [{ ...item, arxivId: '2612.90004', evidence: wrongCandidate }]), /版本不一致/);
    assert.throws(() => skip.writeDailySourceSkips(planFor([ID, '2612.90002', '2612.90005']),
        [item, { ...item, arxivId: '2612.90002' }, { ...item, arxivId: '2612.90005' }]), /不能超过 2 篇/);
    // 旧记录仍按原字段和 404 规则接受。
    const oldPlan = planFor(['2612.90006']);
    const old = skip.writeDailySourceSkips(oldPlan, [{ arxivId: '2612.90006',
        errorCode: 'ARXIV_PDF_NOT_FOUND', status: 404, message: 'HTTP 404' }]);
    assert.equal(old.papers[0].status, 404);
});

function posted(item, id) { return { ...item, arxivId: id }; }

test('采集失败仅对已核验版号不可用证据归类为跳过，缺失或无效证据仍阻断', t => {
    fixture(t);
    const plan = planFor([ID]);
    const valid = Object.assign(new Error('arXiv 官方 PDF 未检出版号且无 HTML 版，按用户授权有界跳过待核：' + ID), {
        code: skip.VERSION_EVIDENCE_UNAVAILABLE, arxivId: ID, evidence: ev()
    });
    return globalThis.Promise.resolve(daily.captureDailyFreshSources(plan, {
        concurrency: 1, capture: async () => { throw valid; }
    })).then(outcome => {
        assert.equal(outcome.skipped.length, 1);
        assert.equal(outcome.skipped[0].errorCode, skip.VERSION_EVIDENCE_UNAVAILABLE);
        assert.equal(outcome.results.length, 0);
        const bad = Object.assign(new Error('x'), { code: skip.VERSION_EVIDENCE_UNAVAILABLE, arxivId: ID, evidence: {} });
        return assert.rejects(daily.captureDailyFreshSources(plan, { concurrency: 1, capture: async () => { throw bad; } }), /证据无效/);
    });
});
