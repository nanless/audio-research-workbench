'use strict';

// 给每份历史 arXiv 来源配的独立发布元数据附件，只和发布有关。
// 这些文件不改动任何来源 generation，
// 也不进入分析/模型输入。
// 每次读取都从原始官方 Atom 响应重新提取元数据，并核对它对应的那组四份来源文件。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const freshSource = require('./fresh-arxiv-rewrite-source.js');
const freshRun = require('./fresh-rewrite-run.js');
const metadataApi = require('./arxiv-metadata-source.js');
const { sharedArxivOriginGate } = require('./arxiv-origin-gate.js');
const { detectHttpConnectProxyUrl } = require('../utils.js');
const codec = require('./protocol-codec');
const { recordHeaderFor: readRecordHeader } = require('./workflow-record-format');

const CONTRACT = codec.contract('historical-arxiv-publication-metadata');
const MANIFEST_CONTRACT = codec.contract('historical-arxiv-publication-metadata-manifest');
const METADATA_V2_CONTRACT = 'historical-arxiv-publication-metadata-v2';
const MANIFEST_V2_CONTRACT = 'historical-arxiv-publication-metadata-manifest-v2';
const DEFAULT_BATCH_SIZE = 75;
const MAX_BATCH_SIZE = 100;
const MAX_BATCH_ATOM_BYTES = 16 * 1024 * 1024;
const MANIFEST_NAME = 'metadata-manifest.json';
const METADATA_NAME = 'metadata.json';
const ATOM_NAME = 'metadata.atom.xml';
const FILES = Object.freeze([ATOM_NAME, MANIFEST_NAME, METADATA_NAME]);
const SHA_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^\d{4}\.\d{4,5}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const MAX_ATOM_BYTES = metadataApi.MAX_BYTES;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

class HistoricalArxivPublicationMetadataError extends Error {
    constructor(message) {
        super(`历史 arXiv 发布元数据被拒绝：${message}`);
        this.name = 'HistoricalArxivPublicationMetadataError';
        this.code = 'HISTORICAL_ARXIV_PUBLICATION_METADATA_INTEGRITY';
        this.retryable = false;
    }
}
const fail = message => { throw new HistoricalArxivPublicationMetadataError(message); };
function recordHeaderFor(value, family) {
    try { return readRecordHeader(value, family); }
    catch (error) { fail(`来源格式声明不符合要求：${error.message}`); }
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}
const canonicalJson = value => `${JSON.stringify(canonical(value), null, 2)}\n`;
const exactKeys = (value, keys, label) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).sort().join('\0') !== keys.slice().sort().join('\0')) fail(`${label} 的字段结构无效`);
};
function arxivId(value) {
    const id = String(value || '').trim().replace(/^arxiv:/i, '').replace(/v\d+$/i, '');
    if (!ID_RE.test(id)) fail('arXiv ID 无效：移除版本号后，点号前须为四位数字，点号后须为四位或五位数字');
    return id;
}

function normalizeQuerySourceId(rawId, explicitQuerySourceId = null) {
    const id = arxivId(rawId);
    const rawQuery = explicitQuerySourceId !== null && explicitQuerySourceId !== undefined
        ? String(explicitQuerySourceId).trim().replace(/^arxiv:/i, '')
        : String(rawId || '').trim().replace(/^arxiv:/i, '');
    const match = rawQuery.match(/^(\d{4}\.\d{4,5})(?:v([1-9]\d*))?$/i);
    if (!match || match[1] !== id) {
        fail('Atom 查询的来源 ID 必须与请求的不带版本号的论文 ID 对应');
    }
    return match[2] ? `${match[1]}v${match[2]}` : match[1];
}

function wrapSingleEntryAtom(entryXml) {
    const text = String(entryXml || '');
    if (!/^<entry(?:\s[^>]*)?>[\s\S]*<\/entry>$/.test(text)) {
        fail('metadata-v2 的 Atom 切片必须是完整的单个 <entry>...</entry> 元素');
    }
    return '<?xml version="1.0" encoding="UTF-8"?>'
        + '<feed xmlns="http://www.w3.org/2005/Atom" '
        + 'xmlns:arxiv="http://arxiv.org/schemas/atom" '
        + 'xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">'
        + '<opensearch:totalResults>1</opensearch:totalResults>'
        + '<opensearch:startIndex>0</opensearch:startIndex>'
        + '<opensearch:itemsPerPage>1</opensearch:itemsPerPage>'
        + text
        + '</feed>';
}

function buildBatchQueryUrl(queryIds) {
    return `https://export.arxiv.org/api/query?id_list=${queryIds.map(id => encodeURIComponent(id)).join(',')}&max_results=${queryIds.length}`;
}

function isMetadataV2Result(result) {
    return result?.proof?.contract === METADATA_V2_CONTRACT;
}

function parseOfficialArxivBatchMetadataResponse(requests, responseData, dependencies = {}) {
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > MAX_BATCH_SIZE) {
        fail(`批量 Atom 查询必须包含 1 到 ${MAX_BATCH_SIZE} 篇论文`);
    }
    if (typeof responseData !== 'string') fail('批量 Atom 响应正文必须是字符串');
    const batchBytes = Buffer.from(responseData, 'utf8');
    if (batchBytes.length < 1 || batchBytes.length > MAX_BATCH_ATOM_BYTES) {
        fail('批量 Atom 响应为空或超过允许的字节数');
    }
    const fetchPapers = dependencies.fetchPapers || require('../fetch-papers.js');
    if (!(dependencies.hasSignature || fetchPapers.hasApiResponseSignature)(responseData)) {
        fail('批量 Atom 响应缺少用于识别 API 响应的格式标记');
    }
    const normalizedRequests = [];
    const seenIds = new Set();
    for (const item of requests) {
        const rawId = typeof item === 'string' ? item : item?.arxivId ?? item?.paperId;
        const explicitQuery = typeof item === 'object' && item !== null ? item.querySourceId : null;
        const id = arxivId(rawId);
        if (seenIds.has(id)) fail(`批量 Atom 查询包含重复的论文 ID：${id}`);
        seenIds.add(id);
        normalizedRequests.push({ arxivId: id, querySourceId: normalizeQuerySourceId(rawId, explicitQuery) });
    }
    const reqById = new Map(normalizedRequests.map(item => [item.arxivId, item]));
    const batchQueryIds = normalizedRequests.map(item => item.querySourceId);
    const batchSourceName = buildBatchQueryUrl(batchQueryIds);
    const batchResponseSha256 = sha256(batchBytes);
    const observedAt = dependencies.observedAt || (dependencies.now || (() => new Date().toISOString()))();
    const observedDate = new Date(observedAt);
    if (typeof observedAt !== 'string' || !Number.isFinite(observedDate.getTime())
        || observedDate.toISOString() !== observedAt) {
        fail('批量 Atom 响应的获取时间必须是有效的标准 ISO 时间字符串');
    }
    const entriesById = new Map();
    const entryRe = /<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/g;
    let previousCharIndex = 0;
    let previousByteOffset = 0;
    for (const match of responseData.matchAll(entryRe)) {
        const entryXml = match[0];
        const charStart = match.index;
        previousByteOffset += Buffer.byteLength(responseData.slice(previousCharIndex, charStart), 'utf8');
        const entryBytes = Buffer.from(entryXml, 'utf8');
        const entryByteStart = previousByteOffset;
        const entryByteEnd = entryByteStart + entryBytes.length;
        previousCharIndex = charStart + entryXml.length;
        previousByteOffset = entryByteEnd;
        if (!batchBytes.subarray(entryByteStart, entryByteEnd).equals(entryBytes)) {
            fail('批量 Atom 响应的 <entry> 字节切片偏移不一致');
        }
        const idMatch = entryXml.match(/<id>\s*(?:https?:\/\/)?arxiv\.org\/abs\/(\d{4}\.\d{4,5})v([1-9]\d*)\s*<\/id>/i);
        if (!idMatch) fail('批量 Atom 响应包含无法识别论文 ID 的 <entry> 条目');
        const id = idMatch[1];
        const req = reqById.get(id);
        if (!req) fail(`批量 Atom 响应返回了未请求的论文条目：${id}`);
        if (entriesById.has(id)) fail(`批量 Atom 响应包含重复的论文条目：${id}`);
        const parsed = metadataApi.parseOfficialArxivMetadataResponse(id, wrapSingleEntryAtom(entryXml), {
            ...dependencies,
            querySourceId: req.querySourceId
        });
        const entrySha256 = sha256(entryBytes);
        entriesById.set(id, {
            metadata: parsed.metadata,
            rawBytes: entryBytes,
            proof: {
                contract: METADATA_V2_CONTRACT,
                paperId: `arxiv:${id}`,
                sourceName: batchSourceName,
                querySourceId: req.querySourceId,
                fileSha256: batchResponseSha256,
                batchResponseSha256,
                batchResponseBytes: batchBytes.length,
                batchQueryIds: batchQueryIds.slice(),
                entrySha256,
                entryBytes: entryBytes.length,
                entryByteStart,
                entryByteEnd,
                recordSha256: parsed.proof.recordSha256,
                entryVersion: parsed.proof.entryVersion,
                entryUpdatedAt: parsed.proof.entryUpdatedAt,
                publishedAt: parsed.proof.publishedAt,
                observedAt
            }
        });
    }
    const missingIds = normalizedRequests.map(item => item.arxivId).filter(id => !entriesById.has(id));
    if (missingIds.length && dependencies.allowPartial !== true) {
        fail(`批量 Atom 响应缺少以下请求的论文条目：${missingIds.join(', ')}`);
    }
    return {
        batchSourceName,
        batchQueryIds,
        batchResponseBytes: batchBytes.length,
        batchResponseSha256,
        observedAt,
        entriesById,
        missingIds
    };
}

async function fetchOfficialArxivMetadataBatch(requests, dependencies = {}) {
    if (!Array.isArray(requests) || requests.length === 0) {
        fail('批量 Atom 查询的论文列表不能为空');
    }
    const batchSize = dependencies.batchSize ?? DEFAULT_BATCH_SIZE;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
        fail(`批量 Atom 查询的批次大小必须在 1 到 ${MAX_BATCH_SIZE} 之间`);
    }
    const proxyUrl = (dependencies.detectProxy || detectHttpConnectProxyUrl)();
    if (!proxyUrl) fail('必须通过 HTTPS_PROXY 或 HTTP_PROXY 配置 HTTP CONNECT 代理');
    const fetchPapers = dependencies.fetchPapers || require('../fetch-papers.js');
    const requestFn = dependencies.requestFn || fetchPapers.httpsRequestWithProxy;
    const arxivOriginGate = dependencies.arxivOriginGate || sharedArxivOriginGate;
    const normalizedRequests = [];
    const seenIds = new Set();
    for (const item of requests) {
        const rawId = typeof item === 'string' ? item : item?.arxivId ?? item?.paperId;
        const explicitQuery = typeof item === 'object' && item !== null ? item.querySourceId : null;
        const id = arxivId(rawId);
        if (seenIds.has(id)) fail(`批量 Atom 查询包含重复的论文 ID：${id}`);
        seenIds.add(id);
        normalizedRequests.push({ arxivId: id, querySourceId: normalizeQuerySourceId(rawId, explicitQuery) });
    }
    const byId = new Map();
    const batches = [];
    const maxAttempts = metadataApi.MAX_FETCH_ATTEMPTS;
    for (let offset = 0; offset < normalizedRequests.length; offset += batchSize) {
        const chunk = normalizedRequests.slice(offset, offset + batchSize);
        const queryIds = chunk.map(item => item.querySourceId);
        const url = buildBatchQueryUrl(queryIds);
        let response;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            try {
                response = await arxivOriginGate.run(() => requestFn(url, {
                    'User-Agent': dependencies.userAgent || 'audio-paper-digest historical metadata batch/2.0',
                    Accept: 'application/atom+xml,application/xml,text/xml;q=0.9'
                }, proxyUrl, dependencies.timeoutMs || 60000, MAX_BATCH_ATOM_BYTES));
            } catch (error) {
                if (!metadataApi.isTransientAtomFetchError(error)) throw error;
                if (attempt === maxAttempts) {
                    const wrapped = new Error(`官方 arXiv 批量元数据请求遇到临时传输故障，尝试 ${attempt} 次后仍失败`, { cause: error });
                    wrapped.code = 'ARXIV_METADATA_NETWORK_TRANSIENT';
                    wrapped.retryable = true;
                    wrapped.attempts = attempt;
                    throw wrapped;
                }
                continue;
            }
            const status = Number(response?.status);
            if (status === 429 || status === 403) {
                arxivOriginGate.recordRateLimitResponse?.(response?.headers);
            }
            const transientStatus = [408, 425, 429].includes(status) || status >= 500;
            if (!transientStatus) break;
            if (attempt === maxAttempts) {
                const err = new Error(`官方 arXiv 批量元数据请求尝试 ${attempt} 次后仍返回临时错误 HTTP ${status}`);
                err.code = 'ARXIV_METADATA_HTTP_TRANSIENT';
                err.retryable = true;
                err.httpStatus = status;
                err.attempts = attempt;
                throw err;
            }
        }
        if (response?.status !== 200 || typeof response.data !== 'string') {
            fail(`批量 Atom API 返回 HTTP ${response?.status ?? '未知'}，或响应正文不是字符串`);
        }
        const observedAt = (dependencies.now || (() => new Date().toISOString()))();
        const parsedBatch = parseOfficialArxivBatchMetadataResponse(chunk, response.data, {
            ...dependencies,
            observedAt
        });
        batches.push({
            batchSourceName: parsedBatch.batchSourceName,
            batchQueryIds: parsedBatch.batchQueryIds,
            batchResponseBytes: parsedBatch.batchResponseBytes,
            batchResponseSha256: parsedBatch.batchResponseSha256,
            observedAt: parsedBatch.observedAt,
            entryCount: parsedBatch.entriesById.size
        });
        for (const [id, entryResult] of parsedBatch.entriesById.entries()) {
            byId.set(id, entryResult);
        }
    }
    return { byId, batches };
}
function generationName(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 999999999) fail('获取序号 generation 必须是大于零且不超过 999999999 的安全整数');
    return `generation-${String(value).padStart(6, '0')}`;
}
function safeDirectory(directory, create = false, label = '目录') {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail(`${label} 必须是绝对路径`);
    const absolute = path.resolve(directory); let cursor = path.parse(absolute).root;
    for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part); let stat;
        try { stat = fs.lstatSync(cursor); }
        catch (error) {
            if (error.code !== 'ENOENT' || !create) throw error;
            fs.mkdirSync(cursor, { mode: 0o700 }); stat = fs.lstatSync(cursor);
        }
        if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} 不安全：必须是普通目录，不能是符号链接：${cursor}`);
    }
    return absolute;
}
function readPrivateFile(filename, maximum, label) {
    let fd;
    try {
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maximum) fail(`${label} 不安全：必须是只有一个硬链接的普通文件，且字节数须在允许范围内`);
        if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) fail(`${label} 权限必须为 0600`);
        return fs.readFileSync(fd);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function writePrivateFile(directory, name, bytes) {
    const target = path.join(directory, name); let fd;
    try {
        fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
            | fs.constants.O_NOFOLLOW, 0o600);
        fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function fsyncDirectory(directory) {
    let fd;
    try { fd = fs.openSync(directory, fs.constants.O_RDONLY); fs.fsyncSync(fd); }
    catch (error) { if (!['EINVAL', 'EPERM', 'EISDIR'].includes(error.code)) throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}
function sidecarDirectory(rootDir, id, generation) {
    return path.join(path.resolve(rootDir), arxivId(id), generationName(generation));
}
function sourceSnapshotSha(details) {
    return freshRun.stableHash({ paperId: details.paperId, source: details.source, sourceId: details.sourceId,
        textSha256: sha256(Buffer.from(details.text, 'utf8')), structuredArtifacts: details.structuredArtifacts,
        ...(details.sourceVersion ? { sourceVersion: details.sourceVersion } : {}) });
}
function normalizedOfficialResult(id, result) {
    if (!result || typeof result !== 'object' || !Buffer.isBuffer(result.rawBytes)
        && !(result.rawBytes instanceof Uint8Array)) fail('必须提供官方 Atom 提取结果及原始字节');
    const rawBytes = Buffer.from(result.rawBytes);
    if (rawBytes.length < 1 || rawBytes.length > MAX_ATOM_BYTES) fail('官方 Atom 响应为空或超过允许的字节数');
    const proof = result.proof;
    const querySourceId = proof?.querySourceId;
    if (isMetadataV2Result(result)) {
        const entryXml = rawBytes.toString('utf8');
        const replayed = metadataApi.parseOfficialArxivMetadataResponse(id, wrapSingleEntryAtom(entryXml), { querySourceId });
        const replayedHash = freshRun.stableHash(replayed.metadata);
        const resultHash = freshRun.stableHash(result.metadata);
        const observedAt = proof?.observedAt;
        const batchQueryIds = Array.isArray(proof.batchQueryIds) ? proof.batchQueryIds : [];
        const expectedBatchSourceName = batchQueryIds.length ? buildBatchQueryUrl(batchQueryIds) : '';
        if (proof.paperId !== `arxiv:${id}`
            || !batchQueryIds.length || batchQueryIds.length > MAX_BATCH_SIZE
            || !batchQueryIds.includes(replayed.proof.querySourceId)
            || proof.sourceName !== expectedBatchSourceName
            || proof.querySourceId !== replayed.proof.querySourceId
            || !SHA_RE.test(String(proof.batchResponseSha256 || ''))
            || proof.fileSha256 !== proof.batchResponseSha256
            || !Number.isSafeInteger(proof.batchResponseBytes) || proof.batchResponseBytes < rawBytes.length
            || proof.batchResponseBytes > MAX_BATCH_ATOM_BYTES
            || !Number.isSafeInteger(proof.entryByteStart) || proof.entryByteStart < 0
            || !Number.isSafeInteger(proof.entryByteEnd) || proof.entryByteEnd > proof.batchResponseBytes
            || proof.entryByteEnd - proof.entryByteStart !== rawBytes.length
            || proof.entryBytes !== rawBytes.length
            || proof.entrySha256 !== sha256(rawBytes)
            || proof.recordSha256 !== replayedHash || resultHash !== replayedHash
            || proof.entryVersion !== replayed.proof.entryVersion
            || proof.entryUpdatedAt !== replayed.proof.entryUpdatedAt
            || proof.publishedAt !== replayed.proof.publishedAt
            || typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))
            || new Date(observedAt).toISOString() !== observedAt) {
            fail('官方批量 Atom 提取结果或获取记录无法根据原始 <entry> 切片重新核对');
        }
        return {
            metadata: replayed.metadata,
            rawBytes,
            proof: {
                contract: METADATA_V2_CONTRACT,
                paperId: `arxiv:${id}`,
                sourceName: expectedBatchSourceName,
                querySourceId: replayed.proof.querySourceId,
                fileSha256: proof.batchResponseSha256,
                batchResponseSha256: proof.batchResponseSha256,
                batchResponseBytes: proof.batchResponseBytes,
                batchQueryIds: batchQueryIds.slice(),
                entrySha256: sha256(rawBytes),
                entryBytes: rawBytes.length,
                entryByteStart: proof.entryByteStart,
                entryByteEnd: proof.entryByteEnd,
                recordSha256: replayedHash,
                entryVersion: replayed.proof.entryVersion,
                entryUpdatedAt: replayed.proof.entryUpdatedAt,
                publishedAt: replayed.proof.publishedAt,
                observedAt
            }
        };
    }
    const replayed = metadataApi.parseOfficialArxivMetadataResponse(id, rawBytes.toString('utf8'), { querySourceId });
    const legacyBase = metadataApi.stripOptionalPublicationMetadata(replayed.metadata);
    const replayedHash = freshRun.stableHash(replayed.metadata);
    const legacyHash = freshRun.stableHash(legacyBase);
    const resultHash = freshRun.stableHash(result.metadata);
    const matchesCurrent = proof?.recordSha256 === replayedHash && resultHash === replayedHash;
    const matchesLegacy = proof?.recordSha256 === legacyHash && resultHash === legacyHash;
    const observedAt = proof?.observedAt;
    if (!proof || proof.contract !== metadataApi.CONTRACT || proof.paperId !== `arxiv:${id}`
        || proof.sourceName !== replayed.proof.sourceName || proof.querySourceId !== replayed.proof.querySourceId
        || proof.fileSha256 !== sha256(rawBytes)
        || (!matchesCurrent && !matchesLegacy)
        || proof.entryVersion !== replayed.proof.entryVersion
        || proof.entryUpdatedAt !== replayed.proof.entryUpdatedAt
        || proof.publishedAt !== replayed.proof.publishedAt
        || typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))
        || new Date(observedAt).toISOString() !== observedAt) {
        fail('官方 Atom 提取结果或获取记录无法根据原始响应重新核对');
    }
    const chosenMetadata = matchesCurrent ? replayed.metadata : legacyBase;
    const chosenRecordSha = matchesCurrent ? replayedHash : legacyHash;
    return { ...replayed, metadata: chosenMetadata,
        proof: { ...replayed.proof, recordSha256: chosenRecordSha, observedAt } };
}
function sourceBinding(sourceRoot, id, generation) {
    const source = freshSource.readFreshArxivRewriteSource({ rootDir: sourceRoot, arxivId: id, generation });
    const timestamps = [source.manifest.capturedAt, source.manifest.text.fetchedAt, source.manifest.pdf.fetchedAt];
    const milliseconds = timestamps.map(value => new Date(value).getTime());
    if (milliseconds.some(value => !Number.isFinite(value))) fail('已封存来源的获取时间无效');
    const sourceVersionIdentitySha256 = source.runtimeDetails.sourceVersion?.identitySha256 || null;
    return { source,
        value: { ...codec.recordHeader(source.manifest.contract, 'fresh-arxiv-source-manifest', source.manifest.schemaFingerprint),
            generation, sourceManifestSha256: source.sourceManifestSha256,
            sourceSnapshotSha256: sourceSnapshotSha(source.runtimeDetails),
            sourceTextSha256: source.manifest.text.responseSha256, sourceId: source.manifest.text.sourceId,
            sourceCapturedAt: source.manifest.capturedAt, textFetchedAt: source.manifest.text.fetchedAt,
            pdfFetchedAt: source.manifest.pdf.fetchedAt,
            sourceEarliestCapturedAt: new Date(Math.min(...milliseconds)).toISOString(),
            sourceLatestCapturedAt: new Date(Math.max(...milliseconds)).toISOString(),
            ...(sourceVersionIdentitySha256 ? { sourceVersionIdentitySha256 } : {}) } };
}
function validateOfficialCompatibility({ sourceRoot, arxivId: value, generation, officialResult } = {}) {
    const id = arxivId(value);
    const source = sourceBinding(sourceRoot, id, generation).value;
    const official = normalizedOfficialResult(id, officialResult);
    if (Date.parse(official.proof.publishedAt) > Date.parse(official.proof.entryUpdatedAt)) {
        fail('官方 Atom 的发表时间晚于更新时间');
    }
    if (Date.parse(official.proof.entryUpdatedAt) > Date.parse(official.proof.observedAt)) {
        fail('官方 Atom 的更新时间晚于记录的获取时间');
    }
    if (Date.parse(official.proof.entryUpdatedAt) > Date.parse(source.sourceEarliestCapturedAt)) {
        fail('官方 Atom 条目比本组已封存来源更新；须重新抓取并封存下一获取序号的来源');
    }
    const sourceVersion = source.sourceId.match(/v([1-9]\d*)$/i);
    if (sourceVersion && Number(sourceVersion[1]) !== official.proof.entryVersion) {
        fail('官方 Atom 条目的版本与已封存来源指定的版本不同');
    }
    if (!sourceVersion && Date.parse(official.proof.observedAt) < Date.parse(source.sourceLatestCapturedAt)) {
        fail('官方 Atom 响应的获取时间早于不带版本号的已封存来源；须重新抓取官方元数据');
    }
    if (official.proof.querySourceId !== source.sourceId) {
        fail('官方 Atom 查询未对应已封存来源的确切来源 ID');
    }
    return { source, official };
}
function querySourceIdForSource({ sourceRoot, arxivId: value, generation } = {}) {
    const id = arxivId(value);
    return sourceBinding(sourceRoot, id, generation).value.sourceId;
}
function manifestFor({ id, generation, capturedAt, source, official, metadataBytes }) {
    const abstract = official.metadata.abstract;
    if (official.proof.contract === METADATA_V2_CONTRACT) {
        return {
            contract: MANIFEST_V2_CONTRACT,
            version: 2,
            paperId: `arxiv:${id}`,
            arxivId: id,
            generation,
            capturedAt: new Date(capturedAt).toISOString(),
            source,
            atom: {
                contract: METADATA_V2_CONTRACT,
                filename: ATOM_NAME,
                sourceName: official.proof.sourceName,
                querySourceId: official.proof.querySourceId,
                batchQueryIds: official.proof.batchQueryIds.slice(),
                batchResponseBytes: official.proof.batchResponseBytes,
                batchResponseSha256: official.proof.batchResponseSha256,
                entryByteStart: official.proof.entryByteStart,
                entryByteEnd: official.proof.entryByteEnd,
                entryBytes: official.rawBytes.length,
                entrySha256: official.proof.entrySha256,
                responseBytes: official.rawBytes.length,
                responseSha256: official.proof.entrySha256,
                entryVersion: official.proof.entryVersion,
                entryUpdatedAt: official.proof.entryUpdatedAt,
                publishedAt: official.proof.publishedAt,
                observedAt: official.proof.observedAt
            },
            metadata: {
                filename: METADATA_NAME,
                responseBytes: metadataBytes.length,
                responseSha256: sha256(metadataBytes),
                recordSha256: official.proof.recordSha256,
                abstractSha256: sha256(Buffer.from(abstract, 'utf8'))
            }
        };
    }
    return { ...codec.recordHeader(MANIFEST_CONTRACT, 'historical-arxiv-publication-metadata-manifest'), paperId: `arxiv:${id}`, arxivId: id, generation,
        capturedAt: new Date(capturedAt).toISOString(), source,
        atom: { contract: metadataApi.CONTRACT, filename: ATOM_NAME, sourceName: official.proof.sourceName,
            querySourceId: official.proof.querySourceId,
            responseBytes: official.rawBytes.length, responseSha256: official.proof.fileSha256,
            entryVersion: official.proof.entryVersion, entryUpdatedAt: official.proof.entryUpdatedAt,
            publishedAt: official.proof.publishedAt, observedAt: official.proof.observedAt },
        metadata: { filename: METADATA_NAME, responseBytes: metadataBytes.length,
            responseSha256: sha256(metadataBytes), recordSha256: official.proof.recordSha256,
            abstractSha256: sha256(Buffer.from(abstract, 'utf8')) } };
}

function readPublicationMetadataV2({ directory, id, generation, sourceRoot, manifest, manifestBytes, metadata, metadataBytes, atomBytes }) {
    exactKeys(manifest, ['contract', 'version', 'paperId', 'arxivId', 'generation', 'capturedAt', 'source', 'atom', 'metadata'], '元数据清单 v2');
    const hasSourceVersion = Object.hasOwn(manifest.source || {}, 'sourceVersionIdentitySha256');
    const sourceHeader = recordHeaderFor(manifest.source, 'fresh-arxiv-source-manifest');
    exactKeys(manifest.source, [...Object.keys(sourceHeader), 'generation', 'sourceManifestSha256', 'sourceSnapshotSha256',
        'sourceTextSha256', 'sourceId', 'sourceCapturedAt', 'textFetchedAt', 'pdfFetchedAt',
        'sourceEarliestCapturedAt', 'sourceLatestCapturedAt',
        ...(hasSourceVersion ? ['sourceVersionIdentitySha256'] : [])], '来源对应记录');
    exactKeys(manifest.atom, ['contract', 'filename', 'sourceName', 'querySourceId', 'batchQueryIds',
        'batchResponseBytes', 'batchResponseSha256', 'entryByteStart', 'entryByteEnd', 'entryBytes', 'entrySha256',
        'responseBytes', 'responseSha256', 'entryVersion', 'entryUpdatedAt', 'publishedAt', 'observedAt'], '批量 Atom 对应记录');
    exactKeys(manifest.metadata, ['filename', 'responseBytes', 'responseSha256', 'recordSha256', 'abstractSha256'], '元数据对应记录');
    const batchQueryIds = Array.isArray(manifest.atom.batchQueryIds) ? manifest.atom.batchQueryIds : [];
    const expectedBatchSourceName = batchQueryIds.length ? buildBatchQueryUrl(batchQueryIds) : '';
    const atomSha = sha256(atomBytes);
    if (manifest.version !== 2
        || manifest.paperId !== `arxiv:${id}`
        || manifest.arxivId !== id || manifest.generation !== generation
        || !Number.isFinite(Date.parse(manifest.capturedAt)) || new Date(manifest.capturedAt).toISOString() !== manifest.capturedAt
        || manifest.atom.contract !== METADATA_V2_CONTRACT || manifest.atom.filename !== ATOM_NAME
        || !batchQueryIds.length || batchQueryIds.length > MAX_BATCH_SIZE
        || !batchQueryIds.includes(manifest.atom.querySourceId)
        || manifest.atom.sourceName !== expectedBatchSourceName
        || !Number.isSafeInteger(manifest.atom.batchResponseBytes) || manifest.atom.batchResponseBytes < atomBytes.length
        || manifest.atom.batchResponseBytes > MAX_BATCH_ATOM_BYTES
        || !Number.isSafeInteger(manifest.atom.entryByteStart) || manifest.atom.entryByteStart < 0
        || !Number.isSafeInteger(manifest.atom.entryByteEnd) || manifest.atom.entryByteEnd > manifest.atom.batchResponseBytes
        || manifest.atom.entryByteEnd - manifest.atom.entryByteStart !== atomBytes.length
        || manifest.atom.entryBytes !== atomBytes.length
        || manifest.atom.responseBytes !== atomBytes.length
        || manifest.atom.entrySha256 !== atomSha || manifest.atom.responseSha256 !== atomSha
        || !Number.isSafeInteger(manifest.atom.entryVersion) || manifest.atom.entryVersion < 1
        || ![manifest.atom.entryUpdatedAt, manifest.atom.publishedAt, manifest.atom.observedAt,
            manifest.source.sourceCapturedAt, manifest.source.textFetchedAt, manifest.source.pdfFetchedAt,
            manifest.source.sourceEarliestCapturedAt, manifest.source.sourceLatestCapturedAt]
            .every(item => typeof item === 'string' && Number.isFinite(Date.parse(item))
                && new Date(item).toISOString() === item)
        || manifest.metadata.filename !== METADATA_NAME
        || ![manifest.source.sourceManifestSha256, manifest.source.sourceSnapshotSha256,
            manifest.source.sourceTextSha256, manifest.atom.batchResponseSha256, manifest.atom.entrySha256,
            manifest.atom.responseSha256, manifest.metadata.responseSha256,
            manifest.metadata.recordSha256, manifest.metadata.abstractSha256].every(item => SHA_RE.test(String(item || '')))
        || manifest.metadata.responseBytes !== metadataBytes.length || manifest.metadata.responseSha256 !== sha256(metadataBytes)) {
        fail('发布元数据 v2 清单的字段、论文身份、批量切片偏移或 SHA 与记录不同');
    }
    if (Date.parse(manifest.capturedAt) < Date.parse(manifest.atom.observedAt)) {
        fail('发布元数据的封存时间早于官方 Atom 响应的获取时间');
    }
    const official = metadataApi.parseOfficialArxivMetadataResponse(id, wrapSingleEntryAtom(atomBytes.toString('utf8')), {
        querySourceId: manifest.atom.querySourceId
    });
    const officialHash = freshRun.stableHash(official.metadata);
    const storedHash = freshRun.stableHash(metadata);
    if (official.proof.querySourceId !== manifest.atom.querySourceId
        || officialHash !== manifest.metadata.recordSha256 || storedHash !== officialHash
        || official.proof.entryVersion !== manifest.atom.entryVersion
        || official.proof.entryUpdatedAt !== manifest.atom.entryUpdatedAt
        || official.proof.publishedAt !== manifest.atom.publishedAt
        || sha256(Buffer.from(metadata.abstract, 'utf8')) !== manifest.metadata.abstractSha256) {
        fail('发布元数据 v2 记录无法根据原始官方 Atom <entry> 切片重新核对');
    }
    const bound = sourceBinding(sourceRoot, id, generation).value;
    if (freshRun.stableHash(bound) !== freshRun.stableHash(manifest.source)) {
        fail('发布元数据不再对应这组已封存的来源文件');
    }
    if (Date.parse(manifest.atom.entryUpdatedAt) > Date.parse(bound.sourceEarliestCapturedAt)) {
        fail('官方 Atom 条目比本组已封存来源更新；须重新抓取并封存下一获取序号的来源');
    }
    if (Date.parse(manifest.atom.publishedAt) > Date.parse(manifest.atom.entryUpdatedAt)) {
        fail('官方 Atom 的发表时间晚于更新时间');
    }
    if (Date.parse(manifest.atom.entryUpdatedAt) > Date.parse(manifest.atom.observedAt)) {
        fail('官方 Atom 的更新时间晚于记录的获取时间');
    }
    const sourceVersion = bound.sourceId.match(/v([1-9]\d*)$/i);
    if (sourceVersion && Number(sourceVersion[1]) !== manifest.atom.entryVersion) {
        fail('官方 Atom 条目的版本与已封存来源指定的版本不同');
    }
    if (!sourceVersion && Date.parse(manifest.atom.observedAt) < Date.parse(bound.sourceLatestCapturedAt)) {
        fail('官方 Atom 响应的获取时间早于不带版本号的已封存来源；须重新抓取官方元数据');
    }
    if (manifest.atom.querySourceId !== bound.sourceId) {
        fail('官方 Atom 查询未对应已封存来源的确切来源 ID');
    }
    if (!Array.isArray(metadata.authors) || metadata.authors.length === 0
        || metadata.authors.some(author => typeof author !== 'string' || !author.trim())) {
        fail('发布元数据中的作者列表为空或含无效姓名');
    }
    const authors = metadata.authors.map(author => author.trim());
    const optionalExtras = {};
    for (const field of metadataApi.OPTIONAL_METADATA_FIELDS) {
        const val = official.metadata[field];
        if (typeof val === 'string' && val.trim()) optionalExtras[field] = val.trim();
    }
    return {
        directory,
        sourceManifestSha256: manifest.source.sourceManifestSha256,
        sourceSnapshotSha256: manifest.source.sourceSnapshotSha256,
        sourceTextSha256: manifest.source.sourceTextSha256,
        abstract: metadata.abstract,
        authors,
        ...optionalExtras,
        proof: {
            contract: METADATA_V2_CONTRACT,
            version: 2,
            paperId: `arxiv:${id}`,
            manifestSha256: sha256(manifestBytes),
            atomResponseSha256: manifest.atom.batchResponseSha256,
            batchResponseSha256: manifest.atom.batchResponseSha256,
            batchResponseBytes: manifest.atom.batchResponseBytes,
            entrySha256: manifest.atom.entrySha256,
            entryBytes: manifest.atom.entryBytes,
            entryByteStart: manifest.atom.entryByteStart,
            entryByteEnd: manifest.atom.entryByteEnd,
            metadataRecordSha256: manifest.metadata.recordSha256,
            abstractSha256: manifest.metadata.abstractSha256,
            entryVersion: manifest.atom.entryVersion,
            entryUpdatedAt: manifest.atom.entryUpdatedAt,
            publishedAt: manifest.atom.publishedAt,
            observedAt: manifest.atom.observedAt,
            sourceName: manifest.atom.sourceName,
            querySourceId: manifest.atom.querySourceId,
            sourceManifestSha256: manifest.source.sourceManifestSha256,
            sourceSnapshotSha256: manifest.source.sourceSnapshotSha256,
            sourceTextSha256: manifest.source.sourceTextSha256,
            sourceId: manifest.source.sourceId,
            sourceCapturedAt: manifest.source.sourceCapturedAt,
            sourceEarliestCapturedAt: manifest.source.sourceEarliestCapturedAt,
            sourceLatestCapturedAt: manifest.source.sourceLatestCapturedAt,
            generation
        },
        manifest,
        metadata
    };
}

function readPublicationMetadata({ rootDir, sourceRoot, arxivId: value, generation } = {}) {
    const id = arxivId(value); const directory = sidecarDirectory(safeDirectory(rootDir), id, generation);
    safeDirectory(path.join(path.resolve(rootDir), id), false, '发布元数据的论文目录');
    safeDirectory(directory, false, '发布元数据的获取序号目录');
    if (fs.readdirSync(directory).sort().join('\0') !== FILES.slice().sort().join('\0')) {
        fail('本获取序号的发布元数据目录中含额外文件');
    }
    const manifestBytes = readPrivateFile(path.join(directory, MANIFEST_NAME), MAX_JSON_BYTES, '发布元数据清单');
    const metadataBytes = readPrivateFile(path.join(directory, METADATA_NAME), MAX_JSON_BYTES, '发布元数据记录');
    const atomBytes = readPrivateFile(path.join(directory, ATOM_NAME), MAX_ATOM_BYTES, '发布元数据 Atom 响应');
    let manifest; let metadata;
    try { manifest = JSON.parse(manifestBytes.toString('utf8')); metadata = JSON.parse(metadataBytes.toString('utf8')); }
    catch (error) { fail(`发布元数据不是有效 JSON：${error.message}`); }
    if (!manifestBytes.equals(Buffer.from(canonicalJson(manifest)))
        || !metadataBytes.equals(Buffer.from(canonicalJson(metadata)))) fail('发布元数据 JSON 必须按固定的字段顺序和保存格式写入');
    if (manifest?.contract === MANIFEST_V2_CONTRACT) {
        return readPublicationMetadataV2({
            directory, id, generation, sourceRoot, manifest, manifestBytes, metadata, metadataBytes, atomBytes
        });
    }
    const header = recordHeaderFor(manifest, 'historical-arxiv-publication-metadata-manifest');
    exactKeys(manifest, [...Object.keys(header), 'paperId', 'arxivId', 'generation', 'capturedAt', 'source', 'atom', 'metadata'], '元数据清单');
    const hasSourceVersion = Object.hasOwn(manifest.source || {}, 'sourceVersionIdentitySha256');
    const sourceHeader = recordHeaderFor(manifest.source, 'fresh-arxiv-source-manifest');
    exactKeys(manifest.source, [...Object.keys(sourceHeader), 'generation', 'sourceManifestSha256', 'sourceSnapshotSha256',
        'sourceTextSha256', 'sourceId', 'sourceCapturedAt', 'textFetchedAt', 'pdfFetchedAt',
        'sourceEarliestCapturedAt', 'sourceLatestCapturedAt',
        ...(hasSourceVersion ? ['sourceVersionIdentitySha256'] : [])], '来源对应记录');
    exactKeys(manifest.atom, ['contract', 'filename', 'sourceName', 'querySourceId', 'responseBytes', 'responseSha256',
        'entryVersion', 'entryUpdatedAt', 'publishedAt', 'observedAt'], 'Atom 对应记录');
    exactKeys(manifest.metadata, ['filename', 'responseBytes', 'responseSha256', 'recordSha256', 'abstractSha256'], '元数据对应记录');
    if (manifest.paperId !== `arxiv:${id}`
        || manifest.arxivId !== id || manifest.generation !== generation
        || !Number.isFinite(Date.parse(manifest.capturedAt)) || new Date(manifest.capturedAt).toISOString() !== manifest.capturedAt
        || manifest.atom.contract !== metadataApi.CONTRACT || manifest.atom.filename !== ATOM_NAME
        || !Number.isSafeInteger(manifest.atom.entryVersion) || manifest.atom.entryVersion < 1
        || ![manifest.atom.entryUpdatedAt, manifest.atom.publishedAt, manifest.atom.observedAt,
            manifest.source.sourceCapturedAt, manifest.source.textFetchedAt, manifest.source.pdfFetchedAt,
            manifest.source.sourceEarliestCapturedAt, manifest.source.sourceLatestCapturedAt]
            .every(item => typeof item === 'string' && Number.isFinite(Date.parse(item))
                && new Date(item).toISOString() === item)
        || manifest.metadata.filename !== METADATA_NAME
        || ![manifest.source.sourceManifestSha256, manifest.source.sourceSnapshotSha256,
            manifest.source.sourceTextSha256, manifest.atom.responseSha256, manifest.metadata.responseSha256,
            manifest.metadata.recordSha256, manifest.metadata.abstractSha256].every(item => SHA_RE.test(String(item || '')))
        || manifest.atom.responseBytes !== atomBytes.length || manifest.atom.responseSha256 !== sha256(atomBytes)
        || manifest.metadata.responseBytes !== metadataBytes.length || manifest.metadata.responseSha256 !== sha256(metadataBytes)) {
        fail('发布元数据清单的字段、论文身份、字节数或 SHA 与记录不同');
    }
    if (Date.parse(manifest.capturedAt) < Date.parse(manifest.atom.observedAt)) {
        fail('发布元数据的封存时间早于官方 Atom 响应的获取时间');
    }
    const official = metadataApi.parseOfficialArxivMetadataResponse(id, atomBytes.toString('utf8'), {
        querySourceId: manifest.atom.querySourceId
    });
    const officialLegacyBase = metadataApi.stripOptionalPublicationMetadata(official.metadata);
    const officialHash = freshRun.stableHash(official.metadata);
    const officialLegacyHash = freshRun.stableHash(officialLegacyBase);
    const storedHash = freshRun.stableHash(metadata);
    const matchesCurrentMetadata = officialHash === manifest.metadata.recordSha256 && storedHash === officialHash;
    const matchesLegacyMetadata = officialLegacyHash === manifest.metadata.recordSha256 && storedHash === officialLegacyHash;
    if (official.proof.sourceName !== manifest.atom.sourceName
        || official.proof.querySourceId !== manifest.atom.querySourceId
        || official.proof.fileSha256 !== manifest.atom.responseSha256
        || (!matchesCurrentMetadata && !matchesLegacyMetadata)
        || official.proof.entryVersion !== manifest.atom.entryVersion
        || official.proof.entryUpdatedAt !== manifest.atom.entryUpdatedAt
        || official.proof.publishedAt !== manifest.atom.publishedAt
        || sha256(Buffer.from(metadata.abstract, 'utf8')) !== manifest.metadata.abstractSha256) {
        fail('发布元数据记录无法根据原始官方 Atom 响应重新核对');
    }
    const bound = sourceBinding(sourceRoot, id, generation).value;
    if (freshRun.stableHash(bound) !== freshRun.stableHash(manifest.source)) {
        fail('发布元数据不再对应这组已封存的来源文件');
    }
    if (Date.parse(manifest.atom.entryUpdatedAt) > Date.parse(bound.sourceEarliestCapturedAt)) {
        fail('官方 Atom 条目比本组已封存来源更新；须重新抓取并封存下一获取序号的来源');
    }
    if (Date.parse(manifest.atom.publishedAt) > Date.parse(manifest.atom.entryUpdatedAt)) {
        fail('官方 Atom 的发表时间晚于更新时间');
    }
    if (Date.parse(manifest.atom.entryUpdatedAt) > Date.parse(manifest.atom.observedAt)) {
        fail('官方 Atom 的更新时间晚于记录的获取时间');
    }
    const sourceVersion = bound.sourceId.match(/v([1-9]\d*)$/i);
    if (sourceVersion && Number(sourceVersion[1]) !== manifest.atom.entryVersion) {
        fail('官方 Atom 条目的版本与已封存来源指定的版本不同');
    }
    if (!sourceVersion && Date.parse(manifest.atom.observedAt) < Date.parse(bound.sourceLatestCapturedAt)) {
        fail('官方 Atom 响应的获取时间早于不带版本号的已封存来源；须重新抓取官方元数据');
    }
    if (manifest.atom.querySourceId !== bound.sourceId) {
        fail('官方 Atom 查询未对应已封存来源的确切来源 ID');
    }
    if (!Array.isArray(metadata.authors) || metadata.authors.length === 0
        || metadata.authors.some(author => typeof author !== 'string' || !author.trim())) {
        fail('发布元数据中的作者列表为空或含无效姓名');
    }
    // 前面已核对原始 Atom 响应、按固定格式保存的元数据、清单及已保存来源。
    // 旧官方 Atom 条目的 <name> 里可能留有首尾空白；
    // 只整理返回的作者视图，
    // 不改已保存的附带文件及其 SHA。
    const authors = metadata.authors.map(author => author.trim());
    const optionalExtras = {};
    for (const field of metadataApi.OPTIONAL_METADATA_FIELDS) {
        const value = official.metadata[field];
        if (typeof value === 'string' && value.trim()) optionalExtras[field] = value.trim();
    }
    return { directory, sourceManifestSha256: manifest.source.sourceManifestSha256,
        sourceSnapshotSha256: manifest.source.sourceSnapshotSha256,
        sourceTextSha256: manifest.source.sourceTextSha256, abstract: metadata.abstract,
        authors,
        ...optionalExtras,
        proof: { ...codec.recordHeader(manifest.contract === MANIFEST_CONTRACT ? CONTRACT
            : codec.historicalContract('historical-arxiv-publication-metadata', 'atom-sidecar-proof'),
        'historical-arxiv-publication-metadata'), paperId: `arxiv:${id}`, manifestSha256: sha256(manifestBytes),
            atomResponseSha256: manifest.atom.responseSha256,
            metadataRecordSha256: manifest.metadata.recordSha256, abstractSha256: manifest.metadata.abstractSha256,
            entryVersion: manifest.atom.entryVersion, entryUpdatedAt: manifest.atom.entryUpdatedAt,
            publishedAt: manifest.atom.publishedAt, observedAt: manifest.atom.observedAt,
            sourceName: manifest.atom.sourceName, querySourceId: manifest.atom.querySourceId,
            sourceManifestSha256: manifest.source.sourceManifestSha256,
            sourceSnapshotSha256: manifest.source.sourceSnapshotSha256,
            sourceTextSha256: manifest.source.sourceTextSha256, sourceId: manifest.source.sourceId,
            sourceCapturedAt: manifest.source.sourceCapturedAt,
            sourceEarliestCapturedAt: manifest.source.sourceEarliestCapturedAt,
            sourceLatestCapturedAt: manifest.source.sourceLatestCapturedAt,
            generation }, manifest, metadata };
}

function sealPublicationMetadata({ rootDir, sourceRoot, arxivId: value, generation,
    officialResult, now = new Date().toISOString() } = {}) {
    const id = arxivId(value); const root = safeDirectory(rootDir, true, '发布元数据根目录');
    const target = sidecarDirectory(root, id, generation);
    if (fs.existsSync(target)) return { ...readPublicationMetadata({ rootDir: root, sourceRoot, arxivId: id, generation }),
        status: 'recovered', fetched: false };
    const { source, official } = validateOfficialCompatibility({ sourceRoot, arxivId: id, generation, officialResult });
    const capturedAt = new Date(now).toISOString();
    if (capturedAt !== now || Date.parse(capturedAt) < Date.parse(official.proof.observedAt)) {
        fail('发布元数据的封存时间无效，或早于官方 Atom 响应的获取时间');
    }
    const paperDirectory = safeDirectory(path.join(root, id), true, '发布元数据的论文目录');
    const temporary = path.join(paperDirectory, `.${generationName(generation)}.${crypto.randomUUID()}.tmp`);
    fs.mkdirSync(temporary, { mode: 0o700 });
    try {
        const metadataBytes = Buffer.from(canonicalJson(official.metadata));
        const manifest = manifestFor({ id, generation, capturedAt, source, official, metadataBytes });
        writePrivateFile(temporary, ATOM_NAME, official.rawBytes);
        writePrivateFile(temporary, METADATA_NAME, metadataBytes);
        writePrivateFile(temporary, MANIFEST_NAME, Buffer.from(canonicalJson(manifest)));
        fsyncDirectory(temporary);
        try { fs.renameSync(temporary, target); }
        catch (error) {
            if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
        }
        fsyncDirectory(paperDirectory);
    } finally {
        if (fs.existsSync(temporary) && path.dirname(temporary) === paperDirectory
            && path.basename(temporary).startsWith(`.${generationName(generation)}.`)
            && path.basename(temporary).endsWith('.tmp')) fs.rmSync(temporary, { recursive: true, force: true });
    }
    return { ...readPublicationMetadata({ rootDir: root, sourceRoot, arxivId: id, generation }),
        status: 'sealed', fetched: true };
}

function reusableOfficialAtomIndex({ freshRewriteRoot, paperIds } = {}) {
    if (!Array.isArray(paperIds) || !paperIds.length || new Set(paperIds).size !== paperIds.length) {
        fail('待复用 Atom 响应的论文集合不能为空，且不能有重复项');
    }
    const selected = new Set(paperIds.map(arxivId));
    const root = safeDirectory(freshRewriteRoot, false, '重新分析运行目录');
    const candidates = new Map([...selected].map(id => [id, []]));
    for (const name of fs.readdirSync(root).filter(item => UUID_RE.test(item)).sort()) {
        const directory = path.join(root, name); const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        const atomNames = fs.readdirSync(directory).filter(file => /^metadata-\d{4}\.\d{4,5}\.atom\.xml$/.test(file));
        for (const atomName of atomNames) {
            const id = atomName.slice('metadata-'.length, -'.atom.xml'.length);
            if (!selected.has(id)) continue;
            const atomFile = path.join(directory, atomName);
            try {
                const run = freshRun.readRegularJson(path.join(directory, 'run.json')).value;
                const inputs = freshRun.readRegularJson(path.join(directory, 'inputs.json')).value;
                const atom = readPrivateFile(atomFile, MAX_ATOM_BYTES, '可复用的官方 Atom 响应');
                const proof = run?.metadataSources?.historicalRawMetadata;
                const queryMatch = String(proof?.sourceName || '').match(/[?&]id_list=([^&]+)&max_results=1$/);
                if (!queryMatch) continue;
                const querySourceId = decodeURIComponent(queryMatch[1]);
                const parsed = metadataApi.parseOfficialArxivMetadataResponse(id, atom.toString('utf8'), { querySourceId });
                const legacyParsedMeta = metadataApi.stripOptionalPublicationMetadata(parsed.metadata);
                const legacyParsedHash = freshRun.stableHash(legacyParsedMeta);
                const paper = inputs?.papers?.find(item => String(item?.arxivId || item?.paper_id || '').replace(/v\d+$/i, '') === id);
                const paperHash = freshRun.stableHash(paper);
                const matchesParsedCurrent = proof?.recordSha256 === parsed.proof.recordSha256
                    && paperHash === freshRun.stableHash(parsed.metadata);
                const matchesParsedLegacy = proof?.recordSha256 === legacyParsedHash
                    && paperHash === legacyParsedHash;
                if (!proof || proof.contract !== metadataApi.CONTRACT || proof.paperId !== `arxiv:${id}`
                    || proof.sourceName !== parsed.proof.sourceName || proof.fileSha256 !== parsed.proof.fileSha256
                    || (!matchesParsedCurrent && !matchesParsedLegacy)) continue;
                // 旧运行的 createdAt 不算新运行身份的一部分。
                // 仅查询指定的固定版本 vN 时，才可用它记录获取时间；不带版本号的候选须使用
                // 获取记录中保存的观察时间。
                const exactVersionQuery = /v[1-9]\d*$/i.test(querySourceId);
                const observedValue = proof.observedAt || (exactVersionQuery ? run?.createdAt : null);
                const observed = new Date(observedValue);
                if (!Number.isFinite(observed.getTime()) || observed.toISOString() !== observedValue) continue;
                const official = { ...parsed, proof: { ...parsed.proof, observedAt: observedValue } };
                candidates.get(id).push({ runId: name, official });
            } catch { /* 无效的保留运行不拿来复用 */ }
        }
    }
    const result = new Map();
    for (const [id, values] of candidates) {
        if (!values.length) continue;
        const identities = new Set(values.map(item => `${item.official.proof.recordSha256}\0${sha256(Buffer.from(item.official.metadata.abstract, 'utf8'))}`));
        if (identities.size !== 1) fail(`${id} 的可复用官方 Atom 响应对应不同的元数据或摘要`);
        result.set(id, { ...values[0].official, reusedFromRunId: values[0].runId });
    }
    return result;
}
function findReusableOfficialAtom({ freshRewriteRoot, arxivId: value } = {}) {
    const id = arxivId(value);
    return reusableOfficialAtomIndex({ freshRewriteRoot, paperIds: [id] }).get(id) || null;
}

async function sealPublicationMetadataBatch({ rootDir, sourceRoot, arxivIds, generation,
    now = null } = {}, dependencies = {}) {
    if (!Array.isArray(arxivIds) || !arxivIds.length) fail('批量封存的论文 ID 列表不能为空');
    const root = safeDirectory(rootDir, true, '发布元数据根目录');
    const normalizedIds = [];
    const seen = new Set();
    for (const value of arxivIds) {
        const id = arxivId(value);
        if (seen.has(id)) fail(`批量封存包含重复的论文 ID：${id}`);
        seen.add(id);
        normalizedIds.push(id);
    }
    const results = new Map();
    const pendingRequests = [];
    for (const id of normalizedIds) {
        const target = sidecarDirectory(root, id, generation);
        if (fs.existsSync(target)) {
            results.set(id, {
                ...readPublicationMetadata({ rootDir: root, sourceRoot, arxivId: id, generation }),
                status: 'recovered',
                fetched: false
            });
            continue;
        }
        const querySourceId = querySourceIdForSource({ sourceRoot, arxivId: id, generation });
        pendingRequests.push({ arxivId: id, querySourceId });
    }
    let batches = [];
    if (pendingRequests.length > 0) {
        const fetched = await (dependencies.fetchOfficialArxivMetadataBatch || fetchOfficialArxivMetadataBatch)(
            pendingRequests, dependencies
        );
        batches = fetched.batches || [];
        const sealedNow = now || (dependencies.now || (() => new Date().toISOString()))();
        for (const req of pendingRequests) {
            const officialResult = fetched.byId.get(req.arxivId);
            if (!officialResult) fail(`批量 Atom 响应缺少论文 ${req.arxivId} 的元数据`);
            results.set(req.arxivId, sealPublicationMetadata({
                rootDir: root, sourceRoot, arxivId: req.arxivId, generation,
                officialResult, now: sealedNow
            }));
        }
    }
    return { results, batches };
}

module.exports = { CONTRACT, MANIFEST_CONTRACT, METADATA_V2_CONTRACT, MANIFEST_V2_CONTRACT,
    DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, MAX_BATCH_ATOM_BYTES,
    MANIFEST_NAME, METADATA_NAME, ATOM_NAME,
    HistoricalArxivPublicationMetadataError, arxivId, sidecarDirectory, sourceSnapshotSha,
    buildBatchQueryUrl, parseOfficialArxivBatchMetadataResponse, fetchOfficialArxivMetadataBatch,
    readPublicationMetadata, sealPublicationMetadata, sealPublicationMetadataBatch,
    validateOfficialCompatibility, querySourceIdForSource,
    reusableOfficialAtomIndex,
    findReusableOfficialAtom };
