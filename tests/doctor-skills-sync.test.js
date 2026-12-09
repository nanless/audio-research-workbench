'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const doctor = require('../scripts/doctor.js');

const GIB = 1024 ** 3;

function createTempSkillsFixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-skills-sync-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const projectRoot = path.join(root, 'repo');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(path.join(projectRoot, 'skills', 'clear-technical-writing'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'skills', 'stateful-workflow-maintenance'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'skills', 'clear-technical-writing', 'SKILL.md'), '# writing v1\n', 'utf8');
    fs.writeFileSync(path.join(projectRoot, 'skills', 'stateful-workflow-maintenance', 'SKILL.md'), '# workflow v1\n', 'utf8');
    fs.mkdirSync(homeDir, { recursive: true });
    return { root, projectRoot, homeDir };
}

function healthyDeps(overrides = {}) {
    return {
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
        measureDiskSpace: () => ({
            ok: true,
            path: '/fake/project',
            totalBytes: 1000 * GIB,
            availableBytes: 500 * GIB,
            availablePercent: 50
        }),
        measurePapersLedger: () => ({ exists: false, bytes: 0, warnBytes: 30 * 1024 * 1024, exceedsWarn: false }),
        inspectBlog: () => ({
            repoPath: '/Users/tester/blog',
            exists: true,
            postsExists: true,
            isGitRepo: true,
            git: { status: 0, stdout: '', stderr: '', error: null, timedOut: false }
        }),
        readAccountPool: () => ({ exists: false, valid: true }),
        probeNetwork: () => { throw new Error('offline 模式不应联网'); },
        ...overrides
    };
}

test('measureSkillsSync: 无本机镜像目录时安静跳过，evaluateSkillsSync 返回 ok', t => {
    const { projectRoot, homeDir } = createTempSkillsFixture(t);
    const info = doctor.measureSkillsSync(projectRoot, { homeDirectory: homeDir });
    assert.equal(info.repoSkillsExist, true);
    assert.deepEqual(info.skills, ['clear-technical-writing', 'stateful-workflow-maintenance']);
    assert.deepEqual(info.mirrorsChecked, []);
    assert.deepEqual(info.drifted, []);

    const check = doctor.evaluateSkillsSync(info);
    assert.equal(check.ok, 'ok');
    assert.equal(check.label, '技能副本同步');
    assert.equal(check.hint, null);
});

test('measureSkillsSync: 本机 ~/.codex/skills 与仓库内容一致时返回 ok 且不新增体检行', async t => {
    const { projectRoot, homeDir } = createTempSkillsFixture(t);
    const codexMirror = path.join(homeDir, '.codex', 'skills');
    fs.mkdirSync(path.join(codexMirror, 'clear-technical-writing'), { recursive: true });
    fs.mkdirSync(path.join(codexMirror, 'stateful-workflow-maintenance'), { recursive: true });
    fs.writeFileSync(path.join(codexMirror, 'clear-technical-writing', 'SKILL.md'), '# writing v1\n', 'utf8');
    fs.writeFileSync(path.join(codexMirror, 'stateful-workflow-maintenance', 'SKILL.md'), '# workflow v1\n', 'utf8');

    const info = doctor.measureSkillsSync(projectRoot, { homeDirectory: homeDir });
    assert.deepEqual(info.mirrorsChecked, ['~/.codex/skills']);
    assert.equal(info.inSyncCount, 2);
    assert.deepEqual(info.drifted, []);
    assert.equal(doctor.evaluateSkillsSync(info).ok, 'ok');

    const run = await doctor.runDoctor({
        parsed: doctor.parseArgs(['--offline']),
        projectRoot,
        deps: healthyDeps({ measureSkillsSync: () => info })
    });
    assert.equal(run.exitCode, 0);
    assert.equal(run.checks.length, 16, '健康且无漂移时保持 16 项体检行');
    assert.equal(run.checks.find(c => c.label === '技能副本同步'), undefined);
});

test('measureSkillsSync: 内容漂移、缺 SKILL.md 或符号链接触发 advisory warn，不改退出码且掩码路径', async t => {
    const { projectRoot, homeDir } = createTempSkillsFixture(t);
    const codexMirror = path.join(homeDir, '.codex', 'skills');
    const agyMirror = path.join(homeDir, '.gemini', 'antigravity', 'skills');

    // ~/.codex/skills: one drifted, one missing SKILL.md
    fs.mkdirSync(path.join(codexMirror, 'clear-technical-writing'), { recursive: true });
    fs.writeFileSync(path.join(codexMirror, 'clear-technical-writing', 'SKILL.md'), '# writing OLD\n', 'utf8');
    fs.mkdirSync(path.join(codexMirror, 'stateful-workflow-maintenance'), { recursive: true });

    // ~/.gemini/antigravity/skills: one symlinked SKILL.md
    fs.mkdirSync(path.join(agyMirror, 'clear-technical-writing'), { recursive: true });
    fs.symlinkSync(
        path.join(projectRoot, 'skills', 'clear-technical-writing', 'SKILL.md'),
        path.join(agyMirror, 'clear-technical-writing', 'SKILL.md')
    );

    const info = doctor.measureSkillsSync(projectRoot, { homeDirectory: homeDir });
    assert.deepEqual(info.mirrorsChecked, ['~/.codex/skills', '~/.gemini/antigravity/skills']);
    assert.equal(info.drifted.length, 3);
    assert.deepEqual(info.drifted.map(item => item.reason), ['content_drift', 'missing_skill_md', 'symlink']);

    const check = doctor.evaluateSkillsSync(info);
    assert.equal(check.ok, 'warn');
    assert.equal(check.label, '技能副本同步');
    assert.match(check.detail, /clear-technical-writing/);
    assert.match(check.detail, /stateful-workflow-maintenance/);
    assert.match(check.detail, /~\/\.codex\/skills/);
    assert.ok(!check.detail.includes(homeDir), '输出必须用 ~ 掩码主目录路径');
    assert.match(check.hint, /rsync -a --delete/);

    const run = await doctor.runDoctor({
        parsed: doctor.parseArgs(['--offline']),
        projectRoot,
        deps: healthyDeps({ measureSkillsSync: () => info })
    });
    assert.equal(run.exitCode, 0, '技能副本漂移是 advisory warn，不应导致退出码 1');
    assert.equal(run.checks.length, 17);
    const row = run.checks.find(c => c.label === '技能副本同步');
    assert.equal(row.ok, 'warn');
});

test('measureSkillsSync: 纯只读不修改原文件权限与修改时间', t => {
    const { projectRoot, homeDir } = createTempSkillsFixture(t);
    const codexMirror = path.join(homeDir, '.codex', 'skills');
    const targetFile = path.join(codexMirror, 'clear-technical-writing', 'SKILL.md');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, '# drifted\n', { mode: 0o644 });
    fs.chmodSync(targetFile, 0o644);
    const before = fs.statSync(targetFile);

    doctor.measureSkillsSync(projectRoot, { homeDirectory: homeDir });

    const after = fs.statSync(targetFile);
    assert.equal(after.mode & 0o777, 0o644);
    assert.equal(after.mtimeMs, before.mtimeMs);
});
