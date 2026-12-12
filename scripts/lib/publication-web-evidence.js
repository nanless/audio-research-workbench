'use strict';

// Read the approved commit, never infer an expected title from the response.
const { createHash } = require('node:crypto');
const { parse } = require('yaml');
const { verifyPublicationVersions } = require('./daily-version-evidence');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const compact = s => String(s).replace(/\s+/g, ' ').trim();
const names = ['citation.json', 'citation.bib', 'citation.ris', 'rethink-context.json'];

function committedExpectations(manifest, pages, oid, readBlobs) {
    if (!/^[a-f0-9]{40}$/.test(oid)) throw new Error('标题核对缺少正式发布提交');
    const files = new Map();
    for (const row of manifest.files) {
        if (row.deleted || row.operation === 'delete') continue;
        if (files.has(row.path)) throw new Error('清单路径重复');
        files.set(row.path, row);
    }
    function read(paths) {
        if (paths.some(p => /[\0\r\n\\]/.test(p) || p.split('/').includes('..'))) throw new Error('提交路径非法');
        const blobs = readBlobs(paths.map(p => oid + ':' + p));
        return paths.map(p => {
            const row = files.get(p);
            const bytes = blobs.get(oid + ':' + p);
            const sha = row?.sha256 || row?.contentSha256;
            if (!row || !bytes || (sha && digest(bytes) !== sha)) throw new Error('发布字节未匹配清单：' + p);
            return bytes.toString('utf8');
        });
    }
    const entries = new Map();
    const versions = new Map(Object.entries(manifest.publicationVersions || {}));
    for (let start = 0; start < pages.length; start += 64) {
        const batch = pages.slice(start, start + 64);
        const contents = read(batch.map(p => p.file));
        const pending = [];
        for (const [idx, item] of batch.entries()) {
            const page = contents[idx];
            const header = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(page);
            const fm = header && parse(header[1], { maxAliasCount: 0, uniqueKeys: true });
            if (typeof fm?.title !== 'string' || !compact(fm.title)) throw new Error('无法确定完整标题：' + item.file);
            const expected = { title: compact(fm.title) };
            entries.set(item.file, expected);
            const baseId = fm.paper_digest_arxiv_id;
            const resolvedId = fm.paper_digest_arxiv_versioned_id;
            if (resolvedId) expected.version = resolvedId;
            const binding = versions.get(item.file);
            if (!Object.hasOwn(fm, 'paper_digest_version_manifest_sha256')) {
                if (versions.has(item.file)) throw new Error('页面缺少已审版号声明');
                continue;
            }
            if (!binding || binding.resolvedId !== resolvedId ||
                binding.sourceManifestSha256 !== fm.paper_digest_version_manifest_sha256) {
                throw new Error('页面版本与已审单篇绑定不一致');
            }
            versions.delete(item.file);
            const parent = manifest.publishedPapers?.filter(p =>
                p.freshRewriteProvenance?.sourceManifestSha256 === fm.paper_digest_version_manifest_sha256);
            if (!/^[a-f0-9]{64}$/.test(fm.paper_digest_version_manifest_sha256) || parent?.length !== 1 ||
                binding.candidateId !== parent[0].arxivId || ![baseId, resolvedId].includes(parent[0].arxivId)) throw new Error('已审版本与来源清单不符');
            const attachments = names.map(name => {
                const ref = fm.paper_digest_sidecars?.[name];
                if (!ref || !/^\/(?!\/)[\w./-]+$/.test(ref.url) || !ref.url.endsWith('/' + name)) throw new Error('引用附件路径无效');
                const path = 'static/' + ref.url.slice(ref.url.indexOf('/client/') + 1);
                if (!ref.url.includes('/client/') || !files.has(path) || files.get(path).sha256 !== ref.sha256) {
                    throw new Error('引用附件摘要或路径未匹配：' + name);
                }
                const url = new URL(ref.url, item.url);
                if (url.origin !== new URL(item.url).origin || url.pathname !== ref.url) throw new Error('引用附件超出发布范围');
                return { path, name, url: url.href, sha256: ref.sha256 };
            });
            if (JSON.stringify(attachments.map(item => item.path).sort()) !== JSON.stringify(binding.attachments)) {
                throw new Error('引用附件集合与单篇绑定不一致');
            }
            expected.attachments = attachments;
            pending.push({ baseId, resolvedId, page, attachments });
        }
        if (pending.length) {
            const texts = read(pending.flatMap(x => x.attachments.map(y => y.path)));
            for (const [index, entry] of pending.entries()) {
                const sidecars = Object.fromEntries(names.map((name, j) => [name, texts[index * names.length + j]]));
                verifyPublicationVersions({ ...entry, sidecars });
            }
        }
    }
    if (versions.size) throw new Error('核验集合缺少已审版号的单篇');
    return entries;
}

function compareVisiblePage(html, title, expected, markers) {
    const titleOk = markers.some(m => compact(title) === expected.title + ' | ' + m);
    const versions = [...html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .matchAll(/<p\b[^>]*\bclass\s*=\s*["']?research-version["']?\s*>\s*引用版本\s+([^<\s]+)/gi)]
        .map(m => m[1]);
    return {
        expectedTitle: expected.title, fullTitleOk: titleOk,
        ...(expected.version ? { expectedVersion: expected.version, actualVersions: versions,
            versionOk: versions.length === 1 && versions[0] === expected.version } : {})
    };
}
// 旧凭证仍由各自的原协议读取。新凭证逐项对照受控文件，不能只改合计数。
function hasPageCoverage(web, files) {
    const paths = files.filter(f => !f.deleted && f.operation !== 'delete'
        && /^content\/posts\/.+\.md$/.test(f.path)).map(f => f.path);
    if (web.pageEvidenceVersion !== 1 || !paths.length || new Set(paths).size !== paths.length
        || web.deploy?.jobVerified !== true || web.deploy?.status !== 'completed'
        || web.deploy?.conclusion !== 'success' || web.partial !== false
        || web.checked !== paths.length || web.expected !== paths.length || web.ok !== paths.length
        || web.failed !== 0 || !Array.isArray(web.results) || web.results.length !== paths.length) return false;
    const targets = new Set(paths);
    return web.results.every(item => {
        if (!item || !targets.delete(item.file) || item.status !== 200 || item.ok !== true
            || item.titleOk !== true || item.fullTitleOk !== true || item.redirectOk !== true
            || !item.expectedTitle || typeof item.title !== 'string'
            || !compact(item.title).startsWith(item.expectedTitle + ' | ')) return false;
        if (typeof item.url !== 'string' || !item.url.endsWith('/' + item.file.slice('content/posts/'.length, -3) + '/')
            || item.finalUrl && item.finalUrl.replace(/\/$/, '') !== item.url.replace(/\/$/, '')) return false;
        if (item.expectedVersion && (item.versionOk !== true || item.actualVersions?.length !== 1
            || item.actualVersions[0] !== item.expectedVersion)) return false;
        if (item.attachmentsRequired || item.attachments) {
            if (!Array.isArray(item.attachments) || item.attachments.length !== names.length) return false;
            return names.every(name => item.attachments.some(f => f.name === name && f.ok === true
                && /^[a-f0-9]{64}$/.test(f.expectedSha256) && f.sha256 === f.expectedSha256));
        }
        return true;
    });
}
module.exports = { committedExpectations, compareVisiblePage, hasPageCoverage };
