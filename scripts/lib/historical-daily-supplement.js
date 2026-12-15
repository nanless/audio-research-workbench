'use strict';

// 从原始提交重放日更计划，只为缺失且身份可核实的独立页建立新队列。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const codec = require('./protocol-codec');
const crosswalk = require('./page-source-crosswalk');
const io = require('./historical-conference-page-projections');
const catalogApi = require('./historical-direct-rewrite-input-catalog');
const planner = require('./historical-direct-rewrite-plan');
const aggregate = require('./historical-direct-aggregate');
const primary = require('./historical-daily-primary-arxiv-binding');
const { writeImmutableFile } = require('./immutable-file');

const sha = (bytes, kind = 'sha256') => crypto.createHash(kind).update(bytes).digest('hex');
const fail = reason => { throw new Error('历史日更增补被拒绝，' + reason); };
function equal(left, right, reason) {
    if (io.stableHash(left) !== io.stableHash(right)) fail(reason);
}

function git(root, args, input) {
    return execFileSync('git', ['--no-lazy-fetch', '--no-replace-objects', '-C', root, ...args], {
        input, maxBuffer: 48 * 1024 * 1024, timeout: 60000,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
    });
}

function tree(root, commit) {
    const files = new Map();
    for (const record of git(root, ['ls-tree', '-rz', commit, '--', 'content/posts']).toString().split('\0')) {
        if (!record) continue;
        const hit = record.match(/^100644 blob ([a-f0-9]{40}|[a-f0-9]{64})\t(content\/posts\/[A-Za-z0-9._-]+\.md)$/u);
        if (!hit || files.has(hit[2])) fail('门户包含非规范页面路径、重复路径或非普通文件');
        files.set(hit[2], hit[1]);
    }
    return files;
}

// 按提交中的路径先核对对象身份，再分块读 blob。临时目录只放已核验的 Markdown，
// 仅供原计划的文件读取器使用，随后删除。原站点和旧运行目录都不写入。
function withFrozenPages(root, inventory, callback) {
    const { head, contentTreeOid, gitObjectFormat } = inventory.source;
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head) || !['sha1', 'sha256'].includes(gitObjectFormat)
        || git(root, ['cat-file', '-t', head]).toString().trim() !== 'commit'
        || git(root, ['rev-parse', head + ':content/posts']).toString().trim() !== contentTreeOid) {
        fail('冻结提交或文章树不匹配');
    }
    const files = tree(root, head);
    if (files.size !== inventory.pages.length) fail('冻结清单与提交的页面数量不符');
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'history-frozen-'));
    try {
        fs.mkdirSync(path.join(temp, 'content/posts'), { recursive: true, mode: 0o700 });
        for (let i = 0; i < inventory.pages.length;) {
            const batch = [];
            let size = 0;
            while (i < inventory.pages.length && batch.length < 256 && size < 24 * 1024 * 1024) {
                const page = inventory.pages[i++];
                if (!files.has(page.path) || files.get(page.path) !== page.gitBlobOid
                    || !Number.isSafeInteger(page.contentBytes) || page.contentBytes < 0
                    || page.contentBytes > 16 * 1024 * 1024) fail('页面路径、对象或文件大小与冻结记录不符');
                files.delete(page.path);
                batch.push(page);
                size += page.contentBytes;
            }
            const bytes = git(root, ['cat-file', '--batch'], batch.map(item => item.gitBlobOid + '\n').join(''));
            let start = 0;
            for (const p of batch) {
                const lineEnd = bytes.indexOf(10, start);
                if (lineEnd < 0 || bytes.toString('ascii', start, lineEnd) !== p.gitBlobOid + ' blob ' + p.contentBytes) {
                    fail('Git 对象类型或长度不符');
                }
                const body = bytes.subarray(lineEnd + 1, lineEnd + 1 + p.contentBytes);
                start = lineEnd + 2 + p.contentBytes;
                if (bytes[start - 1] !== 10 || sha(body) !== p.contentSha256
                    || sha(Buffer.concat([Buffer.from('blob ' + p.contentBytes + '\0'), body]), gitObjectFormat) !== p.gitBlobOid) {
                    fail('原始文章字节与冻结 SHA 不一致');
                }
                if (p.kind === 'paper') {
                    fs.writeFileSync(path.join(temp, p.path), body, { flag: 'wx', mode: 0o600 });
                }
            }
            if (start !== bytes.length) fail('Git 批量返回多余字节');
        }
        if (files.size) fail('冻结清单有遗漏');
        return callback(temp);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function deltaCatalog(full, parent, requested) {
    const parentIds = new Set(parent.queue.map(item => item.paperId));
    const gaps = new Map(parent.uncoveredFrozenPaperPages.map(page => [page.pageKey, page]));
    const bindings = full.dailyPrimaryArxivBindings.filter(binding => gaps.has(binding.pageKey));
    for (const binding of bindings) {
        const page = gaps.get(binding.pageKey);
        if (binding.mapping !== primary.WORKBENCH_MAPPING || page.scope.type !== 'daily'
            || binding.pagePath !== page.pagePath || binding.pageContentSha256 !== page.pageContentSha256
            || parentIds.has('arxiv:' + binding.arxivId)) fail('补选页面不是独立新增的工作台论文');
    }
    const ids = [...new Set(bindings.map(b => 'arxiv:' + b.arxivId))].sort();
    if (!ids.length) fail('没有可增补的工作台论文');
    equal([...requested].sort(), ids, '指定的论文必须恰好覆盖完整增补集合');
    const entries = full.entries.filter(item => !parentIds.has(item.paperId));
    equal(entries.map(e => e.paperId).sort(), ids, '新旧来源目录的差集包含非工作台身份');
    const n = bindings.length;
    return catalogApi.normalizeCatalog({ ...full,
        scopeBinding: { ...full.scopeBinding, arxivPageCount: n, singleArxivPageCount: 0, dailyPrimaryArxivBindingCount: n },
        summary: { ...full.summary, arxivPapers: ids.length, canonicalRecords: ids.length,
            arxivPages: n, singleArxivPages: 0, dailyPrimaryArxivBindings: n },
        entries, dailyPrimaryArxivBindings: bindings, dailyPrimaryArxivBindingSetSha256: io.stableHash(bindings)
    });
}

function joinedDays(inventory, parent, projection, extra) {
    const days = [...new Set(extra.projectedPages.map(page => page.scope.key))].sort();
    const seen = new Set(parent.queue.map(item => item.paperId));
    if (extra.queue.some(item => seen.has(item.paperId))) fail('增补计划重复了原论文');
    return days.map(key => {
        const cohort = projection.daily.find(day => day.key === key);
        if (!cohort) fail('原投影缺少日汇总 ' + key);
        const members = extra.projectedPages.filter(page => page.scope.key === key);
        const pageKeys = members.map(page => page.pageKey).sort();
        const paperIds = [...new Set(members.map(page => page.paperId))].sort();
        const required = inventory.pages.filter(page => page.kind === 'paper'
            && page.scope.type === 'daily' && page.scope.key === key).map(page => page.pageId).sort();
        equal([...cohort.requiredPageKeys, ...pageKeys].sort(), required, key + ' 的两份计划有重复、缺页或多余页面');
        return { key, aggregate: cohort.outputPage, originalPaperIds: cohort.requiredPaperIds,
            originalPageKeys: cohort.requiredPageKeys, supplementPaperIds: paperIds, supplementPageKeys: pageKeys };
    });
}

function currentPages(root, plan, selectedDates = null) {
    const current = git(root, ['rev-parse', 'HEAD']).toString().trim();
    const files = tree(root, current);
    const selected = page => selectedDates === null || selectedDates.includes(page.scope.key);
    for (const page of plan.projectedPages.filter(selected)) {
        const filename = path.join(root, page.pagePath);
        const { bytes, fileSha256 } = io.readStableFile(filename, '当前增补页');
        const hash = files.get(page.pagePath);
        if (!hash || sha(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes]),
            hash.length === 40 ? 'sha1' : 'sha256') !== hash || fileSha256 !== page.pageContentSha256) {
            fail('增补页与当前提交、工作树或冻结清单不一致');
        }
    }
    const queue = plan.queue.map(item => ({ ...item, pages: item.pages.filter(selected) })).filter(item => item.pages.length);
    planner.verifySelectedHistoricalIdentityLinks(queue, root, plan.dailyPrimaryArxivBindings);
    if (current !== git(root, ['rev-parse', 'HEAD']).toString().trim()) fail('核对期间门户 HEAD 已变化');
    return current;
}

function derive(options) {
    const { blogRoot } = options;
    io.safeDirectory(blogRoot, '门户目录');
    if (git(blogRoot, ['rev-parse', '--show-toplevel']).toString().trim() !== blogRoot) fail('门户必须是仓库根目录');
    const ledger = io.readStableJson(options.inventory, '原清单');
    const receipt = io.readStableJson(options.receipt, '原清单凭证');
    const inventory = crosswalk.validateHistoricalLedger(ledger.value);
    crosswalk.validateHistoricalReceipt(receipt.value, inventory, ledger.bytes, path.basename(options.inventory));
    if (!ledger.bytes.equals(io.prettyBytes(inventory)) || !receipt.bytes.equals(io.prettyBytes(receipt.value))) {
        fail('冻结清单或凭证不是规范字节');
    }
    const input = io.readStableJson(options.catalog, '原来源目录');
    const original = catalogApi.normalizeCatalog(input.value);
    const prior = io.readStableJson(options.plan, '原计划');
    const parent = planner.normalizePlan(prior.value);
    const projectionFile = io.readStableJson(options.projection, '原投影');
    const projection = aggregate.normalizeAggregateProjection(projectionFile.value, parent);
    if (original.inputs.length || original.scopeBinding.inventoryPath !== ledger.filename
        || original.scopeBinding.inventorySha256 !== ledger.fileSha256 || input.fileSha256 !== parent.catalogFileSha256
        || parent.queue.some(item => item.route.kind !== 'arxiv-fresh-fetch')) fail('原目录和计划不是同一冻结 arXiv 批次');
    equal(projection, aggregate.buildAggregateProjection({ plan: parent, inventory, arxivOnly: true }), '原投影无法重放');
    const { catalog, plan } = withFrozenPages(blogRoot, inventory, frozen => {
        const build = (catalog, catalogFileSha256) => planner.buildDirectRewritePlan({ inventory,
            catalog, catalogFileSha256, blogRoot: frozen });
        equal(build(original, input.fileSha256), parent, '原计划无法从冻结提交重建');
        const full = catalogApi.buildScopedCatalog({ inventoryFile: ledger, arxivOnly: true, blogRoot: frozen });
        const catalog = deltaCatalog(full, parent, options.paperIds);
        const plan = planner.normalizePlan(build(catalog, sha(catalogApi.prettyBytes(catalog))));
        if (plan.projectedPages.length !== catalog.dailyPrimaryArxivBindings.length
            || plan.unprojectedCatalogEntries.length || plan.projectedPages.some(p => p.mapping !== primary.WORKBENCH_MAPPING)) {
            fail('增补计划未精确覆盖新增页面');
        }
        return { catalog, plan };
    });
    const days = joinedDays(inventory, parent, projection, plan);

    const body = codec.record('historical-daily-supplement-admission', {
        planningOnly: true, inventoryFileSha256: ledger.fileSha256, receiptFileSha256: receipt.fileSha256,
        frozenHead: inventory.source.head, contentTreeOid: inventory.source.contentTreeOid,
        parentCatalogFileSha256: input.fileSha256, parentPlanFileSha256: prior.fileSha256, parentPlanSha256: parent.planSha256,
        parentProjectionFileSha256: projectionFile.fileSha256, parentProjectionSha256: projection.projectionSha256,
        catalogFileSha256: plan.catalogFileSha256, planSha256: plan.planSha256, planFileSha256: sha(io.prettyBytes(plan)), days
    });
    const admission = { ...body, admissionSha256: io.stableHash(body) };
    return { admission, plan, catalog };
}

// 发布器另行验证父计划成员、已发布页面和未选范围的合法变化。
// 本函数从冻结 Git 和双计划原文件重建成员关系，再核对本次选中的增补页。
function verifyAdmission({ admissionFile, planFile, projectionFile, supplementPlanFile, blogRoot, inventoryFile,
    receiptFile, catalogFile, supplementCatalogFile, selectedDates } = {}) {
    if (!Array.isArray(selectedDates) || !selectedDates.length || new Set(selectedDates).size !== selectedDates.length
        || selectedDates.some(value => typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value))) {
        fail('须指定非空、无重复的增补日期');
    }
    const loaded = io.readStableJson(admissionFile, '增补准入记录');
    const child = io.readStableJson(supplementPlanFile, '增补计划');
    const childCatalog = io.readStableJson(supplementCatalogFile, '增补目录');
    const paperIds = planner.normalizePlan(child.value).queue.map(item => item.paperId);
    const { admission, plan, catalog } = derive({ inventory: inventoryFile, receipt: receiptFile,
        catalog: catalogFile, plan: planFile, projection: projectionFile, blogRoot, paperIds });
    if (!loaded.bytes.equals(io.prettyBytes(admission)) || !child.bytes.equals(io.prettyBytes(plan))
        || !childCatalog.bytes.equals(catalogApi.prettyBytes(catalog))) {
        fail('准入记录、增补计划或目录无法从原始证据重放');
    }
    if (selectedDates.some(date => !admission.days.some(day => day.key === date))) fail('选择了没有增补成员的日期');
    currentPages(blogRoot, plan, selectedDates);
    return admission;
}

function prepare(options, files) {
    const { admission, plan, catalog } = derive(options);
    const { blogRoot } = options;
    const head = currentPages(blogRoot, plan);
    const result = { status: 'dry-run', frozenHead: admission.frozenHead, observedHead: head,
        admissionSha256: admission.admissionSha256, planSha256: plan.planSha256, parentPlanSha256: admission.parentPlanSha256,
        paperIds: plan.queue.map(item => item.paperId), pageCount: plan.projectedPages.length,
        days: admission.days.map(day => ({ date: day.key, before: day.originalPageKeys.length,
            after: day.originalPageKeys.length + day.supplementPageKeys.length })) };
    if (!options.apply) return result;
    const prefix = 'daily-supplement-' + admission.admissionSha256.slice(0, 32);
    const output = catalogApi.writeCatalog({ catalogRoot: files.historicalDirectRewriteInputCatalogDir,
        name: prefix + '.json', catalog });
    if (output.fileSha256 !== plan.catalogFileSha256) fail('增补目录写入结果不符');
    const report = planner.writeUnprojectedCatalogReport({ root: files.historicalDirectRewriteUnprojectedReportDir, plan });
    const written = planner.writePlan({ root: files.historicalDirectRewritePlanDir, outputName: prefix + '.json', plan });
    if (io.readStableFile(written.filename, '增补计划').fileSha256 !== admission.planFileSha256) fail('增补计划写入结果不符');
    currentPages(blogRoot, plan);
    const admissionFile = path.join(files.historicalDirectRewriteUnprojectedReportDir, prefix + '-admission.json');
    writeImmutableFile(admissionFile, io.prettyBytes(admission), fail);
    return { ...result, status: written.status, catalogFile: output.filename, planFile: written.filename,
        reportFile: report.filename, admissionFile };
}

module.exports = { prepare, verifyAdmission, deltaCatalog, joinedDays, withFrozenPages };
