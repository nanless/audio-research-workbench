'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const impact = require('../scripts/impact.js');
const verifyProject = require('../scripts/verify-project.js');
const testRunnerHelpers = require('../scripts/lib/test-runner-helpers.js');
const runJsTestsCli = require('../scripts/run-js-tests.js');

const ROOT = path.resolve(__dirname, '..');
const PYTHON_RUNTIME = path.join(ROOT, 'scripts', 'python-runtime.sh');
const RUN_PY_TESTS = path.join(ROOT, 'scripts', 'run_python_tests.py');

test('NON_EXEC_LITERAL_FILES 包含 workflow-implementation-files.js 并消除 publish-conference.py 的跨流程假扇出', () => {
    assert.equal(impact.NON_EXEC_LITERAL_FILES.has('scripts/lib/workflow-implementation-files.js'), true);

    const graph = impact.buildDependencyGraph({ fresh: true });
    const forwardOfCollector = graph.forward.get('scripts/lib/workflow-implementation-files.js');
    assert.ok(forwardOfCollector, 'dependency graph should contain workflow-implementation-files.js');
    assert.equal(forwardOfCollector.has('scripts/publish-conference.py'), false,
        'string literals inside workflow-implementation-files.js must not create runtime edges to publish-conference.py');

    const confImpact = impact.impactOf('scripts/publish-conference.py');
    assert.equal(confImpact.matched, true);
    assert.equal(confImpact.reverseClosure.includes('scripts/publish-to-blog.py'), false,
        'publish-conference.py must not falsely fan out into publish-to-blog.py');
    assert.ok(confImpact.reverseClosure.length < 50,
        `expected tightly scoped reverseClosure (<50), got ${confImpact.reverseClosure.length}`);
    assert.ok(confImpact.exactTests.python.some(p => p.includes('test_conference_publication')),
        'real conference publication Python tests must still be included');
});

test('impact runAffectedTests 支持受控并行 JS、共享路径串行桶、PD_TEST_ISOLATE_ENV=1 与并行 Python runner', t => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-parallel-'));
    t.after(() => {
        impact.clearCaches();
        fs.rmSync(repoDir, { recursive: true, force: true });
    });

    fs.mkdirSync(path.join(repoDir, 'tests', 'python'), { recursive: true });
    for (const name of ['a.test.js', 'b.test.js', 'c.test.js', 'impact.test.js']) {
        fs.writeFileSync(path.join(repoDir, 'tests', name), "'use strict';\nrequire('node:test')('ok', () => {});\n");
    }
    for (const name of ['test_one.py', 'test_two.py', 'test_three.py']) {
        fs.writeFileSync(path.join(repoDir, 'tests', 'python', name), 'import unittest\n');
    }

    const calls = [];
    const res = impact.runAffectedTests(
        {
            exactTests: {
                js: ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/impact.test.js'],
                python: ['tests/python/test_one.py', 'tests/python/test_two.py', 'tests/python/test_three.py']
            },
            tests: []
        },
        {
            root: repoDir,
            fresh: true,
            testConcurrency: 4,
            pythonWorkers: 3,
            json: true,
            quiet: true,
            spawnSync: (cmd, args, opts) => {
                calls.push({ cmd, args, env: opts.env, timeout: opts.timeout });
                return { status: 0, stdout: '', stderr: '' };
            }
        }
    );

    assert.equal(res.ok, true);
    assert.equal(calls.length, 3, 'should invoke 1 parallel JS batch, 1 serial JS bucket, and 1 Python suite');

    const [parallelJs, serialJs, pyCall] = calls;
    assert.equal(parallelJs.cmd, process.execPath);
    assert.deepEqual(parallelJs.args, ['--test', '--test-concurrency=3', 'tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js']);
    assert.equal(parallelJs.env.PD_TEST_ISOLATE_ENV, '1');
    assert.equal(parallelJs.env.PD_TEST_ISOLATE_ENV_FILE, path.join(fs.realpathSync(repoDir), '.env'));
    assert.equal(parallelJs.env.VERIFY_PROJECT_DISABLE_FILE_LOGS, '1');

    assert.equal(serialJs.cmd, process.execPath);
    assert.deepEqual(serialJs.args, ['--test', '--test-concurrency=1', 'tests/impact.test.js']);
    assert.equal(serialJs.env.PD_TEST_ISOLATE_ENV, '1');
    assert.equal(serialJs.env.PD_TEST_ISOLATE_ENV_FILE, path.join(fs.realpathSync(repoDir), '.env'));

    assert.equal(pyCall.cmd, 'bash');
    assert.ok(pyCall.args.some(arg => arg.endsWith('run_python_tests.py')), 'should use parallel scripts/run_python_tests.py');
    assert.ok(pyCall.args.includes('--workers'));
    assert.equal(pyCall.args[pyCall.args.indexOf('--workers') + 1], '3');
    assert.ok(pyCall.args.includes('test_one'));
    assert.ok(pyCall.args.includes('test_two'));
    assert.ok(pyCall.args.includes('test_three'));
    assert.equal(pyCall.env.PD_TEST_ISOLATE_ENV, '1');
});

test('impact runAffectedTests 在批次超时或被信号杀死时向 stderr 显式记录信号、超时时间与文件范围', t => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-signal-log-'));
    t.after(() => {
        impact.clearCaches();
        fs.rmSync(repoDir, { recursive: true, force: true });
    });

    fs.mkdirSync(path.join(repoDir, 'tests', 'python'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'tests', 'slow-a.test.js'), "'use strict';\n");
    fs.writeFileSync(path.join(repoDir, 'tests', 'slow-b.test.js'), "'use strict';\n");
    fs.writeFileSync(path.join(repoDir, 'tests', 'python', 'test_slow.py'), 'import unittest\n');

    const stderrLines = [];
    const origErr = console.error;
    console.error = (...args) => stderrLines.push(args.map(String).join(' '));
    let result;
    try {
        result = impact.runAffectedTests(
            {
                exactTests: {
                    js: ['tests/slow-a.test.js', 'tests/slow-b.test.js'],
                    python: ['tests/python/test_slow.py']
                },
                tests: []
            },
            {
                root: repoDir,
                fresh: true,
                testConcurrency: 2,
                testTimeoutMs: 12345,
                json: true,
                quiet: true,
                spawnSync: cmd => {
                    const err = new Error('spawnSync ETIMEDOUT');
                    err.code = 'ETIMEDOUT';
                    if (cmd === process.execPath) {
                        return { status: null, signal: 'SIGKILL', error: err, stdout: '', stderr: '' };
                    }
                    return { status: null, signal: 'SIGTERM', error: null, stdout: '', stderr: '' };
                }
            }
        );
    } finally {
        console.error = origErr;
    }

    assert.equal(result.ok, false);
    assert.equal(result.jsOk, false);
    assert.equal(result.pyOk, false);
    const joined = stderrLines.join('\n');
    assert.match(joined, /signal=SIGKILL/);
    assert.match(joined, /ETIMEDOUT/);
    assert.match(joined, /timeout=12345ms/);
    assert.match(joined, /tests\/slow-a\.test\.js \.\. tests\/slow-b\.test\.js/);
    assert.match(joined, /signal=SIGTERM/);
    assert.match(joined, /tests\/python\/test_slow\.py/);
});

test('PD_TEST_CONCURRENCY (1..8) 与 PD_PYTHON_TEST_WORKERS 支持覆写、拒绝非法值并向下传播', t => {
    const prevJs = process.env.PD_TEST_CONCURRENCY;
    const prevPy = process.env.PD_PYTHON_TEST_WORKERS;
    t.after(() => {
        if (prevJs === undefined) delete process.env.PD_TEST_CONCURRENCY;
        else process.env.PD_TEST_CONCURRENCY = prevJs;
        if (prevPy === undefined) delete process.env.PD_PYTHON_TEST_WORKERS;
        else process.env.PD_PYTHON_TEST_WORKERS = prevPy;
    });

    delete process.env.PD_TEST_CONCURRENCY;
    assert.equal(testRunnerHelpers.resolveJsTestConcurrency(), 4);
    assert.equal(verifyProject.resolveJsTestConcurrency(), 4);
    assert.equal(impact.resolveJsTestConcurrency(), 4);

    process.env.PD_TEST_CONCURRENCY = '3';
    process.env.PD_PYTHON_TEST_WORKERS = '5';
    assert.equal(testRunnerHelpers.resolveJsTestConcurrency(), 3);
    assert.equal(impact.resolveJsTestConcurrency(), 3);
    assert.equal(verifyProject.resolveJsTestConcurrency(), 3);
    assert.equal(impact.resolvePythonTestWorkers(), 5);

    // PD_TEST_CONCURRENCY=1 must propagate to verify-project sharding & run-js-tests CLI
    process.env.PD_TEST_CONCURRENCY = '1';
    const shardArgs = verifyProject.javascriptShardArguments('1/4');
    assert.equal(shardArgs[0], 'scripts/run-js-tests.js');
    assert.equal(shardArgs.includes('--test-concurrency=1'), true);
    assert.equal(shardArgs.includes('--test-shard=1/4'), true);
    assert.equal(runJsTestsCli.parseArgs(['tests/impact.test.js']).concurrency, 1);

    for (const bad of ['0', '9', '-1', '1.5', 'abc']) {
        process.env.PD_TEST_CONCURRENCY = bad;
        assert.throws(() => testRunnerHelpers.resolveJsTestConcurrency(), /PD_TEST_CONCURRENCY/);
        assert.throws(() => impact.resolveJsTestConcurrency(), /PD_TEST_CONCURRENCY/);
        assert.throws(() => verifyProject.resolveJsTestConcurrency(), /PD_TEST_CONCURRENCY/);
    }

    process.env.PD_PYTHON_TEST_WORKERS = 'not-a-number';
    assert.throws(() => impact.resolvePythonTestWorkers(), /PD_PYTHON_TEST_WORKERS/);
});

test('test-runner-helpers 共享 SERIAL_JS_TEST_FILES、splitJsTestFiles 与 buildIsolatedTestEnv（含 PD_TEST_ISOLATE_ENV_FILE）', () => {
    assert.equal(impact.SERIAL_JS_TEST_FILES, testRunnerHelpers.SERIAL_JS_TEST_FILES);
    assert.equal(verifyProject.SERIAL_JS_TEST_FILES, testRunnerHelpers.SERIAL_JS_TEST_FILES);
    assert.equal(impact.buildIsolatedTestEnv, testRunnerHelpers.buildIsolatedTestEnv);
    assert.equal(verifyProject.buildIsolatedTestEnv, testRunnerHelpers.buildIsolatedTestEnv);

    assert.equal(testRunnerHelpers.SERIAL_JS_TEST_FILES.has('tests/daily-fact-review.test.js'), true);
    assert.equal(testRunnerHelpers.SERIAL_JS_TEST_FILES.has('tests/primary-fact-local-entry.test.js'), true);
    assert.equal(testRunnerHelpers.SERIAL_JS_TEST_FILES.has('tests/impact.test.js'), true);
    assert.ok(testRunnerHelpers.SERIAL_JS_TEST_FILES.size >= 21);

    const absSerial = path.join(ROOT, 'tests', 'daily-fact-review.test.js');
    const split = testRunnerHelpers.splitJsTestFiles([
        'tests/doctor-disk-guard.test.js',
        './tests/primary-fact-local-entry.test.js',
        absSerial,
        'manual/tests/sample.test.js'
    ]);
    assert.deepEqual(split.parallel, ['tests/doctor-disk-guard.test.js', 'manual/tests/sample.test.js']);
    assert.deepEqual(split.serial, ['./tests/primary-fact-local-entry.test.js', absSerial]);

    const fakeRoot = path.join(os.tmpdir(), 'fake-project-root');
    const isolated = testRunnerHelpers.buildIsolatedTestEnv({
        PATH: '/usr/bin',
        PAPER_DIGEST_BLOG_BASE_PATH: '/leaked',
        PAPER_ANALYZER_MODEL: 'leaked-model',
        PD_LLM_USAGE_SHARD_BY_DATE: '1',
        PD_TEST_CONCURRENCY: '2'
    }, fakeRoot);
    assert.equal(isolated.PD_TEST_ISOLATE_ENV, '1');
    assert.equal(isolated.PD_TEST_ISOLATE_ENV_FILE, path.resolve(fakeRoot, '.env'));
    assert.equal(isolated.PAPER_DIGEST_BLOG_BASE_PATH, undefined);
    assert.equal(isolated.PD_LLM_USAGE_SHARD_BY_DATE, undefined);
    assert.equal(isolated.PAPER_ANALYZER_MODEL, 'muse-spark-1.3-contributor');
    assert.equal(isolated.PD_TEST_CONCURRENCY, '2');
});

test('scripts/run-js-tests.js 自动拆分串行桶、支持 --shard 与 PD_TEST_CONCURRENCY=1 且正确传递非零退出码', t => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-js-tests-'));
    t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    const files = [
        'tests/alpha.test.js',
        'tests/beta.test.js',
        'tests/daily-fact-review.test.js',
        'tests/primary-fact-local-entry.test.js'
    ];
    for (const rel of files) {
        fs.writeFileSync(path.join(repoDir, rel), "'use strict';\nrequire('node:test')('ok', () => {});\n");
    }

    // Parallel + serial bucket split
    const calls = [];
    const splitRun = runJsTestsCli.runJsTests({
        root: repoDir,
        argv: ['--concurrency', '4', 'tests/*.test.js'],
        env: { PATH: process.env.PATH },
        quiet: true,
        spawnSync: (cmd, args, opts) => {
            calls.push({ cmd, args, env: opts.env });
            return { status: 0, stdout: '', stderr: '' };
        }
    });
    assert.equal(splitRun.ok, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ['--test', '--test-concurrency=2', 'tests/alpha.test.js', 'tests/beta.test.js']);
    assert.deepEqual(calls[1].args, ['--test', '--test-concurrency=1', 'tests/daily-fact-review.test.js', 'tests/primary-fact-local-entry.test.js']);
    assert.equal(calls[0].env.PD_TEST_ISOLATE_ENV, '1');
    assert.equal(calls[0].env.PD_TEST_ISOLATE_ENV_FILE, path.resolve(repoDir, '.env'));

    // PD_TEST_CONCURRENCY=1 collapses into a single serial invocation
    const serialCalls = [];
    const serialOnly = runJsTestsCli.runJsTests({
        root: repoDir,
        argv: ['tests/*.test.js'],
        env: { PATH: process.env.PATH, PD_TEST_CONCURRENCY: '1' },
        quiet: true,
        spawnSync: (cmd, args) => {
            serialCalls.push({ cmd, args });
            return { status: 0, stdout: '', stderr: '' };
        }
    });
    assert.equal(serialOnly.ok, true);
    assert.equal(serialCalls.length, 1);
    assert.deepEqual(serialCalls[0].args, ['--test', '--test-concurrency=1', ...files]);

    // Sharding across 1/2 + 2/2 covers every file exactly once while keeping serial bucket isolated
    const shardedSeen = [];
    for (const shard of ['1/2', '2/2']) {
        const shardCalls = [];
        const res = runJsTestsCli.runJsTests({
            root: repoDir,
            argv: ['--concurrency', '4', `--shard=${shard}`, 'tests/*.test.js'],
            env: { PATH: process.env.PATH },
            quiet: true,
            spawnSync: (_cmd, args) => {
                shardCalls.push(args);
                return { status: 0, stdout: '', stderr: '' };
            }
        });
        assert.equal(res.ok, true);
        assert.equal(shardCalls.length, 2, `shard ${shard} should isolate its serial file from its parallel file`);
        assert.equal(shardCalls[1][1], '--test-concurrency=1');
        shardedSeen.push(...res.selectedFiles);
    }
    assert.deepEqual(shardedSeen.sort(), [...files].sort());

    // Non-zero exit code propagation from failing bucket (real subprocess)
    const failingRel = 'tests/failing.test.js';
    fs.writeFileSync(path.join(repoDir, failingRel), "'use strict';\nconst t = require('node:test');\nconst assert = require('node:assert/strict');\nt('boom', () => assert.equal(1, 2));\n");
    const envClean = { ...process.env };
    delete envClean.NODE_TEST_CONTEXT;
    const realFail = spawnSync(process.execPath, [
        path.join(ROOT, 'scripts', 'run-js-tests.js'),
        '--concurrency', '2',
        path.join(repoDir, 'tests', 'alpha.test.js'),
        path.join(repoDir, failingRel)
    ], { cwd: ROOT, env: envClean, encoding: 'utf8' });
    assert.notEqual(realFail.status, 0, 'failing test must propagate non-zero exit code');
});

test('scripts/run_python_tests.py 支持 --discover 并行隔离执行、失败上报、超时报告、符号链接拒绝、非法超时拒绝、去重与沙箱守卫', t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-py-tests-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(tmpDir, 'test_mod_a.py'), [
        'import os, sys, unittest',
        'sys.modules["leaked_marker"] = "from_a"',
        'class TestA(unittest.TestCase):',
        '    def test_ok_and_env(self):',
        '        self.assertEqual(os.environ.get("PD_TEST_ISOLATE_ENV"), "1")',
        '        self.assertTrue((os.environ.get("PD_TEST_ISOLATE_ENV_FILE") or "").endswith(".env"))',
        '        self.assertEqual(os.environ.get("VERIFY_PROJECT_DISABLE_FILE_LOGS"), "1")',
        ''
    ].join('\n'));
    fs.writeFileSync(path.join(tmpDir, 'test_mod_b.py'), [
        'import sys, unittest',
        'class TestB(unittest.TestCase):',
        '    def test_no_module_leak(self):',
        '        self.assertNotIn("leaked_marker", sys.modules)',
        ''
    ].join('\n'));

    const passRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, '--discover', tmpDir, 'test_*.py', '--workers', '2'], {
        cwd: ROOT,
        encoding: 'utf8'
    });
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.match(passRun.stderr, /2 modules, 2 tests.*OK/);

    // Target deduplication across --discover + overlapping explicit file path (runs 2 modules, not 3)
    const dedupeRun = spawnSync('bash', [
        PYTHON_RUNTIME, RUN_PY_TESTS,
        '--discover', tmpDir, 'test_*.py',
        '--workers', '2',
        path.join(tmpDir, 'test_mod_a.py')
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(dedupeRun.status, 0, dedupeRun.stderr);
    assert.match(dedupeRun.stderr, /2 modules, 2 tests.*OK/);

    // Symlink rejection BEFORE .resolve(): symlink directory, symlink file, and file inside symlink dir
    const symlinkDir = path.join(tmpDir, 'linked_dir');
    const symlinkFile = path.join(tmpDir, 'test_symlink.py');
    const subRealDir = path.join(tmpDir, 'real_sub');
    fs.mkdirSync(subRealDir);
    fs.writeFileSync(path.join(subRealDir, 'test_sub.py'), 'import unittest\nclass T(unittest.TestCase):\n    def test_x(self): pass\n');
    fs.symlinkSync(subRealDir, symlinkDir);
    fs.symlinkSync(path.join(tmpDir, 'test_mod_a.py'), symlinkFile);

    const symDirRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, '--discover', symlinkDir, 'test_*.py'], {
        cwd: ROOT, encoding: 'utf8'
    });
    assert.equal(symDirRun.status, 2, `expected exit 2 on symlink --discover dir, got ${symDirRun.status}: ${symDirRun.stderr}`);
    assert.match(symDirRun.stderr, /测试目录不存在或不是普通目录/);

    const symFileRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, symlinkFile], {
        cwd: ROOT, encoding: 'utf8'
    });
    assert.equal(symFileRun.status, 2, `expected exit 2 on symlink explicit file, got ${symFileRun.status}: ${symFileRun.stderr}`);
    assert.match(symFileRun.stderr, /测试文件不存在或不是普通文件/);

    const symParentRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, path.join(symlinkDir, 'test_sub.py')], {
        cwd: ROOT, encoding: 'utf8'
    });
    assert.equal(symParentRun.status, 2, `expected exit 2 on file under symlink parent, got ${symParentRun.status}: ${symParentRun.stderr}`);
    assert.match(symParentRun.stderr, /测试文件不存在或不是普通文件/);

    // NaN / inf / -inf timeout rejection for both --timeout and PD_PYTHON_TEST_TIMEOUT
    for (const badTimeout of ['nan', 'NaN', 'inf', '-inf', '0', '-5']) {
        const cliBad = spawnSync('bash', [
            PYTHON_RUNTIME, RUN_PY_TESTS, `--timeout=${badTimeout}`, path.join(tmpDir, 'test_mod_a.py')
        ], { cwd: ROOT, encoding: 'utf8' });
        assert.notEqual(cliBad.status, 0, `--timeout ${badTimeout} must fail`);
        assert.match(cliBad.stderr, /有限正数/);

        const envBad = spawnSync('bash', [
            PYTHON_RUNTIME, RUN_PY_TESTS, path.join(tmpDir, 'test_mod_a.py')
        ], {
            cwd: ROOT,
            env: { ...process.env, PD_PYTHON_TEST_TIMEOUT: badTimeout },
            encoding: 'utf8'
        });
        assert.equal(envBad.status, 2, `PD_PYTHON_TEST_TIMEOUT=${badTimeout} must fail with exit 2`);
        assert.match(envBad.stderr, /有限正数/);
    }

    // Serial fallback (--workers 1) also succeeds
    const serialRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, '--discover', tmpDir, 'test_*.py', '--workers', '1'], {
        cwd: ROOT,
        encoding: 'utf8'
    });
    assert.equal(serialRun.status, 0, serialRun.stderr);
    assert.match(serialRun.stderr, /workers=1.*OK/);

    // Empty discovery fails closed (exit 1)
    const emptyRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, '--discover', tmpDir, 'test_nonexistent_*.py'], {
        cwd: ROOT,
        encoding: 'utf8'
    });
    assert.equal(emptyRun.status, 1);
    assert.match(emptyRun.stderr, /未发现任何匹配/);

    // Failing module exits non-zero and prints module traceback (and cannot be masked by duplicate target)
    const failingFile = path.join(tmpDir, 'test_mod_fail.py');
    fs.writeFileSync(failingFile, [
        'import unittest',
        'class TestFail(unittest.TestCase):',
        '    def test_boom(self):',
        '        self.fail("expected-failure-marker")',
        ''
    ].join('\n'));
    const failRun = spawnSync('bash', [
        PYTHON_RUNTIME, RUN_PY_TESTS, '--workers', '2',
        '--discover', tmpDir, 'test_mod_fail.py',
        failingFile, path.join(tmpDir, 'test_mod_a.py')
    ], {
        cwd: ROOT,
        encoding: 'utf8'
    });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /2 modules/);
    assert.match(failRun.stderr, /expected-failure-marker/);
    assert.match(failRun.stderr, /1 failed.*FAILED/);

    // Timed-out module exits non-zero and logs timeout duration cleanly
    const hangFile = path.join(tmpDir, 'test_mod_timeout.py');
    fs.writeFileSync(hangFile, [
        'import time, unittest',
        'class TestTimeout(unittest.TestCase):',
        '    def test_sleep(self):',
        '        time.sleep(5)',
        ''
    ].join('\n'));
    const timeoutRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, '--workers', '1', '--timeout', '0.5', hangFile], {
        cwd: ROOT,
        encoding: 'utf8'
    });
    assert.equal(timeoutRun.status, 1);
    assert.match(timeoutRun.stderr, /timed out after 0\.5s/);

    // Sandbox guard rejects CODEX_SANDBOX
    const sandboxRun = spawnSync('bash', [PYTHON_RUNTIME, RUN_PY_TESTS, path.join(tmpDir, 'test_mod_a.py')], {
        cwd: ROOT,
        env: { ...process.env, CODEX_SANDBOX: 'seatbelt' },
        encoding: 'utf8'
    });
    assert.equal(sandboxRun.status, 1);
    assert.match(sandboxRun.stderr, /必须在沙箱外运行/);
});
