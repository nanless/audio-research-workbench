#!/usr/bin/env node
'use strict';

// 标准化会议独立来源审查清单绑定器（替代临时 bind/rebind-*-source-audit.py）。
//
// 读取目标会议流程的最新封存 generation.json（或显式 --generation-file）、
// state.json 与当前各论文已完成的分析/封存来源记录，按 --rules-file 或
// --findings-file（支持声明式规则清单与前序 source-audit-*.json 重绑）自动在
// 最新正文与发布页可见正文（剔除 YAML frontmatter、围栏代码、行内代码与非表格保护区）中
// 重定位仍然存在的缺陷：
//   - 已修复的缺陷自动剔除；全部修复时返回 remainingDefects: 0（status: 'clean'），不写空文件；
//   - 仍存在的缺陷按 UTF-8 字节偏移精确绑定 claims / excerpts 与全部 4 项来源/分析 SHA；
//   - 强制输出位于 <runtimeRoot>/conference-publications/<conferenceId>/<processId>/source-audit-<genSha>.json，
//     大小上限 65536 字节（与 publish-conference.py 一致）；
//   - 默认 --dry-run 只读核验；显式 --apply 先检查进程无活动锁且目标非悬空符号链接后再以 0600 原子落盘。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { relocatePathWithinRoot } = require('./lib/repo-rename-path.js');
const { inspectFileLockState } = require('./analysis-engine.js');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONFERENCE_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_AUDIT_MANIFEST_BYTES = 65536;
const AUDIT_BATCH_CONTRACT = 'conference-source-audit-batch-v1';
const DECLARATIVE_AUDIT_CONTRACT = 'conference-source-audit-declarative-v1';

const USAGE = [
    'conference-audit-bind — 按最新 generation.json 自动重定位并绑定会议来源审查清单（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:audit:bind -- \\',
    '    --conference <CONFERENCE_ID> --process-id <PROCESS_UUID> \\',
    '    (--rules-file <ABS_PATH> | --findings-file <ABS_PATH>) \\',
    '    [--generation-file <ABS_PATH>] [--runtime-root <ABS_PATH>] \\',
    '    [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - --rules-file / --findings-file 支持声明式规则数组/对象，或前序 source-audit-<oldSha>.json 重绑；',
    '  - 仅匹配发布页去除 YAML frontmatter 且不在围栏/行内代码中的可见正文；',
    '  - 若所有缺陷在最新 generation.json 中均已修复，返回 remainingDefects=0 且不写空清单；',
    '  - 默认 --dry-run 只读自检；显式 --apply 原子写入固定发布目录 source-audit-<generationSha256>.json（0600，<=65536B）。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议来源审查绑定被拒：${message}`), {
        code: 'CONFERENCE_AUDIT_BIND_REJECTED'
    });
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}

function stableHash(value) {
    return sha256(Buffer.from(JSON.stringify(canonical(value)), 'utf8'));
}

function assertProcessStopped(processDir) {
    const operationBase = path.join(processDir, '.operation');
    const lockPath = `${operationBase}.lock`;
    let lockStat = null;
    try {
        lockStat = fs.lstatSync(lockPath);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (lockStat) {
        fail(`会议进程存在活动操作锁，禁止写入来源审查清单：${lockPath}`);
    }
    const inspected = inspectFileLockState(operationBase);
    if (inspected?.exists) {
        fail(`会议进程操作锁尚未释放：${lockPath}`);
    }
}

function readRegularBytes(filename, label, limit = MAX_JSON_BYTES) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) {
        fail(`${label} 必须是绝对路径：${String(filename)}`);
    }
    let named;
    try { named = fs.lstatSync(filename); } catch { fail(`${label} 不存在：${filename}`); }
    if (named.isSymbolicLink() || !named.isFile() || named.nlink !== 1) {
        fail(`${label} 必须是单链接普通文件（非符号链接）：${filename}`);
    }
    if (named.size < 1 || named.size > limit) fail(`${label} 大小不合法：${filename}`);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== named.size
            || opened.ino !== named.ino || opened.dev !== named.dev) {
            fail(`${label} 在打开期间发生变化：${filename}`);
        }
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== opened.size) fail(`${label} 在读取期间发生变化：${filename}`);
        return { filename, bytes, sha256: sha256(bytes) };
    } finally {
        fs.closeSync(fd);
    }
}

function readRegularJson(filename, label, limit = MAX_JSON_BYTES) {
    const loaded = readRegularBytes(filename, label, limit);
    let value;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes));
    } catch {
        fail(`${label} 不是合法 UTF-8 JSON：${filename}`);
    }
    return { ...loaded, value };
}

function assertSelfHash(record, field, label) {
    const declared = record?.[field];
    if (!SHA_RE.test(declared || '')) fail(`${label} 缺少合法的 ${field}`);
    const body = structuredClone(record);
    delete body[field];
    if (stableHash(body) !== declared) fail(`${label} 的 ${field} 自校验失败`);
}

// 剔除发布页头部 YAML frontmatter，与 publish-conference.py parse_frontmatter_content 对齐。
function stripYamlFrontmatter(markdownText) {
    const text = String(markdownText || '');
    const match = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    return match ? text.slice(match[0].length) : text;
}

// 屏蔽围栏代码块与 HTML 注释，返回与原字符串等长的可见正文掩码副本。
function maskFencedAndCommentRegions(text) {
    const chars = Array.from(text);
    const maskRange = (start, end) => {
        for (let idx = start; idx < end && idx < chars.length; idx += 1) {
            if (chars[idx] !== '\n' && chars[idx] !== '\r') chars[idx] = ' ';
        }
    };
    // 围栏代码块（``` 或 ~~~）
    const lines = text.split(/(\r?\n)/);
    let offset = 0;
    let activeFence = null;
    for (let i = 0; i < lines.length; i += 2) {
        const line = lines[i];
        const eol = lines[i + 1] || '';
        const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
        if (!activeFence && fenceMatch) {
            activeFence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
            maskRange(offset, offset + line.length);
        } else if (activeFence) {
            maskRange(offset, offset + line.length);
            if (fenceMatch && fenceMatch[1][0] === activeFence.char && fenceMatch[1].length >= activeFence.len
                && line.slice(fenceMatch[0].length).trim() === '') {
                activeFence = null;
            }
        }
        offset += line.length + eol.length;
    }
    // HTML 注释 <!-- ... -->
    const afterFence = chars.join('');
    for (const match of afterFence.matchAll(/<!--[\s\S]*?-->/g)) {
        maskRange(match.index, match.index + match[0].length);
    }
    return chars.join('');
}

// 返回行内代码（`...` / ``...``）的字符偏移区间，与 publish_common.markdown_inline_code_ranges 对齐。
function inlineCodeRanges(text) {
    const ranges = [];
    let i = 0;
    while (i < text.length) {
        if (text[i] !== '`') { i += 1; continue; }
        let runEnd = i;
        while (runEnd < text.length && text[runEnd] === '`') runEnd += 1;
        const delim = text.slice(i, runEnd);
        let search = runEnd;
        let closed = -1;
        while (search < text.length) {
            const idx = text.indexOf(delim, search);
            if (idx === -1) break;
            const beforeOk = idx === 0 || text[idx - 1] !== '`';
            const afterOk = idx + delim.length >= text.length || text[idx + delim.length] !== '`';
            if (beforeOk && afterOk) {
                closed = idx + delim.length;
                break;
            }
            search = idx + 1;
        }
        if (closed > 0) {
            ranges.push([i, closed]);
            i = closed;
        } else {
            i = runEnd;
        }
    }
    return ranges;
}

function isTableClaim(claimText) {
    return /^\|[^\r\n]*\|/.test(String(claimText || '').trim());
}

// 检查 claim 是否在可见正文（非 frontmatter、非围栏代码、非 HTML 注释；非表格断言也不得落在行内代码中）中唯一可见。
function hasUniqueVisibleClaim(contentText, claimText, label) {
    if (!claimText.length) return false;
    const visible = maskFencedAndCommentRegions(contentText);
    const inlineRanges = isTableClaim(claimText) ? [] : inlineCodeRanges(visible);

    let visibleCount = 0;
    let pos = 0;
    while (pos <= visible.length - claimText.length) {
        const found = visible.indexOf(claimText, pos);
        if (found === -1) break;
        const end = found + claimText.length;
        const insideInlineCode = inlineRanges.some(([start, stop]) => start < end && stop > found);
        if (!insideInlineCode) visibleCount += 1;
        pos = found + 1;
    }

    if (visibleCount === 0) return false;
    if (visibleCount > 1) fail(`${label} 在可见正文中出现 ${visibleCount} 次，不唯一，无法安全绑定`);

    // 与 publish-conference.py _audit_visible_claims（content.count(claim) == 1）保持一致
    const rawCount = countStringOccurrences(contentText, claimText);
    if (rawCount > 1) fail(`${label} 在当前材料中出现 ${rawCount} 次，不唯一，无法安全绑定`);
    return true;
}

function countStringOccurrences(haystack, needle) {
    if (!needle.length) return 0;
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const found = haystack.indexOf(needle, pos);
        if (found === -1) break;
        count += 1;
        pos = found + 1;
    }
    return count;
}

function countOccurrences(haystack, needle) {
    if (!needle.length) return 0;
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
        const found = haystack.indexOf(needle, pos);
        if (found === -1) break;
        count += 1;
        pos = found + 1;
    }
    return count;
}

function locateUniqueSpan(haystack, needle, label) {
    const count = countOccurrences(haystack, needle);
    if (count === 0) return null;
    if (count > 1) fail(`${label} 在当前材料中出现 ${count} 次，不唯一，无法安全绑定`);
    const start = haystack.indexOf(needle);
    return {
        start,
        end: start + needle.length,
        sha256: sha256(needle)
    };
}

function extractPriorSpan(contentBuf, span, label) {
    if (!span || !Number.isInteger(span.start) || !Number.isInteger(span.end)
        || span.start < 0 || span.end <= span.start || span.end > contentBuf.length
        || !SHA_RE.test(span.sha256 || '')) {
        fail(`${label} 原始字节区间不合法`);
    }
    const quote = contentBuf.subarray(span.start, span.end);
    if (sha256(quote) !== span.sha256) {
        fail(`${label} 原始引文字节 SHA 无法重验`);
    }
    return quote;
}

function loadExecutionSourceContext(executionsDir, executionId, expectedAnalysisSha, expectedSourceTextSha) {
    if (!UUID_RE.test(executionId || '')) fail(`执行 ID 非法：${String(executionId)}`);
    const execDir = path.join(executionsDir, executionId);
    const run = readRegularJson(path.join(execDir, 'run.json'), `执行 run.json (${executionId})`).value;
    const analysisLoaded = readRegularJson(path.join(execDir, 'analysis.json'), `执行 analysis.json (${executionId})`);
    if (expectedAnalysisSha && analysisLoaded.sha256 !== expectedAnalysisSha) {
        fail(`执行 ${executionId} 的 analysis.json SHA 与绑定记录不符`);
    }
    const sourceLoaded = readRegularJson(path.join(execDir, 'source.json'), `执行 source.json (${executionId})`);
    if (run.sourceFileSha256 && sourceLoaded.sha256 !== run.sourceFileSha256) {
        fail(`执行 ${executionId} 的 source.json SHA 与 run.json 不符`);
    }
    const paper = analysisLoaded.value?.papers?.[0];
    if (!paper || typeof paper.apiReaderArticle !== 'string') {
        fail(`执行 ${executionId} 缺少 apiReaderArticle`);
    }
    const readerBuf = Buffer.from(paper.apiReaderArticle, 'utf8');
    if (paper.apiReaderArticleSha256 && sha256(readerBuf) !== paper.apiReaderArticleSha256) {
        fail(`执行 ${executionId} 的 apiReaderArticle 与 apiReaderArticleSha256 不一致`);
    }
    const text = sourceLoaded.value?.sourceDetails?.text;
    if (typeof text !== 'string') fail(`执行 ${executionId} 缺少封存正文 sourceDetails.text`);
    const textBuf = Buffer.from(text, 'utf8');
    if (expectedSourceTextSha && sha256(textBuf) !== expectedSourceTextSha) {
        fail(`执行 ${executionId} 的封存正文 SHA 与来源证明不符`);
    }
    return { readerBuf, readerText: paper.apiReaderArticle, textBuf, analysisSha256: analysisLoaded.sha256 };
}

function parseArgs(argv = []) {
    if (!Array.isArray(argv)) fail('argv 必须是数组');
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
    const values = new Map();
    const flags = new Set();
    const booleanFlags = new Set(['--dry-run', '--apply', '--json', '--help', '-h']);
    const valueFlags = new Set([
        '--conference', '--conference-id', '--process-id', '--process',
        '--generation-file', '--rules-file', '--findings-file', '--runtime-root'
    ]);

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (booleanFlags.has(arg)) {
            if (arg === '--help' || arg === '-h') return { help: true };
            if (flags.has(arg)) fail(`参数重复：${arg}`);
            flags.add(arg);
            continue;
        }
        if (valueFlags.has(arg)) {
            const val = argv[i + 1];
            if (val === undefined || val.startsWith('--')) fail(`参数 ${arg} 缺少取值`);
            if (values.has(arg)) fail(`参数重复：${arg}`);
            values.set(arg, val);
            i += 1;
            continue;
        }
        fail(`未知参数：${arg}\n\n${USAGE}`);
    }

    if (flags.has('--dry-run') && flags.has('--apply')) fail('--dry-run 与 --apply 不能同时指定');

    const conferenceId = values.get('--conference') || values.get('--conference-id') || null;
    if (values.has('--conference') && values.has('--conference-id')
        && values.get('--conference') !== values.get('--conference-id')) {
        fail('--conference 与 --conference-id 不一致');
    }
    if (conferenceId && !CONFERENCE_RE.test(conferenceId)) fail('--conference 不合法');

    const processId = values.get('--process-id') || values.get('--process') || null;
    if (values.has('--process-id') && values.has('--process')
        && values.get('--process-id') !== values.get('--process')) {
        fail('--process-id 与 --process 不一致');
    }
    if (processId && !UUID_RE.test(processId)) fail('--process-id 必须是合法 UUID v4');

    const generationFile = values.get('--generation-file') || null;
    if (generationFile && (!path.isAbsolute(generationFile) || generationFile.includes('\0'))) {
        fail('--generation-file 必须是绝对路径');
    }
    if (!generationFile && (!conferenceId || !processId)) {
        fail('必须提供 --conference 与 --process-id（或显式提供 --generation-file）');
    }

    const rulesFile = values.get('--rules-file') || values.get('--findings-file') || null;
    if (values.has('--rules-file') && values.has('--findings-file')) {
        fail('--rules-file 与 --findings-file 不能同时指定');
    }
    if (!rulesFile || !path.isAbsolute(rulesFile) || rulesFile.includes('\0')) {
        fail('必须提供绝对路径的 --rules-file 或 --findings-file');
    }

    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) {
        fail('--runtime-root 必须是绝对路径');
    }

    return {
        conferenceId,
        processId,
        generationFile,
        rulesFile,
        runtimeRoot,
        apply: flags.has('--apply'),
        json: flags.has('--json')
    };
}

function normalizeAuditInputs(rawValue) {
    if (Array.isArray(rawValue)) {
        return { contract: AUDIT_BATCH_CONTRACT, items: rawValue, isPriorAudit: false };
    }
    if (rawValue && typeof rawValue === 'object') {
        if (Array.isArray(rawValue.assertions)) {
            const isPriorAudit = rawValue.assertions.some(entry => (
                entry && typeof entry === 'object'
                && typeof entry.analysisExecutionId === 'string'
                && Array.isArray(entry.claims) && entry.claims[0] && typeof entry.claims[0] === 'object'
                && Number.isInteger(entry.claims[0].start)
            ));
            return {
                contract: typeof rawValue.contract === 'string' && rawValue.contract.trim()
                    ? rawValue.contract : AUDIT_BATCH_CONTRACT,
                items: rawValue.assertions,
                isPriorAudit
            };
        }
        if (Array.isArray(rawValue.rules)) {
            return {
                contract: typeof rawValue.contract === 'string' && rawValue.contract.trim()
                    ? rawValue.contract : AUDIT_BATCH_CONTRACT,
                items: rawValue.rules,
                isPriorAudit: false
            };
        }
        if (Array.isArray(rawValue.findings)) {
            return {
                contract: typeof rawValue.contract === 'string' && rawValue.contract.trim()
                    ? rawValue.contract : AUDIT_BATCH_CONTRACT,
                items: rawValue.findings,
                isPriorAudit: false
            };
        }
    }
    fail('规则/发现文件必须是规则数组，或包含 assertions / rules / findings 数组的对象');
}

function assertNonSymlinkDirectory(directory, label) {
    let info;
    try { info = fs.lstatSync(directory); } catch { fail(`${label} 不存在：${directory}`); }
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`${label} 必须是真实目录（非符号链接）：${directory}`);
}

function writeAuditFileAtomically(targetPath, payloadBytes) {
    const dir = path.dirname(targetPath);
    assertNonSymlinkDirectory(dir, '目标发布目录');

    let existingStat = null;
    try { existingStat = fs.lstatSync(targetPath); } catch (error) {
        if (error?.code !== 'ENOENT') fail(`无法检查目标路径：${targetPath}`);
    }
    if (existingStat) {
        if (existingStat.isSymbolicLink()) {
            fail(`目标来源审查清单路径是符号链接（含悬空符号链接），拒绝写入：${targetPath}`);
        }
        const existing = readRegularBytes(targetPath, '已有来源审查清单', MAX_AUDIT_MANIFEST_BYTES);
        if (existing.bytes.equals(payloadBytes)) return { written: false, identicalExisting: true };
        fail(`目标来源审查清单已存在且内容不同，拒绝覆盖：${targetPath}`);
    }

    const temp = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
        fs.writeFileSync(fd, payloadBytes);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    try {
        fs.renameSync(temp, targetPath);
    } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
    }
    return { written: true, identicalExisting: false };
}

function bindSourceAudit(options) {
    const publicationsDir = path.join(options.runtimeRoot, 'conference-publications');
    const generationPath = options.generationFile
        || path.join(publicationsDir, options.conferenceId, options.processId, 'generation.json');
    const generationLoaded = readRegularJson(generationPath, '封存 generation.json');
    const generation = generationLoaded.value;
    assertSelfHash(generation, 'generationSha256', 'generation.json');

    const conferenceId = options.conferenceId || generation.conferenceId;
    const processId = options.processId || generation.processId;
    if (!CONFERENCE_RE.test(conferenceId || '') || !UUID_RE.test(processId || '')) {
        fail('generation.json 缺少合法的 conferenceId 或 processId');
    }
    if (generation.conferenceId !== conferenceId || generation.processId !== processId) {
        fail('generation.json 与指定的 conferenceId / processId 不一致');
    }

    const processDir = path.join(options.runtimeRoot, 'conference-processes', processId);
    const statePath = path.join(processDir, 'state.json');
    const state = readRegularJson(statePath, '会议进程 state.json').value;
    assertSelfHash(state, 'stateSha256', 'state.json');
    if (state.status !== 'complete' || state.completionReceiptSha256 !== generation.completionReceiptSha256) {
        fail('generation.json 与当前完整进程 state.json 的 completionReceiptSha256 不一致');
    }

    const pagesByPaperId = new Map();
    for (const file of generation.files || []) {
        if (file && file.kind === 'paper' && typeof file.paperId === 'string') {
            if (pagesByPaperId.has(file.paperId)) fail(`generation.json 存在重复论文页：${file.paperId}`);
            pagesByPaperId.set(file.paperId, file);
        }
    }

    const executionsDir = path.join(options.runtimeRoot, 'conference-analysis-executions');
    const inputLoaded = readRegularJson(options.rulesFile, '来源审查规则/发现清单');
    const { contract, items, isPriorAudit } = normalizeAuditInputs(inputLoaded.value);
    if (!items.length) fail('规则/发现清单不能为空');

    const seenPaperIds = new Set();
    const assertions = [];
    const resolved = [];

    for (const entry of items) {
        if (!entry || typeof entry !== 'object') fail('规则条目必须是对象');
        const { rule, paperId } = entry;
        if (typeof rule !== 'string' || !rule.trim()) fail('规则条目缺少合法 rule');
        if (typeof paperId !== 'string' || !paperId.trim()) fail(`规则 ${rule} 缺少合法 paperId`);
        const declarative = contract === DECLARATIVE_AUDIT_CONTRACT;
        if (declarative && (typeof entry.stage !== 'string' || typeof entry.claimKind !== 'string'
            || !Array.isArray(entry.findings) || !entry.pdfCheck || typeof entry.pdfCheck !== 'object')) {
            fail(`声明式来源审查条目缺少 stage/claimKind/findings/pdfCheck：${rule}`);
        }
        if (seenPaperIds.has(paperId)) fail(`规则清单重复绑定同一篇论文：${paperId}`);
        seenPaperIds.add(paperId);

        const page = pagesByPaperId.get(paperId);
        if (!page) fail(`generation.json 缺少目标论文页：${paperId}`);
        const item = state.items?.[paperId];
        if (!item || item.status !== 'complete') fail(`进程中论文未处于 complete 状态：${paperId}`);

        const analysisProof = item.analysisProof || {};
        const sourceProof = item.sourceProof || {};
        if (!SHA_RE.test(analysisProof.analysisSha256 || '')
            || !SHA_RE.test(analysisProof.sourceSnapshotSha256 || '')
            || !SHA_RE.test(sourceProof.textSha256 || '')
            || !SHA_RE.test(sourceProof.pdfSha256 || '')) {
            fail(`论文 ${paperId} 缺少完整的四项分析/来源证明 SHA（analysisSha256 / sourceSnapshotSha256 / textSha256 / pdfSha256）`);
        }

        if (entry.imageCrop) {
            const crop = entry.imageCrop;
            const derivations = generation.figurePublicationView?.nodeDerivation?.derivations || [];
            const stillDerived = derivations.some(d => (
                d?.paperId === paperId
                && d?.figureOrdinal === crop.ordinal
                && d?.sha256 === crop.sha256
            ));
            if (!stillDerived) {
                resolved.push({ rule, paperId, reason: 'target_image_crop_replaced_or_removed' });
                continue;
            }
        }

        const currentCtx = loadExecutionSourceContext(
            executionsDir,
            item.analysisRunId,
            analysisProof.analysisSha256,
            sourceProof.textSha256
        );

        const resolvedPagePath = relocatePathWithinRoot(page.sourcePath, options.runtimeRoot) || path.resolve(page.sourcePath);
        const pageLoaded = readRegularBytes(resolvedPagePath, `当前发布页 ${page.path}`);
        if (pageLoaded.sha256 !== page.sourceSha256) {
            fail(`发布页磁盘字节 SHA 与 generation.json 不符：${page.path}`);
        }
        const pageBody = stripYamlFrontmatter(pageLoaded.bytes.toString('utf8'));

        let claimBuffers;
        let excerptBuffers;
        if (isPriorAudit || (Array.isArray(entry.claims) && entry.claims[0] && typeof entry.claims[0] === 'object'
            && Number.isInteger(entry.claims[0].start))) {
            const priorCtx = loadExecutionSourceContext(
                executionsDir,
                entry.analysisExecutionId,
                entry.analysisSha256,
                entry.sourceTextSha256
            );
            claimBuffers = entry.claims.map((span, idx) => (
                extractPriorSpan(priorCtx.readerBuf, span, `${rule} claim#${idx}`)
            ));
            excerptBuffers = entry.excerpts.map((span, idx) => (
                extractPriorSpan(priorCtx.textBuf, span, `${rule} excerpt#${idx}`)
            ));
        } else {
            if (!Array.isArray(entry.claims) || entry.claims.length === 0) {
                fail(`规则 ${rule} 缺少非空 claims`);
            }
            if (!Array.isArray(entry.excerpts) || entry.excerpts.length === 0) {
                fail(`规则 ${rule} 缺少非空 excerpts`);
            }
            claimBuffers = entry.claims.map((claim, idx) => {
                const text = typeof claim === 'string' ? claim : claim?.quote;
                if (typeof text !== 'string' || !text.length) fail(`规则 ${rule} claim#${idx} 必须是非空字符串`);
                return Buffer.from(text, 'utf8');
            });
            excerptBuffers = entry.excerpts.map((excerpt, idx) => {
                const text = typeof excerpt === 'string' ? excerpt : excerpt?.quote;
                if (typeof text !== 'string' || !text.length) fail(`规则 ${rule} excerpt#${idx} 必须是非空字符串`);
                return Buffer.from(text, 'utf8');
            });
        }

        const locatedClaims = [];
        let stillPresent = true;
        for (let idx = 0; idx < claimBuffers.length; idx += 1) {
            const claimBuf = claimBuffers[idx];
            const claimText = claimBuf.toString('utf8');
            const visibleInReader = hasUniqueVisibleClaim(currentCtx.readerText, claimText, `${rule} Reader claim#${idx}`);
            const visibleInPage = hasUniqueVisibleClaim(pageBody, claimText, `${rule} Page claim#${idx}`);
            if (!visibleInReader || !visibleInPage) {
                stillPresent = false;
                break;
            }
            const inReaderSpan = locateUniqueSpan(currentCtx.readerBuf, claimBuf, `${rule} Reader claim#${idx}`);
            if (!inReaderSpan) {
                stillPresent = false;
                break;
            }
            locatedClaims.push(inReaderSpan);
        }

        if (!stillPresent) {
            resolved.push({ rule, paperId, reason: 'claim_no_longer_present_in_reader_or_page' });
            continue;
        }

        const locatedExcerpts = excerptBuffers.map((excerptBuf, idx) => {
            const span = locateUniqueSpan(currentCtx.textBuf, excerptBuf, `${rule} 封存原文 excerpt#${idx}`);
            if (!span) fail(`规则 ${rule} 缺陷仍存在，但封存原文中未找到 excerpt#${idx}`);
            return span;
        });

        assertions.push({
            rule,
            paperId,
            pagePath: page.path,
            pageSha256: page.sourceSha256,
            analysisExecutionId: item.analysisRunId,
            analysisSha256: analysisProof.analysisSha256,
            readerArticleSha256: sha256(currentCtx.readerBuf),
            sourceSnapshotSha256: analysisProof.sourceSnapshotSha256,
            sourceTextSha256: sourceProof.textSha256,
            pdfSha256: sourceProof.pdfSha256,
            claims: locatedClaims,
            excerpts: locatedExcerpts,
            ...(declarative ? {
                stage: entry.stage,
                claimKind: entry.claimKind,
                findings: entry.findings,
                pdfCheck: entry.pdfCheck
            } : {})
        });
    }

    // 固定输出到当前会议发布目录（与 publish-conference.py:2487-2490 严格一致）。
    const canonicalPubDir = path.join(publicationsDir, conferenceId, processId);
    const targetPath = path.join(canonicalPubDir, `source-audit-${generation.generationSha256}.json`);

    if (assertions.length === 0) {
        return {
            status: 'clean',
            applied: false,
            dryRun: !options.apply,
            conferenceId,
            processId,
            generationSha256: generation.generationSha256,
            remainingDefects: 0,
            resolvedDefects: resolved.length,
            resolved,
            path: null,
            assertions: [],
            nextCommand: `npm run conference:publish:review -- --conference-id ${conferenceId} --process-id ${processId}`
        };
    }

    const manifest = {
        conferenceId,
        processId,
        generationSha256: generation.generationSha256,
        contract,
        assertions
    };
    const payloadBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    if (payloadBytes.length > MAX_AUDIT_MANIFEST_BYTES) {
        fail(`来源审查清单体积 ${payloadBytes.length} 字节超过 ${MAX_AUDIT_MANIFEST_BYTES} 字节上限`);
    }

    let applied = false;
    let writeOutcome = null;
    if (options.apply) {
        assertProcessStopped(processDir);
        writeOutcome = writeAuditFileAtomically(targetPath, payloadBytes);
        applied = true;
    }

    return {
        status: 'defects_present',
        applied,
        dryRun: !applied,
        conferenceId,
        processId,
        generationSha256: generation.generationSha256,
        remainingDefects: assertions.length,
        resolvedDefects: resolved.length,
        resolved,
        paperIds: assertions.map(a => a.paperId),
        rules: assertions.map(a => a.rule),
        path: targetPath,
        manifestSha256: sha256(payloadBytes),
        writeOutcome,
        nextCommand: `npm run conference:publish:review -- --conference-id ${conferenceId} --process-id ${processId} --source-audit-manifest ${targetPath}`,
        manifest
    };
}

function formatSummary(result) {
    if (result.status === 'clean') {
        return [
            `[conference-audit-bind] clean（剩余缺陷=0，已修复=${result.resolvedDefects}）| conference=${result.conferenceId} | process=${result.processId}`,
            `  generationSha256=${result.generationSha256}`,
            `  无须生成 source-audit 清单，下一步：${result.nextCommand}`
        ].join('\n');
    }
    const mode = result.applied ? '已写入' : '只读预检（--dry-run）';
    return [
        `[conference-audit-bind] ${mode} | conference=${result.conferenceId} | process=${result.processId}`,
        `  generationSha256=${result.generationSha256}`,
        `  剩余缺陷=${result.remainingDefects} | 已修复=${result.resolvedDefects} | rules=${result.rules.join(', ')}`,
        `  manifest=${result.path}`,
        `  下一步命令：${result.nextCommand}`
    ].join('\n');
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime(path.basename(__filename));
    const options = parseArgs(argv);
    if (options.help) {
        process.stdout.write(`${USAGE}\n`);
        return { help: true };
    }
    const result = bindSourceAudit(options);
    if (options.json) {
        const { manifest: _omit, ...printable } = result;
        process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
    } else {
        process.stdout.write(`${formatSummary(result)}\n`);
    }
    return result;
}

module.exports = {
    USAGE,
    AUDIT_BATCH_CONTRACT,
    MAX_AUDIT_MANIFEST_BYTES,
    parseArgs,
    stripYamlFrontmatter,
    hasUniqueVisibleClaim,
    bindSourceAudit,
    formatSummary,
    main
};

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`[conference-audit-bind] ${error.message}`);
        process.exitCode = 1;
    }
}
