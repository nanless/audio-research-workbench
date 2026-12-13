'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const policy = require('../scripts/lib/workflow-error-policy.js');
const errorCodes = require('../scripts/lib/error-codes.js');
const errorGuidance = require('../scripts/lib/error-guidance.js');
const { normalizedId } = require('../scripts/utils.js');
const recover = require('../scripts/recover.js');
const doctor = require('../scripts/doctor.js');
const podcast = require('../scripts/publish-daily-podcast.js');
const runtimeStorage = require('../scripts/runtime-storage.js');

const NOW = '2026-12-13T12:00:00.000Z';

test('workflow-error-policy: explicit content codes short-circuit while preserving real system/proxy/legacy failures', () => {
    const contentCases = [
        Object.assign(new Error('Paper discusses speaker authentication and unauthorized voice cloning with proxy metric'), { code: 'READER_CONTRACT_REJECTED' }),
        Object.assign(new Error('Summary mentions speech integrity and unsafe audio billing dataset'), { code: 'CORE_SUMMARY_INVALID' }),
        Object.assign(new Error('Voice authentication proxy loss rejected'), { category: 'content' })
    ];
    for (const err of contentCases) {
        const res = policy.classifyFailure(err, NOW);
        assert.equal(res.category, 'paper', err.message);
        assert.equal(res.systemic, false, err.message);
        assert.equal(res.retryable, true, err.message);
    }
    // Non-content explicit category must NOT be overridden by READER_* code prefix.
    const nonContent = Object.assign(new Error('HTTP 401 unauthorized'), { code: 'READER_AUTH_PROBE', category: 'config' });
    assert.equal(policy.classifyFailure(nonContent, NOW).category, 'authentication');

    // Untyped academic prose with speaker authentication / proxy metric / unauthorized voice cloning should NOT halt the batch.
    const untypedAcademic = [
        new Error('speaker authentication benchmark failed validation'),
        new Error('unauthorized voice cloning detection rejected'),
        new Error('table mentions proxy metric WER mismatch'),
        new Error('paper evaluates proxy loss and proxy task'),
        new Error('clinical billing dataset transcription rejected')
    ];
    for (const err of untypedAcademic) {
        const res = policy.classifyFailure(err, NOW);
        assert.equal(res.category, 'paper', err.message);
        assert.equal(res.systemic, false, err.message);
    }
    // Real upstream & legacy failures MUST still classify accurately.
    assert.equal(policy.classifyFailure(new Error('authentication failed'), NOW).category, 'authentication');
    assert.equal(policy.classifyFailure(new Error('Failed authentication'), NOW).category, 'authentication');
    assert.equal(policy.classifyFailure(new Error('API request unauthorized'), NOW).category, 'authentication');
    assert.equal(policy.classifyFailure(new Error('HTTP 401 unauthorized'), NOW).category, 'authentication');
    assert.equal(policy.classifyFailure(Object.assign(new Error('bad key'), { code: 'LLM_ACCOUNT_AUTH_ERROR' }), NOW).category, 'authentication');
    assert.equal(policy.classifyFailure(new Error('HTTPS_PROXY is required'), NOW).category, 'transport');
    assert.equal(policy.classifyFailure(new Error('HTTP_PROXY connection failed'), NOW).category, 'transport');
    assert.equal(policy.classifyFailure(new Error('proxy_error during CONNECT'), NOW).category, 'transport');
    assert.equal(policy.classifyFailure(new Error('CONNECT tunnel proxy refused'), NOW).category, 'transport');
    assert.equal(policy.classifyFailure(new Error('billing hard limit reached'), NOW).category, 'quota');
    assert.equal(policy.classifyFailure(new Error('check your plan and billing details'), NOW).category, 'quota');
    assert.equal(policy.classifyFailure(Object.assign(new Error('corrupt'), { code: 'READER_IMAGE_SOURCE_INTEGRITY' }), NOW).category, 'integrity');
});

test('error-codes & error-guidance: separates non-retryable 401 auth from retryable 401 Insufficient balance and aligns JS/Python codes', () => {
    const auth = errorCodes.classify('LLM_ACCOUNT_AUTH_ERROR invalid api key');
    assert.equal(auth.id, 'llm-account-auth');
    assert.equal(auth.retryable, false);

    // HTTP 401 Unauthorized + Insufficient balance MUST classify as retryable quota pool.
    const balance401 = errorCodes.classify('HTTP 401 Unauthorized: Insufficient balance');
    assert.equal(balance401.id, 'llm-account-pool');
    assert.equal(balance401.retryable, true);

    // Academic phrase "unauthorized voice cloning" must NOT hijack to llm-account-auth.
    assert.equal(errorCodes.classify('unauthorized voice cloning summary mismatch').id, 'generic-fallback');

    const quota = errorCodes.classify('GoUsageLimitError monthly quota exhausted');
    assert.equal(quota.id, 'llm-account-pool');
    assert.equal(quota.retryable, true);

    const blocking = errorCodes.classify('审查仍有 2 个未解决阻断问题');
    assert.equal(blocking.id, 'blog-review-blocking-issues');
    assert.equal(blocking.retryable, false);

    // JS error-guidance matches LLM_ACCOUNT_AUTH_ERROR / LLM_ACCOUNT_POOL_EXHAUSTED by code and text.
    assert.equal(errorGuidance.ruleIdFor(Object.assign(new Error('bad key'), { code: 'LLM_ACCOUNT_AUTH_ERROR' })), 'llm-account-pool');
    assert.equal(errorGuidance.ruleIdFor(new Error('LLM_ACCOUNT_POOL_EXHAUSTED')), 'llm-account-pool');

    // Merely mentioning "消融" in an unrelated error must NOT hijack classification.
    const nonMissingAblation = errorCodes.classify('消融实验说明字数超标');
    assert.notEqual(nonMissingAblation.id, 'reader-table-ablation-missing');

    const missingAblation = errorCodes.classify('实验结果表格缺少消融对照行');
    assert.equal(missingAblation.id, 'reader-table-ablation-missing');
});

test('normalizedId and recover.savedPaperId strip whitespace, arxiv prefix, URL, query, slash, .pdf and version consistently', () => {
    const inputs = [
        '2612.01234v2 ',
        '  arXiv:2612.01234v1  ',
        'https://arxiv.org/abs/2612.01234v3',
        'https://arxiv.org/html/2612.01234v2/',
        'https://arxiv.org/abs/2612.01234v2?ref=1#top',
        'https://export.arxiv.org/pdf/2612.01234v1.pdf',
        { arxivId: ' 2612.01234v4 ' }
    ];
    for (const input of inputs) {
        assert.equal(normalizedId(input), '2612.01234');
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recover-norm-id-'));
    try {
        const analysis = {
            batchDate: '2026-12-13',
            papers: [{ id: ' https://arxiv.org/html/2612.01234v2/?v=1 ', error: '普通失败' }]
        };
        fs.writeFileSync(path.join(tmpDir, 'deep-analysis-result.json'), JSON.stringify(analysis));
        const state = recover.collectSavedRecoveryState('2026-12-13', { currentDir: tmpDir });
        assert.equal(state.failures.length, 1);
        assert.equal(state.failures[0].paperId, '2612.01234');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('doctor: detects plaintext .env backups (including .env-date and backup.env) and warns on truncated scan', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-tmp-env-'));
    try {
        assert.equal(doctor.evaluateTmpEnvBackups(doctor.measureTmpEnvBackups(tmpRoot)).ok, 'ok');
        const tmpDir = path.join(tmpRoot, 'tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        fs.writeFileSync(path.join(tmpDir, '.env.backup-20261201'), 'SECRET=never-read');
        fs.writeFileSync(path.join(tmpDir, '.env-20261202'), 'SECRET=never-read');
        fs.writeFileSync(path.join(tmpDir, 'prod.env'), 'SECRET=never-read');
        fs.writeFileSync(path.join(tmpDir, 'daily-1202-env-copy.env'), 'SECRET=never-read');
        fs.writeFileSync(path.join(tmpDir, 'normal.txt'), 'ok');
        const info = doctor.measureTmpEnvBackups(tmpRoot);
        assert.deepEqual(info.files, ['.env-20261202', '.env.backup-20261201', 'daily-1202-env-copy.env', 'prod.env']);
        const check = doctor.evaluateTmpEnvBackups(info);
        assert.equal(check.ok, 'warn');
        assert.doesNotMatch(check.detail, /never-read/);

        // Truncated scan with 0 found files must NOT falsely report ok.
        const truncatedEmpty = doctor.evaluateTmpEnvBackups({ exists: true, files: [], truncated: true, error: null });
        assert.equal(truncatedEmpty.ok, 'warn');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('podcast: case-sensitive client repo allowlist, real shared_blog_repository_lock integration, 0o644 mode, and symlink ancestor rejection', () => {
    assert.equal(podcast.isClientAllowedPodcastRepo('nanless/audio-research-workbench'), true);
    assert.equal(podcast.isClientAllowedPodcastRepo('nanless/audio-research-portal'), true);
    assert.equal(podcast.isClientAllowedPodcastRepo('Nanless/Audio-Research-Portal'), false);
    assert.equal(podcast.isClientAllowedPodcastRepo('someone-else/unlisted-repo'), false);

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-portal-lock-'));
    try {
        const plainPortal = path.join(tmpBase, 'plain');
        fs.mkdirSync(plainPortal);
        const plainRes = podcast.syncPodcastToPortalRepo({
            portalRepo: plainPortal,
            rssXml: '<rss/>',
            clientFeed: { episodes: [] }
        });
        assert.equal(plainRes.blogLockAcquired, false);
        assert.equal(fs.readFileSync(plainRes.rssPath, 'utf8'), '<rss/>');

        // Real git repository executes real Python shared_blog_repository_lock and writes 0o644 files.
        const gitPortal = path.join(tmpBase, 'git-portal');
        fs.mkdirSync(gitPortal);
        childProcess.execFileSync('git', ['init', '-q', gitPortal], { stdio: 'pipe' });
        const gitRes = podcast.syncPodcastToPortalRepo({
            portalRepo: gitPortal,
            rssXml: '<rss><channel/></rss>',
            clientFeed: { episodes: [{ date: '2026-12-13' }] }
        });
        assert.equal(gitRes.blogLockAcquired, true);
        assert.equal(fs.readFileSync(gitRes.rssPath, 'utf8'), '<rss><channel/></rss>');
        assert.equal(JSON.parse(fs.readFileSync(gitRes.clientFeedPath, 'utf8')).episodes[0].date, '2026-12-13');
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(gitRes.rssPath).mode & 0o777, 0o644);
            assert.equal(fs.statSync(gitRes.clientFeedPath).mode & 0o777, 0o644);
        }

        // Ancestor symlink directory MUST be rejected.
        const outside = path.join(tmpBase, 'outside');
        fs.mkdirSync(outside);
        const badPortal = path.join(tmpBase, 'bad-portal');
        fs.mkdirSync(badPortal);
        fs.symlinkSync(outside, path.join(badPortal, 'static'));
        assert.throws(() => podcast.syncPodcastToPortalRepo({
            portalRepo: badPortal,
            rssXml: '<rss/>',
            clientFeed: { episodes: [] }
        }), /symlink/i);
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
});

test('runtime-storage: registers llm-usage-daily and daily-podcast under protectedRuntime', () => {
    const layout = runtimeStorage.getLayout();
    const keys = new Set(layout.protectedRuntime.map(item => item.key));
    assert.ok(keys.has('llm-usage-daily'));
    assert.ok(keys.has('daily-podcast'));
});
