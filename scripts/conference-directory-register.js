#!/usr/bin/env node
'use strict';

// 标准化会议目录登记器（替代临时 prepare-conference-directory.cjs）。
//
// 校验目标会议的完整四层发布证明（publish.json + 必选 generation.json + 必选 review.json，
// 含 publishSha256 自校验、status === 'complete' [若存在]、合法 40 位 remoteVerifiedOid === publicationCommit、
// urlAcceptance.status === 'passed' 且覆盖汇总页与全部论文页 URL），并交叉核验门户仓库
// git ls-tree -r（汇总页与全部论文页的 blob OID 在 HEAD 与 publicationCommit 间精确一致），
// 严格校验门户 conference-directory.json 契约与 CCF 评级 / Workshop 关系不变量；
// 默认 --dry-run 只读核验，显式 --apply 持共享博客仓库锁原子更新 data/conference-directory.json。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const SHA_RE = /^[a-f0-9]{64}$/;
const OID_RE = /^[a-f0-9]{40}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONFERENCE_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VALID_GRADES = new Set(['A', 'B', 'C', 'unlisted', 'pending']);
const VALID_DATE_STATUSES = new Set(['confirmed', 'tba', 'pending']);
const DIRECTORY_CONTRACT = 'conference-directory-metadata-v1';
const DIRECTORY_REL_PATH = 'data/conference-directory.json';
const BLOG_LOCK_DIRNAME = '.paper-digest-locks';
const BLOG_LOCK_NAME = 'blog-publication.lock';
const MAX_JSON_BYTES = 64 * 1024 * 1024;

const USAGE = [
    'conference-directory-register — 核验会议发布四层凭证并登记到门户 conference-directory.json（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:directory:register -- \\',
    '    --entry-file <ABS_JSON> [--conference <ID> --process-id <UUID>] \\',
    '    [--expected-papers <N>] [--portal-repo <ABS_PATH>] [--checked-at YYYY-MM-DD] \\',
    '    [--skip-remote-check] [--runtime-root <ABS_PATH>] [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - --entry-file 可为单条会议对象或数组；多会议批量登记时每条可附带 processId（写入目录前自动剔除内部字段）；',
    '  - 强制核验 publish.json + generation.json + review.json 四层凭证、全页 URL 验收与 git ls-tree blob OID 一致性；',
    '  - 严格保持 id 升序、去重、event/CCF ranking/workshop relationship 门户契约不变量；',
    '  - 默认 --dry-run 不修改门户目录；显式 --apply 持共享博客仓库锁原子更新 data/conference-directory.json。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议目录登记被拒：${message}`), {
        code: 'CONFERENCE_DIRECTORY_REGISTER_REJECTED'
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

function assertNonSymlinkDirectory(directory, label) {
    let info;
    try { info = fs.lstatSync(directory); } catch { fail(`${label} 不存在：${directory}`); }
    if (info.isSymbolicLink() || !info.isDirectory()) {
        fail(`${label} 必须是真实目录（非符号链接）：${directory}`);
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
    if (named.size < 2 || named.size > limit) fail(`${label} 大小不合法：${filename}`);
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

function isValidCalendarDate(value) {
    if (typeof value !== 'string') return false;
    const match = DATE_RE.exec(value);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day;
}

function isOfficialHttps(value) {
    try {
        const parsed = new URL(String(value || '').trim());
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
}

function beijingToday() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date()).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
}

function runGit(repo, args) {
    try {
        return execFileSync('git', ['-C', repo, ...args], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer: 32 * 1024 * 1024
        }).trim();
    } catch (error) {
        fail(`门户仓库 Git 命令失败（git ${args[0]}）：${(error.stderr || error.message || '').toString().trim()}`);
    }
}

function parseLsTreeBlobs(output) {
    const map = new Map();
    for (const rawLine of String(output || '').split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const tabIdx = line.indexOf('\t');
        if (tabIdx < 0) continue;
        const meta = line.slice(0, tabIdx).split(/\s+/);
        const filePath = line.slice(tabIdx + 1);
        const [mode, type, oid] = meta;
        if (type === 'blob' && OID_RE.test(oid || '') && mode) {
            map.set(filePath, oid);
        }
    }
    return map;
}

function withPortalBlogLock(portalRepo, ownerLabel, callback) {
    const commonDir = runGit(portalRepo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    assertNonSymlinkDirectory(commonDir, '门户 Git common 目录');
    const lockRoot = path.join(commonDir, BLOG_LOCK_DIRNAME);
    let rootStat = null;
    try { rootStat = fs.lstatSync(lockRoot); } catch (error) {
        if (error?.code !== 'ENOENT') fail(`无法检查共享博客锁根目录：${lockRoot}`);
    }
    if (!rootStat) {
        fs.mkdirSync(lockRoot, { mode: 0o700 });
        fs.chmodSync(lockRoot, 0o700);
    }
    assertNonSymlinkDirectory(lockRoot, '共享博客锁根目录');
    const lockDir = path.join(lockRoot, BLOG_LOCK_NAME);
    let acquired = false;
    try {
        fs.mkdirSync(lockDir, { mode: 0o700 });
        fs.chmodSync(lockDir, 0o700);
        acquired = true;
    } catch (error) {
        if (error?.code === 'EEXIST') {
            fail(`门户仓库共享博客锁已被占用（${lockDir}），请等待其他发布任务结束后重试`);
        }
        fail(`无法获取门户共享博客锁（${lockDir}）：${error.message}`);
    }
    try {
        const ownerFile = path.join(lockDir, 'owner.json');
        const ownerPayload = {
            contract: 'paper-digest-blog-repository-lock-v1',
            owner: ownerLabel,
            pid: process.pid,
            hostname: os.hostname(),
            acquiredAt: new Date().toISOString()
        };
        fs.writeFileSync(ownerFile, `${JSON.stringify(ownerPayload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        return callback();
    } finally {
        if (acquired) {
            fs.rmSync(lockDir, { recursive: true, force: true });
        }
    }
}

function parseArgs(argv = []) {
    if (!Array.isArray(argv)) fail('argv 必须是数组');
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
    const values = new Map();
    const flags = new Set();
    const booleanFlags = new Set(['--dry-run', '--apply', '--json', '--skip-remote-check', '--help', '-h']);
    const valueFlags = new Set([
        '--entry-file', '--conference', '--conference-id', '--process-id', '--process',
        '--expected-papers', '--portal-repo', '--checked-at', '--runtime-root'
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

    const entryFile = values.get('--entry-file') || null;
    if (!entryFile || !path.isAbsolute(entryFile) || entryFile.includes('\0')) {
        fail('必须提供绝对路径的 --entry-file');
    }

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
    if (processId && !UUID_RE.test(processId)) fail('--process-id 必须是合法的 UUID v4');

    let expectedPapers = null;
    if (values.has('--expected-papers')) {
        const raw = values.get('--expected-papers');
        if (!/^[1-9]\d*$/.test(raw)) fail('--expected-papers 必须是正整数');
        expectedPapers = Number(raw);
    }

    const checkedAt = values.get('--checked-at') || beijingToday();
    if (!isValidCalendarDate(checkedAt)) fail(`--checked-at 不是合法公历日期：${checkedAt}`);

    const defaultPortal = process.env.PAPER_DIGEST_BLOG_REPO
        ? path.resolve(process.env.PAPER_DIGEST_BLOG_REPO)
        : path.resolve(ROOT, '..', 'audio-research-portal');
    const portalRepo = values.get('--portal-repo') || defaultPortal;
    if (!path.isAbsolute(portalRepo) || portalRepo.includes('\0')) {
        fail('--portal-repo 必须是绝对路径');
    }

    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) {
        fail('--runtime-root 必须是绝对路径');
    }

    return {
        entryFile,
        conferenceId,
        processId,
        expectedPapers,
        checkedAt,
        portalRepo,
        runtimeRoot,
        skipRemoteCheck: flags.has('--skip-remote-check'),
        apply: flags.has('--apply'),
        json: flags.has('--json')
    };
}

function validateDirectoryInvariants(entries) {
    const seenIds = new Set();
    const seenEditions = new Set();
    const byId = new Map();
    for (const item of entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) fail('目录条目必须是对象');
        if (typeof item.id !== 'string' || !CONFERENCE_RE.test(item.id)) fail(`非法会议 id：${String(item.id)}`);
        if (seenIds.has(item.id)) fail(`目录中存在重复会议 id：${item.id}`);
        seenIds.add(item.id);
        const venueId = typeof item.venueId === 'string' && item.venueId.trim()
            ? item.venueId.trim()
            : item.id.replace(/-20\d{2}$/, '');
        if (!/^[a-z0-9][a-z0-9-]*$/.test(venueId)) fail(`非法 venueId：${item.id}`);
        const yearStr = String(item.year ?? '');
        if (!/^20\d{2}$/.test(yearStr)) fail(`非法年份：${item.id} (${yearStr})`);
        const editionKey = `${venueId}:${yearStr}`;
        if (seenEditions.has(editionKey)) fail(`同届会议重复登记（venueId:year=${editionKey}）`);
        seenEditions.add(editionKey);
        if (typeof item.name !== 'string' || !item.name.trim()) fail(`缺少会议简称 name：${item.id}`);
        if (typeof item.summaryPath !== 'string' || !item.summaryPath.startsWith('/posts/') || !item.summaryPath.endsWith('/')) {
            fail(`summaryPath 必须形如 /posts/<slug>/：${item.id}`);
        }
        if (typeof item.categoryPath !== 'string' || !item.categoryPath.startsWith('/categories/')) {
            fail(`categoryPath 必须以 /categories/ 开头：${item.id}`);
        }
        const ev = item.event || {};
        const evStatus = ev.status || 'pending';
        if (!VALID_DATE_STATUSES.has(evStatus)) fail(`非法 event.status：${item.id} (${evStatus})`);
        if (evStatus === 'confirmed') {
            const start = ev.startDate;
            const end = ev.endDate || start;
            if (!isValidCalendarDate(start) || !isValidCalendarDate(end) || start > end) {
                fail(`confirmed 会议日期不合法：${item.id}`);
            }
            if (!isOfficialHttps(ev.sourceUrl)) fail(`confirmed 会议缺少官方 HTTPS sourceUrl：${item.id}`);
        } else if (evStatus === 'tba') {
            if (!isOfficialHttps(ev.sourceUrl)) fail(`tba 会议缺少官方 HTTPS sourceUrl：${item.id}`);
        }

        // 与 audio-research-portal/assets/js/conference-directory.js:31 及 tests/conference-directory.test.js:40-48,275-277 严格对齐。
        const ranking = item.ranking || {};
        const grade = ranking.grade ?? 'pending';
        if (!VALID_GRADES.has(grade)) fail(`非法 ranking.grade：${item.id} (${grade})`);
        if (['A', 'B', 'C', 'unlisted'].includes(grade)) {
            const expectedScope = grade === 'unlisted' ? 'not-listed' : 'main-conference-full-regular-paper';
            if (ranking.scheme !== 'CCF'
                || !String(ranking.edition || '').trim()
                || ranking.scope !== expectedScope
                || !isOfficialHttps(ranking.sourceUrl)) {
                fail(`会议 ${item.id} 声明了 CCF 评级 ${grade}，但 scheme/edition/scope(${expectedScope})/HTTPS sourceUrl 不闭合，会导致门户 CI 失败`);
            }
        }

        if (item.relationship !== undefined) {
            const rel = item.relationship;
            if (!rel || typeof rel !== 'object' || Array.isArray(rel)) {
                fail(`会议 ${item.id} relationship 必须是对象`);
            }
            if (rel.kind !== 'workshop'
                || !isOfficialHttps(rel.sourceUrl)
                || !isValidCalendarDate(rel.checkedAt)
                || !String(rel.sourceQuote || '').trim()
                || !String(rel.parentConferenceId || '').trim()) {
                fail(`Workshop ${item.id} relationship 缺少合法的 kind/parentConferenceId/HTTPS sourceUrl/checkedAt/sourceQuote`);
            }
        }
        byId.set(item.id, { item, venueId, yearStr });
    }
    for (const { item, yearStr } of byId.values()) {
        if (item.relationship?.parentConferenceId) {
            const parentId = item.relationship.parentConferenceId;
            const parent = byId.get(parentId);
            if (!parent || parentId === item.id || parent.yearStr !== yearStr || parent.item.relationship?.parentConferenceId) {
                fail(`Workshop ${item.id} 必须绑定同届真实主会（parentConferenceId=${parentId}）`);
            }
        }
    }
}

function normalizedUrlPath(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        return parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
    } catch {
        return null;
    }
}

function verifyFourLayerPublication(runtimeRoot, conferenceId, processId) {
    const pubDir = path.join(runtimeRoot, 'conference-publications', conferenceId, processId);
    const publishPath = path.join(pubDir, 'publish.json');
    const publishLoaded = readRegularJson(publishPath, `发布凭证 publish.json (${conferenceId})`);
    const publish = publishLoaded.value;

    // Layer 1: publish.json 密码学封口与身份闭合
    assertSelfHash(publish, 'publishSha256', `publish.json (${conferenceId})`);
    if (publish.conferenceId !== conferenceId || publish.processId !== processId) {
        fail(`publish.json 身份不匹配：期望 ${conferenceId}/${processId}`);
    }
    if (Object.hasOwn(publish, 'status') && publish.status !== 'complete') {
        fail(`publish.json status 必须为 complete，实际为 ${String(publish.status)}`);
    }
    if (!SHA_RE.test(publish.generationSha256 || '') || !SHA_RE.test(publish.reviewSha256 || '')) {
        fail(`publish.json 缺少合法 generationSha256 或 reviewSha256：${conferenceId}`);
    }

    // Layer 2: 强制校验 generation.json 与 review.json 均存在、非符号链接且完整通过审查（fail-closed）
    const generationPath = path.join(pubDir, 'generation.json');
    const gen = readRegularJson(generationPath, `generation.json (${conferenceId})`).value;
    assertSelfHash(gen, 'generationSha256', `generation.json (${conferenceId})`);
    if (gen.conferenceId !== conferenceId || gen.processId !== processId
        || gen.generationSha256 !== publish.generationSha256) {
        fail(`publish.json generationSha256 与当前 generation.json 不一致：${conferenceId}`);
    }

    const reviewPath = path.join(pubDir, 'review.json');
    const review = readRegularJson(reviewPath, `review.json (${conferenceId})`).value;
    assertSelfHash(review, 'reviewSha256', `review.json (${conferenceId})`);
    if (review.conferenceId !== conferenceId || review.processId !== processId
        || review.reviewSha256 !== publish.reviewSha256
        || review.generationSha256 !== publish.generationSha256
        || review.hugo?.status !== 'passed'
        || review.contentReview?.status !== 'passed') {
        fail(`review.json 未通过完整 Hugo 与内容审查：${conferenceId}`);
    }

    // Layer 3: 远端 main OID 精确验证
    if (!OID_RE.test(publish.publicationCommit || '')
        || !OID_RE.test(publish.remoteVerifiedOid || '')
        || publish.remoteVerifiedOid !== publish.publicationCommit) {
        fail(`publish.json 缺少有效的 remoteVerifiedOid 或与 publicationCommit 不一致：${conferenceId}`);
    }

    const files = Array.isArray(publish.files) ? publish.files : [];
    const aggregates = files.filter(file => file && file.kind === 'aggregate');
    const paperFiles = files.filter(file => file && file.kind === 'paper');
    if (aggregates.length !== 1) {
        fail(`publish.json 必须恰好包含 1 个 aggregate 汇总页，实际 ${aggregates.length} 个（${conferenceId}）`);
    }
    if (paperFiles.length === 0) {
        fail(`publish.json 论文页数量为 0（${conferenceId}）`);
    }

    const expectedPageFiles = [...aggregates, ...paperFiles];
    const reviewedPages = Array.isArray(review.contentReview?.pages) ? review.contentReview.pages : [];
    const expectedPagePaths = expectedPageFiles.map(f => f.path).sort();
    const reviewedPagePaths = reviewedPages.map(p => p?.path).sort();
    if (reviewedPages.length !== expectedPageFiles.length
        || JSON.stringify(reviewedPagePaths) !== JSON.stringify(expectedPagePaths)
        || !reviewedPages.every(p => p?.passed === true)) {
        fail(`review.json 逐页内容审查未覆盖完整汇总页与全部论文页：${conferenceId}`);
    }

    // Layer 4: 线上 URL 验收完整通过，且精确覆盖汇总页及全部论文页 URL
    const urlAcceptance = publish.urlAcceptance;
    if (!urlAcceptance || urlAcceptance.status !== 'passed'
        || !Array.isArray(urlAcceptance.checks) || urlAcceptance.checks.length === 0) {
        fail(`publish.json 缺少完整的线上 urlAcceptance.status === 'passed' 证明：${conferenceId}`);
    }
    const passedPaths = [];
    for (const check of urlAcceptance.checks) {
        if (check?.ok === false || (check?.status && check.status !== 'passed' && check.status !== 200)) {
            fail(`publish.json urlAcceptance 中存在未通过项：${check?.url || '(unknown)'}`);
        }
        const pathname = normalizedUrlPath(check?.url);
        if (pathname) passedPaths.push(pathname);
    }
    for (const pageFile of expectedPageFiles) {
        const expectedSlug = `/posts/${path.basename(pageFile.path, '.md')}/`;
        const covered = passedPaths.some(pathname => pathname === expectedSlug || pathname.endsWith(expectedSlug));
        if (!covered) {
            fail(`publish.json urlAcceptance 未覆盖页面 URL ${expectedSlug}（${conferenceId}）`);
        }
    }

    return {
        publish,
        aggregate: aggregates[0],
        paperFiles,
        paperCount: paperFiles.length
    };
}

function writeAtomicJson(targetPath, bytes) {
    let existingStat;
    try { existingStat = fs.lstatSync(targetPath); } catch { fail(`目标目录文件不存在：${targetPath}`); }
    if (existingStat.isSymbolicLink() || !existingStat.isFile() || existingStat.nlink !== 1) {
        fail(`目标文件必须是单链接普通文件（非符号链接）：${targetPath}`);
    }
    const dir = path.dirname(targetPath);
    assertNonSymlinkDirectory(dir, '门户 data 目录');
    const temp = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    try {
        fs.writeFileSync(fd, bytes);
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
}

function registerConferenceDirectory(options) {
    const portalRepo = path.resolve(options.portalRepo);
    assertNonSymlinkDirectory(portalRepo, '门户仓库目录');
    assertNonSymlinkDirectory(path.join(portalRepo, 'data'), '门户 data 目录');
    const directoryPath = path.join(portalRepo, DIRECTORY_REL_PATH);
    const loadedCatalog = readRegularJson(directoryPath, '门户 conference-directory.json');
    const catalog = loadedCatalog.value;

    if (!catalog || typeof catalog !== 'object' || catalog.contract !== DIRECTORY_CONTRACT || !Array.isArray(catalog.entries)) {
        fail(`门户目录格式不合法，期望 contract=${DIRECTORY_CONTRACT}`);
    }
    const existingText = loadedCatalog.bytes.toString('utf8');
    if (existingText !== `${JSON.stringify(catalog, null, 2)}\n`) {
        fail('门户 conference-directory.json 当前序列化格式与标准缩进不一致，请先整理后再登记');
    }

    const dirtyStatus = runGit(portalRepo, ['status', '--porcelain=v1', '--', DIRECTORY_REL_PATH]);
    if (dirtyStatus) {
        fail(`门户仓库 ${DIRECTORY_REL_PATH} 已有未提交改动，拒绝覆盖`);
    }

    const head = runGit(portalRepo, ['rev-parse', 'HEAD']);
    if (!OID_RE.test(head)) fail(`无法读取门户仓库 HEAD：${head}`);

    if (!options.skipRemoteCheck) {
        let remoteUrl = null;
        try {
            remoteUrl = execFileSync('git', ['-C', portalRepo, 'remote', 'get-url', '--push', 'origin'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe']
            }).trim();
        } catch {
            remoteUrl = null;
        }
        if (remoteUrl) {
            const remoteHead = runGit(portalRepo, ['ls-remote', '--', remoteUrl, 'refs/heads/main']).split(/\s+/)[0];
            if (remoteHead !== head) {
                fail(`门户仓库本地 HEAD (${head}) 与远端 origin/main (${remoteHead || '空'}) 不一致`);
            }
        }
    }

    const rawEntries = readRegularJson(options.entryFile, '待登记会议条目文件').value;
    const rawList = Array.isArray(rawEntries)
        ? rawEntries
        : (rawEntries && typeof rawEntries === 'object' && Array.isArray(rawEntries.entries)
            ? rawEntries.entries
            : (rawEntries && typeof rawEntries === 'object' ? [rawEntries] : null));
    if (!rawList || rawList.length === 0) fail('--entry-file 必须包含至少一条会议记录');

    if (options.conferenceId && rawList.length === 1 && rawList[0].id !== options.conferenceId) {
        fail(`--conference (${options.conferenceId}) 与条目 id (${rawList[0].id}) 不一致`);
    }
    if (options.processId && rawList.length > 1 && rawList.some(item => !item.processId)) {
        fail('批量登记多届会议时，每个条目须各自提供 processId（不能共用单个 --process-id）');
    }

    const verifiedAdditions = [];
    const cleanedAdditions = [];
    const existingIds = new Set(catalog.entries.map(item => item.id));

    for (const rawEntry of rawList) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            fail('待登记会议条目必须是 JSON 对象');
        }
        const conferenceId = rawEntry.id;
        if (!CONFERENCE_RE.test(conferenceId || '')) fail(`待登记条目缺少合法 id：${String(conferenceId)}`);
        if (existingIds.has(conferenceId)) fail(`会议 ${conferenceId} 已存在于门户目录中，拒绝重复登记`);

        const processId = rawEntry.processId || options.processId;
        if (!UUID_RE.test(processId || '')) {
            fail(`会议 ${conferenceId} 缺少合法的 processId（可通过 --process-id 或条目字段提供）`);
        }
        const expectedPapers = Number.isInteger(rawEntry.expectedPapers)
            ? rawEntry.expectedPapers
            : options.expectedPapers;

        const pub = verifyFourLayerPublication(options.runtimeRoot, conferenceId, processId);
        if (expectedPapers !== null && expectedPapers !== undefined && pub.paperCount !== expectedPapers) {
            fail(`会议 ${conferenceId} 已发布论文数 (${pub.paperCount}) 与预期 (${expectedPapers}) 不一致`);
        }

        const expectedSummaryPath = `/posts/${path.basename(pub.aggregate.path, '.md')}/`;
        if (rawEntry.summaryPath !== expectedSummaryPath) {
            fail(`会议 ${conferenceId} summaryPath (${rawEntry.summaryPath}) 与汇总页路径 (${expectedSummaryPath}) 不一致`);
        }

        // 校验发布提交是 HEAD 的祖先，且汇总页与全部论文页的 blob OID 在 HEAD 与发布提交中精确相等。
        runGit(portalRepo, ['merge-base', '--is-ancestor', pub.publish.publicationCommit, head]);
        const allPaths = [pub.aggregate.path, ...pub.paperFiles.map(f => f.path)];
        const headBlobs = parseLsTreeBlobs(runGit(portalRepo, ['ls-tree', '-r', 'HEAD', '--', ...allPaths]));
        const releasedBlobs = parseLsTreeBlobs(runGit(portalRepo, ['ls-tree', '-r', pub.publish.publicationCommit, '--', ...allPaths]));

        const latestAggOid = headBlobs.get(pub.aggregate.path);
        const releasedAggOid = releasedBlobs.get(pub.aggregate.path);
        if (!latestAggOid || latestAggOid !== releasedAggOid) {
            fail(`门户仓库 HEAD 中的汇总页 (${pub.aggregate.path}) blob 与发布提交 ${pub.publish.publicationCommit} 不一致`);
        }

        let matchedPapers = 0;
        for (const paperFile of pub.paperFiles) {
            const headOid = headBlobs.get(paperFile.path);
            const relOid = releasedBlobs.get(paperFile.path);
            if (!headOid || !relOid || headOid !== relOid) {
                fail(`门户仓库 HEAD 树中的论文页 (${paperFile.path}) 缺失或 blob 与发布提交不一致（${conferenceId}）`);
            }
            matchedPapers += 1;
        }
        if (matchedPapers !== pub.paperFiles.length) {
            fail(`门户仓库 HEAD 树中的论文页数量 (${matchedPapers}) 与 publish.json (${pub.paperFiles.length}) 不一致（${conferenceId}）`);
        }

        const cleaned = structuredClone(rawEntry);
        delete cleaned.processId;
        delete cleaned.expectedPapers;
        cleanedAdditions.push(cleaned);
        verifiedAdditions.push({
            conferenceId,
            processId,
            publicationCommit: pub.publish.publicationCommit,
            remoteVerifiedOid: pub.publish.remoteVerifiedOid,
            aggregatePath: pub.aggregate.path,
            paperCount: pub.paperCount,
            urlChecksCount: pub.publish.urlAcceptance.checks.length
        });
    }

    const updatedCatalog = structuredClone(catalog);
    updatedCatalog.checkedAt = options.checkedAt;
    updatedCatalog.entries.push(...cleanedAdditions);
    updatedCatalog.entries.sort((left, right) => (left.id < right.id ? -1 : Number(left.id > right.id)));

    validateDirectoryInvariants(updatedCatalog.entries);

    updatedCatalog.inventory = {
        ...(updatedCatalog.inventory || {}),
        blogMain: head,
        conferenceEditionCount: updatedCatalog.entries.length,
        allYears: [...new Set(updatedCatalog.entries.map(item => Number(item.year)))]
            .filter(Number.isInteger)
            .sort((a, b) => b - a)
    };

    const newBytes = Buffer.from(`${JSON.stringify(updatedCatalog, null, 2)}\n`, 'utf8');
    let applied = false;
    if (options.apply) {
        withPortalBlogLock(portalRepo, `conference-directory-register:${cleanedAdditions.map(e => e.id).join(',')}`, () => {
            // 持锁后复检原文件字节未漂移，避免并发写入覆盖。
            const currentBytes = readRegularBytes(directoryPath, '门户 conference-directory.json').bytes;
            if (!currentBytes.equals(loadedCatalog.bytes)) {
                fail('持锁期间门户 conference-directory.json 已变化，拒绝覆盖');
            }
            writeAtomicJson(directoryPath, newBytes);
        });
        applied = true;
    }

    return {
        applied,
        dryRun: !applied,
        portalRepo,
        directoryPath,
        head,
        checkedAt: updatedCatalog.checkedAt,
        addedIds: cleanedAdditions.map(item => item.id),
        verified: verifiedAdditions,
        inventory: updatedCatalog.inventory,
        catalogSha256: sha256(newBytes)
    };
}

function formatSummary(result) {
    const mode = result.applied ? '已写入' : '只读预检（--dry-run）';
    return [
        `[conference-directory-register] ${mode} | portal=${result.portalRepo}`,
        `  blogMain=${result.head} | checkedAt=${result.checkedAt}`,
        `  新增会议=${result.addedIds.join(', ')} | 总届数=${result.inventory.conferenceEditionCount}`,
        ...result.verified.map(v => (
            `  - ${v.conferenceId}: commit=${v.publicationCommit.slice(0, 12)} papers=${v.paperCount} urlChecks=${v.urlChecksCount} aggregate=${v.aggregatePath}`
        ))
    ].join('\n');
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime(path.basename(__filename));
    const options = parseArgs(argv);
    if (options.help) {
        process.stdout.write(`${USAGE}\n`);
        return { help: true };
    }
    const result = registerConferenceDirectory(options);
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
        process.stdout.write(`${formatSummary(result)}\n`);
    }
    return result;
}

module.exports = {
    USAGE,
    DIRECTORY_CONTRACT,
    parseArgs,
    validateDirectoryInvariants,
    verifyFourLayerPublication,
    registerConferenceDirectory,
    formatSummary,
    main
};

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`[conference-directory-register] ${error.message}`);
        process.exitCode = 1;
    }
}
