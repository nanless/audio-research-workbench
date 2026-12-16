'use strict';

// 使用直接来源运行已保存并核验的来源、分析和论文解读记录生成页面文件。
// 当前直接来源主链共用日更发布器；旧 crosswalk 运行的兼容读取由独立恢复适配器处理。

const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const renderer = require('./paper-page-staging.js');
const publicationFiles = require('./publication-file-primitives.js');
const protocols = require('./protocol-codec.js');
const directContext = require('./direct-rewrite-analysis-context.js');

const CONTRACT = 'historical-direct-paper-page-staging-v1';
const VERSION = 1;
const PUBLICATION_SOURCE_CONTRACT = protocols.contract('historical-direct-publication-source');
const PUBLICATION_METADATA_CONTRACT = 'historical-arxiv-publication-metadata';
const PUBLICATION_METADATA_V2_CONTRACT = 'historical-arxiv-publication-metadata-v2';
const MAX_BATCH_ATOM_BYTES = 16 * 1024 * 1024;
const PUBLICATION_FIGURE_DISPLAY_MODES = new Set([
    'source-pdf-full-page',
    'source-pdf-figure-crop',
    'source-pdf-attested-source-page-only'
]);
const PRIOR_PREPRINT_VERSION_RELATION = 'author-prior-preprint-with-different-title';
const PRIOR_PREPRINT_DISCLOSURE_CONTRACT = 'historical-author-prior-preprint-disclosure';
const { AUTHORIZED_PRIOR_PREPRINT_PAPER_ID: PRIOR_PREPRINT_PAPER_ID } = require('./historical-icml-alternate-pdf-source.js');
const HISTORICAL_ARXIV_VERSION_CONTRACT = protocols.contract('arxiv-historical-version-source');
const SHA = /^[a-f0-9]{64}$/;
const rendererShaCache = new Map();
let cachedRendererFileList = null;

function cachedRendererImplementationSha256(dependencies = {}) {
    if (dependencies && (dependencies.rendererImplementationSha256 !== undefined
        || dependencies.readImplementationFile !== undefined)) {
        return renderer.currentRendererImplementationSha256(dependencies);
    }
    const projectRoot = path.resolve(__dirname, '../..');
    const blogBasePath = dependencies?.blogBasePath !== undefined
        ? dependencies.blogBasePath
        : (process.env.PAPER_DIGEST_BLOG_BASE_PATH || '/audio-research-portal');
    try {
        if (!cachedRendererFileList) {
            cachedRendererFileList = renderer.rendererImplementationFiles();
        }
        const statParts = [];
        for (const relativePath of cachedRendererFileList) {
            const st = fs.lstatSync(path.join(projectRoot, ...relativePath.split('/')), { bigint: true });
            statParts.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
        }
        const statSignature = statParts.join('|');
        const hit = rendererShaCache.get(blogBasePath);
        if (hit && hit.statSignature === statSignature) {
            return hit.sha256;
        }
        const computed = renderer.currentRendererImplementationSha256(dependencies);
        rendererShaCache.set(blogBasePath, { statSignature, sha256: computed });
        return computed;
    } catch {
        cachedRendererFileList = null;
        rendererShaCache.delete(blogBasePath);
        return renderer.currentRendererImplementationSha256(dependencies);
    }
}
function resetRendererImplementationShaCache() {
    rendererShaCache.clear();
    cachedRendererFileList = null;
}

class HistoricalDirectPageStagingError extends Error {
    constructor(message) { super(`历史单篇页面生成被拒绝：${message}`); this.code = 'HISTORICAL_DIRECT_PAGE_STAGING_INTEGRITY'; }
}
const fail = message => { throw new HistoricalDirectPageStagingError(message); };
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    return value;
}
const stableHash = value => sha256(JSON.stringify(canonical(value)));
const clone = value => structuredClone(value);

// Both cold readers must accept exactly the paths the writer can produce.
// This only derives names; source, analysis and page/asset qualification remain
// the caller's normal checks. The first path retains the original v1 layout.
function stagingDirectories({ stagingRoot, item, sourceDescriptor,
    rendererImplementationSha256, analysisRecordSha256 }) {
    if (typeof stagingRoot !== 'string' || !path.isAbsolute(stagingRoot)
        || typeof item?.runId !== 'string'
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.runId)
        || typeof rendererImplementationSha256 !== 'string' || !SHA.test(rendererImplementationSha256)
        || typeof analysisRecordSha256 !== 'string' || !SHA.test(analysisRecordSha256)
        || !['arxiv-fresh-fetch', 'conference-local-pdf'].includes(item?.route?.kind)
        || sourceDescriptor?.kind !== item.route.kind) {
        fail('暂存目录必须绑定原运行、来源路线、渲染器和分析 SHA。');
    }
    let segment = 'conference-local';
    if (item.route.kind === 'arxiv-fresh-fetch') {
        if (typeof sourceDescriptor.sourceRunIdentitySha256 !== 'string'
            || !SHA.test(sourceDescriptor.sourceRunIdentitySha256)) {
            fail('arXiv 暂存目录缺少合法的封存来源运行 SHA。');
        }
        segment = sourceDescriptor.sourceRunIdentitySha256;
    }
    const routeDirectory = path.join(stagingRoot, item.runId, segment);
    const rendererDirectory = path.join(routeDirectory, `renderer-${rendererImplementationSha256}`);
    return { routeDirectory, rendererDirectory,
        analysisBoundDirectory: `${rendererDirectory}-analysis-${analysisRecordSha256}` };
}

function exact(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} 必须是对象。`);
    const actual = Object.keys(value).sort(); const expected = [...fields].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail(`${label} 包含未知字段或缺少必需字段。`);
}
function protocolHeader(value, family) {
    let header;
    try { header = protocols.recordHeader(value?.contract,family,value?.schemaFingerprint); }
    catch { fail(`不支持的格式：${family}`); }
    for (const [key, expected] of Object.entries(header)) {
        if (value[key] !== expected) fail(`格式头与原声明不符：${family}`);
    }
    return header;
}
function safeDirectory(value, label, create = false) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) fail(`${label} 必须是绝对目录路径。`);
    const absolute = path.resolve(value); let cursor = path.parse(absolute).root;
    for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part); let stat;
        try { stat = fs.lstatSync(cursor); }
        catch (error) { if (error.code !== 'ENOENT' || !create) throw error; fs.mkdirSync(cursor, { mode: 0o700 }); stat = fs.lstatSync(cursor); }
        if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} 的路径不安全：必须指向目录，且不能包含符号链接：${cursor}`);
    }
    return absolute;
}
function readFile(filename, maximum, label) {
    let fd;
    try {
        const before = fs.lstatSync(filename);
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum) fail(`${label} 不安全：必须是没有符号链接、仅有一个硬链接且大小不超过限制的普通文件。`);
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maximum) fail(`${label} 打开后的文件与先前检查不对应，或文件类型、链接数量、大小不符合要求。`);
        const named = fs.lstatSync(filename);
        if (!opened.isFile() || opened.nlink !== 1 || named.isSymbolicLink() || named.nlink !== 1
            || opened.dev !== named.dev || opened.ino !== named.ino || opened.size !== named.size) fail(`${label} 打开后的文件与当前路径不对应，或文件类型、链接数量、大小不符合要求。`);
        const bytes = fs.readFileSync(fd); const after = fs.fstatSync(fd);
        if (bytes.length !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) fail(`${label} 的读取字节数、文件标识或大小与打开时的记录不一致。`);
        return { bytes, fileSha256: sha256(bytes) };
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function parseJson(bytes, label) {
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail(`${label} 必须使用有效的 UTF-8 编码，且内容必须是有效的 JSON。`); }
}
function pageProjection(item) {
    if (!item || typeof item !== 'object' || !SHA.test(String(item.projectionSha256 || ''))
        || !Array.isArray(item.pages) || !item.pages.length) fail('直接来源论文的目标页面记录缺失、格式无效或没有页面。');
    const seen = new Set(); const pages = item.pages.map(page => {
        exact(page, ['pageKey', 'pagePath', 'primaryUrl', 'cohortDate', 'scope', 'pageContentSha256', 'mapping', 'historicalArxivLink'], '直接来源论文的目标页面记录');
        if (!/^page:[a-f0-9]{64}$/.test(String(page.pageKey || '')) || seen.has(page.pageKey)
            || typeof page.pagePath !== 'string' || !/^content\/posts\/[A-Za-z0-9._/-]+\.md$/.test(page.pagePath)
            || path.posix.normalize(page.pagePath) !== page.pagePath || page.pagePath.split('/').includes('..')
            || typeof page.primaryUrl !== 'string' || !/^https:\/\//.test(page.primaryUrl)
            || !/^\d{4}-\d{2}-\d{2}$/.test(String(page.cohortDate || '')) || !SHA.test(String(page.pageContentSha256 || ''))) {
            fail('目标页面的标识、路径、HTTPS 网址、日期格式或原页面 SHA 无效，或页面标识重复。');
        }
        seen.add(page.pageKey); return { pageKey: page.pageKey, pagePath: page.pagePath, primaryUrl: page.primaryUrl,
            cohortDate: page.cohortDate, pageContentSha256: page.pageContentSha256 };
    }).sort((left, right) => left.pageKey.localeCompare(right.pageKey));
    return { projectionSha256: item.projectionSha256, pages, pageSetSha256: stableHash(pages) };
}
function renderedPath(page) { return path.posix.join('pages', page.pagePath); }
function safeTarget(root, relative, label) {
    const target = path.resolve(root, ...relative.split('/'));
    if (!target.startsWith(`${root}${path.sep}`)) fail(`${label} 的路径越出了当前页面生成目录。`);
    return target;
}
// 只在原签题名是官方题名原字节紧跟 LaTeXML 的 Thanks: 脚注时裁去附注。
// 原始论文对象、作者、Reader 和分析签名不参与改写。源文或元数据漂移会阻断。
function publicationTitle(item, analysis, publication, sourceText, publicationMetadataRoot) {
    const raw = analysis?.title;
    if (item?.route?.kind !== 'arxiv-fresh-fetch' || typeof raw !== 'string' || !raw.includes('Thanks:')) return raw;
    const proof = publication?.metadataSidecar;
    if (!proof || proof.paperId !== item.paperId || item.paperId !== 'arxiv:' + item.route.arxivId
        || !Number.isSafeInteger(proof.generation) || proof.generation < 1
        || typeof sourceText !== 'string' || proof.sourceTextSha256 !== sha256(Buffer.from(sourceText, 'utf8'))) {
        fail('待核历史标题与封存论文、正文或来源代次不一致。');
    }
    const metadata = require('./historical-arxiv-publication-metadata.js');
    const root = safeDirectory(publicationMetadataRoot, '官方出版元数据目录');
    const dir = safeDirectory(metadata.sidecarDirectory(root, item.route.arxivId, proof.generation), '官方出版元数据代次');
    const manifestFile = readFile(path.join(dir, metadata.MANIFEST_NAME), 1048576, '官方出版元数据清单');
    const recordFile = readFile(path.join(dir, metadata.METADATA_NAME), 1048576, '官方出版元数据记录');
    const manifest = parseJson(manifestFile.bytes, '官方出版元数据清单');
    const record = parseJson(recordFile.bytes, '官方出版元数据记录');
    if (manifestFile.fileSha256 !== proof.manifestSha256 || recordFile.fileSha256 !== manifest.metadata?.responseSha256
        || stableHash(record) !== proof.metadataRecordSha256 || manifest.metadata.recordSha256 !== proof.metadataRecordSha256
        || manifest.paperId !== item.paperId || manifest.generation !== proof.generation
        || record.arxivId !== item.route.arxivId || typeof record.title !== 'string' || !record.title.trim()) {
        fail('待核历史标题的官方元数据与封存的来源证明不一致。');
    }
    const title = record.title;
    if (raw === title || !raw.startsWith(title) || !/^ ?Thanks:\s+\S/u.test(raw.slice(title.length))) return raw;
    const opening = sourceText.slice(0, 8192).replace(/\s+/gu, ' ').trim();
    const offset = opening.indexOf(raw);
    if (offset < 0 || offset > 512 || opening.lastIndexOf(raw) !== offset
        || (offset > 0 && opening[offset - 1] !== ' ')) return raw;
    return title;
}

function directPaper(item, analysis) {
    const paper = clone(analysis);
    paper.directPaperId = item.paperId;
    if (item.route?.kind === 'arxiv-fresh-fetch') paper.arxivId = item.route.arxivId;
    else { delete paper.arxivId; paper.id = item.paperId; }
    return paper;
}
function isValidV2BatchSourceName(sourceName, querySourceId) {
    if (typeof sourceName !== 'string' || !sourceName.startsWith('https://export.arxiv.org/api/query?')) {
        return false;
    }
    let parsed;
    try { parsed = new URL(sourceName); } catch { return false; }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'export.arxiv.org' || parsed.pathname !== '/api/query') {
        return false;
    }
    const keys = [...parsed.searchParams.keys()].sort();
    if (keys.length !== 2 || keys[0] !== 'id_list' || keys[1] !== 'max_results') return false;
    const rawIds = parsed.searchParams.get('id_list') || '';
    const ids = rawIds.split(',').map(item => item.trim()).filter(Boolean);
    const maxResults = Number(parsed.searchParams.get('max_results'));
    return ids.length > 0 && ids.includes(querySourceId) && Number.isSafeInteger(maxResults)
        && maxResults === ids.length && maxResults >= 1 && maxResults <= 100;
}
function publicationSourceProof(item, sourceDescriptor, value) {
    if (item?.route?.kind !== 'arxiv-fresh-fetch') {
        if (value !== null && value !== undefined) fail(`论文 ${item?.paperId || 'unknown paper'} 的会议来源不能附带 arXiv 发布来源记录。`);
        return null;
    }
    const hasMetadataSidecar = Object.hasOwn(value || {}, 'metadataSidecar');
    if (!hasMetadataSidecar) fail(`论文 ${item.paperId} 缺少官方论文元数据对应记录。`);
    const header = protocolHeader(value,'historical-direct-publication-source');
    const optionalMetaFields = ['comment', 'journalRef', 'doi', 'venueBadge'].filter(field => Object.hasOwn(value || {}, field));
    exact(value, [...Object.keys(header), 'paperId', 'sourceSnapshotSha256', 'sourceTextSha256',
        'abstract', 'abstractSha256', ...(hasMetadataSidecar ? ['metadataSidecar'] : []), ...optionalMetaFields], `论文 ${item.paperId} 的发布来源记录`);
    if (value.paperId !== item.paperId
        || value.sourceSnapshotSha256 !== sourceDescriptor?.sourceSnapshotSha256
        || value.sourceTextSha256 !== sourceDescriptor?.textSha256
        || typeof value.abstract !== 'string' || !value.abstract.trim() || value.abstract !== value.abstract.trim()
        || optionalMetaFields.some(key => typeof value[key] !== 'string' || !value[key]
            || value[key] !== value[key].trim() || /[\r\0]/.test(value[key]) || Buffer.byteLength(value[key], 'utf8') > 4000)
        || value.abstract.includes('\0') || /\r/.test(value.abstract)
        || Buffer.byteLength(value.abstract, 'utf8') > 200000
        || value.abstractSha256 !== sha256(Buffer.from(value.abstract, 'utf8'))) {
        fail(`论文 ${item.paperId} 的发布来源记录格式无效，或与来源快照、全文及摘要哈希不一致。`);
    }
    if (hasMetadataSidecar) {
        const proof = value.metadataSidecar;
        const isV2 = proof?.contract === PUBLICATION_METADATA_V2_CONTRACT;
        if (isV2) {
            exact(proof, ['contract', 'version', 'paperId', 'manifestSha256', 'atomResponseSha256',
                'batchResponseSha256', 'batchResponseBytes', 'entrySha256', 'entryBytes', 'entryByteStart', 'entryByteEnd',
                'metadataRecordSha256', 'abstractSha256', 'sourceName', 'querySourceId', 'sourceManifestSha256',
                'sourceSnapshotSha256', 'sourceTextSha256', 'sourceId', 'entryVersion', 'entryUpdatedAt', 'publishedAt',
                'observedAt', 'sourceCapturedAt', 'sourceEarliestCapturedAt', 'sourceLatestCapturedAt', 'generation'],
            `论文 ${item.paperId} 的元数据对应记录`);
        } else {
            const metadataHeader = protocolHeader(proof, PUBLICATION_METADATA_CONTRACT);
            exact(proof, [...Object.keys(metadataHeader), 'paperId', 'manifestSha256', 'atomResponseSha256', 'metadataRecordSha256',
                'abstractSha256', 'sourceName', 'querySourceId', 'sourceManifestSha256', 'sourceSnapshotSha256',
                'sourceTextSha256', 'sourceId', 'entryVersion', 'entryUpdatedAt', 'publishedAt', 'observedAt',
                'sourceCapturedAt', 'sourceEarliestCapturedAt', 'sourceLatestCapturedAt', 'generation'], `论文 ${item.paperId} 的元数据对应记录`);
        }
        const sourceVersion = String(proof.sourceId || '').match(/v([1-9]\d*)$/i);
        const sourceNameValid = isV2
            ? isValidV2BatchSourceName(proof.sourceName, proof.querySourceId)
            : proof.sourceName === `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(proof.querySourceId)}&max_results=1`;
        const v2FieldsValid = !isV2 || (
            proof.version === 2
            && SHA.test(String(proof.batchResponseSha256 || ''))
            && proof.atomResponseSha256 === proof.batchResponseSha256
            && SHA.test(String(proof.entrySha256 || ''))
            && Number.isSafeInteger(proof.batchResponseBytes) && proof.batchResponseBytes >= 1 && proof.batchResponseBytes <= MAX_BATCH_ATOM_BYTES
            && Number.isSafeInteger(proof.entryBytes) && proof.entryBytes > 0
            && Number.isSafeInteger(proof.entryByteStart) && proof.entryByteStart >= 0
            && Number.isSafeInteger(proof.entryByteEnd) && proof.entryByteEnd <= proof.batchResponseBytes
            && (proof.entryByteEnd - proof.entryByteStart) === proof.entryBytes
        );
        if (!v2FieldsValid
            || proof.paperId !== item.paperId
            || !Number.isSafeInteger(proof.entryVersion) || proof.entryVersion < 1
            || ![proof.entryUpdatedAt, proof.publishedAt, proof.observedAt, proof.sourceCapturedAt,
                proof.sourceEarliestCapturedAt, proof.sourceLatestCapturedAt]
                .every(item => typeof item === 'string' && Number.isFinite(Date.parse(item))
                    && new Date(item).toISOString() === item)
            || Date.parse(proof.publishedAt) > Date.parse(proof.entryUpdatedAt)
            || Date.parse(proof.entryUpdatedAt) > Date.parse(proof.observedAt)
            || Date.parse(proof.entryUpdatedAt) > Date.parse(proof.sourceEarliestCapturedAt)
            || Date.parse(proof.sourceEarliestCapturedAt) > Date.parse(proof.sourceLatestCapturedAt)
            || sourceVersion && Number(sourceVersion[1]) !== proof.entryVersion
            || !sourceVersion && Date.parse(proof.observedAt) < Date.parse(proof.sourceLatestCapturedAt)
            || ![proof.manifestSha256, proof.atomResponseSha256, proof.metadataRecordSha256,
                proof.abstractSha256, proof.sourceManifestSha256].every(item => SHA.test(String(item || '')))
            || proof.abstractSha256 !== value.abstractSha256
            || proof.sourceManifestSha256 !== sourceDescriptor?.sourceManifestSha256
            || proof.sourceSnapshotSha256 !== value.sourceSnapshotSha256
            || proof.sourceTextSha256 !== value.sourceTextSha256
            || proof.sourceId !== sourceDescriptor?.sourceId
            || proof.generation !== sourceDescriptor?.generation
            || proof.querySourceId !== proof.sourceId
            || !sourceNameValid) {
            fail(`论文 ${item.paperId} 的元数据对应记录格式无效，或其来源、版本、时间和哈希与来源记录不一致。`);
        }
    }
    return clone(value);
}
function sourceProof(item, sourceDescriptor, artifact) {
    if (!sourceDescriptor || sourceDescriptor.paperId !== item.paperId || !SHA.test(String(sourceDescriptor.sourceSnapshotSha256 || ''))
        || !SHA.test(String(sourceDescriptor.textSha256 || '')) || !SHA.test(String(sourceDescriptor.structuredArtifactsSha256 || ''))
        || !artifact || artifact.paperId !== item.paperId || artifact.runId !== item.runId || artifact.route !== item.route.kind
        || artifact.sourceSnapshotSha256 !== sourceDescriptor.sourceSnapshotSha256 || !SHA.test(String(artifact.analysisFileSha256 || ''))
        || !SHA.test(String(artifact.analysisRecordSha256 || ''))) fail(`论文 ${item.paperId} 的来源或分析记录缺失、格式无效，或与目标论文、运行和来源快照不一致。`);
    if (item.route.kind === 'arxiv-fresh-fetch' && (!Number.isSafeInteger(sourceDescriptor.generation)
        || !SHA.test(String(sourceDescriptor.sourceManifestSha256 || '')) || !SHA.test(String(sourceDescriptor.sourceRunIdentitySha256 || ''))
        || artifact.sourceGeneration !== sourceDescriptor.generation || artifact.sourceManifestSha256 !== sourceDescriptor.sourceManifestSha256
        || artifact.sourceRunIdentitySha256 !== sourceDescriptor.sourceRunIdentitySha256)) {
        fail(`论文 ${item.paperId} 的 arXiv 来源生成记录格式无效，或其来源清单、运行记录与分析记录不一致。`);
    }
    return clone(sourceDescriptor);
}
function readerProof(item, analysis, artifact, checks = {}) {
    const assertComplete = checks.assertCompleteAnalysis;
    if (assertComplete !== undefined && typeof assertComplete !== 'function') fail('直接来源分析的完整性检查器必须是函数。');
    if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis) || analysis.directPaperId !== item.paperId
        || typeof analysis.analysis !== 'string' || !analysis.analysis.trim() || typeof analysis.apiReaderArticle !== 'string'
        || !analysis.apiReaderArticle.trim() || !SHA.test(String(analysis.apiReaderArticleSha256 || ''))
        || analysis.apiReaderArticleSha256 !== sha256(Buffer.from(analysis.apiReaderArticle, 'utf8'))
        || stableHash(analysis) !== artifact.analysisRecordSha256) {
        fail(`论文 ${item.paperId} 的分析正文、解读文章或对应记录缺失、格式无效，或哈希不一致。`);
    }
    if (assertComplete) assertComplete(analysis, item);
    return { analysisFileSha256: artifact.analysisFileSha256, analysisRecordSha256: artifact.analysisRecordSha256,
        analysisSha256: sha256(Buffer.from(analysis.analysis, 'utf8')), sourceSnapshotSha256: artifact.sourceSnapshotSha256,
        readerArticleSha256: analysis.apiReaderArticleSha256 };
}
function extractMarkdownImageUrls(markdown) {
    if (typeof markdown !== 'string' || !markdown) return [];
    const urls = [];
    const seen = new Set();
    for (const match of markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const url = match[1].trim();
        if (url && !seen.has(url)) { seen.add(url); urls.push(url); }
    }
    return urls;
}
function expectedPublicationFigureSourceNote(displayMode, pdfPage, figNum) {
    if (displayMode === 'source-pdf-attested-source-page-only') {
        return `原论文 PDF 第 ${pdfPage} 页，本文讨论 Figure ${figNum}（完整原页；图注未完整抽取，以原页为准）`;
    }
    if (displayMode === 'source-pdf-full-page') {
        return `原论文 PDF 第 ${pdfPage} 页，本文讨论 Figure ${figNum}（完整原页）`;
    }
    if (displayMode === 'source-pdf-figure-crop') {
        return `原论文 PDF 第 ${pdfPage} 页 Figure ${figNum}（出版显示裁切）`;
    }
    return null;
}
function matchAssetShaForImageUrl(url, assets) {
    if (typeof url !== 'string' || !url || !Array.isArray(assets)) return null;
    const normalized = url.split('?')[0].split('#')[0];
    for (const entry of assets) {
        const rec = entry?.record || entry;
        if (!rec || typeof rec.path !== 'string' || !SHA.test(String(rec.sha256 || ''))) continue;
        const suffix = rec.path.startsWith('static/') ? rec.path.slice('static/'.length) : rec.path;
        if (normalized.endsWith(`/${suffix}`) || normalized === suffix || normalized === `/${suffix}`) {
            return rec.sha256;
        }
    }
    return null;
}
function sanitizePaperFiguresForReview(figures) {
    if (!Array.isArray(figures) || !figures.length) return null;
    const sanitized = [];
    for (const fig of figures) {
        if (!fig || typeof fig !== 'object' || Array.isArray(fig)) continue;
        const entry = {};
        if (Number.isSafeInteger(fig.ordinal)) entry.ordinal = fig.ordinal;
        for (const field of ['label', 'url', 'kind', 'pdfCropContract', 'inlineSvgRenderContract', 'cropContract']) {
            if (typeof fig[field] === 'string' && fig[field].trim()) entry[field] = fig[field].trim();
        }
        const pdfPage = fig.pdfPage ?? fig.sourcePage ?? fig.pageNumber;
        if (Number.isSafeInteger(pdfPage) && pdfPage >= 1) entry.pdfPage = pdfPage;
        if (Object.keys(entry).length > 0) sanitized.push(entry);
    }
    return sanitized.length ? sanitized : null;
}
function validatePublicationFigureContextEntry(entry, expectedPaperId) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const entryKeys = Object.keys(entry).sort().join('\0');
    if (entryKeys !== ['imageSha256', 'paperId', 'reviewTarget', 'sourceNote'].join('\0')) return false;
    if (entry.paperId !== expectedPaperId || !SHA.test(String(entry.imageSha256 || ''))
        || typeof entry.sourceNote !== 'string' || !entry.sourceNote.trim()) {
        return false;
    }
    const target = entry.reviewTarget;
    if (!target || typeof target !== 'object' || Array.isArray(target)
        || !PUBLICATION_FIGURE_DISPLAY_MODES.has(target.displayMode)
        || !Number.isSafeInteger(target.pdfPage) || target.pdfPage < 1
        || !Number.isSafeInteger(target.targetPrintedFigureNumber) || target.targetPrintedFigureNumber < 1
        || !SHA.test(String(target.originalPdfSha256 || ''))) {
        return false;
    }
    const limited = target.displayMode === 'source-pdf-attested-source-page-only';
    const expectedTargetKeys = limited
        ? ['captionExtractionStatus', 'completeTargetCaption', 'displayMode', 'originalPdfSha256', 'pdfPage', 'targetPrintedFigureNumber']
        : ['completeTargetCaption', 'displayMode', 'originalPdfSha256', 'pdfPage', 'targetPrintedFigureNumber'];
    if (Object.keys(target).sort().join('\0') !== expectedTargetKeys.join('\0')) return false;
    if (limited) {
        if (target.completeTargetCaption !== null) return false;
        if (target.captionExtractionStatus !== 'unavailable' && target.captionExtractionStatus !== 'partial') {
            return false;
        }
    } else if (typeof target.completeTargetCaption !== 'string' || !target.completeTargetCaption.trim()
        || target.completeTargetCaption.length > 16000) {
        return false;
    }
    const expectedNote = expectedPublicationFigureSourceNote(
        target.displayMode, target.pdfPage, target.targetPrintedFigureNumber
    );
    if (!expectedNote || entry.sourceNote !== expectedNote) return false;
    try { directContext.assertNoPersistentFigureFields(entry); } catch { return false; }
    return true;
}
function buildPageReviewContext({ item, sourceDescriptor = null, publicationSource = null,
    analysis = null, assets = [], markdown = '' } = {}) {
    const resolvedPaperId = typeof item?.paperId === 'string' && item.paperId.trim() ? item.paperId.trim() : null;
    if (!resolvedPaperId) return { paper: null, publicationFigureContexts: null };
    const isConference = resolvedPaperId.startsWith('conference:') || item?.route?.kind === 'conference-local-pdf';
    const isArxiv = resolvedPaperId.startsWith('arxiv:') || item?.route?.kind === 'arxiv-fresh-fetch';
    const paper = {
        paperId: resolvedPaperId,
        directPaperId: resolvedPaperId,
        sourceKind: isConference ? 'conference' : (isArxiv ? 'arxiv' : 'historical')
    };
    if (typeof item?.route?.kind === 'string' && item.route.kind) paper.route = item.route.kind;
    if (isArxiv) {
        const arxivId = typeof item?.route?.arxivId === 'string' && item.route.arxivId.trim()
            ? item.route.arxivId.trim()
            : (resolvedPaperId.startsWith('arxiv:') ? resolvedPaperId.slice('arxiv:'.length) : null);
        if (arxivId) paper.arxivId = arxivId;
    } else if (isConference) {
        paper.id = resolvedPaperId;
        const confMatch = resolvedPaperId.match(/^conference:([a-z0-9-]+):(\d{4}):/);
        if (confMatch) paper.conferenceKey = `${confMatch[1]}-${confMatch[2]}`;
    }
    let title = typeof analysis?.title === 'string' && analysis.title.trim() ? analysis.title.trim() : '';
    if (!title && typeof markdown === 'string') {
        const match = markdown.match(/^title:\s*["']?(.*?)["']?\s*$/m);
        if (match && match[1].trim()) title = match[1].trim();
    }
    if (title) paper.title = title;
    const rawAuthors = Array.isArray(analysis?.apiReaderAuthors?.authors)
        ? analysis.apiReaderAuthors.authors.map(a => (typeof a === 'string' ? a : a?.name)).filter(v => typeof v === 'string' && v.trim())
        : (Array.isArray(analysis?.authors) ? analysis.authors.filter(v => typeof v === 'string' && v.trim()) : []);
    if (rawAuthors.length > 0) paper.authors = rawAuthors.map(a => a.trim());
    const sanitizedFigures = sanitizePaperFiguresForReview(analysis?.apiReaderFigures);
    if (sanitizedFigures) paper.apiReaderFigures = sanitizedFigures;
    if (sourceDescriptor && typeof sourceDescriptor === 'object') {
        if (SHA.test(String(sourceDescriptor.sourceSnapshotSha256 || ''))) paper.sourceSnapshotSha256 = sourceDescriptor.sourceSnapshotSha256;
        if (SHA.test(String(sourceDescriptor.sourceManifestSha256 || ''))) paper.sourceManifestSha256 = sourceDescriptor.sourceManifestSha256;
        if (SHA.test(String(sourceDescriptor.pdfSha256 || ''))) paper.pdfSha256 = sourceDescriptor.pdfSha256;
    }
    for (const field of ['comment', 'journalRef', 'doi', 'venueBadge']) {
        const val = typeof publicationSource?.[field] === 'string' ? publicationSource[field].trim()
            : (typeof analysis?.[field] === 'string' ? analysis[field].trim() : '');
        if (val) paper[field] = val;
    }
    directContext.assertNoPersistentFigureFields(paper);

    let publicationFigureContexts = null;
    if (isConference) {
        const mdUrls = new Set(extractMarkdownImageUrls(markdown));
        const contexts = {};
        if (analysis?.publicationFigureContexts && typeof analysis.publicationFigureContexts === 'object'
            && !Array.isArray(analysis.publicationFigureContexts)) {
            for (const [url, ctx] of Object.entries(analysis.publicationFigureContexts)) {
                if ((mdUrls.size === 0 || mdUrls.has(url)) && validatePublicationFigureContextEntry(ctx, resolvedPaperId)) {
                    contexts[url] = clone(ctx);
                }
            }
        }
        const originalPdfSha256 = [sourceDescriptor?.pdfSha256, analysis?.freshRewriteProvenance?.pdfSha256]
            .find(v => typeof v === 'string' && SHA.test(v)) || null;
        for (const fig of Array.isArray(analysis?.apiReaderFigures) ? analysis.apiReaderFigures : []) {
            if (!fig || typeof fig !== 'object') continue;
            const url = typeof fig.url === 'string' ? fig.url.trim() : '';
            if (!url || contexts[url] || (mdUrls.size > 0 && !mdUrls.has(url))) continue;
            const pdfSha = [fig.originalPdfSha256, fig.reviewTarget?.originalPdfSha256, fig.pdfSha256, originalPdfSha256]
                .find(v => typeof v === 'string' && SHA.test(v)) || null;
            if (!pdfSha) continue;
            const imageSha = [fig.imageSha256, fig.sha256, matchAssetShaForImageUrl(url, assets)]
                .find(v => typeof v === 'string' && SHA.test(v)) || null;
            if (!imageSha) continue;
            const rawPage = fig.reviewTarget?.pdfPage ?? fig.pdfPage ?? fig.sourcePage ?? fig.pageNumber ?? fig.sourceRef?.page ?? fig.page;
            const pdfPage = Number.isSafeInteger(rawPage) && rawPage >= 1 ? rawPage : null;
            if (!pdfPage) continue;
            let figNum = fig.reviewTarget?.targetPrintedFigureNumber ?? fig.targetPrintedFigureNumber
                ?? fig.figureNumber ?? fig.printedFigureNumber ?? null;
            if (!Number.isSafeInteger(figNum) || figNum < 1) {
                const labelMatch = String(fig.label || '').match(/figure\s*(\d+)/i);
                figNum = labelMatch ? Number.parseInt(labelMatch[1], 10) : (Number.isSafeInteger(fig.ordinal) && fig.ordinal >= 1 ? fig.ordinal : null);
            }
            if (!Number.isSafeInteger(figNum) || figNum < 1) continue;
            const rawCaption = typeof fig.reviewTarget?.completeTargetCaption === 'string'
                ? fig.reviewTarget.completeTargetCaption.trim()
                : (typeof fig.completeTargetCaption === 'string' ? fig.completeTargetCaption.trim()
                    : (typeof fig.caption === 'string' ? fig.caption.trim() : ''));
            const hasCompleteCaption = Boolean(rawCaption) && rawCaption.length <= 16000;
            let displayMode = fig.reviewTarget?.displayMode || fig.displayMode || null;
            if (!PUBLICATION_FIGURE_DISPLAY_MODES.has(displayMode)) {
                displayMode = (fig.kind === 'pdf_crop' || fig.pdfCropContract || fig.cropContract)
                    ? (hasCompleteCaption ? 'source-pdf-figure-crop' : 'source-pdf-attested-source-page-only')
                    : (hasCompleteCaption ? 'source-pdf-full-page' : 'source-pdf-attested-source-page-only');
            }
            if (displayMode !== 'source-pdf-attested-source-page-only' && !hasCompleteCaption) {
                displayMode = 'source-pdf-attested-source-page-only';
            }
            const reviewTarget = displayMode === 'source-pdf-attested-source-page-only'
                ? {
                    displayMode,
                    pdfPage,
                    targetPrintedFigureNumber: figNum,
                    originalPdfSha256: pdfSha,
                    completeTargetCaption: null,
                    captionExtractionStatus: (fig.captionExtractionStatus === 'partial'
                        || fig.reviewTarget?.captionExtractionStatus === 'partial') ? 'partial' : 'unavailable'
                }
                : {
                    displayMode,
                    pdfPage,
                    targetPrintedFigureNumber: figNum,
                    originalPdfSha256: pdfSha,
                    completeTargetCaption: rawCaption
                };
            const candidate = {
                paperId: resolvedPaperId,
                imageSha256: imageSha,
                sourceNote: expectedPublicationFigureSourceNote(displayMode, pdfPage, figNum),
                reviewTarget
            };
            if (validatePublicationFigureContextEntry(candidate, resolvedPaperId)) {
                contexts[url] = candidate;
            }
        }
        if (Object.keys(contexts).length > 0) {
            publicationFigureContexts = contexts;
        }
    }
    return { paper, publicationFigureContexts };
}
function resolveRenderScopeAndAggregateUrl(rawPage, item, dependencies = {}) {
    const scope = rawPage?.scope && typeof rawPage.scope === 'object' && !Array.isArray(rawPage.scope)
        && typeof rawPage.scope.type === 'string' && typeof rawPage.scope.key === 'string'
        ? { type: rawPage.scope.type, key: rawPage.scope.key }
        : null;
    let aggregateUrl = null;
    if (typeof dependencies.aggregateUrlForPage === 'function') {
        const supplied = dependencies.aggregateUrlForPage(rawPage, item);
        if (typeof supplied === 'string' && supplied.trim()) aggregateUrl = supplied.trim();
    } else if (typeof rawPage?.aggregateUrl === 'string' && rawPage.aggregateUrl.trim()) {
        aggregateUrl = rawPage.aggregateUrl.trim();
    } else if (scope?.type === 'conference' && scope.key) {
        const basePath = (dependencies.blogBasePath !== undefined
            ? dependencies.blogBasePath
            : require('../config.js').PUBLISH_CONFIG.basePath).replace(/\/$/, '');
        aggregateUrl = `${basePath}/posts/${scope.key}/`;
    }
    return { scope, aggregateUrl };
}
function createRenderWorkerPool({
    size = 2,
    timeoutMs = 120000,
    scriptPath = path.join(__dirname, '..', 'historical-page-render.py'),
    pythonRuntimeScript = path.join(__dirname, '..', 'python-runtime.sh'),
    pythonExecutable = null,
    env = null
} = {}) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 8) {
        fail('页面渲染 Worker 池大小必须是 1 到 8 之间的整数。');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 50) {
        fail('页面渲染 Worker 超时时间必须是至少 50ms 的整数。');
    }
    const workers = [];
    const idleWorkers = [];
    const queue = [];
    let closed = false;
    let nextRequestId = 1;
    let spawnedWorkers = 0;
    let renderedCount = 0;
    let reusedCount = 0;

    function failWorker(worker, reason) {
        if (worker.dead) return;
        worker.dead = true;
        worker.busy = false;
        const idx = workers.indexOf(worker);
        if (idx >= 0) workers.splice(idx, 1);
        const idleIdx = idleWorkers.indexOf(worker);
        if (idleIdx >= 0) idleWorkers.splice(idleIdx, 1);
        try { worker.rl.close(); } catch {}
        try { worker.child.kill('SIGKILL'); } catch {}
        if (worker.active) {
            const { reject, timer } = worker.active;
            clearTimeout(timer);
            worker.active = null;
            const stderrTail = worker.stderrChunks.join('').trim().slice(-500);
            const message = reason instanceof Error ? reason.message : String(reason);
            reject(new Error(`${message}${stderrTail ? `: ${stderrTail}` : ''}`));
        }
        pump();
    }

    function spawnWorker() {
        const command = pythonExecutable || 'bash';
        const args = pythonExecutable
            ? [scriptPath, '--batch-worker']
            : [pythonRuntimeScript, scriptPath, '--batch-worker'];
        const child = spawn(command, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: env ? { ...process.env, ...env } : process.env
        });
        spawnedWorkers += 1;
        const worker = { child, busy: false, dead: false, uses: 0, active: null, stderrChunks: [] };
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        worker.rl = rl;
        child.stdin.on('error', err => {
            failWorker(worker, `页面渲染 Worker stdin 写入错误 (${err?.code || err?.message || 'EPIPE'})`);
        });
        child.stderr.on('data', chunk => {
            if (worker.stderrChunks.length < 32) worker.stderrChunks.push(chunk.toString('utf8'));
        });
        rl.on('line', line => {
            const trimmed = line.trim();
            if (!trimmed || !worker.active) return;
            const current = worker.active;
            clearTimeout(current.timer);
            worker.active = null;
            worker.busy = false;
            try {
                const response = JSON.parse(trimmed);
                if (response.id !== current.id) {
                    throw new Error(`Worker 响应 ID 不匹配 (${response.id} != ${current.id})`);
                }
                if (!response.ok) {
                    const err = new Error(response.error || '页面渲染 Worker 返回失败');
                    err.errorType = response.errorType || 'Error';
                    current.reject(err);
                } else {
                    const result = response.result;
                    if (!result || typeof result.markdown !== 'string' || !result.markdown.trim() || !Array.isArray(result.assets)) {
                        throw new Error('历史页面生成器必须返回非空 Markdown 正文和资源数组。');
                    }
                    renderedCount += 1;
                    current.resolve(result);
                }
            } catch (error) {
                current.reject(error);
            }
            if (!worker.dead && !closed) {
                idleWorkers.push(worker);
                pump();
            }
        });
        child.on('error', err => failWorker(worker, `页面渲染 Worker 进程错误 (${err.message})`));
        child.on('exit', (code, signal) => {
            failWorker(worker, `页面渲染 Worker 异常退出 (code=${code}, signal=${signal})`);
        });
        workers.push(worker);
        return worker;
    }

    function dispatchToWorker(worker, task) {
        worker.busy = true;
        if (worker.uses > 0) reusedCount += 1;
        worker.uses += 1;
        const id = `req-${nextRequestId++}`;
        const timer = setTimeout(() => {
            if (worker.active && worker.active.id === id) {
                failWorker(worker, `页面渲染 Worker 超时 (${timeoutMs}ms)`);
            }
        }, timeoutMs);
        worker.active = { id, resolve: task.resolve, reject: task.reject, timer };
        try {
            const payload = `${JSON.stringify({ id, packet: task.packet })}\n`;
            worker.child.stdin.write(payload, 'utf8');
        } catch (error) {
            failWorker(worker, error);
        }
    }

    function pump() {
        if (closed) return;
        while (queue.length > 0) {
            let worker = idleWorkers.pop();
            while (worker && worker.dead) worker = idleWorkers.pop();
            if (!worker) {
                if (workers.length < size) worker = spawnWorker();
                else break;
            }
            const task = queue.shift();
            dispatchToWorker(worker, task);
        }
    }

    function render(packet) {
        if (closed) return Promise.reject(new Error('页面渲染 Worker 池已关闭。'));
        return new Promise((resolve, reject) => {
            queue.push({ packet, resolve, reject });
            pump();
        });
    }

    async function close() {
        if (closed) return;
        closed = true;
        while (queue.length > 0) {
            queue.shift().reject(new Error('页面渲染 Worker 池已关闭。'));
        }
        const activeWorkers = workers.slice();
        await Promise.all(activeWorkers.map(worker => new Promise(resolve => {
            if (worker.dead) return resolve();
            const killTimer = setTimeout(() => {
                try { worker.child.kill('SIGKILL'); } catch {}
                resolve();
            }, 2000);
            worker.child.once('exit', () => { clearTimeout(killTimer); resolve(); });
            try {
                worker.child.stdin.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`, 'utf8');
                worker.child.stdin.end();
            } catch {
                try { worker.child.kill('SIGKILL'); } catch {}
            }
        })));
        workers.length = 0;
        idleWorkers.length = 0;
    }

    function stats() {
        return { size, spawnedWorkers, activeWorkers: workers.length, renderedCount, reusedCount, closed };
    }

    return { render, close, stats };
}
async function withRenderWorkerPool(options, callback) {
    const pool = createRenderWorkerPool(options);
    try { return await callback(pool); }
    finally { await pool.close(); }
}
function isValidBase64(value) {
    // 线性扫描避免 V8 正则量词分组 (?:[A-Za-z0-9+/]{4})* 在数 MB 图片 base64 上触发栈溢出。
    return typeof value === 'string' && value.length % 4 === 0 && /^[A-Za-z0-9+/]*(?:==|=)?$/.test(value);
}
// 只修复已渲染的历史正文。来源表、TeX 绑定及分析原稿仍按原始字节校验。
function presentHistoricalMarkdown(markdown) {
    const front = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)?.[0] || '';
    const lines = markdown.slice(front.length).split('\n');
    let fence = null;
    return front + lines.map((line, index) => {
        const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
        if (marker) {
            if (!fence) fence = marker[1];
            else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
            return line;
        }
        if (fence || line.includes('\x60') || /^(?: {4}|\t)/.test(line)) return line;
        // LaTeXML 的换行间距可紧邻单位，形似相对链接。只识别真实表头的完整单位格。
        if (/^ *\|/.test(line) && /^ *\|(?:[ \t]*:?-{3,}:?[ \t]*\|){2,}\s*$/.test(lines[index + 1] || '')) {
            return line.replace(/((?<!\\)\|[ \t]*[A-Za-z](?:[A-Za-z0-9 _/-]*[A-Za-z0-9])?[ \t]+)\[[+\-−]?\d+(?:\.\d+)?pt\](\((?:[KMGT](?:\/s)?|%|dB)\))(?=[ \t]*[↑↓]?[ \t]*\|)/gu, '$1$2');
        }
        // \text 中嵌套的单字面美元是单位，移除这一层多余数学切换，保留转义美元和其余原式。
        if (/^\s*\\\[.*\\\]\s*$/.test(line)) {
            return line.replace(/(\\text\{(?:Cost|Price|Fees?|Budget)\s*\((?:US)?)\$(\\\$)\$(\)\})/gi, '$1$2$3');
        }
        // 仅接受单个函数和一组向量实参，且嵌套处恰好多出一个结束符。其余损坏交原门禁拒绝。
        if (!line.includes('\\(') || line.includes('\\[') || line.includes('](')) return line;
        const repaired = line.replace(/(?<!\\)\\\(([A-Za-z]|\\[A-Za-z]+)\\\((\\mathbf\{[A-Za-z]\}(?:_\{[A-Za-z0-9]+\})?(?:\s*,\s*\\mathbf\{[A-Za-z]\}(?:_\{[A-Za-z0-9]+\})?)*)\\\)\\\)\\\)(?!\\\))/g,
            (_, fn, args) => '\\(' + fn + '(' + args + ')\\)');
        // 同一行内的元组或函数实参需要普通括号。不要将相邻的两个独立公式合并。
        const flattened = repaired.replace(/(?<!\\)\\\(([A-Za-z]|\\[A-Za-z]+)?\\\(([^()\n]+?)\\\)\\\)(?!\\\))/g,
            (_, fn, args) => '\\(' + (fn || '') + '(' + args + ')\\)');
        if ((flattened.match(/\\\(/g) || []).length !== (flattened.match(/\\\)/g) || []).length) return line;
        // 只改行内数学中的数字标点、除号和独立脚注符。段落、URL 和块级公式保留原字节。
        return flattened.replace(/(?<!\\)\\\(((?:(?!\\[()]).)+?)\\\)/g, (span, expression) => {
            if (expression === '†' || expression === '‡') return expression === '†' ? '\\(\\dagger\\)' : '\\(\\ddagger\\)';
            if (/\\(?:text|url|href|verb)\b/.test(expression)) return span;
            return span.replace(/(?<=\d)．(?=\d)/g, '.').replace(/(?<=\d)、(?=\d)/g, ',')
                .replace(/(?<=[\w] )／(?= \d)/g, '/')
                .replace(/(?<=[\w|}])\\\/(?=[\w({])/g, '/');
        });
    }).join('\n');
}

function normalizeRendererResult(value, page) {
    const markdown = typeof value === 'string' ? value : value?.markdown;
    const assets = typeof value === 'string' ? [] : value?.assets;
    if (typeof markdown !== 'string' || !markdown.trim() || !Array.isArray(assets)) fail(`页面 ${page.pageKey} 的生成结果必须包含非空 Markdown 正文和资源数组。`);
    return { markdown: presentHistoricalMarkdown(markdown), assets: assets.map((asset, index) => {
        if (!asset || typeof asset.path !== 'string' || !/^static\/(?:images|data|client)\/papers\/[A-Za-z0-9._/-]+$/.test(asset.path)
            || path.posix.normalize(asset.path) !== asset.path || asset.path.split('/').includes('..')
            || !isValidBase64(asset.base64)) {
            fail(`页面 ${page.pageKey} 中索引为 ${index} 的资源路径或 base64 数据不安全：格式无效。`);
        }
        const bytes = Buffer.from(asset.base64, 'base64');
        return { bytes, record: { path: asset.path, sha256: sha256(bytes), size: bytes.length } };
    }) };
}

const CONFERENCE_SIDECAR_NAMES = Object.freeze(['citation.bib', 'citation.json', 'citation.ris', 'rethink-context.json']);
function conferenceWorkbenchRoot(item, page, workbenchHeader) {
    const domain = workbenchHeader?.contract === protocols.contract('researcher-workbench') ? 'client' : 'data';
    return `static/${domain}/papers/${page.cohortDate}/conference-${sha256(item.paperId).slice(0, 24)}/`;
}
const isWorkbenchAsset = asset => /^static\/(?:data|client)\//.test(asset.record.path);
function validateConferenceWorkbenchAssets({ item, sourceDescriptor, analysis, page, markdown, assets }) {
    if (item.route.kind !== 'conference-local-pdf') return;
    const data = assets.filter(isWorkbenchAsset);
    const marker = markdown.match(/^paper_digest_workbench_contract:\s*"?([a-z0-9.-]+)"?\s*$/m);
    const marked = !!marker;
    // 已保存的旧渲染结果无工作区声明；兼容核验不把它们冒充新导出。
    if (!marked && data.length === 0) return;
    const workbenchHeader={contract:marker?.[1]};
    const fingerprint=markdown.match(/^paper_digest_workbench_schema_fingerprint:\s*"?([a-f0-9]{64})"?\s*$/m);
    if(fingerprint)workbenchHeader.schemaFingerprint=fingerprint[1];
    if(!protocols.hasValidHeader(workbenchHeader,'researcher-workbench'))fail('会议研究工作区格式或原结构指纹不一致。');
    const prefix = conferenceWorkbenchRoot(item, page, workbenchHeader);
    if (!marked || data.length !== 4 || data.map(asset => asset.record.path.slice(prefix.length)).sort().join('\0')
        !== CONFERENCE_SIDECAR_NAMES.join('\0') || data.some(asset => !asset.record.path.startsWith(prefix))) {
        fail(`论文 ${item.paperId} 的研究工作区只允许本篇本日期的四个固定附属文件。`);
    }
    const byName = new Map(data.map(asset => [asset.record.path.slice(prefix.length), asset]));
    for (const asset of data) {
        if (!asset.bytes.length || asset.bytes.length > 256 * 1024 || asset.bytes.includes(13)
            || asset.bytes[asset.bytes.length - 1] !== 10) fail('会议研究工作区附属文件不是受限的规范 UTF-8 文本。');
        new TextDecoder('utf-8', { fatal: true }).decode(asset.bytes);
    }
    const text = value => String(value || '').normalize('NFC').replace(/\s+/gu, ' ').trim();
    const authors = analysis.apiReaderAuthors?.authors?.map(author => ({ name: text(author.name),
        affiliations: author.affiliations.map(text) }));
    if (!authors?.length || analysis.sourceSha256 !== sourceDescriptor.textSha256) {
        fail('会议研究工作区的作者或全文 SHA 与已核验分析来源不一致。');
    }
    const publication = analysis.conferencePublication;
    const identity = { sourceKind: 'conference', paperId: item.paperId, sourceSha256: sourceDescriptor.textSha256,
        recordUrl: publication?.recordUrl || null, pdfUrl: publication?.pdfUrl || null,
        publicUrlAvailability: publication ? 'available' : 'unavailable' };
    const common = { ...identity, originalTitle: text(analysis.title), authors };
    const read = name => publicationFiles.strictJson(byName.get(name).bytes, `会议工作区 ${name}`);
    const citation = read('citation.json');
    const context=read('rethink-context.json');
    const contextHeader=protocolHeader(context,'paper-research-context');
    if(protocols.format(context.contract,'paper-research-context',context.schemaFingerprint)!=='explicit-source-abstract')fail('会议上下文的语义格式不受支持。');
    const schema=context.schemaFingerprint ? protocols.declaredSchema(context.contract,'paper-research-context',context.schemaFingerprint):null;
    const citationHeader=schema ? schema.citationFormat : protocols.historicalHeader('researcher-sidecars','source-bound-citation',null);
    const originalWorkbench=schema ? schema.workbenchFormat : protocols.historicalHeader('researcher-workbench','source-bound-sidecar-links',null);
    if(!protocols.hasValidHeader(citationHeader,'researcher-sidecars')||!protocols.hasValidHeader(originalWorkbench,'researcher-workbench')||stableHash(workbenchHeader)!==stableHash(originalWorkbench))fail('会议上下文没有绑定原引用和工作区格式。');
    const expectedCitation = { ...common, ...citationHeader,
        id: item.paperId, type: 'conference-paper' };
    if (stableHash(citation) !== stableHash(expectedCitation)) fail('会议引用 JSON 与真实论文身份、作者或来源 SHA 不一致。');
    const parsed = require('../utils.js').parseAnalysis(analysis.analysis);
    if (!parsed || !Number.isFinite(Number(parsed.score)) || Number(parsed.score) < 0 || Number(parsed.score) > 10) {
        fail('会议研究工作区缺少有效的正式评分。');
    }
    const abstract = typeof analysis.abstract === 'string' && analysis.abstract.trim() ? analysis.abstract : null;
    const expectedContext = { ...common, ...contextHeader,
        readerTitle: text(analysis.apiReaderPlan?.readerTitle), oneSentenceThesis: text(analysis.apiReaderPlan?.oneSentenceThesis),
        abstract, abstractSha256: abstract === null ? null : sha256(abstract),
        abstractStatus: abstract === null ? 'unavailable' : 'available',
        assessment: { primaryTask: String(parsed.primaryTaskTag || '').replace(/^#/, ''),
            primaryMethod: String(parsed.primaryMethodTag || '').replace(/^#/, ''), score: Number(parsed.score),
            rankBucket: text(parsed.rankBucket), documentType: text(parsed.documentType) } };
    if (stableHash(context) !== stableHash(expectedContext)) {
        fail('会议研究上下文与来源身份、Reader 计划、评分或原摘要可得状态不一致。');
    }
    const ris = ['TY  - CONF', `TI  - ${common.originalTitle}`, ...authors.map(author => `AU  - ${author.name}`),
        `ID  - ${item.paperId}`, ...(identity.recordUrl ? [`UR  - ${identity.recordUrl}`] : []),
        ...(identity.pdfUrl ? [`L1  - ${identity.pdfUrl}`] : []), 'ER  - ', ''].join('\n');
    if (byName.get('citation.ris').bytes.toString('utf8') !== ris) fail('会议 RIS 与真实题目、作者或来源 URL 不一致。');
    const escapes = { '\\': '{\\textbackslash{}}', '{': '\\{', '}': '\\}', '&': '\\&', '%': '\\%',
        '$': '\\$', '#': '\\#', '_': '\\_', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
    const bibText = value => [...text(value)].map(character => escapes[character] || character).join('');
    const key = 'conference_' + item.paperId.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const bib = [`@inproceedings{${key},`, `  title = {${bibText(common.originalTitle)}},`,
        `  author = {${authors.map(author => `{${bibText(author.name)}}`).join(' and ')}}${identity.recordUrl ? ',' : ''}`,
        ...(identity.recordUrl ? [`  url = {${bibText(identity.recordUrl)}}`] : []), '}', ''].join('\n');
    if (byName.get('citation.bib').bytes.toString('utf8') !== bib) fail('会议 BibTeX 与真实题目、作者或来源 URL 不一致。');
    const sidecarMatch = markdown.match(/^paper_digest_sidecars:\s*(\{[^\n]*\})\s*$/m);
    const records = sidecarMatch ? publicationFiles.strictJson(Buffer.from(sidecarMatch[1]), '会议页附属文件字段') : null;
    const basePath = require('../config.js').PUBLISH_CONFIG.basePath.replace(/\/$/, '');
    const expectedRecords = Object.fromEntries(CONFERENCE_SIDECAR_NAMES.map(name => [name,
        { url: `${basePath}/${prefix.slice('static/'.length)}${name}`, sha256: byName.get(name).record.sha256,
            ...(name === 'rethink-context.json' ? { contract: context.contract,
                ...(context.schemaFingerprint ? {schemaFingerprint:context.schemaFingerprint}:{}) } : {}) }]));
    if (stableHash(records) !== stableHash(expectedRecords)) fail('会议页附属文件声明的 URL、SHA 或集合不一致。');
}
function markdownInline(value) {
    return String(value).replace(/\s+/g, ' ').trim().replace(/([\\`*_[\]<>])/g, '\\$1');
}
function priorPreprintDisclosureProof(item) {
    const acquisition = item?.route?.writerInputs?.[0]?.pdf?.acquisition;
    const disclosure = item?.route?.sourceDisclosure;
    if (acquisition?.versionRelation !== PRIOR_PREPRINT_VERSION_RELATION) {
        if (Object.hasOwn(item?.route || {}, 'sourceDisclosure')) fail(`论文 ${item.paperId} 未使用指定的早期预印本来源，不能附带该来源版本说明。`);
        return null;
    }
    const disclosureHeader = protocolHeader(disclosure,PRIOR_PREPRINT_DISCLOSURE_CONTRACT);
    exact(disclosure, [...Object.keys(disclosureHeader), 'paperId', 'icmlTitle', 'preprintTitle', 'doi', 'versionRelation',
        'sourceKind', 'receiptSelfSha256', 'sourceBindingSha256', 'cameraReady', 'openreviewResponseBytes',
        'statement', 'disclosureSha256'], `论文 ${item.paperId} 的早期预印本说明`);
    const body = clone(disclosure); delete body.disclosureSha256;
    if (item.paperId !== PRIOR_PREPRINT_PAPER_ID || disclosure.paperId !== item.paperId
        || typeof disclosure.icmlTitle !== 'string' || !disclosure.icmlTitle.trim()
        || disclosure.preprintTitle !== acquisition.sourceTitle || disclosure.doi !== acquisition.sourceDoi
        || disclosure.versionRelation !== acquisition.versionRelation || disclosure.sourceKind !== acquisition.sourceKind
        || disclosure.receiptSelfSha256 !== acquisition.receipt?.selfSha256
        || disclosure.sourceBindingSha256 !== item.route.writerInputs[0].sourceBindingSha256
        || disclosure.cameraReady !== false || disclosure.openreviewResponseBytes !== false
        || disclosure.statement !== 'This input is an author prior preprint with a different title; it is neither the ICML camera-ready paper nor OpenReview response bytes.'
        || !SHA.test(String(disclosure.disclosureSha256 || ''))
        || disclosure.disclosureSha256 !== stableHash(body)) {
        fail(`论文 ${item.paperId} 的早期预印本说明格式无效，或与允许的论文及来源记录不一致。`);
    }
    return clone(disclosure);
}
function priorPreprintPageDisclosure(item) {
    const disclosure = priorPreprintDisclosureProof(item);
    if (!disclosure) return null;
    const sourceTitle = markdownInline(disclosure.preprintTitle);
    const sourceDoi = markdownInline(disclosure.doi);
    if (!sourceTitle || !sourceDoi) fail(`论文 ${item.paperId} 的早期预印本说明缺少非空来源标题或 DOI。`);
    return [
        '> **⚠️ 来源版本说明（非 Camera-ready）**',
        '>',
        '> 本页分析使用可访问的作者早期预印本，**不是会议 camera-ready 定稿**。',
        `> 预印本标题：${sourceTitle}`,
        `> DOI：${sourceDoi}`,
        '> 标题、内容、实验结果和结论可能与会议最终版本不同；本文不代表已核验 camera-ready 版本。'
    ].join('\n');
}
function arxivHistoricalVersionDisclosureProof(item, sourceDescriptor) {
    const value = sourceDescriptor?.sourceVersion;
    if (!value) return null;
    if (item?.route?.kind !== 'arxiv-fresh-fetch') fail(`论文 ${item?.paperId || 'unknown paper'} 未使用 arXiv 来源，不能附带 arXiv 版本记录。`);
    const normalized = require('./fresh-arxiv-rewrite-source.js')
        .normalizeHistoricalVersionIdentity(value, item.route.arxivId);
    if (!protocols.isContract(normalized.contract,HISTORICAL_ARXIV_VERSION_CONTRACT)
        || sourceDescriptor.sourceId !== normalized.selectedSourceId
        || !SHA.test(String(sourceDescriptor.sourceManifestSha256 || ''))) {
        fail(`论文 ${item.paperId} 的历史 arXiv 版本记录与来源说明不一致，或来源清单 SHA 格式无效。`);
    }
    return normalized;
}
function arxivHistoricalVersionPageDisclosure(item, sourceDescriptor) {
    const disclosure = arxivHistoricalVersionDisclosureProof(item, sourceDescriptor);
    if (!disclosure) return null;
    return [
        '> **⚠️ 来源版本说明（当前稿不可用）**',
        '>',
        `> arXiv 当前无版本 PDF（${markdownInline(disclosure.attemptedCurrentPdfUrl)}）返回 HTTP 404，不能视为当前有效稿件。`,
        `> 本页只封存并分析官方历史版本 **${markdownInline(disclosure.selectedSourceId)}**：${markdownInline(disclosure.selectedPdfUrl)}`,
        '> 文中结论仅对应该历史版本，不得暗示当前稿仍有效或已恢复。'
    ].join('\n');
}
function sourceDisclosureProof(item, sourceDescriptor) {
    return priorPreprintDisclosureProof(item) || arxivHistoricalVersionDisclosureProof(item, sourceDescriptor);
}
function pageDisclosureFor(item, sourceDescriptor) {
    return priorPreprintPageDisclosure(item) || arxivHistoricalVersionPageDisclosure(item, sourceDescriptor);
}
function injectTopDisclosure(markdown, disclosure) {
    if (!disclosure) return markdown;
    const newline = markdown.startsWith('---\r\n') ? '\r\n' : '\n';
    if (markdown.startsWith(`---${newline}`)) {
        const delimiter = `${newline}---${newline}`;
        const closing = markdown.indexOf(delimiter, 3 + newline.length);
        if (closing >= 0) {
            const offset = closing + delimiter.length;
            return `${markdown.slice(0, offset)}${disclosure.replace(/\n/g, newline)}${newline}${newline}${markdown.slice(offset)}`;
        }
        fail('页面生成器返回的 Hugo 页头缺少结束标记。');
    }
    return `${disclosure.replace(/\n/g, newline)}${newline}${newline}${markdown}`;
}
function hasExactTopDisclosure(markdown, disclosure) {
    if (!disclosure) return true;
    const newline = markdown.startsWith('---\r\n') ? '\r\n' : '\n';
    const normalized = disclosure.replace(/\n/g, newline);
    if (!markdown.startsWith(`---${newline}`)) return markdown.startsWith(`${normalized}${newline}${newline}`);
    const delimiter = `${newline}---${newline}`;
    const closing = markdown.indexOf(delimiter, 3 + newline.length);
    if (closing < 0) return false;
    return markdown.slice(closing + delimiter.length).startsWith(`${normalized}${newline}${newline}`);
}
function buildManifest({ item, projection, source, publicationSource, analysis, sourceDisclosure = null, stagingInputSha256, stagingBindingSha256,
    rendererImplementationSha256, pages, assets }) {
    const body = { contract: CONTRACT, version: VERSION, status: 'complete', paperId: item.paperId, runId: item.runId,
        route: item.route.kind, rendererImplementationSha256, stagingInputSha256, stagingBindingSha256,
        source, publicationSource, analysis, ...(sourceDisclosure ? { sourceDisclosure } : {}),
        projection: { projectionSha256: projection.projectionSha256, pageSetSha256: projection.pageSetSha256 },
        pages: pages.slice().sort((left, right) => left.pagePath.localeCompare(right.pagePath)),
        pageSetSha256: stableHash(pages.slice().sort((left, right) => left.pagePath.localeCompare(right.pagePath))),
        assets: assets.slice().sort((left, right) => left.path.localeCompare(right.path)),
        assetSetSha256: stableHash(assets.slice().sort((left, right) => left.path.localeCompare(right.path))) };
    return { ...body, manifestSha256: stableHash(body) };
}
function receipt(manifest) {
    return { manifestSha256: manifest.manifestSha256, rendererImplementationSha256: manifest.rendererImplementationSha256,
        pageSetSha256: manifest.pageSetSha256, assetSetSha256: manifest.assetSetSha256 };
}
function validateManifest({ value, item, sourceDescriptor, publicationSource, artifact, analysis, stagingInputSha256, stagingBindingSha256,
    directory, rendererImplementationSha256, assertCompleteAnalysis } = {}) {
    const projection = pageProjection(item); const source = sourceProof(item, sourceDescriptor, artifact);
    const publication = publicationSourceProof(item, sourceDescriptor, publicationSource);
    const reader = readerProof(item, analysis, artifact, { assertCompleteAnalysis });
    const sourceDisclosure = sourceDisclosureProof(item, sourceDescriptor);
    const pageDisclosure = pageDisclosureFor(item, sourceDescriptor);
    const hasSourceDisclosure = Object.hasOwn(value || {}, 'sourceDisclosure');
    exact(value, ['contract', 'version', 'status', 'paperId', 'runId', 'route', 'rendererImplementationSha256', 'stagingInputSha256',
        'stagingBindingSha256', 'source', 'publicationSource', 'analysis', ...(hasSourceDisclosure ? ['sourceDisclosure'] : []),
        'projection', 'pages', 'pageSetSha256', 'assets', 'assetSetSha256', 'manifestSha256'],
    `论文 ${item.paperId} 的页面生成清单`);
    if (value.contract !== CONTRACT || value.version !== VERSION || value.status !== 'complete' || value.paperId !== item.paperId
        || value.runId !== item.runId || value.route !== item.route.kind || value.rendererImplementationSha256 !== rendererImplementationSha256
        || value.stagingInputSha256 !== stagingInputSha256 || value.stagingBindingSha256 !== stagingBindingSha256
        || !SHA.test(String(value.manifestSha256 || '')) || !SHA.test(String(value.pageSetSha256 || ''))
        || !SHA.test(String(value.assetSetSha256 || '')) || !Array.isArray(value.pages) || !Array.isArray(value.assets)) {
        fail(`论文 ${item.paperId} 的页面生成清单格式无效，或论文、运行、来源和生成器记录不一致。`);
    }
    if (Boolean(sourceDisclosure) !== hasSourceDisclosure
        || sourceDisclosure && stableHash(value.sourceDisclosure) !== stableHash(sourceDisclosure)) {
        fail(`论文 ${item.paperId} 的页面生成清单未按要求保存来源版本说明，或说明内容与当前来源不一致。`);
    }
    const body = { ...value }; delete body.manifestSha256;
    if (stableHash(body) !== value.manifestSha256 || stableHash(value.source) !== stableHash(source)
        || stableHash(value.publicationSource) !== stableHash(publication)
        || stableHash(value.analysis) !== stableHash(reader)
        || stableHash(value.projection) !== stableHash({ projectionSha256: projection.projectionSha256, pageSetSha256: projection.pageSetSha256 })
        || stableHash(value.pages) !== value.pageSetSha256 || stableHash(value.assets) !== value.assetSetSha256) {
        fail(`论文 ${item.paperId} 的页面生成清单自身或其中的来源、分析、页面和资源记录哈希不一致。`);
    }
    const expectedByKey = new Map(projection.pages.map(page => [page.pageKey, page])); const seen = new Set();
    const pageMarkdown = new Map();
    for (const page of value.pages) {
        const expected = expectedByKey.get(page?.pageKey);
        if (!expected || seen.has(page.pageKey) || page.pagePath !== expected.pagePath || page.primaryUrl !== expected.primaryUrl
            || page.cohortDate !== expected.cohortDate || page.sourcePageContentSha256 !== expected.pageContentSha256
            || page.stagedPath !== renderedPath(expected) || !SHA.test(String(page.contentSha256 || ''))) {
            fail(`论文 ${item.paperId} 的生成页面记录格式无效、重复，或与目标页面的路径、网址、日期和原页面 SHA 不一致。`);
        }
        const bytes = readFile(safeTarget(directory, page.stagedPath, `论文 ${item.paperId} 的页面文件`), 64 * 1024 * 1024,
            `论文 ${item.paperId} 的生成页面文件`);
        if (bytes.fileSha256 !== page.contentSha256) fail(`论文 ${item.paperId} 的生成页面 SHA 与清单不一致。`);
        if (!hasExactTopDisclosure(bytes.bytes.toString('utf8'), pageDisclosure)) {
            fail(`论文 ${item.paperId} 的来源版本说明缺失、内容不一致或未位于页面正文开头。`);
        }
        if (Object.hasOwn(page, 'paper')) {
            if (!page.paper || typeof page.paper !== 'object' || Array.isArray(page.paper)
                || page.paper.directPaperId !== item.paperId) {
                fail(`论文 ${item.paperId} 的生成页面 paper 审查上下文格式无效。`);
            }
            try { directContext.assertNoPersistentFigureFields(page.paper); }
            catch { fail(`论文 ${item.paperId} 的生成页面 paper 上下文包含不允许的图片字节字段。`); }
        }
        if (Object.hasOwn(page, 'publicationFigureContexts')) {
            if (!page.publicationFigureContexts || typeof page.publicationFigureContexts !== 'object'
                || Array.isArray(page.publicationFigureContexts)) {
                fail(`论文 ${item.paperId} 的生成页面 publicationFigureContexts 格式无效。`);
            }
            for (const [url, ctx] of Object.entries(page.publicationFigureContexts)) {
                if (typeof url !== 'string' || !url || !validatePublicationFigureContextEntry(ctx, item.paperId)) {
                    fail(`论文 ${item.paperId} 的生成页面 publicationFigureContexts 项 ${url} 格式无效。`);
                }
            }
        }
        pageMarkdown.set(page.pageKey, bytes.bytes.toString('utf8'));
        seen.add(page.pageKey);
    }
    if (seen.size !== expectedByKey.size) fail(`论文 ${item.paperId} 的生成页面记录未覆盖全部目标页面。`);
    const assets = new Set(); const assetBytes = [];
    for (const asset of value.assets) {
        if (!asset || typeof asset.path !== 'string' || assets.has(asset.path) || !SHA.test(String(asset.sha256 || ''))
            || !Number.isSafeInteger(asset.size) || asset.size < 0) fail(`论文 ${item.paperId} 的生成资源记录格式无效，或资源路径重复。`);
        const root = path.join(directory, 'assets'); const bytes = readFile(safeTarget(root, asset.path, `论文 ${item.paperId} 的资源文件`),
            64 * 1024 * 1024, `论文 ${item.paperId} 的生成资源文件`);
        if (bytes.fileSha256 !== asset.sha256 || bytes.bytes.length !== asset.size) fail(`论文 ${item.paperId} 的生成资源 SHA 或字节数与清单不一致。`);
        assets.add(asset.path);
        assetBytes.push({ record: asset, bytes: bytes.bytes });
    }
    if (item.route.kind === 'conference-local-pdf') {
        const workbench = { contract: protocols.contract('researcher-workbench') };
        const allowed = new Set();
        for (const page of value.pages) {
            const roots = [conferenceWorkbenchRoot(item, page), conferenceWorkbenchRoot(item, page, workbench)];
            for (const root of roots) for (const name of CONFERENCE_SIDECAR_NAMES) allowed.add(root + name);
            validateConferenceWorkbenchAssets({ item, sourceDescriptor, analysis, page,
                markdown: pageMarkdown.get(page.pageKey),
                assets: assetBytes.filter(asset => isWorkbenchAsset(asset)
                    && roots.some(root => asset.record.path.startsWith(root))) });
        }
        if (assetBytes.some(asset => isWorkbenchAsset(asset) && !allowed.has(asset.record.path))) {
            fail('会议页面清单包含不属于本篇真实身份或日期的附属文件。');
        }
    }
    return clone(value);
}
function stageDirectPages({ item, sourceDescriptor, publicationSource, artifact, analysis, sourceText = null, directory, stagingInputSha256, stagingBindingSha256,
    expectedRendererImplementationSha256 = null, dependencies = {} } = {}) {
    const root = (dependencies.createDirectory || (operation => operation()))(() =>
        safeDirectory(directory, '直接来源论文的页面生成目录', true));
    const writeExact = dependencies.writeExact || renderer.writeExact;
    if (!SHA.test(String(stagingInputSha256 || '')) || !SHA.test(String(stagingBindingSha256 || ''))) fail('直接来源页面生成的输入 SHA 或对应记录 SHA 缺失或格式无效。');
    const rendererImplementationSha256 = cachedRendererImplementationSha256(dependencies);
    if (expectedRendererImplementationSha256 !== null
        && expectedRendererImplementationSha256 !== rendererImplementationSha256) {
        fail(`论文 ${item?.paperId || 'paper'} 的页面生成器实现指纹与预期指纹不一致。`);
    }
    const manifestFile = path.join(root, 'page-staging-manifest.json');
    if (fs.existsSync(manifestFile)) return validateManifest({ value: parseJson(readFile(manifestFile, 64 * 1024 * 1024,
        `论文 ${item.paperId} 的页面生成清单`).bytes, `论文 ${item.paperId} 的页面生成清单`), item, sourceDescriptor, publicationSource, artifact, analysis,
    stagingInputSha256, stagingBindingSha256, directory: root, rendererImplementationSha256, assertCompleteAnalysis: dependencies.assertCompleteAnalysis });
    const projection = pageProjection(item); const source = sourceProof(item, sourceDescriptor, artifact);
    const publication = publicationSourceProof(item, sourceDescriptor, publicationSource);
    const analysisProof = readerProof(item, analysis, artifact, { assertCompleteAnalysis: dependencies.assertCompleteAnalysis });
    const display = { ...analysis, title: publicationTitle(item, analysis, publication, sourceText, dependencies.publicationMetadataRoot) };
    const render = dependencies.renderDirectPage || renderer.defaultRender; const assets = new Map(); const pages = [];
    const rawPageByKey = new Map(item.pages.map(raw => [raw.pageKey, raw]));
    const sourceDisclosure = sourceDisclosureProof(item, sourceDescriptor);
    const pageDisclosure = pageDisclosureFor(item, sourceDescriptor);
    for (const page of projection.pages) {
        const rawPage = rawPageByKey.get(page.pageKey);
        const { scope, aggregateUrl } = resolveRenderScopeAndAggregateUrl(rawPage, item, dependencies);
        const result = normalizeRendererResult(render({
            directStaging: true,
            paper: directPaper(item, display),
            publicationSource: publication,
            ...(publication ? { expectedSourceId: sourceDescriptor.sourceId } : {}),
            sourceText,
            cohortDate: page.cohortDate,
            ...(scope ? { scope } : {}),
            ...(aggregateUrl ? { aggregateUrl } : {})
        }), page);
        validateConferenceWorkbenchAssets({ item, sourceDescriptor, analysis, page,
            markdown: result.markdown, assets: result.assets });
        for (const asset of result.assets) {
            const previous = assets.get(asset.record.path);
            if (previous && previous.record.sha256 !== asset.record.sha256) fail(`页面生成器为论文 ${item.paperId} 的同一资源路径返回了不同内容。`);
            assets.set(asset.record.path, asset);
        }
        const markdown = injectTopDisclosure(result.markdown, pageDisclosure);
        const relative = renderedPath(page); const bytes = Buffer.from(markdown, 'utf8'); const contentSha256 = sha256(bytes);
        if (writeExact(safeTarget(root, relative, `论文 ${item.paperId} 的生成页面`), bytes) !== contentSha256) {
            fail(`论文 ${item.paperId} 的页面写入 SHA 与待写入内容不一致。`);
        }
        const reviewContext = buildPageReviewContext({
            item,
            sourceDescriptor,
            publicationSource: publication,
            analysis: display,
            assets: result.assets,
            markdown
        });
        pages.push({
            pageKey: page.pageKey,
            pagePath: page.pagePath,
            primaryUrl: page.primaryUrl,
            cohortDate: page.cohortDate,
            sourcePageContentSha256: page.pageContentSha256,
            stagedPath: relative,
            contentSha256,
            ...(reviewContext.paper ? { paper: reviewContext.paper } : {}),
            ...(reviewContext.publicationFigureContexts ? { publicationFigureContexts: reviewContext.publicationFigureContexts } : {})
        });
    }
    for (const asset of assets.values()) {
        const rootAssets = path.join(root, 'assets');
        if (writeExact(safeTarget(rootAssets, asset.record.path, `论文 ${item.paperId} 的生成资源`), asset.bytes) !== asset.record.sha256) {
            fail(`论文 ${item.paperId} 的资源写入 SHA 与待写入内容不一致。`);
        }
    }
    if (cachedRendererImplementationSha256(dependencies) !== rendererImplementationSha256) {
        fail(`论文 ${item.paperId} 的页面生成期间，生成器的实现指纹发生变化。`);
    }
    const manifest = buildManifest({ item, projection, source, publicationSource: publication,
        analysis: analysisProof, sourceDisclosure,
        stagingInputSha256, stagingBindingSha256,
        rendererImplementationSha256, pages, assets: [...assets.values()].map(asset => asset.record) });
    writeExact(manifestFile, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
    return validateManifest({ value: manifest, item, sourceDescriptor, publicationSource: publication,
        artifact, analysis, stagingInputSha256, stagingBindingSha256,
        directory: root, rendererImplementationSha256, assertCompleteAnalysis: dependencies.assertCompleteAnalysis });
}
async function stageDirectPagesAsync({ item, sourceDescriptor, publicationSource, artifact, analysis, sourceText = null, directory, stagingInputSha256, stagingBindingSha256,
    expectedRendererImplementationSha256 = null, workerPool = null, dependencies = {} } = {}) {
    const root = (dependencies.createDirectory || (operation => operation()))(() =>
        safeDirectory(directory, '直接来源论文的页面生成目录', true));
    const writeExact = dependencies.writeExact || renderer.writeExact;
    if (!SHA.test(String(stagingInputSha256 || '')) || !SHA.test(String(stagingBindingSha256 || ''))) fail('直接来源页面生成的输入 SHA 或对应记录 SHA 缺失或格式无效。');
    const rendererImplementationSha256 = cachedRendererImplementationSha256(dependencies);
    if (expectedRendererImplementationSha256 !== null
        && expectedRendererImplementationSha256 !== rendererImplementationSha256) {
        fail(`论文 ${item?.paperId || 'paper'} 的页面生成器实现指纹与预期指纹不一致。`);
    }
    const manifestFile = path.join(root, 'page-staging-manifest.json');
    if (fs.existsSync(manifestFile)) return validateManifest({ value: parseJson(readFile(manifestFile, 64 * 1024 * 1024,
        `论文 ${item.paperId} 的页面生成清单`).bytes, `论文 ${item.paperId} 的页面生成清单`), item, sourceDescriptor, publicationSource, artifact, analysis,
    stagingInputSha256, stagingBindingSha256, directory: root, rendererImplementationSha256, assertCompleteAnalysis: dependencies.assertCompleteAnalysis });
    const projection = pageProjection(item); const source = sourceProof(item, sourceDescriptor, artifact);
    const publication = publicationSourceProof(item, sourceDescriptor, publicationSource);
    const analysisProof = readerProof(item, analysis, artifact, { assertCompleteAnalysis: dependencies.assertCompleteAnalysis });
    const display = { ...analysis, title: publicationTitle(item, analysis, publication, sourceText, dependencies.publicationMetadataRoot) };
    const activePool = workerPool || dependencies.renderWorkerPool || null;
    const renderAsync = dependencies.renderDirectPageAsync
        || (activePool ? (packet => activePool.render(packet))
            : (dependencies.renderDirectPage ? (async packet => dependencies.renderDirectPage(packet))
                : null));
    let ownedPool = null;
    const renderFn = renderAsync || (packet => {
        if (!ownedPool) ownedPool = createRenderWorkerPool({ size: Math.min(2, projection.pages.length || 1) });
        return ownedPool.render(packet);
    });
    const rawPageByKey = new Map(item.pages.map(raw => [raw.pageKey, raw]));
    const sourceDisclosure = sourceDisclosureProof(item, sourceDescriptor);
    const pageDisclosure = pageDisclosureFor(item, sourceDescriptor);
    const assets = new Map();
    const pages = [];
    try {
        const renderedResults = await Promise.all(projection.pages.map(async page => {
            const rawPage = rawPageByKey.get(page.pageKey);
            const { scope, aggregateUrl } = resolveRenderScopeAndAggregateUrl(rawPage, item, dependencies);
            const rawResult = await renderFn({
                directStaging: true,
                paper: directPaper(item, display),
                publicationSource: publication,
                ...(publication ? { expectedSourceId: sourceDescriptor.sourceId } : {}),
                sourceText,
                cohortDate: page.cohortDate,
                ...(scope ? { scope } : {}),
                ...(aggregateUrl ? { aggregateUrl } : {})
            });
            return { page, result: normalizeRendererResult(rawResult, page) };
        }));
        for (const { page, result } of renderedResults) {
            validateConferenceWorkbenchAssets({ item, sourceDescriptor, analysis, page,
                markdown: result.markdown, assets: result.assets });
            for (const asset of result.assets) {
                const previous = assets.get(asset.record.path);
                if (previous && previous.record.sha256 !== asset.record.sha256) fail(`页面生成器为论文 ${item.paperId} 的同一资源路径返回了不同内容。`);
                assets.set(asset.record.path, asset);
            }
            const markdown = injectTopDisclosure(result.markdown, pageDisclosure);
            const relative = renderedPath(page); const bytes = Buffer.from(markdown, 'utf8'); const contentSha256 = sha256(bytes);
            if (writeExact(safeTarget(root, relative, `论文 ${item.paperId} 的生成页面`), bytes) !== contentSha256) {
                fail(`论文 ${item.paperId} 的页面写入 SHA 与待写入内容不一致。`);
            }
            const reviewContext = buildPageReviewContext({
                item,
                sourceDescriptor,
                publicationSource: publication,
                analysis: display,
                assets: result.assets,
                markdown
            });
            pages.push({
                pageKey: page.pageKey,
                pagePath: page.pagePath,
                primaryUrl: page.primaryUrl,
                cohortDate: page.cohortDate,
                sourcePageContentSha256: page.pageContentSha256,
                stagedPath: relative,
                contentSha256,
                ...(reviewContext.paper ? { paper: reviewContext.paper } : {}),
                ...(reviewContext.publicationFigureContexts ? { publicationFigureContexts: reviewContext.publicationFigureContexts } : {})
            });
        }
    } finally {
        if (ownedPool) await ownedPool.close();
    }
    for (const asset of assets.values()) {
        const rootAssets = path.join(root, 'assets');
        if (writeExact(safeTarget(rootAssets, asset.record.path, `论文 ${item.paperId} 的生成资源`), asset.bytes) !== asset.record.sha256) {
            fail(`论文 ${item.paperId} 的资源写入 SHA 与待写入内容不一致。`);
        }
    }
    if (cachedRendererImplementationSha256(dependencies) !== rendererImplementationSha256) {
        fail(`论文 ${item.paperId} 的页面生成期间，生成器的实现指纹发生变化。`);
    }
    const manifest = buildManifest({ item, projection, source, publicationSource: publication,
        analysis: analysisProof, sourceDisclosure,
        stagingInputSha256, stagingBindingSha256,
        rendererImplementationSha256, pages, assets: [...assets.values()].map(asset => asset.record) });
    writeExact(manifestFile, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
    return validateManifest({ value: manifest, item, sourceDescriptor, publicationSource: publication,
        artifact, analysis, stagingInputSha256, stagingBindingSha256,
        directory: root, rendererImplementationSha256, assertCompleteAnalysis: dependencies.assertCompleteAnalysis });
}

module.exports = { CONTRACT, VERSION, PUBLICATION_SOURCE_CONTRACT, PUBLICATION_METADATA_V2_CONTRACT,
    HistoricalDirectPageStagingError,
    stableHash, stagingDirectories, pageProjection, directPaper, publicationSourceProof, publicationTitle,
    sourceProof, readerProof, priorPreprintDisclosureProof, priorPreprintPageDisclosure,
    arxivHistoricalVersionDisclosureProof, arxivHistoricalVersionPageDisclosure,
    sourceDisclosureProof, pageDisclosureFor, injectTopDisclosure, hasExactTopDisclosure,
    buildPageReviewContext, expectedPublicationFigureSourceNote, validatePublicationFigureContextEntry,
    resolveRenderScopeAndAggregateUrl,
    createRenderWorkerPool, withRenderWorkerPool,
    buildManifest, receipt, validateManifest, presentHistoricalMarkdown, stageDirectPages, stageDirectPagesAsync,
    conferenceWorkbenchRoot, validateConferenceWorkbenchAssets,
    resetRendererImplementationShaCache,
    currentRendererImplementationSha256: cachedRendererImplementationSha256 };
