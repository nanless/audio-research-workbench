'use strict';

const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

// 这些测试直接引用工作区固定路径（data/current、真实论文锁或 llm-usage 快照）、
// 含紧凑耗时断言，或在并行负载下容易触发 60s+ 超时；统一归入串行桶执行以减少进程间争用。
const SERIAL_JS_TEST_FILES = new Set([
    'tests/cancelled-reader-audit-recovery.test.js',
    'tests/completed-analysis-eligibility.test.js',
    'tests/core-summary-bound-symbolic-source.test.js',
    'tests/core-summary-budget.test.js',
    'tests/core-summary-daily-20261029-real.test.js',
    'tests/core-summary-length-feedback.test.js',
    'tests/daily-fact-review.test.js',
    'tests/daily-reader-current-batch-parent.test.js',
    'tests/daily-reader-legacy-batch-root.test.js',
    'tests/daily-reader-operator-zero-record-completion.test.js',
    'tests/daily-reader-signed-fact-correction.test.js',
    'tests/daily-reader-signed-producer-compatibility.test.js',
    'tests/deep-analyzer.test.js',
    'tests/executive-abstract.test.js',
    'tests/fresh-rewrite-run.test.js',
    'tests/impact.test.js',
    'tests/primary-fact-local-entry.test.js',
    'tests/reader-concept-bridge-extra-fields.test.js',
    'tests/reader-decimal-magnitude.test.js',
    'tests/reader-deferred-official-image-tail.test.js',
    'tests/reader-fact-pre-request-recovery.test.js',
    'tests/reader-norm-symbol-display.test.js',
    'tests/reader-operator-author-preservation.test.js',
    'tests/reader-resource-daily-20261029-real.test.js',
    'tests/reader-source-quote-local-routing.test.js',
    'tests/reader-table-citation-evidence.test.js',
    'tests/reader-tag-parent-completion.test.js',
    'tests/stage-output-budget.test.js',
    'tests/text-recovery-empty-scan-input.test.js',
    'tests/r1-w1-core-bugfixes-and-cli.test.js',
    'tests/wave7-author-affiliation-regressions.test.js',
    'tests/wave8-scoring-opensource-regressions.test.js',
    'tests/wave3-analysis-reader-regressions.test.js'
]);

const DEFAULT_JS_TEST_CONCURRENCY = 4;
const MAX_JS_TEST_CONCURRENCY = 8;

const ISOLATED_TEST_PLACEHOLDER_ENV = Object.freeze({
    PAPER_ANALYZER_ENDPOINT: 'https://example.invalid/v1',
    PAPER_ANALYZER_API_KEY: 'test-placeholder-not-a-secret',
    PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
    PAPER_ANALYZER_SECONDARY_ENDPOINT: 'https://example.invalid/v1',
    PAPER_ANALYZER_SECONDARY_API_KEY: 'test-secondary-placeholder-not-a-secret',
    PAPER_ANALYZER_SECONDARY_MODEL: 'muse-spark-1.3-contributor'
});

const ISOLATED_TEST_STRIP_PREFIXES = Object.freeze([
    'PAPER_ANALYZER_',
    'PAPER_DIGEST_',
    'WECHAT_',
    'FEISHU_',
    'XIAOHONGSHU_'
]);

const ISOLATED_TEST_STRIP_KEYS = new Set([
    'PD_LLM_USAGE_SHARD_BY_DATE',
    'KIMI_API_KEY',
    'MIMO_API_KEY',
    'DEEPSEEK_API_KEY'
]);

function normalizeJsTestRelativePath(filePath, rootDir = ROOT) {
    const raw = String(filePath || '').trim().replace(/\\/g, '/');
    if (!raw) return '';
    if (path.isAbsolute(raw)) {
        const rel = path.relative(path.resolve(rootDir), raw).split(path.sep).join('/');
        if (rel && !rel.startsWith('../') && !path.isAbsolute(rel)) {
            return rel.replace(/^\.\//, '');
        }
        return raw;
    }
    return raw.replace(/^\.\//, '');
}

function splitJsTestFiles(files, options = {}) {
    const serialSet = options.serialSet instanceof Set ? options.serialSet : SERIAL_JS_TEST_FILES;
    const rootDir = options.rootDir || ROOT;
    const parallel = [];
    const serial = [];
    for (const file of files || []) {
        const key = normalizeJsTestRelativePath(file, rootDir);
        if (serialSet.has(key)) serial.push(file);
        else parallel.push(file);
    }
    return { parallel, serial };
}

function resolveJsTestConcurrency(env = process.env) {
    const source = env && typeof env === 'object' ? env : {};
    const hasExplicitOption = source.concurrency !== undefined || source.testConcurrency !== undefined;
    const raw = hasExplicitOption
        ? (source.concurrency !== undefined ? source.concurrency : source.testConcurrency)
        : source.PD_TEST_CONCURRENCY;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_JS_TEST_CONCURRENCY) {
            return parsed;
        }
        throw new Error(`PD_TEST_CONCURRENCY 必须是 1..${MAX_JS_TEST_CONCURRENCY} 的整数，实际: ${raw}`);
    }
    return DEFAULT_JS_TEST_CONCURRENCY;
}

function buildIsolatedTestEnv(baseEnv = process.env, rootDir = ROOT, overrides = {}) {
    let resolvedRoot = ROOT;
    let extraOverrides = overrides;
    if (rootDir && typeof rootDir === 'object') {
        extraOverrides = rootDir;
    } else if (typeof rootDir === 'string' && rootDir.trim()) {
        resolvedRoot = path.resolve(rootDir);
    }
    const env = { ...(baseEnv || {}) };
    for (const key of Object.keys(env)) {
        if (ISOLATED_TEST_STRIP_KEYS.has(key)
            || ISOLATED_TEST_STRIP_PREFIXES.some(prefix => key.startsWith(prefix))) {
            delete env[key];
        }
    }
    const safeOverrides = extraOverrides && typeof extraOverrides === 'object' ? extraOverrides : {};
    const isolateValue = Object.prototype.hasOwnProperty.call(safeOverrides, 'PD_TEST_ISOLATE_ENV')
        ? safeOverrides.PD_TEST_ISOLATE_ENV
        : (env.PD_TEST_ISOLATE_ENV || '1');
    const isolateEnvFile = Object.prototype.hasOwnProperty.call(safeOverrides, 'PD_TEST_ISOLATE_ENV_FILE')
        ? safeOverrides.PD_TEST_ISOLATE_ENV_FILE
        : path.resolve(resolvedRoot, '.env');
    return {
        ...env,
        ...(isolateValue === '1'
            ? {
                ...ISOLATED_TEST_PLACEHOLDER_ENV,
                PD_TEST_ISOLATE_ENV_FILE: isolateEnvFile
            }
            : {}),
        ...safeOverrides,
        PD_TEST_ISOLATE_ENV: isolateValue
    };
}

module.exports = {
    ROOT,
    SERIAL_JS_TEST_FILES,
    DEFAULT_JS_TEST_CONCURRENCY,
    MAX_JS_TEST_CONCURRENCY,
    ISOLATED_TEST_PLACEHOLDER_ENV,
    normalizeJsTestRelativePath,
    splitJsTestFiles,
    resolveJsTestConcurrency,
    buildIsolatedTestEnv
};
