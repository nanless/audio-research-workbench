'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const api = require('../scripts/lib/historical-direct-publication');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const publicationId = '12345678-1234-4123-8123-123456789abc';
const pagePath = 'content/posts/2026-11-20-example-2611-00001.md';
const prefix = 'static/client/papers/2026-11-20/2611-00001/';
const citationPath = prefix + 'citation.json';

function makeFiles(prior, edit = () => {}) {
    const id = '2611.00001';
    const resolved = prior ? id + 'v1' : id;
    const abs = 'https://arxiv.org/abs/' + resolved;
    const pdf = 'https://arxiv.org/pdf/' + resolved + '.pdf';
    const info = { arxivId: id, absUrl: abs, pdfUrl: pdf, arxivVersionedId: prior ? resolved : null };
    const files = new Map([
        [citationPath, Buffer.from(JSON.stringify({ ...info, id: resolved }))],
        [prefix + 'rethink-context.json', Buffer.from(JSON.stringify(info))],
        [prefix + 'citation.bib', Buffer.from('eprint = {' + resolved + '},\nurl = {' + abs + '}\n')],
        [prefix + 'citation.ris', Buffer.from('ID  - ' + resolved + '\nUR  - ' + abs + '\nL1  - ' + pdf + '\n')]
    ]);
    const header = {
        date: '2026-11-20', draft: false, paper_digest_pipeline_owned: true, paper_digest_page_type: 'paper',
        paper_digest_arxiv_id: id, paper_digest_arxiv_version: prior ? 1 : null,
        paper_digest_arxiv_versioned_id: prior ? resolved : null,
        paper_digest_arxiv_abs_url: abs, paper_digest_arxiv_pdf_url: pdf, paper_digest_sidecars: {}
    };
    for (const [relative, bytes] of files) {
        const url = (prior ? '/audio-paper-digest-blog/' : '/audio-research-portal/') + relative.slice(7);
        header.paper_digest_sidecars[path.basename(relative)] = { url, sha256: sha(bytes) };
    }
    edit(header, files);
    const frontmatter = Object.entries(header).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n');
    files.set(pagePath, Buffer.from('---\n' + frontmatter + '\n---\nPaper\n'));
    return files;
}

function fixture(t, options = {}) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'publication-assets-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const blogRepo = path.join(root, 'blog');
    const outputRoot = path.join(root, 'output');
    fs.mkdirSync(blogRepo);
    fs.mkdirSync(outputRoot);
    const git = (...args) => execFileSync('git', ['-C', blogRepo, '-c', 'user.name=Test', '-c',
        'user.email=unit@example.invalid', ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    const old = makeFiles(true, options.old);
    const next = makeFiles(false, options.next);
    if (options.shared) old.set('content/posts/other.md', old.get(pagePath));
    if (options.escapedShared) old.set('content/posts/other.md',
        Buffer.from(old.get(pagePath).toString().replace('paper_digest_sidecars:', '"\\u0070aper_digest_sidecars":')));
    if (options.unrelated) old.set('content/posts/unrelated.md', Buffer.from('---\ndescription: "legacy\n---\n'));
    if (options.newShared) next.set('content/posts/other.md', next.get(pagePath));
    if (options.other) {
        old.set('static/images/papers/same.png', Buffer.from('old'));
        next.set('static/images/papers/same.png', Buffer.from('new'));
    }
    for (const [relative, bytes] of old) {
        const filename = path.join(blogRepo, relative);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        fs.writeFileSync(filename, bytes);
    }
    git('add', '--all');
    const treeOid = git('write-tree');
    const head = git('commit-tree', treeOid, '-m', 'fixture');
    const contentTreeOid = git('rev-parse', head + ':content/posts');
    const producer = { kind: 'direct-page-staging', paperId: 'arxiv:2611.00001',
        runId: publicationId, manifestSha256: sha('test') };
    const artifacts = [...next].map(([relative, data]) => {
        const md = relative.endsWith('.md');
        return { path: relative, sha256: sha(data), baselineSha256: md && old.has(relative) ? sha(old.get(relative)) : null,
            producers: [{ ...producer }], source: md
                ? { kind: 'direct-page-staging', directory: 'stage', stagedPath: 'pages/' + relative }
                : { kind: 'direct-page-asset', directory: 'stage', path: relative } };
    }).sort((a, b) => a.path.localeCompare(b.path));
    options.edit?.(artifacts);
    const projection = { pageCoverage: { inventoryPageCount: 1, coveredPageCount: 1 },
        retainedPageSetSha256: api.stableHash([]) };
    projection.pageCoverageSha256 = api.stableHash(projection.pageCoverage);
    const plan = { planSha256: sha('plan') };
    const proof = { plan, retainedDisposition: { ...projection, rewrittenPageCount: 1 },
        artifactSetSha256: api.stableHash(artifacts) };
    proof.proofSha256 = api.stableHash(proof);
    const authority = { artifacts, proof, retainedPages: [], roots: {}, projection, plan,
        visualDisposition: api.buildStandingWaiveVisualDisposition({ plan }),
        publicationScope: 'full-history', selectedPaperIds: [] };
    const args = { blogRepo, outputRoot, publicationId };
    const deps = {
        blogState: () => ({ head, treeOid, contentTreeOid, clean: true, remoteName: 'origin',
            remoteIdentitySha256: sha('repo'), remoteOid: head, branch: 'main',
            hugoConfig: { path: 'hugo.yaml', sha256: sha('config') } }),
        loadAuthority: () => authority, sourceBytes: record => next.get(record.path)
    };
    return { args, deps, next, old, artifacts, build: () => api.buildPlan(args, deps) };
}

test('旧版引用指向有版本号的原文，重建计划和生成均复算同一单篇的四件附件', t => {
    const { build, old, next, args, deps, artifacts } = fixture(t, { unrelated: true });
    const plan = build();
    assert.equal(plan.exactDelta.length, 5);
    for (const file of plan.files) {
        assert.equal(file.operation, 'replace');
        assert.equal(file.baselineSha256, sha(old.get(file.path)));
        assert.equal(file.sha256, sha(next.get(file.path)));
    }
    assert.equal(artifacts.find(r => r.path === citationPath).baselineSha256, null);
    api.writePlan({ ...args, plan });
    assert.equal(api.generate({ ...args, apply: true }, deps).status, 'generated');
    assert.equal(api.generate(args, deps).status, 'dry-run');
    // 最小夹具没有标签证明，必须在语义审查或推送之前被拒绝。
    assert.throws(() => api.review({ ...args, apply: true }, { ...deps,
        semanticReview: () => assert.fail('缺少页面证明时不应送审')
    }), /历史 Markdown 页面的固定格式检查失败/);
    assert.throws(() => api.publish(args, deps), /审查|review|不存在|缺少/);
    next.set(citationPath, Buffer.from('changed after staging'));
    assert.throws(() => api.generate(args, deps), /字节与清单不一致/);
    fs.writeFileSync(path.join(args.blogRepo, citationPath), 'changed after planning');
    assert.throws(() => api.generate(args, deps), /工作区文件与 baseHead/);
});

for (const [title, options, message] of [
    ['原页声明的 SHA 与基线文件不同', { old: h => { h.paper_digest_sidecars['citation.json'].sha256 = sha('other'); } }, /附件路径或摘要/],
    ['原页属于另一篇', { old: h => { h.paper_digest_arxiv_id = '2611.00002'; } }, /同一 arXiv ID/],
    ['新页日期错位', { next: h => { h.date = '2026-11-21'; } }, /同一日期/],
    ['同名附件实际属于另一页', { next: h => { h.paper_digest_sidecars['citation.json'].url = '/other/citation.json'; } }, /附件路径或摘要/],
    ['旧 JSON 身份被改且重算了页面引用 SHA', { old: (h, files) => {
        const bytes = Buffer.from(JSON.stringify({ id: '2611.00002' }));
        files.set(citationPath, bytes);
        h.paper_digest_sidecars['citation.json'].sha256 = sha(bytes);
    } }, /身份不匹配/],
    ['新 RIS 换了身份并重算页头 SHA', { next: (h, files) => {
        const ris = prefix + 'citation.ris';
        const bytes = Buffer.from(files.get(ris).toString().replace('ID  - 2611.00001', 'ID  - 2611.00002'));
        files.set(ris, bytes);
        h.paper_digest_sidecars['citation.ris'].sha256 = sha(bytes);
    } }, /身份不匹配/],
    ['同名附件来自其他论文的暂存目录', { edit: a => {
        a.find(r => r.path === citationPath).source.directory = 'other';
    } }, /暂存来源不符/],
    ['原页属于汇总', { old: h => { h.paper_digest_page_type = 'index'; } }, /正式论文页/],
    ['另一旧页共用同一路径', { shared: true }, /多页共用/],
    ['另一旧页通过转义键共用同一路径', { escapedShared: true }, /多页共用/],
    ['另一新页共用同一路径', { newShared: true }, /多页共用/],
    ['同一附件存在多个生产来源', { edit: a => {
        const item = a.find(r => r.path === citationPath);
        item.producers.push(item.producers[0]);
    } }, /共用/],
    ['不允许借论文附件覆盖普通图片', { other: true }, /未纳入原基线/],
    ['缺一份旧附件', { old: (_, files) => files.delete(citationPath) }, /客户端附件缺失/],
    ['缺一份新附件', { next: (_, files) => files.delete(citationPath) }, /客户端附件缺失/],
    ['冻结论文页与真实基线不符', { edit: a => {
        a.find(r => r.path === pagePath).baselineSha256 = sha('forged');
    } }, /已保存的基线/]
]) {
    test('既有附件拒绝' + title, t => {
        const { build } = fixture(t, options);
        assert.throws(build, message);
    });
}

test('即使重算外层哈希，生成仍拒绝伪造的附件旧 SHA', t => {
    const { build, args, deps } = fixture(t);
    const plan = build();
    const file = plan.files.find(r => r.path === citationPath);
    file.baselineSha256 = sha('other content');
    plan.exactDelta.find(r => r.path === citationPath).baselineSha256 = file.baselineSha256;
    plan.fileSetSha256 = api.stableHash(plan.files);
    plan.exactDeltaSha256 = api.stableHash(plan.exactDelta);
    delete plan.planSha256;
    plan.planSha256 = api.stableHash(plan);
    api.writePlan({ ...args, plan });
    assert.throws(() => api.generate(args, deps), /各生成来源的证明与已保存的发布计划不同/);
});
