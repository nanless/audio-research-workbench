'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const portalConfig = require('../config/portal-remote-aliases.json');
const gitPublication = require('../scripts/lib/git-publication-primitives.js');
const batchPause = require('../scripts/lib/batch-pause-control.js');
const operatorCore = require('../scripts/lib/reader-operator-correction-core.js');
const verifyWeb = require('../scripts/verify-web.js');
const historicalPub = require('../scripts/lib/historical-direct-publication.js');
const workflowImplFiles = require('../scripts/lib/workflow-implementation-files.js');

test('Round 5: config/portal-remote-aliases.json is single source of truth for JS git-publication-primitives', () => {
    assert.deepEqual(gitPublication.PORTAL_RENAME_SLUGS, portalConfig.renamePair);
    const httpsAliases = gitPublication.portalRenameUrlAliases('https://github.com/nanless/audio-paper-digest-blog.git');
    assert.ok(httpsAliases.includes('https://github.com/nanless/audio-paper-digest-blog.git'));
    assert.ok(httpsAliases.includes('https://github.com/nanless/audio-research-portal.git'));
    const scpAliases = gitPublication.portalRenameUrlAliases('git@github.com:nanless/audio-research-portal.git');
    assert.ok(scpAliases.includes('git@github.com:nanless/audio-paper-digest-blog.git'));
    // Unrelated repo or prefix-sharing path must NOT get portal aliases
    assert.deepEqual(
        gitPublication.portalRenameUrlAliases('https://github.com/other/repo.git'),
        ['https://github.com/other/repo.git']
    );
    assert.deepEqual(
        gitPublication.portalRenameUrlAliases('/tmp/nanless/audio-paper-digest-blog-evil/repo'),
        ['/tmp/nanless/audio-paper-digest-blog-evil/repo']
    );
    const closure = workflowImplFiles.collectWorkflowImplementationFiles({
        root: path.join(__dirname, '..'),
        entryFiles: ['scripts/git_publication_primitives.py']
    });
    assert.ok(
        closure.includes('config/portal-remote-aliases.json'),
        'Python closure on git_publication_primitives.py must include config/portal-remote-aliases.json'
    );
});

test('Round 5: readGitBlobsBatch parses valid blobs, missing entries, and rejects invalid specs', () => {
    const bodyA = Buffer.from('hello world\n', 'utf8');
    const stdout = Buffer.concat([
        Buffer.from(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob ${bodyA.length}\n`),
        bodyA,
        Buffer.from('\n'),
        Buffer.from('HEAD:missing.md missing\n')
    ]);
    const map = gitPublication.readGitBlobsBatch('/fake/repo', ['HEAD:a.md', 'HEAD:missing.md'], {
        spawnSyncImpl: () => ({ status: 0, stdout })
    });
    assert.equal(map.get('HEAD:a.md').toString('utf8'), 'hello world\n');
    assert.equal(map.get('HEAD:missing.md'), null);

    assert.throws(
        () => gitPublication.readGitBlobsBatch('/fake/repo', ['HEAD:bad\npath']),
        /路径无效/
    );
    // Missing mandatory trailing LF after blob bytes must fail
    const truncated = Buffer.concat([
        Buffer.from(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa blob ${bodyA.length}\n`),
        bodyA
    ]);
    assert.throws(
        () => gitPublication.readGitBlobsBatch('/fake/repo', ['HEAD:a.md'], {
            spawnSyncImpl: () => ({ status: 0, stdout: truncated })
        }),
        /非法对象头|尾换行/
    );
});

test('Round 5: verify-web.js supports --conference-id + --process-id online verification and rejects invalid mode mixes', async () => {
    const parsed = verifyWeb.parseVerifyArgs([
        '--conference-id', 'icassp-2026',
        '--process-id', '11111111-2222-4333-8444-555555555555',
        '--json'
    ]);
    assert.equal(parsed.conferenceId, 'icassp-2026');
    assert.equal(parsed.processId, '11111111-2222-4333-8444-555555555555');

    const errors = [];
    const rcMix = await verifyWeb.runVerifyWebCli(
        ['--date', '2026-12-13', '--conference-id', 'icassp-2026', '--process-id', '11111111-2222-4333-8444-555555555555'],
        { printError: msg => errors.push(msg), env: {} }
    );
    assert.equal(rcMix, 2);
    assert.match(errors.join('\n'), /不能同时指定/);

    const missingProcErrors = [];
    const rcMissingProc = await verifyWeb.runVerifyWebCli(
        ['--conference-id', 'icassp-2026'],
        { printError: msg => missingProcErrors.push(msg), env: {} }
    );
    assert.equal(rcMissingProc, 2);
    assert.match(missingProcErrors.join('\n'), /必须同时指定/);

    // End-to-end mocked conference verification
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-conf-verify-'));
    try {
        const confId = 'icassp-2026';
        const procId = '11111111-2222-4333-8444-555555555555';
        const txDir = path.join(tmpRoot, confId, procId);
        fs.mkdirSync(txDir, { recursive: true });
        const commitOid = 'a'.repeat(40);
        fs.writeFileSync(path.join(txDir, 'generation.json'), JSON.stringify({
            conferenceId: confId,
            processId: procId,
            generationSha256: 'b'.repeat(64),
            files: [
                { path: 'content/posts/conference-icassp-2026.md', kind: 'aggregate', sourceSha256: 'c'.repeat(64) },
                { path: 'content/posts/icassp-2026-sample-paper.md', kind: 'paper', sourceSha256: 'd'.repeat(64) }
            ]
        }));
        fs.writeFileSync(path.join(txDir, 'publish.json'), JSON.stringify({
            conferenceId: confId,
            processId: procId,
            publicationCommit: commitOid,
            remoteVerifiedOid: commitOid
        }));

        const { summary, outputFile } = await verifyWeb.verifyConferencePublication(confId, procId, {
            publicationRoot: tmpRoot,
            env: { PAPER_DIGEST_BLOG_URL: 'https://nanless.github.io/audio-research-portal/posts' },
            deploy: { available: true, status: 'completed', conclusion: 'success', jobVerified: true },
            fetchImpl: async url => ({
                status: 200,
                url,
                text: async () => (
                    '<html><head><title>ICASSP 2026 Audio Paper | 音频研究门户</title>'
                    + '<meta property="article:published_time" content="2026-12-10">'
                    + '</head><body><main>ok</main></body></html>'
                )
            })
        });
        assert.equal(summary.mode, 'conference-publication');
        assert.equal(summary.webVerified, true);
        assert.equal(summary.pagesDeployVerified, true);
        assert.equal(summary.partial, false);
        assert.equal(summary.ok, 2);
        assert.equal(summary.failed, 0);
        assert.equal(summary.results[0].kind, 'index');
        assert.equal(summary.results[1].kind, 'paper');
        assert.ok(fs.existsSync(outputFile));
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('Round 5: runAuthoritativeMarkdownGateBatch delegates cleanly to markdown_hugo_gate.py --batch-json', () => {
    const okMd = '---\ntitle: "Test"\ndate: 2026-12-10\n---\n\n正文含公式 \\(x + y\\) 与正常文本。\n';
    const badMd = '---\ntitle: "Bad"\ndate: 2026-12-10\n---\n\n这里残留了裸 $x + y$ 公式。\n';
    const results = historicalPub.runAuthoritativeMarkdownGateBatch([
        { path: 'content/posts/ok.md', content: okMd },
        { path: 'content/posts/bad.md', content: badMd }
    ]);
    assert.equal(results.length, 2);
    assert.deepEqual(results[0].issues, []);
    assert.ok(results[1].issues.length > 0, 'authoritative Python gate must catch bare $ math');
});

test('Round 5: batch-pause-control sentinel lifecycle and symlink rejection', () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r5-pause-')));
    try {
        const pauseFile = path.join(tmpDir, 'run.pause');
        assert.equal(batchPause.isPauseRequested(pauseFile), false);
        const w1 = batchPause.writePauseSentinel(pauseFile, Buffer.from('{"paused":true}\n'));
        assert.equal(w1.status, 'pause-requested');
        assert.equal(batchPause.isPauseRequested(pauseFile), true);
        let pausedFlag = false;
        assert.equal(batchPause.checkPauseBoundary(pauseFile, () => { pausedFlag = true; }), true);
        assert.equal(pausedFlag, true);
        const cleared = batchPause.clearPauseSentinel(pauseFile);
        assert.equal(cleared.status, 'resumed');
        assert.equal(batchPause.isPauseRequested(pauseFile), false);

        // Symlink sentinel must be rejected
        const target = path.join(tmpDir, 'target.txt');
        fs.writeFileSync(target, 'x', { mode: 0o600 });
        fs.symlinkSync(target, pauseFile);
        assert.throws(() => batchPause.isPauseRequested(pauseFile), /不安全/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Round 5: reader-operator-correction-core enforces private mode 0600, bounded size, and nearFingerprint', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-opcore-'));
    try {
        const goodFile = path.join(tmpDir, 'good.json');
        fs.writeFileSync(goodFile, JSON.stringify({ ok: 1 }), { mode: 0o600 });
        const loaded = operatorCore.readBoundedPrivateFile(goodFile, { verifyIdentity: true });
        assert.deepEqual(loaded.value, { ok: 1 });
        assert.equal(loaded.sha256, crypto.createHash('sha256').update(loaded.bytes).digest('hex'));

        const worldFile = path.join(tmpDir, 'world.json');
        fs.writeFileSync(worldFile, '{}', { mode: 0o644 });
        assert.throws(() => operatorCore.readBoundedPrivateFile(worldFile), /private regular file/);

        const expected = 'a'.repeat(64);
        assert.equal(operatorCore.isAnchoredNearFingerprint('a'.repeat(63), expected, 16), true);
        assert.equal(operatorCore.isAnchoredNearFingerprint('b'.repeat(63), expected, 16), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
