'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const cli = require('../scripts/historical-daily-supplement');
const supplement = require('../scripts/lib/historical-daily-supplement');
const api = require('../scripts/lib/page-source-crosswalk');
const codec = require('../scripts/lib/protocol-codec');
const inputs = require('../scripts/lib/historical-direct-rewrite-input-catalog');
const planner = require('../scripts/lib/historical-direct-rewrite-plan');
const aggregate = require('../scripts/lib/historical-direct-aggregate');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const stable = api.stableHash;

const date = '2026-11-24';
const id = '2611.29226';
const url = 'https://arxiv.org/abs/' + id + 'v1';
const newPage = [
    '---', 'title: "Title"', 'date: ' + date, 'draft: false', 'paper_digest_pipeline_owned: true',
    'paper_digest_page_type: paper', 'paper_digest_workbench_contract: "researcher-workbench-v1"',
    'paper_digest_arxiv_id: "' + id + '"', 'paper_digest_arxiv_version: 1',
    'paper_digest_arxiv_versioned_id: "' + id + 'v1"', 'paper_digest_arxiv_abs_url: "' + url + '"',
    'paper_digest_arxiv_pdf_url: "https://arxiv.org/pdf/' + id + 'v1.pdf"',
    'paper_digest_reader_title: "标题"', 'paper_digest_original_title: "Title"',
    'paper_digest_rank_bucket: "前50%"', 'paper_digest_document_type: "方法研究"',
    '---', '', '# 📄 标题', '', '> 英文题目：*[Title](' + url + ')*', '', '引用 https://arxiv.org/abs/2401.00001', '',
    '<details>', '<summary>📎 论文与评分元数据</summary>', '',
    '排名：前50% | 文档类型：方法研究 | [arXiv 原文](' + url + ')', '', '</details>', '', '## ⚖️ 评分明细', ''
].join('\n');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-supplement-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const blogRoot = path.join(root, 'portal');
    fs.mkdirSync(path.join(blogRoot, 'content/posts'), { recursive: true });
    const git = (...args) => execFileSync('git', ['-C', blogRoot, '-c', 'user.name=fixture',
        '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
    git('init', '--quiet', '--object-format=sha1');
    function commit(parent) {
        git('add', 'content/posts');
        const oid = git('commit-tree', git('write-tree'), ...(parent ? ['-p', parent] : []), '-m', 'fixture');
        git('update-ref', '--no-deref', 'HEAD', oid);
        return oid;
    }
    const texts = {
        'content/posts/2026-11-24-a.md': '---\ntitle: Old\n---\nhttps://arxiv.org/abs/2611.22222\n',
        'content/posts/2026-11-24-b-2611-29226.md': newPage,
        'content/posts/2026-11-24.md': '---\ntitle: Summary\n---\nsummary'
    };
    for (const [name, body] of Object.entries(texts)) fs.writeFileSync(path.join(blogRoot, name), body);
    const head = commit();
    const pages = Object.entries(texts).map(([name, content], index) => {
        const original = index === 0, summary = index === 2;
        const primaryUrl = 'https://example.test/posts/' + path.basename(name, '.md') + '/';
        const fm = content.match(/^---\n[\s\S]+?\n---\n/u)[0], body = content.slice(fm.length);
        const item = {
            pageId: 'page:' + stable({ contract: 'historical-page-id-v1', path: name, primaryUrl }),
            path: name, gitBlobOid: git('rev-parse', head + ':' + name), contentBytes: Buffer.byteLength(content),
            contentSha256: sha(content), frontmatterBytes: Buffer.byteLength(fm), frontmatterSha256: sha(fm),
            bodyBytes: Buffer.byteLength(body), bodySha256: sha(body),
            primaryUrl, aliases: [], kind: summary ? 'daily-summary' : 'paper', scope: { type: 'daily', key: date },
            legacy: { tags: [], categories: [], marker: { pipelineOwned: null, declaredPageType: null,
                fieldNames: [], fieldsSha256: stable({}) } },
            publishedDate: date, cohortDate: date, legacyTaskKey: null, draft: false, published: true,
            identityHints: summary ? { status: 'none', candidates: [] }
                : original ? { status: 'single', candidates: [{ scheme: 'arxiv', value: '2611.22222', sources: ['body:arxiv-link'] }] }
                    : { status: 'conflict', candidates: [{ scheme: 'arxiv', value: '2401.00001', sources: ['body:arxiv-link'] },
                        { scheme: 'arxiv', value: id, sources: ['body:arxiv-link','filename','frontmatter:paper_digest_arxiv_id',
                            'frontmatter:paper_digest_arxiv_versioned_id'] }] },
            publicationEvidenceRefs: [], legacyTaxonomyCandidates: []
        };
        const snapshot = { ...item, snapshotSha256: stable(item), outboundPostLinks: [] };
        return { ...snapshot, recordSha256: stable(snapshot) };
    });
    const links = pages.map(p => ({ path: p.path, permalink: p.primaryUrl }));
    const source = { branch: 'main', head, clean: true, statusSha256: sha(''), remoteName: 'origin',
        remoteIdentitySha256: sha('remote'), baseUrl: 'https://example.test/',
        remoteMain: { availability: 'unavailable', oid: null, ref: 'refs/remotes/origin/main' },
        hugoConfig: { path: 'hugo.yaml', sha256: sha('config') }, contentRoot: 'content/posts',
        hugoRuntime: { version: 'hugo v0.fixture', pageSetSha256: stable(links), publishedPageSetSha256: stable(links),
            pageCount: 3, publishedPageCount: 3 }, gitObjectFormat: 'sha1', contentTreeOid: git('rev-parse', head + ':content/posts'),
        trackedPages: { count: 3, setSha256: stable(pages.map(p => ({ path: p.path, blobOid: p.gitBlobOid }))) } };
    const policy = { contract: 'historical-page-scan-policy-v3', bodyRetention: 'sha256-only',
        identityHints: 'frontmatter-filename-explicit-links-v1', outboundLinks: 'strict-balanced-inline-occurrences-v3',
        linkOffsetUnit: 'utf8-byte-body-relative', taxonomyRoutes: 'unverified-candidates-v2', publicationEvidence: 'schema-checked-hash-default-whitelist-v3',
        targetRecordBinding: 'target-page-snapshot-sha256-v1' };
    const counts = { pages: 3, papers: 2, dailySummaries: 1, conferenceSummaries: 0, conferenceTasks: 0,
        unknown: 0, urlCollisions: 0, outboundPostLinks: 0, resolvedOutboundPostLinks: 0,
        unresolvedOutboundPostLinks: 0, ambiguousOutboundPostLinks: 0 };
    const ledgerBody = { ...codec.historicalHeader(api.LEDGER_CONTRACT, 'repository-page-and-link-inventory'),
        source, policy, pages, urlCollisions: [], outboundPostLinks: [], outboundPostLinksSha256: stable([]),
        counts, pageSetSha256: stable(pages) };
    const ledger = { ...ledgerBody, ledgerSha256: stable(ledgerBody) };
    const write = (name, data) => {
        const file = path.join(root, name);
        fs.writeFileSync(file, api.prettyBytes(data));
        return file;
    };
    const inventory = write('history.json', ledger);
    const receiptBody = { ...codec.historicalHeader(api.LEDGER_RECEIPT_CONTRACT, 'exact-inventory-file'),
        ledger: { name: 'history.json', fileSha256: sha(fs.readFileSync(inventory)), ledgerSha256: ledger.ledgerSha256,
            pageSetSha256: ledger.pageSetSha256, pageCount: 3 }, repositorySnapshotSha256: stable(source) };
    const receipt = write('history.receipt.json', { ...receiptBody, receiptSha256: stable(receiptBody) });
    const old = inputs.buildScopedCatalog({ inventoryFile: inventory, arxivOnly: true, blogRoot });
    old.dailyPrimaryArxivBindings = [];
    old.dailyPrimaryArxivBindingSetSha256 = stable([]);
    old.entries = old.entries.filter(e => e.paperId === 'arxiv:2611.22222');
    Object.assign(old.scopeBinding, { arxivPageCount: 1, dailyPrimaryArxivBindingCount: 0 });
    Object.assign(old.summary, { arxivPages: 1, arxivPapers: 1, canonicalRecords: 1, dailyPrimaryArxivBindings: 0 });
    const catalog = write('old-catalog.json', old);
    const parent = planner.buildDirectRewritePlan({ catalog: old, inventory: ledger,
        catalogFileSha256: sha(fs.readFileSync(catalog)), blogRoot });
    const projected = aggregate.buildAggregateProjection({ plan: parent, inventory: ledger, arxivOnly: true });
    const plan = write('old-plan.json', parent), projection = write('old-projection.json', projected);
    const files = { historicalDirectRewriteInputCatalogDir: root, historicalDirectRewritePlanDir: path.join(root, 'plans'),
        historicalDirectRewriteUnprojectedReportDir: path.join(root, 'reports') };
    const options = { inventory, receipt, catalog, plan, projection, blogRoot, paperIds: ['arxiv:' + id] };
    const pointer = write('current.json', { test: 'do not change this pointer' });
    return { files, options, pointer, paths: pages.map(p => path.join(blogRoot, p.path)), commit, head,
        ledger, parent, projected };
}

test('原页后续更新仍可只读重放原提交，增补保存不覆盖父任务或指针', t => {
    const f = fixture(t);
    const previous = [f.pointer, f.options.catalog, f.options.plan, f.options.inventory, f.options.receipt, f.options.projection]
        .map(file => [file, fs.readFileSync(file)]);
    const first = supplement.prepare(f.options, f.files);
    assert.equal(first.status, 'dry-run');
    assert.equal(fs.existsSync(f.files.historicalDirectRewritePlanDir), false);
    fs.appendFileSync(f.paths[0], 'updated original');
    f.commit(f.head);
    const saved = supplement.prepare({ ...f.options, apply: true }, f.files);
    assert.equal(saved.admissionSha256, first.admissionSha256);
    assert.notEqual(saved.observedHead, first.observedHead);
    assert.deepEqual(saved.days, [{ date, before: 1, after: 2 }]);
    const plan = planner.normalizePlan(JSON.parse(fs.readFileSync(saved.planFile)));
    assert.deepEqual(plan.queue.map(row => row.paperId), ['arxiv:' + id]);
    const ready = JSON.parse(fs.readFileSync(saved.admissionFile));
    assert.equal(ready.planningOnly, true);
    assert.equal(ready.planFileSha256, sha(fs.readFileSync(saved.planFile)));
    assert.equal(supplement.prepare({ ...f.options, apply: true }, f.files).status, 'recovered');
    for (const [name, bytes] of previous) assert.deepEqual(fs.readFileSync(name), bytes);
    fs.appendFileSync(saved.catalogFile, 'changed');
    assert.throws(() => supplement.prepare({ ...f.options, apply: true }, f.files), /覆盖/);
});

test('拒绝误选父任务、空集合、重复 ID、漂移的原页、凭证或投影', t => {
    const f = fixture(t);
    for (const paperIds of [['arxiv:2611.22222'], [], ['arxiv:' + id, 'arxiv:' + id]]) {
        assert.throws(() => supplement.prepare({ ...f.options, paperIds }, f.files), /完整增补/);
    }
    fs.appendFileSync(f.paths[1], 'drift');
    assert.throws(() => supplement.prepare(f.options, f.files), /增补页/);
    f.commit(f.head);
    assert.throws(() => supplement.prepare(f.options, f.files), /增补页/);
    for (const name of ['receipt','projection','catalog','plan']) {
        const file = f.options[name], original = fs.readFileSync(file);
        fs.writeFileSync(file, '{}');
        assert.throws(() => supplement.prepare(f.options, f.files));
        fs.writeFileSync(file, original);
    }
    assert.equal(fs.existsSync(f.files.historicalDirectRewritePlanDir), false);
});

test('冻结对象或当日成员有遗漏、重复时拒绝，命令行要求完整的规范 ID', t => {
    const f = fixture(t);
    const bad = structuredClone(f.ledger);
    bad.pages[1].contentSha256 = '0'.repeat(64);
    assert.throws(() => supplement.withFrozenPages(f.options.blogRoot, bad, () => {}), /冻结 SHA/);
    const extra = { queue: [{ paperId: 'arxiv:' + id }], projectedPages: [] };
    const paper = f.ledger.pages[1];
    const page = { pageKey: paper.pageId, paperId: 'arxiv:' + id, scope: paper.scope };
    for (const rows of [[page, page], [{ ...page, pageKey: 'missing' }]]) {
        assert.throws(() => supplement.joinedDays(f.ledger, f.parent, f.projected, { ...extra, projectedPages: rows }));
    }
    const args = ['--dry-run','--inventory',f.options.inventory,'--plan',f.options.plan,'--catalog',f.options.catalog,
        '--projection',f.options.projection,'--receipt',f.options.receipt,'--blog-root',f.options.blogRoot,'--paper-ids'];
    assert.deepEqual(cli.parseArgs([...args, 'arxiv:' + id]).paperIds, ['arxiv:' + id]);
    assert.throws(() => cli.parseArgs([...args, 'arxiv:' + id + ',arxiv:' + id]));
    assert.throws(() => cli.parseArgs([...args, 'arxiv:' + id, '--apply']));
});

test('增补单计划无法按选篇、整批或伪造投影缩减原日汇总，原计划仍可只读重放', async t => {
    const publication = require('../scripts/lib/historical-direct-publication');
    const f = fixture(t);
    const saved = supplement.prepare({ ...f.options, apply: true }, f.files);
    const plan = planner.normalizePlan(JSON.parse(fs.readFileSync(saved.planFile)));
    const denied = /禁止单独汇总或发布/;
    assert.throws(() => aggregate.buildAggregateProjection({ plan, inventory: f.ledger, scoped: true }), denied);
    assert.throws(() => aggregate.normalizeAggregateProjection(f.projected, plan), denied);
    for (const selectedPaperIds of [[], f.options.paperIds]) {
        await assert.rejects(async () => publication.loadDirectAuthority({ planFile: saved.planFile,
            registryFile: path.join(f.files.historicalDirectRewritePlanDir, 'registry.json'),
            projectionFile: f.options.projection, waiveVisuals: true, selectedPaperIds }), denied);
    }
    assert.deepEqual(aggregate.normalizeAggregateProjection(f.projected, f.parent), f.projected);
    const simulated = await planner.prepareDirectSources({ plan, apply: false, queue: 'arxiv', paperIds: f.options.paperIds });
    assert.deepEqual(simulated.selectedPaperIds, f.options.paperIds);
    await assert.rejects(planner.prepareDirectSources({ plan, apply: false, queue: 'arxiv',
        paperIds: ['arxiv:2611.22222'] }), /未知/);
});

test('发布只读准入须从原始证据重建，拒绝重算自哈希的成员偷换和所选页面漂移', t => {
    const f = fixture(t);
    const saved = supplement.prepare({ ...f.options, apply: true }, f.files);
    const args = { admissionFile: saved.admissionFile, planFile: f.options.plan, projectionFile: f.options.projection,
        supplementPlanFile: saved.planFile, blogRoot: f.options.blogRoot, inventoryFile: f.options.inventory,
        receiptFile: f.options.receipt, catalogFile: f.options.catalog, supplementCatalogFile: saved.catalogFile,
        selectedDates: [date] };
    const original = fs.readFileSync(saved.admissionFile);
    const admission = JSON.parse(original);
    assert.deepEqual(supplement.verifyAdmission(args), admission);
    for (const selectedDates of [[], [date, date], ['2026-12-11']]) {
        assert.throws(() => supplement.verifyAdmission({ ...args, selectedDates }), /日期/);
    }
    admission.days[0].originalPaperIds = [];
    delete admission.admissionSha256;
    admission.admissionSha256 = stable(admission);
    fs.writeFileSync(saved.admissionFile, api.prettyBytes(admission));
    assert.throws(() => supplement.verifyAdmission(args), /无法从原始证据重放/);
    fs.writeFileSync(saved.admissionFile, original);
    fs.appendFileSync(f.paths[1], 'different');
    assert.throws(() => supplement.verifyAdmission(args), /增补页/);
});

test('双计划分别重放原登记和来源，只发布完整的合并日，不改变旧身份或次数', async t => {
    const publication = require('../scripts/lib/historical-direct-publication');
    const f = fixture(t);
    const saved = supplement.prepare({ ...f.options, apply: true }, f.files);
    const extra = planner.normalizePlan(JSON.parse(fs.readFileSync(saved.planFile)));
    const { stage, analysisCalls, roots, readPublicationMetadata } =
        require('./historical-daily-stage-fixture')(t, path.dirname(f.options.plan), f.options.blogRoot);
    const parentRun = await stage(f.parent, f.parent.queue.map(row => row.paperId));
    const before = fs.readFileSync(parentRun.registryFile);
    const childRun = await stage(extra, extra.queue.map(row => row.paperId));
    const supplementArgs = { admissionFile: saved.admissionFile, supplementPlanFile: saved.planFile,
        supplementCatalogFile: saved.catalogFile, supplementRegistryFile: childRun.registryFile,
        blogRoot: f.options.blogRoot, inventoryFile: f.options.inventory, receiptFile: f.options.receipt,
        catalogFile: f.options.catalog };
    const ids = [...f.parent.queue, ...extra.queue].map(row => row.paperId);
    const original = { planFile: f.options.plan, projectionFile: f.options.projection,
        registryFile: parentRun.registryFile, ...roots, readPublicationMetadata };
    const args = { ...original, supplement: supplementArgs, selectedDates: [date] };
    const pubArgs = { ...args, waiveVisuals: true, selectedPaperIds: ids };
    const stored = JSON.parse(fs.readFileSync(saved.admissionFile));
    assert.throws(() => aggregate.buildDirectAggregates({ inputs: aggregate.loadDirectAggregateInputs(original), daily: date }),
        /禁止用部分论文/);
    assert.throws(() => publication.loadDirectAuthority({ ...original, waiveVisuals: true, selectedPaperIds: [ids[0]] }),
        /禁止用部分论文/);
    for (const selectedPaperIds of [[], [ids[0]], [ids[1]], [ids[0], ids[0]], [...ids, 'arxiv:2611.00004']]) {
        assert.throws(() => publication.loadDirectAuthority({ ...pubArgs, selectedPaperIds }));
    }
    assert.throws(() => aggregate.loadDirectAggregateInputs({ ...args,
        supplement: { ...supplementArgs, supplementRegistryFile: parentRun.registryFile } }), /registry/);
    const context = aggregate.loadDirectAggregateInputs(args);
    assert.deepEqual(context.joined.cohorts[0].requiredPaperIds, ids.slice().sort());
    assert.deepEqual(context.joined.coverage.outOfScopeRetainedPages, []);
    assert.equal(context.joined.coverage.pageCoverage.inScopePageCount, 3);
    assert.equal(context.joined.coverage.pageCoverage.coveredPageSetSha256, f.projected.pageCoverage.coveredPageSetSha256);
    assert.equal(context.projection.outOfScopeRetainedPages.length, 1);
    assert.throws(() => aggregate.buildDirectAggregates({ inputs: context, daily: '2026-11-25' }), /absent/);
    assert.throws(() => aggregate.buildDirectAggregates({ inputs: context, conference: 'example' }), /指定一个增补日/);
    const aggregates = aggregate.buildDirectAggregates({ inputs: context, daily: date });
    // 沿用同一输入对象时，两份计划的分析原件仍应逐一重读，哪怕只变了一个空格。
    assert.ok(Object.isFrozen(context.plan.queue));
    for (const id of ids) {
        const entry = context.members.get(id).entry;
        const filename = path.join(entry.analysis.directory, 'analysis.json');
        const bytes = fs.readFileSync(filename);
        try {
            fs.appendFileSync(filename, ' ');
            assert.throws(() => aggregate.buildDirectAggregates({ inputs: context, daily: date }),
                /direct analysis bytes drifted/);
        } finally { fs.writeFileSync(filename, bytes); }
    }
    assert.deepEqual(aggregate.buildDirectAggregates({ inputs: context, daily: date }), aggregates);
    const [single] = aggregates;
    assert.equal(single.source.supplement.admissionSha256, stored.admissionSha256);
    assert.equal(single.source.planSha256, f.parent.planSha256);
    assert.equal(single.source.supplement.planSha256, extra.planSha256);
    assert.deepEqual(single.members.map(m => m.runId).sort(), [...f.parent.queue, ...extra.queue].map(r => r.runId).sort());
    assert.equal(new Set(single.members.map(m => m.sourceManifestSha256)).size, 2);
    assert.throws(() => publication.loadDirectAuthority(pubArgs));
    aggregate.writeDirectAggregates({ outputRoot: roots.aggregateRoot,
        aggregateRunId: aggregate.aggregateRunIdFor(aggregates), aggregates });
    const loaded = publication.loadDirectAuthority(pubArgs);
    assert.deepEqual(loaded.artifacts.map(a => a.path).sort(), f.ledger.pages.map(p => p.path).sort());
    assert.deepEqual(loaded.proof.supplementDays, stored.days);
    assert.equal(loaded.proof.stages.length, 2);
    assert.equal(loaded.retainedPages.length, 0);
    const blogRepo = f.options.blogRoot;
    const state = { head: f.head, treeOid: f.head, contentTreeOid: f.ledger.source.contentTreeOid, branch: 'main',
        clean: true, remoteName: 'origin', remoteIdentitySha256: sha('fixture'), remoteOid: f.head,
        hugoConfig: { path: 'hugo.yaml', sha256: sha('hugo') } };
    const deps = { blogState: () => state, validatePublishedTagCatalog: () => {} };
    const publish = { blogRepo, authorityOptions: pubArgs, publicationId: '22345678-1234-4123-8123-123456789abc',
        outputRoot: path.join(path.dirname(f.options.plan), 'publications') };
    const plan = publication.buildPlan(publish, deps);
    assert.equal(plan.exactDelta.length, 3);
    publication.writePlan({ ...publish, plan });
    assert.equal(publication.generate({ ...publish, apply: true }, deps).status, 'generated');
    assert.equal(analysisCalls.length, 2);
    assert.deepEqual(fs.readFileSync(parentRun.registryFile), before);
    fs.appendFileSync(childRun.registryFile, '\n');
    assert.throws(() => publication.generate(publish, deps), /当前来源记录|发布计划不同/);
});

test('双计划参数必须完整、绝对且仅用于日汇总、计划和生成', () => {
    const cliAgg = require('../scripts/historical-direct-aggregate');
    const cliPub = require('../scripts/historical-direct-publication');
    const both = aggregate.supplementFlags.flatMap(f => [f, '/tmp/' + f.slice(2)]);
    const base = ['--dry-run', '--plan-file', '/p', '--registry-file', '/r', '--projection-file', '/a'];
    const pub = ['plan', ...base, '--publication-id', '22345678-1234-4123-8123-123456789abc', '--waive-visuals'];
    const agg = ['aggregate', ...base, '--daily', date];
    const one = ['--paper-ids', 'arxiv:2611.22222,arxiv:2611.29226'];
    assert.deepEqual(cliAgg.parseArgs([...agg, ...both]).supplement, cliPub.parseArgs([...pub, ...one, ...both]).supplement);
    assert.throws(() => cliPub.parseArgs([...pub, ...both]), /完整日成员/);
    assert.throws(() => cliAgg.parseArgs(['aggregate', ...base, '--conference', 'test', ...both]), /只适用于日更/);
    for (const inputs of [both.slice(2), [...both.slice(0, -1), 'relative'], [...both, ...both]]) {
        assert.throws(() => cliAgg.parseArgs([...agg, ...inputs]));
        assert.throws(() => cliPub.parseArgs([...pub, ...one, ...inputs]));
    }
});
