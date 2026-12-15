'use strict';

// 只有原会议出版凭证与冻结页面逐项相符，才允许将显式选篇升级为整会计划。
const crypto = require('node:crypto');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const codec = require('./protocol-codec');
const io = require('./historical-conference-page-projections');
const { stableHash: hash } = io;
const CONTRACT = 'historical-whole-conference-scope';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*-(?:19|20)\d{2}$/u;
const fail = detail => { throw new Error('整会范围核验失败，' + detail); };
const same = (a, b, reason) => { if (hash(a) !== hash(b)) fail(reason); };

function publicationRecords(key, processId) {
    if (!KEY.test(key) || !UUID.test(processId)) fail('会议或进程编号无效');
    const { FILES } = require('../config');
    const folder = path.join(FILES.conferencePublicationDir, key, processId);
    const read = (file, action) => {
        const doc = io.readStableJson(path.join(folder, file + '.json'), '原会议' + action);
        require('./conference-queue').validateReceipt(action, doc.value, { conferenceId: key }, processId);
        return doc.value;
    };
    const generation = read('generation', 'generate');
    const review = read('review', 'review');
    const publish = read('publish', 'push');
    const root = path.join(FILES.conferenceProcessDir, processId);
    const state = io.readStableJson(path.join(root, 'state.json'), '会议进程').value;
    require('./conference-process').assertState(state);
    const completion = io.readStableJson(path.join(root, 'completion-receipt.json'), '原会议完成凭证').value;
    const { receiptSha256, ...body } = completion;
    if (!codec.hasValidHeader(completion, 'conference-process-completion-receipt')
        || hash(body) !== receiptSha256 || state.completionReceiptSha256 !== receiptSha256
        || state.authority.conferenceId !== key || state.processId !== processId || state.status !== 'complete'
        || completion.processId !== processId || hash(completion.authority) !== hash(state.authority)
        || generation.completionReceiptSha256 !== receiptSha256 || publish.publicationCommit !== publish.remoteVerifiedOid
        || publish.generationSha256 !== generation.generationSha256 || review.generationSha256 !== generation.generationSha256
        || publish.reviewSha256 !== review.reviewSha256 || !Array.isArray(publish.files)
        || hash(publish.files) !== hash(generation.files) || hash(publish.files) !== hash(review.files)) {
        fail('原进程、生成、审查和远端发布记录不一致');
    }
    return { publish, completion, generation: state.sourceImplementationSha256 || state.authority.implementationSha256 };
}

function verifyMembers(plan, pages, key, records) {
    const { completion, publish, generation } = records;
    const rows = plan.projectedPages;
    const papers = pages.filter(page => page.kind === 'paper');
    if (!papers.length || papers.length !== rows.length || plan.queue.length !== papers.length
        || completion.items.length !== papers.length || pages.filter(p => p.kind === 'conference-summary').length !== 1
        || pages.some(p => !['paper', 'conference-summary', 'conference-task'].includes(p.kind) || !p.published || p.draft)) {
        fail('所选成员须覆盖该会议的全部论文、唯一汇总和全部任务页');
    }
    const published = publish.files.filter(x => x.path.endsWith('.md'));
    same(published.map(x => x.path).sort(), pages.map(p => p.path).sort(), '原发布路径与冻结清单不一致');
    same(completion.items.map(x => x.paperId).sort(), plan.queue.map(q => q.paperId).sort(), '原会议成员有遗漏或串会');
    const tasks = [];
    for (const page of pages) {
        const file = published.find(x => x.path === page.path);
        if (file.sourceSha256 !== page.contentSha256) fail('原发布页面与冻结版本字节不同');
        if (page.kind === 'conference-task') {
            if (file.kind !== 'conference-task' || !page.legacyTaskKey) fail('任务页缺少原出版证据');
            tasks.push(page);
            continue;
        }
        if (page.kind === 'conference-summary') {
            const summary = completion.aggregate;
            if (file.kind !== 'aggregate' || summary.pagePath !== page.path || summary.markdownSha256 !== file.sourceSha256
                || summary.manifestSha256 !== file.manifestSha256) fail('原会议汇总证明不匹配');
            continue;
        }
        const entry = plan.queue.find(q => q.paperId === file.paperId);
        const record = completion.items.find(i => i.paperId === file.paperId);
        const pageProof = record?.pageProof;
        const source = entry?.route.writerInputs?.[0];
        const mapped = entry?.pages[0];
        if (file.kind !== 'paper' || !record || !mapped || entry.pages.length !== 1 || entry.route.writerInputs.length !== 1
            || mapped.pageKey !== page.pageId || mapped.pagePath !== page.path || mapped.pageContentSha256 !== file.sourceSha256
            || mapped.scope.key !== key || mapped.scope.type !== 'conference' || mapped.primaryUrl !== page.primaryUrl
            || pageProof?.pagePath !== file.path || pageProof.contentSha256 !== file.sourceSha256
            || pageProof.manifestSha256 !== file.manifestSha256 || record.sourceProof.pdfSha256 !== source.pdf.sha256
            || path.basename(path.resolve(source.metadata.absolutePath, '../../..')) !== 'generation-' + generation) {
            fail('论文身份、原 PDF、来源代次或单篇页与原会议凭证不同');
        }
    }
    const summary = pages.find(p => p.kind === 'conference-summary');
    const output = p => ({ pageKey: p.pageId, path: p.path, primaryUrl: p.primaryUrl, previousContentSha256: p.contentSha256 });
    const ids = new Set(papers.map(p => p.pageId));
    const taskTargets = tasks.map(task => {
        const links = task.outboundPostLinks.filter(link => link.status === 'resolved' && ids.has(link.targetPageId))
            .map(link => ({ ordinal: link.ordinal, targetPageKey: link.targetPageId,
                targetRecordSha256: link.targetRecordSha256, targetRawSha256: link.targetRawSha256 }))
            .sort((a, b) => a.ordinal - b.ordinal);
        if (!links.length || task.legacy?.tags?.length !== 1) fail('任务页缺少冻结的本会成员或标签');
        return { ...output(task), legacyTaskKey: task.legacyTaskKey, displayLabel: task.legacy.tags[0], links };
    });
    return { summary: output(summary), tasks: taskTargets.sort((a, b) => a.pageKey.localeCompare(b.pageKey)) };
}

function git(root, ...args) {
    return execFileSync('git', ['--no-lazy-fetch', '--no-replace-objects', '-C', root, ...args], {
        encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30000,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
    }).trim();
}

function verifyGit(blogRoot, source, commit, pages, checkCurrent) {
    io.safeDirectory(blogRoot, '门户仓库');
    if (git(blogRoot, 'rev-parse', '--show-toplevel') !== blogRoot
        || git(blogRoot, 'rev-parse', source.head + ':content/posts') !== source.contentTreeOid) fail('冻结门户树不符');
    git(blogRoot, 'merge-base', '--is-ancestor', commit, source.head);
    const get = ref => new Map(git(blogRoot, 'ls-tree', '-rz', ref, '--', 'content/posts').split('\0')
        .map(row => row.split('\t')).map(([meta, name]) => [name, meta]));
    const historical = get(source.head), original = get(commit);
    const head = checkCurrent ? git(blogRoot, 'rev-parse', 'HEAD') : null;
    const current = checkCurrent ? get(head) : null;
    for (const p of pages) {
        const blob = '100644 blob ' + p.gitBlobOid;
        if (historical.get(p.path) !== blob || original.get(p.path) !== blob) fail('原 Git 发布路径或文件已变');
        if (!checkCurrent) continue;
        const { bytes, fileSha256 } = io.readStableFile(path.join(blogRoot, p.path), '冻结会议页面');
        if (current.get(p.path) !== blob || fileSha256 !== p.contentSha256
            || crypto.createHash(source.gitObjectFormat).update('blob ' + bytes.length + '\0').update(bytes).digest('hex') !== p.gitBlobOid) {
            fail('门户当前提交或工作树已偏离本会冻结字节');
        }
    }
    if (checkCurrent && git(blogRoot, 'rev-parse', 'HEAD') !== head) fail('核验期间门户提交变化');
}

function derive(plan, { inventoryFile, receiptFile, processId, blogRoot, checkCurrent = true }) {
    const key = plan.projectedPages[0]?.scope?.key;
    if (!KEY.test(key) || !UUID.test(processId) || !path.isAbsolute(inventoryFile)
        || !path.isAbsolute(receiptFile) || path.dirname(receiptFile) !== path.dirname(inventoryFile)) fail('完整清单、原凭证和会议进程必填');
    const ledger = io.readStableJson(inventoryFile, '冻结页面清单');
    const receipt = io.readStableJson(receiptFile, '冻结清单凭证');
    const walk = require('./page-source-crosswalk');
    const inv = walk.validateHistoricalLedger(ledger.value);
    walk.validateHistoricalReceipt(receipt.value, inv, ledger.bytes, path.basename(inventoryFile));
    if (!ledger.bytes.equals(io.prettyBytes(inv)) || !receipt.bytes.equals(io.prettyBytes(receipt.value))
        || plan.inventory.ledgerSha256 !== inv.ledgerSha256 || plan.inventory.pageSetSha256 !== inv.pageSetSha256) {
        fail('清单与原计划不一致');
    }
    const pages = inv.pages.filter(p => p.scope.type === 'conference' && p.scope.key === key);
    const records = publicationRecords(key, processId);
    const outputs = verifyMembers(plan, pages, key, records);
    verifyGit(blogRoot, inv.source, records.publish.publicationCommit, pages, checkCurrent);
    const other = inv.pages.filter(p => !(p.scope.type === 'conference' && p.scope.key === key));
    const retainedSha256 = require('./historical-direct-rewrite-plan').retainedPageDigest(other.map(p => ({
        pageKey: p.pageId, path: p.path, previousContentSha256: p.contentSha256, kind: p.kind })));
    return codec.record(CONTRACT, { key, processId, inventoryFile: ledger.filename, receiptFile: receipt.filename,
        inventorySha256: ledger.fileSha256, receiptSha256: receipt.fileSha256,
        publishSha256: records.publish.publishSha256, memberSetSha256: hash(plan.projectedPages), retainedSha256, outputs });
}

function promote(selected, options) {
    if (!selected.selectedConferencePaperIds || selected.wholeConference) fail('整会只接受已经核实的显式选篇目录');
    const wholeConference = derive(selected, options);
    const { selectedConferencePaperIds, selectedRetainedSha256, planSha256, ...base } = selected;
    const body = { ...base, wholeConference };
    return require('./historical-direct-rewrite-plan').normalizePlan({ ...body, planSha256: hash(body) });
}

function validate(scope, queue, projected, uncovered) {
    if (!codec.hasValidHeader(scope, CONTRACT)
        || Object.keys(scope).sort().join(',') !== ['contract', 'schemaFingerprint', 'key', 'processId', 'inventoryFile',
            'receiptFile', 'inventorySha256', 'receiptSha256', 'publishSha256', 'memberSetSha256',
            'retainedSha256', 'outputs'].sort().join(',')
        || !KEY.test(scope.key) || !UUID.test(scope.processId)
        || !path.isAbsolute(scope.inventoryFile) || !path.isAbsolute(scope.receiptFile)
        || ['inventorySha256','receiptSha256','publishSha256','memberSetSha256','retainedSha256']
            .some(field => !/^[a-f0-9]{64}$/u.test(scope[field]))
        || !scope.outputs?.summary || !Array.isArray(scope.outputs.tasks)
        || !queue.length || queue.length !== projected.length || scope.memberSetSha256 !== hash(projected)
        || queue.some(item => item.route.kind !== 'conference-local-pdf' || item.route.writerInputs.length !== 1
            || item.pages.length !== 1 || item.paperId.split(':').slice(1, 3).join('-') !== scope.key)
        || projected.some(page => page.scope.type !== 'conference' || page.scope.key !== scope.key)
        || uncovered.some(p => p.scope.type === 'conference' && p.scope.key === scope.key)) {
        fail('计划只允许单会完整论文集合');
    }
    return structuredClone(scope);
}

function replay(plan, blogRoot = require('../config').PUBLISH_CONFIG.blogRepo, checkCurrent = true) {
    if (!plan.wholeConference) return;
    same(derive(plan, { ...plan.wholeConference, blogRoot, checkCurrent }), plan.wholeConference,
        '整会范围或已封存的证明发生变化');
}

function verifyProjection(plan, projection) {
    if (!plan.wholeConference) return;
    const { key, outputs, retainedSha256 } = plan.wholeConference;
    if (projection.projectionMode !== 'scoped-subset' || projection.daily.length || projection.retainedPages.length
        || projection.conference.length !== 1 || projection.conference[0].key !== key
        || projection.conferenceTaskPages.some(p => p.conferenceKey !== key)
        || require('./historical-direct-rewrite-plan').retainedPageDigest(projection.outOfScopeRetainedPages) !== retainedSha256) {
        fail('只允许整会范围，其他页面必须原样保留');
    }
    same(projection.conference[0].outputPage, outputs.summary, '会议汇总目标与原计划不一致');
    const tasks = projection.conferenceTaskPages.map(({ pageKey, path, primaryUrl, previousContentSha256,
        legacyTaskKey, displayLabel, membershipEvidence }) =>
        ({ pageKey, path, primaryUrl, previousContentSha256, legacyTaskKey, displayLabel, links: membershipEvidence.links }));
    same(tasks, outputs.tasks, '会议任务页不完整或字节已经变化');
}

module.exports = { promote, validate, replay, verifyProjection, verifyMembers };
