'use strict';

// 只收集已保留的会议爬取输入，不碰历史页面。这个模块有意不引入对照表、博客、
// LLM、网络和旧分析代码。它只保存稳定的本地来源坐标：会议 ID、元数据快照
// 位置和 PDF 字节。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const identityApi = require('./paper-identity.js');
const ledgerApi = require('./conference-source-ledger');
const authority = require('./historical-conference-ledger');
const icmlPosterApi = require('./historical-icml-poster-authority.js');
const openreviewPdfApi = require('./historical-openreview-pdf-source.js');
const alternatePdfApi = require('./historical-icml-alternate-pdf-source.js');
const { writeImmutableFile } = require('./immutable-file.js');

const protocols = require('./protocol-codec');
const CONTRACT = 'historical-conference-local-sources';
const ICML_POSTER_SOURCE_SET = 'workspace-icml-official-poster-2026';
const ICML_POSTER_PROVENANCE = 'retained-local-icml-miniconf-snapshot';
const RETAINED_LOCAL_SOURCE_KIND = 'retained-local-no-network-receipt';
const OPENREVIEW_SOURCE_KIND = 'authenticated-openreview-forum-pdf';
const OPENREVIEW_VERSION_RELATION = 'openreview-forum-record-pdf';
const OPENREVIEW_PROVENANCE_STATEMENT = 'PDF bytes were fetched from the authenticated OpenReview forum PDF endpoint.';
const MODERN_CONFERENCE_SOURCES_PROVENANCE = 'sealed-conference-sources-bundle';
const MODERN_CONFERENCE_STAGING_PROVENANCE = 'sealed-conference-staging-sources-bundle';
const MODERN_CONFERENCE_SOURCE_KIND = 'sealed-conference-local-bundle';
const MODERN_CONFERENCE_VERSION_RELATION = 'sealed-conference-source-pdf';
const MODERN_CONFERENCE_PROVENANCE_STATEMENT = 'PDF bytes were sealed from an official conference source bundle.';
const MODERN_CONFERENCE_STAGING_PROVENANCE_STATEMENT = 'PDF bytes were sealed from an extraction-receipt verified conference staging bundle.';
const MODERN_GENERATION_DIR_RE = /^generation-[a-f0-9]{64}$/;
const STAGING_RECEIPT_FILE_RE = /^paper-[a-f0-9]{24}(?:-[a-f0-9]{12})?-extraction-receipt\.json$/;
const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]{1,255}$/;
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const MAX_PDF_BYTES = 256 * 1024 * 1024;
const SHA_RE = /^[a-f0-9]{64}$/;
const SAFE_JSON_NAME = /^[a-z0-9][a-z0-9._-]{0,159}\.json$/;

class HistoricalConferenceLocalSourcesError extends Error {
    constructor(message) {
        super(`Historical conference local sources rejected: ${message}`);
        this.name = 'HistoricalConferenceLocalSourcesError';
        this.code = 'HISTORICAL_CONFERENCE_LOCAL_SOURCES_INTEGRITY';
    }
}

const fail = message => { throw new HistoricalConferenceLocalSourcesError(message); };
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (plain(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    return value;
}
const stableHash = value => sha256(JSON.stringify(canonical(value)));
const prettyBytes = value => Buffer.from(`${JSON.stringify(canonical(value), null, 2)}\n`, 'utf8');
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function safeDirectory(directory, label, { create = false } = {}) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail(`${label} 必须是绝对目录`);
    const resolved = path.resolve(directory);
    if (!fs.existsSync(resolved)) {
        if (!create) fail(`${label} 不存在`);
        fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    }
    let cursor = path.parse(resolved).root;
    for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        const stat = fs.lstatSync(cursor);
        if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} is unsafe`);
    }
    if (fs.realpathSync(resolved) !== resolved) fail(`${label} is unsafe`);
    return resolved;
}
function plannedDirectory(directory, label) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail(`${label} 必须是绝对目录`);
    const absolute = path.resolve(directory); let cursor = absolute;
    while (!fs.existsSync(cursor)) {
        const parent = path.dirname(cursor);
        if (parent === cursor) fail(`${label} 没有已存在的上级目录`);
        cursor = parent;
    }
    safeDirectory(cursor, `${label} existing ancestor`);
    return absolute;
}
function readStableFile(filename, label, maxBytes) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail(`${label} 必须是绝对文件路径`);
    const absolute = path.resolve(filename);
    safeDirectory(path.dirname(absolute), `${label} parent`);
    let fd;
    try {
        fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const opened = fs.fstatSync(fd);
        const named = fs.lstatSync(absolute);
        if (!opened.isFile() || named.isSymbolicLink() || opened.dev !== named.dev || opened.ino !== named.ino
            || opened.size > maxBytes) fail(`${label} is unsafe or too large`);
        const bytes = fs.readFileSync(fd);
        const after = fs.fstatSync(fd);
        if (bytes.length !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) {
            fail(`${label} 在读取过程中发生变化`);
        }
        return { absolute, bytes, sha256: sha256(bytes) };
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}
function hashAvailablePdf(filename) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
        return { availability: 'invalid-path', absolutePath: null, bytes: null, sha256: null };
    }
    const absolutePath = path.resolve(filename);
    let fd;
    try {
        fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const opened = fs.fstatSync(fd);
        const named = fs.lstatSync(absolutePath);
        if (!opened.isFile() || named.isSymbolicLink() || opened.dev !== named.dev || opened.ino !== named.ino
            || opened.size > MAX_PDF_BYTES) {
            return { availability: 'invalid-file', absolutePath, bytes: null, sha256: null };
        }
        const initial = Buffer.alloc(5);
        const initialRead = fs.readSync(fd, initial, 0, initial.length, 0);
        if (initialRead !== initial.length || initial.toString('ascii') !== '%PDF-') {
            return { availability: 'invalid-pdf', absolutePath, bytes: null, sha256: null };
        }
        const hash = crypto.createHash('sha256');
        const chunk = Buffer.alloc(1024 * 1024);
        let offset = 0;
        while (offset < opened.size) {
            const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, opened.size - offset), offset);
            if (count <= 0) fail('本地 PDF 在读取过程中发生变化');
            hash.update(chunk.subarray(0, count));
            offset += count;
        }
        const after = fs.fstatSync(fd);
        if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) fail('本地 PDF 在读取过程中发生变化');
        return { availability: 'available', absolutePath, bytes: opened.size, sha256: hash.digest('hex') };
    } catch (error) {
        if (error instanceof HistoricalConferenceLocalSourcesError) throw error;
        if (error.code === 'ENOENT') return { availability: 'missing', absolutePath, bytes: null, sha256: null };
        return { availability: 'unreadable', absolutePath, bytes: null, sha256: null };
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}
function rejectDuplicateJsonKeys(text) {
    const stack = [];
    for (const match of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]/g)) {
        const token = match[0]; const top = stack.at(-1);
        if (token === '{') stack.push({ object: true, keys: new Set(), expectKey: true });
        else if (token === '[') stack.push({ object: false });
        else if (token === '}' || token === ']') stack.pop();
        else if (token === ',' && top?.object) top.expectKey = true;
        else if (token.startsWith('"') && top?.object && top.expectKey) {
            const key = JSON.parse(token);
            if (top.keys.has(key)) fail('metadata JSON 含有重复键');
            top.keys.add(key); top.expectKey = false;
        }
    }
}
function readMetadataArray(metadataPath, { sourceSet, shape }) {
    const loaded = readStableFile(metadataPath, `${sourceSet} metadata`, MAX_METADATA_BYTES);
    let parsed;
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes);
        rejectDuplicateJsonKeys(text); parsed = JSON.parse(text);
    } catch (error) {
        if (error instanceof HistoricalConferenceLocalSourcesError) throw error;
        fail(`${sourceSet} 的 metadata 不是严格的 UTF-8 JSON`);
    }
    const records = shape === 'array' ? parsed : parsed?.papers;
    if (!Array.isArray(records)) fail(`${sourceSet} 的 metadata 未包含预期的记录数组`);
    return { absolutePath: loaded.absolute, sha256: loaded.sha256, records };
}
function validId(scheme, value) {
    if (scheme === 'icassp-arnumber') return /^[1-9]\d*$/.test(value);
    if (scheme === 'conference-paper-id') return /^[A-Za-z0-9._-]{1,200}$/.test(value);
    return /^[A-Za-z0-9_-]{6,128}$/.test(value);
}
function readStrictJsonFile(filename, label, maxBytes = MAX_METADATA_BYTES) {
    const loaded = readStableFile(filename, label, maxBytes);
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes);
        rejectDuplicateJsonKeys(text);
        return { ...loaded, data: JSON.parse(text) };
    } catch (error) {
        if (error instanceof HistoricalConferenceLocalSourcesError) throw error;
        fail(`${label} 不是严格的 UTF-8 JSON`);
    }
}
function assertNoSymlinkPath(filename, label) {
    let stat;
    try { stat = fs.lstatSync(filename); }
    catch (error) {
        if (error.code === 'ENOENT') return null;
        fail(`${label} 无法读取状态`);
    }
    if (stat.isSymbolicLink()) fail(`${label} 不允许是符号链接`);
    return stat;
}
function assertSafeBasename(name, label) {
    if (typeof name !== 'string' || !SAFE_BASENAME_RE.test(name) || name === '.' || name === '..'
        || name.includes('/') || name.includes('\\')) {
        fail(`${label} 文件名不安全`);
    }
    return name;
}
function modernConferenceIdentity(record, label) {
    if (!plain(record)) fail(`${label} metadata 必须是对象`);
    const year = Number(record.year);
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
        fail(`${label} metadata 缺少有效的四位年份`);
    }
    const rawConfId = typeof record.conferenceId === 'string' ? record.conferenceId.trim().toLowerCase() : '';
    if (!rawConfId) fail(`${label} metadata 缺少 conferenceId`);
    let slug = rawConfId;
    const suffixMatch = rawConfId.match(/^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d{4})$/);
    if (suffixMatch) {
        if (Number(suffixMatch[2]) !== year) fail(`${label} metadata conferenceId 年份与 year 不一致`);
        slug = suffixMatch[1];
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) fail(`${label} metadata conferenceId 非法`);
    const rawIdentity = plain(record.identity) ? record.identity : null;
    const rawScheme = rawIdentity ? (rawIdentity.type || rawIdentity.scheme) : null;
    const rawValue = rawIdentity && rawIdentity.value !== undefined && rawIdentity.value !== null
        ? String(rawIdentity.value) : null;
    if (typeof rawScheme !== 'string' || typeof rawValue !== 'string' || !validId(rawScheme, rawValue)) {
        fail(`${label} metadata identity 非法`);
    }
    let externalId;
    try { externalId = identityApi.validateExternalId({ scheme: rawScheme, value: rawValue }); }
    catch (error) { fail(`${label} metadata identity 不符合规范：${error.message}`); }
    const conference = { slug, year };
    const paperId = identityApi.canonicalConferenceId(conference, externalId);
    return { conference, externalId, paperId };
}
function modernBundleAcquisition(pdf, receiptProof = null) {
    if (pdf.availability !== 'available') return null;
    return {
        receipt: receiptProof ? clone(receiptProof) : null,
        sourceKind: MODERN_CONFERENCE_SOURCE_KIND,
        versionRelation: MODERN_CONFERENCE_VERSION_RELATION,
        sourceTitle: null,
        sourceAuthors: null,
        sourceDoi: null,
        provenanceStatement: receiptProof
            ? MODERN_CONFERENCE_STAGING_PROVENANCE_STATEMENT
            : MODERN_CONFERENCE_PROVENANCE_STATEMENT,
        openreviewResponseBytes: null
    };
}
function readVerifiedStagingReceipt(receiptFile, label) {
    const loaded = readStrictJsonFile(receiptFile, label);
    const receipt = loaded.data;
    if (!plain(receipt) || typeof receipt.paperId !== 'string' || !receipt.paperId
        || !['ready', 'blocked'].includes(receipt.status)
        || !SHA_RE.test(String(receipt.receiptSha256 || ''))
        || !plain(receipt.source) || !plain(receipt.source.metadata) || !plain(receipt.source.pdf)) {
        fail(`${label} 格式错误`);
    }
    const body = clone(receipt);
    delete body.receiptSha256;
    if (stableHash(body) !== receipt.receiptSha256) {
        fail(`${label} receiptSha256 校验失败`);
    }
    assertSafeBasename(receipt.source.metadata.file, `${label} source.metadata.file`);
    assertSafeBasename(receipt.source.pdf.file, `${label} source.pdf.file`);
    if (!SHA_RE.test(String(receipt.source.metadata.sha256 || ''))
        || !SHA_RE.test(String(receipt.source.pdf.sha256 || ''))) {
        fail(`${label} source SHA256 格式错误`);
    }
    return {
        receipt,
        proof: {
            absolutePath: loaded.absolute,
            fileSha256: loaded.sha256,
            selfSha256: receipt.receiptSha256
        }
    };
}
// 仅在同一次同步扫描中共享已认证的不可变台账，下一次重放须重新读取独立证明。
let activeLedgers = null;
function withLedgerReplay(callback) {
    if (activeLedgers) return callback();
    activeLedgers = new Map();
    try { return callback(); } finally { activeLedgers = null; }
}

function verifyLedgerSource(source, paperId, metadata) {
    const { conference, externalId, paperId: actual } = modernConferenceIdentity(metadata, paperId);
    const conferenceId = `${conference.slug}-${conference.year}`;
    const root = path.resolve(source.metadata.absolutePath, '../../..');
    const key = JSON.stringify([root, conferenceId]);
    const handle = activeLedgers?.get(key) || authority.loadAuthority(root, conferenceId);
    activeLedgers?.set(key, handle);
    const snapshot = ledgerApi.ledgerHandleReadOnlyView(handle);
    const member = ledgerApi.ledgerHandleReadOnlyMember(handle, externalId.scheme + ':' + externalId.value);
    if (actual !== paperId || snapshot.ledger.conference.id !== conferenceId
        || snapshot.ledger.conference.year !== conference.year || member?.status.state !== 'verified'
        || source.metadata.recordIndex !== 0 || source.metadata.sha256 !== member.metadataSha256
        || source.pdf.availability !== 'available' || source.pdf.sha256 !== member.pdfSha256
        || ledgerApi.safeArtifactPath(root, member.metadataFile) !== source.metadata.absolutePath
        || ledgerApi.safeArtifactPath(root, member.pdfFile) !== source.pdf.absolutePath) {
        fail(`${paperId} 会议台账与成员身份、路径、元数据或 PDF 摘要不一致`);
    }
    if ((metadata.recordUrl && metadata.recordUrl !== member.provenance.metadata.locator)
        || (metadata.pdfUrl && metadata.pdfUrl !== member.provenance.pdf.locator)
        || (externalId.scheme === 'conference-paper-id' && metadata.id !== undefined && metadata.id !== externalId.value)) {
        fail(`${paperId} 会议台账与来源 URL 或 ID 不一致`);
    }
    if (conference.slug === 'emnlp' && externalId.scheme === 'conference-paper-id') {
        const url = 'https://aclanthology.org/' + externalId.value;
        if (!externalId.value.startsWith(conference.year + '.') || metadata.recordUrl !== url + '/'
            || metadata.pdfUrl !== url + '.pdf' || metadata.doi !== '10.18653/v1/' + externalId.value) {
            fail(`${paperId} EMNLP 身份与 URL 或 DOI 不一致`);
        }
    }
}

function scanModernConferenceSourcesDir(rootDir, hashCache) {
    const root = safeDirectory(rootDir, 'conferenceSourcesRoot');
    const paperDirs = [];
    const scanConfParent = (parentDir, relPrefix) => {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true })
            .sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const childPath = path.join(parentDir, entry.name);
            const childStat = assertNoSymlinkPath(childPath, `conference-sources ${entry.name}`);
            if (!childStat || !childStat.isDirectory()) continue;
            if (!relPrefix && MODERN_GENERATION_DIR_RE.test(entry.name)) {
                scanConfParent(childPath, entry.name);
                continue;
            }
            const subEntries = fs.readdirSync(childPath, { withFileTypes: true })
                .sort((left, right) => left.name.localeCompare(right.name));
            for (const sub of subEntries) {
                if (sub.name.startsWith('.')) continue;
                const paperDir = path.join(childPath, sub.name);
                const subStat = assertNoSymlinkPath(paperDir, `conference-sources ${entry.name}/${sub.name}`);
                if (!subStat || !subStat.isDirectory()) continue;
                const metaPath = path.join(paperDir, 'metadata.json');
                const metaStat = assertNoSymlinkPath(metaPath, `conference-sources ${sub.name}/metadata.json`);
                if (!metaStat) continue;
                if (!metaStat.isFile()) fail(`conference-sources ${sub.name}/metadata.json 必须是普通文件`);
                const relKey = [relPrefix, entry.name, sub.name].filter(Boolean).join('/');
                paperDirs.push({ relKey, paperDir, metaPath });
            }
        }
    };
    scanConfParent(root, '');
    paperDirs.sort((left, right) => left.relKey.localeCompare(right.relKey));
    const selectedByPaperId = new Map();
    const summariesBySourceSet = new Map();
    for (const item of paperDirs) {
        const meta = readStrictJsonFile(item.metaPath, `conference-sources ${item.relKey}/metadata.json`);
        const { conference, externalId, paperId } = modernConferenceIdentity(meta.data, item.relKey);
        const pdfPath = path.join(item.paperDir, 'pdf.pdf');
        const pdfStat = assertNoSymlinkPath(pdfPath, `conference-sources ${item.relKey}/pdf.pdf`);
        if (pdfStat && !pdfStat.isFile()) fail(`conference-sources ${item.relKey}/pdf.pdf 必须是普通文件`);
        let pdf = hashCache.get(pdfPath);
        if (!pdf) { pdf = hashAvailablePdf(pdfPath); hashCache.set(pdfPath, pdf); }
        verifyLedgerSource({ metadata: { absolutePath: meta.absolute, sha256: meta.sha256, recordIndex: 0 }, pdf },
            paperId, meta.data);
        const sourceSet = `modern-conference-sources-${conference.slug}-${conference.year}`;
        const existing = selectedByPaperId.get(paperId);
        if (existing) {
            if (existing.metadata.sha256 !== meta.sha256) fail(`conference-sources 存在冲突的元数据：${paperId}`);
            if (existing.pdf.availability === 'available' && pdf.availability === 'available'
                && (existing.pdf.bytes !== pdf.bytes || existing.pdf.sha256 !== pdf.sha256)) {
                fail(`conference-sources 存在冲突的 PDF 字节：${paperId}`);
            }
            if (existing.pdf.availability === 'available' || pdf.availability !== 'available') {
                continue;
            }
        }
        selectedByPaperId.set(paperId, {
            paperId, conference, externalId, sourceSet,
            metadata: { absolutePath: meta.absolute, sha256: meta.sha256 },
            pdf: clone(pdf)
        });
    }
    const items = [];
    for (const entry of [...selectedByPaperId.values()].sort((a, b) => a.paperId.localeCompare(b.paperId))) {
        const acquisition = modernBundleAcquisition(entry.pdf, null);
        const source = bindSource({
            paperId: entry.paperId,
            provenance: MODERN_CONFERENCE_SOURCES_PROVENANCE,
            sourceSet: entry.sourceSet,
            metadataPath: entry.metadata.absolutePath,
            metadataSha256: entry.metadata.sha256,
            recordIndex: 0,
            pdf: entry.pdf,
            acquisition
        });
        items.push({ paperId: entry.paperId, conference: clone(entry.conference), externalId: clone(entry.externalId), source });
        let summary = summariesBySourceSet.get(entry.sourceSet);
        if (!summary) {
            summary = {
                sourceSet: entry.sourceSet,
                provenance: MODERN_CONFERENCE_SOURCES_PROVENANCE,
                conference: clone(entry.conference),
                metadata: { absolutePath: root, sha256: sha256(root) },
                records: { total: 0, validIdentity: 0, invalidIdentity: 0, availablePdf: 0, unavailablePdf: 0 }
            };
            summariesBySourceSet.set(entry.sourceSet, summary);
        }
        summary.records.total += 1;
        summary.records.validIdentity += 1;
        if (entry.pdf.availability === 'available') summary.records.availablePdf += 1;
        else summary.records.unavailablePdf += 1;
    }
    return { items, summaries: [...summariesBySourceSet.values()] };
}
function scanModernConferenceStagingDir(rootDir, hashCache) {
    const root = safeDirectory(rootDir, 'conferenceStagingSourcesRoot');
    const entries = fs.readdirSync(root, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
    const selectedByPaperId = new Map();
    const summariesBySourceSet = new Map();
    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const fullPath = path.join(root, entry.name);
        if (entry.isSymbolicLink()) fail(`conference-staging-sources ${entry.name} 不允许是符号链接`);
        if (!STAGING_RECEIPT_FILE_RE.test(entry.name)) continue;
        const { receipt, proof } = readVerifiedStagingReceipt(fullPath, `conference-staging-sources ${entry.name}`);
        if (receipt.status !== 'ready') continue;
        const metaFile = path.resolve(root, receipt.source.metadata.file);
        if (path.dirname(metaFile) !== root) fail(`conference-staging-sources ${entry.name} metadata 路径越界`);
        assertNoSymlinkPath(metaFile, `conference-staging-sources ${receipt.source.metadata.file}`);
        const meta = readStrictJsonFile(metaFile, `conference-staging-sources ${receipt.source.metadata.file}`);
        if (meta.sha256 !== receipt.source.metadata.sha256) {
            fail(`conference-staging-sources ${entry.name} metadata SHA256 与 receipt 不一致`);
        }
        const { conference, externalId, paperId } = modernConferenceIdentity(meta.data, receipt.source.metadata.file);
        if (paperId !== receipt.paperId) {
            fail(`conference-staging-sources ${entry.name} metadata paperId (${paperId}) 与 receipt (${receipt.paperId}) 不一致`);
        }
        const pdfFile = path.resolve(root, receipt.source.pdf.file);
        if (path.dirname(pdfFile) !== root) fail(`conference-staging-sources ${entry.name} PDF 路径越界`);
        const pdfStat = assertNoSymlinkPath(pdfFile, `conference-staging-sources ${receipt.source.pdf.file}`);
        if (!pdfStat || !pdfStat.isFile()) fail(`conference-staging-sources ${receipt.source.pdf.file} 缺失或不是普通文件`);
        let pdf = hashCache.get(pdfFile);
        if (!pdf) { pdf = hashAvailablePdf(pdfFile); hashCache.set(pdfFile, pdf); }
        if (pdf.availability !== 'available' || pdf.sha256 !== receipt.source.pdf.sha256) {
            fail(`conference-staging-sources ${entry.name} PDF 字节与 receipt SHA256 不一致`);
        }
        const sourceSet = `modern-conference-staging-${conference.slug}-${conference.year}`;
        const existing = selectedByPaperId.get(paperId);
        if (existing) {
            if (existing.metadata.sha256 !== meta.sha256) fail(`conference-staging-sources 存在冲突的元数据：${paperId}`);
            if (existing.pdf.bytes !== pdf.bytes || existing.pdf.sha256 !== pdf.sha256) {
                fail(`conference-staging-sources 存在冲突的 PDF 字节：${paperId}`);
            }
            continue;
        }
        selectedByPaperId.set(paperId, {
            paperId, conference, externalId, sourceSet,
            metadata: { absolutePath: meta.absolute, sha256: meta.sha256 },
            pdf: clone(pdf),
            receiptProof: proof
        });
    }
    const items = [];
    for (const entry of [...selectedByPaperId.values()].sort((a, b) => a.paperId.localeCompare(b.paperId))) {
        const acquisition = modernBundleAcquisition(entry.pdf, entry.receiptProof);
        const source = bindSource({
            paperId: entry.paperId,
            provenance: MODERN_CONFERENCE_STAGING_PROVENANCE,
            sourceSet: entry.sourceSet,
            metadataPath: entry.metadata.absolutePath,
            metadataSha256: entry.metadata.sha256,
            recordIndex: 0,
            pdf: entry.pdf,
            acquisition
        });
        items.push({ paperId: entry.paperId, conference: clone(entry.conference), externalId: clone(entry.externalId), source });
        let summary = summariesBySourceSet.get(entry.sourceSet);
        if (!summary) {
            summary = {
                sourceSet: entry.sourceSet,
                provenance: MODERN_CONFERENCE_STAGING_PROVENANCE,
                conference: clone(entry.conference),
                metadata: { absolutePath: root, sha256: sha256(root) },
                records: { total: 0, validIdentity: 0, invalidIdentity: 0, availablePdf: 0, unavailablePdf: 0 }
            };
            summariesBySourceSet.set(entry.sourceSet, summary);
        }
        summary.records.total += 1;
        summary.records.validIdentity += 1;
        summary.records.availablePdf += 1;
    }
    return { items, summaries: [...summariesBySourceSet.values()] };
}
function modernConferenceManifestSources(options, hashCache) {
    return withLedgerReplay(() => collectModernSources(options, hashCache));
}
function collectModernSources({ conferenceSourcesRoot = null, conferenceStagingSourcesRoot = null } = {}, hashCache = new Map()) {
    const items = [];
    const summaries = [];
    if (conferenceSourcesRoot !== null && conferenceSourcesRoot !== undefined) {
        const res = scanModernConferenceSourcesDir(conferenceSourcesRoot, hashCache);
        items.push(...res.items);
        summaries.push(...res.summaries);
    }
    if (conferenceStagingSourcesRoot !== null && conferenceStagingSourcesRoot !== undefined) {
        const res = scanModernConferenceStagingDir(conferenceStagingSourcesRoot, hashCache);
        items.push(...res.items);
        summaries.push(...res.summaries);
    }
    return { items, summaries };
}
function externalIdFor(record, spec) {
    if (!plain(record)) return null;
    const values = spec.idFields.filter(field => record[field] !== undefined && record[field] !== null)
        .map(field => String(record[field]));
    if (!values.length || new Set(values).size !== 1 || !values.every(value => validId(spec.scheme, value))) return null;
    return { scheme: spec.scheme, value: values[0] };
}
function localSourceSets({ dataRoot, iclrAcceptedRoot }) {
    const data = safeDirectory(dataRoot, 'dataRoot');
    const accepted = safeDirectory(iclrAcceptedRoot, 'iclrAcceptedRoot');
    return [
        { sourceSet: 'workspace-icassp-2026', provenance: 'retained-local-crawler', conference: { slug: 'icassp', year: 2026 },
            scheme: 'icassp-arnumber', idFields: ['arnumber', 'paper_id'], metadataPath: path.join(data, 'current', 'icassp_2026_deep_analyzers.json'),
            shape: 'object-papers', pdfPath: record => record.pdfPath },
        { sourceSet: 'workspace-iclr-2026', provenance: 'retained-local-crawler', conference: { slug: 'iclr', year: 2026 },
            scheme: 'openreview-forum-id', idFields: ['forum_id', 'paper_id', 'arnumber'], metadataPath: path.join(data, 'current', 'iclr_2026_deep_analyzers.json'),
            shape: 'object-papers', pdfPath: record => record.pdfPath },
        { sourceSet: 'workspace-icml-2026', provenance: 'retained-local-crawler', conference: { slug: 'icml', year: 2026 },
            scheme: 'openreview-forum-id', idFields: ['id'], metadataPath: path.join(data, 'current', 'icml_2026_deep_analysis.json'),
            shape: 'object-papers', pdfPath: (_record, externalId) => path.join(data, 'pdfs', 'icml2026', `${externalId.value}.pdf`) },
        { sourceSet: 'accepted-local-iclr-2026', provenance: 'retained-local-accepted-crawler', conference: { slug: 'iclr', year: 2026 },
            scheme: 'openreview-forum-id', idFields: ['forum_id'], metadataPath: path.join(accepted, 'data', 'iclr2026_accepted.json'),
            shape: 'array', pdfPath: (_record, externalId) => path.join(accepted, 'data', 'pdfs', `${externalId.value}.pdf`) }
    ];
}
function retainedAcquisition(pdf) {
    if (pdf.availability !== 'available') return null;
    return { receipt: null, sourceKind: RETAINED_LOCAL_SOURCE_KIND, versionRelation: null,
        sourceTitle: null, sourceAuthors: null, sourceDoi: null,
        provenanceStatement: 'PDF bytes predate the network receipt system and are retained local crawler input.',
        openreviewResponseBytes: null };
}
function posterReceiptAcquisition({ record, authority, authorityHandle, pdf, openreviewReceiptRoot, alternateReceiptRoot }) {
    const openRoot = plannedDirectory(openreviewReceiptRoot, 'OpenReview receipt root');
    const alternateRoot = plannedDirectory(alternateReceiptRoot, 'alternate receipt root');
    const openFile = path.join(openRoot, `openreview-${record.forumId}.json`);
    const alternateFile = path.join(alternateRoot, `alternate-${record.forumId}.json`);
    const hasOpen = fs.existsSync(openFile); const hasAlternate = fs.existsSync(alternateFile);
    if (hasOpen && hasAlternate) fail(`${record.forumId} has both OpenReview and alternate PDF receipts`);
    if (!hasOpen && !hasAlternate) return retainedAcquisition(pdf);
    if (pdf.availability !== 'available') fail(`${record.forumId} 有 receipt 但没有可用的新抓 PDF`);
    if (hasOpen) {
        const { receipt, proof } = openreviewPdfApi.replayReceiptEvidence({ receiptFile: openFile,
            pdfFile: pdf.absolutePath, record, authorityHandle });
        if (receipt.forumId !== record.forumId || receipt.posterId !== record.posterId
            || receipt.recordBindingSha256 !== record.recordBindingSha256
            || receipt.pdf.absolutePath !== pdf.absolutePath || receipt.pdf.bytes !== pdf.bytes
            || receipt.pdf.sha256 !== pdf.sha256) fail('OpenReview receipt 与选定的新抓 PDF authority 不一致');
        return { receipt: proof, sourceKind: OPENREVIEW_SOURCE_KIND,
            versionRelation: OPENREVIEW_VERSION_RELATION, sourceTitle: null, sourceAuthors: null, sourceDoi: null,
            provenanceStatement: OPENREVIEW_PROVENANCE_STATEMENT, openreviewResponseBytes: true };
    }
    const { receipt, proof } = alternatePdfApi.replayReceiptEvidence({ receiptFile: alternateFile,
        pdfFile: pdf.absolutePath, snapshotFile: authority.snapshot.absolutePath, forumId: record.forumId });
    if (receipt.forumId !== record.forumId || receipt.posterId !== record.posterId
        || receipt.snapshotSha256 !== authority.snapshot.sha256
        || receipt.recordBindingSha256 !== record.recordBindingSha256
        || receipt.pdf.absolutePath !== pdf.absolutePath || receipt.pdf.bytes !== pdf.bytes
        || receipt.pdf.sha256 !== pdf.sha256) fail('备用 receipt 与选定的新抓 PDF authority 不一致');
    return { receipt: proof, sourceKind: receipt.sourceKind,
        versionRelation: receipt.versionRelation, sourceTitle: receipt.sourceTitle,
        sourceAuthors: clone(receipt.sourceAuthors), sourceDoi: receipt.sourceDoi,
        provenanceStatement: receipt.provenanceStatement, openreviewResponseBytes: receipt.openreviewResponseBytes };
}
function selectPosterPdf({ record, retainedRoot, freshRoot, authority, authorityHandle, openreviewReceiptRoot,
    alternateReceiptRoot }) {
    const retained = hashAvailablePdf(path.join(retainedRoot, `${record.forumId}.pdf`));
    const fresh = hashAvailablePdf(path.join(freshRoot, `${record.forumId}.pdf`));
    const hasOpenReceipt = fs.existsSync(path.join(openreviewReceiptRoot, `openreview-${record.forumId}.json`));
    const hasAlternateReceipt = fs.existsSync(path.join(alternateReceiptRoot, `alternate-${record.forumId}.json`));
    if (hasOpenReceipt && hasAlternateReceipt) fail(`${record.forumId} has both OpenReview and alternate PDF receipts`);
    if (fresh.availability === 'missing' && (hasOpenReceipt || hasAlternateReceipt)) {
        fail(`${record.forumId} 的 receipt 必须绑定新抓运行根目录下的 PDF`);
    }
    if (fresh.availability !== 'missing' && !hasOpenReceipt && !hasAlternateReceipt) {
        fail(`${record.forumId} fresh runtime PDF has no acquisition receipt`);
    }
    if (fresh.availability === 'available' && retained.availability === 'available'
        && (fresh.bytes !== retained.bytes || fresh.sha256 !== retained.sha256)) {
        fail(`${record.forumId} has conflicting retained and fresh PDF bytes`);
    }
    const selected = fresh.availability === 'missing' ? retained : fresh;
    const acquisition = selected === fresh
        ? posterReceiptAcquisition({ record, authority, authorityHandle, pdf: selected, openreviewReceiptRoot, alternateReceiptRoot })
        : retainedAcquisition(selected);
    return { ...selected, acquisition };
}
function bindSource({ paperId, provenance, sourceSet, metadataPath, metadataSha256, recordIndex,
    posterBinding = null, pdf, acquisition = undefined }) {
    const metadataBindingBody = { paperId, sourceSet, metadataSnapshotSha256: metadataSha256,
        recordIndex, posterBinding };
    const metadataIdentityBindingSha256 = stableHash(metadataBindingBody);
    const normalizedAcquisition = acquisition === undefined ? retainedAcquisition(pdf) : acquisition;
    const pdfBindingBody = { paperId, sourceSet, availability: pdf.availability,
        absolutePath: pdf.absolutePath, bytes: pdf.bytes, sha256: pdf.sha256,
        acquisition: clone(normalizedAcquisition), metadataIdentityBindingSha256 };
    const boundPdf = { ...clone(pdf), acquisition: clone(normalizedAcquisition),
        pdfIdentityBindingSha256: stableHash(pdfBindingBody) };
    const sourceBindingBody = { paperId, provenance, sourceSet, metadataIdentityBindingSha256,
        pdfIdentityBindingSha256: boundPdf.pdfIdentityBindingSha256 };
    return { provenance, sourceSet,
        metadata: { absolutePath: metadataPath, sha256: metadataSha256, recordIndex,
            metadataIdentityBindingSha256, posterBinding: posterBinding ? clone(posterBinding) : null },
        pdf: boundPdf, sourceBindingSha256: stableHash(sourceBindingBody) };
}
function manifestSourceRecord({ spec, metadata, recordIndex, externalId, pdf }) {
    const paperId = identityApi.canonicalConferenceId(spec.conference, externalId);
    return { paperId, conference: clone(spec.conference), externalId,
        source: bindSource({ paperId, provenance: spec.provenance, sourceSet: spec.sourceSet,
            metadataPath: metadata.absolutePath, metadataSha256: metadata.sha256, recordIndex, pdf }) };
}
function posterManifestSources({ authorityHandle, pdfRoot, freshPdfRoot, openreviewReceiptRoot,
    alternateReceiptRoot } = {}) {
    const authority = icmlPosterApi.authorityHandleSnapshot(authorityHandle);
    const root = safeDirectory(pdfRoot, 'ICML retained poster PDF root');
    const freshRoot = plannedDirectory(freshPdfRoot, 'ICML fresh poster PDF root');
    const openRoot = plannedDirectory(openreviewReceiptRoot, 'OpenReview receipt root');
    const alternateRoot = plannedDirectory(alternateReceiptRoot, 'alternate receipt root');
    let availablePdf = 0; let unavailablePdf = 0;
    const items = authority.records.map(record => {
        const externalId = { scheme: 'openreview-forum-id', value: record.forumId };
        const paperId = identityApi.canonicalConferenceId({ slug: 'icml', year: 2026 }, externalId);
        const pdf = selectPosterPdf({ record, retainedRoot: root, freshRoot, authority, authorityHandle,
            openreviewReceiptRoot: openRoot, alternateReceiptRoot: alternateRoot });
        if (pdf.availability === 'available') availablePdf += 1; else unavailablePdf += 1;
        const posterBinding = { authorityContract: authority.contract, authoritySchemaFingerprint: authority.schemaFingerprint, authoritySha256: authority.authoritySha256,
            recordBindingSha256: record.recordBindingSha256, posterId: record.posterId,
            officialUrl: record.officialUrl, openreviewUrl: record.openreviewUrl };
        return { paperId, source: bindSource({ paperId, provenance: ICML_POSTER_PROVENANCE,
            sourceSet: ICML_POSTER_SOURCE_SET, metadataPath: authority.snapshot.absolutePath,
            metadataSha256: authority.snapshot.sha256, recordIndex: record.recordIndex, posterBinding,
            pdf, acquisition: pdf.acquisition }) };
    });
    return { items, summary: { sourceSet: ICML_POSTER_SOURCE_SET, provenance: ICML_POSTER_PROVENANCE,
        conference: { slug: 'icml', year: 2026 }, metadata: { absolutePath: authority.snapshot.absolutePath,
            sha256: authority.snapshot.sha256 }, records: { total: authority.records.length,
            validIdentity: authority.records.length, invalidIdentity: 0, availablePdf, unavailablePdf } } };
}
function validatePosterBinding(value, paperId) {
    if (value === null) return null;
    const family = icmlPosterApi.CONTRACT;
    let header;
    try { header = protocols.recordHeader(value?.authorityContract, family, value?.authoritySchemaFingerprint); }
    catch { fail('本地来源 manifest 的 poster 绑定格式错误'); }
    const fields = ['authorityContract', 'authoritySha256', 'recordBindingSha256', 'posterId', 'officialUrl', 'openreviewUrl'];
    if (header.schemaFingerprint) fields.push('authoritySchemaFingerprint');
    if (!plain(value) || Object.keys(value).sort().join('\0') !== fields.sort().join('\0')
        || header.schemaFingerprint !== value.authoritySchemaFingerprint
        || !SHA_RE.test(String(value.authoritySha256 || '')) || !SHA_RE.test(String(value.recordBindingSha256 || ''))
        || !/^[1-9]\d*$/.test(String(value.posterId || ''))
        || value.officialUrl !== `https://icml.cc/virtual/2026/poster/${value.posterId}`) {
        fail('本地来源 manifest 的 poster 绑定格式错误');
    }
    const forumId = String(value.openreviewUrl || '').match(/^https:\/\/openreview\.net\/forum\?id=([A-Za-z0-9_-]{6,128})$/)?.[1];
    if (!forumId || paperId !== `conference:icml:2026:openreview-forum-id:${forumId}`) {
        fail('本地来源 manifest 的 poster 绑定与其规范 paper ID 不一致');
    }
    return clone(value);
}
function matchesReceiptAuthority(receipt, posterBinding, metadata, family) {
    if (!posterBinding) return false;
    if (!posterBinding.authoritySchemaFingerprint) {
        return receipt.authoritySha256 === posterBinding.authoritySha256 && !protocols.isCurrentHeader(receipt, family);
    }
    if (!metadata) return false;
    const handle = icmlPosterApi.loadPosterAuthority({ snapshotFile: metadata.absolutePath });
    const current = icmlPosterApi.authorityHandleSnapshot(handle);
    const receiptRoot = icmlPosterApi.authorityHandleSnapshot(handle, receipt.authoritySha256);
    const record = icmlPosterApi.lookupByForum(handle, receipt.forumId);
    return current.authoritySha256 === posterBinding.authoritySha256 && current.snapshot.sha256 === metadata.sha256
        && current.schemaFingerprint === posterBinding.authoritySchemaFingerprint
        && protocols.isCurrentHeader(receiptRoot, icmlPosterApi.CONTRACT) === protocols.isCurrentHeader(receipt, family)
        && record.recordIndex === metadata.recordIndex && record.posterId === posterBinding.posterId
        && record.recordBindingSha256 === receipt.recordBindingSha256
        && record.recordBindingSha256 === posterBinding.recordBindingSha256;
}
function checkReceiptEvidence(expected, evidence) {
    if (evidence.proof.absolutePath !== expected.absolutePath || evidence.proof.fileSha256 !== expected.fileSha256
        || evidence.proof.selfSha256 !== expected.selfSha256) fail('manifest 中 PDF 获取 receipt 的文件或内容 SHA 发生变化');
}
function validateAcquisition(value, paperId, pdf, posterBinding = null, metadata = null) {
    if (pdf.availability !== 'available') {
        if (value !== null) fail('不可用的本地 PDF 不得声明获取来源');
        return null;
    }
    const fields = ['receipt', 'sourceKind', 'versionRelation', 'sourceTitle', 'sourceAuthors', 'sourceDoi',
        'provenanceStatement', 'openreviewResponseBytes'];
    if (!plain(value) || Object.keys(value).sort().join('\0') !== fields.sort().join('\0')) {
        fail('本地 PDF 的获取描述符格式错误');
    }
    if (value.receipt !== null) {
        if (!plain(value.receipt) || Object.keys(value.receipt).sort().join('\0') !== [
            'absolutePath', 'fileSha256', 'selfSha256'
        ].sort().join('\0') || !path.isAbsolute(value.receipt.absolutePath)
            || !SHA_RE.test(String(value.receipt.fileSha256 || ''))
            || !SHA_RE.test(String(value.receipt.selfSha256 || ''))) {
            fail('本地 PDF 的获取 receipt 描述符格式错误');
        }
    }
    if (value.sourceKind === RETAINED_LOCAL_SOURCE_KIND) {
        if (value.receipt !== null || value.versionRelation !== null || value.sourceTitle !== null
            || value.sourceAuthors !== null || value.sourceDoi !== null
            || value.provenanceStatement !== 'PDF bytes predate the network receipt system and are retained local crawler input.'
            || value.openreviewResponseBytes !== null) fail('留存本地 PDF 的获取描述符发生变化');
        return clone(value);
    }
    if (value.sourceKind === MODERN_CONFERENCE_SOURCE_KIND) {
        if (posterBinding !== null || value.versionRelation !== MODERN_CONFERENCE_VERSION_RELATION
            || value.sourceTitle !== null || value.sourceAuthors !== null || value.sourceDoi !== null
            || value.openreviewResponseBytes !== null) {
            fail('现代会议本地 PDF 的获取描述符发生变化');
        }
        if (value.receipt === null) {
            if (value.provenanceStatement !== MODERN_CONFERENCE_PROVENANCE_STATEMENT) {
                fail('现代会议本地 PDF 的 provenanceStatement 发生变化');
            }
            return clone(value);
        }
        if (value.provenanceStatement !== MODERN_CONFERENCE_STAGING_PROVENANCE_STATEMENT) {
            fail('现代会议暂存 PDF 的 provenanceStatement 发生变化');
        }
        const { receipt, proof } = readVerifiedStagingReceipt(value.receipt.absolutePath, '现代会议暂存获取 receipt');
        if (proof.absolutePath !== value.receipt.absolutePath || proof.fileSha256 !== value.receipt.fileSha256
            || proof.selfSha256 !== value.receipt.selfSha256 || receipt.status !== 'ready'
            || receipt.paperId !== paperId || receipt.source.pdf.sha256 !== pdf.sha256) {
            fail('现代会议暂存获取 receipt 与 manifest 绑定不一致');
        }
        const receiptDir = path.dirname(proof.absolutePath);
        if (path.resolve(receiptDir, receipt.source.pdf.file) !== pdf.absolutePath) {
            fail('现代会议暂存获取 receipt 的 PDF 路径与 manifest 不一致');
        }
        if (metadata && (receipt.source.metadata.sha256 !== metadata.sha256
            || path.resolve(receiptDir, receipt.source.metadata.file) !== metadata.absolutePath)) {
            fail('现代会议暂存获取 receipt 的 metadata 绑定与 manifest 不一致');
        }
        return clone(value);
    }
    if (value.sourceKind === OPENREVIEW_SOURCE_KIND) {
        if (!plain(value.receipt) || value.versionRelation !== OPENREVIEW_VERSION_RELATION
            || value.sourceTitle !== null || value.sourceAuthors !== null || value.sourceDoi !== null
            || value.provenanceStatement !== OPENREVIEW_PROVENANCE_STATEMENT
            || value.openreviewResponseBytes !== true) fail('OpenReview PDF 的获取描述符发生变化');
        const evidence = openreviewPdfApi.readReceiptEvidence(value.receipt.absolutePath);
        checkReceiptEvidence(value.receipt, evidence);
        const { receipt } = evidence;
        const forumId = String(paperId).match(/^conference:icml:2026:openreview-forum-id:([A-Za-z0-9_-]{6,128})$/)?.[1];
        if (!forumId || path.basename(value.receipt.absolutePath) !== `openreview-${forumId}.json`
            || receipt.receiptSha256 !== value.receipt.selfSha256 || receipt.forumId !== forumId
            || receipt.posterId !== posterBinding?.posterId || !matchesReceiptAuthority(receipt, posterBinding, metadata, openreviewPdfApi.CONTRACT)
            || receipt.recordBindingSha256 !== posterBinding?.recordBindingSha256
            || receipt.pdf.absolutePath !== pdf.absolutePath || receipt.pdf.bytes !== pdf.bytes
            || receipt.pdf.sha256 !== pdf.sha256) fail('OpenReview 获取 receipt 与 manifest 绑定不一致');
        evidence.assertUnchanged();
        return clone(value);
    }
    const forumId = String(paperId).match(/^conference:icml:2026:openreview-forum-id:([A-Za-z0-9_-]{6,128})$/)?.[1];
    let profile;
    try { profile = forumId ? alternatePdfApi.profileForForum(forumId) : null; } catch { profile = null; }
    if (!profile || !plain(value.receipt) || value.sourceKind !== profile.sourceKind
        || value.versionRelation !== profile.versionRelation || value.sourceTitle !== profile.sourceTitle
        || stableHash(value.sourceAuthors) !== stableHash(profile.sourceAuthors) || value.sourceDoi !== profile.sourceDoi
        || value.provenanceStatement !== profile.provenanceStatement || value.openreviewResponseBytes !== false) {
        fail('备用 PDF 的获取描述符发生变化');
    }
    const evidence = alternatePdfApi.readReceiptEvidence(value.receipt.absolutePath);
    checkReceiptEvidence(value.receipt, evidence);
    const { receipt } = evidence;
    const family = protocols.hasValidHeader(receipt, alternatePdfApi.IMPORT_CONTRACT)
        ? alternatePdfApi.IMPORT_CONTRACT : alternatePdfApi.CONTRACT;
    if (path.basename(value.receipt.absolutePath) !== `alternate-${forumId}.json`
        || receipt.receiptSha256 !== value.receipt.selfSha256 || receipt.forumId !== forumId
        || receipt.posterId !== posterBinding?.posterId || !matchesReceiptAuthority(receipt, posterBinding, metadata, family)
        || receipt.recordBindingSha256 !== posterBinding?.recordBindingSha256
        || receipt.pdf.absolutePath !== pdf.absolutePath || receipt.pdf.bytes !== pdf.bytes
        || receipt.pdf.sha256 !== pdf.sha256 || receipt.sourceKind !== value.sourceKind
        || receipt.versionRelation !== value.versionRelation || receipt.sourceTitle !== value.sourceTitle
        || stableHash(receipt.sourceAuthors) !== stableHash(value.sourceAuthors) || receipt.sourceDoi !== value.sourceDoi
        || receipt.provenanceStatement !== value.provenanceStatement
        || receipt.openreviewResponseBytes !== value.openreviewResponseBytes) {
        fail('备用获取 receipt 与 manifest 绑定不一致');
    }
    evidence.assertUnchanged();
    return clone(value);
}
function validateSource(source, paperId) {
    if (!plain(source) || Object.keys(source).sort().join('\0') !== [
        'provenance', 'sourceSet', 'metadata', 'pdf', 'sourceBindingSha256'
    ].sort().join('\0') || typeof source.provenance !== 'string' || !source.provenance
        || typeof source.sourceSet !== 'string' || !source.sourceSet || !plain(source.metadata) || !plain(source.pdf)) {
        fail('本地来源 manifest 的 source 格式错误');
    }
    if (Object.keys(source.metadata).sort().join('\0') !== [
        'absolutePath', 'sha256', 'recordIndex', 'metadataIdentityBindingSha256', 'posterBinding'
    ].sort().join('\0') || typeof source.metadata.absolutePath !== 'string' || !path.isAbsolute(source.metadata.absolutePath)
        || !SHA_RE.test(String(source.metadata.sha256 || '')) || !Number.isSafeInteger(source.metadata.recordIndex)
        || source.metadata.recordIndex < 0 || !SHA_RE.test(String(source.metadata.metadataIdentityBindingSha256 || ''))) {
        fail('本地来源 manifest 的 metadata 绑定格式错误');
    }
    const posterBinding = validatePosterBinding(source.metadata.posterBinding, paperId);
    if ((source.sourceSet === ICML_POSTER_SOURCE_SET) !== Boolean(posterBinding)
        || (posterBinding && source.provenance !== ICML_POSTER_PROVENANCE)) {
        fail('本地来源 manifest 的 poster authority 挂到了错误的来源集');
    }
    const metadataBindingBody = { paperId, sourceSet: source.sourceSet,
        metadataSnapshotSha256: source.metadata.sha256, recordIndex: source.metadata.recordIndex, posterBinding };
    if (stableHash(metadataBindingBody) !== source.metadata.metadataIdentityBindingSha256) {
        fail('local source manifest metadata identity binding drifted');
    }
    if (Object.keys(source.pdf).sort().join('\0') !== [
        'availability', 'absolutePath', 'bytes', 'sha256', 'acquisition', 'pdfIdentityBindingSha256'
    ].sort().join('\0') || !['available', 'missing', 'invalid-path', 'invalid-file', 'invalid-pdf', 'unreadable']
        .includes(source.pdf.availability) || !SHA_RE.test(String(source.pdf.pdfIdentityBindingSha256 || ''))) {
        fail('本地来源 manifest 的 PDF 绑定格式错误');
    }
    if (source.pdf.availability === 'available') {
        if (!SHA_RE.test(String(source.pdf.sha256 || '')) || !Number.isSafeInteger(source.pdf.bytes)
            || source.pdf.bytes < 5 || typeof source.pdf.absolutePath !== 'string' || !path.isAbsolute(source.pdf.absolutePath)) {
            fail('可用的本地 PDF 条目格式错误');
        }
    } else if (source.pdf.sha256 !== null || source.pdf.bytes !== null
        || (source.pdf.absolutePath !== null && (typeof source.pdf.absolutePath !== 'string'
            || !path.isAbsolute(source.pdf.absolutePath)))) {
        fail('不可用的本地 PDF 条目格式错误');
    }
    const acquisition = validateAcquisition(source.pdf.acquisition, paperId, source.pdf, posterBinding, source.metadata);
    const pdfBindingBody = { paperId, sourceSet: source.sourceSet, availability: source.pdf.availability,
        absolutePath: source.pdf.absolutePath, bytes: source.pdf.bytes, sha256: source.pdf.sha256,
        acquisition,
        metadataIdentityBindingSha256: source.metadata.metadataIdentityBindingSha256 };
    if (stableHash(pdfBindingBody) !== source.pdf.pdfIdentityBindingSha256) {
        fail('local source manifest PDF identity binding drifted');
    }
    const sourceBindingBody = { paperId, provenance: source.provenance, sourceSet: source.sourceSet,
        metadataIdentityBindingSha256: source.metadata.metadataIdentityBindingSha256,
        pdfIdentityBindingSha256: source.pdf.pdfIdentityBindingSha256 };
    if (!SHA_RE.test(String(source.sourceBindingSha256 || ''))
        || stableHash(sourceBindingBody) !== source.sourceBindingSha256) fail('local source manifest source binding drifted');
    if (source.provenance === MODERN_CONFERENCE_SOURCES_PROVENANCE) {
        const meta = readStrictJsonFile(source.metadata.absolutePath, '会议台账元数据');
        if (meta.sha256 !== source.metadata.sha256) fail('会议台账元数据 SHA 已变化');
        verifyLedgerSource(source, paperId, meta.data);
    }
    return clone(source);
}
// 仅限已绑定的逐篇来源。旧数组、poster 和跨版本凭证继续使用原读取器。
function modernMetadataRecord(source, paperId, value) {
    const staged = source.provenance === MODERN_CONFERENCE_STAGING_PROVENANCE;
    if (!staged && source.provenance !== MODERN_CONFERENCE_SOURCES_PROVENANCE
        && source.pdf.acquisition?.sourceKind !== MODERN_CONFERENCE_SOURCE_KIND
        && !source.sourceSet.startsWith('modern-conference-')) return null;
    validateSource(source, paperId);
    const { conference, externalId, paperId: actual } = modernConferenceIdentity(value, paperId);
    const { metadata, pdf } = source;
    const prefix = staged ? 'staging' : 'sources';
    if (actual !== paperId || metadata.recordIndex !== 0 || metadata.posterBinding !== null
        || source.sourceSet !== `modern-conference-${prefix}-${conference.slug}-${conference.year}`
        || (!staged && source.provenance !== MODERN_CONFERENCE_SOURCES_PROVENANCE)
        || pdf.availability !== 'available' || pdf.acquisition?.sourceKind !== MODERN_CONFERENCE_SOURCE_KIND
        || typeof value.title !== 'string' || !value.title.trim()
        || (value.identity.type && value.identity.scheme && value.identity.type !== value.identity.scheme)) {
        fail(`${paperId} 逐篇会议元数据身份或来源集不一致`);
    }
    if (externalId.scheme === 'conference-paper-id' && value.id !== undefined && String(value.id) !== externalId.value) {
        fail('逐篇会议元数据 id 与规范身份冲突');
    }
    const dir = path.dirname(metadata.absolutePath);
    if (dir !== path.dirname(pdf.absolutePath)) fail('逐篇元数据与 PDF 不在同一目录');
    // validateSource 已重放暂存凭证的自哈希、论文 ID、两个文件路径与摘要。
    if (staged ? !pdf.acquisition.receipt : (pdf.acquisition.receipt !== null
        || path.basename(metadata.absolutePath) !== 'metadata.json' || path.basename(pdf.absolutePath) !== 'pdf.pdf')) {
        fail('逐篇会议来源文件名或凭证不一致');
    }
    return value;
}

function assertManifest(value) {
    return withLedgerReplay(() => validateManifestMembers(value));
}
function validateManifestMembers(value) {
    if (!plain(value) || !protocols.hasValidHeader(value, CONTRACT) || !Array.isArray(value.records)
        || !plain(value.summary) || !SHA_RE.test(String(value.manifestSha256 || ''))) fail('local source manifest has an invalid envelope');
    const body = clone(value); delete body.manifestSha256;
    if (value.manifestSha256 !== stableHash(body)) fail('本地来源 manifest 的 SHA 发生变化');
    let previous = '';
    for (const record of value.records) {
        if (!plain(record) || typeof record.paperId !== 'string' || (previous && record.paperId.localeCompare(previous) <= 0)
            || !Array.isArray(record.sources) || !record.sources.length) {
            fail('本地来源 manifest 的记录格式错误或顺序不对');
        }
        previous = record.paperId;
        const sourceSets = new Set();
        for (const source of record.sources) {
            validateSource(source, record.paperId);
            if (sourceSets.has(source.sourceSet)) fail('local source manifest duplicates a source set for one paper');
            sourceSets.add(source.sourceSet);
        }
        if (record.sources.some((source, index) => index > 0
            && source.sourceSet.localeCompare(record.sources[index - 1].sourceSet) <= 0)) {
            fail('本地来源 manifest 的 sources 顺序不对');
        }
    }
    return value;
}
function addGroupedSource(grouped, paperId, source) {
    const variants = grouped.get(paperId) || [];
    if (variants.some(item => item.sourceSet === source.sourceSet)) {
        fail(`${paperId} 重复了来源集 ${source.sourceSet}`);
    }
    variants.push(source); grouped.set(paperId, variants);
}
function buildLocalSourcesManifest({ dataRoot, iclrAcceptedRoot, icmlPosterSnapshotFile,
    icmlPdfRoot, icmlFreshPdfRoot, openreviewReceiptRoot, alternateReceiptRoot,
    sourceSets = null, conferenceSourcesRoot = null, conferenceStagingSourcesRoot = null } = {}) {
    const hasModernRoots = (conferenceSourcesRoot !== null && conferenceSourcesRoot !== undefined)
        || (conferenceStagingSourcesRoot !== null && conferenceStagingSourcesRoot !== undefined);
    const hasLegacyInputs = [dataRoot, iclrAcceptedRoot, sourceSets].some(value => value !== undefined && value !== null);
    const includePosterSource = [icmlPosterSnapshotFile, icmlPdfRoot, icmlFreshPdfRoot,
        openreviewReceiptRoot, alternateReceiptRoot].some(value => value !== undefined);
    if (((sourceSets === null && (!hasModernRoots || hasLegacyInputs)) || includePosterSource)
        && (typeof icmlPosterSnapshotFile !== 'string' || !path.isAbsolute(icmlPosterSnapshotFile)
            || typeof icmlPdfRoot !== 'string' || !path.isAbsolute(icmlPdfRoot)
            || typeof icmlFreshPdfRoot !== 'string' || !path.isAbsolute(icmlFreshPdfRoot)
            || typeof openreviewReceiptRoot !== 'string' || !path.isAbsolute(openreviewReceiptRoot)
            || typeof alternateReceiptRoot !== 'string' || !path.isAbsolute(alternateReceiptRoot))) {
        fail('explicit absolute ICML poster snapshot, retained/fresh PDF roots, and receipt roots are required');
    }
    const specs = sourceSets !== null
        ? sourceSets
        : (hasLegacyInputs || !hasModernRoots ? localSourceSets({ dataRoot, iclrAcceptedRoot }) : []);
    if (!Array.isArray(specs) || (!specs.length && !hasModernRoots)) fail('必须提供来源集');
    const hashCache = new Map();
    const grouped = new Map();
    const sourceSummaries = [];
    for (const spec of specs) {
        if (!plain(spec) || typeof spec.sourceSet !== 'string' || !plain(spec.conference) || !Array.isArray(spec.idFields)
            || typeof spec.metadataPath !== 'string' || typeof spec.pdfPath !== 'function') fail('来源集格式错误');
        const metadata = readMetadataArray(spec.metadataPath, spec);
        let validMetadata = 0; let invalidIdentity = 0; let availablePdf = 0; let unavailablePdf = 0;
        metadata.records.forEach((record, recordIndex) => {
            const externalId = externalIdFor(record, spec);
            if (!externalId) { invalidIdentity += 1; return; }
            validMetadata += 1;
            const pdfPath = spec.pdfPath(record, externalId);
            const cacheKey = typeof pdfPath === 'string' && path.isAbsolute(pdfPath) ? path.resolve(pdfPath) : `invalid:${String(pdfPath)}`;
            let pdf = hashCache.get(cacheKey);
            if (!pdf) { pdf = hashAvailablePdf(pdfPath); hashCache.set(cacheKey, pdf); }
            if (pdf.availability === 'available') availablePdf += 1; else unavailablePdf += 1;
            const item = manifestSourceRecord({ spec, metadata, recordIndex, externalId, pdf: clone(pdf) });
            addGroupedSource(grouped, item.paperId, item.source);
        });
        sourceSummaries.push({ sourceSet: spec.sourceSet, provenance: spec.provenance, conference: clone(spec.conference),
            metadata: { absolutePath: metadata.absolutePath, sha256: metadata.sha256 }, records: {
                total: metadata.records.length, validIdentity: validMetadata, invalidIdentity, availablePdf, unavailablePdf
            } });
    }
    if (includePosterSource) {
        const posterHandle = icmlPosterApi.loadPosterAuthority({ snapshotFile: icmlPosterSnapshotFile });
        const poster = posterManifestSources({ authorityHandle: posterHandle, pdfRoot: icmlPdfRoot,
            freshPdfRoot: icmlFreshPdfRoot, openreviewReceiptRoot, alternateReceiptRoot });
        for (const item of poster.items) addGroupedSource(grouped, item.paperId, item.source);
        sourceSummaries.push(poster.summary);
    }
    if (hasModernRoots) {
        const modern = modernConferenceManifestSources({ conferenceSourcesRoot, conferenceStagingSourcesRoot }, hashCache);
        for (const item of modern.items) addGroupedSource(grouped, item.paperId, item.source);
        for (const summary of modern.summaries) sourceSummaries.push(summary);
    }
    const records = [...grouped.entries()].map(([paperId, sources]) => ({ paperId, sources: sources.sort((left, right) => left.sourceSet.localeCompare(right.sourceSet)) }))
        .sort((left, right) => left.paperId.localeCompare(right.paperId));
    const summary = { sourceSets: sourceSummaries.sort((left, right) => left.sourceSet.localeCompare(right.sourceSet)),
        canonicalPapers: records.length,
        sourceRecords: records.reduce((count, record) => count + record.sources.length, 0),
        directRewriteEligible: records.filter(record => record.sources.some(source => source.pdf.availability === 'available')).length,
        unavailableOnly: records.filter(record => record.sources.every(source => source.pdf.availability !== 'available')).length };
    const body = { ...protocols.recordHeader(CONTRACT, CONTRACT), records, summary };
    return assertManifest({ ...body, manifestSha256: stableHash(body) });
}
function writeManifest({ root, outputName, manifest }) {
    const directory = safeDirectory(root, 'historicalConferenceLocalSourcesDir', { create: true });
    if (!SAFE_JSON_NAME.test(String(outputName || ''))) fail('manifest output name is unsafe');
    const normalized = assertManifest(manifest); const bytes = prettyBytes(normalized); const filename = path.resolve(directory, outputName);
    if (path.dirname(filename) !== directory) fail('manifest 输出路径逃出了配置目录');
    const status = writeImmutableFile(filename, bytes, fail);
    return { filename, status, manifestSha256: normalized.manifestSha256, summary: clone(normalized.summary) };
}

module.exports = { withLedgerReplay, modernMetadataRecord, CONTRACT, ICML_POSTER_SOURCE_SET, ICML_POSTER_PROVENANCE,
    MODERN_CONFERENCE_SOURCES_PROVENANCE, MODERN_CONFERENCE_STAGING_PROVENANCE, MODERN_CONFERENCE_SOURCE_KIND,
    SAFE_JSON_NAME, HistoricalConferenceLocalSourcesError, stableHash, prettyBytes, externalIdFor, hashAvailablePdf,
    localSourceSets, posterManifestSources, modernConferenceManifestSources, validateAcquisition, validateSource,
    buildLocalSourcesManifest, assertManifest, writeManifest };
