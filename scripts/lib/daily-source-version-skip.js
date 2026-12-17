'use strict';

// 受控第二类来源跳过：仅当 arXiv 官方证据明确给出唯一版本、但该 PDF 首页与 XMP
// 都没有 arXiv 版号、且没有 HTML 版时，才允许在日更封存阶段跳过这篇论文。
// 这不是“通过版号校验”：它只把这三类官方证据与失败记录写入 daily-source-skips，
// 论文不会进入分析或发布；缺任一条件或缺字段都返回 null，由调用方保留原阻断。

const crypto = require('node:crypto');
const { ANALYSIS_CONFIG, ARXIV_CONFIG } = require('../config.js');

const CONTRACT = 'daily-source-version-unavailable-evidence-v1';
const SKIP_CODE = 'ARXIV_VERSION_EVIDENCE_UNAVAILABLE';
const VERSIONED = /^(\d{4}\.\d{4,5})(v[1-9]\d*)$/;
const SHA = /^[a-f0-9]{64}$/;
const TIMEOUT_MS = ANALYSIS_CONFIG.arxivFetchTimeoutMs || 60000;
const PDF_TIMEOUT_MS = ANALYSIS_CONFIG.arxivPdfFetchTimeoutMs || 180000;
const PDF_LIMIT = ANALYSIS_CONFIG.arxivPdfMaxBytes || 50 * 1024 * 1024;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

async function bufferOf(response) {
    if (!response || response.status !== 200) {
        try { await response?.body?.cancel(); } catch (_) { /* 非成功响应无正文 */ }
        return null;
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > PDF_LIMIT) throw new Error('证据响应超过大小上限');
        return buffer;
    }
    const reader = response.body.getReader();
    const chunks = []; let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value); total += chunk.length;
            if (total > PDF_LIMIT) throw new Error('证据响应超过大小上限');
            chunks.push(chunk);
        }
    } finally { if (reader.releaseLock) reader.releaseLock(); }
    return Buffer.concat(chunks, total);
}

function versionOf(id) {
    const match = VERSIONED.exec(String(id || ''));
    return match ? { baseId: match[1], candidateId: match[0], version: match[2] } : null;
}

function validateEvidence(evidence, { arxivId, plan } = {}) {
    const fail = message => { throw new Error(`版号不可用跳过证据无效：${message}`); };
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
        || Object.keys(evidence).sort().join(',') !== ['abs', 'api', 'candidateId', 'contract', 'html', 'pdf', 'pdfEvidence'].sort().join(',')) {
        fail('字段不完整或包含未知字段');
    }
    if (evidence.contract !== CONTRACT) fail('contract 不符');
    const id = versionOf(evidence.candidateId);
    if (!id) fail('candidateId 缺少明确修订版');
    if (arxivId && id.baseId !== arxivId) fail('candidateId 与论文编号不符');
    if (plan && Object.hasOwn(plan.sourceExpectations || {}, arxivId || id.baseId)
        && plan.sourceExpectations[arxivId || id.baseId].candidateId !== evidence.candidateId) {
        fail('与本次来源期望的候选版本不一致');
    }
    const keys = (value, expected, label) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)
            || Object.keys(value).sort().join(',') !== expected.slice().sort().join(',')) fail(`${label} 字段不符`);
    };
    if (!evidence.api || evidence.api.url !== `https://export.arxiv.org/api/query?id_list=${id.baseId}`
        || evidence.api.httpStatus !== 200 || evidence.api.totalResults !== 1
        || evidence.api.entryId !== id.candidateId) fail('arXiv API 证据不是唯一同一版本');
    keys(evidence.api, ['url', 'httpStatus', 'totalResults', 'entryId'], 'api');
    if (!evidence.abs || evidence.abs.url !== `https://arxiv.org/abs/${id.candidateId}`
        || evidence.abs.httpStatus !== 200 || evidence.abs.metadataId !== id.baseId
        || evidence.abs.versionedId !== id.candidateId) fail('abs 证据不是同一版本');
    keys(evidence.abs, ['url', 'httpStatus', 'metadataId', 'versionedId'], 'abs');
    if (!evidence.html || evidence.html.baseUrl !== `https://arxiv.org/html/${id.baseId}`
        || evidence.html.versionedUrl !== `https://arxiv.org/html/${id.candidateId}`
        || evidence.html.baseHttpStatus !== 404 || evidence.html.versionedHttpStatus !== 404) fail('HTML 并未同时 404');
    keys(evidence.html, ['baseUrl', 'baseHttpStatus', 'versionedUrl', 'versionedHttpStatus'], 'html');
    if (!evidence.pdf || evidence.pdf.baseUrl !== `https://arxiv.org/pdf/${id.baseId}.pdf`
        || evidence.pdf.versionedUrl !== `https://arxiv.org/pdf/${id.candidateId}.pdf`
        || evidence.pdf.baseHttpStatus !== 200 || evidence.pdf.versionedHttpStatus !== 200
        || evidence.pdf.bytesIdentical !== true) fail('base/v1 PDF 证据不完整');
    keys(evidence.pdf, ['baseUrl', 'baseHttpStatus', 'baseBytes', 'baseSha256',
        'versionedUrl', 'versionedHttpStatus', 'versionedBytes', 'versionedSha256', 'bytesIdentical'], 'pdf');
    if (!Number.isSafeInteger(evidence.pdf.baseBytes) || evidence.pdf.baseBytes < 5
        || !Number.isSafeInteger(evidence.pdf.versionedBytes) || evidence.pdf.versionedBytes !== evidence.pdf.baseBytes
        || !SHA.test(String(evidence.pdf.baseSha256 || '')) || evidence.pdf.baseSha256 !== evidence.pdf.versionedSha256) {
        fail('PDF 字节或 SHA 不一致');
    }
    keys(evidence.pdfEvidence, ['firstPage', 'xmp'], 'pdfEvidence');
    if (!Array.isArray(evidence.pdfEvidence.firstPage) || evidence.pdfEvidence.firstPage.length
        || !Array.isArray(evidence.pdfEvidence.xmp) || evidence.pdfEvidence.xmp.length) fail('PDF 并非无版号证据');
    return evidence;
}

async function collectVersionEvidenceUnavailable({ arxivId, candidateId, pdfBytes, pdfEvidence, rawText,
    versionedPdf = null, fetchImpl = null, dispatcher = null, timeoutMs = TIMEOUT_MS } = {}) {
    const id = versionOf(candidateId);
    if (!id || id.baseId !== arxivId || !Buffer.isBuffer(pdfBytes) || pdfBytes.length < 5
        || pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-'
        || !rawText || rawText.source === 'html' || rawText.htmlAvailability !== 'permanent_miss'
        || !pdfEvidence || Array.isArray(pdfEvidence) || typeof pdfEvidence !== 'object'
        || !Array.isArray(pdfEvidence.firstPage) || pdfEvidence.firstPage.length
        || !Array.isArray(pdfEvidence.xmp) || pdfEvidence.xmp.length) return null;
    const impl = fetchImpl || fetch;
    const actualDispatcher = fetchImpl ? dispatcher : (dispatcher || require('./deep-arxiv-source-fetch.js').getArxivFetchDispatcher());
    const gate = fetchImpl ? null : require('./arxiv-origin-gate.js').sharedArxivOriginGate;
    const request = async (url, limit = timeoutMs) => {
        const doFetch = () => impl(url, {
            headers: { 'User-Agent': ARXIV_CONFIG.userAgent },
            signal: AbortSignal.timeout(limit),
            ...(actualDispatcher ? { dispatcher: actualDispatcher } : {})
        });
        return gate ? gate.run(doFetch) : doFetch();
    };
    try {
        const apiUrl = `https://export.arxiv.org/api/query?id_list=${id.baseId}`;
        const apiResponse = await request(apiUrl);
        const apiStatus = apiResponse.status;
        const apiBytes = await bufferOf(apiResponse);
        if (apiStatus !== 200 || !apiBytes) return null;
        const apiXml = apiBytes.toString('utf8');
        const total = Number((apiXml.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/) || [])[1]);
        const entries = [...apiXml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(match => match[1]);
        if (total !== 1 || entries.length !== 1) return null;
        const entryId = (entries[0].match(/<id>\s*(https?:\/\/arxiv\.org\/abs\/([^<\s]+))\s*<\/id>/) || [])[2];
        if (entryId !== id.candidateId || !entries[0].includes(`https://arxiv.org/pdf/${id.candidateId}`)) return null;

        const absUrl = `https://arxiv.org/abs/${id.candidateId}`;
        const absResponse = await request(absUrl);
        const absStatus = absResponse.status;
        const absBytes = await bufferOf(absResponse);
        if (absStatus !== 200 || !absBytes) return null;
        const absHtml = absBytes.toString('utf8');
        const metadata = (absHtml.match(/<meta[^>]*name=["']citation_arxiv_id["'][^>]*content=["']([^"']+)["']/i)
            || absHtml.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']citation_arxiv_id["']/i) || [])[1];
        if (metadata !== id.baseId || !absHtml.includes(`/abs/${id.candidateId}`)) return null;

        const htmlBaseUrl = `https://arxiv.org/html/${id.baseId}`;
        const htmlVersionedUrl = `https://arxiv.org/html/${id.candidateId}`;
        const htmlBaseResponse = await request(htmlBaseUrl);
        const htmlBaseStatus = htmlBaseResponse.status;
        try { await htmlBaseResponse.body?.cancel(); } catch (_) { /* 非 200 正文 */ }
        const htmlVersionedResponse = await request(htmlVersionedUrl);
        const htmlVersionedStatus = htmlVersionedResponse.status;
        try { await htmlVersionedResponse.body?.cancel(); } catch (_) { /* 非 200 正文 */ }
        if (htmlBaseStatus !== 404 || htmlVersionedStatus !== 404) return null;

        const pdfBaseUrl = `https://arxiv.org/pdf/${id.baseId}.pdf`;
        const pdfVersionedUrl = `https://arxiv.org/pdf/${id.candidateId}.pdf`;
        const pdfBaseResponse = await request(pdfBaseUrl, PDF_TIMEOUT_MS);
        const pdfBaseStatus = pdfBaseResponse.status;
        const baseBytes = await bufferOf(pdfBaseResponse);
        if (pdfBaseStatus !== 200 || !baseBytes || baseBytes.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
        let versionedBytes = null;
        let pdfVersionedStatus = null;
        if (versionedPdf) {
            if (versionedPdf.sourceId !== id.candidateId || !Buffer.isBuffer(versionedPdf.bytes)
                || !versionedPdf.bytes.equals(pdfBytes) || !/^https:\/\/arxiv\.org\/pdf\//.test(String(versionedPdf.url || ''))) return null;
            versionedBytes = versionedPdf.bytes;
            pdfVersionedStatus = 200;
        } else {
            const pdfVersionedResponse = await request(pdfVersionedUrl, PDF_TIMEOUT_MS);
            pdfVersionedStatus = pdfVersionedResponse.status;
            versionedBytes = await bufferOf(pdfVersionedResponse);
        }
        if (pdfVersionedStatus !== 200 || !versionedBytes || versionedBytes.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
        if (!baseBytes.equals(versionedBytes) || !baseBytes.equals(pdfBytes)) return null;
        const evidence = {
            contract: CONTRACT,
            candidateId: id.candidateId,
            api: { url: apiUrl, httpStatus: 200, totalResults: 1, entryId: id.candidateId },
            abs: { url: absUrl, httpStatus: 200, metadataId: id.baseId, versionedId: id.candidateId },
            html: { baseUrl: htmlBaseUrl, baseHttpStatus: htmlBaseStatus,
                versionedUrl: htmlVersionedUrl, versionedHttpStatus: htmlVersionedStatus },
            pdf: { baseUrl: pdfBaseUrl, baseHttpStatus: pdfBaseStatus,
                baseBytes: baseBytes.length, baseSha256: sha256(baseBytes),
                versionedUrl: pdfVersionedUrl, versionedHttpStatus: pdfVersionedStatus,
                versionedBytes: versionedBytes.length, versionedSha256: sha256(versionedBytes),
                bytesIdentical: true },
            pdfEvidence: { firstPage: [], xmp: [] }
        };
        validateEvidence(evidence, { arxivId, plan: null });
        return evidence;
    } catch (_error) {
        return null;
    }
}

module.exports = { CONTRACT, SKIP_CODE, collectVersionEvidenceUnavailable, validateEvidence };
