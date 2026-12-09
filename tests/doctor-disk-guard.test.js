'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const doctor = require('../scripts/doctor.js');

const GIB = 1024 ** 3;

test('doctor evaluateDiskSpace: <5% 报 fail 并附 storage:pdf-dedupe 与 papers:compact 指引', () => {
    const low = doctor.evaluateDiskSpace({
        ok: true,
        path: '/workspace',
        totalBytes: 1000 * GIB,
        availableBytes: 49 * GIB
    });
    assert.equal(low.ok, 'fail');
    assert.equal(low.label, '可用磁盘空间');
    assert.match(low.detail, /4\.9%/);
    assert.match(low.detail, /低于 5%/);
    assert.match(low.hint, /storage:pdf-dedupe/);
    assert.match(low.hint, /papers:compact/);

    const zero = doctor.evaluateDiskSpace({
        ok: true,
        path: '/workspace',
        totalBytes: 500 * GIB,
        availableBytes: 0
    });
    assert.equal(zero.ok, 'fail');
    assert.match(zero.detail, /0\.0%/);
});

test('doctor evaluateDiskSpace: [5%, 15%) 报 warn 并给出可操作清理建议', () => {
    const atFive = doctor.evaluateDiskSpace({
        ok: true,
        path: '/workspace',
        totalBytes: 1000 * GIB,
        availableBytes: 50 * GIB
    });
    assert.equal(atFive.ok, 'warn');
    assert.match(atFive.detail, /5\.0%/);
    assert.match(atFive.detail, /低于 15%/);
    assert.match(atFive.hint, /storage:pdf-dedupe/);
    assert.match(atFive.hint, /papers:compact/);

    const justBelowFifteen = doctor.evaluateDiskSpace({
        ok: true,
        path: '/workspace',
        totalBytes: 1000 * GIB,
        availableBytes: 149 * GIB
    });
    assert.equal(justBelowFifteen.ok, 'warn');
    assert.match(justBelowFifteen.detail, /14\.9%/);
});

test('doctor evaluateDiskSpace: >=15% 报 ok 且无多余告警提示', () => {
    const atFifteen = doctor.evaluateDiskSpace({
        ok: true,
        path: '/workspace',
        totalBytes: 1000 * GIB,
        availableBytes: 150 * GIB
    });
    assert.equal(atFifteen.ok, 'ok');
    assert.match(atFifteen.detail, /15\.0%/);
    assert.equal(atFifteen.hint, null);

    const healthy = doctor.evaluateDiskSpace({
        ok: true,
        path: '/workspace',
        totalBytes: 1000 * GIB,
        availableBytes: 600 * GIB
    });
    assert.equal(healthy.ok, 'ok');
    assert.match(healthy.detail, /60\.0%/);
    assert.equal(healthy.hint, null);
});

test('doctor measureDiskSpace 与 evaluateDiskSpace 正确处理真实 statfsSync、错误和异常返回值', () => {
    const real = doctor.measureDiskSpace(os.tmpdir());
    assert.equal(real.ok, true);
    assert.ok(real.totalBytes > 0);
    assert.ok(real.availableBytes >= 0 && real.availableBytes <= real.totalBytes);
    assert.ok(real.availablePercent >= 0 && real.availablePercent <= 100);

    const mocked = doctor.measureDiskSpace('/fake/ws', {
        fsModule: {
            statfsSync: () => ({ bsize: 4096, blocks: 1000, bavail: 40 })
        }
    });
    assert.equal(mocked.ok, true);
    assert.equal(mocked.totalBytes, 4096 * 1000);
    assert.equal(mocked.availableBytes, 4096 * 40);
    assert.equal(doctor.evaluateDiskSpace(mocked).ok, 'fail');

    const errored = doctor.measureDiskSpace('/fake/ws', {
        fsModule: {
            statfsSync: () => {
                const err = new Error('ENOENT');
                err.code = 'ENOENT';
                throw err;
            }
        }
    });
    assert.equal(errored.ok, false);
    const evalErr = doctor.evaluateDiskSpace(errored);
    assert.equal(evalErr.ok, 'fail');
    assert.match(evalErr.detail, /ENOENT/);

    const unsupported = doctor.measureDiskSpace('/fake/ws', { fsModule: {} });
    assert.equal(unsupported.ok, false);
    assert.equal(doctor.evaluateDiskSpace(unsupported).ok, 'fail');
});

test('runDoctor --offline 与 --json 包含可用磁盘空间检查，低磁盘 (<5%) 触发退出码 1', async () => {
    const baseDeps = {
        nodeVersion: () => '22.22.2',
        readEnvFile: () => ({
            exists: true,
            mode: 0o600,
            entries: {
                PAPER_ANALYZER_API_KEY: 'sk-test-primary-1234',
                PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
                PAPER_ANALYZER_ENDPOINT: 'https://opencode.ai/zen/go/v1',
                PAPER_ANALYZER_SECONDARY_API_KEY: 'sk-test-secondary-5678',
                PAPER_ANALYZER_SECONDARY_MODEL: 'muse-spark-1.3-contributor',
                PAPER_ANALYZER_SECONDARY_ENDPOINT: 'https://opencode.ai/zen/go/v1/responses',
                HTTPS_PROXY: 'http://127.0.0.1:7897',
                PAPER_DIGEST_BLOG_REPO: '/Users/tester/blog'
            },
            readError: null,
            error: null
        }),
        checkPython: () => ({ status: 0, stdout: '3.11.15\nOpenSSL 3.5.5 27 Jan 2026\n', stderr: '', error: null }),
        pathKind: () => 'directory',
        readWorkspaceRole: () => ({ ok: true, role: 'daily' }),
        measureDisk: () => [
            { key: 'data/current', exists: true, complete: true, bytes: 1024, files: 1, entries: 3, budgetMs: 100 },
            { key: 'data/runtime', exists: true, complete: true, bytes: 2048, files: 2, entries: 4, budgetMs: 100 },
            { key: 'logs', exists: true, complete: true, bytes: 4096, files: 3, entries: 5, budgetMs: 100 }
        ],
        inspectBlog: () => ({
            repoPath: '/Users/tester/blog',
            exists: true,
            postsExists: true,
            isGitRepo: true,
            git: { status: 0, stdout: '', stderr: '', error: null, timedOut: false }
        }),
        readAccountPool: () => ({ exists: false, valid: true }),
        probeNetwork: () => { throw new Error('offline 模式不应联网'); }
    };

    const failRun = await doctor.runDoctor({
        parsed: doctor.parseArgs(['--offline', '--json']),
        projectRoot: '/fake/project',
        deps: {
            ...baseDeps,
            measureDiskSpace: () => ({ ok: true, path: '/fake/project', totalBytes: 1000 * GIB, availableBytes: 30 * GIB })
        }
    });
    assert.equal(failRun.exitCode, 1);
    const failCheck = failRun.checks.find(c => c.label === '可用磁盘空间');
    assert.equal(failCheck.ok, 'fail');
    assert.match(failCheck.hint, /storage:pdf-dedupe/);

    const warnRun = await doctor.runDoctor({
        parsed: doctor.parseArgs(['--offline']),
        projectRoot: '/fake/project',
        deps: {
            ...baseDeps,
            measureDiskSpace: () => ({ ok: true, path: '/fake/project', totalBytes: 1000 * GIB, availableBytes: 100 * GIB })
        }
    });
    assert.equal(warnRun.exitCode, 0);
    const warnCheck = warnRun.checks.find(c => c.label === '可用磁盘空间');
    assert.equal(warnCheck.ok, 'warn');
    assert.match(doctor.renderTable(warnRun.checks, { date: '2026-12-09', network: false }), /可用磁盘空间/);
});
