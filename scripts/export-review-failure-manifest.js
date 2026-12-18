#!/usr/bin/env node
'use strict';

// 为两种必须手写、没有生成器的 JSON 清单导出只读骨架：
//   --kind conference-figure-crop        会议 `--figure-crop-manifest`
//   --kind historical-visual-disposition 历史 `--visual-disposition`
//
// 只读取磁盘上已经存在的失败记录、原生成记录和发布计划，不写生产数据、不安装
// 任何授权、不联网。能从记录确定的字段直接填好；必须由人确认的字段一律留 null，
// 并在 `_todo` 中逐条说明为什么不能推导。`_todo` 是注释字段，补齐后必须删除：
// 两边的校验都只接受精确字段集合，留着它会整批拒绝（fail-closed，不会误当通过）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const codec = require('./lib/protocol-codec');
const { pythonStableHashFromRaw } = require('./lib/python-stable-json.js');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONFERENCE_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const FAILURE_FILE_RE = /^[a-f0-9]{64}\.json$/;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_LARGE_JSON_BYTES = 64 * 1024 * 1024;
const KINDS = ['conference-figure-crop', 'historical-visual-disposition'];

const CONFERENCE_MANIFEST = 'conference-publication-figure-crop-manifest';
const FAILURE_CONTRACT = 'conference-page-content-review-failure';
const GENERATION_CONTRACT = 'conference-blog-generation';
const DISPOSITION_CONTRACT = 'historical-direct-visual-disposition';
const PLAN_CONTRACT = 'historical-direct-publication-plan';

const MEMBER_FIELDS = ['paperId', 'figureOrdinal', 'imagePath', 'imageSha256', 'imageSize', 'pagePath',
    'pageSha256', 'analysisSha256', 'sourceSnapshotSha256', 'reviewFailureSha256', 'figureUrl',
    'sourceDomSha256', 'readerArticleSha256', 'readerPlanSha256'];
const ROUTE_KINDS = ['crop', 'source-page-view', 'source-complete-page', 'reader-maintenance', 'review-reanalysis',
    'protocol-replay', 'unresolved', 'nonblocking-observation'];
const PUBLICATION_VIEW_KINDS = new Set(['crop', 'source-page-view', 'source-complete-page']);

const USAGE = [
    'export-review-failure-manifest — 导出会议图片清单骨架，或按声明式路由自动绑定完整 SHA（conference:figures:bind）',
    '',
    '骨架模式（兼容既有只读骨架导出）：',
    '  node scripts/export-review-failure-manifest.js --kind conference-figure-crop \\',
    '    --process PROCESS_UUID --out /absolute/skeleton.json [--conference-id ID]',
    '    [--review-protocol-sha SHA] [--runtime-root /absolute/data/runtime]',
    '',
    '  node scripts/export-review-failure-manifest.js --kind historical-visual-disposition \\',
    '    --publication PUBLICATION_UUID --out /absolute/skeleton.json',
    '    [--plan-file /absolute/direct-rewrite-plan.json] [--runtime-root /absolute/data/runtime]',
    '',
    '声明式绑定模式（npm run conference:figures:bind，默认 --dry-run）：',
    '  npm run conference:figures:bind -- \\',
    '    --bind-routes /absolute/routes.json [--from-generation /absolute/generation.json] \\',
    '    [--conference ID] [--process-id PROCESS_UUID] [--batch-sha REVIEW_BATCH_SHA] \\',
    '    [--maintenance /absolute/maintenance-manifest.json] [--out /absolute/bound.json] \\',
    '    [--runtime-root /absolute/data/runtime] [--dry-run | --apply] [--json]',
    '',
    '只读取 data/runtime/conference-publications 与封存分析/暂存记录；不修改生产状态、不联网。',
    '绑定模式自动填充全部 14 个成员 SHA/大小/URL 字段并自检；默认 --dry-run，显式 --apply 写入 --out。'
].join('\n');

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function canonical(value) {
    return Array.isArray(value) ? value.map(canonical)
        : value && typeof value === 'object'
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
            : value;
}
function stableHash(value) { return sha256(Buffer.from(JSON.stringify(canonical(value)), 'utf8')); }
function literal(value) { return JSON.stringify(value); }
function fail(message) { throw new Error('清单骨架导出被拒：' + message); }

function requireDirectory(directory, label) {
    let info;
    try { info = fs.lstatSync(directory); } catch { fail(`${label}不存在：${directory}`); }
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`${label}不是普通目录：${directory}`);
    return directory;
}
function readRegular(filename, label, limit = MAX_JSON_BYTES) {
    let named;
    try { named = fs.lstatSync(filename); } catch { fail(`${label}不存在：${filename}`); }
    if (named.isSymbolicLink() || !named.isFile() || named.nlink !== 1) fail(`${label}不是普通文件：${filename}`);
    if (named.size < 1 || named.size > limit) fail(`${label}大小不合法：${filename}`);
    const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let bytes;
    try {
        const opened = fs.fstatSync(descriptor);
        if (!opened.isFile() || opened.size !== named.size) fail(`${label}在打开时发生变化：${filename}`);
        bytes = fs.readFileSync(descriptor);
        if (bytes.length !== opened.size) fail(`${label}在读取时发生变化：${filename}`);
    } finally { fs.closeSync(descriptor); }
    return { filename, sha256: sha256(bytes), bytes };
}
function readJson(filename, label, limit) {
    const loaded = readRegular(filename, label, limit);
    let value;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(loaded.bytes)); }
    catch { fail(`${label}不是合法 JSON：${filename}`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}不是 JSON 对象：${filename}`);
    return { ...loaded, value };
}

// ---- 参数 -----------------------------------------------------------------

function parseBindArgs(argv) {
    const values = new Map();
    const flags = new Set();
    const booleanFlags = new Set(['--dry-run', '--apply', '--json', '--help', '-h']);
    const valueFlags = new Set([
        '--bind-routes', '--from-generation', '--conference', '--conference-id',
        '--process-id', '--process', '--batch-sha', '--review-protocol-sha',
        '--maintenance', '--out', '--runtime-root'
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
        fail(`绑定模式不接受参数 ${arg}\n\n${USAGE}`);
    }
    if (flags.has('--dry-run') && flags.has('--apply')) fail('--dry-run 与 --apply 不能同时指定');
    const bindRoutes = values.get('--bind-routes') || null;
    const fromGeneration = values.get('--from-generation') || null;
    if (!bindRoutes && !fromGeneration) fail('绑定模式必须提供 --bind-routes 或 --from-generation');
    for (const [flag, val] of [['--bind-routes', bindRoutes], ['--from-generation', fromGeneration],
        ['--maintenance', values.get('--maintenance') || null], ['--out', values.get('--out') || null]]) {
        if (val && (!path.isAbsolute(val) || val.includes('\0'))) fail(`${flag} 必须是绝对路径`);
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
    const batchSha = values.get('--batch-sha') || null;
    if (batchSha && !SHA_RE.test(batchSha)) fail('--batch-sha 必须是 64 位小写 SHA-256');
    const reviewProtocolSha = values.get('--review-protocol-sha') || null;
    if (reviewProtocolSha && !SHA_RE.test(reviewProtocolSha)) fail('--review-protocol-sha 必须是 SHA-256');
    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) fail('--runtime-root 必须是绝对路径');
    const apply = flags.has('--apply');
    const out = values.get('--out') || null;
    if (apply && !out) fail('绑定模式使用 --apply 时必须提供 --out <ABS_PATH.json>');
    return {
        mode: 'bind',
        bindRoutes,
        fromGeneration,
        conferenceId,
        processId,
        batchSha,
        reviewProtocolSha,
        maintenance: values.get('--maintenance') || null,
        out,
        runtimeRoot,
        apply,
        json: flags.has('--json')
    };
}

function parseArgs(argv) {
    if (!Array.isArray(argv)) fail('argv 必须是数组');
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
    if (argv.includes('--bind-routes') || argv.includes('--from-generation')) {
        return parseBindArgs(argv);
    }
    const values = new Map();
    for (let index = 0; index < argv.length; index += 2) {
        const flag = argv[index];
        const value = argv[index + 1];
        if (!/^--[a-z][a-z-]*$/.test(flag || '') || value === undefined || value.startsWith('--')
            || values.has(flag)) fail(`命令写法不对，用法：\n${USAGE}`);
        values.set(flag, value);
    }
    const kind = values.get('--kind');
    if (!KINDS.includes(kind)) fail(`--kind 必须是 ${KINDS.join(' 或 ')}`);
    const allowed = new Set(['--kind', '--out', '--runtime-root',
        ...(kind === 'conference-figure-crop'
            ? ['--process', '--conference-id', '--review-protocol-sha']
            : ['--publication', '--plan-file'])]);
    for (const flag of values.keys()) {
        if (!allowed.has(flag)) fail(`${kind} 不接受参数 ${flag}`);
    }
    const out = values.get('--out');
    if (typeof out !== 'string' || !path.isAbsolute(out) || out.includes('\0')) fail('--out 必须是绝对路径');
    const runtimeRoot = values.get('--runtime-root') || path.join(ROOT, 'data', 'runtime');
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) fail('--runtime-root 必须是绝对路径');
    const options = { kind, out, runtimeRoot };
    if (kind === 'conference-figure-crop') {
        const processId = values.get('--process');
        if (!UUID_RE.test(processId || '')) fail('--process 必须是会议处理任务的 UUID');
        options.process = processId;
        if (values.has('--conference-id')) {
            const conferenceId = values.get('--conference-id');
            if (!CONFERENCE_RE.test(conferenceId)) fail('--conference-id 不合法');
            options.conferenceId = conferenceId;
        }
        if (values.has('--review-protocol-sha')) {
            const protocol = values.get('--review-protocol-sha');
            if (!SHA_RE.test(protocol)) fail('--review-protocol-sha 必须是 SHA-256');
            options.reviewProtocolSha = protocol;
        }
        return options;
    }
    const publication = values.get('--publication');
    if (!UUID_RE.test(publication || '')) fail('--publication 必须是发布任务的 UUID');
    options.publication = publication;
    if (values.has('--plan-file')) {
        const planFile = values.get('--plan-file');
        if (!path.isAbsolute(planFile) || planFile.includes('\0')) fail('--plan-file 必须是绝对路径');
        options.planFile = planFile;
    }
    return options;
}

// ---- 会议图片清单 ---------------------------------------------------------

function locateConferencePublication(publications, options) {
    if (options.conferenceId) {
        const directory = path.join(publications, options.conferenceId, options.process);
        requireDirectory(directory, '会议发布流程目录');
        return { conferenceId: options.conferenceId, directory };
    }
    const found = [];
    for (const name of fs.readdirSync(publications).sort()) {
        if (!CONFERENCE_RE.test(name)) continue;
        const directory = path.join(publications, name, options.process);
        let info = null;
        try { info = fs.lstatSync(directory); } catch { continue; }
        if (info.isDirectory() && !info.isSymbolicLink()) found.push({ conferenceId: name, directory });
    }
    if (found.length !== 1) {
        fail(`无法按 --process 唯一定位会议发布目录（命中 ${found.length} 个）`
            + (found.length > 1 ? `：${found.map(item => item.conferenceId).join(', ')}，请显式传 --conference-id` : ''));
    }
    return found[0];
}

function sealedGeneration(filename, conferenceId, processId) {
    const loaded = readJson(filename, '原生成记录', MAX_LARGE_JSON_BYTES);
    const value = loaded.value;
    const body = { ...value };
    delete body.generationSha256;
    if (!SHA_RE.test(value.generationSha256 || '') || stableHash(body) !== value.generationSha256) {
        fail(`原生成记录自身 SHA 不闭合：${filename}`);
    }
    const selector = Object.hasOwn(value, 'schemaFingerprint') ? 'contract' : 'version';
    if (!codec.hasValidHeader(value, GENERATION_CONTRACT, selector)
        || codec.format(value[selector], GENERATION_CONTRACT, value.schemaFingerprint) !== 'external-images') {
        fail(`原生成记录不是 external-images 格式：${filename}`);
    }
    if (value.conferenceId !== conferenceId || value.processId !== processId) {
        fail(`原生成记录不属于本会议流程：${filename}`);
    }
    if (!Array.isArray(value.files)) fail(`原生成记录缺少 files：${filename}`);
    return { ...loaded, value };
}

function pageRecords(generation) {
    const pages = new Map();
    for (const record of generation.files) {
        if (!record || record.kind !== 'paper') continue;
        if (typeof record.path !== 'string' || !record.path.trim()
            || typeof record.paperId !== 'string' || !record.paperId.trim()
            || !SHA_RE.test(record.sourceSha256 || '')) {
            fail(`原生成页面记录字段不完整：${literal(record.path)}`);
        }
        if (pages.has(record.path)) fail(`原生成记录重复页面：${record.path}`);
        pages.set(record.path, record);
    }
    return pages;
}

// 失败记录是按内容寻址的不可变文件；读取时重算自身 SHA，坏记录直接报错，不猜。
function loadFailureRecord(filename, stem) {
    const loaded = readJson(filename, '页面审查失败记录');
    const record = loaded.value;
    const body = { ...record };
    delete body.failureSha256;
    let selfHashMatches = stableHash(body) === record.failureSha256;
    if (!selfHashMatches) {
        try {
            selfHashMatches = pythonStableHashFromRaw(loaded.bytes, ['failureSha256']) === record.failureSha256;
        } catch {
            selfHashMatches = false;
        }
    }
    if (!SHA_RE.test(record.failureSha256 || '') || record.failureSha256 !== stem || !selfHashMatches) {
        fail(`失败记录文件名与自身 SHA 不一致：${path.basename(filename)}`);
    }
    if (!codec.hasValidHeader(record, FAILURE_CONTRACT)) fail(`失败记录格式不合法：${path.basename(filename)}`);
    // 汇总页等记录的 paperId 可以是 null；这类记录不可能等于任何单篇页面身份，
    // 后面按“页面/身份不匹配”排除，不在这里判成损坏。
    if (typeof record.path !== 'string' || !record.path.trim()
        || !SHA_RE.test(record.sha256 || '')
        || (record.paperId !== null && record.paperId !== undefined && typeof record.paperId !== 'string')
        || !SHA_RE.test(record.protocol || '')
        || !Array.isArray(record.issues)) {
        fail(`失败记录缺少页面身份、协议或 issues：${path.basename(filename)}`);
    }
    return record;
}

function exportConference(options) {
    const publications = path.join(options.runtimeRoot, 'conference-publications');
    requireDirectory(publications, '会议发布根目录');
    const failureDirectory = path.join(publications, 'page-review-failures');
    requireDirectory(failureDirectory, '页面审查失败目录');

    const located = locateConferencePublication(publications, options);
    const generationFile = path.join(located.directory, 'generation.json');
    const generation = sealedGeneration(generationFile, located.conferenceId, options.process);
    const pages = pageRecords(generation.value);
    // 失败记录只有 imageCount，没有图号；这里只列出原生成中该论文真实存在的
    // figure-N.png 序号，供人工确认目标图，不替人决定哪一张失败。
    const ordinalsByPaper = new Map();
    for (const record of Array.isArray(generation.value.imageFiles) ? generation.value.imageFiles : []) {
        if (!record || record.kind !== 'asset' || typeof record.paperId !== 'string') continue;
        const matchedOrdinal = /figure-([1-9][0-9]*)\.png$/.exec(String(record.path || ''));
        if (!matchedOrdinal) continue;
        const list = ordinalsByPaper.get(record.paperId) || [];
        if (!list.includes(Number(matchedOrdinal[1]))) list.push(Number(matchedOrdinal[1]));
        ordinalsByPaper.set(record.paperId, list);
    }
    for (const list of ordinalsByPaper.values()) list.sort((left, right) => left - right);

    const superseded = fs.readdirSync(located.directory)
        .filter(name => /^generation\.superseded-[a-f0-9]{12}\.json$/.test(name));
    if (superseded.length) {
        // 规范生成与不可变 superseded 的身份由发布器唯一选择；这里不替人挑。
        superseded.sort();
    }

    const skippedNames = [];
    const records = [];
    for (const entry of fs.readdirSync(failureDirectory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!FAILURE_FILE_RE.test(entry.name)) { skippedNames.push(entry.name); continue; }
        if (!entry.isFile() || entry.isSymbolicLink()) fail(`失败记录不是普通文件：${entry.name}`);
        records.push(loadFailureRecord(path.join(failureDirectory, entry.name),
            entry.name.slice(0, -'.json'.length)));
    }

    let otherStage = 0;
    const imageContent = [];
    for (const record of records) {
        if (record.stage !== 'image' || record.failureKind !== 'content'
            || record.completed !== true || record.passed !== false) { otherStage += 1; continue; }
        imageContent.push(record);
    }
    const matched = [];
    let unmatchedPage = 0;
    for (const record of imageContent) {
        const page = pages.get(record.path);
        if (typeof record.paperId !== 'string' || !record.paperId.trim()
            || !page || page.sourceSha256 !== record.sha256 || page.paperId !== record.paperId) {
            unmatchedPage += 1; continue;
        }
        matched.push(record);
    }
    if (!matched.length) {
        fail('原生成页面中没有同协议、同页 SHA 的图片拒稿；不能凭空生成 imageFailureUniverse');
    }
    const protocolCounts = new Map();
    for (const record of matched) protocolCounts.set(record.protocol, (protocolCounts.get(record.protocol) || 0) + 1);
    let protocol = options.reviewProtocolSha;
    if (!protocol) {
        if (protocolCounts.size !== 1) {
            const detail = [...protocolCounts.entries()].sort((a, b) => b[1] - a[1])
                .map(([sha, count]) => `${sha}（${count} 条）`).join('，');
            fail(`同页图片拒稿命中多种审查协议，必须用 --review-protocol-sha 指定：${detail}`);
        }
        protocol = [...protocolCounts.keys()][0];
    }
    const universe = matched.filter(record => record.protocol === protocol)
        .sort((left, right) => left.failureSha256.localeCompare(right.failureSha256));
    if (!universe.length) {
        fail(`没有任何图片拒稿使用 --review-protocol-sha ${protocol}`);
    }

    const todo = [
        '`_todo` 只是人工注释；补齐清单后必须删除整个字段，否则 `--figure-crop-manifest` 会因未知字段整批拒绝。',
        'members 当前是每个失败页的占位条目：figureOrdinal 及图片、分析、Reader 字段必须按真实 crop 路由逐图补齐，'
            + '最终与 imageFailureUniverse 中 crop 路由的 (reviewFailureSha256, figureOrdinal) 一一相等；不能带自由几何参数。',
        `每条 routes 必须覆盖该失败的全部 issue，kind 取 ${ROUTE_KINDS.join(' / ')}；`
            + 'crop、source-page-view 与 source-complete-page 必须给 figureOrdinals，reader-maintenance 另需维护清单路径与 SHA，unresolved 必须写原因。',
        `members 的 14 个固定字段：${MEMBER_FIELDS.join(', ')}。`,
        `baseGenerationSha256/baseGenerationFileSha256 取自 ${path.basename(generationFile)}；`
            + '若本目录存在 superseded 生成，请人工确认原生成选择。'
    ];
    if (superseded.length) {
        todo.push(`目录中存在 superseded 生成（${superseded.join(', ')}）：必须人工确认 baseGeneration 应指向哪一份，本工具不代为挑选。`);
    }
    if (unmatchedPage) {
        todo.push(`已排除 ${unmatchedPage} 条页面不在本流程原生成中的图片拒稿；若其中属于本流程，请核对页面路径与源 SHA 后重跑。`);
    }
    if (protocolCounts.size > 1) {
        todo.push(`本流程页面存在 ${protocolCounts.size} 种审查协议；已按 ${protocol} 导出，其他协议拒稿不能混入本清单。`);
    }
    for (const record of universe) {
        const lines = record.issues.map((issue, index) => {
            const severity = String(issue && issue.severity || '?');
            const type = String(issue && issue.type || '?');
            const description = String(issue && issue.description || '').replace(/\s+/g, ' ').slice(0, 60);
            return `#${index} ${severity}/${type}：${description}`;
        });
        const ordinals = ordinalsByPaper.get(record.paperId);
        todo.push(`失败 ${record.failureSha256}（${record.paperId}，页面 ${record.path}，${record.issues.length} 条 issue；`
            + (ordinals && ordinals.length
                ? `原生成该论文图片序号 ${ordinals.join(', ')}，须人工确认目标图`
                : '原生成没有该论文的 figure-N.png 图片记录，图号须人工确认')
            + `）：${lines.join('；')}`);
    }

    const manifest = {
        ...codec.recordHeader(CONFERENCE_MANIFEST, CONFERENCE_MANIFEST),
        conferenceId: located.conferenceId,
        processId: options.process,
        baseGenerationSha256: generation.value.generationSha256,
        baseGenerationFileSha256: generation.sha256,
        reviewProtocolSha256: protocol,
        imageFailureUniverse: universe.map(record => ({ failureSha256: record.failureSha256, routes: [] })),
        members: universe.map(record => ({
            paperId: record.paperId,
            figureOrdinal: null,
            imagePath: null,
            imageSha256: null,
            imageSize: null,
            pagePath: record.path,
            pageSha256: record.sha256,
            analysisSha256: null,
            sourceSnapshotSha256: null,
            reviewFailureSha256: record.failureSha256,
            figureUrl: null,
            sourceDomSha256: null,
            readerArticleSha256: null,
            readerPlanSha256: null
        })),
        _todo: todo
    };

    return {
        kind: options.kind, out: options.out, runtimeRoot: options.runtimeRoot,
        conferenceId: located.conferenceId, processId: options.process, reviewProtocolSha256: protocol,
        baseGenerationSha256: manifest.baseGenerationSha256, baseGenerationFileSha256: manifest.baseGenerationFileSha256,
        counts: {
            failureFilesRead: records.length,
            imageContentFailures: imageContent.length,
            universe: universe.length,
            members: manifest.members.length,
            excludedOtherStage: otherStage,
            excludedUnmatchedPage: unmatchedPage,
            excludedOtherProtocol: matched.length - universe.length,
            skippedNonFailureFiles: skippedNames.length
        },
        manifest, todo
    };
}

// ---- 历史视觉处置 ---------------------------------------------------------

function sealedRewritePlan(filename) {
    const loaded = readJson(filename, '直接重写计划', MAX_LARGE_JSON_BYTES);
    const value = loaded.value;
    const body = { ...value };
    delete body.planSha256;
    if (!SHA_RE.test(value.planSha256 || '') || stableHash(body) !== value.planSha256) {
        fail(`直接重写计划自身 SHA 不闭合：${filename}`);
    }
    return { ...loaded, value };
}

function exportHistorical(options) {
    const publicationsRoot = path.join(options.runtimeRoot, 'historical-direct-publications');
    let publicationPlan = null;
    const planFile = path.join(publicationsRoot, options.publication, 'plan.json');
    let publicationPlanMissing = null;
    try {
        requireDirectory(publicationsRoot, '历史发布根目录');
        publicationPlan = readJson(planFile, '发布计划', MAX_LARGE_JSON_BYTES);
    } catch (error) {
        if (options.planFile === undefined) throw error;
        publicationPlanMissing = error.message;
    }

    let planSha256 = null;
    let scope = null;
    let original = null;
    if (publicationPlan) {
        const value = publicationPlan.value;
        const body = { ...value };
        delete body.planSha256;
        if (!SHA_RE.test(value.planSha256 || '') || stableHash(body) !== value.planSha256) {
            fail(`发布计划自身 SHA 不闭合：${planFile}`);
        }
        if (value.publicationId !== options.publication) fail(`发布计划不属于发布 ${options.publication}`);
        if (!codec.hasValidHeader(value, PLAN_CONTRACT)) fail(`发布计划格式不合法：${planFile}`);
        const producer = value.authorityProof && value.authorityProof.plan;
        if (!producer || !SHA_RE.test(producer.planSha256 || '') || !SHA_RE.test(producer.fileSha256 || '')) {
            fail('发布计划没有绑定原直接重写计划的 SHA，无法推导 disposition 的 planSha256');
        }
        // 旧计划可能没有范围字段；validatePlan 同样把缺失当作全历史。
        const rawScope = value.publicationScope === undefined ? 'full-history' : value.publicationScope;
        const selected = value.selectedPaperIds === undefined ? [] : value.selectedPaperIds;
        if (!['full-history', 'selected-sample'].includes(rawScope)) fail('发布计划的 publicationScope 不合法');
        if (!Array.isArray(selected)) fail('发布计划的 selectedPaperIds 不是数组');
        scope = rawScope === 'selected-sample' ? 'selected-sample-publication' : 'full-history-publication';
        if ((rawScope === 'selected-sample') !== (selected.length > 0)) {
            fail('发布计划的 publicationScope 与 selectedPaperIds 不一致');
        }
        if (value.visualDisposition && value.visualDisposition.planSha256 !== producer.planSha256) {
            fail('发布计划中已绑定的视觉处置与本计划的生产者 SHA 不一致');
        }
        if (value.visualDisposition) {
            original = { mode: value.visualDisposition.mode, requestedBy: value.visualDisposition.requestedBy };
        }
        planSha256 = producer.planSha256;
    }
    if (options.planFile) {
        const rewrite = sealedRewritePlan(options.planFile);
        if (planSha256 !== null && planSha256 !== rewrite.value.planSha256) {
            fail('发布计划与 --plan-file 指向的直接重写计划不是同一份');
        }
        planSha256 = rewrite.value.planSha256;
    }
    if (planSha256 === null) fail('缺少可推导 planSha256 的来源：发布计划或 --plan-file');

    const todo = [
        '`_todo` 只是人工注释；补齐后必须删除整个字段，否则视觉处置校验会因未知字段整批拒绝。',
        'mode 必须由人明确声明：excluded 表示用户明确限定本次只发布正文、不含视觉任务；waived 表示用户明确豁免视觉。'
            + '“重写全历史”本身不授予任何一种处置。',
        'requestedBy 必须与 mode 对应：waived 只能是 user，excluded 只能是 system-contract；它只是范围声明，不能代替用户授权。',
        'reason 必须是真实范围说明（至少 10 个字符），不能照抄示例文字或把示例当授权。',
        'createdAt 必须是本次人工声明的 ISO 时间；不要用导出时间冒充声明时间。',
        'dispositionSha256 必须在补齐全部字段后用键排序 JSON 的 SHA-256 封口，不能手填随机值。'
    ];
    if (scope === null) {
        todo.push('scope 无法从 --plan-file 推导，必须按实际发布范围填 full-history-publication 或 selected-sample-publication。');
    }
    if (original) {
        todo.push(`发布计划中已嵌入原视觉处置（mode=${original.mode}，requestedBy=${original.requestedBy}）；`
            + '那只是原规划记录，不能据此重复授权，本次仍须人工重新声明。');
    }
    if (publicationPlanMissing) {
        todo.push(`未找到发布计划（${publicationPlanMissing}）；scope 只能由人按实际范围确认。`);
    }

    const skeleton = {
        ...codec.recordHeader(DISPOSITION_CONTRACT, DISPOSITION_CONTRACT),
        planSha256,
        scope,
        mode: null,
        reason: null,
        requestedBy: null,
        createdAt: null,
        dispositionSha256: null,
        _todo: todo
    };

    return {
        kind: options.kind, out: options.out, runtimeRoot: options.runtimeRoot,
        publication: options.publication, planSha256, scope,
        counts: { planSha256: planSha256 ? 1 : 0, scope: scope ? 1 : 0, pendingHumanFields: 5 },
        manifest: skeleton, todo
    };
}

// ---- 声明式路由绑定（conference:figures:bind） ----------------------------

function assertSelfHash(record, field, label, rawBytes = null) {
    const declared = record?.[field];
    if (!SHA_RE.test(declared || '')) fail(`${label}缺少合法的 ${field}`);
    const body = structuredClone(record);
    delete body[field];
    if (stableHash(body) === declared) return;
    if (rawBytes) {
        try {
            if (pythonStableHashFromRaw(rawBytes, [field]) === declared) return;
        } catch {
            // 回落到原错误
        }
    }
    fail(`${label}的 ${field} 自校验失败`);
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveGenerationForBind(publications, options, plan) {
    if (options.fromGeneration) {
        const loaded = readJson(options.fromGeneration, '封存 generation.json', MAX_LARGE_JSON_BYTES);
        assertSelfHash(loaded.value, 'generationSha256', '封存 generation.json');
        const conferenceId = options.conferenceId || plan?.conferenceId || loaded.value.conferenceId;
        const processId = options.processId || plan?.processId || loaded.value.processId;
        if (!CONFERENCE_RE.test(conferenceId || '') || !UUID_RE.test(processId || '')) {
            fail('无法从参数或 --from-generation 确定合法 conferenceId 与 processId');
        }
        const checked = sealedGeneration(options.fromGeneration, conferenceId, processId);
        if (plan?.baseGenerationSha256 && checked.value.generationSha256 !== plan.baseGenerationSha256) {
            fail('--from-generation 的 generationSha256 与路由计划 baseGenerationSha256 不一致');
        }
        return { conferenceId, processId, generation: checked };
    }
    const conferenceId = options.conferenceId || plan?.conferenceId;
    const processId = options.processId || plan?.processId;
    if (!CONFERENCE_RE.test(conferenceId || '') || !UUID_RE.test(processId || '')) {
        fail('绑定模式须提供 --conference 与 --process-id（或在 --bind-routes 中声明，或提供 --from-generation）');
    }
    const pubDir = path.join(publications, conferenceId, processId);
    requireDirectory(pubDir, '会议发布流程目录');
    const targetSha = plan?.baseGenerationSha256 || null;
    if (targetSha) {
        if (!SHA_RE.test(targetSha)) fail('路由计划 baseGenerationSha256 格式非法');
        const candidates = fs.readdirSync(pubDir)
            .filter(name => name === 'generation.json' || /^generation\.superseded-[a-f0-9]{12}\.json$/.test(name))
            .sort();
        for (const name of candidates) {
            const candidatePath = path.join(pubDir, name);
            const loaded = readJson(candidatePath, `生成记录 ${name}`, MAX_LARGE_JSON_BYTES);
            if (loaded.value.generationSha256 === targetSha) {
                return { conferenceId, processId, generation: sealedGeneration(candidatePath, conferenceId, processId) };
            }
        }
        fail(`发布目录中找不到 baseGenerationSha256=${targetSha} 对应的生成记录`);
    }
    const generationPath = path.join(pubDir, 'generation.json');
    return { conferenceId, processId, generation: sealedGeneration(generationPath, conferenceId, processId) };
}

function validateBoundManifestSelfCheck(manifest, { hasPreviousView = null } = {}) {
    if (Object.hasOwn(manifest, '_todo')) fail('绑定清单不能包含 _todo');
    if (!codec.hasValidHeader(manifest, CONFERENCE_MANIFEST)) fail('绑定清单 contract/schemaFingerprint 非法');
    if (!CONFERENCE_RE.test(manifest.conferenceId || '') || !UUID_RE.test(manifest.processId || '')) {
        fail('绑定清单 conferenceId 或 processId 非法');
    }
    if (!SHA_RE.test(manifest.baseGenerationSha256 || '') || !SHA_RE.test(manifest.baseGenerationFileSha256 || '')
        || !SHA_RE.test(manifest.reviewProtocolSha256 || '')) {
        fail('绑定清单缺少合法 generation 或 protocol SHA');
    }
    if (hasPreviousView === false && Object.hasOwn(manifest, 'reviewBatchSha256')) {
        fail('非累计基础生成清单不得携带 reviewBatchSha256（批次 SHA 仅用于累计父视图）');
    }
    if (hasPreviousView === true && !SHA_RE.test(manifest.reviewBatchSha256 || '')) {
        fail('累计出版视图清单必须携带合法的 reviewBatchSha256');
    }
    if (!Array.isArray(manifest.imageFailureUniverse)
        || (manifest.imageFailureUniverse.length === 0 && hasPreviousView !== true)) {
        fail('绑定清单 imageFailureUniverse 不能为空');
    }
    const expectedKeys = new Set();
    for (const entry of manifest.imageFailureUniverse) {
        if (!SHA_RE.test(entry?.failureSha256 || '') || !Array.isArray(entry.routes) || entry.routes.length === 0) {
            fail('绑定清单 imageFailureUniverse 条目不完整');
        }
        for (const route of entry.routes) {
            if (PUBLICATION_VIEW_KINDS.has(route.kind)) {
                for (const ordinal of route.figureOrdinals || []) {
                    expectedKeys.add(`${entry.failureSha256}:${ordinal}`);
                }
            }
        }
    }
    const actualKeys = new Set();
    for (const member of manifest.members || []) {
        const sortedActual = Object.keys(member).sort().join(',');
        const sortedExpected = MEMBER_FIELDS.slice().sort().join(',');
        if (sortedActual !== sortedExpected) fail(`成员字段集合不匹配：${member.paperId}`);
        for (const field of MEMBER_FIELDS) {
            if (member[field] === null || member[field] === undefined || member[field] === '') {
                fail(`成员 ${member.paperId} 存在未填充字段：${field}`);
            }
        }
        for (const shaField of ['imageSha256', 'pageSha256', 'analysisSha256', 'sourceSnapshotSha256',
            'reviewFailureSha256', 'sourceDomSha256', 'readerArticleSha256', 'readerPlanSha256']) {
            if (!SHA_RE.test(member[shaField])) fail(`成员 ${member.paperId} 字段 ${shaField} 不是合法 SHA-256`);
        }
        const key = `${member.reviewFailureSha256}:${member.figureOrdinal}`;
        if (actualKeys.has(key)) fail(`成员重复绑定同一图号：${key}`);
        actualKeys.add(key);
    }
    const expectedSorted = [...expectedKeys].sort();
    const actualSorted = [...actualKeys].sort();
    if (JSON.stringify(expectedSorted) !== JSON.stringify(actualSorted)) {
        fail('绑定清单 members 与 imageFailureUniverse 的图片展示路由不一一对应');
    }
}

function bindConferenceFigures(options) {
    const { relocatePathWithinRoot } = require('./lib/repo-rename-path.js');
    const publications = path.join(options.runtimeRoot, 'conference-publications');
    requireDirectory(publications, '会议发布根目录');
    const failureDirectory = path.join(publications, 'page-review-failures');
    requireDirectory(failureDirectory, '页面审查失败目录');

    const plan = options.bindRoutes ? readJson(options.bindRoutes, '声明式图片路由计划').value : null;
    const { conferenceId, processId, generation } = resolveGenerationForBind(publications, options, plan);
    const genValue = generation.value;

    const processDir = path.join(options.runtimeRoot, 'conference-processes', processId);
    const stateLoaded = readJson(path.join(processDir, 'state.json'), '会议进程 state.json', MAX_LARGE_JSON_BYTES);
    assertSelfHash(stateLoaded.value, 'stateSha256', '会议进程 state.json');
    const state = stateLoaded.value;
    if (state.status !== 'complete' || !Object.values(state.items || {}).length
        || !Object.values(state.items || {}).every(item => item?.status === 'complete')) {
        fail('目标会议进程尚未处于完整 complete 状态');
    }

    const pagesByPath = new Map();
    for (const file of genValue.files || []) {
        if (file && ['paper', 'aggregate'].includes(file.kind) && typeof file.path === 'string') {
            pagesByPath.set(file.path, file);
        }
    }

    const previousView = genValue.figurePublicationView || null;
    const rawFiles = previousView?.rawFiles || genValue.files || [];
    const rawImageFiles = previousView?.rawImageFiles || genValue.imageFiles || [];

    let batchDoc = null;
    let protocol = options.reviewProtocolSha || null;
    let rows = [];
    if (options.batchSha) {
        const batchPath = path.join(publications, 'page-review-batch-failures', `${options.batchSha}.json`);
        const batchLoaded = readJson(batchPath, '整批审查失败记录', MAX_LARGE_JSON_BYTES);
        batchDoc = batchLoaded.value;
        assertSelfHash(batchDoc, 'batchSha256', '整批审查失败记录', batchLoaded.bytes);
        if (batchDoc.batchSha256 !== options.batchSha || batchDoc.status !== 'blocked') {
            fail('整批审查失败记录不是已结算的 blocked 记录');
        }
        if (!Array.isArray(batchDoc.pages) || batchDoc.pages.length !== pagesByPath.size) {
            fail('整批审查记录页面数量与 generation.json 不一致');
        }
        for (const row of batchDoc.pages) {
            const page = pagesByPath.get(row.path);
            if (!page || page.sourceSha256 !== row.sha256) {
                fail(`整批审查记录页面字节与 generation.json 不一致：${row.path}`);
            }
        }
        protocol = protocol || batchDoc.protocol;
        if (protocol !== batchDoc.protocol) fail('--review-protocol-sha 与审查批次 protocol 不一致');
        rows = batchDoc.pages.filter(row => (
            row.passed === false && row.stage === 'image' && row.failureKind === 'content' && row.completed === true
        )).sort((a, b) => a.failureSha256.localeCompare(b.failureSha256));
    } else {
        if (previousView) fail('累计出版视图必须提供 --batch-sha 绑定父审查批次');
        const records = [];
        for (const entry of fs.readdirSync(failureDirectory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!FAILURE_FILE_RE.test(entry.name)) continue;
            if (!entry.isFile() || entry.isSymbolicLink()) fail(`失败记录不是普通文件：${entry.name}`);
            records.push(loadFailureRecord(path.join(failureDirectory, entry.name), entry.name.slice(0, -'.json'.length)));
        }
        const matched = records.filter(record => {
            if (record.stage !== 'image' || record.failureKind !== 'content'
                || record.completed !== true || record.passed !== false) return false;
            const page = pagesByPath.get(record.path);
            return Boolean(page && page.kind === 'paper' && page.sourceSha256 === record.sha256
                && page.paperId === record.paperId);
        });
        if (!matched.length) fail('原生成页面中没有匹配的图片内容拒稿');
        const protocols = [...new Set(matched.map(r => r.protocol))];
        if (!protocol) {
            if (protocols.length !== 1) fail(`命中多种审查协议，请传 --review-protocol-sha：${protocols.join(', ')}`);
            protocol = protocols[0];
        }
        rows = matched.filter(r => r.protocol === protocol)
            .sort((a, b) => a.failureSha256.localeCompare(b.failureSha256));
    }

    if (!rows.length && (!plan || !previousView || !options.batchSha)) {
        fail('未找到任何待绑定的图片内容拒稿');
    }

    // 仅传 --from-generation 而未传 --bind-routes 时，自动预填全部可推导 SHA 的草稿预览（不猜图号）。
    if (!plan) {
        const analysisRoot = path.join(options.runtimeRoot, 'conference-analysis-executions');
        const prefilledMembers = [];
        for (const row of rows) {
            const item = state.items[row.paperId];
            if (!item) fail(`论文不在 state.json 中：${row.paperId}`);
            const analysisPath = path.join(analysisRoot, item.analysisRunId, 'analysis.json');
            const analysisLoaded = readJson(analysisPath, `分析文件 ${item.analysisRunId}`, MAX_LARGE_JSON_BYTES);
            if (analysisLoaded.sha256 !== item.analysisProof?.analysisSha256) {
                fail(`分析文件 SHA 与 state.json 不一致：${row.paperId}`);
            }
            const paper = analysisLoaded.value.papers[0];
            prefilledMembers.push({
                paperId: row.paperId,
                figureOrdinal: null,
                imagePath: null,
                imageSha256: null,
                imageSize: null,
                pagePath: row.path,
                pageSha256: row.sha256,
                analysisSha256: analysisLoaded.sha256,
                sourceSnapshotSha256: item.analysisProof.sourceSnapshotSha256,
                reviewFailureSha256: row.failureSha256,
                figureUrl: null,
                sourceDomSha256: null,
                readerArticleSha256: sha256(Buffer.from(paper.apiReaderArticle, 'utf8')),
                readerPlanSha256: paper.apiReaderPlanSha256
            });
        }
        const draftManifest = {
            ...codec.recordHeader(CONFERENCE_MANIFEST, CONFERENCE_MANIFEST),
            conferenceId,
            processId,
            baseGenerationSha256: genValue.generationSha256,
            baseGenerationFileSha256: generation.sha256,
            reviewProtocolSha256: protocol,
            ...(previousView && options.batchSha ? { reviewBatchSha256: options.batchSha } : {}),
            imageFailureUniverse: rows.map(r => ({ failureSha256: r.failureSha256, routes: [] })),
            members: prefilledMembers,
            _todo: ['已从封存 generation.json 与 analysis.json 预填页面/分析/Reader SHA；请结合 --bind-routes 完成完整路由绑定。']
        };
        let written = null;
        if (options.apply) {
            written = writeSkeleton({ out: options.out, manifest: draftManifest });
        }
        return {
            mode: 'bind-prefill',
            applied: Boolean(written),
            dryRun: !written,
            out: options.out,
            written,
            conferenceId,
            processId,
            baseGenerationSha256: genValue.generationSha256,
            baseGenerationFileSha256: generation.sha256,
            reviewProtocolSha256: protocol,
            counts: { failureCount: rows.length, members: prefilledMembers.length },
            todo: draftManifest._todo,
            manifest: draftManifest
        };
    }

    const geometryRoutes = plan.knownGeometryOnly || {};
    const maintenanceSet = new Set(Array.isArray(plan.readerMaintenance) ? plan.readerMaintenance : []);
    const reanalysisSet = new Set(Array.isArray(plan.reviewReanalysis) ? plan.reviewReanalysis : []);
    const protocolRoutes = plan.protocolReplay || {};
    const unresolvedRoutes = plan.unresolved || {};

    const groups = [
        Object.keys(geometryRoutes),
        [...maintenanceSet],
        [...reanalysisSet],
        Object.keys(protocolRoutes),
        Object.keys(unresolvedRoutes)
    ];
    const allPlanned = groups.flat();
    const plannedSet = new Set(allPlanned);
    if (plannedSet.size !== allPlanned.length) {
        fail('路由计划中同一 failureSha256 出现在多个路由分类中');
    }
    const actualFailureSet = new Set(rows.map(r => r.failureSha256));
    if (plannedSet.size !== actualFailureSet.size || [...actualFailureSet].some(sha => !plannedSet.has(sha))) {
        fail('路由计划覆盖的失败集合与当前完整图片拒稿集合不一致，拒绝静默遗漏或越界');
    }

    if (reanalysisSet.size > 0 && !previousView) {
        fail('上游重分析路由（reviewReanalysis）只能用于最新累计已审视图，非累计基础生成不允许使用');
    }

    let maintenanceLoaded = null;
    if (maintenanceSet.size > 0) {
        if (!options.maintenance) fail('存在 readerMaintenance 路由，必须通过 --maintenance 指定真实维护清单');
        maintenanceLoaded = readJson(options.maintenance, 'Reader 维护清单');
        assertSelfHash(maintenanceLoaded.value, 'manifestSha256', 'Reader 维护清单');
        if (maintenanceLoaded.value.processId !== processId) fail('维护清单 processId 不一致');
        if (options.batchSha && maintenanceLoaded.value.reviewBatchSha256 !== options.batchSha) {
            fail('维护清单 reviewBatchSha256 与 --batch-sha 不一致');
        }
    }

    const analysisRoot = path.join(options.runtimeRoot, 'conference-analysis-executions');
    const universe = [];
    const members = [];

    for (const row of rows) {
        const failureSha = row.failureSha256;
        const paperId = row.paperId;
        const failurePath = path.join(failureDirectory, `${failureSha}.json`);
        const failureRecord = loadFailureRecord(failurePath, failureSha);
        const issues = failureRecord.issues;

        if (Object.hasOwn(protocolRoutes, failureSha)) {
            const details = protocolRoutes[failureSha];
            const proofLoaded = readJson(details.evidencePath, `protocol-replay 证据 (${paperId})`);
            if (proofLoaded.sha256 !== details.evidenceSha256) fail(`protocol-replay 证据 SHA 不闭合：${paperId}`);
            const proof = proofLoaded.value;
            if (details.paperId !== paperId || proof.paperId !== paperId
                || proof.priorFailureSha256 !== failureSha || proof.priorPageSha256 !== row.sha256
                || proof.baseGenerationSha256 !== genValue.generationSha256
                || proof.priorProtocolSha256 !== protocol || proof.doesNotGrantReviewPass !== true) {
                fail(`protocol-replay 证据绑定与当前失败/生成记录不一致：${paperId}`);
            }
            const errorIndices = issues.flatMap((issue, i) => (
                String(issue?.severity || '').toLowerCase() === 'error' ? [i] : []
            ));
            if (errorIndices.length !== 1 || errorIndices[0] !== details.issueIndex) {
                fail(`protocol-replay issueIndex 与实际 error 列表不匹配：${paperId}`);
            }
            universe.push({
                failureSha256: failureSha,
                routes: issues.map((_, i) => (
                    i === details.issueIndex
                        ? { issueIndex: i, kind: 'protocol-replay', evidencePath: details.evidencePath, evidenceSha256: proofLoaded.sha256 }
                        : { issueIndex: i, kind: 'nonblocking-observation' }
                ))
            });
            continue;
        }

        if (maintenanceSet.has(failureSha)) {
            const mDoc = maintenanceLoaded.value;
            const entry = (mDoc.imageClassifications || []).find(item => item.failureSha256 === failureSha);
            if (!entry) fail(`维护清单缺少图片分类记录：${failureSha}`);
            const evidencePath = path.join(path.dirname(options.maintenance), 'classifications', `${entry.classificationSha256}.json`);
            const evidenceLoaded = readJson(evidencePath, `图片分类证据 ${entry.classificationSha256}`);
            if (evidenceLoaded.sha256 !== entry.classificationFileSha256 || evidenceLoaded.value.kind !== 'reader-semantic') {
                fail(`图片分类证据 SHA 或 kind 不合法：${paperId}`);
            }
            const member = (mDoc.members || []).find(m => m.paperId === paperId);
            const item = state.items[paperId];
            if (!member || member.failureSha256 !== failureSha || !item
                || item.analysisRunId === member.parentExecutionId
                || item.textMaintenanceAdoption?.manifestSha256 !== mDoc.manifestSha256) {
                fail(`reader-maintenance 路由尚未采纳新 Reader 维护结果：${paperId}`);
            }
            const semantic = {
                kind: 'reader-maintenance',
                evidencePath,
                evidenceSha256: evidenceLoaded.sha256,
                maintenanceManifestPath: options.maintenance,
                maintenanceManifestSha256: maintenanceLoaded.sha256
            };
            universe.push({
                failureSha256: failureSha,
                routes: issues.map((issue, idx) => (
                    String(issue?.severity || '').toLowerCase() === 'error'
                        ? { issueIndex: idx, ...semantic }
                        : { issueIndex: idx, kind: 'nonblocking-observation' }
                ))
            });
            continue;
        }

        if (reanalysisSet.has(failureSha)) {
            const item = state.items[paperId];
            const receipt = item?.reviewReanalysisAdoption;
            if (!receipt || receipt.reviewFailureSha256 !== failureSha || receipt.newExecutionId !== item.analysisRunId) {
                fail(`review-reanalysis 路由缺少已采纳的审查重分析回执：${paperId}`);
            }
            const receiptLoaded = readJson(path.join(processDir, receipt.receiptFile), `重分析采纳回执 ${paperId}`);
            assertSelfHash(receiptLoaded.value, 'receiptSha256', `重分析采纳回执 ${paperId}`);
            if (receiptLoaded.value.receiptSha256 !== receipt.receiptSha256
                || receiptLoaded.value.paperId !== paperId
                || receiptLoaded.value.reviewFailureSha256 !== failureSha) {
                fail(`重分析采纳回执身份与失败记录不一致：${paperId}`);
            }
            const semantic = {
                kind: 'review-reanalysis',
                adoptionReceiptSha256: receipt.receiptSha256,
                adoptionReceiptFile: receipt.receiptFile
            };
            universe.push({
                failureSha256: failureSha,
                routes: issues.map((issue, idx) => (
                    String(issue?.severity || '').toLowerCase() === 'error'
                        ? { issueIndex: idx, ...semantic }
                        : { issueIndex: idx, kind: 'nonblocking-observation' }
                ))
            });
            continue;
        }

        if (Object.hasOwn(unresolvedRoutes, failureSha)) {
            const spec = unresolvedRoutes[failureSha];
            const byIssue = spec?.byIssue || {};
            universe.push({
                failureSha256: failureSha,
                routes: issues.map((issue, idx) => {
                    if (Object.hasOwn(byIssue, String(idx))) {
                        const reason = String(byIssue[String(idx)] || '').trim();
                        if (!reason) fail(`unresolved 路由缺少原因：${paperId}#${idx}`);
                        return { issueIndex: idx, kind: 'unresolved', reason };
                    }
                    if (String(issue?.severity || '').toLowerCase() === 'error') {
                        fail(`unresolved 路由遗漏 error issue#${idx}：${paperId}`);
                    }
                    return { issueIndex: idx, kind: 'nonblocking-observation' };
                })
            });
            continue;
        }

        const instructions = geometryRoutes[failureSha];
        const displayMode = instructions?.kind || 'source-complete-page';
        if (!PUBLICATION_VIEW_KINDS.has(displayMode)) {
            fail(`未知图片展示路由类型 ${displayMode}（${paperId}）`);
        }
        if (instructions.paperId !== paperId) {
            fail(`路由计划 paperId (${instructions.paperId}) 与失败记录 (${paperId}) 不一致`);
        }
        const errorIndices = new Set(issues.flatMap((issue, i) => (
            String(issue?.severity || '').toLowerCase() === 'error' ? [i] : []
        )));
        const byIssue = new Map();
        for (const [k, ordinals] of Object.entries(instructions.byIssue || {})) {
            const idx = Number(k);
            if (!Number.isInteger(idx) || !Array.isArray(ordinals) || ordinals.length === 0
                || !ordinals.every(o => Number.isInteger(o) && o >= 1)) {
                fail(`路由计划 byIssue 格式非法：${paperId}`);
            }
            byIssue.set(idx, ordinals);
        }
        if (byIssue.size !== errorIndices.size || [...errorIndices].some(idx => !byIssue.has(idx))) {
            fail(`路由计划 byIssue 未精确覆盖全部 error issue：${paperId}`);
        }

        let cropEvidence = null;
        if (displayMode === 'crop') {
            if (!instructions.evidencePath || !SHA_RE.test(instructions.evidenceSha256 || '')) {
                fail(`crop 路由必须提供 evidencePath 与 evidenceSha256：${paperId}`);
            }
            const loadedEv = readRegular(instructions.evidencePath, `crop 分类证据 ${paperId}`);
            if (loadedEv.sha256 !== instructions.evidenceSha256) fail(`crop 分类证据 SHA 不闭合：${paperId}`);
            cropEvidence = { evidencePath: instructions.evidencePath, evidenceSha256: loadedEv.sha256 };
        }

        universe.push({
            failureSha256: failureSha,
            routes: issues.map((_, idx) => {
                if (!byIssue.has(idx)) return { issueIndex: idx, kind: 'nonblocking-observation' };
                return {
                    issueIndex: idx,
                    kind: displayMode,
                    figureOrdinals: byIssue.get(idx),
                    ...(cropEvidence || {})
                };
            })
        });

        const item = state.items[paperId];
        if (!item) fail(`论文不在 state.json 中：${paperId}`);
        const analysisLoaded = readJson(path.join(analysisRoot, item.analysisRunId, 'analysis.json'),
            `分析结果 ${item.analysisRunId}`, MAX_LARGE_JSON_BYTES);
        if (analysisLoaded.sha256 !== item.analysisProof?.analysisSha256) {
            fail(`分析结果磁盘 SHA 与 state.json 不一致：${paperId}`);
        }
        const paper = analysisLoaded.value.papers?.[0];
        if (!paper) fail(`分析结果缺少 papers[0]：${paperId}`);

        const rawPage = rawFiles.find(file => file.kind === 'paper' && file.paperId === paperId);
        if (!rawPage || rawPage.sourceSha256 !== item.pageProof?.contentSha256) {
            fail(`原始页面 SHA 与 state.json pageProof 不一致：${paperId}`);
        }
        const page = pagesByPath.get(row.path);
        const pageSourcePath = relocatePathWithinRoot(page.sourcePath, options.runtimeRoot) || path.resolve(page.sourcePath);
        const publishedLoaded = readRegular(pageSourcePath, `送审页面 ${page.path}`);
        if (publishedLoaded.sha256 !== row.sha256) {
            fail(`送审页面磁盘字节 SHA 与失败记录不一致：${page.path}`);
        }
        const publishedText = publishedLoaded.bytes.toString('utf8');

        const uniqueOrdinals = [...new Set([...byIssue.values()].flat())].sort((a, b) => a - b);
        for (const ordinal of uniqueOrdinals) {
            const figure = (paper.apiReaderFigures || []).find(f => f.ordinal === ordinal);
            if (!figure) fail(`论文 ${paperId} 的 apiReaderFigures 缺少 figureOrdinal=${ordinal}`);
            const originalImage = rawImageFiles.find(img => (
                img.paperId === paperId && String(img.path || '').endsWith(`/figure-${ordinal}.png`)
            ));
            if (!originalImage) fail(`原生成 rawImageFiles 缺少 ${paperId} figure-${ordinal}.png`);
            if (figure.assetSha256 !== originalImage.sourceSha256 || figure.assetBytes !== originalImage.size) {
                fail(`论文 ${paperId} figure-${ordinal} 像素 SHA 或大小与原生成不一致`);
            }
            const prevDerivations = (previousView?.nodeDerivation?.derivations || []).filter(d => (
                d.paperId === paperId && d.figureOrdinal === ordinal
            ));
            const priorPath = prevDerivations.length ? prevDerivations[0].newImagePath : originalImage.path;
            const imgRefRe = new RegExp(`!\\[[^\\r\\n]*?\\]\\(https://[^\\s<>\\)\\]]+/${escapeRegExp(priorPath)}\\)`, 'g');
            if ((publishedText.match(imgRefRe) || []).length !== 1) {
                fail(`送审页面中未唯一引用目标图路径 ${priorPath}（${paperId}）`);
            }
            members.push({
                paperId,
                figureOrdinal: ordinal,
                imagePath: originalImage.path,
                imageSha256: originalImage.sourceSha256,
                imageSize: originalImage.size,
                pagePath: page.path,
                pageSha256: page.sourceSha256,
                analysisSha256: analysisLoaded.sha256,
                sourceSnapshotSha256: item.analysisProof.sourceSnapshotSha256,
                reviewFailureSha256: failureSha,
                figureUrl: figure.url,
                sourceDomSha256: figure.sourceDomSha256,
                readerArticleSha256: sha256(Buffer.from(paper.apiReaderArticle, 'utf8')),
                readerPlanSha256: paper.apiReaderPlanSha256
            });
        }
    }

    const boundManifest = {
        ...codec.recordHeader(CONFERENCE_MANIFEST, CONFERENCE_MANIFEST),
        conferenceId,
        processId,
        baseGenerationFileSha256: generation.sha256,
        baseGenerationSha256: genValue.generationSha256,
        reviewProtocolSha256: protocol,
        ...(previousView && options.batchSha ? { reviewBatchSha256: options.batchSha } : {}),
        imageFailureUniverse: universe,
        members
    };

    validateBoundManifestSelfCheck(boundManifest, { hasPreviousView: Boolean(previousView) });

    let written = null;
    if (options.apply) {
        written = writeSkeleton({ out: options.out, manifest: boundManifest });
    }

    const nextCommand = options.out
        ? `npm run conference:publish:generate -- --conference-id ${conferenceId} --process-id ${processId} --figure-crop-manifest ${options.out} --figure-crop-base-sha ${genValue.generationSha256}`
        : `npm run conference:publish:generate -- --conference-id ${conferenceId} --process-id ${processId} --figure-crop-manifest <OUT_PATH.json> --figure-crop-base-sha ${genValue.generationSha256}`;

    return {
        mode: 'bind',
        applied: Boolean(written),
        dryRun: !written,
        out: options.out,
        written,
        conferenceId,
        processId,
        baseGenerationSha256: genValue.generationSha256,
        baseGenerationFileSha256: generation.sha256,
        reviewProtocolSha256: protocol,
        reviewBatchSha256: previousView ? (options.batchSha || null) : null,
        counts: {
            failureCount: rows.length,
            universe: universe.length,
            members: members.length
        },
        nextCommand,
        manifest: boundManifest
    };
}

// ---- 输出 -----------------------------------------------------------------

function assertOutputTarget(out) {
    if (path.extname(out) !== '.json') fail('--out 必须以 .json 结尾');
    const resolved = path.resolve(out);
    const directory = path.dirname(resolved);
    let info;
    try { info = fs.statSync(directory); } catch { fail(`输出目录不存在：${directory}`); }
    if (!info.isDirectory()) fail(`输出目录不是目录：${directory}`);
    // /tmp 之类可能是指向真实目录的符号链接，按真实路径判断生产目录。
    const realDirectory = fs.realpathSync(directory);
    const production = fs.realpathSync(path.join(ROOT, 'data'));
    const realOut = path.join(realDirectory, path.basename(resolved));
    if (realOut === production || realOut.startsWith(production + path.sep)) {
        fail(`拒绝把骨架写进生产数据目录：${realOut}`);
    }
    if (fs.existsSync(resolved)) fail(`输出文件已存在，拒绝覆盖：${resolved}`);
    return resolved;
}

function writeSkeleton(result) {
    const filename = assertOutputTarget(result.out);
    const bytes = Buffer.from(`${JSON.stringify(result.manifest, null, 2)}\n`, 'utf8');
    const descriptor = fs.openSync(filename,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    return filename;
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime('export-review-failure-manifest.js');
    const options = parseArgs(argv);
    if (options.help) { process.stdout.write(USAGE + '\n'); return { help: true }; }
    if (options.mode === 'bind') {
        return bindConferenceFigures(options);
    }
    const result = options.kind === 'conference-figure-crop' ? exportConference(options) : exportHistorical(options);
    const written = writeSkeleton(result);
    return { ...result, written };
}

// 只在真正作为命令运行时禁网；被测试 require 时不改写进程级网络实现。
function denyNetwork() {
    const denied = () => { throw new Error('清单骨架导出只读本地记录，不联网'); };
    require('node:net').Socket.prototype.connect = denied;
    require('node:net').connect = denied;
    require('node:net').createConnection = denied;
    require('node:tls').connect = denied;
    for (const name of ['node:http', 'node:https']) {
        require(name).request = denied;
        require(name).get = denied;
    }
    globalThis.fetch = denied;
}

module.exports = {
    main, parseArgs, parseBindArgs, exportConference, exportHistorical,
    bindConferenceFigures, validateBoundManifestSelfCheck,
    MEMBER_FIELDS, ROUTE_KINDS, USAGE
};

if (require.main === module) {
    try {
        denyNetwork();
        const result = main();
        if (!result.help) {
            if (result.mode === 'bind' || result.mode === 'bind-prefill') {
                const { manifest: _omit, ...summary } = result;
                console.log(JSON.stringify(summary, null, 2));
            } else {
                // 完整骨架只看文件；stdout 只报身份、计数和人工项条数，避免刷屏。
                const summary = { kind: result.kind, out: result.out, written: result.written,
                    conferenceId: result.conferenceId, processId: result.processId,
                    publication: result.publication, planSha256: result.planSha256, scope: result.scope,
                    reviewProtocolSha256: result.reviewProtocolSha256,
                    baseGenerationSha256: result.baseGenerationSha256,
                    counts: result.counts, todoCount: result.todo.length,
                    reminder: '骨架仍是未完成草稿：按文件内 _todo 人工补齐并删除 _todo 后才能用于校验。' };
                console.log(JSON.stringify(summary, null, 2));
            }
        }
    } catch (error) {
        console.error(`[export-review-failure-manifest] ${error.message}`);
        process.exitCode = 1;
    }
}
