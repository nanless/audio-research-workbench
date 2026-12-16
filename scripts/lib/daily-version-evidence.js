'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const codec = require('./protocol-codec');
const { strictJson } = require('./strict-json');

const CONTRACT = 'daily-version-evidence';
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

module.exports = { candidate, htmlDeclaration, inspectPdf, buildVersionEvidence, verifyBundleVersion, verifyPublicationVersions };
