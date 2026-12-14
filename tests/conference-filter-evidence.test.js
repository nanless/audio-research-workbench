'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const discovery = require('../scripts/lib/conference-discovery.js');
const api = require('../scripts/lib/conference-filter-evidence.js');
const cli = require('../scripts/conference-filter-evidence.js');
const envLoader = require('../scripts/env-loader.js');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fixtureRoot = path.join(__dirname, 'fixtures', 'conference-filter-evidence');
function fixture(name) { return fs.readFileSync(path.join(fixtureRoot, name)); }
function artifactFor(bytes) { return { pages: [{ page: 1, textStart: 0, textEnd: bytes.length }] }; }

function workspace(papers = [{ id: 'paper-1', title: 'One paper' }]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conference-filter-evidence-')));
    const source = path.join(root, 'source'); const catalogs = path.join(root, 'catalogs');
    const reports = path.join(root, 'reports'); const runs = path.join(root, 'runs');
    for (const directory of [source, catalogs, reports]) fs.mkdirSync(directory, { mode: 0o700 });
    const pdfDir = path.join(source, 'pdfs'); fs.mkdirSync(pdfDir);
    const records = papers.map((paper, index) => {
        const pdfFile = `pdfs/paper-${index + 1}.pdf`;
        fs.writeFileSync(path.join(source, pdfFile), `%PDF-1.4\nfixture-${index}\n`, { mode: 0o600 });
        return { id: paper.id, title: paper.title, authors: ['A. Author'], abstract: '', pdfFile,
            recordUrl: `https://example.org/paper/${index + 1}`, pdfUrl: `https://example.org/paper/${index + 1}.pdf`,
            doi: null, track: null };
    });
    const metadata = path.join(source, 'metadata.json');
    fs.writeFileSync(metadata, `${JSON.stringify({ conference: { id: 'fixture-2026', year: 2026 }, papers: records })}\n`, { mode: 0o600 });
    const found = discovery.discoverConference({ adapter: 'official-proceedings', conferenceId: 'fixture-2026',
        year: 2026, metadataFile: metadata, pdfRoot: source });
    const catalogFile = path.join(catalogs, 'fixture.json'); const reportFile = path.join(reports, 'fixture-report.json');
    fs.writeFileSync(catalogFile, discovery.canonicalBytes(found.manifest), { mode: 0o600 });
    fs.writeFileSync(reportFile, discovery.canonicalBytes(found.report), { mode: 0o600 });
    return { root, runs, handle: discovery.loadDiscoveryHandle(catalogFile, reportFile) };
}
function extractorWith(textBytes) {
    return (itemRoot, { request }) => {
        const artifactBytes = Buffer.from(`${JSON.stringify(artifactFor(textBytes), null, 2)}\n`);
        const receiptBytes = Buffer.from('{"fixture":true}\n');
        fs.writeFileSync(path.join(itemRoot, 'text.txt'), textBytes, { mode: 0o600 });
        fs.writeFileSync(path.join(itemRoot, 'artifacts.json'), artifactBytes, { mode: 0o600 });
        fs.writeFileSync(path.join(itemRoot, 'extraction-receipt.json'), receiptBytes, { mode: 0o600 });
        return { paperId: request.paperId, sourceIdentity: request.sourceIdentity,
            pdf: { sha256: request.source.pdf.sha256 }, text: { file: 'text.txt', sha256: sha256(textBytes) },
            artifacts: { file: 'artifacts.json', sha256: sha256(artifactBytes) },
            receipt: { file: 'extraction-receipt.json', fileSha256: sha256(receiptBytes), receiptSha256: 'a'.repeat(64) },
            verification: { verificationSha256: 'b'.repeat(64) } };
    };
}

test('各来源的固定数据给出精确的就绪片段，有歧义时按放行处理', () => {
    for (const name of ['acl.txt', 'cvpr.txt', 'pmlr.txt']) {
        const bytes = fixture(name); const result = api.locateAbstract(bytes, artifactFor(bytes));
        assert.equal(result.status, 'ready', name);
        assert.equal(bytes.subarray(result.textStart, result.textEnd).toString('utf8'), result.text, name);
        assert.equal(sha256(bytes.subarray(result.textStart, result.textEnd)), result.sha256, name);
    }
    const ambiguous = fixture('ambiguous.txt');
    assert.equal(api.locateAbstract(ambiguous, artifactFor(ambiguous)).status, 'ambiguous');
    assert.equal(api.locateAbstract(fixture('aaai-bare-introduction.txt'),
        artifactFor(fixture('aaai-bare-introduction.txt'))).status, 'missing');
    assert.equal(api.locateAbstract(fixture('aaai-bare-introduction.txt'),
        artifactFor(fixture('aaai-bare-introduction.txt')), api.AAAI_LOCATOR_PROFILE).status, 'ready');
    assert.equal(api.locateAbstract(fixture('aaai-introduction-substring.txt'),
        artifactFor(fixture('aaai-introduction-substring.txt')), api.AAAI_LOCATOR_PROFILE).status, 'missing');
    assert.equal(api.locateAbstract(fixture('aaai-duplicate-introduction.txt'),
        artifactFor(fixture('aaai-duplicate-introduction.txt')), api.AAAI_LOCATOR_PROFILE).status, 'ambiguous');
});

test('定位配置保留原默认声明，新格式独立绑定且 AAAI 语法限定在范围内', () => {
    const historical = require('../scripts/lib/workflow-legacy-codec').originalAbstractLocator();
    assert.equal(historical.profiles[historical.defaultProfile].implementationSha256,
        'aea85b736cfbfc8a5758df6451a231b49a5d1e534a0015ea22952ef570c1d08c');
    assert.deepEqual(api.locatorBindingForConference({ id: 'iwslt-2026', year: 2026 }), {
        ...require('../scripts/lib/protocol-codec').recordHeader(api.LOCATOR_CONTRACT, 'conference-abstract-locator'),
        implementationSha256: api.LOCATOR_IMPLEMENTATION_SHA256 });
    const aaai = api.locatorBindingForConference({ id: 'aaai-2026', year: 2026 });
    assert.equal(aaai.profile, api.AAAI_LOCATOR_PROFILE);
    assert.notEqual(aaai.implementationSha256, api.LOCATOR_IMPLEMENTATION_SHA256);
    const site = workspace(); const snapshot = discovery.discoveryHandleSnapshot(site.handle);
    const defaultState = api.initialState(snapshot, '99999999-9999-4999-8999-999999999999');
    assert.doesNotThrow(() => api.normalizeState(defaultState, snapshot, defaultState.binding.runId));
    const aaaiSnapshot = structuredClone(snapshot);
    aaaiSnapshot.candidateManifest.conference = { id: 'aaai-2026', year: 2026 };
    const aaaiState = api.initialState(aaaiSnapshot, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.deepEqual(aaaiState.locator, aaai);
    const legacy = structuredClone(aaaiState);
    legacy.locator = api.locatorBindingForConference({ id: 'iwslt-2026', year: 2026 });
    delete legacy.stateSha256; legacy.stateSha256 = api.stableHash(legacy);
    assert.throws(() => api.normalizeState(legacy, aaaiSnapshot, legacy.binding.runId), /run locator/);
});

test('已核验的发现会暂存可续跑的证据，只有完整时才给目录签名', () => {
    const site = workspace([{ id: 'paper-1', title: 'One' }, { id: 'paper-2', title: 'Two' }]);
    const runId = '11111111-1111-4111-8111-111111111111';
    const first = api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, limit: 1, extract: extractorWith(fixture('acl.txt')) });
    assert.equal(first.status, 'pending'); assert.equal(first.counts.ready, 1); assert.equal(first.counts.pending, 1);
    assert.equal(fs.existsSync(path.join(site.runs, runId, 'evidence-catalog.json')), false);
    const second = api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, limit: 1, extract: extractorWith(fixture('pmlr.txt')) });
    assert.equal(second.status, 'complete'); assert.equal(second.counts.ready, 2);
    assert.equal(fs.statSync(path.join(site.runs, runId, 'evidence-catalog.json')).mode & 0o777, 0o600);
    assert.equal(api.inspectEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle }).verified, 2);
    const handle = api.loadEvidenceHandle({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle });
    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json')));
    const paper = api.evidenceHandleSnapshot(handle, state.members[0].paperId);
    assert.equal(paper.receipt.evidence.status, 'ready');
    assert.equal(paper.member.receiptSha256, paper.receipt.receiptSha256);
    assert.throws(() => api.evidenceHandleSnapshot({}, paper.member.paperId), /authenticated evidence handle/);
});

test('状态查询发现提取报告缺失时拒绝，且不补建报告', () => {
    const site = workspace(); const runId = '66666666-6666-4666-8666-666666666666';
    api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, extract: extractorWith(fixture('acl.txt')) });
    const reportFile = path.join(site.runs, runId, 'evidence-report.json');
    fs.unlinkSync(reportFile);
    assert.throws(() => api.inspectEvidence({ evidenceRunsRoot: site.runs, runId,
        discoveryHandle: site.handle }), /is missing/);
    assert.equal(fs.existsSync(reportFile), false);
});

test('提取文本被篡改后，续跑直接失败', () => {
    const site = workspace(); const runId = '22222222-2222-4222-8222-222222222222';
    api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, extract: extractorWith(fixture('cvpr.txt')) });
    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json')));
    fs.appendFileSync(path.join(site.runs, runId, 'items', state.members[0].itemName, 'text.txt'), 'tamper');
    assert.throws(() => api.inspectEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle }), /tampered/);
});

test('凭证已经完整但状态还没跟上时，续跑会采纳这份凭证', () => {
    const site = workspace([{ id: 'paper-1', title: 'One' }, { id: 'paper-2', title: 'Two' }]);
    const runId = '44444444-4444-4444-8444-444444444444';
    api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, limit: 1, extract: extractorWith(fixture('acl.txt')) });
    const stateFile = path.join(site.runs, runId, 'state.json');
    const state = JSON.parse(fs.readFileSync(stateFile));
    const completed = state.members.find(member => member.status === 'ready');
    Object.assign(completed, { status: 'pending', receiptFileSha256: null, receiptSha256: null, evidenceSha256: null });
    delete state.stateSha256; state.stateSha256 = api.stableHash(state);
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    const resumed = api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, limit: 1, extract: () => { throw new Error('must recover without extracting'); } });
    assert.equal(resumed.counts.ready, 1); assert.equal(resumed.counts.pending, 1);
});

test('对已观察的四个来源，三种输入的精确中断前缀都能续跑', async t => {
    const providers = ['aistats-2026', 'eacl-2026', 'cvpr-2026', 'acl-2026'];
    for (const [index, provider] of providers.entries()) {
        await t.test(provider, () => {
            const site = workspace();
            const runId = `${String(index + 1).repeat(8)}-${String(index + 1).repeat(4)}-4${String(index + 1).repeat(3)}-8${String(index + 1).repeat(3)}-${String(index + 1).repeat(12)}`;
            assert.throws(() => api.prepareEvidence({ evidenceRunsRoot: site.runs, runId,
                discoveryHandle: site.handle, apply: true, extract: () => { throw new Error('simulated interrupt'); } }),
            /simulated interrupt/);
            const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json')));
            const itemRoot = path.join(site.runs, runId, 'items', state.members[0].itemName);
            assert.deepEqual(fs.readdirSync(itemRoot).sort(), ['metadata.json', 'paper.pdf', 'request.json']);
            const resumed = api.prepareEvidence({ evidenceRunsRoot: site.runs, runId,
                discoveryHandle: site.handle, apply: true, extract: extractorWith(fixture('acl.txt')) });
            assert.equal(resumed.status, 'complete');
            assert.equal(resumed.counts.ready, 1);
        });
    }
});

test('中断的输出子集和多余文件仍算需要人工复查的失败', () => {
    for (const extraName of ['text.txt', 'unexpected.tmp']) {
        const site = workspace();
        const runId = extraName === 'text.txt' ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
            : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        assert.throws(() => api.prepareEvidence({ evidenceRunsRoot: site.runs, runId,
            discoveryHandle: site.handle, apply: true, extract: () => { throw new Error('simulated interrupt'); } }));
        const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json')));
        const itemRoot = path.join(site.runs, runId, 'items', state.members[0].itemName);
        fs.writeFileSync(path.join(itemRoot, extraName), 'partial', { mode: 0o600 });
        assert.throws(() => api.prepareEvidence({ evidenceRunsRoot: site.runs, runId,
            discoveryHandle: site.handle, apply: true, extract: () => { throw new Error('must not run'); } }),
        /operator review/);
    }
});

test('计划不写文件，命令行有边界，日更角色映射是显式的', () => {
    const site = workspace(); const runId = '33333333-3333-4333-8333-333333333333';
    const plan = api.prepareEvidence({ evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: false, limit: 1 });
    assert.equal(plan.status, 'dry-run'); assert.equal(fs.existsSync(site.runs), false);
    assert.throws(() => cli.parseArgs(['apply', '--catalog', 'a.json', '--report', 'b.json', '--run', runId, '--limit', '501']), /1\.\.500/);
    assert.throws(() => cli.parseArgs(['apply', '--catalog', 'a.json', '--report', 'b.json', '--run', runId,
        '--all', '--limit', '2', '--expected-total', '2']), /cannot be combined/);
    assert.throws(() => cli.parseArgs(['apply', '--catalog', 'a.json', '--report', 'b.json', '--run', runId,
        '--expected-total', '1']), /requires --all/);
    assert.equal(cli.parseArgs(['apply', '--catalog', 'a.json', '--report', 'b.json', '--run', runId,
        '--all', '--expected-total', '1']).expectedTotal, 1);
    const base = ['--catalog', 'a.json', '--report', 'b.json', '--run', runId];
    assert.equal(cli.parseArgs(['apply', ...base]).concurrency, 1);
    assert.equal(cli.parseArgs(['apply', ...base, '--concurrency', '16']).concurrency, 16);
    assert.throws(() => cli.parseArgs(['apply', ...base, '--concurrency', '17']), /1\.\.16/);
    assert.match(cli.USAGE, /1\.\.16/);
    assert.equal(api.MAX_CONCURRENCY, 16);
    assert.throws(() => cli.parseArgs(['verify', ...base, '--concurrency', '2']), /只有 apply/);
    const oldMode = process.env.AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE;
    const oldRole = process.env.AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE;
    try {
        process.env.AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE = '1';
        process.env.AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE = 'daily';
        assert.equal(envLoader.requiredWorkspaceRoleForCommand('conference-filter-evidence.js'), 'daily');
    } finally {
        if (oldMode === undefined) delete process.env.AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE; else process.env.AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE = oldMode;
        if (oldRole === undefined) delete process.env.AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE; else process.env.AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE = oldRole;
    }
});

test('显式的全量模式要求已核验的总数，并在一次调用里跑完', () => {
    const site = workspace([{ id: 'paper-1', title: 'One' }, { id: 'paper-2', title: 'Two' },
        { id: 'paper-3', title: 'Three' }]);
    const mismatchRun = '77777777-7777-4777-8777-777777777777';
    assert.throws(() => api.prepareEvidence({ evidenceRunsRoot: site.runs, runId: mismatchRun,
        discoveryHandle: site.handle, apply: true, all: true, expectedTotal: 2,
        extract: extractorWith(fixture('acl.txt')) }), /authenticated discovery total 3/);
    assert.equal(fs.existsSync(site.runs), false);
    const runId = '88888888-8888-4888-8888-888888888888';
    const result = api.prepareEvidence({ evidenceRunsRoot: site.runs, runId,
        discoveryHandle: site.handle, apply: true, all: true, expectedTotal: 3,
        extract: extractorWith(fixture('acl.txt')) });
    assert.equal(result.status, 'complete');
    assert.equal(result.processed, 3);
    assert.equal(result.counts.ready, 3);
    assert.equal(result.counts.pending, 0);
});


test('并行提取遵守上限并从同一运行按候选顺序保存和复核', async t => {
    const site = workspace(Array.from({ length: 5 }, (_, i) => ({
        id: `paper-${i + 1}`, title: `Paper ${i + 1}`
    })));
    t.after(() => fs.rmSync(site.root, { recursive: true, force: true }));
    const runId = 'acacacac-acac-4cac-8cac-acacacacacac';
    const saved = extractorWith(fixture('acl.txt'));
    const options = { evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle, apply: true,
        all: true, expectedTotal: 5, concurrency: 2 };
    let active = 0;
    let peak = 0;
    const launched = [];
    await assert.rejects(api.prepareEvidenceConcurrent({ ...options, extract: async (itemRoot, context) => {
        launched.push(context.request.sourceIdentity);
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active -= 1;
        if (context.request.sourceIdentity === 'conference-paper-id:paper-1') throw new Error('worker exited');
        return saved(itemRoot, context);
    } }), /worker exited/);
    const first = api.inspectEvidence(options);
    assert.equal(peak, 2);
    assert.deepEqual(launched, ['conference-paper-id:paper-1', 'conference-paper-id:paper-2']);
    assert.equal(first.counts.ready, 1);
    assert.equal(first.counts.pending, 4);

    const resumed = await api.prepareEvidenceConcurrent({ ...options, extract: saved });
    assert.equal(resumed.status, 'complete');
    assert.equal(resumed.processed, 4);
    assert.equal(resumed.counts.ready, 5);
    assert.equal(api.inspectEvidence(options).verified, 5);
});

test('并行取证收到停止信号后保存已派发的完整证据，允许原同步入口继续', async t => {
    const site = workspace(Array.from({ length: 3 }, (_, i) => ({
        id: `paper-${i + 1}`, title: `Paper ${i + 1}`
    })));
    t.after(() => fs.rmSync(site.root, { recursive: true, force: true }));
    const runId = 'adadadad-adad-4dad-8dad-adadadadadad';
    const options = { evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle, apply: true,
        all: true, expectedTotal: 3, concurrency: 2 };
    const saved = extractorWith(fixture('acl.txt'));
    const controller = new AbortController();
    let runs = 0;
    await assert.rejects(api.prepareEvidenceConcurrent({ ...options, signal: controller.signal,
        extract: async (...args) => {
            runs += 1;
            await new Promise(resolve => setImmediate(resolve));
            controller.abort(new Error('operator stopped'));
            return saved(...args);
        } }), /operator stopped/);
    assert.equal(runs, 2);
    assert.equal(api.inspectEvidence(options).counts.pending, 1);
    assert.equal(fs.existsSync(path.join(site.runs, runId, '.operation.lock')), false);
    assert.equal(api.prepareEvidence({ ...options, extract: saved }).status, 'complete');
});

test('仍可写入原运行的提取进程阻止同步和并发接管', async t => {
    const site = workspace();
    t.after(() => fs.rmSync(site.root, { recursive: true, force: true }));
    const runId = 'aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae';
    const options = { evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle,
        apply: true, concurrency: 2, extract: extractorWith(fixture('acl.txt')) };
    const directory = path.join(site.runs, runId);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const workerLock = path.join(directory, `.extractor-${'a'.repeat(64)}`);
    const { withFileLock } = require('../scripts/lib/file-lock.js');
    await withFileLock(workerLock, async () => {
        assert.throws(() => api.prepareEvidence(options), /previous extraction worker/);
        await assert.rejects(api.prepareEvidenceConcurrent(options), /previous extraction worker/);
        assert.equal(fs.existsSync(path.join(directory, 'state.json')), false);
    });
    assert.equal((await api.prepareEvidenceConcurrent(options)).status, 'complete');
});

test('证据运行公开入口在建目录、加锁或读取路径前拒绝非法运行 ID', t => {
    const site = workspace();
    t.after(() => fs.rmSync(site.root, { recursive: true, force: true }));
    const before = fs.readdirSync(site.root).sort();
    const valid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    for (const runId of ['../escaped', '../' + valid, valid.toUpperCase(), '', null,
        [valid], { toString: () => valid }]) {
        const options = { evidenceRunsRoot: site.runs, runId, discoveryHandle: site.handle };
        for (const invoke of [
            () => api.prepareEvidence({ ...options, apply: true }),
            () => api.prepareEvidence({ ...options, apply: false }),
            () => api.inspectEvidence(options),
            () => api.loadEvidenceHandle(options)
        ]) {
            assert.throws(invoke, /UUID v4/);
            assert.deepEqual(fs.readdirSync(site.root).sort(), before);
            assert.equal(fs.existsSync(site.runs), false);
        }
    }
});

test('离线 PDF 抽取子进程剥离 API 密钥与代理凭据，仅放行必需运行时变量', t => {
    const Module = require('node:module');
    const filename = require.resolve('../scripts/lib/conference-filter-evidence.js');
    const capturedEnvs = [];
    const isolated = new Module(filename, module);
    const originalRequire = isolated.require.bind(isolated);
    isolated.filename = filename;
    isolated.paths = Module._nodeModulePaths(path.dirname(filename));
    isolated.require = name => name === 'node:child_process' ? {
        spawnSync: (_cmd, _args, opts) => {
            capturedEnvs.push(opts.env);
            return { status: 1, stderr: 'sentinel-stop', stdout: '' };
        }
    } : originalRequire(name);
    isolated._compile(fs.readFileSync(filename, 'utf8'), filename);

    const site = workspace();
    t.after(() => fs.rmSync(site.root, { recursive: true, force: true }));
    const watched = [
        'PAPER_ANALYZER_API_KEY', 'HTTPS_PROXY', 'KIMI_API_KEY',
        'PD_PYTHON_RUNTIME_VERIFIED_BIN', 'PD_PYTHON_RUNTIME_DISABLE_VENV',
        'AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE', 'AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE',
        'PD_WORKSPACE_ALLOW_CROSS_ROLE'
    ];
    const saved = Object.fromEntries(watched.map(key => [key, process.env[key]]));
    process.env.PAPER_ANALYZER_API_KEY = 'sk-must-not-leak';
    process.env.HTTPS_PROXY = 'http://user:secret@127.0.0.1:7897';
    process.env.KIMI_API_KEY = 'sk-kimi-secret';
    process.env.PD_PYTHON_RUNTIME_VERIFIED_BIN = '/tmp/fake-python';
    process.env.PD_PYTHON_RUNTIME_DISABLE_VENV = '1';
    process.env.AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE = 'daily';
    process.env.AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE = '1';
    process.env.PD_WORKSPACE_ALLOW_CROSS_ROLE = '1';
    t.after(() => {
        for (const key of watched) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    });

    assert.throws(() => isolated.exports.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        discoveryHandle: site.handle,
        apply: true
    }), /sentinel-stop/);
    assert.equal(capturedEnvs.length, 1);
    const childEnv = capturedEnvs[0];
    assert.equal(childEnv.PAPER_ANALYZER_API_KEY, undefined);
    assert.equal(childEnv.HTTPS_PROXY, undefined);
    assert.equal(childEnv.KIMI_API_KEY, undefined);
    assert.equal(childEnv.PD_PYTHON_RUNTIME_VERIFIED_BIN, '/tmp/fake-python');
    assert.equal(childEnv.PD_PYTHON_RUNTIME_DISABLE_VENV, '1');
    assert.equal(childEnv.AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE, 'daily');
    assert.equal(childEnv.AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE, '1');
    assert.equal(childEnv.PD_WORKSPACE_ALLOW_CROSS_ROLE, '1');
});

test('prepareEvidence 与 prepareEvidenceConcurrent 预计算批量 replay 并批量刷盘 state.json，异常时 finally 保证落盘', async t => {
    const papers = Array.from({ length: 18 }, (_, i) => ({
        id: `paper-${String(i + 1).padStart(2, '0')}`,
        title: `Paper ${i + 1}`
    }));
    const site = workspace(papers);
    t.after(() => fs.rmSync(site.root, { recursive: true, force: true }));
    const saved = extractorWith(fixture('acl.txt'));

    const origBulk = discovery.replayDiscoveryMembers;
    const origSingle = discovery.replayDiscoveryMember;
    const origRename = fs.renameSync;
    let bulkCalls = 0;
    let singleCalls = 0;
    let stateRenames = 0;
    t.after(() => {
        discovery.replayDiscoveryMembers = origBulk;
        discovery.replayDiscoveryMember = origSingle;
        fs.renameSync = origRename;
    });
    discovery.replayDiscoveryMembers = (...args) => { bulkCalls += 1; return origBulk(...args); };
    discovery.replayDiscoveryMember = (...args) => { singleCalls += 1; return origSingle(...args); };
    fs.renameSync = (src, dst) => {
        if (path.basename(String(dst)) === 'state.json') stateRenames += 1;
        return origRename(src, dst);
    };

    // 1. Synchronous prepareEvidence over 18 papers: 1 bulk replay, 0 single replays, batched state.json flushes (<< 18)
    const syncRunId = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';
    const syncRes = api.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId: syncRunId,
        discoveryHandle: site.handle,
        apply: true,
        all: true,
        expectedTotal: 18,
        extract: saved
    });
    assert.equal(syncRes.status, 'complete');
    assert.equal(syncRes.counts.ready, 18);
    assert.equal(bulkCalls, 1, 'prepareEvidence should call replayDiscoveryMembers once');
    assert.equal(singleCalls, 0, 'prepareEvidence should not call per-member replayDiscoveryMember');
    assert.ok(stateRenames >= 1 && stateRenames <= 4,
        `prepareEvidence should batch state.json flushes across 18 items, got ${stateRenames}`);
    assert.equal(api.inspectEvidence({ evidenceRunsRoot: site.runs, runId: syncRunId, discoveryHandle: site.handle }).verified, 18);

    // 2. Concurrent prepareEvidenceConcurrent with concurrency 16: 1 bulk replay, 0 single replays, batched flushes
    bulkCalls = 0;
    singleCalls = 0;
    stateRenames = 0;
    const concRunId = 'f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2';
    const concRes = await api.prepareEvidenceConcurrent({
        evidenceRunsRoot: site.runs,
        runId: concRunId,
        discoveryHandle: site.handle,
        apply: true,
        all: true,
        expectedTotal: 18,
        concurrency: 16,
        extract: async (itemRoot, ctx) => {
            await new Promise(resolve => setImmediate(resolve));
            return saved(itemRoot, ctx);
        }
    });
    assert.equal(concRes.status, 'complete');
    assert.equal(concRes.counts.ready, 18);
    assert.equal(bulkCalls, 1, 'prepareEvidenceConcurrent should call replayDiscoveryMembers once');
    assert.equal(singleCalls, 0, 'prepareEvidenceConcurrent should not call per-member replayDiscoveryMember');
    assert.ok(stateRenames >= 1 && stateRenames <= 3,
        `prepareEvidenceConcurrent(concurrency=16) should batch state.json flushes across 18 items, got ${stateRenames}`);
    assert.equal(api.inspectEvidence({ evidenceRunsRoot: site.runs, runId: concRunId, discoveryHandle: site.handle }).verified, 18);

    // 3. Rejects concurrency > 16
    await assert.rejects(api.prepareEvidenceConcurrent({
        evidenceRunsRoot: site.runs,
        runId: 'f3f3f3f3-f3f3-4f3f-8f3f-f3f3f3f3f3f3',
        discoveryHandle: site.handle,
        apply: true,
        all: true,
        expectedTotal: 18,
        concurrency: 17,
        extract: saved
    }), /2\.\.16/);

    // 4. Synchronous mid-run error before batch flush threshold (at item 3 < 8): finally MUST flush items 1 & 2 into state.json
    const partialRunId = 'f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f4';
    let seen = 0;
    assert.throws(() => api.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId: partialRunId,
        discoveryHandle: site.handle,
        apply: true,
        all: true,
        expectedTotal: 18,
        extract: (itemRoot, ctx) => {
            seen += 1;
            if (seen === 3) throw new Error('boom-at-3');
            return saved(itemRoot, ctx);
        }
    }), /boom-at-3/);
    const partialInspected = api.inspectEvidence({ evidenceRunsRoot: site.runs, runId: partialRunId, discoveryHandle: site.handle });
    assert.equal(partialInspected.counts.ready, 2, 'finally block must flush completed items before throwing');
    assert.equal(partialInspected.counts.pending, 16);
});
