'use strict';

// 为会议筛选做离线、不可变的证据准备。本模块按设计不分类论文，也不调用 LLM。它把
// 一次确定性的 PDF 文本抽取和一段精确的摘要切片，绑定到一对已核验的 discovery 结果
// 上，供后续筛选协议使用。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY, inspectFileLockState,
    withFileLockSync, withFileLock } = require('./file-lock.js');
const { fork, spawn, spawnSync } = require('node:child_process');
const discoveryApi = require('./conference-discovery.js');
const ledgerApi = require('./conference-source-ledger.js');
const paperIdentity = require('./paper-identity.js');
const extractionApi = require('./conference-extraction-receipt.js');
const codec = require('./protocol-codec');
const { recordHeaderFor: readRecordHeader } = require('./workflow-record-format');
const originalLocator = require('./workflow-legacy-codec').originalAbstractLocator();

const RUN_CONTRACT = codec.contract('conference-filter-evidence-run');
const PROJECTION_CONTRACT = codec.contract('conference-filter-evidence-projection');
const RECEIPT_CONTRACT = codec.contract('conference-filter-evidence-receipt');
const CATALOG_CONTRACT = codec.contract('conference-filter-evidence-catalog');
const REPORT_CONTRACT = codec.contract('conference-filter-evidence-report');
const LOCATOR_CONTRACT = codec.contract('conference-abstract-locator');
const BLOCKED_VERIFICATION_CONTRACT = codec.contract('conference-pdf-extraction-blocked-verification');
const TEXT_ONLY_ARTIFACT_CONTRACT = 'conference-filter-text-only-artifacts-v1';
const TEXT_ONLY_RECEIPT_CONTRACT = 'conference-filter-text-only-extraction-receipt-v1';
const TEXT_ONLY_VERIFICATION_CONTRACT = 'conference-filter-text-only-extraction-verification-v1';
const TEXT_ONLY_EXTRACTOR_NAME = 'audio-paper-digest-conference-text-only';
const EVIDENCE_MODES = new Set(['text-only', 'full']);
const DEFAULT_EVIDENCE_MODE = 'text-only';
const COW_FALLBACK_ERROR_CODES = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,159}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EVIDENCE_STATUSES = new Set(['ready', 'missing', 'ambiguous', 'too-short', 'extraction-blocked']);
const ABSTRACT_MIN_CHARS = 80;
const ABSTRACT_MAX_CHARS = 12000;
const MAX_CONCURRENCY = 16;
const STATE_FLUSH_INTERVAL_MS = 500;
const LOADED_EXTRACTION_FILES = Symbol('conferenceFilterEvidence.loadedExtractionFiles');
const LOCK_OPTIONS = { recoveryPolicy: LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY };
const DEFAULT_LOCATOR_PROFILE = codec.contract('conference-abstract-default-profile');
const AAAI_LOCATOR_PROFILE = codec.contract('conference-abstract-bare-introduction-profile');
const LOCATOR_RULES = Object.freeze({
    pages: 2,
    start: '^\\s*(?:abstract|摘要)\\s*(?:[:—–-]\\s*)?',
    end: '^\\s*(?:keywords?|index terms?|ccs concepts?|(?:1|i)[.]?\\s+introduction)\\s*(?:[:—–-]\\s*)?',
    minimumCharacters: ABSTRACT_MIN_CHARS,
    maximumCharacters: ABSTRACT_MAX_CHARS,
    normalization: 'exact-utf8-slice-trim'
});
const AAAI_LOCATOR_RULES = Object.freeze({
    ...LOCATOR_RULES,
    end: '(?:^\\s*(?:keywords?|index terms?|ccs concepts?)\\s*(?:[:—–-]\\s*)?)|(?:^\\s*(?:(?:1|i)[.]?\\s+)?introduction\\s*$)',
    bareIntroduction: '^\\s*introduction\\s*$',
    bareIntroductionMaximumMatches: 1
});
const EVIDENCE_HANDLES = new WeakSet();
const EVIDENCE_HANDLE_DATA = new WeakMap();

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}
const stableHash = value => sha256(Buffer.from(JSON.stringify(canonical(value)), 'utf8'));
const LOCATOR_IMPLEMENTATION_SHA256 = stableHash(LOCATOR_RULES);
const LOCATOR_PROFILES = Object.freeze({
    ...originalLocator.profiles,
    [DEFAULT_LOCATOR_PROFILE]: Object.freeze({ rules: LOCATOR_RULES,
        implementationSha256: LOCATOR_IMPLEMENTATION_SHA256 }),
    [AAAI_LOCATOR_PROFILE]: Object.freeze({ rules: AAAI_LOCATOR_RULES,
        implementationSha256: stableHash(AAAI_LOCATOR_RULES) })
});
const clone = value => JSON.parse(JSON.stringify(value));

function fail(message) {
    const error = new Error(`Conference filter evidence rejected: ${message}`);
    error.code = 'CONFERENCE_FILTER_EVIDENCE_INTEGRITY';
    throw error;
}
function recordHeaderFor(value, family) {
    try { return readRecordHeader(value, family); }
    catch (error) { fail(`format header invalid: ${error.message}`); }
}
function headerForState(state, family, variant) {
    if (!state || codec.isCurrentHeader(state, 'conference-filter-evidence-run')) {
        return codec.recordHeader(codec.contract(family), family);
    }
    recordHeaderFor(state, 'conference-filter-evidence-run');
    return codec.historicalHeader(family, variant);
}
function exact(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
    const actual = Object.keys(value).sort(); const expected = [...fields].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        fail(`${label} has unknown or missing fields`);
    }
}
function assertSha(value, label) {
    if (typeof value !== 'string' || !SHA_RE.test(value)) fail(`${label} must be a lowercase SHA-256`);
    return value;
}
function text(value, label, { nullable = false, maximum = 20000, allowExtractorControls = false } = {}) {
    if (nullable && value === null) return null;
    const forbiddenControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
    if (typeof value !== 'string' || !value || value !== value.trim() || value.length > maximum
        || (!allowExtractorControls && forbiddenControls.test(value))) fail(`${label} is invalid`);
    return value;
}
function safeDirectory(root, { create = false } = {}) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) fail('evidence root must be absolute');
    const absolute = path.resolve(root); const parent = path.dirname(absolute);
    if (create && !fs.existsSync(absolute)) {
        const parentInfo = fs.lstatSync(parent);
        if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) fail('evidence root parent is unsafe');
        fs.mkdirSync(absolute, { mode: 0o700 });
    }
    const info = fs.lstatSync(absolute);
    if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(absolute) !== absolute) fail('evidence root is unsafe');
    return absolute;
}
function direct(root, name) {
    if (typeof name !== 'string' || !SAFE_NAME.test(name)) fail('unsafe direct filename');
    const filename = path.join(root, name);
    if (path.dirname(filename) !== root) fail('direct filename escaped its root');
    return filename;
}
function readRegular(filename, maximum, label) {
    let fd;
    try {
        const before = fs.lstatSync(filename);
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum) {
            fail(`${label} must be a bounded regular single-link file`);
        }
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const opened = fs.fstatSync(fd); const named = fs.lstatSync(filename);
        if (!opened.isFile() || opened.nlink !== 1 || named.isSymbolicLink()
            || opened.dev !== named.dev || opened.ino !== named.ino || opened.size !== named.size) {
            fail(`${label} changed while opening`);
        }
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== opened.size) fail(`${label} changed while reading`);
        return { bytes, sha256: sha256(bytes), size: bytes.length };
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function readJson(filename, label, maximum = 64 * 1024 * 1024) {
    const loaded = readRegular(filename, maximum, label);
    let value;
    try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes);
        const stack = [];
        for (const match of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]/g)) {
            const token = match[0]; const top = stack.at(-1);
            if (token === '{') stack.push({ object: true, keys: new Set(), expectKey: true });
            else if (token === '[') stack.push({ object: false });
            else if (token === '}' || token === ']') stack.pop();
            else if (token === ',' && top?.object) top.expectKey = true;
            else if (token.startsWith('"') && top?.object && top.expectKey) {
                const key = JSON.parse(token);
                if (top.keys.has(key)) fail(`${label} contains duplicate JSON key`);
                top.keys.add(key); top.expectKey = false;
            }
        }
        value = JSON.parse(source);
    }
    catch { fail(`${label} must be strict UTF-8 JSON`); }
    return { ...loaded, value };
}
function writeExclusive(filename, bytes) {
    let fd;
    try {
        fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
            | fs.constants.O_NOFOLLOW, 0o600);
        fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function jsonBytes(value) { return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); }
function atomicState(filename, value) {
    const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
    writeExclusive(temporary, jsonBytes(value));
    try {
        fs.renameSync(temporary, filename);
        const directoryFd = fs.openSync(path.dirname(filename), fs.constants.O_RDONLY);
        try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    }
    finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
function timestamp(now = new Date()) { return new Date(now).toISOString(); }

function pageArtifact(value, textBytes) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.pages) || !value.pages.length) {
        fail('structured extraction artifact lacks page ranges');
    }
    let cursor = 0;
    const pages = value.pages.map((page, index) => {
        exact(page, ['page', 'textStart', 'textEnd'], `page[${index}]`);
        if (page.page !== index + 1 || page.textStart !== cursor || !Number.isSafeInteger(page.textEnd)
            || page.textEnd <= page.textStart || page.textEnd > textBytes.length) fail('page ranges are not a byte partition');
        cursor = page.textEnd; return clone(page);
    });
    if (cursor !== textBytes.length) fail('page ranges do not cover extracted text');
    return pages;
}
function unavailable(status, reason) {
    return { status, reason, text: null, page: null, textStart: null, textEnd: null, sha256: null };
}
function locatorProfileForConference(conference) {
    return conference?.id === 'aaai-2026' ? AAAI_LOCATOR_PROFILE : DEFAULT_LOCATOR_PROFILE;
}
function locatorBindingForConference(conference, stored = null) {
    const historical = stored && !codec.isCurrentHeader(stored, 'conference-abstract-locator');
    if (stored) recordHeaderFor(stored, 'conference-abstract-locator');
    const profile = historical ? (conference?.id === 'aaai-2026' ? originalLocator.aaaiProfile : originalLocator.defaultProfile)
        : locatorProfileForConference(conference);
    const selected = LOCATOR_PROFILES[profile];
    const header = historical ? codec.historicalHeader('conference-abstract-locator', 'bounded-heading-span')
        : codec.recordHeader(LOCATOR_CONTRACT, 'conference-abstract-locator');
    return conference?.id === 'aaai-2026'
        ? { ...header, profile, implementationSha256: selected.implementationSha256 }
        : { ...header, implementationSha256: selected.implementationSha256 };
}
function validateLocatorBinding(value, conference, label) {
    const expected = locatorBindingForConference(conference, value);
    exact(value, Object.keys(expected), label);
    if (stableHash(value) !== stableHash(expected)) fail(`${label} implementation/profile drifted`);
    return value.profile || (codec.isCurrentHeader(value, 'conference-abstract-locator') ? DEFAULT_LOCATOR_PROFILE : originalLocator.defaultProfile);
}
function locateAbstract(textBytes, artifact, profile = DEFAULT_LOCATOR_PROFILE) {
    if (!Buffer.isBuffer(textBytes)) fail('extracted text must be a Buffer');
    const selectedProfile = LOCATOR_PROFILES[profile];
    if (!selectedProfile) fail('abstract locator profile is unsupported');
    const rules = selectedProfile.rules;
    const pages = pageArtifact(artifact, textBytes); const selected = pages.slice(0, rules.pages);
    const byteEnd = selected.at(-1).textEnd; const prefixBytes = textBytes.subarray(0, byteEnd);
    let prefix;
    try { prefix = new TextDecoder('utf-8', { fatal: true }).decode(prefixBytes); }
    catch { return unavailable('extraction-blocked', 'first pages are not strict UTF-8'); }
    const starts = [...prefix.matchAll(new RegExp(rules.start, 'gimu'))];
    if (!starts.length) return unavailable('missing', 'no exact abstract heading in the first two pages');
    if (starts.length !== 1) return unavailable('ambiguous', 'multiple abstract headings in the first two pages');
    const contentStart = starts[0].index + starts[0][0].length;
    const suffix = prefix.slice(contentStart);
    if (codec.isContract(profile, 'conference-abstract-bare-introduction-profile')) {
        const bareIntroductions = [...suffix.matchAll(new RegExp(rules.bareIntroduction, 'gimu'))];
        if (bareIntroductions.length > rules.bareIntroductionMaximumMatches) {
            return unavailable('ambiguous', 'multiple bare Introduction headings in the first two pages');
        }
    }
    const ends = [...suffix.matchAll(new RegExp(rules.end, 'gimu'))];
    if (!ends.length) return unavailable('missing', 'abstract end heading is not bounded');
    const rawEnd = contentStart + ends[0].index;
    const raw = prefix.slice(contentStart, rawEnd);
    const leading = raw.match(/^\s*/u)[0].length; const trailing = raw.match(/\s*$/u)[0].length;
    const startChar = contentStart + leading; const endChar = rawEnd - trailing;
    const evidenceText = prefix.slice(startChar, endChar);
    const characterCount = [...evidenceText].length;
    if (characterCount < ABSTRACT_MIN_CHARS) return unavailable('too-short', 'located abstract is below 80 characters');
    if (characterCount > ABSTRACT_MAX_CHARS) return unavailable('ambiguous', 'located abstract exceeds the bounded evidence limit');
    const textStart = Buffer.byteLength(prefix.slice(0, startChar), 'utf8');
    const textEnd = Buffer.byteLength(prefix.slice(0, endChar), 'utf8');
    const exactBytes = textBytes.subarray(textStart, textEnd);
    if (exactBytes.toString('utf8') !== evidenceText) fail('abstract UTF-8 offsets do not replay');
    const page = pages.find(item => textStart >= item.textStart && textStart < item.textEnd)?.page;
    if (!page) fail('abstract offset is outside page ranges');
    return { status: 'ready', reason: 'unique bounded abstract heading span', text: evidenceText,
        page, textStart, textEnd, sha256: sha256(exactBytes) };
}

function discoverySnapshot(handle) {
    try { return discoveryApi.discoveryHandleSnapshot(handle); }
    catch (error) { fail(`authenticated discovery handle required: ${error.message}`); }
}
function assertRunId(runId) {
    if (typeof runId !== 'string' || !UUID_RE.test(runId)) fail('运行 ID 必须是规范的小写 UUID v4');
    return runId;
}
function runBinding(snapshot, runId) {
    assertRunId(runId);
    return { runId, conference: clone(snapshot.candidateManifest.conference), catalogSha256: snapshot.catalogSha256,
        reportSha256: snapshot.reportSha256, metadataSnapshotSha256: snapshot.candidateManifest.metadataSnapshot.sha256,
        pdfCatalogSha256: snapshot.candidateManifest.pdfCatalogSha256,
        memberSetSha256: snapshot.candidateManifest.memberSetSha256 };
}
function initialState(snapshot, runId, now) {
    const members = snapshot.candidateManifest.members.map(member => {
        const sourceIdentity = ledgerApi.identityKey(member.identity);
        return { paperId: paperIdentity.canonicalConferencePaperId(snapshot.candidateManifest.conference, member.identity),
            sourceIdentity, status: 'pending', itemName: sha256(Buffer.from(sourceIdentity, 'utf8')),
            receiptFileSha256: null, receiptSha256: null, evidenceSha256: null };
    }).sort((a, b) => a.paperId.localeCompare(b.paperId));
    const body = { ...codec.recordHeader(RUN_CONTRACT, 'conference-filter-evidence-run'), binding: runBinding(snapshot, runId),
        locator: locatorBindingForConference(snapshot.candidateManifest.conference),
        createdAt: timestamp(now), updatedAt: timestamp(now), members };
    return { ...body, stateSha256: stableHash(body) };
}
function normalizeState(value, snapshot, runId) {
    const header = recordHeaderFor(value, 'conference-filter-evidence-run');
    exact(value, [...Object.keys(header), 'binding', 'locator', 'createdAt', 'updatedAt', 'members', 'stateSha256'], 'run state');
    if (stableHash(value.binding) !== stableHash(runBinding(snapshot, runId))) fail('run state discovery binding drifted');
    validateLocatorBinding(value.locator, snapshot.candidateManifest.conference, 'run locator');
    if (codec.isCurrentHeader(value, 'conference-filter-evidence-run') !== codec.isCurrentHeader(value.locator, 'conference-abstract-locator')) {
        fail('run and locator format namespaces must match');
    }
    if (!Array.isArray(value.members) || value.members.length !== snapshot.candidateManifest.members.length) fail('run member set drifted');
    const body = clone(value); delete body.stateSha256;
    if (assertSha(value.stateSha256, 'stateSha256') !== stableHash(body)) fail('run state self-SHA drifted');
    const expectedMembers = initialState(snapshot, runId, value.createdAt).members;
    for (const [index, member] of value.members.entries()) {
        exact(member, ['paperId', 'sourceIdentity', 'status', 'itemName', 'receiptFileSha256', 'receiptSha256', 'evidenceSha256'], 'run member');
        if (!['pending', ...EVIDENCE_STATUSES].includes(member.status) || !/^[a-f0-9]{64}$/.test(member.itemName)) fail('run member status/name invalid');
        const expected = expectedMembers[index];
        if (!expected || member.paperId !== expected.paperId || member.sourceIdentity !== expected.sourceIdentity
            || member.itemName !== expected.itemName) fail('run member identity/order drifted');
        if (member.status === 'pending') {
            if (member.receiptFileSha256 !== null || member.receiptSha256 !== null || member.evidenceSha256 !== null) fail('pending member has evidence');
        } else {
            assertSha(member.receiptFileSha256, 'member receipt file SHA'); assertSha(member.receiptSha256, 'member receipt SHA');
            if (member.status === 'ready') assertSha(member.evidenceSha256, 'member evidence SHA');
            else if (member.evidenceSha256 !== null) fail('unavailable member has an evidence SHA');
        }
    }
    return clone(value);
}
function updateState(state, now) {
    const body = clone(state); delete body.stateSha256; body.updatedAt = timestamp(now);
    return { ...body, stateSha256: stableHash(body) };
}

function buildSourceMetadataRecord(replay, snapshot, state = null) {
    return { ...headerForState(state, 'conference-filter-evidence-projection', 'official-metadata-projection'), conference: clone(replay.conference), identity: clone(replay.identity),
        metadataRecord: clone(replay.metadataRecord), discovery: { catalogSha256: snapshot.catalogSha256,
            reportSha256: snapshot.reportSha256, metadataSnapshotSha256: replay.metadataSnapshotSha256,
            metadataIndex: replay.metadataIndex, metadataRecordSha256: replay.metadataRecordSha256 } };
}
function extractionRequestFor({ paperId, replay, snapshot, projectionSha256, pdfSha256, copiedAt, state = null }) {
    const locator = replay.metadataRecord.pdfUrl || replay.metadataRecord.recordUrl;
    const historical = state && !codec.isCurrentHeader(state, 'conference-filter-evidence-run');
    if (state) recordHeaderFor(state, 'conference-filter-evidence-run');
    const header = historical ? codec.historicalHeader('conference-pdf-extraction-request', 'frozen-source-options')
        : codec.recordHeader(extractionApi.REQUEST_CONTRACT, 'conference-pdf-extraction-request');
    return { ...header, paperId,
        sourceIdentity: replay.sourceIdentity, source: {
            metadata: { file: 'metadata.json', sha256: projectionSha256, identityEvidence: {
                conferenceIdPointer: '/conference/id', conferenceYearPointer: '/conference/year',
                identityTypePointer: '/identity/type', identityValuePointer: '/identity/value' },
            discoveryBinding: { catalogSha256: snapshot.catalogSha256, metadataSnapshotSha256: replay.metadataSnapshotSha256,
                metadataIndex: replay.metadataIndex, metadataRecordSha256: replay.metadataRecordSha256 },
            provenance: { kind: 'local-confirmed-copy', locator: `conference-discovery:${snapshot.catalogSha256}:${replay.metadataIndex}`, retrievedAt: copiedAt } },
            pdf: { file: 'paper.pdf', sha256: pdfSha256,
                provenance: { kind: 'local-confirmed-copy', locator, retrievedAt: copiedAt } } },
        outputs: { textFile: 'text.txt', artifactsFile: 'artifacts.json', receiptFile: 'extraction-receipt.json' },
        options: { ...clone(extractionApi.OPTIONS), ...(historical
            ? { normalization: codec.historicalContract('conference-pdf-text-normalization', 'unicode-nfc-lf-rstrip') } : {}) } };
}
function copyFileCow(src, dst, options = {}) {
    const fsModule = options.fsModule || fs;
    const exclFlag = options.exclusive === false ? 0 : (fsModule.constants?.COPYFILE_EXCL || 0);
    const ficloneFlag = fsModule.constants?.COPYFILE_FICLONE || 0;
    if (ficloneFlag) {
        try {
            fsModule.copyFileSync(src, dst, exclFlag | ficloneFlag);
            return { mode: 'ficlone' };
        } catch (error) {
            if (!COW_FALLBACK_ERROR_CODES.has(error?.code)) throw error;
        }
    }
    fsModule.copyFileSync(src, dst, exclFlag);
    return { mode: 'copy' };
}
function copyPdf(source, target, expectedSha) {
    const before = fs.lstatSync(source);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 256 * 1024 * 1024) fail('source PDF is unsafe');
    copyFileCow(source, target, { exclusive: true }); fs.chmodSync(target, 0o600);
    const copied = readRegular(target, 256 * 1024 * 1024, 'staged PDF');
    const after = fs.lstatSync(source);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || copied.sha256 !== expectedSha) {
        fail('source PDF drifted or staged PDF SHA differs from discovery');
    }
    return copied;
}
function normalizeBlockedVerification(value) {
    const header = recordHeaderFor(value, 'conference-pdf-extraction-blocked-verification');
    exact(value, [...Object.keys(header), 'status', 'paperId', 'sourceIdentity', 'blockedReason',
        'requestSha256', 'metadataSha256', 'pdfSha256', 'textSha256', 'artifactsSha256',
        'receiptFileSha256', 'receiptSha256', 'verificationSha256'], 'blocked extraction verification');
    if (value.status !== 'verified-blocked') fail('blocked extraction verification contract/status is invalid');
    exact(value.blockedReason, ['code', 'message'], 'blocked extraction reason');
    if (!['TEXT_TOO_SHORT', 'PDF_EXTRACTION_FAILED'].includes(value.blockedReason.code)) {
        fail('blocked extraction reason is unsupported');
    }
    text(value.blockedReason.message, 'blocked extraction reason message', { maximum: 2000 });
    for (const field of ['requestSha256', 'metadataSha256', 'pdfSha256', 'receiptFileSha256',
        'receiptSha256', 'verificationSha256']) assertSha(value[field], `blocked verification ${field}`);
    for (const field of ['textSha256', 'artifactsSha256']) {
        if (value[field] !== null) assertSha(value[field], `blocked verification ${field}`);
    }
    if ((value.textSha256 === null) !== (value.artifactsSha256 === null)) fail('blocked derived outputs must be paired');
    const body = clone(value); delete body.verificationSha256;
    if (value.verificationSha256 !== stableHash(body)) fail('blocked extraction verification self-SHA drifted');
    return clone(value);
}
const EXTRACTOR_ALLOWED_ENV_KEYS = Object.freeze([
    'CODEX_SANDBOX',
    'PD_PYTHON_RUNTIME_VERIFIED_BIN',
    'PD_PYTHON_RUNTIME_DISABLE_VENV',
    'AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE',
    'AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE',
    'PD_WORKSPACE_ALLOW_CROSS_ROLE'
]);
function extractorEnvironment() {
    return require('../env-loader.js').buildChildProcessEnv({}, EXTRACTOR_ALLOWED_ENV_KEYS);
}
const TEXT_ONLY_EXTRACTOR_PYTHON = [
    'import json, os, sys, tempfile',
    'from pathlib import Path',
    'mode, manifest_name, item_root_raw, scripts_dir = sys.argv[1:5]',
    'sys.path.insert(0, scripts_dir)',
    'import conference_extractor as ce',
    'from runtime_guard import require_external_runtime',
    'require_external_runtime("conference-filter-evidence-extract.py")',
    'ARTIFACT_CONTRACT = "conference-filter-text-only-artifacts-v1"',
    'RECEIPT_CONTRACT = "conference-filter-text-only-extraction-receipt-v1"',
    'VERIFICATION_CONTRACT = "conference-filter-text-only-extraction-verification-v1"',
    'EXTRACTOR_NAME = "audio-paper-digest-conference-text-only"',
    'def compute_bundle(manifest_name, manifest_bytes, metadata_bytes, pdf_bytes):',
    '    request = ce.validate_request(ce._strict_json_object(manifest_bytes, "manifest"), manifest_name)',
    '    metadata = ce._strict_json_object(metadata_bytes, "metadata")',
    '    metadata_sha = ce.sha256_bytes(metadata_bytes)',
    '    if metadata_sha != request["source"]["metadata"]["sha256"]:',
    '        raise ce._fail("metadata SHA-256 differs from extraction request")',
    '    ce._validate_metadata_identity(metadata, request)',
    '    pdf_sha = ce.sha256_bytes(pdf_bytes)',
    '    if pdf_sha != request["source"]["pdf"]["sha256"]:',
    '        raise ce._fail("PDF SHA-256 differs from extraction request")',
    '    if not pdf_bytes.startswith(b"%PDF-"):',
    '        raise ce._fail("PDF source does not have a standard PDF header")',
    '    backend = ce.load_pypdf_backend(request)',
    '    options = dict(request["options"])',
    '    extraction_error = None',
    '    pages = None',
    '    try:',
    '        pages = backend.extract_pages(pdf_bytes)',
    '    except ce.ConferenceExtractionError as exc:',
    '        extraction_error = exc',
    '    except Exception as exc:',
    '        extraction_error = ce.ConferencePdfExtractionError(str(exc))',
    '    text_bytes = None',
    '    artifact_bytes = None',
    '    page_count = None',
    '    non_whitespace = None',
    '    status = "blocked"',
    '    blocked_reason = None',
    '    if pages is not None:',
    '        if not isinstance(pages, list) or len(pages) > ce.MAX_PAGES:',
    '            pages = None',
    '            extraction_error = ce.ConferencePdfExtractionError("PDF backend returned an invalid page collection")',
    '        elif not pages:',
    '            extraction_error = ce.ConferencePdfExtractionError("PDF contains no pages")',
    '        else:',
    '            pages = [ce._normalize_page_text(p) for p in pages]',
    '            text_bytes, ranges = ce._page_ranges(pages)',
    '            page_count = len(pages)',
    '            non_whitespace = sum(1 for ch in text_bytes.decode("utf-8") if not ch.isspace())',
    '            if len(text_bytes) > ce.MAX_DERIVED_BYTES:',
    '                extraction_error = ce.ConferencePdfExtractionError(f"extracted text exceeds derived limit: {len(text_bytes)}")',
    '                text_bytes = None',
    '            else:',
    '                minimum_chars = options["minimumTextCharacters"]',
    '                short = non_whitespace < minimum_chars',
    '                status = "blocked" if short else "ready"',
    '                blocked_reason = ({"code": "TEXT_TOO_SHORT", "message": f"extracted non-whitespace text is below {minimum_chars} characters: actual {non_whitespace}"} if short else None)',
    '                artifact = {',
    '                    "contract": ARTIFACT_CONTRACT,',
    '                    "mode": "text-only",',
    '                    "offsetUnit": ce.OFFSET_UNIT,',
    '                    "flattenedTextSha256": ce.sha256_bytes(text_bytes),',
    '                    "pages": ranges,',
    '                }',
    '                artifact["payloadSha256"] = ce.sha256_bytes(ce._compact_json_bytes(artifact))',
    '                artifact_bytes = ce._json_bytes(artifact)',
    '    if pages is None or (extraction_error is not None and artifact_bytes is None):',
    '        status = "blocked"',
    '        blocked_reason = blocked_reason or {"code": "PDF_EXTRACTION_FAILED", "message": str(extraction_error or "PDF extraction failed")}',
    '    text_desc = None if text_bytes is None else {"file": request["outputs"]["textFile"], "sha256": ce.sha256_bytes(text_bytes), "utf8Bytes": len(text_bytes), "nonWhitespaceCharacters": non_whitespace}',
    '    art_desc = None if artifact_bytes is None else {"file": request["outputs"]["artifactsFile"], "sha256": ce.sha256_bytes(artifact_bytes)}',
    '    receipt_body = {',
    '        "contract": RECEIPT_CONTRACT,',
    '        "mode": "text-only",',
    '        "status": status,',
    '        "textReplayable": status == "ready",',
    '        "structuredReplayable": False,',
    '        "paperId": request["paperId"],',
    '        "sourceIdentity": request["sourceIdentity"],',
    '        "request": {"file": manifest_name, "sha256": ce.sha256_bytes(manifest_bytes)},',
    '        "source": {',
    '            "metadata": {**request["source"]["metadata"], "sha256": metadata_sha},',
    '            "pdf": {**request["source"]["pdf"], "sha256": pdf_sha},',
    '        },',
    '        "extractor": {',
    '            "name": EXTRACTOR_NAME,',
    '            "implementationSha256": ce.extractor_implementation_sha256(),',
    '            "backend": {"name": backend.name, "version": backend.version},',
    '        },',
    '        "options": options,',
    '        "pageCount": page_count,',
    '        "text": text_desc,',
    '        "artifacts": art_desc,',
    '        "blockedReason": blocked_reason,',
    '    }',
    '    receipt = ce._build_receipt(receipt_body)',
    '    receipt_bytes = ce._json_bytes(receipt)',
    '    outputs = {}',
    '    if text_bytes is not None and artifact_bytes is not None:',
    '        outputs["textFile"] = (request["outputs"]["textFile"], text_bytes)',
    '        outputs["artifactsFile"] = (request["outputs"]["artifactsFile"], artifact_bytes)',
    '    outputs["receiptFile"] = (request["outputs"]["receiptFile"], receipt_bytes)',
    '    return request, status, receipt, outputs',
    'def make_verification(request, status, receipt, manifest_bytes, metadata_bytes, pdf_bytes, outputs):',
    '    text_sha = ce.sha256_bytes(outputs["textFile"][1]) if "textFile" in outputs else None',
    '    art_sha = ce.sha256_bytes(outputs["artifactsFile"][1]) if "artifactsFile" in outputs else None',
    '    receipt_file_sha = ce.sha256_bytes(outputs["receiptFile"][1])',
    '    if status == "blocked":',
    '        body = {',
    '            **ce._header_for_request(request, "conference-pdf-extraction-blocked-verification", "verified-unavailable-text"),',
    '            "status": "verified-blocked",',
    '            "paperId": request["paperId"],',
    '            "sourceIdentity": request["sourceIdentity"],',
    '            "blockedReason": dict(receipt["blockedReason"]),',
    '            "requestSha256": ce.sha256_bytes(manifest_bytes),',
    '            "metadataSha256": ce.sha256_bytes(metadata_bytes),',
    '            "pdfSha256": ce.sha256_bytes(pdf_bytes),',
    '            "textSha256": text_sha,',
    '            "artifactsSha256": art_sha,',
    '            "receiptFileSha256": receipt_file_sha,',
    '            "receiptSha256": receipt["receiptSha256"],',
    '        }',
    '        return {**body, "verificationSha256": ce._stable_hash(body)}',
    '    body = {',
    '        "contract": VERIFICATION_CONTRACT,',
    '        "status": "verified",',
    '        "paperId": request["paperId"],',
    '        "sourceIdentity": request["sourceIdentity"],',
    '        "requestSha256": ce.sha256_bytes(manifest_bytes),',
    '        "metadataSha256": ce.sha256_bytes(metadata_bytes),',
    '        "pdfSha256": ce.sha256_bytes(pdf_bytes),',
    '        "textSha256": text_sha,',
    '        "artifactsSha256": art_sha,',
    '        "receiptFileSha256": receipt_file_sha,',
    '        "receiptSha256": receipt["receiptSha256"],',
    '    }',
    '    return {**body, "verificationSha256": ce._stable_hash(body)}',
    'try:',
    '    root_fd = ce._open_root(Path(item_root_raw))',
    '    try:',
    '        manifest_bytes = ce._read_regular_single_link(root_fd, manifest_name, ce.MAX_MANIFEST_BYTES, "manifest")',
    '        req_preview = ce.validate_request(ce._strict_json_object(manifest_bytes, "manifest"), manifest_name)',
    '        metadata_bytes = ce._read_regular_single_link(root_fd, req_preview["source"]["metadata"]["file"], ce.MAX_METADATA_BYTES, "metadata")',
    '        pdf_bytes = ce._read_regular_single_link(root_fd, req_preview["source"]["pdf"]["file"], ce.MAX_PDF_BYTES, "PDF")',
    '        request, status, receipt, outputs = compute_bundle(manifest_name, manifest_bytes, metadata_bytes, pdf_bytes)',
    '        if mode == "apply":',
    '            for output_name in request["outputs"].values():',
    '                try:',
    '                    os.stat(output_name, dir_fd=root_fd, follow_symlinks=False)',
    '                except FileNotFoundError:',
    '                    continue',
    '                raise ce._fail(f"output already exists: {output_name}")',
    '            ordered = [outputs[k] for k in ("textFile", "artifactsFile", "receiptFile") if k in outputs]',
    '            ce._reserve_and_write(root_fd, ordered)',
    '        elif mode == "verify":',
    '            for key, output_name in request["outputs"].items():',
    '                if key in outputs:',
    '                    current = ce._read_regular_single_link(root_fd, output_name, ce.MAX_DERIVED_BYTES, f"existing {key}")',
    '                    if current != outputs[key][1]:',
    '                        raise ce._fail(f"existing {key} differs from fresh text-only extraction replay")',
    '                else:',
    '                    try:',
    '                        os.stat(output_name, dir_fd=root_fd, follow_symlinks=False)',
    '                    except FileNotFoundError:',
    '                        continue',
    '                    raise ce._fail(f"text-only extraction has unexpected output: {output_name}")',
    '        else:',
    '            raise ce._fail(f"unsupported mode: {mode}")',
    '    finally:',
    '        os.close(root_fd)',
    '    verification = make_verification(request, status, receipt, manifest_bytes, metadata_bytes, pdf_bytes, outputs)',
    '    print(json.dumps(verification, ensure_ascii=False, separators=(",", ":")))',
    'except Exception as exc:',
    '    print(f"[conference-filter-evidence-text-only] {exc}", file=sys.stderr)',
    '    raise SystemExit(1)'
].join('\n');

const PERSISTENT_EVIDENCE_WORKER_PYTHON = [
    'import json, os, sys',
    'from pathlib import Path',
    'scripts_dir = sys.argv[1]',
    'sys.path.insert(0, scripts_dir)',
    'import conference_extractor as ce',
    'from runtime_guard import require_external_runtime',
    'require_external_runtime("conference-filter-evidence-extract.py")',
    'ARTIFACT_CONTRACT = "conference-filter-text-only-artifacts-v1"',
    'RECEIPT_CONTRACT = "conference-filter-text-only-extraction-receipt-v1"',
    'VERIFICATION_CONTRACT = "conference-filter-text-only-extraction-verification-v1"',
    'EXTRACTOR_NAME = "audio-paper-digest-conference-text-only"',
    '_CACHED_EXTRACTOR_IMPL_SHA256 = ce.extractor_implementation_sha256()',
    '_ORIG_LOAD_PYPDF_BACKEND = ce.load_pypdf_backend',
    '_CACHED_DEFAULT_BACKEND = _ORIG_LOAD_PYPDF_BACKEND(None)',
    '_CACHED_HISTORICAL_BACKENDS = {}',
    'def _cached_load_pypdf_backend(format_reference=None):',
    '    if format_reference is None:',
    '        return _CACHED_DEFAULT_BACKEND',
    '    if isinstance(format_reference, dict) and ce.protocols.is_current_header(format_reference, "conference-pdf-extraction-request"):',
    '        return _CACHED_DEFAULT_BACKEND',
    '    if isinstance(format_reference, dict) and ce.protocols.has_valid_header(format_reference, "conference-pdf-extraction-request"):',
    '        key = (format_reference.get("contract"), format_reference.get("schemaFingerprint"))',
    '        cached = _CACHED_HISTORICAL_BACKENDS.get(key)',
    '        if cached is None:',
    '            cached = _ORIG_LOAD_PYPDF_BACKEND(format_reference)',
    '            _CACHED_HISTORICAL_BACKENDS[key] = cached',
    '        return cached',
    '    return _ORIG_LOAD_PYPDF_BACKEND(format_reference)',
    'ce.extractor_implementation_sha256 = lambda: _CACHED_EXTRACTOR_IMPL_SHA256',
    'ce.load_pypdf_backend = _cached_load_pypdf_backend',
    'def compute_text_only_bundle(manifest_name, manifest_bytes, metadata_bytes, pdf_bytes, backend=None):',
    '    request = ce.validate_request(ce._strict_json_object(manifest_bytes, "manifest"), manifest_name)',
    '    metadata = ce._strict_json_object(metadata_bytes, "metadata")',
    '    metadata_sha = ce.sha256_bytes(metadata_bytes)',
    '    if metadata_sha != request["source"]["metadata"]["sha256"]:',
    '        raise ce._fail("metadata SHA-256 differs from extraction request")',
    '    ce._validate_metadata_identity(metadata, request)',
    '    pdf_sha = ce.sha256_bytes(pdf_bytes)',
    '    if pdf_sha != request["source"]["pdf"]["sha256"]:',
    '        raise ce._fail("PDF SHA-256 differs from extraction request")',
    '    if not pdf_bytes.startswith(b"%PDF-"):',
    '        raise ce._fail("PDF source does not have a standard PDF header")',
    '    backend = backend if backend is not None else ce.load_pypdf_backend(request)',
    '    options = dict(request["options"])',
    '    extraction_error = None',
    '    pages = None',
    '    try:',
    '        pages = backend.extract_pages(pdf_bytes)',
    '    except ce.ConferenceExtractionError as exc:',
    '        extraction_error = exc',
    '    except Exception as exc:',
    '        extraction_error = ce.ConferencePdfExtractionError(str(exc))',
    '    text_bytes = None',
    '    artifact_bytes = None',
    '    page_count = None',
    '    non_whitespace = None',
    '    status = "blocked"',
    '    blocked_reason = None',
    '    if pages is not None:',
    '        if not isinstance(pages, list) or len(pages) > ce.MAX_PAGES:',
    '            pages = None',
    '            extraction_error = ce.ConferencePdfExtractionError("PDF backend returned an invalid page collection")',
    '        elif not pages:',
    '            extraction_error = ce.ConferencePdfExtractionError("PDF contains no pages")',
    '        else:',
    '            pages = [ce._normalize_page_text(p) for p in pages]',
    '            text_bytes, ranges = ce._page_ranges(pages)',
    '            page_count = len(pages)',
    '            non_whitespace = sum(1 for ch in text_bytes.decode("utf-8") if not ch.isspace())',
    '            if len(text_bytes) > ce.MAX_DERIVED_BYTES:',
    '                extraction_error = ce.ConferencePdfExtractionError(f"extracted text exceeds derived limit: {len(text_bytes)}")',
    '                text_bytes = None',
    '            else:',
    '                minimum_chars = options["minimumTextCharacters"]',
    '                short = non_whitespace < minimum_chars',
    '                status = "blocked" if short else "ready"',
    '                blocked_reason = ({"code": "TEXT_TOO_SHORT", "message": f"extracted non-whitespace text is below {minimum_chars} characters: actual {non_whitespace}"} if short else None)',
    '                artifact = {',
    '                    "contract": ARTIFACT_CONTRACT,',
    '                    "mode": "text-only",',
    '                    "offsetUnit": ce.OFFSET_UNIT,',
    '                    "flattenedTextSha256": ce.sha256_bytes(text_bytes),',
    '                    "pages": ranges,',
    '                }',
    '                artifact["payloadSha256"] = ce.sha256_bytes(ce._compact_json_bytes(artifact))',
    '                artifact_bytes = ce._json_bytes(artifact)',
    '    if pages is None or (extraction_error is not None and artifact_bytes is None):',
    '        status = "blocked"',
    '        blocked_reason = blocked_reason or {"code": "PDF_EXTRACTION_FAILED", "message": str(extraction_error or "PDF extraction failed")}',
    '    text_desc = None if text_bytes is None else {"file": request["outputs"]["textFile"], "sha256": ce.sha256_bytes(text_bytes), "utf8Bytes": len(text_bytes), "nonWhitespaceCharacters": non_whitespace}',
    '    art_desc = None if artifact_bytes is None else {"file": request["outputs"]["artifactsFile"], "sha256": ce.sha256_bytes(artifact_bytes)}',
    '    receipt_body = {',
    '        "contract": RECEIPT_CONTRACT,',
    '        "mode": "text-only",',
    '        "status": status,',
    '        "textReplayable": status == "ready",',
    '        "structuredReplayable": False,',
    '        "paperId": request["paperId"],',
    '        "sourceIdentity": request["sourceIdentity"],',
    '        "request": {"file": manifest_name, "sha256": ce.sha256_bytes(manifest_bytes)},',
    '        "source": {',
    '            "metadata": {**request["source"]["metadata"], "sha256": metadata_sha},',
    '            "pdf": {**request["source"]["pdf"], "sha256": pdf_sha},',
    '        },',
    '        "extractor": {',
    '            "name": EXTRACTOR_NAME,',
    '            "implementationSha256": ce.extractor_implementation_sha256(),',
    '            "backend": {"name": backend.name, "version": backend.version},',
    '        },',
    '        "options": options,',
    '        "pageCount": page_count,',
    '        "text": text_desc,',
    '        "artifacts": art_desc,',
    '        "blockedReason": blocked_reason,',
    '    }',
    '    receipt = ce._build_receipt(receipt_body)',
    '    receipt_bytes = ce._json_bytes(receipt)',
    '    outputs = {}',
    '    if text_bytes is not None and artifact_bytes is not None:',
    '        outputs["textFile"] = (request["outputs"]["textFile"], text_bytes)',
    '        outputs["artifactsFile"] = (request["outputs"]["artifactsFile"], artifact_bytes)',
    '    outputs["receiptFile"] = (request["outputs"]["receiptFile"], receipt_bytes)',
    '    return request, status, receipt, outputs',
    'def make_text_only_verification(request, status, receipt, manifest_bytes, metadata_bytes, pdf_bytes, outputs):',
    '    text_sha = ce.sha256_bytes(outputs["textFile"][1]) if "textFile" in outputs else None',
    '    art_sha = ce.sha256_bytes(outputs["artifactsFile"][1]) if "artifactsFile" in outputs else None',
    '    receipt_file_sha = ce.sha256_bytes(outputs["receiptFile"][1])',
    '    if status == "blocked":',
    '        body = {',
    '            **ce._header_for_request(request, "conference-pdf-extraction-blocked-verification", "verified-unavailable-text"),',
    '            "status": "verified-blocked",',
    '            "paperId": request["paperId"],',
    '            "sourceIdentity": request["sourceIdentity"],',
    '            "blockedReason": dict(receipt["blockedReason"]),',
    '            "requestSha256": ce.sha256_bytes(manifest_bytes),',
    '            "metadataSha256": ce.sha256_bytes(metadata_bytes),',
    '            "pdfSha256": ce.sha256_bytes(pdf_bytes),',
    '            "textSha256": text_sha,',
    '            "artifactsSha256": art_sha,',
    '            "receiptFileSha256": receipt_file_sha,',
    '            "receiptSha256": receipt["receiptSha256"],',
    '        }',
    '        return {**body, "verificationSha256": ce._stable_hash(body)}',
    '    body = {',
    '        "contract": VERIFICATION_CONTRACT,',
    '        "status": "verified",',
    '        "paperId": request["paperId"],',
    '        "sourceIdentity": request["sourceIdentity"],',
    '        "requestSha256": ce.sha256_bytes(manifest_bytes),',
    '        "metadataSha256": ce.sha256_bytes(metadata_bytes),',
    '        "pdfSha256": ce.sha256_bytes(pdf_bytes),',
    '        "textSha256": text_sha,',
    '        "artifactsSha256": art_sha,',
    '        "receiptFileSha256": receipt_file_sha,',
    '        "receiptSha256": receipt["receiptSha256"],',
    '    }',
    '    return {**body, "verificationSha256": ce._stable_hash(body)}',
    'def handle_text_only(mode, manifest_name, item_root_raw):',
    '    root_fd = ce._open_root(Path(item_root_raw))',
    '    try:',
    '        manifest_bytes = ce._read_regular_single_link(root_fd, manifest_name, ce.MAX_MANIFEST_BYTES, "manifest")',
    '        req_preview = ce.validate_request(ce._strict_json_object(manifest_bytes, "manifest"), manifest_name)',
    '        metadata_bytes = ce._read_regular_single_link(root_fd, req_preview["source"]["metadata"]["file"], ce.MAX_METADATA_BYTES, "metadata")',
    '        pdf_bytes = ce._read_regular_single_link(root_fd, req_preview["source"]["pdf"]["file"], ce.MAX_PDF_BYTES, "PDF")',
    '        request, status, receipt, outputs = compute_text_only_bundle(manifest_name, manifest_bytes, metadata_bytes, pdf_bytes)',
    '        if mode == "apply":',
    '            for output_name in request["outputs"].values():',
    '                try:',
    '                    os.stat(output_name, dir_fd=root_fd, follow_symlinks=False)',
    '                except FileNotFoundError:',
    '                    continue',
    '                raise ce._fail(f"output already exists: {output_name}")',
    '            ordered = [outputs[k] for k in ("textFile", "artifactsFile", "receiptFile") if k in outputs]',
    '            ce._reserve_and_write(root_fd, ordered)',
    '        elif mode == "verify":',
    '            for key, output_name in request["outputs"].items():',
    '                if key in outputs:',
    '                    current = ce._read_regular_single_link(root_fd, output_name, ce.MAX_DERIVED_BYTES, f"existing {key}")',
    '                    if current != outputs[key][1]:',
    '                        raise ce._fail(f"existing {key} differs from fresh text-only extraction replay")',
    '                else:',
    '                    try:',
    '                        os.stat(output_name, dir_fd=root_fd, follow_symlinks=False)',
    '                    except FileNotFoundError:',
    '                        continue',
    '                    raise ce._fail(f"text-only extraction has unexpected output: {output_name}")',
    '        else:',
    '            raise ce._fail(f"unsupported mode: {mode}")',
    '    finally:',
    '        os.close(root_fd)',
    '    return make_text_only_verification(request, status, receipt, manifest_bytes, metadata_bytes, pdf_bytes, outputs)',
    'def handle_full(mode, manifest_name, item_root_raw):',
    '    root = Path(item_root_raw)',
    '    if not root.is_absolute():',
    '        raise ce._fail("source root must be absolute")',
    '    if mode == "apply":',
    '        result = ce.run_extraction(manifest_name, apply=True, source_root=root)',
    '        if result["status"] == "blocked":',
    '            return ce.verify_blocked_extraction(manifest_name, source_root=root)',
    '        return ce.verify_extraction(manifest_name, source_root=root)',
    '    if mode == "verify":',
    '        try:',
    '            return ce.verify_extraction(manifest_name, source_root=root)',
    '        except ce.ConferenceExtractionError as ready_err:',
    '            try:',
    '                return ce.verify_blocked_extraction(manifest_name, source_root=root)',
    '            except ce.ConferenceExtractionError:',
    '                raise ready_err',
    '    raise ce._fail(f"unsupported mode: {mode}")',
    'for raw_line in sys.stdin:',
    '    line = raw_line.strip()',
    '    if not line:',
    '        continue',
    '    req_id = None',
    '    try:',
    '        req = json.loads(line)',
    '        req_id = req.get("id")',
    '        ev_mode = req.get("evidenceMode", "text-only")',
    '        mode = req.get("mode")',
    '        manifest_name = req.get("manifest", "request.json")',
    '        item_root_raw = req.get("itemRoot")',
    '        if ev_mode == "text-only":',
    '            res = handle_text_only(mode, manifest_name, item_root_raw)',
    '        elif ev_mode == "full":',
    '            res = handle_full(mode, manifest_name, item_root_raw)',
    '        else:',
    '            raise ce._fail(f"unsupported evidenceMode: {ev_mode}")',
    '        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": res}, ensure_ascii=False, separators=(",", ":")) + "\\n")',
    '    except Exception as exc:',
    '        sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False, separators=(",", ":")) + "\\n")',
    '    sys.stdout.flush()',
].join('\n');

const EVIDENCE_WORKER_DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;
const EVIDENCE_SYNC_BATCH_SIZE = 16;
const EVIDENCE_DEEP_VERIFY_BATCH_SIZE = 128;

function resolveVerifiedFullExtraction(itemRoot, verification) {
    if (verification.status === 'verified-blocked') return blockedSnapshot(itemRoot, verification);
    const handle = extractionApi.loadExtractionHandle(itemRoot, 'extraction-receipt.json', { replay: false });
    const snap = extractionApi.extractionHandleSnapshot(handle);
    if (stableHash(verification) !== stableHash(snap.verification)) {
        fail('batched full extraction verification does not match local receipt binding');
    }
    return { status: 'ready', ...snap };
}

function runBatchExtractorHelperSync(jobs) {
    if (!Array.isArray(jobs) || !jobs.length) return [];
    const runtime = path.resolve(__dirname, '..', 'python-runtime.sh');
    const scriptsDir = path.resolve(__dirname, '..');
    const input = `${jobs.map((job, index) => JSON.stringify({
        id: index,
        mode: job.mode,
        evidenceMode: normalizeEvidenceMode(job.evidenceMode),
        manifest: job.manifest || 'request.json',
        itemRoot: job.itemRoot
    })).join('\n')}\n`;
    const child = spawnSync('bash', [runtime, '-c', PERSISTENT_EVIDENCE_WORKER_PYTHON, scriptsDir], {
        cwd: path.resolve(__dirname, '..', '..'),
        encoding: 'utf8',
        input,
        timeout: Math.max(EVIDENCE_WORKER_DEFAULT_TIMEOUT_MS, jobs.length * 60_000),
        maxBuffer: Math.max(16 * 1024 * 1024, jobs.length * 256 * 1024),
        env: extractorEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe']
    });
    if (child.status !== 0) {
        fail(`pinned batched extractor failed: ${String(child.stderr || child.error?.message || '').trim().split(/\r?\n/).at(-1)}`);
    }
    const lines = String(child.stdout || '').split(/\r?\n/).filter(Boolean);
    if (lines.length !== jobs.length) {
        fail(`pinned batched extractor returned ${lines.length} responses for ${jobs.length} jobs`);
    }
    const byId = new Map();
    for (const line of lines) {
        let parsed;
        try { parsed = JSON.parse(line); }
        catch { fail('pinned batched extractor returned invalid NDJSON line'); }
        byId.set(parsed.id, parsed);
    }
    return jobs.map((_job, index) => {
        const entry = byId.get(index);
        if (!entry) fail(`pinned batched extractor missed response for job ${index}`);
        return entry;
    });
}

function createEvidencePythonWorkerPool({
    size = 1,
    timeoutMs = EVIDENCE_WORKER_DEFAULT_TIMEOUT_MS,
    spawnFn = spawn
} = {}) {
    const poolSize = Math.max(1, Math.min(MAX_CONCURRENCY, Number(size) || 1));
    const runtime = path.resolve(__dirname, '..', 'python-runtime.sh');
    const scriptsDir = path.resolve(__dirname, '..');
    const cwd = path.resolve(__dirname, '..', '..');
    const workers = [];
    const idleWorkers = [];
    const waitQueue = [];
    let closed = false;
    let nextJobId = 1;
    const metrics = { spawns: 0, jobsCompleted: 0, jobsFailed: 0 };

    function createWorker() {
        const child = spawnFn('bash', [runtime, '-c', PERSISTENT_EVIDENCE_WORKER_PYTHON, scriptsDir], {
            cwd,
            env: extractorEnvironment(),
            stdio: ['pipe', 'pipe', 'pipe']
        });
        metrics.spawns += 1;
        const worker = {
            child,
            alive: true,
            busy: false,
            buffer: '',
            stderrTail: '',
            currentJob: null
        };
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
            worker.stderrTail = (worker.stderrTail + chunk).slice(-4000);
        });
        child.stdout.on('data', chunk => {
            worker.buffer += chunk;
            let nl;
            while ((nl = worker.buffer.indexOf('\n')) !== -1) {
                const line = worker.buffer.slice(0, nl).trim();
                worker.buffer = worker.buffer.slice(nl + 1);
                if (!line) continue;
                const active = worker.currentJob;
                if (!active) continue;
                worker.currentJob = null;
                clearTimeout(active.timer);
                let parsed;
                try {
                    parsed = JSON.parse(line);
                } catch {
                    metrics.jobsFailed += 1;
                    killWorker(worker);
                    active.reject(Object.assign(new Error('Conference filter evidence rejected: persistent Python worker returned invalid NDJSON'), {
                        code: 'CONFERENCE_FILTER_EVIDENCE_INTEGRITY'
                    }));
                    pumpQueue();
                    break;
                }
                if (!parsed || typeof parsed !== 'object' || parsed.id !== active.id) {
                    metrics.jobsFailed += 1;
                    killWorker(worker);
                    active.reject(Object.assign(new Error('Conference filter evidence rejected: persistent Python worker response ID mismatch'), {
                        code: 'CONFERENCE_FILTER_EVIDENCE_INTEGRITY'
                    }));
                    pumpQueue();
                    break;
                }
                if (parsed.ok) {
                    metrics.jobsCompleted += 1;
                    active.resolve(parsed.result);
                } else {
                    metrics.jobsFailed += 1;
                    active.reject(Object.assign(new Error(`Conference filter evidence rejected: pinned worker extractor failed: ${parsed.error || 'unknown error'}`), {
                        code: 'CONFERENCE_FILTER_EVIDENCE_INTEGRITY'
                    }));
                }
                if (worker.alive && !closed) releaseWorker(worker);
            }
        });
        const onDeath = reason => {
            if (!worker.alive) return;
            worker.alive = false;
            const idx = idleWorkers.indexOf(worker);
            if (idx !== -1) idleWorkers.splice(idx, 1);
            try { worker.child.stdin?.destroy(); } catch {}
            try { worker.child.kill('SIGKILL'); } catch {}
            const active = worker.currentJob;
            if (active) {
                worker.currentJob = null;
                clearTimeout(active.timer);
                metrics.jobsFailed += 1;
                const detail = worker.stderrTail.trim().split(/\r?\n/).at(-1) || reason;
                active.reject(Object.assign(new Error(`Conference filter evidence rejected: persistent Python worker exited unexpectedly (${detail})`), {
                    code: 'CONFERENCE_FILTER_EVIDENCE_INTEGRITY'
                }));
            }
            pumpQueue();
        };
        if (child.stdin && typeof child.stdin.on === 'function') {
            child.stdin.on('error', error => onDeath(error.message));
        }
        child.once('error', error => onDeath(error.message));
        child.once('close', (code, signal) => onDeath(signal || `code ${code}`));
        workers.push(worker);
        return worker;
    }

    function killWorker(worker) {
        worker.alive = false;
        const idx = idleWorkers.indexOf(worker);
        if (idx !== -1) idleWorkers.splice(idx, 1);
        try { worker.child.stdin.destroy(); } catch {}
        try { worker.child.kill('SIGKILL'); } catch {}
    }

    function dispatchToWorker(worker, job) {
        worker.busy = true;
        worker.currentJob = job;
        job.timer = setTimeout(() => {
            if (worker.currentJob !== job) return;
            worker.currentJob = null;
            metrics.jobsFailed += 1;
            killWorker(worker);
            job.reject(Object.assign(new Error(`Conference filter evidence rejected: persistent Python worker timed out after ${timeoutMs}ms`), {
                code: 'CONFERENCE_FILTER_EVIDENCE_TIMEOUT'
            }));
            pumpQueue();
        }, timeoutMs);
        try {
            worker.child.stdin.write(`${JSON.stringify({
                id: job.id,
                mode: job.mode,
                evidenceMode: job.evidenceMode,
                manifest: job.manifest,
                itemRoot: job.itemRoot
            })}\n`);
        } catch (error) {
            if (worker.currentJob !== job) return;
            clearTimeout(job.timer);
            worker.currentJob = null;
            metrics.jobsFailed += 1;
            killWorker(worker);
            job.reject(Object.assign(new Error(`Conference filter evidence rejected: persistent Python worker write failed: ${error.message}`), {
                code: 'CONFERENCE_FILTER_EVIDENCE_INTEGRITY'
            }));
            pumpQueue();
        }
    }

    function releaseWorker(worker) {
        worker.busy = false;
        if (closed || !worker.alive) return;
        const next = waitQueue.shift();
        if (next) {
            dispatchToWorker(worker, next);
        } else {
            idleWorkers.push(worker);
        }
    }

    function pumpQueue() {
        while (!closed && waitQueue.length) {
            const idle = idleWorkers.pop();
            if (idle && idle.alive) {
                dispatchToWorker(idle, waitQueue.shift());
                continue;
            }
            const aliveCount = workers.filter(w => w.alive).length;
            if (aliveCount < poolSize) {
                const fresh = createWorker();
                dispatchToWorker(fresh, waitQueue.shift());
                continue;
            }
            break;
        }
    }

    function runJob({ itemRoot, mode, evidenceMode = DEFAULT_EVIDENCE_MODE, manifest = 'request.json' }) {
        const resolvedMode = normalizeEvidenceMode(evidenceMode);
        if (closed) return Promise.reject(new Error('Conference filter evidence rejected: persistent worker pool is closed'));
        return new Promise((resolve, reject) => {
            waitQueue.push({
                id: nextJobId++,
                itemRoot,
                mode,
                evidenceMode: resolvedMode,
                manifest,
                resolve,
                reject,
                timer: null
            });
            pumpQueue();
        });
    }

    async function extractItem(itemRoot, evidenceMode = DEFAULT_EVIDENCE_MODE) {
        const resolvedMode = normalizeEvidenceMode(evidenceMode);
        const result = await runJob({ itemRoot, mode: 'apply', evidenceMode: resolvedMode });
        if (resolvedMode === 'text-only') {
            if (result.status === 'verified-blocked') return blockedSnapshot(itemRoot, result);
            return loadTextOnlyExtraction(itemRoot, { replay: false, verification: result });
        }
        return resolveVerifiedFullExtraction(itemRoot, result);
    }

    async function verifyItem(itemRoot) {
        if (isTextOnlyExtractionBundle(itemRoot)) {
            const result = await runJob({ itemRoot, mode: 'verify', evidenceMode: 'text-only' });
            if (result.status === 'verified-blocked') return blockedSnapshot(itemRoot, result);
            return loadTextOnlyExtraction(itemRoot, { replay: false, verification: result });
        }
        const result = await runJob({ itemRoot, mode: 'verify', evidenceMode: 'full' });
        return resolveVerifiedFullExtraction(itemRoot, result);
    }

    async function close() {
        if (closed) return;
        closed = true;
        while (waitQueue.length) {
            const dropped = waitQueue.shift();
            dropped.reject(new Error('Conference filter evidence rejected: persistent worker pool closed'));
        }
        await Promise.all(workers.map(worker => new Promise(resolve => {
            if (!worker.alive) return resolve();
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(killTimer);
                resolve();
            };
            const killTimer = setTimeout(() => {
                if (worker.currentJob) {
                    const active = worker.currentJob;
                    worker.currentJob = null;
                    clearTimeout(active.timer);
                    active.reject(new Error('Conference filter evidence rejected: persistent worker pool closed'));
                }
                killWorker(worker);
                done();
            }, 3000);
            if (typeof killTimer.unref === 'function') killTimer.unref();
            worker.child.once('close', done);
            try { worker.child.stdin.end(); } catch { killWorker(worker); done(); }
        })));
    }

    return {
        runJob,
        extractItem,
        verifyItem,
        close,
        stats: () => ({ ...metrics, poolSize, aliveWorkers: workers.filter(w => w.alive).length })
    };
}

function normalizeEvidenceMode(value) {
    const mode = value === undefined || value === null ? DEFAULT_EVIDENCE_MODE : String(value);
    if (!EVIDENCE_MODES.has(mode)) fail(`evidenceMode must be one of ${[...EVIDENCE_MODES].join(', ')}`);
    return mode;
}
function runExtractorHelper(itemRoot, mode) {
    const runtime = path.resolve(__dirname, '..', 'python-runtime.sh');
    const script = path.resolve(__dirname, '..', 'conference-filter-evidence-extract.py');
    const child = spawnSync('bash', [runtime, script, `--${mode}`, '--manifest', 'request.json', '--source-root', itemRoot], {
        cwd: path.resolve(__dirname, '..', '..'), encoding: 'utf8', timeout: 45 * 60 * 1000,
        maxBuffer: 8 * 1024 * 1024, env: extractorEnvironment(), stdio: ['ignore', 'pipe', 'pipe']
    });
    if (child.status !== 0) fail(`pinned extractor failed: ${String(child.stderr || child.error?.message || '').trim().split(/\r?\n/).at(-1)}`);
    try { return JSON.parse(String(child.stdout).trim()); }
    catch { fail('pinned extractor did not return one JSON result'); }
}
function runTextOnlyExtractorHelper(itemRoot, mode) {
    const runtime = path.resolve(__dirname, '..', 'python-runtime.sh');
    const scriptsDir = path.resolve(__dirname, '..');
    const child = spawnSync('bash', [runtime, '-c', TEXT_ONLY_EXTRACTOR_PYTHON, mode, 'request.json', itemRoot, scriptsDir], {
        cwd: path.resolve(__dirname, '..', '..'), encoding: 'utf8', timeout: 45 * 60 * 1000,
        maxBuffer: 8 * 1024 * 1024, env: extractorEnvironment(), stdio: ['ignore', 'pipe', 'pipe']
    });
    if (child.status !== 0) fail(`pinned text-only extractor failed: ${String(child.stderr || child.error?.message || '').trim().split(/\r?\n/).at(-1)}`);
    try { return JSON.parse(String(child.stdout).trim()); }
    catch { fail('pinned text-only extractor did not return one JSON result'); }
}
function normalizeTextOnlyVerification(value) {
    exact(value, ['contract', 'status', 'paperId', 'sourceIdentity', 'requestSha256', 'metadataSha256',
        'pdfSha256', 'textSha256', 'artifactsSha256', 'receiptFileSha256', 'receiptSha256', 'verificationSha256'],
        'text-only extraction verification');
    if (value.contract !== TEXT_ONLY_VERIFICATION_CONTRACT || value.status !== 'verified') {
        fail('text-only extraction verification contract/status is invalid');
    }
    for (const field of ['requestSha256', 'metadataSha256', 'pdfSha256', 'textSha256', 'artifactsSha256',
        'receiptFileSha256', 'receiptSha256', 'verificationSha256']) {
        assertSha(value[field], `text-only verification ${field}`);
    }
    const body = clone(value); delete body.verificationSha256;
    if (value.verificationSha256 !== stableHash(body)) fail('text-only extraction verification self-SHA drifted');
    return clone(value);
}
function isTextOnlyExtractionBundle(itemRoot) {
    const receiptPath = direct(itemRoot, 'extraction-receipt.json');
    if (!fs.existsSync(receiptPath)) return false;
    try {
        const loaded = readJson(receiptPath, 'extraction receipt probe');
        return loaded.value?.contract === TEXT_ONLY_RECEIPT_CONTRACT;
    } catch {
        return false;
    }
}
function loadTextOnlyExtraction(itemRoot, { replay = true, verification: providedVerification = null } = {}) {
    const requestLoaded = readJson(direct(itemRoot, 'request.json'), 'text-only extraction request');
    const metadataLoaded = readJson(direct(itemRoot, 'metadata.json'), 'text-only metadata projection');
    const pdfLoaded = readRegular(direct(itemRoot, 'paper.pdf'), 256 * 1024 * 1024, 'text-only staged PDF');
    const receiptLoaded = readJson(direct(itemRoot, 'extraction-receipt.json'), 'text-only extraction receipt');
    const receipt = receiptLoaded.value;
    exact(receipt, ['contract', 'mode', 'status', 'textReplayable', 'structuredReplayable', 'paperId',
        'sourceIdentity', 'request', 'source', 'extractor', 'options', 'pageCount', 'text', 'artifacts',
        'blockedReason', 'receiptSha256'], 'text-only extraction receipt');
    if (receipt.contract !== TEXT_ONLY_RECEIPT_CONTRACT || receipt.mode !== 'text-only'
        || receipt.structuredReplayable !== false
        || !['ready', 'blocked'].includes(receipt.status)
        || receipt.textReplayable !== (receipt.status === 'ready')) {
        fail('text-only extraction receipt contract/mode/status is invalid');
    }
    const receiptBody = clone(receipt); delete receiptBody.receiptSha256;
    if (assertSha(receipt.receiptSha256, 'text-only receipt SHA') !== stableHash(receiptBody)) {
        fail('text-only extraction receipt self-SHA drifted');
    }
    if (receipt.paperId !== requestLoaded.value?.paperId
        || receipt.sourceIdentity !== requestLoaded.value?.sourceIdentity
        || receipt.request?.file !== 'request.json'
        || receipt.request?.sha256 !== requestLoaded.sha256
        || receipt.source?.metadata?.sha256 !== metadataLoaded.sha256
        || receipt.source?.pdf?.sha256 !== pdfLoaded.sha256
        || receipt.extractor?.name !== TEXT_ONLY_EXTRACTOR_NAME
        || receipt.extractor?.backend?.name !== extractionApi.BACKEND_NAME
        || receipt.extractor?.backend?.version !== extractionApi.BACKEND_VERSION) {
        fail('text-only extraction receipt does not bind staged inputs or pinned backend');
    }
    if (receipt.status === 'blocked') {
        const verifiedBlocked = providedVerification || runTextOnlyExtractorHelper(itemRoot, 'verify');
        return blockedSnapshot(itemRoot, verifiedBlocked, {
            itemRoot,
            requestLoaded,
            projectionLoaded: metadataLoaded,
            pdfLoaded
        });
    }
    const textLoaded = readRegular(direct(itemRoot, receipt.text.file), 64 * 1024 * 1024, 'text-only extracted text');
    const artifactLoaded = readJson(direct(itemRoot, receipt.artifacts.file), 'text-only extraction artifact');
    if (textLoaded.sha256 !== receipt.text.sha256 || artifactLoaded.sha256 !== receipt.artifacts.sha256) {
        fail('text-only extracted bytes drifted from extraction receipt');
    }
    const artifact = artifactLoaded.value;
    exact(artifact, ['contract', 'mode', 'offsetUnit', 'flattenedTextSha256', 'pages', 'payloadSha256'], 'text-only artifact');
    if (artifact.contract !== TEXT_ONLY_ARTIFACT_CONTRACT || artifact.mode !== 'text-only'
        || artifact.offsetUnit !== extractionApi.OFFSET_UNIT
        || artifact.flattenedTextSha256 !== textLoaded.sha256) {
        fail('text-only artifact header or text SHA is invalid');
    }
    const { payloadSha256, ...artifactBody } = artifact;
    if (assertSha(payloadSha256, 'text-only artifact payloadSha256') !== sha256(Buffer.from(JSON.stringify(artifactBody), 'utf8'))) {
        fail('text-only artifact payloadSha256 drifted');
    }
    pageArtifact(artifact, textLoaded.bytes);
    let verification;
    if (replay) {
        verification = normalizeTextOnlyVerification(runTextOnlyExtractorHelper(itemRoot, 'verify'));
    } else if (providedVerification) {
        verification = normalizeTextOnlyVerification(providedVerification);
    } else {
        const vBody = {
            contract: TEXT_ONLY_VERIFICATION_CONTRACT,
            status: 'verified',
            paperId: receipt.paperId,
            sourceIdentity: receipt.sourceIdentity,
            requestSha256: requestLoaded.sha256,
            metadataSha256: metadataLoaded.sha256,
            pdfSha256: pdfLoaded.sha256,
            textSha256: textLoaded.sha256,
            artifactsSha256: artifactLoaded.sha256,
            receiptFileSha256: receiptLoaded.sha256,
            receiptSha256: receipt.receiptSha256
        };
        verification = normalizeTextOnlyVerification({ ...vBody, verificationSha256: stableHash(vBody) });
    }
    if (verification.paperId !== receipt.paperId || verification.sourceIdentity !== receipt.sourceIdentity
        || verification.requestSha256 !== requestLoaded.sha256
        || verification.metadataSha256 !== metadataLoaded.sha256
        || verification.pdfSha256 !== pdfLoaded.sha256
        || verification.textSha256 !== textLoaded.sha256
        || verification.artifactsSha256 !== artifactLoaded.sha256
        || verification.receiptFileSha256 !== receiptLoaded.sha256
        || verification.receiptSha256 !== receipt.receiptSha256) {
        fail('text-only verification does not bind current extraction files');
    }
    const extraction = {
        status: 'ready',
        paperId: receipt.paperId,
        sourceIdentity: receipt.sourceIdentity,
        pdf: { sha256: pdfLoaded.sha256 },
        text: { file: receipt.text.file, sha256: textLoaded.sha256 },
        artifacts: { file: receipt.artifacts.file, sha256: artifactLoaded.sha256 },
        receipt: { file: 'extraction-receipt.json', fileSha256: receiptLoaded.sha256, receiptSha256: receipt.receiptSha256 },
        verification
    };
    Object.defineProperty(extraction, LOADED_EXTRACTION_FILES, {
        value: Object.freeze({
            itemRoot,
            requestLoaded,
            projectionLoaded: metadataLoaded,
            pdfLoaded,
            textFile: receipt.text.file,
            artifactsFile: receipt.artifacts.file,
            textLoaded,
            artifactLoaded
        }),
        enumerable: false,
        configurable: false,
        writable: false
    });
    return extraction;
}
function blockedSnapshot(itemRoot, verificationValue, loadedFiles = null) {
    const verification = normalizeBlockedVerification(verificationValue);
    const snapshot = { status: 'blocked', paperId: verification.paperId, sourceIdentity: verification.sourceIdentity,
        pdf: { sha256: verification.pdfSha256 }, text: null, artifacts: null,
        receipt: { file: 'extraction-receipt.json', fileSha256: verification.receiptFileSha256,
            receiptSha256: verification.receiptSha256 }, verification,
        blockedReason: clone(verification.blockedReason) };
    if (loadedFiles && loadedFiles.itemRoot === itemRoot
        && loadedFiles.requestLoaded && loadedFiles.projectionLoaded && loadedFiles.pdfLoaded) {
        Object.defineProperty(snapshot, LOADED_EXTRACTION_FILES, {
            value: Object.freeze({
                itemRoot,
                requestLoaded: loadedFiles.requestLoaded,
                projectionLoaded: loadedFiles.projectionLoaded,
                pdfLoaded: loadedFiles.pdfLoaded
            }),
            enumerable: false,
            configurable: false,
            writable: false
        });
    }
    return snapshot;
}
function defaultExtract(itemRoot, _context = {}, { evidenceMode = DEFAULT_EVIDENCE_MODE } = {}) {
    const mode = normalizeEvidenceMode(evidenceMode);
    if (mode === 'text-only') {
        const result = runTextOnlyExtractorHelper(itemRoot, 'apply');
        if (result.status === 'verified-blocked') return blockedSnapshot(itemRoot, result);
        return loadTextOnlyExtraction(itemRoot, { replay: false, verification: result });
    }
    const result = runExtractorHelper(itemRoot, 'apply');
    if (result.status === 'verified-blocked') return blockedSnapshot(itemRoot, result);
    const handle = extractionApi.loadExtractionHandle(itemRoot, 'extraction-receipt.json');
    return { status: 'ready', ...extractionApi.extractionHandleSnapshot(handle) };
}
function loadExistingExtraction(itemRoot) {
    if (isTextOnlyExtractionBundle(itemRoot)) {
        return loadTextOnlyExtraction(itemRoot, { replay: true });
    }
    try {
        const handle = extractionApi.loadExtractionHandle(itemRoot, 'extraction-receipt.json');
        return { status: 'ready', ...extractionApi.extractionHandleSnapshot(handle) };
    } catch (readyError) {
        try { return blockedSnapshot(itemRoot, runExtractorHelper(itemRoot, 'verify')); }
        catch (blockedError) { fail(`existing extraction bundle is neither authenticated ready nor blocked: ${blockedError.message}`); }
    }
}
function runExtractionWorker(itemRoot, mode, evidenceMode = DEFAULT_EVIDENCE_MODE) {
    const resolvedEvidenceMode = normalizeEvidenceMode(evidenceMode);
    return new Promise((resolve, reject) => {
        // A terminal SIGINT reaches the coordinator. The isolated subprocess can
        // finish the current extraction and its pinned replay before it exits.
        const child = fork(__filename, [mode, itemRoot, String(process.pid), resolvedEvidenceMode], {
            detached: true, execArgv: [], env: extractorEnvironment(),
            stdio: ['ignore', 'ignore', 'inherit', 'ipc']
        });
        let response;
        let startError;
        child.once('message', value => { response = value; });
        child.once('error', error => { startError = error; });
        child.once('close', (code, signal) => {
            if (startError) return reject(startError);
            if (code !== 0 || !response) {
                return reject(new Error(`会议摘要提取子进程异常退出（${signal || code}）`));
            }
            if (response.error) {
                const error = new Error(response.error.message);
                if (response.error.code) error.code = response.error.code;
                return reject(error);
            }
            return resolve(response.extraction);
        });
    });
}
function extractionWorkerMain() {
    const [mode, root, ownerPid, rawEvidenceMode = DEFAULT_EVIDENCE_MODE] = process.argv.slice(2);
    if (!process.send || !['apply', 'verify'].includes(mode) || !EVIDENCE_MODES.has(rawEvidenceMode) || !path.isAbsolute(root)
        || path.basename(path.dirname(root)) !== 'items' || !SHA_RE.test(path.basename(root))) {
        throw new Error('会议摘要提取子进程只能由取证入口启动。');
    }
    require('../env-loader.js').requireExternalRuntime('conference-filter-evidence.js', { enforceWorkspaceRole: true });
    const runRoot = path.dirname(path.dirname(safeDirectory(root)));
    let result;
    try {
        const workerLock = path.join(runRoot, `.extractor-${path.basename(root)}`);
        const extraction = withFileLockSync(workerLock, () => {
            // If the coordinator died before this worker acquired its own lock,
            // a successor may already have acquired the run. Leave its files alone.
            const operation = inspectFileLockState(path.join(runRoot, '.operation'));
            if (operation.reason !== 'live_local_owner' || operation.owner?.pid !== Number(ownerPid)) {
                fail('the extraction worker has no active evidence run owner');
            }
            return mode === 'apply'
                ? defaultExtract(root, {}, { evidenceMode: rawEvidenceMode })
                : loadExistingExtraction(root);
        }, LOCK_OPTIONS);
        result = { extraction };
    } catch (error) {
        result = { error: { message: error.message, code: error.code } };
    }
    process.send(result, () => process.disconnect());
}
function assertNoUnfinishedExtractionWorkers(runRoot) {
    for (const name of fs.readdirSync(runRoot).filter(name => /^\.extractor-[a-f0-9]{64}\.lock$/.test(name))) {
        const lock = inspectFileLockState(path.join(runRoot, name.slice(0, -5)), LOCK_OPTIONS);
        if (!lock.exists) continue;
        if (!lock.reclaimable || !lock.owner) fail('previous extraction worker has not safely stopped');
        // A killed worker can leave a Python descendant in its detached group.
        // Preserve the per-item directory until that group can no longer write.
        try { process.kill(-lock.owner.pid, 0); }
        catch (error) {
            if (error.code === 'ESRCH') continue;
            if (error.code !== 'EPERM') throw error;
        }
        fail('previous extraction worker still has a live process group');
    }
}
function evidenceReceipt({ state, replay, snapshot, extraction, evidence }) {
    const body = { ...headerForState(state, 'conference-filter-evidence-receipt', 'exact-abstract-slice'), runId: state.binding.runId,
        paperId: extraction.paperId, sourceIdentity: extraction.sourceIdentity,
        discovery: { catalogSha256: snapshot.catalogSha256, reportSha256: snapshot.reportSha256,
            metadataSnapshotSha256: replay.metadataSnapshotSha256, metadataIndex: replay.metadataIndex,
            metadataRecordSha256: replay.metadataRecordSha256, pdfSha256: extraction.pdf.sha256 },
        extraction: { receiptFile: extraction.receipt.file, receiptFileSha256: extraction.receipt.fileSha256,
            receiptSha256: extraction.receipt.receiptSha256, verificationSha256: extraction.verification.verificationSha256,
            textFile: extraction.text?.file || null, textSha256: extraction.text?.sha256 || null,
            artifactsFile: extraction.artifacts?.file || null, artifactsSha256: extraction.artifacts?.sha256 || null },
        locator: clone(state.locator), evidence };
    return { ...body, receiptSha256: stableHash(body) };
}
function validateEvidenceReceipt(value, expected) {
    const header = recordHeaderFor(value, 'conference-filter-evidence-receipt');
    exact(value, [...Object.keys(header), 'runId', 'paperId', 'sourceIdentity', 'discovery', 'extraction', 'locator', 'evidence', 'receiptSha256'], 'evidence receipt');
    if (value.runId !== expected.runId
        || value.paperId !== expected.paperId || value.sourceIdentity !== expected.sourceIdentity) fail('evidence receipt identity mismatch');
    exact(value.discovery, ['catalogSha256', 'reportSha256', 'metadataSnapshotSha256', 'metadataIndex', 'metadataRecordSha256', 'pdfSha256'], 'receipt discovery');
    exact(value.extraction, ['receiptFile', 'receiptFileSha256', 'receiptSha256', 'verificationSha256',
        'textFile', 'textSha256', 'artifactsFile', 'artifactsSha256'], 'receipt extraction');
    if (!expected.locator) fail('receipt validation requires the run locator binding');
    exact(value.locator, Object.keys(expected.locator), 'receipt locator');
    exact(value.evidence, ['status', 'reason', 'text', 'page', 'textStart', 'textEnd', 'sha256'], 'receipt evidence');
    for (const field of ['catalogSha256', 'reportSha256', 'metadataSnapshotSha256', 'metadataRecordSha256', 'pdfSha256']) {
        assertSha(value.discovery[field], `receipt discovery.${field}`);
    }
    if (!Number.isSafeInteger(value.discovery.metadataIndex) || value.discovery.metadataIndex < 0) fail('receipt metadata index invalid');
    for (const field of ['receiptFileSha256', 'receiptSha256', 'verificationSha256']) {
        assertSha(value.extraction[field], `receipt extraction.${field}`);
    }
    if (value.extraction.receiptFile !== 'extraction-receipt.json') {
        fail('receipt extraction filenames drifted from the pinned projection');
    }
    if (stableHash(value.locator) !== stableHash(expected.locator)) fail('receipt locator drifted');
    if (!EVIDENCE_STATUSES.has(value.evidence?.status)) fail('evidence receipt status invalid');
    text(value.evidence.reason, 'evidence reason');
    if (value.evidence.status === 'extraction-blocked') {
        if (value.extraction.textFile !== null || value.extraction.textSha256 !== null
            || value.extraction.artifactsFile !== null || value.extraction.artifactsSha256 !== null) {
            fail('blocked extraction receipt cannot expose staging-ready derived artifacts');
        }
    } else {
        if (value.extraction.textFile !== 'text.txt' || value.extraction.artifactsFile !== 'artifacts.json') {
            fail('ready extraction filenames drifted from the pinned projection');
        }
        assertSha(value.extraction.textSha256, 'receipt extraction.textSha256');
        assertSha(value.extraction.artifactsSha256, 'receipt extraction.artifactsSha256');
    }
    if (value.evidence.status === 'ready') {
        // pypdf 可能保留内嵌的 C0 字形码。它们仍是参与哈希的原始字节，JSON 会给它们
        // 转义；只有可信的抽取器证据可以带上它们，理由和身份字段不行。
        text(value.evidence.text, 'evidence text', { maximum: ABSTRACT_MAX_CHARS, allowExtractorControls: true });
        assertSha(value.evidence.sha256, 'evidence SHA');
        if (![value.evidence.page, value.evidence.textStart, value.evidence.textEnd].every(Number.isSafeInteger)
            || value.evidence.page < 1 || value.evidence.textStart < 0 || value.evidence.textEnd <= value.evidence.textStart) fail('evidence offsets invalid');
    } else if (value.evidence.text !== null || value.evidence.page !== null || value.evidence.textStart !== null
        || value.evidence.textEnd !== null || value.evidence.sha256 !== null) fail('unavailable evidence contains a slice');
    const body = clone(value); delete body.receiptSha256;
    if (assertSha(value.receiptSha256, 'evidence receipt SHA') !== stableHash(body)) fail('evidence receipt self-SHA drifted');
    return clone(value);
}
function itemRootFor(runRoot, itemName, create = false) {
    const items = path.join(runRoot, 'items');
    if (create && !fs.existsSync(items)) fs.mkdirSync(items, { mode: 0o700 });
    const root = path.join(items, itemName);
    if (create && !fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
    return safeDirectory(root);
}
function validateStagedInputs({ itemRoot, state, member, snapshot, replay, loaded = null }) {
    const candidate = replay.match.candidates[0];
    const hasPreloaded = loaded && loaded.itemRoot === itemRoot
        && loaded.requestLoaded && loaded.projectionLoaded && loaded.pdfLoaded;
    const requestLoaded = hasPreloaded
        ? loaded.requestLoaded
        : readJson(direct(itemRoot, 'request.json'), 'staged extraction request');
    const projectionLoaded = hasPreloaded
        ? loaded.projectionLoaded
        : readJson(direct(itemRoot, 'metadata.json'), 'staged metadata projection');
    const pdfLoaded = hasPreloaded
        ? loaded.pdfLoaded
        : readRegular(direct(itemRoot, 'paper.pdf'), 256 * 1024 * 1024, 'staged PDF');
    const request = requestLoaded.value;
    if (request?.paperId !== member.paperId || request?.sourceIdentity !== member.sourceIdentity
        || request?.source?.metadata?.file !== 'metadata.json' || request?.source?.pdf?.file !== 'paper.pdf'
        || request?.outputs?.textFile !== 'text.txt' || request?.outputs?.artifactsFile !== 'artifacts.json'
        || request?.outputs?.receiptFile !== 'extraction-receipt.json'
        || projectionLoaded.sha256 !== request?.source?.metadata?.sha256
        || pdfLoaded.sha256 !== request?.source?.pdf?.sha256
        || stableHash(request?.source?.metadata?.discoveryBinding) !== stableHash({
            catalogSha256: snapshot.catalogSha256, metadataSnapshotSha256: replay.metadataSnapshotSha256,
            metadataIndex: replay.metadataIndex, metadataRecordSha256: replay.metadataRecordSha256 })
        || stableHash(request?.options) !== stableHash({ ...extractionApi.OPTIONS,
            ...(!codec.isCurrentHeader(state, 'conference-filter-evidence-run')
                ? { normalization: codec.historicalContract('conference-pdf-text-normalization', 'unicode-nfc-lf-rstrip') } : {}) })
        || stableHash(projectionLoaded.value) !== stableHash(buildSourceMetadataRecord(replay, snapshot, state))
        || pdfLoaded.sha256 !== candidate.sha256) {
        fail('staged extraction request/projection does not bind the discovery member');
    }
    return { requestLoaded, projectionLoaded, pdfLoaded };
}
function processMember({ runRoot, state, member, snapshot, discoveryHandle, replay: suppliedReplay = null,
    extract = defaultExtract, loadExtraction = loadExistingExtraction, now }) {
    const replay = suppliedReplay || discoveryApi.replayDiscoveryMember(discoveryHandle, member.sourceIdentity);
    if (replay.sourceIdentity !== member.sourceIdentity) fail('supplied discovery replay belongs to another evidence member');
    if (replay.match.kind !== 'exact' || replay.match.candidates.length !== 1) fail(`member PDF is not one exact discovery match: ${member.paperId}`);
    const itemRoot = itemRootFor(runRoot, member.itemName, true);
    const finish = extraction => finishMember({ itemRoot, state, member, snapshot, replay, extraction });
    const finishExtraction = extraction => typeof extraction?.then === 'function'
        ? extraction.then(finish) : finish(extraction);
    if (fs.readdirSync(itemRoot).length) {
        const receiptFile = direct(itemRoot, 'evidence-receipt.json');
        if (fs.existsSync(receiptFile)) {
            const loaded = readJson(receiptFile, 'recoverable evidence receipt');
            const receipt = validateEvidenceReceipt(loaded.value, { runId: state.binding.runId,
                paperId: member.paperId, sourceIdentity: member.sourceIdentity, locator: state.locator });
            const recovered = { ...member, status: receipt.evidence.status, receiptFileSha256: loaded.sha256,
                receiptSha256: receipt.receiptSha256, evidenceSha256: receipt.evidence.sha256 };
            verifyCompletedMember({ runRoot, state, member: recovered, snapshot, discoveryHandle, replay });
            return { status: recovered.status, receiptFileSha256: recovered.receiptFileSha256,
                receiptSha256: recovered.receiptSha256, evidenceSha256: recovered.evidenceSha256 };
        }
        const names = fs.readdirSync(itemRoot).sort();
        const prefix = ['metadata.json', 'paper.pdf', 'request.json'];
        const blocked = ['extraction-receipt.json', ...prefix].sort();
        const ready = ['artifacts.json', 'extraction-receipt.json', ...prefix, 'text.txt'].sort();
        if (stableHash(names) === stableHash(prefix)) {
            const staged = validateStagedInputs({ itemRoot, state, member, snapshot, replay });
            return finishExtraction(extract(itemRoot, { request: staged.requestLoaded.value, replay, snapshot }));
        }
        if (stableHash(names) !== stableHash(blocked) && stableHash(names) !== stableHash(ready)) {
            fail(`partial item requires operator review: ${member.paperId}`);
        }
        return finishExtraction(loadExtraction(itemRoot));
    }
    const projection = buildSourceMetadataRecord(replay, snapshot, state); const projectionBytes = jsonBytes(projection);
    writeExclusive(direct(itemRoot, 'metadata.json'), projectionBytes);
    const candidate = replay.match.candidates[0];
    const pdfRoot = path.resolve(snapshot.candidateManifest.pdfRoot);
    const sourcePdf = path.resolve(pdfRoot, ...candidate.path.split('/'));
    if (!sourcePdf.startsWith(`${pdfRoot}${path.sep}`)) fail('discovery PDF path escaped its root');
    const copied = copyPdf(sourcePdf, direct(itemRoot, 'paper.pdf'), candidate.sha256);
    const copiedAt = timestamp(now);
    const request = extractionRequestFor({ paperId: member.paperId, replay, snapshot,
        projectionSha256: sha256(projectionBytes), pdfSha256: copied.sha256, copiedAt, state });
    writeExclusive(direct(itemRoot, 'request.json'), jsonBytes(request));
    return finishExtraction(extract(itemRoot, { request, replay, snapshot }));
}
function finishMember({ itemRoot, state, member, snapshot, replay, extraction }) {
    const candidate = replay.match.candidates[0];
    const preloaded = extraction && extraction[LOADED_EXTRACTION_FILES]?.itemRoot === itemRoot
        ? extraction[LOADED_EXTRACTION_FILES]
        : null;
    const { requestLoaded, projectionLoaded, pdfLoaded } = validateStagedInputs({
        itemRoot, state, member, snapshot, replay, loaded: preloaded });
    if (extraction.paperId !== member.paperId || extraction.sourceIdentity !== member.sourceIdentity
        || extraction.pdf.sha256 !== candidate.sha256 || pdfLoaded.sha256 !== candidate.sha256) {
        fail('extraction snapshot does not bind staged discovery member');
    }
    if (extraction.status === 'blocked'
        && (extraction.verification.requestSha256 !== requestLoaded.sha256
            || extraction.verification.metadataSha256 !== projectionLoaded.sha256)) {
        fail('blocked extraction verification does not bind staged request/metadata');
    }
    let evidence;
    if (extraction.status === 'blocked') {
        evidence = unavailable('extraction-blocked', `pinned extractor blocked: ${extraction.blockedReason.code}`);
    } else {
        const canReuseDerived = preloaded
            && preloaded.textFile === extraction.text.file
            && preloaded.artifactsFile === extraction.artifacts.file
            && preloaded.textLoaded && preloaded.artifactLoaded;
        const textLoaded = canReuseDerived
            ? preloaded.textLoaded
            : readRegular(direct(itemRoot, extraction.text.file), 64 * 1024 * 1024, 'extracted text');
        const artifactLoaded = canReuseDerived
            ? preloaded.artifactLoaded
            : readJson(direct(itemRoot, extraction.artifacts.file), 'extraction artifact');
        if (textLoaded.sha256 !== extraction.text.sha256 || artifactLoaded.sha256 !== extraction.artifacts.sha256) {
            fail('extracted bytes drifted from extraction snapshot');
        }
        evidence = locateAbstract(textLoaded.bytes, artifactLoaded.value,
            state.locator.profile || DEFAULT_LOCATOR_PROFILE);
    }
    const receipt = evidenceReceipt({ state, replay, snapshot, extraction, evidence });
    validateEvidenceReceipt(receipt, { runId: state.binding.runId,
        paperId: member.paperId, sourceIdentity: member.sourceIdentity, locator: state.locator });
    const receiptBytes = jsonBytes(receipt);
    writeExclusive(direct(itemRoot, 'evidence-receipt.json'), receiptBytes);
    return { status: evidence.status, receiptFileSha256: sha256(receiptBytes),
        receiptSha256: receipt.receiptSha256, evidenceSha256: evidence.sha256 };
}
function verifyCompletedMemberLocal({ runRoot, state, member, snapshot, discoveryHandle, replay: suppliedReplay = null,
    needEvidenceMode = false }) {
    const itemRoot = itemRootFor(runRoot, member.itemName); const loaded = readJson(direct(itemRoot, 'evidence-receipt.json'), 'evidence receipt');
    const receipt = validateEvidenceReceipt(loaded.value, { runId: state.binding.runId,
        paperId: member.paperId, sourceIdentity: member.sourceIdentity, locator: state.locator });
    if (loaded.sha256 !== member.receiptFileSha256 || receipt.receiptSha256 !== member.receiptSha256
        || receipt.evidence.sha256 !== member.evidenceSha256 || receipt.evidence.status !== member.status) fail('checkpoint differs from evidence receipt');
    const extractionReceiptLoaded = readRegular(direct(itemRoot, receipt.extraction.receiptFile), 64 * 1024 * 1024, 'checkpoint extraction receipt');
    const replay = suppliedReplay || discoveryApi.replayDiscoveryMember(discoveryHandle, member.sourceIdentity);
    if (replay.sourceIdentity !== member.sourceIdentity) fail('supplied discovery replay belongs to another evidence member');
    const requestLoaded = readJson(direct(itemRoot, 'request.json'), 'checkpoint extraction request');
    const projectionLoaded = readJson(direct(itemRoot, 'metadata.json'), 'checkpoint metadata projection');
    const pdfLoaded = readRegular(direct(itemRoot, 'paper.pdf'), 256 * 1024 * 1024, 'checkpoint PDF');
    if (replay.match.kind !== 'exact' || replay.match.candidates.length !== 1) fail('checkpoint lost its exact PDF match');
    if (extractionReceiptLoaded.sha256 !== receipt.extraction.receiptFileSha256
        || projectionLoaded.sha256 !== requestLoaded.value?.source?.metadata?.sha256
        || pdfLoaded.sha256 !== requestLoaded.value?.source?.pdf?.sha256
        || pdfLoaded.sha256 !== receipt.discovery.pdfSha256
        || pdfLoaded.sha256 !== replay.match.candidates[0].sha256
        || stableHash(projectionLoaded.value) !== stableHash(buildSourceMetadataRecord(replay, snapshot, state))
        || replay.metadataSnapshotSha256 !== receipt.discovery.metadataSnapshotSha256
        || replay.metadataIndex !== receipt.discovery.metadataIndex
        || replay.metadataRecordSha256 !== receipt.discovery.metadataRecordSha256
        || snapshot.catalogSha256 !== receipt.discovery.catalogSha256
        || snapshot.reportSha256 !== receipt.discovery.reportSha256) fail('checkpoint source/discovery binding drifted');
    const blocked = receipt.evidence.status === 'extraction-blocked';
    if (!blocked) {
        const textLoaded = readRegular(direct(itemRoot, receipt.extraction.textFile), 64 * 1024 * 1024, 'checkpoint text');
        const artifactLoaded = readJson(direct(itemRoot, receipt.extraction.artifactsFile), 'checkpoint artifact');
        if (textLoaded.sha256 !== receipt.extraction.textSha256 || artifactLoaded.sha256 !== receipt.extraction.artifactsSha256) {
            fail('checkpoint extraction bytes were tampered');
        }
        if (stableHash(locateAbstract(textLoaded.bytes, artifactLoaded.value,
            state.locator.profile || DEFAULT_LOCATOR_PROFILE)) !== stableHash(receipt.evidence)) {
            fail('checkpoint abstract locator result does not replay');
        }
        if (receipt.evidence.status === 'ready') {
            const exactBytes = textLoaded.bytes.subarray(receipt.evidence.textStart, receipt.evidence.textEnd);
            if (sha256(exactBytes) !== receipt.evidence.sha256 || exactBytes.toString('utf8') !== receipt.evidence.text) fail('checkpoint abstract slice does not replay');
        }
    }
    const evidenceMode = (blocked || needEvidenceMode)
        ? (isTextOnlyExtractionBundle(itemRoot) ? 'text-only' : 'full')
        : null;
    return { receipt, itemRoot, pdfSha256: pdfLoaded.sha256, blocked, evidenceMode };
}
function verifyBlockedResult({ itemRoot, member, pdfSha256, receipt, verifyResult }) {
    const blocked = blockedSnapshot(itemRoot, verifyResult);
    if (blocked.paperId !== member.paperId || blocked.sourceIdentity !== member.sourceIdentity
        || blocked.pdf.sha256 !== pdfSha256
        || blocked.receipt.fileSha256 !== receipt.extraction.receiptFileSha256
        || blocked.receipt.receiptSha256 !== receipt.extraction.receiptSha256
        || blocked.verification.verificationSha256 !== receipt.extraction.verificationSha256
        || stableHash(unavailable('extraction-blocked', `pinned extractor blocked: ${blocked.blockedReason.code}`))
            !== stableHash(receipt.evidence)) fail('blocked extraction checkpoint does not replay');
}
function verifyDeepReadyResult({ itemRoot, evidenceMode, verifyResult }) {
    if (verifyResult.status === 'verified-blocked') {
        fail('completed extraction checkpoint replayed as blocked');
    }
    if (evidenceMode === 'text-only') {
        return loadTextOnlyExtraction(itemRoot, { replay: false, verification: verifyResult });
    }
    return resolveVerifiedFullExtraction(itemRoot, verifyResult);
}
function verifyCompletedMember({ runRoot, state, member, snapshot, discoveryHandle, replay: suppliedReplay = null,
    deep = false, extractLoader }) {
    const local = verifyCompletedMemberLocal({
        runRoot, state, member, snapshot, discoveryHandle, replay: suppliedReplay,
        needEvidenceMode: deep && !extractLoader
    });
    if (local.blocked) {
        const verifyResult = local.evidenceMode === 'text-only'
            ? runTextOnlyExtractorHelper(local.itemRoot, 'verify')
            : runExtractorHelper(local.itemRoot, 'verify');
        verifyBlockedResult({
            itemRoot: local.itemRoot,
            member,
            pdfSha256: local.pdfSha256,
            receipt: local.receipt,
            verifyResult
        });
        return local.receipt;
    }
    if (deep) {
        const defaultDeepLoader = root => (local.evidenceMode === 'text-only'
            ? loadTextOnlyExtraction(root, { replay: true })
            : extractionApi.extractionHandleSnapshot(extractionApi.loadExtractionHandle(root, 'extraction-receipt.json')));
        (extractLoader || defaultDeepLoader)(local.itemRoot);
    }
    return local.receipt;
}
function summary(state) {
    const counts = { total: state.members.length, pending: 0, ready: 0, missing: 0, ambiguous: 0, 'too-short': 0, 'extraction-blocked': 0 };
    for (const member of state.members) counts[member.status] += 1;
    return { runId: state.binding.runId, conference: clone(state.binding.conference), counts, stateSha256: state.stateSha256 };
}
function finalizedFor(state) {
    if (state.members.some(member => member.status === 'pending')) return null;
    const members = state.members.map(member => ({ paperId: member.paperId, sourceIdentity: member.sourceIdentity,
        status: member.status, receiptPath: `items/${member.itemName}/evidence-receipt.json`,
        receiptFileSha256: member.receiptFileSha256, receiptSha256: member.receiptSha256,
        evidenceSha256: member.evidenceSha256 }));
    const body = { ...headerForState(state, 'conference-filter-evidence-catalog', 'complete-member-evidence'), binding: clone(state.binding),
        locator: clone(state.locator), stateSha256: state.stateSha256, members,
        memberSetSha256: stableHash(members.map(member => member.paperId)) };
    const catalog = { ...body, catalogSha256: stableHash(body) };
    const counts = summary(state).counts;
    const reportBody = { ...headerForState(state, 'conference-filter-evidence-report', 'complete-evidence-counts'), runId: state.binding.runId,
        conference: clone(state.binding.conference), catalogSha256: catalog.catalogSha256, counts };
    const report = { ...reportBody, reportSha256: stableHash(reportBody) };
    return { catalog, report };
}
function finalize(runRoot, state, { write = true } = {}) {
    const finalized = finalizedFor(state);
    if (!finalized) return null;
    const { catalog, report } = finalized;
    for (const [name, value] of [['evidence-catalog.json', catalog], ['evidence-report.json', report]]) {
        const filename = direct(runRoot, name); const bytes = jsonBytes(value);
        if (fs.existsSync(filename)) {
            if (readRegular(filename, 64 * 1024 * 1024, name).sha256 !== sha256(bytes)) fail(`${name} drifted after completion`);
        } else if (write) writeExclusive(filename, bytes);
        else fail(`${name} is missing from the completed run`);
    }
    return { catalog, report };
}
function evidenceRunPlan({ runId, discoveryHandle, apply = false, limit = 1,
    all = false, expectedTotal = null, now } = {}) {
    assertRunId(runId);
    if (all) {
        if (!apply) fail('all mode requires apply');
        if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 1) fail('all mode requires a positive expectedTotal');
    } else {
        if (expectedTotal !== null) fail('expectedTotal is only valid in all mode');
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail('limit must be an integer from 1 to 500');
    }
    const snapshot = discoverySnapshot(discoveryHandle);
    if (all && expectedTotal !== snapshot.candidateManifest.members.length) {
        fail(`expectedTotal ${expectedTotal} does not equal authenticated discovery total ${snapshot.candidateManifest.members.length}`);
    }
    return { snapshot, processLimit: all ? expectedTotal : limit, now };
}
function evidenceRunRoot(evidenceRunsRoot, runId) {
    const root = safeDirectory(evidenceRunsRoot, { create: true });
    const runRoot = path.join(root, runId);
    if (!fs.existsSync(runRoot)) {
        try { fs.mkdirSync(runRoot, { mode: 0o700 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return safeDirectory(runRoot);
}
function openEvidenceRun(runRoot, { snapshot, now }, runId) {
    assertNoUnfinishedExtractionWorkers(runRoot);
    const stateFile = direct(runRoot, 'state.json');
    const state = fs.existsSync(stateFile)
        ? normalizeState(readJson(stateFile, 'run state').value, snapshot, runId)
        : initialState(snapshot, runId, now);
    if (!fs.existsSync(stateFile)) writeExclusive(stateFile, jsonBytes(state));
    return { state, stateFile };
}
function createStateFlusher({ state: initial, stateFile, now, concurrency = 1, intervalMs = STATE_FLUSH_INTERVAL_MS }) {
    let current = initial;
    let dirtyCount = 0;
    let lastFlushAt = Date.now();
    const flushEvery = Math.max(8, Number(concurrency) || 1);
    function flush() {
        if (!dirtyCount) return current;
        current = updateState(current, now);
        atomicState(stateFile, current);
        dirtyCount = 0;
        lastFlushAt = Date.now();
        return current;
    }
    function record(memberIndex, result) {
        Object.assign(current.members[memberIndex], result);
        dirtyCount += 1;
        if (dirtyCount >= flushEvery || (Date.now() - lastFlushAt) >= intervalMs) {
            flush();
        }
        return current;
    }
    return { getState: () => current, record, flush };
}
function evidenceRunResult(runRoot, state, processed) {
    const completed = finalize(runRoot, state);
    return { status: completed ? 'complete' : 'pending', ...summary(state), processed };
}
function stagePendingMemberInputs({ runRoot, state, member, snapshot, discoveryHandle, replay: suppliedReplay = null, now }) {
    const replay = suppliedReplay || discoveryApi.replayDiscoveryMember(discoveryHandle, member.sourceIdentity);
    if (replay.sourceIdentity !== member.sourceIdentity) fail('supplied discovery replay belongs to another evidence member');
    if (replay.match.kind !== 'exact' || replay.match.candidates.length !== 1) fail(`member PDF is not one exact discovery match: ${member.paperId}`);
    const itemRoot = itemRootFor(runRoot, member.itemName, true);
    if (fs.readdirSync(itemRoot).length) {
        const receiptFile = direct(itemRoot, 'evidence-receipt.json');
        if (fs.existsSync(receiptFile)) {
            const loaded = readJson(receiptFile, 'recoverable evidence receipt');
            const receipt = validateEvidenceReceipt(loaded.value, { runId: state.binding.runId,
                paperId: member.paperId, sourceIdentity: member.sourceIdentity, locator: state.locator });
            const recovered = { ...member, status: receipt.evidence.status, receiptFileSha256: loaded.sha256,
                receiptSha256: receipt.receiptSha256, evidenceSha256: receipt.evidence.sha256 };
            verifyCompletedMember({ runRoot, state, member: recovered, snapshot, discoveryHandle, replay });
            return {
                action: 'recovered',
                result: { status: recovered.status, receiptFileSha256: recovered.receiptFileSha256,
                    receiptSha256: recovered.receiptSha256, evidenceSha256: recovered.evidenceSha256 }
            };
        }
        const names = fs.readdirSync(itemRoot).sort();
        const prefix = ['metadata.json', 'paper.pdf', 'request.json'];
        const blocked = ['extraction-receipt.json', ...prefix].sort();
        const ready = ['artifacts.json', 'extraction-receipt.json', ...prefix, 'text.txt'].sort();
        if (stableHash(names) === stableHash(prefix)) {
            validateStagedInputs({ itemRoot, state, member, snapshot, replay });
            return { action: 'apply', itemRoot, replay };
        }
        if (stableHash(names) !== stableHash(blocked) && stableHash(names) !== stableHash(ready)) {
            fail(`partial item requires operator review: ${member.paperId}`);
        }
        return { action: 'verify', itemRoot, replay };
    }
    const projection = buildSourceMetadataRecord(replay, snapshot, state);
    const projectionBytes = jsonBytes(projection);
    writeExclusive(direct(itemRoot, 'metadata.json'), projectionBytes);
    const candidate = replay.match.candidates[0];
    const pdfRoot = path.resolve(snapshot.candidateManifest.pdfRoot);
    const sourcePdf = path.resolve(pdfRoot, ...candidate.path.split('/'));
    if (!sourcePdf.startsWith(`${pdfRoot}${path.sep}`)) fail('discovery PDF path escaped its root');
    const copied = copyPdf(sourcePdf, direct(itemRoot, 'paper.pdf'), candidate.sha256);
    const copiedAt = timestamp(now);
    const request = extractionRequestFor({ paperId: member.paperId, replay, snapshot,
        projectionSha256: sha256(projectionBytes), pdfSha256: copied.sha256, copiedAt, state });
    writeExclusive(direct(itemRoot, 'request.json'), jsonBytes(request));
    return { action: 'apply', itemRoot, replay };
}
function prepareEvidence(options = {}) {
    const { apply, evidenceRunsRoot, runId, discoveryHandle, extract, evidenceMode } = options;
    const resolvedEvidenceMode = normalizeEvidenceMode(evidenceMode);
    const plan = evidenceRunPlan(options);
    const { snapshot, processLimit, now } = plan;
    if (!apply) {
        const state = initialState(snapshot, runId, now);
        return { status: 'dry-run', ...summary(state), processed: 0 };
    }
    const runRoot = evidenceRunRoot(evidenceRunsRoot, runId);
    const activeExtract = extract || ((itemRoot, context) => defaultExtract(itemRoot, context, { evidenceMode: resolvedEvidenceMode }));
    return withFileLockSync(path.join(runRoot, '.operation'), () => {
        const { state: initial, stateFile } = openEvidenceRun(runRoot, plan, runId);
        const flusher = createStateFlusher({ state: initial, stateFile, now, concurrency: 1 });
        const replays = new Map(discoveryApi.replayDiscoveryMembers(discoveryHandle)
            .map(replay => [replay.sourceIdentity, replay]));
        for (const member of flusher.getState().members.filter(item => item.status !== 'pending')) {
            const replay = replays.get(member.sourceIdentity);
            if (!replay) fail(`completed evidence member is absent from authenticated discovery: ${member.paperId}`);
            verifyCompletedMember({ runRoot, state: flusher.getState(), member, snapshot, discoveryHandle, replay });
        }
        const pendingIndices = flusher.getState().members
            .flatMap((item, idx) => item.status === 'pending' ? [idx] : [])
            .slice(0, processLimit);
        let processed = 0;
        try {
            if (!extract && pendingIndices.length >= 2) {
                for (let start = 0; start < pendingIndices.length; start += EVIDENCE_SYNC_BATCH_SIZE) {
                    const chunkIndices = pendingIndices.slice(start, start + EVIDENCE_SYNC_BATCH_SIZE);
                    const stagedItems = [];
                    const jobs = [];
                    for (const idx of chunkIndices) {
                        const state = flusher.getState();
                        const member = state.members[idx];
                        const replay = replays.get(member.sourceIdentity);
                        if (!replay) fail(`pending evidence member is absent from authenticated discovery: ${member.paperId}`);
                        const prep = stagePendingMemberInputs({ runRoot, state, member, snapshot, discoveryHandle, replay, now });
                        if (prep.action === 'recovered') {
                            flusher.record(idx, prep.result);
                            processed += 1;
                        } else {
                            const jobEvidenceMode = prep.action === 'verify'
                                ? (isTextOnlyExtractionBundle(prep.itemRoot) ? 'text-only' : 'full')
                                : resolvedEvidenceMode;
                            stagedItems.push({ idx, prep, jobEvidenceMode, jobIndex: jobs.length });
                            jobs.push({ itemRoot: prep.itemRoot, mode: prep.action, evidenceMode: jobEvidenceMode });
                        }
                    }
                    if (!jobs.length) continue;
                    const responses = runBatchExtractorHelperSync(jobs);
                    for (const item of stagedItems) {
                        const response = responses[item.jobIndex];
                        if (!response.ok) {
                            fail(`pinned batched extractor failed: ${response.error || 'unknown error'}`);
                        }
                        const extraction = item.jobEvidenceMode === 'text-only'
                            ? (response.result.status === 'verified-blocked'
                                ? blockedSnapshot(item.prep.itemRoot, response.result)
                                : loadTextOnlyExtraction(item.prep.itemRoot, { replay: false, verification: response.result }))
                            : resolveVerifiedFullExtraction(item.prep.itemRoot, response.result);
                        const state = flusher.getState();
                        const finished = finishMember({
                            itemRoot: item.prep.itemRoot,
                            state,
                            member: state.members[item.idx],
                            snapshot,
                            replay: item.prep.replay,
                            extraction
                        });
                        flusher.record(item.idx, finished);
                        processed += 1;
                    }
                }
            } else {
                while (processed < processLimit) {
                    const state = flusher.getState();
                    const memberIndex = state.members.findIndex(item => item.status === 'pending');
                    if (memberIndex === -1) break;
                    const member = state.members[memberIndex];
                    const replay = replays.get(member.sourceIdentity);
                    if (!replay) fail(`pending evidence member is absent from authenticated discovery: ${member.paperId}`);
                    const result = processMember({ runRoot, state, member, snapshot, discoveryHandle, replay, extract: activeExtract, now });
                    flusher.record(memberIndex, result);
                    processed += 1;
                }
            }
        } finally {
            flusher.flush();
        }
        return evidenceRunResult(runRoot, flusher.getState(), processed);
    }, LOCK_OPTIONS);
}
async function prepareEvidenceConcurrent(options = {}) {
    const { apply, evidenceRunsRoot, runId, discoveryHandle, concurrency, signal, evidenceMode, workerTimeoutMs } = options;
    const resolvedEvidenceMode = normalizeEvidenceMode(evidenceMode);
    if (!apply || !Number.isSafeInteger(concurrency) || concurrency < 2 || concurrency > MAX_CONCURRENCY) {
        fail(`concurrent evidence requires apply with concurrency 2..${MAX_CONCURRENCY}`);
    }
    signal?.throwIfAborted();
    const plan = evidenceRunPlan(options);
    const { snapshot, processLimit, now } = plan;
    const runRoot = evidenceRunRoot(evidenceRunsRoot, runId);
    const usePersistentPool = (!options.extract || !options.loadExtraction) && typeof spawn === 'function';
    const workerPool = usePersistentPool
        ? createEvidencePythonWorkerPool({
            size: concurrency,
            timeoutMs: workerTimeoutMs || EVIDENCE_WORKER_DEFAULT_TIMEOUT_MS
        })
        : null;
    const extract = options.extract || (workerPool
        ? (itemRoot => workerPool.extractItem(itemRoot, resolvedEvidenceMode))
        : (itemRoot => runExtractionWorker(itemRoot, 'apply', resolvedEvidenceMode)));
    const loadExtraction = options.loadExtraction || (workerPool
        ? (itemRoot => workerPool.verifyItem(itemRoot))
        : (itemRoot => runExtractionWorker(itemRoot, 'verify', resolvedEvidenceMode)));
    try {
        return await withFileLock(path.join(runRoot, '.operation'), async () => {
            const { state: initial, stateFile } = openEvidenceRun(runRoot, plan, runId);
            const flusher = createStateFlusher({ state: initial, stateFile, now, concurrency });
            const replays = new Map(discoveryApi.replayDiscoveryMembers(discoveryHandle)
                .map(replay => [replay.sourceIdentity, replay]));
            const completed = flusher.getState().members.filter(member => member.status !== 'pending');
            for (const [index, member] of completed.entries()) {
                if (index % 32 === 0) {
                    await new Promise(resolve => setImmediate(resolve));
                    signal?.throwIfAborted();
                }
                const replay = replays.get(member.sourceIdentity);
                if (!replay) fail(`completed evidence member is absent from authenticated discovery: ${member.paperId}`);
                verifyCompletedMember({ runRoot, state: flusher.getState(), member, snapshot, discoveryHandle, replay });
            }
            const pending = flusher.getState().members.flatMap((member, index) => member.status === 'pending' ? [index] : [])
                .slice(0, processLimit);
            let processed = 0;
            // 滑动窗口 worker 池：任一 PDF 抽取完成后立即拉取下一篇，避免固定批次栅栏的尾部空转。
            // Node 单线程事件循环保证 flusher.record 串行更新并按批落盘，finally 保证退出/异常前刷盘；
            // 首条失败立即停止派发新任务并等待在途收尾后抛出。
            let cursor = 0;
            let firstError = null;
            const workerCount = Math.min(Math.max(1, concurrency), pending.length);
            const runWorker = async () => {
                while (!firstError) {
                    if (signal?.aborted) {
                        firstError = signal.reason || Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
                        return;
                    }
                    const nextPos = cursor++;
                    if (nextPos >= pending.length) return;
                    const memberIndex = pending[nextPos];
                    try {
                        const state = flusher.getState();
                        const member = state.members[memberIndex];
                        const replay = replays.get(member.sourceIdentity);
                        if (!replay) fail(`pending evidence member is absent from authenticated discovery: ${member.paperId}`);
                        const value = await processMember({
                            runRoot, state, member,
                            snapshot, discoveryHandle, replay, extract, loadExtraction, now
                        });
                        flusher.record(memberIndex, value);
                        processed += 1;
                    } catch (error) {
                        if (!firstError) firstError = error;
                        return;
                    }
                }
            };
            try {
                await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
            } finally {
                flusher.flush();
            }
            if (firstError) throw firstError;
            const result = evidenceRunResult(runRoot, flusher.getState(), processed);
            signal?.throwIfAborted();
            return result;
        }, LOCK_OPTIONS);
    } finally {
        if (workerPool) await workerPool.close();
    }
}
function inspectEvidence({ evidenceRunsRoot, runId, discoveryHandle, deep = false, limit = null, extractLoader } = {}) {
    assertRunId(runId);
    const snapshot = discoverySnapshot(discoveryHandle); const root = safeDirectory(evidenceRunsRoot);
    const runRoot = safeDirectory(path.join(root, runId));
    const state = normalizeState(readJson(direct(runRoot, 'state.json'), 'run state').value, snapshot, runId);
    const discoveryReplays = new Map(discoveryApi.replayDiscoveryMembers(discoveryHandle)
        .map(replay => [replay.sourceIdentity, replay]));
    const completedMembers = state.members.filter(item => item.status !== 'pending');
    const targetMembers = limit !== null ? completedMembers.slice(0, Math.max(0, limit)) : completedMembers;
    const batchVerifyQueue = [];
    let verified = 0;
    for (const member of targetMembers) {
        const replay = discoveryReplays.get(member.sourceIdentity);
        if (!replay) fail(`completed evidence member is absent from authenticated discovery: ${member.paperId}`);
        if (!extractLoader) {
            const local = verifyCompletedMemberLocal({
                runRoot, state, member, snapshot, discoveryHandle, replay,
                needEvidenceMode: deep || member.status === 'extraction-blocked'
            });
            if (local.blocked || deep) {
                batchVerifyQueue.push({ member, local });
            }
            verified += 1;
        } else {
            verifyCompletedMember({ runRoot, state, member, snapshot, discoveryHandle, replay, deep, extractLoader });
            verified += 1;
        }
    }
    if (batchVerifyQueue.length) {
        for (let start = 0; start < batchVerifyQueue.length; start += EVIDENCE_DEEP_VERIFY_BATCH_SIZE) {
            const chunk = batchVerifyQueue.slice(start, start + EVIDENCE_DEEP_VERIFY_BATCH_SIZE);
            const jobs = chunk.map(entry => ({
                itemRoot: entry.local.itemRoot,
                mode: 'verify',
                evidenceMode: entry.local.evidenceMode
            }));
            const responses = runBatchExtractorHelperSync(jobs);
            for (let index = 0; index < chunk.length; index += 1) {
                const entry = chunk[index];
                const response = responses[index];
                if (!response.ok) {
                    fail(`pinned batched extractor failed: ${response.error || 'unknown error'}`);
                }
                if (entry.local.blocked) {
                    verifyBlockedResult({
                        itemRoot: entry.local.itemRoot,
                        member: entry.member,
                        pdfSha256: entry.local.pdfSha256,
                        receipt: entry.local.receipt,
                        verifyResult: response.result
                    });
                } else {
                    verifyDeepReadyResult({
                        itemRoot: entry.local.itemRoot,
                        evidenceMode: entry.local.evidenceMode,
                        verifyResult: response.result
                    });
                }
            }
        }
    }
    if (!state.members.some(member => member.status === 'pending')) finalize(runRoot, state, { write: false });
    return { status: state.members.some(member => member.status === 'pending') ? 'pending' : 'complete',
        ...summary(state), verified };
}

function loadEvidenceHandle({ evidenceRunsRoot, runId, discoveryHandle, deep = false, extractLoader } = {}) {
    const inspected = inspectEvidence({ evidenceRunsRoot, runId, discoveryHandle, deep, extractLoader });
    if (inspected.status !== 'complete') fail('only a complete evidence run can be authenticated');
    const snapshot = discoverySnapshot(discoveryHandle);
    const root = safeDirectory(evidenceRunsRoot); const runRoot = safeDirectory(path.join(root, runId));
    const state = normalizeState(readJson(direct(runRoot, 'state.json'), 'run state').value, snapshot, runId);
    const finalized = finalize(runRoot, state, { write: false });
    const handle = Object.freeze(Object.create(null));
    EVIDENCE_HANDLES.add(handle);
    EVIDENCE_HANDLE_DATA.set(handle, { root, runRoot, runId, discoveryHandle, discoverySnapshot: snapshot,
        stateSha256: state.stateSha256, catalogSha256: finalized.catalog.catalogSha256,
        reportSha256: finalized.report.reportSha256 });
    return handle;
}
function evidenceHandleSnapshot(handle, paperId = null) {
    if (!EVIDENCE_HANDLES.has(handle)) fail('authenticated evidence handle required');
    const data = EVIDENCE_HANDLE_DATA.get(handle);
    const currentDiscovery = discoverySnapshot(data.discoveryHandle);
    if (stableHash(currentDiscovery) !== stableHash(data.discoverySnapshot)) fail('authenticated discovery changed after evidence handle creation');
    const state = normalizeState(readJson(direct(data.runRoot, 'state.json'), 'run state').value,
        currentDiscovery, data.runId);
    if (state.stateSha256 !== data.stateSha256) fail('evidence state changed after handle creation');
    const finalized = finalize(data.runRoot, state, { write: false });
    if (finalized.catalog.catalogSha256 !== data.catalogSha256
        || finalized.report.reportSha256 !== data.reportSha256) fail('final evidence artifacts changed after handle creation');
    if (paperId === null) return clone(finalized);
    const member = state.members.find(item => item.paperId === paperId);
    if (!member) fail(`paper is not an evidence member: ${paperId}`);
    const receipt = verifyCompletedMember({ runRoot: data.runRoot, state, member, snapshot: currentDiscovery,
        discoveryHandle: data.discoveryHandle });
    return clone({ catalogSha256: finalized.catalog.catalogSha256,
        reportSha256: finalized.report.reportSha256, member, receipt });
}

// 批量筛选时，整批证据运行只核验一次。每份 receipt 和它封存的来源字节仍然会复算，
// 省掉的只是重复的状态、catalog 和元数据解析。
function evidenceHandleMemberSnapshots(handle) {
    if (!EVIDENCE_HANDLES.has(handle)) fail('authenticated evidence handle required');
    const data = EVIDENCE_HANDLE_DATA.get(handle);
    const currentDiscovery = discoverySnapshot(data.discoveryHandle);
    if (stableHash(currentDiscovery) !== stableHash(data.discoverySnapshot)) fail('authenticated discovery changed after evidence handle creation');
    const state = normalizeState(readJson(direct(data.runRoot, 'state.json'), 'run state').value,
        currentDiscovery, data.runId);
    if (state.stateSha256 !== data.stateSha256) fail('evidence state changed after handle creation');
    const finalized = finalize(data.runRoot, state, { write: false });
    if (finalized.catalog.catalogSha256 !== data.catalogSha256
        || finalized.report.reportSha256 !== data.reportSha256) fail('final evidence artifacts changed after handle creation');
    const discoveryReplays = new Map(discoveryApi.replayDiscoveryMembers(data.discoveryHandle)
        .map(replay => [replay.sourceIdentity, replay]));
    return state.members.map(member => {
        const replay = discoveryReplays.get(member.sourceIdentity);
        if (!replay) fail(`evidence member is absent from authenticated discovery: ${member.paperId}`);
        const receipt = verifyCompletedMember({ runRoot: data.runRoot, state, member,
            snapshot: currentDiscovery, discoveryHandle: data.discoveryHandle, replay });
        return clone({ catalogSha256: finalized.catalog.catalogSha256,
            reportSha256: finalized.report.reportSha256, member, receipt });
    });
}

if (require.main === module) extractionWorkerMain();

module.exports = { RUN_CONTRACT, PROJECTION_CONTRACT, RECEIPT_CONTRACT, CATALOG_CONTRACT,
    REPORT_CONTRACT, LOCATOR_CONTRACT, DEFAULT_LOCATOR_PROFILE, AAAI_LOCATOR_PROFILE, LOCATOR_RULES,
    AAAI_LOCATOR_RULES, LOCATOR_PROFILES, LOCATOR_IMPLEMENTATION_SHA256, ABSTRACT_MIN_CHARS,
    ABSTRACT_MAX_CHARS, MAX_CONCURRENCY, UUID_RE,
    TEXT_ONLY_ARTIFACT_CONTRACT, TEXT_ONLY_RECEIPT_CONTRACT, TEXT_ONLY_VERIFICATION_CONTRACT,
    TEXT_ONLY_EXTRACTOR_NAME, EVIDENCE_MODES, DEFAULT_EVIDENCE_MODE,
    copyFileCow, normalizeEvidenceMode, isTextOnlyExtractionBundle, loadTextOnlyExtraction,
    createEvidencePythonWorkerPool, runBatchExtractorHelperSync,
    stableHash, locateAbstract, initialState, normalizeState, buildSourceMetadataRecord,
    locatorProfileForConference, locatorBindingForConference,
    extractionRequestFor, prepareEvidence, prepareEvidenceConcurrent, inspectEvidence, loadEvidenceHandle, evidenceHandleSnapshot,
    evidenceHandleMemberSnapshots,
    summary, validateEvidenceReceipt };
