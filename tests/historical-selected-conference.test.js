'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const local = require('../scripts/lib/historical-conference-local-sources');
const catalog = require('../scripts/lib/historical-direct-rewrite-input-catalog');
const mappings = require('../scripts/lib/historical-conference-page-projections');
const plans = require('../scripts/lib/historical-direct-rewrite-plan');
const aggregate = require('../scripts/lib/historical-direct-aggregate');
const publication = require('../scripts/lib/historical-direct-publication');
const localCli = require('../scripts/historical-conference-local-sources');
const inputsCli = require('../scripts/historical-direct-rewrite-inputs');
const identity = require('../scripts/lib/historical-source-identity-supplement');

const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const id = 'conference:emnlp:2026:conference-paper-id:2026.findings-emnlp.2062';
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'selected-conf-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const options = { inventoryFile: path.join(dir, 'inventory.json'), blogRoot: dir,
        conferenceManifest: path.join(dir, 'local.json'), conferencePaperIds: [id] };
    const { root, bundle } = require('./helpers/historical-ledger-fixture').ledgerFixture(t, dir);
    const target = bundle(2062, 'Speech decoding');
    const pages = [];
    function add(name, kind, title, paperId = id) {
        const file = 'content/posts/' + name + '.md';
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        const raw = ['---', 'title: ' + JSON.stringify(title), 'paper_digest_paper_id: ' + JSON.stringify(paperId),
            'paper_digest_conference_id: "emnlp-2026"', '---', ''].join('\n');
        fs.writeFileSync(path.join(dir, file), raw);
        pages.push({ pageId: 'page:' + hash(file), kind, path: file, primaryUrl: 'https://example.org/' + name + '/',
            contentSha256: hash(raw), scope: { type: 'conference', key: 'emnlp-2026' },
            cohortDate: '2026-12-01', identityHints: { status: 'none', candidates: [] } });
    }
    add('article', 'paper', 'Speech decoding');
    add('unrelated', 'paper', 'Other', id + '1');
    add('summary', 'conference-summary', 'All papers');
    add('task', 'conference-task', 'Task');
    const seal = () => {
        const body = { counts: {}, pages, pageSetSha256: catalog.stableHash(pages) };
        const inventory = { ...body, ledgerSha256: catalog.stableHash(body) };
        fs.writeFileSync(options.inventoryFile, JSON.stringify(inventory));
        const manifest = local.buildLocalSourcesManifest({ conferenceSourcesRoot: root });
        fs.writeFileSync(options.conferenceManifest, local.prettyBytes(manifest));
        return inventory;
    };
    const inventory = seal();
    const build = () => {
        const c = catalog.buildScopedCatalog(options);
        const args = { catalog: c, catalogFileSha256: hash(catalog.prettyBytes(c)), inventory, blogRoot: dir };
        const conferencePageProjections = mappings.buildConferencePageMappings(args);
        const plan = plans.buildDirectRewritePlan({ ...args, conferencePageProjections });
        return { args, conferencePageProjections, plan };
    };
    return { dir, root, target, add, pages, inventory, options, build, seal, bundle };
}

test('显式选篇仅安排一份本地 PDF，默认拒绝未覆盖页面，投影保留汇总、任务及其他论文', t => {
    const f = fixture(t);
    assert.throws(() => catalog.buildScopedCatalog({ ...f.options, conferencePaperIds: null }), /未解析/);
    assert.throws(() => catalog.buildScopedCatalog({ ...f.options, arxivOnly: true }), /互斥/);
    const { plan, args, conferencePageProjections } = f.build();
    assert.equal(conferencePageProjections.unmatchedPages.length, 1);
    assert.deepEqual(plans.normalizePlan(plan).queue.map(x => x.paperId), [id]);
    assert.equal(plan.paperPageCoverage.uncoveredFrozenPaperPages, 1);
    assert.equal(identity.sourceIdentity(plan.queue[0], {}).originalTitle, 'Speech decoding');
    assert.throws(() => aggregate.buildAggregateProjection({ plan, inventory: f.inventory }), /scoped/);
    const projection = aggregate.buildAggregateProjection({ plan, inventory: f.inventory, scoped: true });
    assert.equal(aggregate.normalizeAggregateProjection(projection, plan).outOfScopeRetainedPages.length, 3);
    assert.equal(projection.conference.length + projection.conferenceTaskPages.length, 0);
    const planFile = path.join(f.dir, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    for (const selectedPaperIds of [[], [id + '1']]) {
        assert.throws(() => publication.loadDirectAuthority({ planFile, registryFile: planFile,
            projectionFile: planFile, waiveVisuals: true, selectedPaperIds }), /原论文范围/);
    }
    const unscoped = structuredClone(plan);
    delete unscoped.selectedConferencePaperIds;
    delete unscoped.selectedRetainedSha256;
    delete unscoped.planSha256;
    unscoped.planSha256 = catalog.stableHash(unscoped);
    assert.throws(() => plans.normalizePlan(unscoped), /覆盖全部/);
    const changed = structuredClone(projection);
    changed.outOfScopeRetainedPages[0].previousContentSha256 = hash('drift');
    assert.throws(() => aggregate.normalizeAggregateProjection(changed, plan), /保留范围/);
    const altered = structuredClone(conferencePageProjections);
    altered.unmatchedPages = [];
    delete altered.artifactSha256;
    altered.artifactSha256 = mappings.stableHash(altered);
    assert.throws(() => plans.buildDirectRewritePlan({ ...args, conferencePageProjections: altered }), /重放/);
    assert.throws(() => plans.normalizePlan({ ...plan, selectedConferencePaperIds: [id + '1'] }), /选篇/);
    fs.appendFileSync(f.options.conferenceManifest, ' ');
    assert.throws(() => mappings.buildConferencePageMappings(args), /清单已变化/);
});

test('会议选篇 CLI 只接受显式规范范围，独立保存不移动 current 指针', t => {
    const f = fixture(t);
    const args = ['--dry-run', '--inventory', f.options.inventoryFile,
        '--conference-manifest', f.options.conferenceManifest, '--blog-root', f.dir, '--conference-paper-ids'];
    assert.deepEqual(inputsCli.parseArgs([...args, id]).conferencePaperIds, [id]);
    for (const raw of ['', 'arxiv:2612.12345', id + ',' + id, id + ',']) assert.throws(() => inputsCli.parseArgs([...args, raw]));
    assert.equal(localCli.main(['--dry-run', '--conference-sources-root', f.root]).summary.canonicalPapers, 1);
    assert.throws(() => localCli.parseArgs(['--apply', '--conference-sources-root', f.root, '--icml-pdf-root', f.dir]));
    const files = { historicalDirectRewriteInputCatalogDir: f.dir };
    const pointer = path.join(f.dir, 'current.json');
    fs.writeFileSync(pointer, 'existing');
    catalog.buildAndWrite({ ...f.options, apply: true, name: 'separate.json' }, { files });
    assert.equal(fs.readFileSync(pointer, 'utf8'), 'existing');
});

test('先检查同会全部候选，拒绝同名、重复投影、错号及不存在的目标', t => {
    for (const kind of ['title', 'duplicate', 'wrong', 'missing', 'conflict']) {
        const f = fixture(t);
        if (kind === 'title') f.bundle(99, 'Speech decoding');
        if (kind === 'conflict') f.add('second', 'paper', 'Other title');
        if (kind === 'duplicate') f.add('second', 'paper', 'Speech decoding');
        if (kind === 'wrong') {
            f.pages.shift();
            f.add('wrong', 'paper', 'Speech decoding', id + '9');
        }
        if (kind === 'missing') f.options.conferencePaperIds = [id + '2'];
        f.seal();
        assert.throws(() => catalog.buildScopedCatalog(f.options), /多个|唯一|冲突/, kind);
    }
});

test('逐篇来源拒绝 ID、元数据、PDF、冻结页以及绑定漂移', t => {
    const f = fixture(t);
    const { plan } = f.build();
    const item = plan.queue[0], source = item.route.writerInputs[0];
    const raw = JSON.parse(fs.readFileSync(source.metadata.absolutePath));
    assert.throws(() => local.modernMetadataRecord(source, id, { ...raw, id: 'different' }), /身份冲突/);
    assert.throws(() => local.modernMetadataRecord(source, id, { ...raw, year: 2025 }), /年份/);
    assert.throws(() => local.modernMetadataRecord(source, id, { ...raw, identity: { ...raw.identity, value: 'another' } }), /身份/);
    assert.throws(() => local.modernMetadataRecord({ ...source, sourceBindingSha256: hash('other') }, id, raw), /binding/);
    for (const file of [source.metadata.absolutePath, source.pdf.absolutePath, path.join(f.dir, f.pages[0].path)]) {
        const bytes = fs.readFileSync(file);
        fs.appendFileSync(file, ' ');
        assert.throws(() => catalog.buildScopedCatalog(f.options), /SHA|PDF|冻结/);
        fs.writeFileSync(file, bytes);
    }
    f.inventory.pages.pop();
    fs.writeFileSync(f.options.inventoryFile, JSON.stringify(f.inventory));
    assert.throws(() => catalog.buildScopedCatalog(f.options), /自哈希/);
});

test('未入选会议页按 YAML 标量复核身份，拒绝不同写法的重复 ID 与不确定声明', t => {
    const f = fixture(t);
    const page = f.pages[1], file = path.join(f.dir, page.path);
    const original = fs.readFileSync(file, 'utf8');
    const variants = [
        "paper_digest_paper_id: '" + id + "'",
        'paper_digest_paper_id: ' + id,
        'paper_digest_paper_id: "' + id + '"   ',
        'paper_digest_paper_id: "' + id + '" # concurrent page',
        '"paper_digest_paper_id": ' + id + ' # duplicate',
        'paper_digest_paper_id: "' + id.replace('2062', '206\\u0032') + '"',
        'paper_digest_paper_id: [' + JSON.stringify(id) + ']',
        'paper_digest_paper_id: &ref ' + id + '\npaper_digest_direct_paper_id: *ref',
        'paper_digest_paper_id: other\npaper_digest_paper_id: ' + id,
        'paper_digest_paper_id: other\npaper_digest_workbench_paper_id: ' + id,
        '<<: {paper_digest_paper_id: "' + id + '"}',
        'paper_digest_paper_id: "invalid'
    ];
    for (const line of variants) {
        const bytes = original.replace(/^paper_digest_paper_id:.*$/m, line);
        fs.writeFileSync(file, bytes);
        page.contentSha256 = hash(bytes);
        f.seal();
        assert.throws(() => catalog.buildScopedCatalog(f.options), /冲突|身份|YAML/, line);
    }
    const good = original.replace(/^paper_digest_paper_id:.*$/m,
        "paper_digest_paper_id: '" + id + "1' # " + id);
    fs.writeFileSync(file, good);
    page.contentSha256 = hash(good);
    f.seal();
    assert.equal(catalog.buildScopedCatalog(f.options).entries.length, 1);
});

function completeConferenceFixture(t) {
    const fixtureData = fixture(t);
    const { pages, dir, options, root } = fixtureData;
    pages.splice(1, 1);
    const [paper, summary, task] = pages;
    for (const page of pages) Object.assign(page, { published: true, draft: false });
    Object.assign(task, { legacyTaskKey: 'task-01', legacy: { tags: ['语音识别'] }, outboundPostLinks: [
        { ordinal: 1, status: 'resolved', targetPageId: paper.pageId, targetRecordSha256: hash('target'),
            targetRawSha256: hash('original') }] });
    const inventory = fixtureData.seal();
    const selected = catalog.buildScopedCatalog(options);
    const args = { catalog: selected, catalogFileSha256: hash(catalog.prettyBytes(selected)), inventory, blogRoot: dir };
    const base = plans.buildDirectRewritePlan({ ...args, conferencePageProjections: mappings.buildConferencePageMappings(args) });
    const records = { generation: path.basename(root).slice('generation-'.length),
        publish: { files: pages.map(page => ({ path: page.path, sourceSha256: page.contentSha256,
            kind: page.kind === 'conference-summary' ? 'aggregate' : page.kind,
            paperId: page === paper ? id : null, manifestSha256: hash(page.path) })) },
        completion: { items: [{ paperId: id, sourceProof: { pdfSha256: base.queue[0].route.writerInputs[0].pdf.sha256 },
            pageProof: { pagePath: paper.path, contentSha256: paper.contentSha256, manifestSha256: hash(paper.path) } }],
            aggregate: { pagePath: summary.path, manifestSha256: hash(summary.path), markdownSha256: summary.contentSha256 } } };
    const whole = require('../scripts/lib/historical-whole-conference');
    const outputs = whole.verifyMembers(base, pages, 'emnlp-2026', records);
    const { selectedConferencePaperIds, selectedRetainedSha256, planSha256, ...original } = base;
    const wholeConference = require('../scripts/lib/protocol-codec').record('historical-whole-conference-scope', {
        key: 'emnlp-2026', processId: crypto.randomUUID(), inventoryFile: options.inventoryFile,
        receiptFile: path.join(dir, 'inventory.receipt.json'), inventorySha256: hash('inventory'),
        receiptSha256: hash('receipt'), publishSha256: hash('publication'), memberSetSha256: catalog.stableHash(base.projectedPages),
        retainedSha256: plans.retainedPageDigest([]), outputs
    });
    const body = { ...original, wholeConference };
    const plan = plans.normalizePlan({ ...body, planSha256: catalog.stableHash(body) });
    return { base, plan, inventory, pages, records, whole, dir };
}

test('整会须同时包含原独立页、原会议汇总与全部任务页，选篇不能代替整会发布', t => {
    const { plan, inventory, dir, base } = completeConferenceFixture(t);
    const projection = aggregate.buildAggregateProjection({ plan, inventory, scoped: true });
    const result = aggregate.normalizeAggregateProjection(projection, plan);
    assert.equal(result.pageCoverage.inScopePageCount, 3);
    assert.equal(result.conference.length, 1);
    assert.equal(result.conferenceTaskPages.length, 1);
    assert.equal(aggregate.buildAggregateProjection({ plan: base, inventory, scoped: true }).conference.length, 0);
    assert.throws(() => aggregate.buildAggregateProjection({ plan, inventory }), /scoped/);
    const planFile = path.join(dir, 'conference.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    assert.throws(() => publication.loadDirectAuthority({ planFile, registryFile: planFile, projectionFile: planFile,
        selectedPaperIds: [id], waiveVisuals: true }), /整体发布/);
    for (const change of [
        p => { p.conferenceTaskPages = []; },
        p => { p.conference[0].outputPage.path = 'content/posts/other.md'; },
        p => { p.conferenceTaskPages[0].membershipEvidence.links[0].ordinal = 2; },
        p => { p.conference = []; }
    ]) {
        const tampered = structuredClone(projection);
        change(tampered);
        assert.throws(() => aggregate.normalizeAggregateProjection(tampered, plan), /整会/);
    }
});

test('整会拒绝缺页、原 PDF 改动、来源代次替换、错配出版目标和无正式凭证的伪造计划', t => {
    const { base, plan, pages, records, whole, dir } = completeConferenceFixture(t);
    const check = (pages, records) => whole.verifyMembers(base, pages, 'emnlp-2026', records);
    for (const subset of [pages.slice(1), pages.slice(0, 2), [...pages, pages[1]]]) {
        assert.throws(() => check(subset, records), /整会/);
    }
    for (const change of [
        p => { p.generation = hash('another generation'); },
        p => { p.completion.items[0].sourceProof.pdfSha256 = hash('another PDF'); },
        p => { p.publish.files[0].sourceSha256 = hash('another paper'); },
        p => { p.completion.aggregate.pagePath += '.other'; },
        p => { p.completion.items[0].paperId += '-other'; }
    ]) {
        const next = structuredClone(records);
        change(next);
        assert.throws(() => check(pages, next), /整会/);
    }
    assert.throws(() => whole.replay(plan, dir));
    const forged = structuredClone(plan);
    forged.wholeConference.key = 'other-2026';
    delete forged.planSha256;
    forged.planSha256 = catalog.stableHash(forged);
    assert.throws(() => plans.normalizePlan(forged), /整会/);
    const args = ['--dry-run', '--catalog', '/c.json', '--inventory', '/i.json', '--conference-projections', '/f.json',
        '--output', 'scope.json', '--whole-conference-process', crypto.randomUUID()];
    const cli = require('../scripts/historical-direct-rewrite-plan');
    assert.throws(() => cli.parseArgs(args));
    assert.equal(cli.parseArgs([...args, '--inventory-receipt', '/i.receipt.json']).receiptFile, '/i.receipt.json');
});
