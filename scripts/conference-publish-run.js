#!/usr/bin/env node
'use strict';

// 标准化幂等会议发布状态机编排器（替代 17 个 eccv/emnlp-publish-*.sh 临时脚本）。
//
// 只读检查目标会议的 state.json、generation.json、review.json、push-commit.json、
// publish.json 及其全部自校验 SHA，准确推导剩余官方 publish-conference.py 步骤
// （generate → review → push → status）：
//   - 默认 --dry-run 只输出状态诊断与精确执行计划，不运行任何写操作；
//   - 显式 --apply 按顺序调用官方 publish-conference.py 执行剩余步骤，绝不绕过锁、
//     凭证或审查门禁；支持 --concurrency、--no-wait-deploy，并仅向进程内 JS 调用方暴露
//     deps.stepRunner 依赖注入钩子（CLI 不接受外部代码加载参数）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { inspectFileLockState } = require('./analysis-engine.js');
const { requireExternalRuntime } = require('./env-loader.js');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_RUNTIME_ROOT = path.join(ROOT, 'data', 'runtime');
const SHA_RE = /^[a-f0-9]{64}$/;
const OID_RE = /^[a-f0-9]{40}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CONFERENCE_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const MAX_JSON_BYTES = 64 * 1024 * 1024;

const USAGE = [
    'conference-publish-run — 幂等状态机式会议发布编排器（默认 --dry-run）',
    '',
    '用法：',
    '  npm run conference:publish:run -- \\',
    '    --conference <CONFERENCE_ID> --process-id <PROCESS_UUID> \\',
    '    [--figure-crop-manifest <ABS_PATH> --figure-crop-base-sha <SHA256>] \\',
    '    [--source-audit-manifest <ABS_PATH>] [--concurrency 1..32] [--no-wait-deploy] \\',
    '    [--runtime-root <ABS_PATH>] [--dry-run | --apply] [--json]',
    '',
    '说明：',
    '  - 自动检查 state.json / generation.json / review.json / push-commit.json / publish.json；',
    '  - 严格校验每份已有凭证的自校验 SHA 与逐页 SHA/Hugo 页面集合，任何篡改立即阻断；',
    '  - 传入 --source-audit-manifest 时强制核验清单并执行 review，绝不跳过来源审查；',
    '  - --concurrency 只控制 review 页面并发，省略时由 Python 从项目配置读取，默认 5；',
    '  - --no-wait-deploy 只跳过 push 的 Pages 轮询，仍检查线上网址，未通过须续验；',
    '  - 默认 --dry-run 打印精确待执行步骤计划；显式 --apply 依次执行剩余官方 publish-conference.py 阶段。'
].join('\n');

function fail(message) {
    throw Object.assign(new Error(`会议发布编排被拒：${message}`), {
        code: 'CONFERENCE_PUBLISH_RUN_REJECTED'
    });
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}

function stableHash(value) {
    return sha256(Buffer.from(JSON.stringify(canonical(value)), 'utf8'));
}

function shellQuote(value) {
    const str = String(value);
    if (/^[A-Za-z0-9_./:=+-]+$/.test(str)) return str;
    return `'${str.replace(/'/g, "'\\''")}'`;
}

function assertProcessStopped(processDir) {
    const operationBase = path.join(processDir, '.operation');
    const lockPath = `${operationBase}.lock`;
    let lockStat = null;
    try {
        lockStat = fs.lstatSync(lockPath);
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (lockStat) {
        fail(`会议进程存在活动操作锁，请先等待释放后再发布：${lockPath}`);
    }
    const inspected = inspectFileLockState(operationBase);
    if (inspected?.exists) {
        fail(`会议进程操作锁尚未释放：${lockPath}`);
    }
}

function readRegularJsonIfExists(filename, label, limit = MAX_JSON_BYTES) {
    let named;
    try { named = fs.lstatSync(filename); } catch (error) {
        if (error?.code === 'ENOENT') return null;
        fail(`${label} 无法读取：${filename}`);
    }
    if (named.isSymbolicLink() || !named.isFile() || named.nlink !== 1) {
        fail(`${label} 必须是单链接普通文件（非符号链接）：${filename}`);
    }
    if (named.size < 2 || named.size > limit) fail(`${label} 大小不合法：${filename}`);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let bytes;
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== named.size
            || opened.ino !== named.ino || opened.dev !== named.dev) {
            fail(`${label} 在打开期间发生变化：${filename}`);
        }
        bytes = fs.readFileSync(fd);
        if (bytes.length !== opened.size) fail(`${label} 在读取期间发生变化：${filename}`);
    } finally {
        fs.closeSync(fd);
    }
    let value;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        fail(`${label} 不是合法 UTF-8 JSON：${filename}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${label} 必须是 JSON 对象：${filename}`);
    }
    return { filename, bytes, sha256: sha256(bytes), value };
}

function assertSelfHash(record, field, label) {
    const declared = record?.[field];
    if (!SHA_RE.test(declared || '')) fail(`${label} 缺少合法的 ${field}`);
    const body = structuredClone(record);
    delete body[field];
    if (stableHash(body) !== declared) fail(`${label} 的 ${field} 自校验失败`);
}

function parseArgs(argv = []) {
    if (!Array.isArray(argv)) fail('argv 必须是数组');
    if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
    const values = new Map();
    const flags = new Set();
    const booleanFlags = new Set(['--dry-run', '--apply', '--json', '--no-wait-deploy', '--help', '-h']);
    const valueFlags = new Set([
        '--conference', '--conference-id', '--process-id', '--process',
        '--figure-crop-manifest', '--figure-crop-base-sha',
        '--source-audit-manifest', '--concurrency', '--runtime-root'
    ]);

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (booleanFlags.has(arg)) {
            if (arg === '--help' || arg === '-h') return { help: true };
            if (flags.has(arg)) fail(`参数重复：${arg}`);
            flags.add(arg);
            continue;
        }
        if (valueFlags.has(arg)) {
            const val = argv[i + 1];
            if (val === undefined || val.startsWith('--')) fail(`参数 ${arg} 缺少取值`);
            if (values.has(arg)) fail(`参数重复：${arg}`);
            values.set(arg, val);
            i += 1;
            continue;
        }
        fail(`未知参数：${arg}\n\n${USAGE}`);
    }

    if (flags.has('--dry-run') && flags.has('--apply')) fail('--dry-run 与 --apply 不能同时指定');

    const conferenceId = values.get('--conference') || values.get('--conference-id');
    if (values.has('--conference') && values.has('--conference-id')
        && values.get('--conference') !== values.get('--conference-id')) {
        fail('--conference 与 --conference-id 不一致');
    }
    if (!CONFERENCE_RE.test(conferenceId || '')) fail('--conference 必须是合法会议标识');

    const processId = values.get('--process-id') || values.get('--process');
    if (values.has('--process-id') && values.has('--process')
        && values.get('--process-id') !== values.get('--process')) {
        fail('--process-id 与 --process 不一致');
    }
    if (!UUID_RE.test(processId || '')) fail('--process-id 必须是合法的 UUID v4');

    const figureCropManifest = values.get('--figure-crop-manifest') || null;
    const figureCropBaseSha = values.get('--figure-crop-base-sha') || null;
    if (Boolean(figureCropManifest) !== Boolean(figureCropBaseSha)) {
        fail('--figure-crop-manifest 与 --figure-crop-base-sha 必须成对提供');
    }
    if (figureCropManifest && (!path.isAbsolute(figureCropManifest) || figureCropManifest.includes('\0'))) {
        fail('--figure-crop-manifest 必须是绝对路径');
    }
    if (figureCropBaseSha && !SHA_RE.test(figureCropBaseSha)) {
        fail('--figure-crop-base-sha 必须是 64 位小写 SHA-256');
    }

    const sourceAuditManifest = values.get('--source-audit-manifest') || null;
    if (sourceAuditManifest && (!path.isAbsolute(sourceAuditManifest) || sourceAuditManifest.includes('\0'))) {
        fail('--source-audit-manifest 必须是绝对路径');
    }

    let concurrency = null;
    if (values.has('--concurrency')) {
        const raw = values.get('--concurrency');
        if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 32) {
            fail('--concurrency 必须是 1–32 的整数');
        }
        concurrency = Number(raw);
    }

    const runtimeRoot = values.get('--runtime-root') || DEFAULT_RUNTIME_ROOT;
    if (!path.isAbsolute(runtimeRoot) || runtimeRoot.includes('\0')) {
        fail('--runtime-root 必须是绝对路径');
    }

    return {
        conferenceId,
        processId,
        figureCropManifest,
        figureCropBaseSha,
        sourceAuditManifest,
        concurrency,
        noWaitDeploy: flags.has('--no-wait-deploy'),
        runtimeRoot,
        apply: flags.has('--apply'),
        json: flags.has('--json')
    };
}

function inspectPublicationState(options) {
    const processDir = path.join(options.runtimeRoot, 'conference-processes', options.processId);
    const pubDir = path.join(options.runtimeRoot, 'conference-publications', options.conferenceId, options.processId);

    const stateLoaded = readRegularJsonIfExists(path.join(processDir, 'state.json'), '会议进程 state.json');
    if (!stateLoaded) fail(`会议进程 state.json 不存在：${path.join(processDir, 'state.json')}`);
    const state = stateLoaded.value;
    assertSelfHash(state, 'stateSha256', 'state.json');
    if (state.processId !== options.processId || state.authority?.conferenceId !== options.conferenceId) {
        fail('state.json 与指定的 conferenceId / processId 不一致');
    }
    const items = Object.values(state.items || {});
    if (state.status !== 'complete' || !items.length || !items.every(item => item?.status === 'complete')
        || !SHA_RE.test(state.completionReceiptSha256 || '')) {
        fail(`会议进程尚未完成（status=${state.status}），须先完成 conference:process 后再发布`);
    }

    let sourceAuditLoaded = null;
    if (options.sourceAuditManifest) {
        sourceAuditLoaded = readRegularJsonIfExists(options.sourceAuditManifest, '独立来源审查清单', 65536);
        if (!sourceAuditLoaded) {
            fail(`--source-audit-manifest 不存在：${options.sourceAuditManifest}`);
        }
        const auditVal = sourceAuditLoaded.value;
        if (auditVal.conferenceId !== options.conferenceId || auditVal.processId !== options.processId) {
            fail('--source-audit-manifest 的 conferenceId 或 processId 与当前发布任务不一致');
        }
    }

    const generationLoaded = readRegularJsonIfExists(path.join(pubDir, 'generation.json'), 'generation.json');
    const reviewLoaded = readRegularJsonIfExists(path.join(pubDir, 'review.json'), 'review.json');
    const pushCommitLoaded = readRegularJsonIfExists(path.join(pubDir, 'push-commit.json'), 'push-commit.json');
    const publishLoaded = readRegularJsonIfExists(path.join(pubDir, 'publish.json'), 'publish.json');

    let generationCurrent = false;
    let generationSha256 = null;
    const expectedShaByPath = new Map();
    let expectedPagePaths = [];
    if (generationLoaded) {
        const gen = generationLoaded.value;
        assertSelfHash(gen, 'generationSha256', 'generation.json');
        if (gen.conferenceId !== options.conferenceId || gen.processId !== options.processId) {
            fail('generation.json 身份与参数不一致');
        }
        generationSha256 = gen.generationSha256;
        for (const f of gen.files || []) {
            if (f && ['paper', 'aggregate'].includes(f.kind) && typeof f.path === 'string') {
                if (!SHA_RE.test(f.sourceSha256 || '')) fail(`generation.json 页面缺少合法 sourceSha256：${f.path}`);
                expectedShaByPath.set(f.path, f.sourceSha256);
            }
        }
        expectedPagePaths = [...expectedShaByPath.keys()].sort();
        const matchesCompletion = gen.completionReceiptSha256 === state.completionReceiptSha256;
        const figureViewRequestedForNewBase = Boolean(
            options.figureCropManifest
            && gen.figurePublicationView?.baseGenerationSha256 !== options.figureCropBaseSha
        );
        generationCurrent = matchesCompletion && !figureViewRequestedForNewBase;
        if (sourceAuditLoaded && generationCurrent
            && sourceAuditLoaded.value.generationSha256 !== generationSha256) {
            fail('--source-audit-manifest 的 generationSha256 与当前 generation.json 不一致');
        }
    }

    let reviewCurrent = false;
    let reviewSha256 = null;
    if (reviewLoaded) {
        const rev = reviewLoaded.value;
        assertSelfHash(rev, 'reviewSha256', 'review.json');
        if (rev.conferenceId !== options.conferenceId || rev.processId !== options.processId) {
            fail('review.json 身份与参数不一致');
        }
        reviewSha256 = rev.reviewSha256;
        if (generationCurrent && rev.generationSha256 === generationSha256) {
            const pages = Array.isArray(rev.contentReview?.pages) ? rev.contentReview.pages : [];
            const reviewedPaths = pages.map(p => p.path).sort();
            const allContentPassed = pages.length === expectedPagePaths.length
                && JSON.stringify(reviewedPaths) === JSON.stringify(expectedPagePaths)
                && pages.every(p => p?.passed === true && p?.sha256 === expectedShaByPath.get(p.path));

            const hugoPages = Array.isArray(rev.hugo?.pages) ? rev.hugo.pages : null;
            const hugoPagesValid = Array.isArray(hugoPages)
                && hugoPages.length === expectedPagePaths.length
                && JSON.stringify(hugoPages.map(p => p?.path).sort()) === JSON.stringify(expectedPagePaths)
                && hugoPages.every(p => p?.sourceSha256 === expectedShaByPath.get(p.path));

            const auditSatisfied = !sourceAuditLoaded
                || rev.sourceAuditManifestSha256 === sourceAuditLoaded.sha256
                || rev.sourceAudit?.manifestFileSha256 === sourceAuditLoaded.sha256;

            reviewCurrent = rev.hugo?.status === 'passed'
                && hugoPagesValid
                && rev.contentReview?.status === 'passed'
                && allContentPassed
                && auditSatisfied;
        }
    }

    let pushCommitValid = false;
    let pushCommitOid = null;
    if (pushCommitLoaded) {
        const pushed = pushCommitLoaded.value;
        assertSelfHash(pushed, 'pushCommitSha256', 'push-commit.json');
        if (pushed.conferenceId !== options.conferenceId || pushed.processId !== options.processId) {
            fail('push-commit.json 身份与参数不一致');
        }
        if (!OID_RE.test(pushed.publicationCommit || '')
            || pushed.remoteVerifiedOid !== pushed.publicationCommit) {
            fail('push-commit.json 缺少有效的远端提交 OID');
        }
        pushCommitOid = pushed.publicationCommit;
        pushCommitValid = generationCurrent && reviewCurrent
            && pushed.generationSha256 === generationSha256
            && pushed.reviewSha256 === reviewSha256;
    }

    let alreadyPublished = false;
    let publishCommit = null;
    if (publishLoaded) {
        const pub = publishLoaded.value;
        assertSelfHash(pub, 'publishSha256', 'publish.json');
        if (pub.conferenceId !== options.conferenceId || pub.processId !== options.processId) {
            fail('publish.json 身份与参数不一致');
        }
        if (!OID_RE.test(pub.publicationCommit || '')
            || pub.remoteVerifiedOid !== pub.publicationCommit) {
            fail('publish.json 远端 OID 未闭环');
        }
        if (pub.urlAcceptance?.status !== 'passed') {
            fail('publish.json urlAcceptance 状态不是 passed');
        }
        if (generationSha256 && pub.generationSha256 !== generationSha256) {
            fail('publish.json generationSha256 与当前 generation.json 不一致');
        }
        if (sourceAuditLoaded) {
            fail('已发布会议不允许再附加 --source-audit-manifest');
        }
        alreadyPublished = true;
        publishCommit = pub.publicationCommit;
    }

    let remainingSteps;
    let phase;
    if (alreadyPublished) {
        remainingSteps = ['status'];
        phase = 'published';
    } else if (!generationCurrent) {
        remainingSteps = ['generate', 'review', 'push', 'status'];
        phase = generationLoaded ? 'generation_stale' : 'not_generated';
    } else if (!reviewCurrent) {
        remainingSteps = ['review', 'push', 'status'];
        phase = sourceAuditLoaded
            ? 'source_audit_review_required'
            : (reviewLoaded ? 'review_incomplete_or_stale' : 'generated_unreviewed');
    } else if (pushCommitValid) {
        remainingSteps = ['push', 'status'];
        phase = 'pushed_pending_acceptance';
    } else {
        remainingSteps = ['push', 'status'];
        phase = 'reviewed_ready_to_push';
    }

    return {
        phase,
        alreadyPublished,
        processDir,
        state: {
            status: state.status,
            paperCount: items.length,
            completionReceiptSha256: state.completionReceiptSha256
        },
        generation: {
            exists: Boolean(generationLoaded),
            current: generationCurrent,
            generationSha256
        },
        review: {
            exists: Boolean(reviewLoaded),
            current: reviewCurrent,
            reviewSha256
        },
        sourceAudit: sourceAuditLoaded ? {
            manifestPath: options.sourceAuditManifest,
            manifestFileSha256: sourceAuditLoaded.sha256
        } : null,
        pushCommit: {
            exists: Boolean(pushCommitLoaded),
            valid: pushCommitValid,
            publicationCommit: pushCommitOid
        },
        publish: {
            exists: Boolean(publishLoaded),
            complete: alreadyPublished,
            publicationCommit: publishCommit
        },
        remainingSteps
    };
}

function buildStepPlan(options, remainingSteps) {
    const scopeArgs = ['--conference-id', options.conferenceId, '--process-id', options.processId];
    return remainingSteps.map(step => {
        const extra = [];
        const envOverrides = { AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE: '1' };
        if (step === 'generate' && options.figureCropManifest) {
            extra.push('--figure-crop-manifest', options.figureCropManifest,
                '--figure-crop-base-sha', options.figureCropBaseSha);
        }
        if (step === 'review') {
            if (options.sourceAuditManifest) {
                extra.push('--source-audit-manifest', options.sourceAuditManifest);
            }
            if (options.concurrency !== null) {
                extra.push('--concurrency', String(options.concurrency));
            }
        }
        if (step === 'push' && options.noWaitDeploy) {
            extra.push('--no-wait-deploy');
        }
        const scriptArgs = ['scripts/python-runtime.sh', 'scripts/publish-conference.py', step, ...scopeArgs, ...extra];
        const renderedArgs = [...scopeArgs, ...extra].map(shellQuote).join(' ');
        return {
            step,
            command: 'bash',
            args: scriptArgs,
            npmEquivalent: `npm run conference:publish:${step} -- ${renderedArgs}`,
            envOverrides
        };
    });
}

function defaultStepRunner(stepSpec) {
    const result = spawnSync(stepSpec.command, stepSpec.args, {
        cwd: ROOT,
        env: { ...process.env, ...stepSpec.envOverrides },
        encoding: 'utf8',
        stdio: 'pipe'
    });
    return {
        status: typeof result.status === 'number' ? result.status : 1,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        error: result.error ? result.error.message : null
    };
}

function runConferencePublish(options, deps = {}) {
    const hasInjectedRunner = typeof deps.stepRunner === 'function';
    if (options.apply && !hasInjectedRunner
        && path.resolve(options.runtimeRoot) !== path.resolve(DEFAULT_RUNTIME_ROOT)) {
        fail(`--apply 模式下 --runtime-root 必须为默认生产目录（${DEFAULT_RUNTIME_ROOT}），避免与 publish-conference.py 分裂`);
    }

    const stateSummary = inspectPublicationState(options);
    const plan = buildStepPlan(options, stateSummary.remainingSteps);

    if (!options.apply) {
        return {
            applied: false,
            dryRun: true,
            status: 'planned',
            conferenceId: options.conferenceId,
            processId: options.processId,
            phase: stateSummary.phase,
            stateSummary,
            remainingSteps: stateSummary.remainingSteps,
            plan,
            executed: []
        };
    }

    assertProcessStopped(stateSummary.processDir);

    const runner = hasInjectedRunner ? deps.stepRunner : defaultStepRunner;
    const executed = [];
    for (const stepSpec of plan) {
        const outcome = runner(stepSpec, {
            conferenceId: options.conferenceId,
            processId: options.processId,
            runtimeRoot: options.runtimeRoot
        });
        const exitCode = Number.isInteger(outcome?.status) ? outcome.status : (outcome?.ok ? 0 : 1);
        executed.push({
            step: stepSpec.step,
            status: exitCode,
            ok: exitCode === 0,
            stdout: typeof outcome?.stdout === 'string' ? outcome.stdout.trim() : '',
            stderr: typeof outcome?.stderr === 'string' ? outcome.stderr.trim() : ''
        });
        if (exitCode !== 0) {
            const error = Object.assign(
                new Error(`会议发布步骤 ${stepSpec.step} 执行失败（退出码 ${exitCode}）：${outcome?.stderr || outcome?.error || ''}`.trim()),
                { code: 'CONFERENCE_PUBLISH_STEP_FAILED', exitCode, step: stepSpec.step, executed }
            );
            throw error;
        }
    }

    return {
        applied: true,
        dryRun: false,
        status: 'completed',
        conferenceId: options.conferenceId,
        processId: options.processId,
        phase: stateSummary.phase,
        stateSummary,
        remainingSteps: stateSummary.remainingSteps,
        plan,
        executed
    };
}

function formatSummary(result) {
    const mode = result.applied ? '已执行' : '只读计划（--dry-run）';
    const lines = [
        `[conference-publish-run] ${mode} | conference=${result.conferenceId} | process=${result.processId}`,
        `  当前阶段=${result.phase} | 待执行步骤=${result.remainingSteps.join(' → ')}`,
        ...result.plan.map((item, idx) => `  ${idx + 1}. [${item.step}] ${item.npmEquivalent}`)
    ];
    if (result.executed.length) {
        lines.push(`  已完成执行=${result.executed.map(e => `${e.step}(exit=${e.status})`).join(', ')}`);
    }
    return lines.join('\n');
}

function main(argv = process.argv.slice(2), deps = {}) {
    requireExternalRuntime(path.basename(__filename));
    const options = parseArgs(argv);
    if (options.help) {
        process.stdout.write(`${USAGE}\n`);
        return { help: true };
    }
    const result = runConferencePublish(options, deps);
    if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
        process.stdout.write(`${formatSummary(result)}\n`);
    }
    return result;
}

module.exports = {
    USAGE,
    DEFAULT_RUNTIME_ROOT,
    parseArgs,
    shellQuote,
    inspectPublicationState,
    buildStepPlan,
    runConferencePublish,
    formatSummary,
    main
};

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`[conference-publish-run] ${error.message}`);
        process.exitCode = Number.isInteger(error.exitCode) ? error.exitCode : 1;
    }
}
