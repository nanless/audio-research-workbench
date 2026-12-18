'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { ARXIV_CONFIG } = require('../config.js');
const codec = require('./protocol-codec');
const { strictJson } = require('./strict-json');

const CONTRACT = 'daily-version-evidence';
const OFFICIAL_VERSIONED_PDF_CONTRACT = 'daily-version-evidence-official-versioned-pdf';
const OFFICIAL_VERSION_EVIDENCE_CONTRACT = 'official-versioned-pdf-evidence-v1';
const SHA = /^[a-f0-9]{64}$/;
const OFFICIAL_VERSION_EVIDENCE_KEYS = ['abs', 'api', 'candidateId', 'contract', 'html', 'pdf', 'pdfEvidence'];
const OFFICIAL_HTML_URLS = candidateId => [candidateId, candidateId + '/'].map(id => `https://arxiv.org/html/${id}`);
const OFFICIAL_PDF_URLS = id => [id, id + '.pdf'].map(value => `https://arxiv.org/pdf/${value}`);
const ID = /^(\d{4}\.\d{4,5})(?:v[1-9]\d*)?$/;
function check(value, message) {
    if (!value) throw Object.assign(new Error('日更版号核验失败：' + message), {
        code: 'DAILY_VERSION_CONFLICT', retryable: false
    });
}

function candidate(base, value) {
    check(typeof value === 'string' && ID.exec(value)?.[1] === base, '候选编号无效');
    return value;
}

function htmlDeclaration($) {
    const ids = new Set();
    $('head meta[name="citation_arxiv_id"],head meta[name="citation_pdf_url"],head link[rel="canonical"]').each((_, el) => {
        const raw = String($(el).attr('content') || $(el).attr('href') || '').trim();
        const match = raw.match(/^(?:arxiv:|https:\/\/arxiv\.org\/(?:abs|html|pdf)\/)?(\d{4}\.\d{4,5}v[1-9]\d*)(?:\.pdf|\/)?$/i);
        if (match) ids.add(match[1].toLowerCase());
    });
    check(ids.size <= 1, 'HTML 自身声明互相冲突');
    return [...ids][0] || null;
}

// Cache only the deterministic parse of these exact bytes, never an approval.
const parsed = new Map();
function inspectPdf(bytes) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!parsed.has(hash)) {
        const scripts = path.resolve(__dirname, '..');
        // 不把 PDF 经 stdin 管道灌入同步子进程：并发重放下 spawnSync 的 input
        // 管道偶发 EOF 不到达，子进程读 stdin 永远阻塞到 60 秒超时。改为 0600
        // 私有临时文件 + --pdf 显式路径，字节与解析结果不变。
        const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pd-version-evidence-'));
        fs.chmodSync(tmpDir, 0o700);
        let data;
        try {
            const pdfPath = path.join(tmpDir, 'source.pdf');
            fs.writeFileSync(pdfPath, bytes, { mode: 0o600 });
            data = execFileSync('bash', [path.join(scripts, 'python-runtime.sh'), '-B',
                path.join(scripts, 'daily_version_evidence.py'), '--pdf', pdfPath], {
                stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 1024 * 1024,
                env: { PATH: process.env.PATH, PYTHONNOUSERSITE: '1' }
            });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        const evidence = strictJson(data, 'PDF 版号证据');
        if (parsed.size >= 256) parsed.delete(parsed.keys().next().value);
        parsed.set(hash, evidence);
    }
    return structuredClone(parsed.get(hash));
}

function validateOfficialVersionEvidence(evidence, { arxivId, candidateId, pdfBytes } = {}) {
    check(evidence && typeof evidence === 'object' && !Array.isArray(evidence)
        && Object.keys(evidence).sort().join(',') === OFFICIAL_VERSION_EVIDENCE_KEYS.join(','),
    '官方版本化 PDF 证据字段不完整或包含未知字段');
    check(evidence.contract === OFFICIAL_VERSION_EVIDENCE_CONTRACT, '官方版本化 PDF 证据 contract 不符');
    const id = /^(\d{4}\.\d{4,5})(v[1-9]\d*)$/.exec(String(evidence.candidateId || ''));
    check(id && (!arxivId || id[1] === arxivId), '官方版本化 PDF 证据的候选版本与论文编号不符');
    check(!candidateId || evidence.candidateId === candidateId, '官方版本化 PDF 证据与本次候选版本不符');
    const base = id[1];
    const candidate = evidence.candidateId;
    const exact = (value, keys, label) => check(value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).sort().join(',') === keys.slice().sort().join(','), `官方版本化 PDF 证据 ${label} 字段不符`);
    exact(evidence.api, ['url', 'httpStatus', 'totalResults', 'entryId'], 'api');
    check(evidence.api.url === `https://export.arxiv.org/api/query?id_list=${base}`
        && evidence.api.httpStatus === 200 && evidence.api.totalResults === 1
        && evidence.api.entryId === candidate, 'arXiv API 证据不是唯一同一版本');
    exact(evidence.abs, ['url', 'httpStatus', 'metadataId', 'versionedId'], 'abs');
    check(evidence.abs.url === `https://arxiv.org/abs/${candidate}`
        && evidence.abs.httpStatus === 200 && evidence.abs.metadataId === base
        && evidence.abs.versionedId === candidate, 'abs 证据不是同一版本');
    exact(evidence.html, ['baseUrl', 'baseHttpStatus', 'versionedUrl', 'versionedHttpStatus'], 'html');
    check(evidence.html.baseUrl === `https://arxiv.org/html/${base}`
        && evidence.html.versionedUrl === `https://arxiv.org/html/${candidate}`
        && evidence.html.baseHttpStatus === 404 && evidence.html.versionedHttpStatus === 404,
    'HTML 并未同时 404');
    exact(evidence.pdf, ['baseUrl', 'baseHttpStatus', 'baseBytes', 'baseSha256',
        'versionedUrl', 'versionedHttpStatus', 'versionedBytes', 'versionedSha256', 'bytesIdentical'], 'pdf');
    check(evidence.pdf.baseUrl === `https://arxiv.org/pdf/${base}.pdf`
        && evidence.pdf.versionedUrl === `https://arxiv.org/pdf/${candidate}.pdf`
        && evidence.pdf.baseHttpStatus === 200 && evidence.pdf.versionedHttpStatus === 200
        && evidence.pdf.bytesIdentical === true, 'base/版本化 PDF 证据不完整');
    check(Number.isSafeInteger(evidence.pdf.baseBytes) && evidence.pdf.baseBytes >= 5
        && Number.isSafeInteger(evidence.pdf.versionedBytes)
        && evidence.pdf.versionedBytes === evidence.pdf.baseBytes
        && SHA.test(String(evidence.pdf.baseSha256 || ''))
        && evidence.pdf.baseSha256 === evidence.pdf.versionedSha256,
    'PDF 字节或 SHA 不一致');
    exact(evidence.pdfEvidence, ['firstPage', 'xmp'], 'pdfEvidence');
    check(Array.isArray(evidence.pdfEvidence.firstPage) && evidence.pdfEvidence.firstPage.length === 0
        && Array.isArray(evidence.pdfEvidence.xmp) && evidence.pdfEvidence.xmp.length === 0,
    'PDF 无版号证据不成立');
    if (pdfBytes !== undefined) {
        check(Buffer.isBuffer(pdfBytes) && pdfBytes.length === evidence.pdf.baseBytes
            && createHash('sha256').update(pdfBytes).digest('hex') === evidence.pdf.baseSha256
            && isDeepStrictEqual(evidence.pdfEvidence, inspectPdf(pdfBytes)),
        '官方版本化 PDF 证据与封存字节不符');
    }
    return evidence;
}

function officialVersionRequests(candidateId, rawTextUrl, pdfUrl) {
    const html = `https://arxiv.org/html/${candidateId}`;
    const htmlFinal = rawTextUrl || null;
    check(htmlFinal === null || OFFICIAL_HTML_URLS(candidateId).includes(htmlFinal),
        '无版号 PDF 的 HTML 请求地址不符');
    check(OFFICIAL_PDF_URLS(candidateId).includes(String(pdfUrl || '')), '无版号 PDF 的版本化地址不符');
    return { html, htmlFinal, pdf: `https://arxiv.org/pdf/${candidateId}.pdf`, pdfFinal: pdfUrl };
}

function buildOfficialVersionedPdfEvidence({ base, candidateId, officialVersionEvidence, rawText, pdf, pdfEvidence }) {
    candidate(base, candidateId);
    check(pdf && Buffer.isBuffer(pdf.bytes) && pdf.sourceId === candidateId, '无版号 PDF 未绑定官方版本化来源');
    check(rawText && rawText.source !== 'html', '无版号 PDF 证据不能来自 HTML');
    validateOfficialVersionEvidence(officialVersionEvidence, { arxivId: base, candidateId, pdfBytes: pdf.bytes });
    check(pdfEvidence && Array.isArray(pdfEvidence.firstPage) && pdfEvidence.firstPage.length === 0
        && Array.isArray(pdfEvidence.xmp) && pdfEvidence.xmp.length === 0
        && isDeepStrictEqual(pdfEvidence, officialVersionEvidence.pdfEvidence),
    '无版号 PDF 的文档版号证据与官方证据不符');
    return codec.record(OFFICIAL_VERSIONED_PDF_CONTRACT, {
        candidateId,
        resolvedId: candidateId,
        htmlId: null,
        pdf: structuredClone(pdfEvidence),
        requests: officialVersionRequests(candidateId, rawText?.url || null, pdf.url),
        officialVersionEvidence: structuredClone(officialVersionEvidence),
    });
}

async function bufferOf(response) {
    if (!response || response.status !== 200) {
        try { await response?.body?.cancel(); } catch (_) { /* 非成功响应无正文 */ }
        return null;
    }
    const limit = ARXIV_CONFIG.arxivPdfMaxBytes || 50 * 1024 * 1024;
    if (!response.body || typeof response.body.getReader !== 'function') {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > limit) throw new Error('官方版本化 PDF 证据响应超过大小上限');
        return buffer;
    }
    const reader = response.body.getReader();
    const chunks = []; let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value); total += chunk.length;
            if (total > limit) throw new Error('官方版本化 PDF 证据响应超过大小上限');
            chunks.push(chunk);
        }
    } finally { if (reader.releaseLock) reader.releaseLock(); }
    return Buffer.concat(chunks, total);
}

async function collectOfficialVersionedPdfEvidence({ arxivId, candidateId, pdfBytes, pdfEvidence, rawText,
    versionedPdf = null, fetchImpl = null, dispatcher = null } = {}) {
    const id = /^(\d{4}\.\d{4,5})(v[1-9]\d*)$/.exec(String(candidateId || ''));
    if (!id || id[1] !== arxivId || !Buffer.isBuffer(pdfBytes) || pdfBytes.length < 5
        || pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-'
        || !rawText || rawText.source === 'html' || rawText.htmlAvailability !== 'permanent_miss'
        || !pdfEvidence || Array.isArray(pdfEvidence) || typeof pdfEvidence !== 'object'
        || !Array.isArray(pdfEvidence.firstPage) || pdfEvidence.firstPage.length
        || !Array.isArray(pdfEvidence.xmp) || pdfEvidence.xmp.length) return null;
    const base = id[1];
    const impl = fetchImpl || fetch;
    const timeoutMs = ARXIV_CONFIG.arxivFetchTimeoutMs || 60000;
    const pdfTimeoutMs = ARXIV_CONFIG.arxivPdfFetchTimeoutMs || 180000;
    const actualDispatcher = fetchImpl ? dispatcher
        : (dispatcher || require('./deep-arxiv-source-fetch.js').getArxivFetchDispatcher());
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
        const apiUrl = `https://export.arxiv.org/api/query?id_list=${base}`;
        const apiResponse = await request(apiUrl);
        const apiStatus = apiResponse.status;
        const apiBytes = await bufferOf(apiResponse);
        if (apiStatus !== 200 || !apiBytes) return null;
        const apiXml = apiBytes.toString('utf8');
        const total = Number((apiXml.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/) || [])[1]);
        const entries = [...apiXml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(match => match[1]);
        if (total !== 1 || entries.length !== 1) return null;
        const entryId = (entries[0].match(/<id>\s*(https?:\/\/arxiv\.org\/abs\/([^<\s]+))\s*<\/id>/) || [])[2];
        if (entryId !== id[0] || !entries[0].includes(`https://arxiv.org/pdf/${candidateId}`)) return null;

        const absUrl = `https://arxiv.org/abs/${candidateId}`;
        const absResponse = await request(absUrl);
        const absStatus = absResponse.status;
        const absBytes = await bufferOf(absResponse);
        if (absStatus !== 200 || !absBytes) return null;
        const absHtml = absBytes.toString('utf8');
        const metadata = (absHtml.match(/<meta[^>]*name=["']citation_arxiv_id["'][^>]*content=["']([^"']+)["']/i)
            || absHtml.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']citation_arxiv_id["']/i) || [])[1];
        if (metadata !== base || !absHtml.includes(`/abs/${id[0]}`)) return null;

        const htmlBaseUrl = `https://arxiv.org/html/${base}`;
        const htmlVersionedUrl = `https://arxiv.org/html/${id[0]}`;
        const htmlBaseResponse = await request(htmlBaseUrl);
        const htmlBaseStatus = htmlBaseResponse.status;
        try { await htmlBaseResponse.body?.cancel(); } catch (_) { /* 非 200 正文 */ }
        const htmlVersionedResponse = await request(htmlVersionedUrl);
        const htmlVersionedStatus = htmlVersionedResponse.status;
        try { await htmlVersionedResponse.body?.cancel(); } catch (_) { /* 非 200 正文 */ }
        if (htmlBaseStatus !== 404 || htmlVersionedStatus !== 404) return null;

        const pdfBaseUrl = `https://arxiv.org/pdf/${base}.pdf`;
        const pdfVersionedUrl = `https://arxiv.org/pdf/${id[0]}.pdf`;
        const pdfBaseResponse = await request(pdfBaseUrl, pdfTimeoutMs);
        const pdfBaseStatus = pdfBaseResponse.status;
        const baseBytes = await bufferOf(pdfBaseResponse);
        if (pdfBaseStatus !== 200 || !baseBytes || baseBytes.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
        let versionedBytes = null;
        let pdfVersionedStatus = null;
        if (versionedPdf) {
            if (versionedPdf.sourceId !== id[0] || !Buffer.isBuffer(versionedPdf.bytes)
                || !versionedPdf.bytes.equals(pdfBytes) || !/^https:\/\/arxiv\.org\/pdf\//.test(String(versionedPdf.url || ''))) return null;
            versionedBytes = versionedPdf.bytes;
            pdfVersionedStatus = 200;
        } else {
            const pdfVersionedResponse = await request(pdfVersionedUrl, pdfTimeoutMs);
            pdfVersionedStatus = pdfVersionedResponse.status;
            versionedBytes = await bufferOf(pdfVersionedResponse);
        }
        if (pdfVersionedStatus !== 200 || !versionedBytes || versionedBytes.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
        if (!baseBytes.equals(versionedBytes) || !baseBytes.equals(pdfBytes)) return null;
        const evidence = {
            contract: OFFICIAL_VERSION_EVIDENCE_CONTRACT,
            candidateId: id[0],
            api: { url: apiUrl, httpStatus: 200, totalResults: 1, entryId: id[0] },
            abs: { url: absUrl, httpStatus: 200, metadataId: base, versionedId: id[0] },
            html: { baseUrl: htmlBaseUrl, baseHttpStatus: htmlBaseStatus,
                versionedUrl: htmlVersionedUrl, versionedHttpStatus: htmlVersionedStatus },
            pdf: { baseUrl: pdfBaseUrl, baseHttpStatus: pdfBaseStatus,
                baseBytes: baseBytes.length, baseSha256: createHash('sha256').update(baseBytes).digest('hex'),
                versionedUrl: pdfVersionedUrl, versionedHttpStatus: pdfVersionedStatus,
                versionedBytes: versionedBytes.length,
                versionedSha256: createHash('sha256').update(versionedBytes).digest('hex'),
                bytesIdentical: true },
            pdfEvidence: { firstPage: [], xmp: [] }
        };
        validateOfficialVersionEvidence(evidence, { arxivId, candidateId, pdfBytes });
        return evidence;
    } catch (_error) {
        return null;
    }
}

function buildVersionEvidence(base, candidateId, htmlId, pdf, requests) {
    candidate(base, candidateId);
    const ids = new Set([...pdf.firstPage, ...pdf.xmp].map(row => row.id));
    check(ids.size === 1, ids.size ? 'PDF 首页与 XMP 冲突' : 'PDF 未检出版号，待核');
    const resolvedId = candidate(base, [...ids][0]);
    check(resolvedId !== base && (candidateId === base || candidateId === resolvedId), '候选与 PDF 版号不符');
    check(htmlId === null || htmlId === resolvedId, 'HTML 与 PDF 版号不符');
    check(isDeepStrictEqual(Object.keys(requests).sort(), ['html', 'htmlFinal', 'pdf', 'pdfFinal']), '请求字段不完整');
    for (const [field, address] of Object.entries(requests)) {
        if (field === 'htmlFinal' && address === null && !htmlId) continue;
        const kind = field.startsWith('pdf') ? 'pdf' : 'html';
        const allowed = field.endsWith('Final') ? [candidateId, resolvedId] : [candidateId];
        check(allowed.some(id => {
            const url = 'https://arxiv.org/' + kind + '/' + id;
            return address === url || address === url + (kind === 'pdf' ? '.pdf' : '/');
        }), field + ' 指向其他论文或修订版');
    }
    return codec.record(CONTRACT, { candidateId, resolvedId, htmlId, pdf, requests });
}

function verifyBundleVersion(base, candidateId, evidence, manifest, bytes) {
    if (evidence?.contract === OFFICIAL_VERSIONED_PDF_CONTRACT) {
        check(codec.isCurrentHeader(evidence, OFFICIAL_VERSIONED_PDF_CONTRACT)
            && Object.keys(evidence).sort().join(',') === ['contract', 'schemaFingerprint',
                'candidateId', 'resolvedId', 'htmlId', 'pdf', 'requests', 'officialVersionEvidence']
                .sort().join(','), '官方版本化 PDF 版本证据缺失或格式未知');
        candidate(base, candidateId);
        check(evidence.candidateId === candidateId && evidence.resolvedId === candidateId
            && evidence.htmlId === null, '候选版本与官方版本化 PDF 证据不符');
        const pdfEvidence = inspectPdf(bytes);
        check(isDeepStrictEqual(evidence.pdf, pdfEvidence), '与封存 PDF 重放不符');
        validateOfficialVersionEvidence(evidence.officialVersionEvidence,
            { arxivId: base, candidateId, pdfBytes: bytes });
        check(isDeepStrictEqual(evidence.officialVersionEvidence.pdfEvidence, pdfEvidence),
            '官方版本化 PDF 证据与封存 PDF 重放不符');
        const requests = evidence.requests;
        check(requests && typeof requests === 'object' && !Array.isArray(requests)
            && Object.keys(requests).sort().join(',') === ['html', 'htmlFinal', 'pdf', 'pdfFinal'].sort().join(','),
        '版本证据请求字段不完整');
        check(requests.pdf === `https://arxiv.org/pdf/${candidateId}.pdf`
            && requests.html === `https://arxiv.org/html/${candidateId}`
            && OFFICIAL_PDF_URLS(candidateId).includes(requests.pdfFinal)
            && (requests.htmlFinal === null || OFFICIAL_HTML_URLS(candidateId).includes(requests.htmlFinal)),
        '版本证据请求地址指向其他论文或修订版');
        check(manifest?.text?.source === 'pdf'
            && manifest?.pdf?.url === requests.pdfFinal
            && manifest?.text?.url === requests.pdfFinal
            && manifest?.text?.sourceId === candidateId,
        '官方版本化 PDF 正文来源或地址不符');
        return evidence.resolvedId;
    }
    check(evidence && codec.isCurrentHeader(evidence, CONTRACT), '版本证据缺失或格式未知');
    const expected = buildVersionEvidence(base, candidateId, evidence.htmlId, inspectPdf(bytes), evidence.requests);
    check(isDeepStrictEqual(expected, evidence), '与封存 PDF 重放不符');
    const html = manifest.text.source === 'html';
    check(manifest.pdf.url === evidence.requests.pdfFinal
        && manifest.text.url === (html ? evidence.requests.htmlFinal : evidence.requests.pdfFinal)
        && (html ? evidence.htmlId === expected.resolvedId : !evidence.htmlId)
        && [expected.resolvedId, candidateId].includes(manifest.text.sourceId), '来源地址或正文类型不符');
    return expected.resolvedId;
}

function verifyPublicationVersions({baseId, resolvedId, page, sidecars}) {
    candidate(baseId, resolvedId);
    check(baseId !== resolvedId, '待核版号不能签发');
    const lines = page.split(/\r?\n/);
    const end = lines.indexOf('---', 1);
    check(lines[0] === '---' && end > 1, '页头缺失');
    const abs = 'https://arxiv.org/abs/' + resolvedId;
    const pdf = 'https://arxiv.org/pdf/' + resolvedId + '.pdf';
    const fields = { id: baseId, version: Number(resolvedId.split('v')[1]), versioned_id: resolvedId, abs_url: abs, pdf_url: pdf };
    for (const [key, value] of Object.entries(fields)) {
        const prefix = 'paper_digest_arxiv_' + key + ':';
        const rows = lines.slice(1, end).filter(line => line.startsWith(prefix));
        check(rows.length === 1 && JSON.parse(rows[0].slice(prefix.length)) === value, prefix);
    }
    let hasSource = false;
    for (const match of lines.slice(end + 1).join('\n').matchAll(/https:\/\/arxiv\.org\/(abs|pdf|html)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?![\dv])/g)) {
        if (ID.exec(match[2])?.[1] !== baseId) continue;
        if (match[1] === 'html') {
            if (match[2] !== baseId) check(match[2] === resolvedId, '原图链接显式指向其他版本，须复核');
        } else {
            check(match[2] === resolvedId, '正文原文地址不符');
            hasSource = true;
        }
    }
    check(hasSource, '缺少本篇正文原文地址');
    for (const name of ['citation.json', 'rethink-context.json']) {
        check(typeof sidecars[name] === 'string', name);
        const obj = strictJson(Buffer.from(sidecars[name]), name);
        check(obj.arxivId === baseId && obj.arxivVersionedId === resolvedId && obj.absUrl === abs && obj.pdfUrl === pdf
            && (name !== 'citation.json' || obj.id === resolvedId), name);
    }
    function field(name, pattern, expected) {
        const rows = [...sidecars[name].matchAll(pattern)];
        check(rows.length === 1 && rows[0][1] === expected, name);
    }
    field('citation.bib', /^\s*eprint\s*=\s*\{([^}]+)\}/gmi, resolvedId);
    field('citation.bib', /^\s*url\s*=\s*\{([^}]+)\}/gmi, abs);
    field('citation.ris', /^ID  - (\S+)/gm, resolvedId);
    field('citation.ris', /^UR  - (\S+)/gm, abs);
    field('citation.ris', /^L1  - (\S+)/gm, pdf);
    return true;
}

module.exports = {
    CONTRACT,
    OFFICIAL_VERSIONED_PDF_CONTRACT,
    OFFICIAL_VERSION_EVIDENCE_CONTRACT,
    candidate,
    htmlDeclaration,
    inspectPdf,
    buildVersionEvidence,
    validateOfficialVersionEvidence,
    collectOfficialVersionedPdfEvidence,
    buildOfficialVersionedPdfEvidence,
    verifyBundleVersion,
    verifyPublicationVersions,
};
