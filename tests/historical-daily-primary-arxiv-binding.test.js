'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const api = require('../scripts/lib/historical-daily-primary-arxiv-binding.js');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const PAGE_KEY = `page:${'a'.repeat(64)}`;

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-primary-arxiv-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'content', 'posts'), { recursive: true });
    return root;
}

function post({ id = '2605.00329', version = 'v1', frontmatterId = null, title = 'Primary Paper', extra = '' } = {}) {
    const declared = frontmatterId === null ? '' : `paper_digest_arxiv_id: "${frontmatterId}"\n`;
    return `---\ntitle: "${title}"\ndate: 2026-05-04\n${declared}---\n\n# ${title}\n\n`
        + `✅ **7.5/10** | 前25% | #音频生成 | [arxiv](https://arxiv.org/abs/${id}${version})\n\n${extra}`;
}

function writePage(root, relative, bytes) {
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, bytes);
    return { pageKey: PAGE_KEY, pagePath: relative, pageContentSha256: hash(Buffer.from(bytes)),
        scope: { type: 'daily', key: '2026-05-04' } };
}

function hints(id = '2605.00329', selectedSources = ['body:arxiv-link']) {
    return { status: 'conflict', candidates: [
        { scheme: 'arxiv', value: '2210.13352', sources: ['body:arxiv-link'] },
        { scheme: 'arxiv', value: id, sources: selectedSources }
    ].sort((left, right) => left.value.localeCompare(right.value)) };
}

test('绑定唯一一条严格的旧版评分行链接，且不暴露旧正文', t => {
    const root = fixture(t); const relative = 'content/posts/2026-05-04-primary.md';
    const page = writePage(root, relative, post({ extra: 'Related work: https://arxiv.org/abs/2210.13352\nPOISON_OLD_BODY\n' }));
    const binding = api.build({ blogRoot: root, page, identityHints: hints() });
    assert.equal(binding.contract, api.contract);
    assert.equal(binding.mapping, api.mapping);
    assert.equal(binding.arxivId, '2605.00329');
    assert.equal(binding.originalUrl, 'https://arxiv.org/abs/2605.00329v1');
    assert.deepEqual(binding.candidateSources, ['body:arxiv-link']);
    assert.equal(binding.frontmatterArxivId, null);
    assert.equal(binding.filenameArxivId, null);
    assert.ok(binding.sourceByteEnd > binding.sourceByteStart);
    assert.equal(JSON.stringify(binding).includes('POISON_OLD_BODY'), false);
    assert.deepEqual(api.normalize(binding), binding);
});

test('frontmatter、文件名、评分行和候选来源只要存在就必须一致', t => {
    const root = fixture(t); const relative = 'content/posts/2026-07-16-primary-2605-00329.md';
    const page = writePage(root, relative, post({ frontmatterId: '2605.00329', version: '' }));
    const sources = ['body:arxiv-link', 'filename', 'frontmatter:paper_digest_arxiv_id'];
    const binding = api.build({ blogRoot: root, page, identityHints: hints('2605.00329', sources) });
    assert.equal(binding.frontmatterArxivId, '2605.00329');
    assert.equal(binding.filenameArxivId, '2605.00329');
    assert.deepEqual(binding.candidateSources, sources);
});

test('允许两个冻结页面绑定同一个规范 arXiv 身份', t => {
    const root = fixture(t); const ids = [];
    for (const [index, day] of ['26', '27'].entries()) {
        const relative = `content/posts/2026-05-${day}-duplicate.md`;
        const page = writePage(root, relative, post({ id: '2605.25605', title: `Duplicate ${day}` }));
        page.pageKey = `page:${String(index + 1).repeat(64)}`;
        ids.push(api.build({ blogRoot: root, page, identityHints: hints('2605.25605') }).arxivId);
    }
    assert.deepEqual(ids, ['2605.25605', '2605.25605']);
});

test('从多种方案的提示中接受唯一选中的 arXiv 候选', t => {
    const root = fixture(t); const relative = 'content/posts/multiple-schemes.md';
    const page = writePage(root, relative, post());
    const identityHints = { status: 'multiple', candidates: [
        { scheme: 'arxiv', value: '2605.00329', sources: ['body:arxiv-link'] },
        { scheme: 'openreview-forum-id', value: 'abcdef123', sources: ['body:openreview-link'] }
    ] };
    assert.equal(api.build({ blogRoot: root, page, identityHints }).arxivId, '2605.00329');
});

test('即使指向同一个 ID，多个带标注的链接也拒绝', t => {
    const root = fixture(t); const relative = 'content/posts/duplicate-link.md';
    const bytes = `${post()}\n🔥 **8/10** | 前25% | [arxiv](https://arxiv.org/abs/2605.00329)\n`;
    const page = writePage(root, relative, bytes);
    assert.throws(() => api.build({ blogRoot: root, page, identityHints: hints() }), /exactly one \[arxiv\]/);
});

test('严格评分元数据行之外的带标注 arXiv 链接一律拒绝', t => {
    const root = fixture(t); const relative = 'content/posts/non-score.md';
    const bytes = post().replace('✅ **7.5/10** | 前25% | #音频生成 | ', 'Related work: ');
    const page = writePage(root, relative, bytes);
    assert.throws(() => api.build({ blogRoot: root, page, identityHints: hints() }), /strict score metadata row/);
});

test('非规范的 arXiv 目标地址一律拒绝', t => {
    for (const [index, url] of [
        'http://arxiv.org/abs/2605.00329',
        'https://arxiv.org/pdf/2605.00329.pdf',
        'https://arxiv.org/abs/2605.00329?download=1',
        'https://arxiv.org/abs/2605.00329#page=1',
        'https://arxiv.org:443/abs/2605.00329',
        'https://user@arxiv.org/abs/2605.00329',
        'https://arxiv.org.evil.test/abs/2605.00329'
    ].entries()) {
        const root = fixture(t); const relative = `content/posts/bad-url-${index}.md`;
        const bytes = post().replace('https://arxiv.org/abs/2605.00329v1', url);
        const page = writePage(root, relative, bytes);
        assert.throws(() => api.build({ blogRoot: root, page, identityHints: hints() }), /strict score metadata row/);
    }
});

test('不在提示中或缺少正文链接来源的选择一律拒绝', t => {
    const root = fixture(t); const relative = 'content/posts/provenance.md';
    const page = writePage(root, relative, post());
    assert.throws(() => api.build({ blogRoot: root, page, identityHints: hints('2605.99999') }), /not a unique frozen/);
    assert.throws(() => api.build({ blogRoot: root, page,
        identityHints: hints('2605.00329', ['filename']) }), /missing body source evidence/);
});

test('frontmatter 与文件名不一致或缺少对应来源时拒绝', t => {
    const root = fixture(t);
    const declaredPage = writePage(root, 'content/posts/declared.md', post({ frontmatterId: '2605.00001' }));
    assert.throws(() => api.build({ blogRoot: root, page: declaredPage,
        identityHints: hints() }), /frontmatter arXiv ID disagrees/);
    const namedPage = writePage(root, 'content/posts/named-2605-00001.md', post());
    assert.throws(() => api.build({ blogRoot: root, page: namedPage,
        identityHints: hints() }), /filename arXiv ID disagrees/);
    const matching = writePage(root, 'content/posts/matching-2605-00329.md', post({ frontmatterId: '2605.00329' }));
    assert.throws(() => api.build({ blogRoot: root, page: matching,
        identityHints: hints() }), /frontmatter arXiv evidence is absent/);
});

test('拒绝字节漂移、不安全路径、符号链接、非法 UTF-8 和宽松 frontmatter', t => {
    const root = fixture(t); const relative = 'content/posts/safety.md'; const bytes = post();
    const page = writePage(root, relative, bytes);
    const drifted = { ...page, pageContentSha256: 'b'.repeat(64) };
    assert.throws(() => api.build({ blogRoot: root, page: drifted, identityHints: hints() }), /differ from inventory/);
    assert.throws(() => api.build({ blogRoot: root, page: { ...page, pagePath: '../escape.md' },
        identityHints: hints() }), /safe relative path/);
    const linked = 'content/posts/linked.md'; fs.symlinkSync(path.join(root, relative), path.join(root, linked));
    assert.throws(() => api.build({ blogRoot: root, page: { ...page, pagePath: linked },
        identityHints: hints() }), /cannot read frozen daily page/);
    const invalid = writePage(root, 'content/posts/invalid.md', Buffer.from([0xff, 0xfe, 0xfd]));
    assert.throws(() => api.build({ blogRoot: root, page: invalid, identityHints: hints() }), /not strict UTF-8/);
    const loose = writePage(root, 'content/posts/loose.md', post().replace('---\n', '---\r\n'));
    assert.throws(() => api.build({ blogRoot: root, page: loose, identityHints: hints() }), /lacks strict frontmatter/);
});

test('归一化器拒绝篡改和未知字段', t => {
    const root = fixture(t); const relative = 'content/posts/normalize.md';
    const page = writePage(root, relative, post());
    const binding = api.build({ blogRoot: root, page, identityHints: hints() });
    assert.throws(() => api.normalize({ ...binding, arxivId: '2605.00001' }), /binding is invalid/);
    assert.throws(() => api.normalize({ ...binding, unexpected: true }), /unknown or missing fields/);
});

test('正文单一身份重核拒绝过长 OpenReview ID，保留完整旧链接且不修改清单', t => {
    const root = fixture(t), relative = 'content/posts/old-review.md';
    const id = 'a'.repeat(128);
    const build = suffix => {
        const raw = `---\ntitle: 旧论文\n---\n[来源](https://openreview.net/forum?id=${id}${suffix})\n`;
        writePage(root, relative, raw);
        return { pages: [{ kind: 'paper', path: relative, contentSha256: hash(raw),
            identityHints: { status: 'single', candidates: [{ scheme: 'openreview-forum-id', value: id,
                sources: ['body:openreview-link'] }] } }] };
    };
    api.verifyBodyOnlyIdentityHints({ inventory: build('.'), blogRoot: root });
    assert.throws(() => api.verifyBodyOnlyIdentityHints({ inventory: build('.evil'), blogRoot: root }), /旧截断提示/);
    const good = build('&noteId=reply'), frozen = JSON.stringify(good);
    api.verifyBodyOnlyIdentityHints({ inventory: good, blogRoot: root });
    assert.equal(JSON.stringify(good), frozen);
    assert.throws(() => api.verifyBodyOnlyIdentityHints({ inventory: build('b'), blogRoot: root }), /旧截断提示/);
    const missing = build(''); fs.unlinkSync(path.join(root, relative));
    assert.throws(() => api.verifyBodyOnlyIdentityHints({ inventory: missing, blogRoot: root }), /cannot read/);
});

test('IEEE 正文提示只接受完整编号及可选的结尾斜杠，仍核对冻结页面', t => {
    const root = fixture(t), relative = 'content/posts/eusipco.md';
    const build = (suffix, id = '8411476', route = 'document', close = '>') => {
        const raw = `---\ntitle: EUSIPCO\n---\n第三方资源：${close === '>' ? '<' : close}https://ieeexplore.ieee.org/${route}/${id}${suffix}${close}\n`;
        writePage(root, relative, raw);
        return { pages: [{ kind: 'paper', path: relative, contentSha256: hash(raw),
            scope: { type: 'conference', key: 'eusipco-2026' },
            identityHints: { status: 'single', candidates: [{ scheme: 'icassp-arnumber',
                value: '8411476', sources: ['body:ieee-link'] }] } }] };
    };
    const check = inventory => api.verifyBodyOnlyIdentityHints({ inventory, blogRoot: root });
    for (const suffix of ['', '/', '/?ref=x', '/#abstract', '.']) check(build(suffix));
    check(build('/', '8411476', 'abstract/document'));
    check(build('', '8411476', 'abstract/document', '`'));
    for (const suffix of ['0/', 'x', '.evil', '%2F', '//', '/extra', '/123', '/.evil', '/%2F', '/.', '/;', '/;x', '/中文']) {
        assert.throws(() => check(build(suffix)), /旧截断提示/, suffix);
    }
    for (const id of ['08411476', '8411477']) assert.throws(() => check(build('/', id)), /旧截断提示/);
    const frozen = build('/');
    build('');
    assert.throws(() => check(frozen), /SHA 已变化/);
});

test('正文 arXiv 链接容许句末句点，不能把扩展后缀当作句末', t => {
    const root = fixture(t), relative = 'content/posts/old-arxiv.md';
    for (const [suffix, accepted] of [['.', true], ['v2.pdf.', true], ['.evil', false], ['.pdf123', false]]) {
        const raw = `---\ntitle: 旧论文\n---\n原文见 https://arxiv.org/abs/2601.12345${suffix} 后续说明。\n`;
        writePage(root, relative, raw);
        const inventory = { pages: [{ kind: 'paper', path: relative, contentSha256: hash(raw),
            identityHints: { status: 'single', candidates: [{ scheme: 'arxiv', value: '2601.12345', sources: ['body:arxiv-link'] }] } }] };
        const check = () => api.verifyBodyOnlyIdentityHints({ inventory, blogRoot: root });
        if (accepted) check(); else assert.throws(check, /旧截断提示/);
    }
});

function workbenchPage(t, { version = 1, change = text => text, legacy = false } = {}) {
    const root = fixture(t);
    const contract = 'researcher-workbench';
    const schema = require('../scripts/lib/protocol-codec').recordHeader(contract, contract);
    const target = '2611.29226' + (version === null ? '' : 'v' + version);
    const url = 'https://arxiv.org/abs/' + target;
    const rows = [
        '---', 'title: "Original title"', 'date: 2026-11-24', 'draft: false',
        'paper_digest_pipeline_owned: true', 'paper_digest_page_type: paper',
        'paper_digest_arxiv_id: "2611.29226"',
        ...(legacy ? ['paper_digest_workbench_contract: "researcher-workbench-v1"'] : [
            'paper_digest_workbench_contract: "researcher-workbench"',
            'paper_digest_workbench_schema_fingerprint: "' + schema.schemaFingerprint + '"'
        ]),
        'paper_digest_reader_title: "读者标题"', 'paper_digest_original_title: "Original title"',
        'paper_digest_arxiv_version: ' + version,
        'paper_digest_arxiv_versioned_id: ' + JSON.stringify(version === null ? null : target),
        'paper_digest_arxiv_abs_url: "' + url + '"',
        'paper_digest_arxiv_pdf_url: "https://arxiv.org/pdf/' + target + '.pdf"',
        'paper_digest_rank_bucket: "前50%"', 'paper_digest_document_type: "方法研究"',
        '---', '', '# 📄 读者标题', '', '> 英文题目：*[Original title](' + url + ')*', '',
        'POISON_OLD_BODY https://arxiv.org/abs/2301.02111', '',
        '<details>', '<summary>📎 论文与评分元数据</summary>', '',
        '排名：前50% | 文档类型：方法研究 | [arXiv 原文](' + url + ')', '', '</details>', '',
        '## ⚖️ 评分明细', ''
    ];
    const text = change(rows.join('\n'));
    const page = writePage(root, 'content/posts/2026-11-24-paper-2611-29226.md', text);
    page.scope.key = page.cohortDate = '2026-11-24';
    page.identityHints = { status: 'conflict', candidates: [
        { scheme: 'arxiv', value: '2301.02111', sources: ['body:arxiv-link'] },
        { scheme: 'arxiv', value: '2611.29226', sources: ['body:arxiv-link', 'filename',
            'frontmatter:paper_digest_arxiv_id', ...(version === null ? [] : ['frontmatter:paper_digest_arxiv_versioned_id'])] }
    ] };
    return { blogRoot: root, page, text, url };
}

test('新版日更逐字绑定标题与排名行，保留旧工作台空版本，并重放原候选集', t => {
    for (const options of [{}, { legacy: true, version: 2 }, { legacy: true, version: null }]) {
        const f = workbenchPage(t, options);
        const proof = api.build(f);
        assert.equal(proof.mapping, api.WORKBENCH_MAPPING);
        assert.equal(proof.originalUrl, f.url);
        assert.deepEqual(proof.identityHints, f.page.identityHints);
        assert.equal(JSON.stringify(proof).includes('POISON_OLD_BODY'), false);
        const segment = Buffer.from(f.text).subarray(proof.sourceByteStart, proof.sourceByteEnd);
        assert.equal(hash(segment), proof.semanticLineSha256);
        assert.equal(segment.toString(), '排名：前50% | 文档类型：方法研究 | [arXiv 原文](' + f.url + ')');
        assert.deepEqual(api.verifyDailyPrimaryArxivBinding({ blogRoot: f.blogRoot, paper: f.page, binding: proof }), proof);
        assert.throws(() => api.normalize({ ...proof, mapping: api.MAPPING }));
        f.page.identityHints.candidates[0].value = '2301.12111';
        assert.throws(() => api.verifyDailyPrimaryArxivBinding({ blogRoot: f.blogRoot, paper: f.page, binding: proof }));
    }
});

test('工作台身份、正文、版本、原文链接或完整候选集合不一致时拒绝，即使新页 SHA 已重新计算', t => {
    for (const [from, to] of [
        ['pipeline_owned: true', 'pipeline_owned: false'],
        ['page_type: paper', 'page_type: daily-summary'],
        ['draft: false', 'draft: true'], ['date: 2026-11-24', 'date: 2026-11-25'],
        ['workbench_schema_fingerprint: "', 'workbench_schema_fingerprint: "a'],
        ['arxiv_id: "2611.29226"', 'arxiv_id: "2611.29226"\npaper_digest_arxiv_id: "2611.29226"'],
        ['arxiv_id: "2611.29226"', 'arxiv_id: "2611.29226"\narxivId: "2301.02111"'],
        ['arxiv_version: 1', 'arxiv_version: null'], ['arxiv_version: 1', 'arxiv_version: 2'],
        ['versioned_id: "2611.29226v1"', 'versioned_id: "2611.29226v2"'],
        ['2611.29226v1.pdf', '2611.29226.pdf'], ['abs/2611.29226v1"', 'abs/2611.29226v10"'],
        ['*[Original title]', '*[Other paper]'], ['2611.29226v1)*', '2611.29226v2)*'],
        ['排名：前50%', '排名：前25%'], ['arXiv 原文](https://arxiv.org/abs/2611.29226v1)', 'arXiv 原文](https://arxiv.org/abs/2611.292260v1)'],
        ['POISON_OLD_BODY', '[arXiv 原文](https://arxiv.org/abs/2611.29226v1)'],
        ['POISON_OLD_BODY', '[arxiv](https://arxiv.org/abs/2301.02111)'],
        ['<summary>📎 论文与评分元数据</summary>', '<summary>参考文献</summary>'],
        ['2301.02111', '2301.02112']
    ]) {
        const f = workbenchPage(t, { change: text => text.replace(from, to) });
        assert.throws(() => api.build(f), { code: 'HISTORICAL_DAILY_PRIMARY_ARXIV_BINDING_INTEGRITY' }, from);
    }
    const f = workbenchPage(t);
    const renamed = writePage(f.blogRoot, 'content/posts/2026-11-24-paper-2611-29227.md', f.text);
    assert.throws(() => api.build({ ...f, page: { ...f.page, pagePath: renamed.pagePath } }));
    f.page.identityHints.candidates.reverse();
    assert.throws(() => api.build(f));
});

test('工作台论文的失败交接、计划重放和请求前复核均受原页字节约束', async t => {
    const planner = require('../scripts/lib/historical-direct-rewrite-plan');
    const catalogApi = require('../scripts/lib/historical-direct-rewrite-input-catalog');
    const { page, blogRoot } = workbenchPage(t);
    const inventory = { counts: { papers: 1 }, pageSetSha256: hash('pages'), ledgerSha256: hash('ledger'), pages: [
        { kind: 'paper', pageId: page.pageKey, path: page.pagePath, contentSha256: page.pageContentSha256,
            scope: page.scope, cohortDate: page.cohortDate, identityHints: page.identityHints }
    ] };
    const inventoryFile = path.join(blogRoot, 'inventory.json');
    fs.writeFileSync(inventoryFile, JSON.stringify(inventory));
    const catalog = catalogApi.buildScopedCatalog({ inventoryFile, blogRoot, arxivOnly: true });
    const args = { inventory, blogRoot, catalog, catalogFileSha256: hash(catalogApi.prettyBytes(catalog)) };
    const plan = planner.normalizePlan(planner.buildDirectRewritePlan(args));
    assert.equal(plan.queue.length, 1);
    assert.equal(plan.queue[0].paperId, 'arxiv:2611.29226');
    assert.equal(plan.queue[0].pages[0].mapping, api.WORKBENCH_MAPPING);
    const handoff = planner.buildArxivFreshFailureHandoff({ plan, generation: 1,
        paperId: plan.queue[0].paperId, error: new Error('fixture') });
    assert.deepEqual(planner.normalizeArxivFreshFailureHandoff(handoff).dailyPrimaryArxivBindings,
        plan.dailyPrimaryArxivBindings);
    planner.verifySelectedHistoricalIdentityLinks(plan.queue, blogRoot, plan.dailyPrimaryArxivBindings);
    assert.throws(() => planner.verifySelectedHistoricalIdentityLinks(plan.queue, blogRoot));
    fs.appendFileSync(path.join(blogRoot, page.pagePath), 'changed');
    assert.throws(() => planner.buildDirectRewritePlan(args), /bytes differ/);
    let calls = 0;
    await assert.rejects(planner.prepareDirectSources({ plan, apply: true, blogRoot,
        freshArxivSourceRoot: blogRoot, freshArxivFailureHandoffRoot: blogRoot },
    { captureFreshArxivRewriteSource: () => { calls += 1; } }), /bytes differ/);
    assert.equal(calls, 0);
});

test('不能把工作台绑定改写为旧版评分行绑定，新计划和请求前均拒绝重新计算摘要的降级记录', t => {
    const planner = require('../scripts/lib/historical-direct-rewrite-plan');
    const codec = require('../scripts/lib/protocol-codec');
    const { page, blogRoot } = workbenchPage(t);
    const binding = { ...api.build({ page, blogRoot }), ...codec.recordHeader(api.CONTRACT, api.CONTRACT),
        mapping: api.MAPPING, linkLabel: 'arxiv' };
    delete binding.identityHints;
    delete binding.bindingSha256;
    binding.bindingSha256 = planner.stableHash(binding);
    // 旧结构和自哈希均合法，但真实文件没有旧评分行。
    assert.deepEqual(api.normalize(binding), binding);
    const paperId = 'arxiv:' + binding.arxivId;
    assert.throws(() => planner.arxivPageProjections({ pages: [page] }, new Set([paperId]), [binding], blogRoot));
    const item = { paperId, route: { kind: 'arxiv-fresh-fetch', arxivId: binding.arxivId },
        pages: [{ ...page, mapping: api.MAPPING, historicalArxivLink: { hintSources: binding.candidateSources } }] };
    assert.throws(() => planner.verifySelectedHistoricalIdentityLinks([item], blogRoot, [binding]));
    assert.doesNotThrow(() => planner.verifySelectedHistoricalIdentityLinks([], blogRoot, [binding]));
});

test('旧协议只读重放保留签名，原页变化后仅阻断所选旧绑定', t => {
    const planner = require('../scripts/lib/historical-direct-rewrite-plan');
    const blogRoot = fixture(t);
    const page = writePage(blogRoot, 'content/posts/old.md', post());
    const binding = api.build({ blogRoot, page, identityHints: hints() });
    const original = structuredClone(binding);
    const item = { route: { kind: 'arxiv-fresh-fetch', arxivId: binding.arxivId },
        pages: [{ ...page, mapping: api.MAPPING, historicalArxivLink: { hintSources: binding.candidateSources } }] };
    planner.verifySelectedHistoricalIdentityLinks([item], blogRoot, [binding]);
    fs.appendFileSync(path.join(blogRoot, page.pagePath), 'changed');
    assert.doesNotThrow(() => planner.verifySelectedHistoricalIdentityLinks([], blogRoot, [binding]));
    assert.throws(() => planner.verifySelectedHistoricalIdentityLinks([item], blogRoot, [binding]), /bytes differ/);
    assert.deepEqual(api.normalize(binding), original);
});

test('不能删除正文里的其他候选，把工作台多候选伪装成单提示', t => {
    const planner = require('../scripts/lib/historical-direct-rewrite-plan');
    const { page, blogRoot } = workbenchPage(t);
    const hint = page.identityHints.candidates[1];
    for (const sources of [hint.sources, ['body:arxiv-link'], ['filename']]) {
        const item = { route: { kind: 'arxiv-fresh-fetch', arxivId: hint.value },
            pages: [{ ...page, mapping: 'frozen-single-arxiv-identity-hint', historicalArxivLink: { hintSources: sources } }] };
        assert.throws(() => planner.verifySelectedHistoricalIdentityLinks([item], blogRoot), /实际候选|真实候选/);
    }
    const single = workbenchPage(t, { change: text => text.replace('https://arxiv.org/abs/2301.02111', '') });
    const item = { route: { kind: 'arxiv-fresh-fetch', arxivId: hint.value },
        pages: [{ ...single.page, mapping: 'frozen-single-arxiv-identity-hint',
            historicalArxivLink: { hintSources: hint.sources } }] };
    planner.verifySelectedHistoricalIdentityLinks([item], single.blogRoot);
});
