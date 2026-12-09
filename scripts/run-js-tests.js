#!/usr/bin/env node
'use strict';

// 受控并发的 JavaScript 单元测试执行器：自动将共享路径/高并发敏感测试拆入串行桶，
// 并为子测试进程注入隔离环境（PD_TEST_ISOLATE_ENV + PD_TEST_ISOLATE_ENV_FILE）。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { requireExternalRuntime } = require('./env-loader.js');
const {
    ROOT,
    SERIAL_JS_TEST_FILES,
    normalizeJsTestRelativePath,
    splitJsTestFiles,
    resolveJsTestConcurrency,
    buildIsolatedTestEnv
} = require('./lib/test-runner-helpers.js');

const USAGE = [
    '用法: node scripts/run-js-tests.js [--concurrency N] [--shard K/M] [--test-name-pattern PATTERN] [file-or-glob...]',
    '',
    '  --concurrency N / --test-concurrency=N  并发文件数（1..8，默认读取 PD_TEST_CONCURRENCY 或 4）',
    '  --shard K/M / --test-shard=K/M          确定性分片（1<=K<=M<=32），分片内仍自动隔离串行桶',
    '  --test-name-pattern PATTERN             透传给 node --test 的用例名过滤正则（可重复）',
    '  file-or-glob                            测试文件或 dir/*.test.js 模式；省略时默认 tests/*.test.js'
].join('\n');

function parseShardSpec(raw) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(raw || '').trim());
    if (!match) throw new Error(`无效分片格式: ${raw}（需要 K/M，如 1/4）`);
    const index = Number(match[1]);
    const total = Number(match[2]);
    if (index < 1 || index > total || total > 32) {
        throw new Error(`分片必须在 1/M 到 M/M 之间且 M<=32，实际: ${raw}`);
    }
    return { raw: `${index}/${total}`, index, total };
}

function parseArgs(argv = [], env = process.env) {
    const args = Array.isArray(argv) ? argv : [];
    let concurrencyRaw;
    let shard = null;
    const namePatterns = [];
    const targets = [];
    let help = false;

    for (let i = 0; i < args.length; i += 1) {
        const arg = String(args[i] ?? '');
        if (arg === '--help' || arg === '-h') {
            help = true;
        } else if (arg === '--concurrency' || arg === '--test-concurrency') {
            const val = args[++i];
            if (val === undefined) throw new Error(`${arg} 缺少数值参数`);
            concurrencyRaw = val;
        } else if (arg.startsWith('--concurrency=') || arg.startsWith('--test-concurrency=')) {
            concurrencyRaw = arg.slice(arg.indexOf('=') + 1);
        } else if (arg === '--shard' || arg === '--test-shard') {
            const val = args[++i];
            if (val === undefined) throw new Error(`${arg} 缺少分片参数`);
            shard = parseShardSpec(val);
        } else if (arg.startsWith('--shard=') || arg.startsWith('--test-shard=')) {
            shard = parseShardSpec(arg.slice(arg.indexOf('=') + 1));
        } else if (arg === '--test-name-pattern') {
            const val = args[++i];
            if (val === undefined) throw new Error('--test-name-pattern 缺少正则参数');
            namePatterns.push(val);
        } else if (arg.startsWith('--test-name-pattern=')) {
            namePatterns.push(arg.slice('--test-name-pattern='.length));
        } else if (arg.startsWith('-')) {
            throw new Error(`未知参数: ${arg}`);
        } else if (arg.trim()) {
            targets.push(arg);
        } else {
            throw new Error('测试目标不能为空');
        }
    }

    const concurrency = concurrencyRaw !== undefined
        ? resolveJsTestConcurrency({ concurrency: concurrencyRaw })
        : resolveJsTestConcurrency(env);

    return {
        help,
        concurrency,
        shard,
        namePatterns,
        targets: targets.length ? targets : ['tests/*.test.js']
    };
}

function expandTestTargets(targets, rootDir = ROOT) {
    const resolvedRoot = path.resolve(rootDir);
    const expanded = [];
    const seen = new Set();

    const pushUnique = rel => {
        const canonical = normalizeJsTestRelativePath(rel, resolvedRoot) || rel;
        if (!seen.has(canonical)) {
            seen.add(canonical);
            expanded.push(canonical);
        }
    };

    for (const target of targets) {
        const normalized = String(target).replace(/\\/g, '/');
        if (/^[\w./-]+\/\*\.test\.js$/.test(normalized)) {
            const dirPart = normalized.slice(0, -'/*.test.js'.length);
            if (dirPart.split('/').includes('..')) {
                throw new Error(`测试模式不允许包含 ..: ${target}`);
            }
            const absDir = path.resolve(resolvedRoot, dirPart);
            const entries = fs.readdirSync(absDir, { withFileTypes: true })
                .filter(entry => entry.name.endsWith('.test.js'))
                .sort((a, b) => a.name.localeCompare(b.name, 'en'));
            if (!entries.length || entries.some(entry => !entry.isFile() || entry.isSymbolicLink())) {
                throw new Error(`测试目录为空或包含不受支持的符号链接/非普通文件: ${dirPart}`);
            }
            for (const entry of entries) {
                pushUnique(`${dirPart}/${entry.name}`);
            }
        } else {
            const absPath = path.isAbsolute(normalized)
                ? normalized
                : path.resolve(resolvedRoot, normalized);
            let stat;
            try {
                stat = fs.lstatSync(absPath);
            } catch (error) {
                throw new Error(`测试文件不存在: ${target}`, { cause: error });
            }
            if (stat.isSymbolicLink() || !stat.isFile()) {
                throw new Error(`测试目标必须是普通文件（禁止符号链接）: ${target}`);
            }
            pushUnique(normalized);
        }
    }

    return expanded;
}

function selectShardFiles(files, shard) {
    if (!shard) return [...files];
    const selected = [];
    for (let i = 0; i < files.length; i += 1) {
        if ((i % shard.total) === (shard.index - 1)) {
            selected.push(files[i]);
        }
    }
    return selected;
}

function runJsTests(options = {}) {
    const rootDir = path.resolve(options.root || ROOT);
    const runner = options.spawnSync || spawnSync;
    const parsed = options.parsed || parseArgs(options.argv || [], options.env || process.env);
    const allFiles = expandTestTargets(parsed.targets, rootDir);
    const selectedFiles = selectShardFiles(allFiles, parsed.shard);

    if (!selectedFiles.length) {
        return {
            ok: true,
            exitCode: 0,
            concurrency: parsed.concurrency,
            shard: parsed.shard ? parsed.shard.raw : null,
            selectedFiles: [],
            parallel: [],
            serial: []
        };
    }

    const serialSet = options.serialSet instanceof Set ? options.serialSet : SERIAL_JS_TEST_FILES;
    const { parallel, serial } = splitJsTestFiles(selectedFiles, { serialSet, rootDir });
    const namePatternArgs = parsed.namePatterns.flatMap(pattern => [`--test-name-pattern=${pattern}`]);

    const childEnv = buildIsolatedTestEnv(options.env || process.env, rootDir, {
        VERIFY_PROJECT_DISABLE_FILE_LOGS: '1',
        ...(options.extraEnv || {})
    });
    delete childEnv.NODE_TEST_CONTEXT;

    const buckets = parsed.concurrency <= 1
        ? [{ label: 'serial-all', concurrency: 1, files: selectedFiles }]
        : [
            ...(parallel.length ? [{ label: 'parallel', concurrency: Math.min(parsed.concurrency, parallel.length), files: parallel }] : []),
            ...(serial.length ? [{ label: 'serial', concurrency: 1, files: serial }] : [])
        ];

    let exitCode = 0;
    for (const bucket of buckets) {
        const nodeArgs = ['--test', `--test-concurrency=${bucket.concurrency}`, ...namePatternArgs, ...bucket.files];
        const res = runner(process.execPath, nodeArgs, {
            cwd: rootDir,
            env: childEnv,
            stdio: options.quiet ? 'pipe' : 'inherit',
            encoding: 'utf8',
            shell: false
        });
        if (res.error || res.signal || res.status !== 0) {
            if (res.error || res.signal) {
                const detail = res.signal ? `signal=${res.signal}` : `error=${res.error?.message || res.error}`;
                console.error(`[run-js-tests] ${bucket.label} 桶异常终止 (${detail}, files=${bucket.files.length})`);
            }
            if (exitCode === 0) {
                exitCode = typeof res.status === 'number' && res.status !== 0 ? res.status : 1;
            }
        }
    }

    return {
        ok: exitCode === 0,
        exitCode,
        concurrency: parsed.concurrency,
        shard: parsed.shard ? parsed.shard.raw : null,
        selectedFiles,
        parallel,
        serial
    };
}

function main(argv = process.argv.slice(2), options = {}) {
    requireExternalRuntime('run-js-tests.js');
    let parsed;
    try {
        parsed = parseArgs(argv, options.env || process.env);
    } catch (error) {
        console.error(`[run-js-tests] ${error.message}\n${USAGE}`);
        return 2;
    }
    if (parsed.help) {
        console.log(USAGE);
        return 0;
    }
    try {
        const result = runJsTests({ ...options, parsed });
        return result.exitCode;
    } catch (error) {
        console.error(`[run-js-tests] ${error.message}`);
        return 1;
    }
}

if (require.main === module) {
    process.exitCode = main();
}

module.exports = {
    USAGE,
    parseShardSpec,
    parseArgs,
    expandTestTargets,
    selectShardFiles,
    runJsTests,
    main
};
