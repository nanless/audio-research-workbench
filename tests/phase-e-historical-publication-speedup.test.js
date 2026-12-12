'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const api = require('../scripts/lib/historical-direct-publication.js');
const protocols = require('../scripts/lib/protocol-codec.js');

const projectRoot = path.resolve(__dirname, '..');
const apiFile = require.resolve('../scripts/lib/historical-direct-publication.js');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const hash = char => char.repeat(64);
const now = '2026-12-09T10:00:00.000Z';

function mkTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function runGit(repo, args) {
    const res = childProcess.spawnSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        env: { ...process.env, LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }
    });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
}

function initBlogRepoWithRemote(root) {
    const remote = path.join(root, 'remote.git');
    const blog = path.join(root, 'blog');
    fs.mkdirSync(remote, { recursive: true });
    fs.mkdirSync(blog, { recursive: true });
    runGit(remote, ['init', '--bare', '-q', '--initial-branch=main']);
    runGit(blog, ['init', '-q', '--initial-branch=main']);
    runGit(blog, ['config', 'user.email', 'test@example.invalid']);
    runGit(blog, ['config', 'user.name', 'Test User']);
    runGit(blog, ['remote', 'add', 'origin', remote]);
    fs.writeFileSync(path.join(blog, 'hugo.yaml'), 'baseURL: "https://example.invalid/"\ntitle: "Test Site"\n');
    fs.mkdirSync(path.join(blog, 'content', 'posts'), { recursive: true });
    return { blog, remote };
}

function makeMarkdown(title, body, pageType = 'paper') {
    const regSha = hash('a');
    return Buffer.from(
        `---\ntitle: "${title}"\ndate: 2026-09-01\npaper_digest_pipeline_owned: true\n`
        + `paper_digest_page_type: ${pageType}\n`
        + `paper_digest_tags_contract: "paper-tag-flat-tags"\n`
        + `paper_digest_tags_registry_sha256: "${regSha}"\n`
        + `paper_digest_tags_registry_version: "paper-tag-catalog"\n`
        + `draft: false\n---\n\n${body}\n`
    );
}

function buildSyntheticAuthority({ artifacts, retainedPages = [] }) {
    const planStub = { planSha256: hash('1') };
    const visualDisposition = api.buildStandingWaiveVisualDisposition({ plan: planStub });
    const rewrittenPages = artifacts.filter(a => a.path.startsWith('content/posts/') && a.path.endsWith('.md'));
    const inventoryCount = rewrittenPages.length + retainedPages.length;
    const pageCoverage = {
        inventoryPageCount: inventoryCount,
        coveredPageCount: inventoryCount,
        paperPageCount: rewrittenPages.length,
        aggregatePageCount: 0,
        conferenceTaskPageCount: 0,
        retainedUnchangedPageCount: retainedPages.length,
        uncoveredPageKeys: [],
        coveredPageSetSha256: hash('3'),
        publicationReady: true
    };
    const projection = {
        retainedPageSetSha256: api.stableHash(retainedPages),
        pageCoverageSha256: api.stableHash(pageCoverage),
        pageCoverage
    };
    const proofBody = {
        fixture: true,
        plan: { planSha256: planStub.planSha256 },
        retainedDisposition: {
            retainedPageSetSha256: projection.retainedPageSetSha256,
            pageCoverageSha256: projection.pageCoverageSha256,
            pageCoverage,
            retainedCount: retainedPages.length,
            rewrittenPageCount: rewrittenPages.length
        },
        artifactSetSha256: api.stableHash(artifacts)
    };
    return {
        plan: planStub,
        artifacts,
        proof: { ...proofBody, proofSha256: api.stableHash(proofBody) },
        projection,
        retainedPages,
        visualDisposition,
        publicationScope: 'full-history',
        selectedPaperIds: [],
        roots: {}
    };
}

test('Phase E-1b [1]: 共享 2-hex 审查缓存 + 不可变证明嵌入 + 非重叠 replan 基线刷新（含重叠/非祖先/篡改拒绝）', t => {
    const root = mkTempDir(t, 'phase-e-replan-cache-');
    const { blog } = initBlogRepoWithRemote(root);
    const outputRoot = path.join(root, 'runtime', 'historical-direct-publications');
    const sharedDir = path.join(root, 'runtime', 'historical-direct-review-checkpoints');
    fs.mkdirSync(outputRoot, { recursive: true });

    const pagePath = 'content/posts/2026-08-08-paper.md';
    const retainedPath = 'content/posts/2026-08-08-retained.md';
    const baseBytes = makeMarkdown('Old Paper', 'old body');
    const nextBytes = makeMarkdown('New Paper', 'updated body');
    const retainedBytes = makeMarkdown('Retained Task', 'retained body');
    fs.writeFileSync(path.join(blog, pagePath), baseBytes);
    fs.writeFileSync(path.join(blog, retainedPath), retainedBytes);
    runGit(blog, ['add', '.']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'base commit']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    const head1 = runGit(blog, ['rev-parse', 'HEAD']);

    const authority = buildSyntheticAuthority({
        artifacts: [{
            path: pagePath,
            sha256: sha(nextBytes),
            baselineSha256: sha(baseBytes),
            producers: [{ kind: 'direct-page-staging', paperId: 'arxiv:2608.00001' }],
            source: { kind: 'fixture' }
        }],
        retainedPages: [{
            pageKey: `page:${sha(retainedPath)}`,
            path: retainedPath,
            previousContentSha256: sha(retainedBytes),
            reason: 'retained task page'
        }]
    });

    // Helper python runner that calls real historical-direct-review.py with --shared-checkpoint-dir
    // and mocks only the LLM publisher (fail-on-call when expectReuse=true)
    const controlledReviewHelper = path.join(root, 'controlled-shared-review.py');
    fs.writeFileSync(controlledReviewHelper, `
import importlib.util, json, sys, types
from pathlib import Path
script = Path(sys.argv[1])
sys.path.insert(0, str(script.parent))
spec = importlib.util.spec_from_file_location('hdr_e1b', script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
args = sys.argv[2:]
def opt(name): return args[args.index(name) + 1]
expect_reuse = '--expect-reuse' in args
calls = {'n': 0}
def fake_chunk(chunk, _title, **_kw):
    calls['n'] += 1
    if expect_reuse:
        raise AssertionError('shared review cache hit must not invoke LLM')
    return True, [], chunk
fake_mod = types.SimpleNamespace(
    get_blog_review_chunk_chars=lambda: 20000,
    split_review_content=lambda c, _l: [c],
    parse_markdown_images=lambda _c: [],
    _llm_review_post_chunk=fake_chunk,
)
mod.load_publish_to_blog = lambda: fake_mod
res = mod.run(opt('--request'), opt('--output'), opt('--checkpoint-dir'),
              int(opt('--concurrency')), shared_checkpoint_root=opt('--shared-checkpoint-dir'))
Path(opt('--calls-file')).write_text(json.dumps(calls), encoding='utf-8')
sys.exit(0 if res['passed'] else 1)
`, 'utf8');

    const runControlledSemantic = (expectReuse, callsFile) => ({ loadedPlan, generation, blogRepo, protocol }) => {
        const request = {
            ...protocols.recordHeader('historical-direct-semantic-review-request', 'historical-direct-semantic-review-request'),
            publicationId: loadedPlan.plan.publicationId,
            generationSha256: generation.manifest.generationSha256,
            reviewProtocolFingerprint: protocol,
            semanticProtocol: api.semanticReviewProtocol(),
            blogRepo: path.resolve(blogRepo),
            bundleRoot: path.resolve(generation.root, 'bundle'),
            files: generation.manifest.files.map(item => ({
                path: item.path, sha256: item.sha256,
                ...(item.paperId ? { paperId: item.paperId } : {})
            }))
        };
        request.fileSetSha256 = api.stableHash(request.files);
        const reqPath = path.join(loadedPlan.directory, 'semantic-review-request.json');
        fs.writeFileSync(reqPath, `${JSON.stringify(request, null, 2)}\n`);
        const outPath = path.join(loadedPlan.directory, 'semantic-review.json');
        const cpDir = path.join(loadedPlan.directory, 'semantic-review-checkpoints');
        const res = childProcess.spawnSync('bash', [
            path.join(projectRoot, 'scripts/python-runtime.sh'),
            controlledReviewHelper,
            path.join(projectRoot, 'scripts/historical-direct-review.py'),
            '--request', reqPath,
            '--output', outPath,
            '--checkpoint-dir', cpDir,
            '--shared-checkpoint-dir', sharedDir,
            '--concurrency', String(api.historicalReviewConcurrency()),
            '--calls-file', callsFile,
            ...(expectReuse ? ['--expect-reuse'] : [])
        ], { cwd: projectRoot, encoding: 'utf8', timeout: 30000 });
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const bytes = fs.readFileSync(outPath);
        return { receipt: JSON.parse(bytes.toString('utf8')), fileSha256: sha(bytes) };
    };

    const pub1 = '11111111-1111-4111-8111-111111111111';
    const pub2 = '22222222-2222-4222-8222-222222222222';
    const calls1 = path.join(root, 'calls1.json');
    const calls2 = path.join(root, 'calls2.json');
    const calls3 = path.join(root, 'calls3.json');

    const baseDeps = {
        loadAuthority: () => authority,
        sourceBytes: () => nextBytes,
        validatePublishedTagCatalog: () => ({ valid: true }),
        hugoVersion: 'hugo v0.phase-e',
        hugoGate: () => ({ status: 'passed', engine: 'hugo', version: 'hugo v0.phase-e' }),
        now: () => now
    };

    // 1) Initial plan + generate + review at head1
    const plan1 = api.buildPlan({ publicationId: pub1, authorityOptions: {}, blogRepo: blog, createdAt: now }, baseDeps);
    assert.equal(plan1.blogBaseline.head, head1);
    api.writePlan({ outputRoot, plan: plan1 });
    api.generate({ outputRoot, publicationId: pub1, authorityOptions: {}, blogRepo: blog, apply: true }, baseDeps);
    const rev1 = api.review({ outputRoot, publicationId: pub1, blogRepo: blog, apply: true }, {
        ...baseDeps, semanticReview: runControlledSemantic(false, calls1)
    });
    assert.equal(rev1.status, 'reviewed');
    assert.equal(JSON.parse(fs.readFileSync(calls1, 'utf8')).n, 1);
    assert.equal(rev1.receipt.semanticReview.cacheProofs.freshReviews, 1);
    assert.equal(rev1.receipt.semanticReview.cacheProofs.sharedCacheHits, 0);

    // Verify 2-hex sharded shared cache directory was created
    const shards = fs.readdirSync(sharedDir).filter(name => /^[a-f0-9]{2}$/.test(name));
    assert.ok(shards.length >= 1, 'shared cache must use 2-hex shard subdirectories');

    // 2) Advance main + origin/main with NON-OVERLAPPING daily commit
    fs.writeFileSync(path.join(blog, 'content/posts/2026-12-09.md'), makeMarkdown('Daily 2026-12-09', 'daily summary', 'index'));
    runGit(blog, ['add', 'content/posts/2026-12-09.md']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'daily digest non-overlapping']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    const head2 = runGit(blog, ['rev-parse', 'HEAD']);
    assert.notEqual(head2, head1);

    // 2a) Dry-run replan
    const dryReplan = api.replan({ outputRoot, publicationId: pub1, blogRepo: blog, apply: false }, baseDeps);
    assert.equal(dryReplan.status, 'dry-run');
    assert.equal(dryReplan.oldBaseHead, head1);
    assert.equal(dryReplan.newBaseHead, head2);
    assert.deepEqual(dryReplan.overlappingPaths, []);
    assert.equal(dryReplan.changedPathsCount, 1);

    // 2b) Forked replan into pub2 -> generate + review hits 100% shared cache (0 LLM calls!)
    const forked = api.replan({ outputRoot, publicationId: pub1, newPublicationId: pub2, blogRepo: blog, apply: true }, baseDeps);
    assert.equal(forked.status, 'replanned');
    assert.equal(forked.plan.blogBaseline.head, head2);
    assert.equal(fs.existsSync(forked.rebaseReceiptPath), true);
    api.generate({ outputRoot, publicationId: pub2, authorityOptions: {}, blogRepo: blog, apply: true }, baseDeps);
    const rev2 = api.review({ outputRoot, publicationId: pub2, blogRepo: blog, apply: true }, {
        ...baseDeps, semanticReview: runControlledSemantic(true, calls2)
    });
    assert.equal(rev2.status, 'reviewed');
    assert.equal(JSON.parse(fs.readFileSync(calls2, 'utf8')).n, 0, 'forked replan must reuse shared cache with 0 LLM calls');
    assert.equal(rev2.receipt.semanticReview.cacheProofs.sharedCacheHits, 1);

    // 2c) In-place replan on pub1 -> archives old plan/review, preserves bundle, hits 100% shared cache (0 LLM calls!)
    const inPlace = api.replan({ outputRoot, publicationId: pub1, blogRepo: blog, apply: true }, baseDeps);
    assert.equal(inPlace.status, 'replanned');
    assert.equal(inPlace.plan.blogBaseline.head, head2);
    assert.equal(fs.existsSync(path.join(outputRoot, pub1, 'rebased-plans', plan1.planSha256, 'plan.json')), true);
    api.generate({ outputRoot, publicationId: pub1, authorityOptions: {}, blogRepo: blog, apply: true }, baseDeps);
    const rev1Rebased = api.review({ outputRoot, publicationId: pub1, blogRepo: blog, apply: true }, {
        ...baseDeps, semanticReview: runControlledSemantic(true, calls3)
    });
    assert.equal(rev1Rebased.status, 'reviewed');
    assert.equal(JSON.parse(fs.readFileSync(calls3, 'utf8')).n, 0, 'in-place replan must reuse shared cache with 0 LLM calls');
    assert.equal(rev1Rebased.receipt.semanticReview.cacheProofs.sharedCacheHits, 1);

    // 2d) Delete shared cache completely: pub1 & pub2 remain 100% self-contained & pass loadReview()!
    fs.rmSync(sharedDir, { recursive: true, force: true });
    assert.equal(api.loadReview(api.loadPlan({ outputRoot, publicationId: pub1 })).receipt.baseHead, head2);
    assert.equal(api.loadReview(api.loadPlan({ outputRoot, publicationId: pub2 })).receipt.baseHead, head2);

    // 2e) Negative: tampering semantic-review-cache-proofs.json fails loadReview() closed!
    const proofsFile = path.join(outputRoot, pub2, 'semantic-review-cache-proofs.json');
    const origProofs = fs.readFileSync(proofsFile);
    fs.writeFileSync(proofsFile, JSON.stringify({ ...JSON.parse(origProofs), proofs: [] }));
    assert.throws(() => api.loadReview(api.loadPlan({ outputRoot, publicationId: pub2 })), /共享审查缓存命中证明/);
    fs.writeFileSync(proofsFile, origProofs);

    // 3) Negative: non-ancestor HEAD fails replan closed
    assert.throws(() => api.replan({ outputRoot, publicationId: pub1, blogRepo: blog, apply: false }, {
        ...baseDeps,
        blogState: () => ({ ...api.defaultBlogState(blog), head: '9'.repeat(40), remoteOid: '9'.repeat(40) }),
        isAncestor: () => false
    }), /不是当前 main HEAD .* 的祖先/);

    // 4) Negative: overlapping commit modifying target file fails replan closed
    fs.writeFileSync(path.join(blog, pagePath), makeMarkdown('Conflicting Edit', 'conflicting body'));
    runGit(blog, ['add', pagePath]);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'overlapping edit']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    assert.throws(() => api.replan({ outputRoot, publicationId: pub1, blogRepo: blog, apply: false }, baseDeps), /重叠的路径/);

    // 5) Negative: overlapping commit modifying retained page fails replan closed
    const pub3 = '33333333-3333-4333-8333-333333333333';
    const head3 = runGit(blog, ['rev-parse', 'HEAD']);
    const auth3 = buildSyntheticAuthority({
        artifacts: [{
            path: pagePath,
            sha256: sha(nextBytes),
            baselineSha256: sha(fs.readFileSync(path.join(blog, pagePath))),
            producers: [{ kind: 'direct-page-staging', paperId: 'arxiv:2608.00001' }],
            source: { kind: 'fixture' }
        }],
        retainedPages: [{
            pageKey: `page:${sha(retainedPath)}`,
            path: retainedPath,
            previousContentSha256: sha(retainedBytes),
            reason: 'retained task page'
        }]
    });
    const plan3 = api.buildPlan({ publicationId: pub3, authorityOptions: {}, blogRepo: blog, createdAt: now }, { ...baseDeps, loadAuthority: () => auth3 });
    assert.equal(plan3.blogBaseline.head, head3);
    api.writePlan({ outputRoot, plan: plan3 });
    fs.writeFileSync(path.join(blog, retainedPath), makeMarkdown('Retained Mutated', 'mutated'));
    runGit(blog, ['add', retainedPath]);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'touch retained page']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    assert.throws(() => api.replan({ outputRoot, publicationId: pub3, blogRepo: blog, apply: false }, baseDeps), /重叠的路径/);
});

test('Phase E-1b [2]: defaultHugoGate 使用 --contentDir 增量叠加，不复制全库且拦截渲染错误与符号链接', t => {
    const hugoCheck = childProcess.spawnSync('hugo', ['version'], { encoding: 'utf8' });
    if (hugoCheck.error || hugoCheck.status !== 0) return t.skip('Hugo binary not available');

    const root = mkTempDir(t, 'phase-e-hugo-overlay-');
    const blog = path.join(root, 'blog');
    fs.mkdirSync(path.join(blog, 'content', 'posts'), { recursive: true });
    fs.mkdirSync(path.join(blog, 'layouts', '_default'), { recursive: true });
    fs.mkdirSync(path.join(blog, 'assets', 'css'), { recursive: true });
    // Deliberately enableGitInfo: true to verify overlay overrides it cleanly without git init/commit!
    fs.writeFileSync(path.join(blog, 'hugo.yaml'), 'baseURL: "https://example.invalid/"\ntitle: "Overlay Test"\nenableGitInfo: true\n');
    fs.writeFileSync(path.join(blog, 'layouts/_default/single.html'),
        '<!doctype html><html><head><title>{{ .Title }}</title></head><body><div class="post-content">{{ .Content }}</div></body></html>\n');
    fs.writeFileSync(path.join(blog, 'layouts/index.html'), '<html><body>ok</body></html>\n');
    fs.writeFileSync(path.join(blog, 'assets/css/site.css'), 'body { color: #111; }\n');
    // Poison unrelated existing post in blogRepo/content/posts: a full repo copy would FAIL Hugo build!
    fs.writeFileSync(path.join(blog, 'content/posts/poison-unrelated.md'),
        '---\ntitle: "Poison"\n---\n{{< nonexistent_shortcode_that_breaks_full_copy >}}\n');

    const genRoot = path.join(root, 'generation');
    const mdRel = 'content/posts/2026-09-01-clean.md';
    const cleanMd = Buffer.from('---\ntitle: "Clean Overlay Page"\ndate: 2026-09-01\ndraft: false\n---\n\n干净正文与 \\(\\alpha + \\beta\\)。\n');
    const bundleFile = path.join(genRoot, 'bundle', mdRel);
    fs.mkdirSync(path.dirname(bundleFile), { recursive: true });
    fs.writeFileSync(bundleFile, cleanMd);

    const cpSpy = t.mock.method(fs, 'cpSync', () => {
        throw new Error('defaultHugoGate must NOT fs.cpSync the blog repository');
    });

    const gateRes = api.defaultHugoGate({
        blogRepo: blog,
        generation: {
            root: genRoot,
            manifest: { files: [{ path: mdRel, sha256: sha(cleanMd) }] }
        }
    });
    assert.equal(gateRes.status, 'passed');
    assert.equal(gateRes.engine, 'hugo');
    assert.equal(cpSpy.mock.callCount(), 0);
    assert.equal(fs.existsSync(path.join(blog, '.hugo_build.lock')), false, 'blogRepo must stay untouched');

    // Negative: symlink inside blogRepo/assets fails closed
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(blog, 'assets', 'evil-link.txt'));
    assert.throws(() => api.defaultHugoGate({
        blogRepo: blog,
        generation: {
            root: genRoot,
            manifest: { files: [{ path: mdRel, sha256: sha(cleanMd) }] }
        }
    }), /符号链接/);
    fs.unlinkSync(path.join(blog, 'assets', 'evil-link.txt'));
});

test('Phase E-1b [3]: buildPlan/defaultPublishGit/defaultVerifyCommittedDelta 复用 readGitBlobsBatch（零 git show）且 activate 按目录批量 fsync', t => {
    const root = mkTempDir(t, 'phase-e-batch-git-fsync-');
    const { blog } = initBlogRepoWithRemote(root);
    const outputRoot = path.join(root, 'publications');
    fs.mkdirSync(outputRoot, { recursive: true });

    const pageCount = 6;
    const baseByPath = new Map();
    const nextByPath = new Map();
    const artifacts = [];
    for (let i = 1; i <= pageCount; i += 1) {
        const rel = `content/posts/2026-08-0${i}-paper.md`;
        const oldBuf = makeMarkdown(`Old ${i}`, `old content ${i}`);
        const newBuf = makeMarkdown(`New ${i}`, `new content ${i}`);
        if (i <= 4) {
            fs.writeFileSync(path.join(blog, rel), oldBuf);
            baseByPath.set(rel, oldBuf);
        }
        nextByPath.set(rel, i === 4 ? oldBuf : newBuf); // 1..3 replace, 4 unchanged, 5..6 create
        artifacts.push({
            path: rel,
            sha256: sha(nextByPath.get(rel)),
            baselineSha256: i <= 4 ? sha(oldBuf) : null,
            producers: [{ kind: 'direct-page-staging', paperId: `arxiv:2608.0000${i}` }],
            source: { kind: 'fixture' }
        });
    }
    const retainedRel = 'content/posts/2026-08-09-retained.md';
    const retainedBuf = makeMarkdown('Retained', 'keep');
    fs.writeFileSync(path.join(blog, retainedRel), retainedBuf);
    runGit(blog, ['add', '.']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'initial batch']);
    runGit(blog, ['push', '-q', 'origin', 'main']);

    const authority = buildSyntheticAuthority({
        artifacts,
        retainedPages: [{
            pageKey: `page:${sha(retainedRel)}`,
            path: retainedRel,
            previousContentSha256: sha(retainedBuf),
            reason: 'retained'
        }]
    });
    const pubId = '55555555-5555-4555-8555-555555555555';
    const deps = {
        loadAuthority: () => authority,
        sourceBytes: item => nextByPath.get(item.path),
        validatePublishedTagCatalog: () => ({ valid: true }),
        hugoVersion: 'hugo v0.batch',
        hugoGate: () => ({ status: 'passed', engine: 'hugo', version: 'hugo v0.batch' }),
        semanticReview: ({ loadedPlan, generation, protocol }) => {
            const results = generation.manifest.files.filter(f => f.path.endsWith('.md')).map(f => {
                const item = { path: f.path, sha256: f.sha256, textChunks: 1, imageCount: 0, imageReviewMode: 'not-required', passed: true, issues: [] };
                return { ...item, resultSha256: api.stableHash(item) };
            });
            const body = {
                ...protocols.recordHeader('historical-direct-semantic-review', 'historical-direct-semantic-review'),
                publicationId: loadedPlan.plan.publicationId,
                generationSha256: generation.manifest.generationSha256,
                reviewProtocolFingerprint: protocol,
                semanticProtocol: api.semanticReviewProtocol(),
                results,
                resultSetSha256: api.stableHash(results),
                passed: true
            };
            return { receipt: { ...body, semanticReviewSha256: api.stableHash(body) }, fileSha256: hash('7') };
        },
        now: () => now
    };

    // Spy git invocations across buildPlan -> generate -> review -> activate -> publish
    const gitSubcommands = [];
    const origSpawnSync = childProcess.spawnSync;
    const spawnSpy = t.mock.method(childProcess, 'spawnSync', function (cmd, args, opts) {
        if (cmd === 'git' && Array.isArray(args)) {
            const sub = args[0] === '-C' ? args[2] : args[0];
            gitSubcommands.push(sub);
        }
        return origSpawnSync.call(childProcess, cmd, args, opts);
    });

    const plan = api.buildPlan({ publicationId: pubId, authorityOptions: {}, blogRepo: blog, createdAt: now }, deps);
    assert.equal(plan.exactDelta.length, 5); // 3 replace + 2 create
    assert.ok(gitSubcommands.includes('cat-file'), 'buildPlan must use git cat-file --batch');
    assert.equal(gitSubcommands.includes('show'), false, 'buildPlan must not spawn git show');

    api.writePlan({ outputRoot, plan });
    api.generate({ outputRoot, publicationId: pubId, authorityOptions: {}, blogRepo: blog, apply: true }, deps);
    api.review({ outputRoot, publicationId: pubId, blogRepo: blog, apply: true }, deps);

    // Measure fsyncSync calls during activate() (5 delta files + 5 rollbacks in same directory!)
    let activateFsyncCalls = 0;
    const origFsync = fs.fsyncSync;
    const fsyncSpy = t.mock.method(fs, 'fsyncSync', function (...args) {
        activateFsyncCalls += 1;
        return origFsync.apply(fs, args);
    });
    const actRes = api.activate({ outputRoot, publicationId: pubId, blogRepo: blog, apply: true }, deps);
    fsyncSpy.mock.restore();
    assert.equal(actRes.status, 'activated');
    // Previously 5 targets + 5 rollbacks + intent + receipt = 20+ fsyncs; now <= 8 (2 batched dirs + intent + receipt)
    assert.ok(activateFsyncCalls <= 8, `expected batched directory fsync (<= 8), got ${activateFsyncCalls}`);

    // Now publish using REAL defaultPublishGit + defaultVerifyCommittedDelta (0 git show!)
    gitSubcommands.length = 0;
    const commit = api.defaultPublishGit({ blogRepo: blog, plan, publicationId: pubId });
    assert.match(commit, /^[a-f0-9]{40,64}$/);
    assert.equal(gitSubcommands.filter(s => s === 'show').length, 0, 'defaultPublishGit/defaultVerifyCommittedDelta must NOT call git show');
    assert.ok(gitSubcommands.filter(s => s === 'cat-file').length >= 2, 'must use git cat-file --batch for index and committed blobs');
    spawnSpy.mock.restore();

    // Negative: defaultVerifyCommittedDelta rejects tampered expected SHA
    const badPlan = structuredClone(plan);
    badPlan.files[0].sha256 = hash('0');
    assert.throws(() => api.defaultVerifyCommittedDelta({ blogRepo: blog, plan: badPlan, commit }), /已提交文件内容与计划不同/);

    // Negative: symlink blob in Git tree rejected by buildPlan
    const symRel = 'content/posts/2026-08-10-symlink.md';
    fs.symlinkSync('2026-08-01-paper.md', path.join(blog, symRel));
    runGit(blog, ['add', symRel]);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'add symlink']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    const symAuth = buildSyntheticAuthority({
        artifacts: [{
            path: symRel,
            sha256: sha(nextByPath.get('content/posts/2026-08-01-paper.md')),
            baselineSha256: null,
            producers: [{ kind: 'fixture' }],
            source: { kind: 'fixture' }
        }]
    });
    assert.throws(() => api.buildPlan({ publicationId: '66666666-6666-4666-8666-666666666666', authorityOptions: {}, blogRepo: blog, createdAt: now }, {
        ...deps, loadAuthority: () => symAuth
    }), /不是唯一的普通文件记录/);
});

test('Phase E-1b [4]: PD_HISTORY_REVIEW_CONCURRENCY 默认 16、上限 32，严格拒绝越界值', t => {
    const saved = process.env.PD_HISTORY_REVIEW_CONCURRENCY;
    t.after(() => {
        if (saved === undefined) delete process.env.PD_HISTORY_REVIEW_CONCURRENCY;
        else process.env.PD_HISTORY_REVIEW_CONCURRENCY = saved;
    });
    delete process.env.PD_HISTORY_REVIEW_CONCURRENCY;
    assert.equal(api.DEFAULT_HISTORY_REVIEW_CONCURRENCY, 16);
    assert.equal(api.MAX_HISTORY_REVIEW_CONCURRENCY, 32);
    assert.equal(api.historicalReviewConcurrency(), 16);
    assert.equal(api.semanticReviewProtocol().budgets.pageConcurrency, 16);

    for (const [raw, expected] of [['1', 1], ['5', 5], ['16', 16], ['24', 24], ['32', 32]]) {
        process.env.PD_HISTORY_REVIEW_CONCURRENCY = raw;
        assert.equal(api.historicalReviewConcurrency(), expected);
    }
    process.env.PD_HISTORY_REVIEW_CONCURRENCY = '32';
    assert.equal(api.semanticReviewProtocol().budgets.pageConcurrency, 32);

    for (const bad of ['0', '-1', '33', '64', 'abc', '16.5']) {
        process.env.PD_HISTORY_REVIEW_CONCURRENCY = bad;
        assert.throws(() => api.historicalReviewConcurrency(), /PD_HISTORY_REVIEW_CONCURRENCY 必须为 1–32/);
    }
});

test('Phase E-1b [5]: 统一托管博客锁（blog_repository_lock.py --hold）：心跳续租、>30s 超时、防篡改、父进程 SIGKILL 自动解锁', t => {
    const root = mkTempDir(t, 'phase-e-managed-lock-');
    const repo = path.join(root, 'blog');
    fs.mkdirSync(repo);
    runGit(repo, ['init', '-q']);
    const lockDir = path.join(repo, '.git', '.paper-digest-locks', 'blog-publication.lock');
    const ownerFile = path.join(lockDir, 'owner.json');

    // 1) Normal hold with fast heartbeat renewal during synchronous JS callback + >30s timeout accepted
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    let observedInitialIno;
    let observedRenewedIno;
    let observedBootTime;
    let observedPidStart;
    const res = api.withManagedBlogPublicationLock(repo, info => {
        assert.equal(info.status, 'acquired');
        const owner1 = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        observedBootTime = owner1.bootTime;
        observedPidStart = owner1.pidStartTime;
        assert.ok(typeof observedPidStart === 'string' && observedPidStart.length > 0);
        if (process.platform === 'darwin' || process.platform === 'linux') {
            assert.ok(Number.isInteger(observedBootTime));
        }
        // Contender must time out while managed lock is held
        assert.throws(() => api.withManagedBlogPublicationLock(repo, () => assert.fail('contender must not enter'), {
            lockTimeoutMs: 120
        }), /等待共享博客仓库锁超时/);
        // Pin the original inode. Several atomic renewals can otherwise recycle
        // its number before the synchronous callback observes the final file.
        const original = fs.openSync(ownerFile, 'r');
        try {
            observedInitialIno = fs.fstatSync(original).ino;
            const before = JSON.parse(fs.readFileSync(original, 'utf8'));
            Atomics.wait(sleepBuf, 0, 0, 220);
            const renewed = fs.openSync(ownerFile, 'r');
            try {
                observedRenewedIno = fs.fstatSync(renewed).ino;
                const after = JSON.parse(fs.readFileSync(renewed, 'utf8'));
                assert.equal(after.token, owner1.token);
                assert.ok(after.heartbeatUptimeNs > before.heartbeatUptimeNs);
            } finally {
                fs.closeSync(renewed);
            }
        } finally {
            fs.closeSync(original);
        }
        return 'ok-managed';
    }, { lockTimeoutMs: 60000, lockStaleSeconds: 0.15 });
    assert.equal(res, 'ok-managed');
    assert.notEqual(observedRenewedIno, observedInitialIno, 'Python helper must renew owner.json inode during sync JS callback');
    assert.equal(fs.existsSync(lockDir), false, 'lock must be cleanly removed after release');

    // 2) Negative: tampering owner.json (same bytes, new inode) fails closed on release & preserves lock
    assert.throws(() => api.withManagedBlogPublicationLock(repo, () => {
        const tmpSwap = path.join(lockDir, 'swap');
        fs.writeFileSync(tmpSwap, fs.readFileSync(ownerFile), { mode: 0o600 });
        fs.renameSync(tmpSwap, ownerFile);
    }, { lockTimeoutMs: 5000, lockStaleSeconds: 60 }), /文件身份发生变化/);
    assert.equal(fs.existsSync(ownerFile), true, 'tampered lock must be preserved on disk');
    fs.unlinkSync(ownerFile);
    fs.rmdirSync(lockDir);

    // 3) Parent process abrupt SIGKILL -> stdin EOF triggers Python --hold helper to release lock cleanly!
    const markerFile = path.join(root, 'child-acquired.marker');
    const holder = childProcess.spawn(process.execPath, ['-e', `
        const fs = require('node:fs');
        const api = require(${JSON.stringify(apiFile)});
        const buf = new Int32Array(new SharedArrayBuffer(4));
        api.withManagedBlogPublicationLock(${JSON.stringify(repo)}, () => {
            fs.writeFileSync(${JSON.stringify(markerFile)}, 'locked');
            Atomics.wait(buf, 0, 0, 30000);
        }, { lockTimeoutMs: 5000, lockStaleSeconds: 60 });
    `], { cwd: projectRoot, stdio: 'ignore' });
    t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
    const waitStart = Date.now();
    while (!fs.existsSync(markerFile) && Date.now() - waitStart < 5000) {
        Atomics.wait(sleepBuf, 0, 0, 20);
    }
    assert.equal(fs.existsSync(markerFile), true, 'holder child must acquire managed lock');
    assert.equal(fs.existsSync(lockDir), true);
    holder.kill('SIGKILL');
    // Wait up to 3s for Python helper to observe stdin EOF and release the lock automatically
    const releaseStart = Date.now();
    while (fs.existsSync(lockDir) && Date.now() - releaseStart < 3000) {
        Atomics.wait(sleepBuf, 0, 0, 25);
    }
    assert.equal(fs.existsSync(lockDir), false, 'stdin-EOF-guarded helper must release lock automatically on parent SIGKILL');
});

test('Phase E-1b [6]: 补齐会议 paper、publicationFigureContexts、会议聚合 paperId 及 v1/扩展 arXiv 元数据证明', () => {
    const confPaperId = 'conference:icassp:2026:icassp-arnumber:505';
    const pdfSha = hash('f');
    const imgSha1 = hash('1');
    const imgSha2 = hash('2');
    const imgSha3 = hash('3');
    const url1 = '/audio-research-portal/images/papers/icassp-505/fig1-full.png';
    const url2 = '/audio-research-portal/images/papers/icassp-505/fig2-crop.png';
    const url3 = '/audio-research-portal/images/papers/icassp-505/fig3-limited.png';
    const confMd = Buffer.from(
        `---\ntitle: "ICASSP Speech Model"\npaper_digest_conference_id: "icassp-2026"\n---\n\n`
        + `![Figure 1](${url1})\n\n![Figure 2](${url2})\n\n![Figure 3](${url3})\n`
    );

    const assets = [
        { path: 'static/images/papers/icassp-505/fig1-full.png', sha256: imgSha1 },
        { path: 'static/images/papers/icassp-505/fig2-crop.png', sha256: imgSha2 },
        { path: 'static/images/papers/icassp-505/fig3-limited.png', sha256: imgSha3 }
    ];
    const figures = [
        { ordinal: 1, label: 'Figure 1', url: url1, pdfPage: 2, caption: 'System architecture overview.', displayMode: 'source-pdf-full-page' },
        { ordinal: 2, label: 'Figure 2', url: url2, pdfPage: 4, kind: 'pdf_crop', caption: 'Spectrogram comparison across noise levels.' },
        { ordinal: 3, label: 'Figure 3', url: url3, pdfPage: 5, caption: '', captionExtractionStatus: 'partial' }
    ];
    const contexts = api.buildConferencePublicationFigureContexts({
        paperId: confPaperId,
        markdown: confMd.toString('utf8'),
        figures,
        assets,
        originalPdfSha256: pdfSha
    });
    assert.ok(contexts && Object.keys(contexts).length === 3);
    assert.equal(contexts[url1].reviewTarget.displayMode, 'source-pdf-full-page');
    assert.equal(contexts[url2].reviewTarget.displayMode, 'source-pdf-figure-crop');
    assert.equal(contexts[url3].reviewTarget.displayMode, 'source-pdf-attested-source-page-only');
    assert.equal(contexts[url3].reviewTarget.completeTargetCaption, null);
    assert.equal(contexts[url3].reviewTarget.captionExtractionStatus, 'partial');

    // Cross-validate generated publicationFigureContexts against REAL publish-to-blog.py#_publication_figure_review_context_note!
    const pyVerify = childProcess.spawnSync('bash', [
        path.join(projectRoot, 'scripts/python-runtime.sh'),
        '-c',
        `
import json, sys
sys.path.insert(0, 'scripts')
from blog_entry_loader import load_publish_to_blog
pub = load_publish_to_blog()
contexts = json.loads(sys.stdin.read())
for url, item in contexts.items():
    note, expected_sha = pub._publication_figure_review_context_note(url, contexts)
    assert expected_sha == item['imageSha256'], (url, expected_sha)
    assert '已认证出版展示范围' in note, note
print('OK')
`
    ], { cwd: projectRoot, input: JSON.stringify(contexts), encoding: 'utf8', timeout: 30000 });
    assert.equal(pyVerify.status, 0, pyVerify.stderr || pyVerify.stdout);
    assert.equal(pyVerify.stdout.trim(), 'OK');

    // Conference paper review metadata via deriveGenerationReviewMetadata
    const confMeta = api.deriveGenerationReviewMetadata(
        { path: 'content/posts/2026-09-04-icassp-505.md', producers: [{ kind: 'direct-page-staging', paperId: confPaperId }] },
        confMd,
        {
            paper: api.buildSanitizedReviewPaper({
                paperId: confPaperId,
                manifest: { source: { pdfSha256: pdfSha } },
                analysis: { title: 'ICASSP Speech Model', authors: ['Alice', 'Bob'], apiReaderFigures: figures },
                markdown: confMd.toString('utf8')
            }),
            publicationFigureContexts: contexts
        }
    );
    assert.equal(confMeta.paperId, confPaperId);
    assert.equal(confMeta.paper.sourceKind, 'conference');
    assert.equal(confMeta.paper.conferenceKey, 'icassp-2026');
    assert.equal(confMeta.paper.pdfSha256, pdfSha);
    assert.equal(confMeta.paper.freshRewriteProvenance, undefined, 'must not trigger daily fresh source lookup');
    assert.deepEqual(confMeta.publicationFigureContexts, contexts);
    assert.match(confMeta.sourceFigureNote, /会议论文封存 PDF/);

    // Conference & conference-task aggregate paperId derivation
    const confAgg = api.deriveGenerationReviewMetadata({
        path: 'content/posts/conference-icassp-2026.md',
        producers: [{ kind: 'direct-aggregate', scope: 'conference', key: 'icassp-2026' }]
    });
    assert.equal(confAgg.paperId, 'index:conference:icassp-2026');
    const confTaskAgg = api.deriveGenerationReviewMetadata({
        path: 'content/posts/conference-icassp-2026-asr.md',
        producers: [{ kind: 'direct-aggregate', scope: 'conference-task', key: 'icassp-2026-asr' }]
    });
    assert.equal(confTaskAgg.paperId, 'index:conference-task:icassp-2026-asr');

    // v1 publicationSourceProof read-only compatibility (no metadataSidecar) + current extended metadata proof
    const abstractText = 'Official arXiv abstract text.';
    const abstractSha = sha(Buffer.from(abstractText, 'utf8'));
    const v1PubSource = Object.freeze({
        contract: 'historical-direct-publication-source-v1',
        version: 1,
        paperId: 'arxiv:2608.00001',
        sourceSnapshotSha256: hash('a'),
        sourceTextSha256: hash('b'),
        abstract: abstractText,
        abstractSha256: abstractSha
    });
    const v1Proof = api.extractPublicationSourceMetadataProof(v1PubSource);
    assert.equal(v1Proof.contract, 'historical-direct-publication-source-v1');
    assert.equal(v1Proof.version, 1);
    assert.equal(v1Proof.abstractSha256, abstractSha);
    assert.equal(v1Proof.metadataSidecar, undefined);

    const currentPubSource = {
        ...protocols.recordHeader('historical-direct-publication-source', 'historical-direct-publication-source'),
        paperId: 'arxiv:2608.00001',
        sourceSnapshotSha256: hash('a'),
        sourceTextSha256: hash('b'),
        abstract: abstractText,
        abstractSha256: abstractSha,
        authors: ['Author One'],
        doi: '10.1109/ICASSP.2026.00001',
        journalRef: 'IEEE TASLP 2026',
        comment: 'Accepted to ICASSP 2026',
        venueBadge: 'ICASSP 2026',
        metadataSidecar: {
            contract: 'historical-arxiv-publication-metadata-v1',
            manifestSha256: hash('c'),
            atomResponseSha256: hash('d'),
            metadataRecordSha256: hash('e'),
            abstractSha256: abstractSha,
            sourceManifestSha256: hash('f'),
            sourceId: '2608.00001v1',
            entryVersion: 1,
            publishedAt: '2026-08-01T00:00:00.000Z',
            entryUpdatedAt: '2026-08-02T00:00:00.000Z',
            observedAt: '2026-08-03T00:00:00.000Z',
            generation: 1
        }
    };
    const arxivMeta = api.deriveGenerationReviewMetadata(
        {
            path: 'content/posts/2026-08-08-arxiv.md',
            producers: [{ kind: 'direct-page-staging', paperId: 'arxiv:2608.00001' }],
            publicationSource: currentPubSource
        },
        makeMarkdown('arXiv Paper', 'body')
    );
    assert.equal(arxivMeta.paper.arxivId, '2608.00001');
    assert.equal(arxivMeta.paper.venueBadge, 'ICASSP 2026');
    assert.equal(arxivMeta.paper.doi, '10.1109/ICASSP.2026.00001');
    assert.equal(arxivMeta.paper.publicationSourceProof.metadataSidecar.entryVersion, 1);

    // Negative cases: corrupted abstractSha256 & invalid conference figure contexts are rejected
    assert.equal(api.extractPublicationSourceMetadataProof({ ...v1PubSource, abstractSha256: hash('0') }), null);
    assert.equal(api.buildConferencePublicationFigureContexts({
        paperId: 'arxiv:2608.00001',
        markdown: confMd.toString('utf8'),
        figures,
        assets,
        originalPdfSha256: pdfSha
    }), null);
    assert.equal(api.buildConferencePublicationFigureContexts({
        paperId: confPaperId,
        markdown: confMd.toString('utf8'),
        figures: [{ ordinal: 1, url: url1, pdfPage: 0, caption: 'bad page' }],
        assets,
        originalPdfSha256: pdfSha
    }), null);
});

test('Phase E-1b [Review #1]: loadDirectAuthority 读取 per-page publicationFigureContexts 与 page.paper 并端到端传递至语义审查请求（含 manifest 回退与会议聚合传播）', t => {
    const planApi = require('../scripts/lib/historical-direct-rewrite-plan.js');
    const catalogApi = require('../scripts/lib/historical-direct-rewrite-input-catalog.js');
    const conferencePageMappingsApi = require('../scripts/lib/historical-conference-page-projections.js');
    const runnerApi = require('../scripts/lib/historical-direct-rewrite-runner.js');
    const aggregateApi = require('../scripts/lib/historical-direct-aggregate.js');

    const root = mkTempDir(t, 'phase-e-review1-perpage-ctx-');
    const { blog } = initBlogRepoWithRemote(root);
    const stagingRoot = path.join(root, 'staging');
    const executionRoot = path.join(root, 'execution');
    const aggregateRoot = path.join(root, 'aggregates');
    const outputRoot = path.join(root, 'publications');
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.mkdirSync(executionRoot, { recursive: true });
    fs.mkdirSync(aggregateRoot, { recursive: true });
    fs.mkdirSync(outputRoot, { recursive: true });

    const confPaperId = 'conference:icassp:2026:icassp-arnumber:777';
    const pdfFile = path.join(root, 'paper777.pdf');
    const pdfBytes = Buffer.from('%PDF-1.4\nconference bytes\n%%EOF\n');
    fs.writeFileSync(pdfFile, pdfBytes);
    const pdfSha = sha(pdfBytes);
    const metadataFile = path.join(root, 'metadata.json');
    const metadataBytes = Buffer.from(JSON.stringify({ papers: [{ arnumber: '777', title: 'Old ICASSP 777', authors: ['Dr. PerPage'] }] }));
    fs.writeFileSync(metadataFile, metadataBytes);
    const metadataSha = sha(metadataBytes);
    const imgSha = hash('7');
    const figUrl = '/audio-research-portal/images/papers/icassp-777/fig1.png';
    const pageRel = 'content/posts/2026-09-04-icassp-777.md';
    const confSumRel = 'content/posts/conference-icassp-2026.md';
    const oldPage = Buffer.from('---\ntitle: "Old ICASSP 777"\ndate: 2026-09-04\n---\nOld body.\n');
    const oldConfSum = Buffer.from('---\ntitle: "Old ICASSP 2026"\ndate: 2026-09-04\n---\nOld summary.\n');
    fs.mkdirSync(path.join(blog, 'content/posts'), { recursive: true });
    fs.writeFileSync(path.join(blog, pageRel), oldPage);
    fs.writeFileSync(path.join(blog, confSumRel), oldConfSum);
    runGit(blog, ['add', '.']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'seed conference pages']);
    runGit(blog, ['push', '-q', 'origin', 'main']);

    const pageKey = rel => `page:${sha(Buffer.from(rel, 'utf8'))}`;
    const pConf = {
        pageId: pageKey(pageRel),
        path: pageRel,
        primaryUrl: 'https://example.invalid/2026-09-04-icassp-777/',
        contentSha256: sha(oldPage),
        kind: 'paper',
        scope: { type: 'conference', key: 'icassp-2026' },
        cohortDate: '2026-09-04',
        identityHints: { status: 'none', candidates: [] }
    };
    const pConfSum = {
        pageId: pageKey(confSumRel),
        path: confSumRel,
        primaryUrl: 'https://example.invalid/conference-icassp-2026/',
        contentSha256: sha(oldConfSum),
        kind: 'conference-summary',
        scope: { type: 'conference', key: 'icassp-2026' },
        cohortDate: '2026-09-04',
        identityHints: { status: 'none', candidates: [] }
    };
    const invPages = [pConf, pConfSum];
    const inventory = { counts: {}, ledgerSha256: hash('a'), pageSetSha256: planApi.stableHash(invPages), pages: invPages };
    const acquisition = {
        receipt: null, sourceKind: 'retained-local-no-network-receipt', versionRelation: null,
        sourceTitle: null, sourceAuthors: null, sourceDoi: null,
        provenanceStatement: 'PDF bytes predate the network receipt system and are retained local crawler input.',
        openreviewResponseBytes: null
    };
    const metaBody = { paperId: confPaperId, sourceSet: 'retained-local', metadataSnapshotSha256: metadataSha, recordIndex: 0, posterBinding: null };
    const metaBindingSha = catalogApi.stableHash(metaBody);
    const pdfBody = { paperId: confPaperId, sourceSet: 'retained-local', availability: 'available', absolutePath: pdfFile,
        bytes: pdfBytes.length, sha256: pdfSha, acquisition, metadataIdentityBindingSha256: metaBindingSha };
    const pdfBindingSha = catalogApi.stableHash(pdfBody);
    const confSource = {
        sourceSet: 'retained-local',
        provenance: 'retained-local',
        metadata: { absolutePath: metadataFile, sha256: metadataSha, recordIndex: 0, metadataIdentityBindingSha256: metaBindingSha, posterBinding: null },
        pdf: { availability: 'available', absolutePath: pdfFile, bytes: pdfBytes.length, sha256: pdfSha, acquisition, pdfIdentityBindingSha256: pdfBindingSha },
        sourceBindingSha256: catalogApi.stableHash({ paperId: confPaperId, provenance: 'retained-local', sourceSet: 'retained-local',
            metadataIdentityBindingSha256: metaBindingSha, pdfIdentityBindingSha256: pdfBindingSha })
    };
    const catalog = catalogApi.normalizeCatalog({
        ...protocols.recordHeader(catalogApi.CONTRACT, 'historical-direct-local-input-catalog'),
        scope: catalogApi.SCOPE,
        scopeBinding: {
            inventoryPath: path.join(root, 'inv.json'),
            inventorySha256: hash('b'),
            inventoryLedgerSha256: inventory.ledgerSha256,
            inventoryPageSetSha256: inventory.pageSetSha256,
            arxivPageCount: 0,
            singleArxivPageCount: 0,
            dailyPrimaryArxivBindingCount: 0,
            dailyIcmlPosterBindingCount: 0,
            dailyIcmlPosterRoutableBindingCount: 0,
            conferencePageCount: 1
        },
        inputs: [{ path: path.join(root, 'conference-local-sources.json'), sha256: hash('c'), selectedPapers: 1 }],
        summary: {
            arxivPapers: 0, arxivPages: 0, singleArxivPages: 0,
            dailyPrimaryArxivBindings: 0, dailyIcmlPosterBindings: 0, dailyIcmlPosterRoutableBindings: 0,
            conferencePapers: 1, canonicalRecords: 1, sourceRecords: 1, conferenceSourceSets: { 'retained-local': 1 }
        },
        dailyPrimaryArxivBindings: [], dailyPrimaryArxivBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterBindings: [], dailyIcmlPosterBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterRoutableBindings: [], dailyIcmlPosterRoutableBindingSetSha256: catalogApi.stableHash([]),
        icmlPosterAuthoritySha256: null,
        entries: [{ paperId: confPaperId, sources: [confSource] }]
    });
    const catalogSha = sha(Buffer.from(JSON.stringify(catalog)));
    const conferenceProj = conferencePageMappingsApi.buildConferencePageMappings({
        catalog, catalogFileSha256: catalogSha, inventory, blogRoot: blog
    });
    const rewritePlan = planApi.buildDirectRewritePlan({
        blogRoot: blog, catalog, catalogFileSha256: catalogSha, inventory, conferencePageProjections: conferenceProj
    });
    const projection = aggregateApi.buildAggregateProjection({ plan: rewritePlan, inventory });
    const item = rewritePlan.queue[0];

    const newPageBytes = makeMarkdown('ICASSP 777 Per-Page', `![Figure 1](${figUrl} "Architecture Overview")`, 'paper');
    const newAggBytes = makeMarkdown('ICASSP 2026 Summary', `![Figure 1](${figUrl})`, 'index');
    const itemStageDir = path.join(stagingRoot, item.runId);
    const stagedRel = path.posix.join('pages', pageRel);
    fs.mkdirSync(path.dirname(path.join(itemStageDir, stagedRel)), { recursive: true });
    fs.writeFileSync(path.join(itemStageDir, stagedRel), newPageBytes);

    const perPageContext = {
        [figUrl]: {
            paperId: confPaperId,
            imageSha256: imgSha,
            sourceNote: '原论文 PDF 第 3 页，本文讨论 Figure 1（完整原页）',
            reviewTarget: {
                displayMode: 'source-pdf-full-page',
                pdfPage: 3,
                targetPrintedFigureNumber: 1,
                originalPdfSha256: pdfSha,
                completeTargetCaption: 'Figure 1: Per-page staged architecture diagram.'
            }
        }
    };
    const perPagePaper = {
        paperId: confPaperId,
        directPaperId: confPaperId,
        sourceKind: 'conference',
        route: 'conference-local-pdf',
        id: confPaperId,
        conferenceKey: 'icassp-2026',
        title: 'ICASSP 777 Per-Page Title',
        authors: ['Dr. PerPage'],
        pdfSha256: pdfSha
    };

    const baseReg = runnerApi.initialRegistry(rewritePlan, now);
    const stagedEntry = {
        ...baseReg.entries[0],
        status: 'staged',
        updatedAt: now,
        source: { sourceSnapshotSha256: hash('1'), pdfSha256: pdfSha },
        staging: {
            directory: itemStageDir,
            stagingBindingSha256: hash('2'),
            pageStaging: { manifestSha256: hash('3'), rendererImplementationSha256: hash('4'), pageSetSha256: hash('5'), assetSetSha256: hash('6') }
        }
    };
    const regBody = {
        ...protocols.recordHeader(runnerApi.REGISTRY_CONTRACT, 'historical-direct-rewrite-execution-registry'),
        planSha256: rewritePlan.planSha256,
        createdAt: now,
        entries: [stagedEntry]
    };
    const registry = { ...regBody, registrySha256: runnerApi.stableHash(regBody) };

    const planFile = path.join(root, 'plan.json');
    const registryFile = path.join(root, 'registry.json');
    const projectionFile = path.join(root, 'projection.json');
    fs.writeFileSync(planFile, `${JSON.stringify(rewritePlan, null, 2)}\n`);
    fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
    fs.writeFileSync(projectionFile, `${JSON.stringify(projection, null, 2)}\n`);

    const aggRunId = '99999999-9999-4999-8999-999999999999';
    const aggDir = path.join(aggregateRoot, aggRunId);
    const aggStagedRel = path.posix.join('pages', confSumRel);
    fs.mkdirSync(path.dirname(path.join(aggDir, aggStagedRel)), { recursive: true });
    fs.writeFileSync(path.join(aggDir, aggStagedRel), newAggBytes);
    const aggBody = {
        ...protocols.recordHeader(aggregateApi.CONTRACT, 'historical-direct-aggregate'),
        status: 'complete',
        scope: 'conference',
        key: 'icassp-2026',
        source: { planSha256: rewritePlan.planSha256 },
        outputPage: {
            pageKey: pConfSum.pageId,
            path: confSumRel,
            primaryUrl: pConfSum.primaryUrl,
            previousContentSha256: sha(oldConfSum),
            stagedPath: aggStagedRel,
            contentSha256: sha(newAggBytes)
        }
    };
    const expectedAgg = { ...aggBody, manifestSha256: api.stableHash(aggBody) };
    fs.writeFileSync(path.join(aggDir, 'conference-icassp-2026.json'), `${JSON.stringify(expectedAgg, null, 2)}\n`);

    let mode = 'per-page';
    const replayMock = t.mock.method(runnerApi, 'replayDirectPageStaging', () => ({
        manifestSha256: hash('3'),
        pageSetSha256: hash('5'),
        assetSetSha256: hash('6'),
        source: { pdfSha256: pdfSha },
        ...(mode === 'manifest-fallback' ? { publicationFigureContexts: perPageContext } : {}),
        pages: [{
            pageKey: pConf.pageId,
            pagePath: pageRel,
            sourcePageContentSha256: sha(oldPage),
            stagedPath: stagedRel,
            contentSha256: sha(newPageBytes),
            ...(mode === 'per-page' ? { paper: perPagePaper, publicationFigureContexts: perPageContext } : {})
        }],
        assets: []
    }));
    const aggLoadMock = t.mock.method(aggregateApi, 'loadDirectAggregateInputs', () => ({ stub: true }));
    const aggBuildMock = t.mock.method(aggregateApi, 'buildDirectAggregates', () => [expectedAgg]);
    t.after(() => { replayMock.mock.restore(); aggLoadMock.mock.restore(); aggBuildMock.mock.restore(); });

    const authorityOptions = {
        planFile, registryFile, projectionFile, waiveVisuals: true,
        stagingRoot, executionRoot, aggregateRoot
    };
    // Case A: per-page publicationFigureContexts + page.paper flow through loadDirectAuthority -> generate -> semantic-review-request.json
    const auth = api.loadDirectAuthority(authorityOptions);
    assert.deepEqual(auth.reviewContexts.get(pageRel)?.publicationFigureContexts, perPageContext);
    assert.equal(auth.reviewContexts.get(pageRel)?.paper?.title, 'ICASSP 777 Per-Page Title');
    assert.deepEqual(auth.reviewContexts.get(pageRel)?.paper?.authors, ['Dr. PerPage']);
    // Conference aggregate also inherits member's per-page figure context
    assert.deepEqual(auth.reviewContexts.get(confSumRel)?.publicationFigureContexts, perPageContext);

    const pubId = 'a1111111-1111-4111-8111-111111111111';
    const deps = {
        hugoVersion: 'hugo v0.fixture',
        hugoGate: () => ({ status: 'passed', engine: 'hugo', version: 'hugo v0.fixture' }),
        validatePublishedTagCatalog: () => ({ valid: true }),
        now: () => now,
        disableSharedCheckpointCache: true
    };
    const pubPlan = api.buildPlan({ publicationId: pubId, authorityOptions, blogRepo: blog, createdAt: now }, deps);
    api.writePlan({ outputRoot, plan: pubPlan });
    const gen = api.generate({ outputRoot, publicationId: pubId, authorityOptions, blogRepo: blog, apply: true }, deps);
    assert.equal(gen.status, 'generated');
    const origSpawnSync = childProcess.spawnSync;
    let inspectedRequest = null;
    const reviewSpawnSpy = t.mock.method(childProcess, 'spawnSync', function (cmd, args, opts) {
        if (cmd === 'bash' && Array.isArray(args) && args.some(a => String(a).endsWith('historical-direct-review.py'))) {
            const reqPath = args[args.indexOf('--request') + 1];
            const outPath = args[args.indexOf('--output') + 1];
            const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
            inspectedRequest = req;
            const results = req.files.map(f => {
                const entry = {
                    path: f.path, sha256: f.sha256, textChunks: 1, imageCount: 1,
                    imageReviewMode: 'multimodal', passed: true, issues: []
                };
                return { ...entry, resultSha256: api.stableHash(entry) };
            });
            const body = {
                ...protocols.recordHeader('historical-direct-semantic-review', 'historical-direct-semantic-review'),
                publicationId: req.publicationId,
                generationSha256: req.generationSha256,
                reviewProtocolFingerprint: req.reviewProtocolFingerprint,
                semanticProtocol: req.semanticProtocol,
                results,
                resultSetSha256: api.stableHash(results),
                passed: true
            };
            const receipt = { ...body, semanticReviewSha256: api.stableHash(body) };
            fs.writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`);
            return { status: 0, stdout: JSON.stringify({ status: 'passed' }), stderr: '' };
        }
        return origSpawnSync.call(childProcess, cmd, args, opts);
    });
    const rev = api.review({ outputRoot, publicationId: pubId, blogRepo: blog, apply: true }, deps);
    reviewSpawnSpy.mock.restore();
    assert.equal(rev.status, 'reviewed');
    assert.ok(inspectedRequest, 'defaultSemanticReview must write semantic-review-request.json');
    const reqPaper = inspectedRequest.files.find(f => f.path === pageRel);
    const reqAgg = inspectedRequest.files.find(f => f.path === confSumRel);
    assert.deepEqual(reqPaper.publicationFigureContexts, perPageContext);
    assert.equal(reqPaper.paper.title, 'ICASSP 777 Per-Page Title');
    assert.deepEqual(reqPaper.paper.authors, ['Dr. PerPage']);
    assert.deepEqual(reqAgg.publicationFigureContexts, perPageContext);

    // Case B: fallback to manifest-level publicationFigureContexts when per-page is absent
    mode = 'manifest-fallback';
    const fallbackAuth = api.loadDirectAuthority(authorityOptions);
    assert.deepEqual(fallbackAuth.reviewContexts.get(pageRel)?.publicationFigureContexts, perPageContext);
});

test('Phase E-1b [Review #2]: loadDirectAuthority 重放未压缩 .journal.ndjson 且完整支持 SCOPED_PROJECTION_CONTRACT 与 outOfScopeRetainedPages（含 replan 保护与反例）', t => {
    const planApi = require('../scripts/lib/historical-direct-rewrite-plan.js');
    const catalogApi = require('../scripts/lib/historical-direct-rewrite-input-catalog.js');
    const conferencePageMappingsApi = require('../scripts/lib/historical-conference-page-projections.js');
    const runnerApi = require('../scripts/lib/historical-direct-rewrite-runner.js');
    const aggregateApi = require('../scripts/lib/historical-direct-aggregate.js');

    const root = mkTempDir(t, 'phase-e-review2-scoped-journal-');
    const { blog } = initBlogRepoWithRemote(root);
    const stagingRoot = path.join(root, 'staging');
    const executionRoot = path.join(root, 'execution');
    const aggregateRoot = path.join(root, 'aggregates');
    const outputRoot = path.join(root, 'publications');
    for (const d of [stagingRoot, executionRoot, aggregateRoot, outputRoot]) fs.mkdirSync(d, { recursive: true });

    const DATE = '2026-08-08';
    const arxivRel = 'content/posts/2026-08-08-arxiv-1.md';
    const dailyRel = `content/posts/${DATE}.md`;
    const outConfRel = 'content/posts/conference-acl-2026-paper1.md';
    const outUnknownRel = 'content/posts/portal-overview.md';
    const oldArxiv = Buffer.from(`---\ntitle: arXiv 2608.00001\ndate: ${DATE}\n---\n[arXiv](https://arxiv.org/abs/2608.00001)\n`);
    const oldDaily = Buffer.from(`---\ntitle: Daily ${DATE}\ndate: ${DATE}\n---\nOld daily.\n`);
    const oldOutConf = Buffer.from('---\ntitle: ACL\ndate: 2026-07-01\n---\nConference body.\n');
    const oldOutUnknown = Buffer.from('---\ntitle: Portal\ndate: 2026-07-01\n---\nPortal overview.\n');
    fs.mkdirSync(path.join(blog, 'content/posts'), { recursive: true });
    for (const [rel, bytes] of [[arxivRel, oldArxiv], [dailyRel, oldDaily], [outConfRel, oldOutConf], [outUnknownRel, oldOutUnknown]]) {
        fs.writeFileSync(path.join(blog, rel), bytes);
    }
    runGit(blog, ['add', '.']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'seed scoped inventory']);
    runGit(blog, ['push', '-q', 'origin', 'main']);

    const pageKey = rel => `page:${sha(Buffer.from(rel, 'utf8'))}`;
    const pArxiv = {
        pageId: pageKey(arxivRel), path: arxivRel, primaryUrl: 'https://example.invalid/arxiv-1/',
        contentSha256: sha(oldArxiv), kind: 'paper', scope: { type: 'daily', key: DATE }, cohortDate: DATE,
        identityHints: { status: 'single', candidates: [{ scheme: 'arxiv', value: '2608.00001', sources: ['body:arxiv-link'] }] }
    };
    const pDaily = {
        pageId: pageKey(dailyRel), path: dailyRel, primaryUrl: `https://example.invalid/${DATE}/`,
        contentSha256: sha(oldDaily), kind: 'daily-summary', scope: { type: 'daily', key: DATE }, cohortDate: DATE,
        identityHints: { status: 'none', candidates: [] }
    };
    const pOutConf = {
        pageId: pageKey(outConfRel), path: outConfRel, primaryUrl: 'https://example.invalid/acl-1/',
        contentSha256: sha(oldOutConf), kind: 'paper', scope: { type: 'conference', key: 'acl-2026' }, cohortDate: '2026-07-01',
        identityHints: { status: 'none', candidates: [] }
    };
    const pOutUnknown = {
        pageId: pageKey(outUnknownRel), path: outUnknownRel, primaryUrl: 'https://example.invalid/portal-overview/',
        contentSha256: sha(oldOutUnknown), kind: 'unknown-index', scope: { type: 'unknown', key: null }, cohortDate: '2026-07-01',
        identityHints: { status: 'none', candidates: [] }
    };
    const allPages = [pArxiv, pDaily, pOutConf, pOutUnknown];
    const fullInventory = { counts: {}, ledgerSha256: hash('a'), pageSetSha256: planApi.stableHash(allPages), pages: allPages };
    const arxivOnlyInventory = {
        counts: {}, ledgerSha256: fullInventory.ledgerSha256, pageSetSha256: fullInventory.pageSetSha256,
        pages: [pArxiv, pDaily]
    };
    const catalog = catalogApi.normalizeCatalog({
        ...protocols.recordHeader(catalogApi.CONTRACT, 'historical-direct-local-input-catalog'),
        scope: catalogApi.SCOPE,
        scopeBinding: {
            inventoryPath: path.join(root, 'inv.json'), inventorySha256: hash('b'),
            inventoryLedgerSha256: fullInventory.ledgerSha256, inventoryPageSetSha256: fullInventory.pageSetSha256,
            arxivPageCount: 1, singleArxivPageCount: 1,
            dailyPrimaryArxivBindingCount: 0, dailyIcmlPosterBindingCount: 0, dailyIcmlPosterRoutableBindingCount: 0,
            conferencePageCount: 0
        },
        inputs: [],
        summary: {
            arxivPapers: 1, arxivPages: 1, singleArxivPages: 1,
            dailyPrimaryArxivBindings: 0, dailyIcmlPosterBindings: 0, dailyIcmlPosterRoutableBindings: 0,
            conferencePapers: 0, canonicalRecords: 1, sourceRecords: 0, conferenceSourceSets: {}
        },
        dailyPrimaryArxivBindings: [], dailyPrimaryArxivBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterBindings: [], dailyIcmlPosterBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterRoutableBindings: [], dailyIcmlPosterRoutableBindingSetSha256: catalogApi.stableHash([]),
        icmlPosterAuthoritySha256: null,
        entries: [{ paperId: 'arxiv:2608.00001', sources: [] }]
    });
    const catalogSha = sha(Buffer.from(JSON.stringify(catalog)));
    const conferenceProj = conferencePageMappingsApi.buildConferencePageMappings({
        catalog, catalogFileSha256: catalogSha, inventory: arxivOnlyInventory, blogRoot: blog
    });
    const rewritePlan = planApi.buildDirectRewritePlan({
        blogRoot: blog, catalog, catalogFileSha256: catalogSha, inventory: arxivOnlyInventory, conferencePageProjections: conferenceProj
    });
    const scopedProjection = aggregateApi.buildAggregateProjection({ plan: rewritePlan, inventory: fullInventory, scoped: true, arxivOnly: true });
    assert.equal(scopedProjection.contract, aggregateApi.SCOPED_PROJECTION_CONTRACT);
    assert.equal(scopedProjection.outOfScopeRetainedPages.length, 2);

    const item = rewritePlan.queue[0];
    const itemStageDir = path.join(stagingRoot, item.runId);
    const stagedRel = path.posix.join('pages', arxivRel);
    const newArxiv = makeMarkdown('Rewritten arXiv 2608.00001', 'Fresh body.');
    const newDaily = makeMarkdown(`Daily ${DATE}`, 'Fresh daily summary.');
    fs.mkdirSync(path.dirname(path.join(itemStageDir, stagedRel)), { recursive: true });
    fs.writeFileSync(path.join(itemStageDir, stagedRel), newArxiv);

    // Write base registry with status='pending', then transition to 'staged' ONLY inside uncompacted .journal.ndjson!
    const pendingReg = runnerApi.initialRegistry(rewritePlan, now);
    assert.equal(pendingReg.entries[0].status, 'pending');
    const planFile = path.join(root, 'plan.json');
    const registryFile = path.join(root, 'registry.json');
    const projectionFile = path.join(root, 'projection.json');
    fs.writeFileSync(planFile, `${JSON.stringify(rewritePlan, null, 2)}\n`);
    fs.writeFileSync(registryFile, `${JSON.stringify(pendingReg, null, 2)}\n`);
    fs.writeFileSync(projectionFile, `${JSON.stringify(scopedProjection, null, 2)}\n`);

    const stagedEntry = {
        ...pendingReg.entries[0],
        status: 'staged',
        updatedAt: now,
        source: { sourceSnapshotSha256: hash('1'), sourceRunIdentitySha256: hash('9') },
        staging: {
            directory: itemStageDir,
            stagingBindingSha256: hash('2'),
            pageStaging: { manifestSha256: hash('3'), rendererImplementationSha256: hash('4'), pageSetSha256: hash('5'), assetSetSha256: hash('6') }
        }
    };
    runnerApi.appendRegistryJournalEntry(runnerApi.registryJournalPath(registryFile), {
        planSha256: rewritePlan.planSha256,
        seq: 1,
        entry: stagedEntry,
        recordedAt: now
    });

    const aggRunId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const aggDir = path.join(aggregateRoot, aggRunId);
    const aggStagedRel = path.posix.join('pages', dailyRel);
    fs.mkdirSync(path.dirname(path.join(aggDir, aggStagedRel)), { recursive: true });
    fs.writeFileSync(path.join(aggDir, aggStagedRel), newDaily);
    const aggBody = {
        ...protocols.recordHeader(aggregateApi.CONTRACT, 'historical-direct-aggregate'),
        status: 'complete',
        scope: 'daily',
        key: DATE,
        source: { planSha256: rewritePlan.planSha256 },
        outputPage: {
            pageKey: pDaily.pageId,
            path: dailyRel,
            primaryUrl: pDaily.primaryUrl,
            previousContentSha256: sha(oldDaily),
            stagedPath: aggStagedRel,
            contentSha256: sha(newDaily)
        }
    };
    const expectedAgg = { ...aggBody, manifestSha256: api.stableHash(aggBody) };
    fs.writeFileSync(path.join(aggDir, `daily-${DATE}.json`), `${JSON.stringify(expectedAgg, null, 2)}\n`);

    let injectOverlap = false;
    const replayMock = t.mock.method(runnerApi, 'replayDirectPageStaging', () => ({
        manifestSha256: hash('3'),
        pageSetSha256: hash('5'),
        assetSetSha256: hash('6'),
        pages: [
            {
                pageKey: pArxiv.pageId,
                pagePath: arxivRel,
                sourcePageContentSha256: sha(oldArxiv),
                stagedPath: stagedRel,
                contentSha256: sha(newArxiv)
            },
            ...(injectOverlap ? [{
                pageKey: pOutConf.pageId,
                pagePath: outConfRel,
                sourcePageContentSha256: sha(oldOutConf),
                stagedPath: stagedRel,
                contentSha256: sha(newArxiv)
            }] : [])
        ],
        assets: []
    }));
    const aggLoadMock = t.mock.method(aggregateApi, 'loadDirectAggregateInputs', () => ({ stub: true }));
    const aggBuildMock = t.mock.method(aggregateApi, 'buildDirectAggregates', () => [expectedAgg]);
    t.after(() => { replayMock.mock.restore(); aggLoadMock.mock.restore(); aggBuildMock.mock.restore(); });

    const authorityOptions = {
        planFile, registryFile, projectionFile, waiveVisuals: true,
        stagingRoot, executionRoot, aggregateRoot
    };
    const auth = api.loadDirectAuthority(authorityOptions);
    assert.equal(auth.registry.entries[0].status, 'staged', 'must replay uncompacted .journal.ndjson');
    assert.equal(auth.proof.registry.journalReplayedCount, 1);
    assert.match(auth.proof.registry.journalFileSha256, /^[a-f0-9]{64}$/);
    assert.equal(auth.retainedPages.length, 2, 'outOfScopeRetainedPages must be included in authority.retainedPages');
    assert.equal(auth.proof.retainedDisposition.outOfScopeRetainedCount, 2);
    assert.equal(auth.proof.retainedDisposition.outOfScopeRetainedPageSetSha256, scopedProjection.outOfScopeRetainedPageSetSha256);

    const pubId = 'c2222222-2222-4222-8222-222222222222';
    const deps = { validatePublishedTagCatalog: () => ({ valid: true }), now: () => now };
    const pubPlan = api.buildPlan({ publicationId: pubId, authorityOptions, blogRepo: blog, createdAt: now }, deps);
    assert.equal(pubPlan.retainedPages.length, 2);
    assert.equal(pubPlan.retainedDisposition.outOfScopeRetainedPageSetSha256, scopedProjection.outOfScopeRetainedPageSetSha256);
    assert.doesNotThrow(() => api.validatePlan(pubPlan));
    api.writePlan({ outputRoot, plan: pubPlan });

    // Non-overlapping daily commit allows replan() while keeping outOfScopeRetainedPages protected
    fs.writeFileSync(path.join(blog, 'content/posts/2026-12-10-unrelated.md'), makeMarkdown('Unrelated', 'Daily update'));
    runGit(blog, ['add', 'content/posts/2026-12-10-unrelated.md']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'unrelated daily commit']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    const okRebase = api.replan({ outputRoot, publicationId: pubId, blogRepo: blog, apply: false }, deps);
    assert.equal(okRebase.rebased, true);

    // Modifying an outOfScopeRetainedPage MUST fail replan() closed
    fs.writeFileSync(path.join(blog, outUnknownRel), Buffer.from('---\ntitle: Portal Modified\n---\nModified!\n'));
    runGit(blog, ['add', outUnknownRel]);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'modify out-of-scope retained page']);
    runGit(blog, ['push', '-q', 'origin', 'main']);
    assert.throws(() => api.replan({ outputRoot, publicationId: pubId, blogRepo: blog, apply: false }, deps), /重叠的路径/);

    // Negative: overlapping out-of-scope retained page produced as rewritten page fails loadDirectAuthority closed
    injectOverlap = true;
    assert.throws(() => api.loadDirectAuthority(authorityOptions), /范围外保留页面与待重写页面重叠/);
    injectOverlap = false;

    // Negative: tampered outOfScopeRetainedPageSetSha256 fails validatePlan closed
    const badScopedPlan = structuredClone(pubPlan);
    badScopedPlan.retainedDisposition.outOfScopeRetainedPageSetSha256 = hash('0');
    delete badScopedPlan.planSha256;
    badScopedPlan.planSha256 = planApi.stableHash(badScopedPlan);
    assert.throws(() => api.validatePlan(badScopedPlan), /保留页面或完整页面集合证明已变化/);

    // Negative: smuggling outOfScopeRetainedPageSetSha256 onto a non-scoped v1 plan fails validatePlan closed
    const v1Auth = buildSyntheticAuthority({
        artifacts: [{ path: arxivRel, sha256: sha(newArxiv), baselineSha256: sha(oldArxiv), producers: [{ kind: 'f' }], source: { kind: 'f' } }]
    });
    const v1Plan = api.buildPlan({ publicationId: 'd3333333-3333-4333-8333-333333333333', authorityOptions: {}, blogRepo: blog, createdAt: now }, {
        loadAuthority: () => v1Auth,
        blogState: () => ({
            head: 'a'.repeat(40), treeOid: 'b'.repeat(40), contentTreeOid: 'c'.repeat(40),
            branch: 'main', clean: true, remoteName: 'origin', remoteIdentitySha256: hash('d'),
            remoteOid: 'a'.repeat(40), hugoConfig: { path: 'hugo.yaml', sha256: hash('e') }
        }),
        gitBlob: () => oldArxiv,
        worktreeSha: () => sha(oldArxiv),
        sourceBytes: () => newArxiv,
        validatePublishedTagCatalog: () => ({ valid: true })
    });
    assert.equal(Object.hasOwn(v1Plan.retainedDisposition, 'outOfScopeRetainedPageSetSha256'), false);
    const smuggledV1 = structuredClone(v1Plan);
    smuggledV1.retainedDisposition.outOfScopeRetainedPageSetSha256 = hash('9');
    delete smuggledV1.planSha256;
    smuggledV1.planSha256 = planApi.stableHash(smuggledV1);
    assert.throws(() => api.validatePlan(smuggledV1), /保留页面或完整页面集合证明已变化/);
});

test('Phase E-1b [Review #5]: replan 无论原地或 newPublicationId，对已进入 activation/commit/publication 的事务一律拒绝', t => {
    const root = mkTempDir(t, 'phase-e-review5-replan-guard-');
    const { blog } = initBlogRepoWithRemote(root);
    const outputRoot = path.join(root, 'publications');
    fs.mkdirSync(outputRoot, { recursive: true });

    const pageRel = 'content/posts/2026-08-01-paper.md';
    const oldBytes = makeMarkdown('Old Paper', 'Original body.');
    const newBytes = makeMarkdown('New Paper', 'Rewritten body.');
    fs.mkdirSync(path.join(blog, 'content/posts'), { recursive: true });
    fs.writeFileSync(path.join(blog, pageRel), oldBytes);
    runGit(blog, ['add', '.']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'initial']);
    runGit(blog, ['push', '-q', 'origin', 'main']);

    const authority = buildSyntheticAuthority({
        artifacts: [{
            path: pageRel, sha256: sha(newBytes), baselineSha256: sha(oldBytes),
            producers: [{ kind: 'direct-page-staging', paperId: 'arxiv:2608.00001' }],
            source: { kind: 'fixture', path: pageRel }
        }]
    });
    const deps = {
        loadAuthority: () => authority,
        sourceBytes: () => newBytes,
        validatePublishedTagCatalog: () => ({ valid: true }),
        now: () => now
    };
    const pubId = 'e1111111-1111-4111-8111-111111111111';
    const nextPubId = 'e2222222-2222-4222-8222-222222222222';
    const plan = api.buildPlan({ publicationId: pubId, authorityOptions: {}, blogRepo: blog, createdAt: now }, deps);
    const written = api.writePlan({ outputRoot, plan });

    // Advance main on an unrelated path so replan would otherwise succeed
    fs.writeFileSync(path.join(blog, 'content/posts/2026-12-10-daily.md'), makeMarkdown('Daily', 'Unrelated.'));
    runGit(blog, ['add', 'content/posts/2026-12-10-daily.md']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'unrelated commit']);
    runGit(blog, ['push', '-q', 'origin', 'main']);

    for (const guardRel of ['activation/intent.json', 'activation/receipt.json', 'commit.json', 'publication.json']) {
        const guardPath = path.join(written.directory, guardRel);
        fs.mkdirSync(path.dirname(guardPath), { recursive: true });
        fs.writeFileSync(guardPath, '{}\n');
        // Both in-place AND newPublicationId (dry-run and apply) MUST fail closed!
        assert.throws(
            () => api.replan({ outputRoot, publicationId: pubId, blogRepo: blog, apply: false }, deps),
            /已进入安装或发布阶段的事务不能刷新基线/
        );
        assert.throws(
            () => api.replan({ outputRoot, publicationId: pubId, newPublicationId: nextPubId, blogRepo: blog, apply: false }, deps),
            /已进入安装或发布阶段的事务不能刷新基线/
        );
        assert.throws(
            () => api.replan({ outputRoot, publicationId: pubId, newPublicationId: nextPubId, blogRepo: blog, apply: true }, deps),
            /已进入安装或发布阶段的事务不能刷新基线/
        );
        fs.unlinkSync(guardPath);
    }

    // Target directory already activated/published is also rejected when targeting newPublicationId
    const targetDir = path.join(outputRoot, nextPubId);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'publication.json'), '{}\n');
    assert.throws(
        () => api.replan({ outputRoot, publicationId: pubId, newPublicationId: nextPubId, blogRepo: blog, apply: false }, deps),
        /目标发布目录已进入安装或发布阶段/
    );
});

test('Phase E-1b [Hardening #3 & #5]: 托管锁助手早退毫秒级失败 + 超时 SIGKILL 升级 + activate 回滚目录先于目标替换 fsync', t => {
    const root = mkTempDir(t, 'phase-e-hardening-3-5-');
    const { blog } = initBlogRepoWithRemote(root);

    // 1) Hardening #3a: early-exiting lock helper fails fast (< 2s instead of stalling 60s)
    const origSpawn = childProcess.spawn;
    const earlySpy = t.mock.method(childProcess, 'spawn', function (_cmd, _args, opts) {
        return origSpawn.call(childProcess, 'bash', ['-c', 'echo early-boom >&2; exit 1'], opts);
    });
    const t0 = Date.now();
    assert.throws(
        () => api.withManagedBlogPublicationLock(blog, () => 'never', { lockTimeoutMs: 5000, lockStartupGraceMs: 5000 }),
        /异常提前退出.*early-boom/
    );
    const elapsedEarly = Date.now() - t0;
    earlySpy.mock.restore();
    assert.ok(elapsedEarly < 2500, `early-exit helper must fail fast (<2500ms), took ${elapsedEarly}ms`);

    // 2) Hardening #3b: SIGTERM-ignoring hung helper escalates to SIGKILL on startup timeout
    let hungPid = null;
    const hungSpy = t.mock.method(childProcess, 'spawn', function (_cmd, _args, opts) {
        const proc = origSpawn.call(childProcess, 'bash', ['-c', 'trap "" TERM; sleep 30'], opts);
        hungPid = proc.pid;
        return proc;
    });
    assert.throws(
        () => api.withManagedBlogPublicationLock(blog, () => 'never', { lockTimeoutMs: 60, lockStartupGraceMs: 40 }),
        /启动超时/
    );
    hungSpy.mock.restore();
    assert.ok(Number.isSafeInteger(hungPid) && hungPid > 0);
    // Verify hungPid is terminated (ESRCH or zombie Z, not still running sleep 30)
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(sleepBuf, 0, 0, 100);
    const psCheck = childProcess.spawnSync('ps', ['-o', 'stat=', '-p', String(hungPid)], { encoding: 'utf8' });
    const psStat = String(psCheck.stdout || '').trim();
    assert.ok(psCheck.status !== 0 || !psStat || psStat.startsWith('Z'), `hung helper pid=${hungPid} must be SIGKILLed, got stat=${psStat}`);

    // 3) Hardening #5: activate() fsyncs rollback dirs BEFORE replacing ANY target file
    const outputRoot = path.join(root, 'publications');
    fs.mkdirSync(outputRoot, { recursive: true });
    const p1 = 'content/posts/2026-08-01-a.md';
    const p2 = 'content/posts/2026-08-02-b.md';
    const old1 = makeMarkdown('Old A', 'body a');
    const old2 = makeMarkdown('Old B', 'body b');
    const new1 = makeMarkdown('New A', 'body a new');
    const new2 = makeMarkdown('New B', 'body b new');
    fs.mkdirSync(path.join(blog, 'content/posts'), { recursive: true });
    fs.writeFileSync(path.join(blog, p1), old1);
    fs.writeFileSync(path.join(blog, p2), old2);
    runGit(blog, ['add', '.']);
    runGit(blog, ['commit', '--no-gpg-sign', '-m', 'two pages']);
    runGit(blog, ['push', '-q', 'origin', 'main']);

    const byPath = new Map([[p1, new1], [p2, new2]]);
    const authority = buildSyntheticAuthority({
        artifacts: [
            { path: p1, sha256: sha(new1), baselineSha256: sha(old1), producers: [{ kind: 'f' }], source: { kind: 'f', path: p1 } },
            { path: p2, sha256: sha(new2), baselineSha256: sha(old2), producers: [{ kind: 'f' }], source: { kind: 'f', path: p2 } }
        ]
    });
    const pubId = 'f3333333-3333-4333-8333-333333333333';
    const deps = {
        loadAuthority: () => authority,
        sourceBytes: item => byPath.get(item.path),
        validatePublishedTagCatalog: () => ({ valid: true }),
        hugoVersion: 'hugo v0.fixture',
        hugoGate: () => ({ status: 'passed', engine: 'hugo', version: 'hugo v0.fixture' }),
        now: () => now,
        semanticReview: ({ loadedPlan, generation, protocol }) => {
            const results = generation.manifest.files.map(f => {
                const entry = {
                    path: f.path, sha256: f.sha256, textChunks: 1, imageCount: 0,
                    imageReviewMode: 'not-required', passed: true, issues: []
                };
                return { ...entry, resultSha256: api.stableHash(entry) };
            });
            const body = {
                ...protocols.recordHeader('historical-direct-semantic-review', 'historical-direct-semantic-review'),
                publicationId: loadedPlan.plan.publicationId,
                generationSha256: generation.manifest.generationSha256,
                reviewProtocolFingerprint: protocol,
                semanticProtocol: api.semanticReviewProtocol(),
                results,
                resultSetSha256: api.stableHash(results),
                passed: true
            };
            const receipt = { ...body, semanticReviewSha256: api.stableHash(body) };
            const outPath = path.join(loadedPlan.directory, 'semantic-review.json');
            const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`);
            fs.writeFileSync(outPath, bytes);
            return { receipt, fileSha256: sha(bytes) };
        }
    };
    const plan = api.buildPlan({ publicationId: pubId, authorityOptions: {}, blogRepo: blog, createdAt: now }, deps);
    api.writePlan({ outputRoot, plan });
    api.generate({ outputRoot, publicationId: pubId, authorityOptions: {}, blogRepo: blog, apply: true }, deps);
    api.review({ outputRoot, publicationId: pubId, blogRepo: blog, apply: true }, deps);

    const events = [];
    const origOpen = fs.openSync;
    const origClose = fs.closeSync;
    const origFsync = fs.fsyncSync;
    const dirFds = new Map();
    const openSpy = t.mock.method(fs, 'openSync', function (target, ...rest) {
        const fd = origOpen.call(fs, target, ...rest);
        if (typeof target === 'string' && target.includes(`${path.sep}activation${path.sep}rollback`)) {
            dirFds.set(fd, target);
        }
        return fd;
    });
    const closeSpy = t.mock.method(fs, 'closeSync', function (fd) {
        dirFds.delete(fd);
        return origClose.call(fs, fd);
    });
    const fsyncSpy = t.mock.method(fs, 'fsyncSync', function (fd) {
        if (dirFds.has(fd)) events.push(`fsync-rollback:${path.basename(dirFds.get(fd))}`);
        return origFsync.call(fs, fd);
    });
    const res = api.activate({ outputRoot, publicationId: pubId, blogRepo: blog, apply: true }, {
        ...deps,
        replaceFile: (target, bytes, mode) => {
            events.push(`replace:${path.basename(target)}`);
            fs.writeFileSync(target, bytes, { mode });
        }
    });
    openSpy.mock.restore();
    closeSpy.mock.restore();
    fsyncSpy.mock.restore();
    assert.equal(res.status, 'activated');
    const firstReplaceIdx = events.findIndex(e => e.startsWith('replace:'));
    const lastRollbackFsyncIdx = events.map((e, i) => (e.startsWith('fsync-rollback:') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    assert.ok(lastRollbackFsyncIdx >= 0, `expected rollback fsync event, got ${JSON.stringify(events)}`);
    assert.ok(firstReplaceIdx > lastRollbackFsyncIdx, `rollback dir fsync must happen BEFORE target replacement, got ${JSON.stringify(events)}`);
});
