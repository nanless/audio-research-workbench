'use strict';
// 回归：全局模型路由切换（.env 主/副模型改变）后，既有会议的实现迁移仍应通过
// 来源/筛选一致性检查；来源、筛选或其它配置真正变化时必须继续拒绝。
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const processApi = require('../scripts/lib/conference-process.js');
const engine = require('../scripts/analysis-engine.js');
const utils = require('../scripts/utils.js');
const migration = require('../scripts/migrate-conference-process.js');

const H = value => processApi.stableHash(value);
const deny = () => { throw Error('implementation migration authority test forbids network'); };
require('node:net').Socket.prototype.connect = deny;
require('node:tls').connect = deny;
for (const name of ['node:http', 'node:https']) { require(name).request = deny; require(name).get = deny; }
globalThis.fetch = deny;

function executionIdentity({ env = {} } = {}) {
    const analysisConfig = Object.fromEntries(processApi.DEEP_EXECUTION_LIMIT_FIELDS
        .map(field => [field, /Temperature$/.test(field) ? 0.1 : 1000]));
    return processApi.deepExecutionConfigIdentity({
        env: {
            PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
            PAPER_ANALYZER_ENDPOINT: 'https://opencode.ai/zen/go/v1',
            PD_OPENAI_RESPONSES_REASONING_EFFORT: 'low',
            PD_OPENAI_RESPONSES_STREAM: '1',
            ...env
        },
        analysisConfig,
        secondaryModelConfig: {},
        utilsApi: utils
    });
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'conference-migration-authority-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const members = [{ paperId: 'conference:odyssey:2026:conference-paper-id:paper.1',
        sourceIdentity: 'conference-paper-id:paper.1' }];
    const runtimeAuthority = { implementationSha256: H('implementation'),
        deepExecutionConfig: executionIdentity() };
    const authority = { conferenceId: 'odyssey-2026', catalogName: 'catalog.json', reportName: 'report.json',
        filterId: '11111111-1111-4111-8111-111111111111', catalogSha256: H('catalog'), reportSha256: H('report'),
        filterPolicySha256: H('policy'), selectionReceiptSha256: H('selection'),
        selectedMemberSetSha256: H(members.map(item => item.paperId)),
        tagCatalogVersion: 'paper-tag-catalog-v2', tagCatalogSha256: H('tag catalog'),
        implementationSha256: runtimeAuthority.implementationSha256,
        deepExecutionConfig: runtimeAuthority.deepExecutionConfig };
    const files = { conferenceProcessDir: path.join(root, 'processes') };
    const context = { authority, members, files };
    let tick = 0;
    const deps = { files, engine, maxRounds: 1,
        now: () => new Date(Date.parse('2026-12-17T00:00:00.000Z') + tick++ * 1000).toISOString(),
        loadAuthority: () => context,
        implementationSha256: () => runtimeAuthority.implementationSha256,
        deepExecutionConfigIdentity: () => runtimeAuthority.deepExecutionConfig,
        prepareShared: async () => ({ planHandle: {}, planReceiptSha256: H('plan'), sealed: members.map(member => ({
            paperId: member.paperId, proof: { requestSha256: H(`request:${member.paperId}`),
                receiptSha256: H(`receipt:${member.paperId}`), verificationSha256: H(`verify:${member.paperId}`),
                textSha256: H(`text:${member.paperId}`), artifactsSha256: H(`artifacts:${member.paperId}`),
                pdfSha256: H(`pdf:${member.paperId}`) } })) }),
        aggregate: async (_context, _shared, ids) => ({ manifest: { aggregateId: H(ids).slice(0, 32),
            manifestSha256: H(['manifest', ids]), markdownSha256: H(['markdown', ids]),
            pagePath: 'content/posts/conference-odyssey-2026.md' } }) };
    return { root, members, authority, runtimeAuthority, files, context, deps };
}

function success(item) {
    return { analysisProof: { analysisSha256: H(`analysis:${item.paperId}`),
        completionReceiptSha256: H(`analysis-receipt:${item.paperId}`), sourceSnapshotSha256: H(`source:${item.paperId}`) },
    pageProof: { manifestSha256: H(`page:${item.paperId}`), contentSha256: H(`content:${item.paperId}`),
        pagePath: `content/posts/${item.paperId.split(':').at(-1)}.md` } };
}

async function completedProcess(t) {
    const f = fixture(t);
    const result = await processApi.runConferenceProcess({ apply: true, catalogName: 'catalog.json',
        reportName: 'report.json', filterId: f.authority.filterId, concurrency: 1 }, {
        ...f.deps, processPaper: async (_context, _shared, item) => success(item)
    });
    assert.equal(result.status, 'complete');
    const state = JSON.parse(fs.readFileSync(path.join(f.files.conferenceProcessDir, result.processId,
        'state.json'), 'utf8'));
    assert.equal(state.authority.deepExecutionConfig.audit.primary.model, 'muse-spark-1.3-contributor');
    return { f, processId: result.processId, state };
}

// 走到 prepareShared 即证明来源/筛选一致性检查已放行；用哨兵错误停在付费调度之前。
function migrateWithContext(f, processId, context, newImplementation, newConfig) {
    const sentinel = new Error('PREPARE_SHARED_REACHED');
    const run = migration.migrateAndRun({ apply: true, catalogName: 'catalog.json', reportName: 'report.json',
        filterId: f.authority.filterId, fromProcessId: processId, concurrency: 1 }, {
        dependencies: { ...f.deps, loadAuthority: () => context,
            implementationSha256: () => newImplementation,
            deepExecutionConfigIdentity: () => newConfig,
            prepareShared: async () => { throw sentinel; } }
    });
    return { run, sentinel };
}

test('全局模型路由切换后，既有会议的实现迁移仍通过来源/筛选一致性检查', async t => {
    const { f, processId } = await completedProcess(t);
    const newImplementation = H('implementation-next');
    const newConfig = executionIdentity({ env: { PAPER_ANALYZER_MODEL: 'muse-ember-1.1' } });
    assert.notEqual(newConfig.identitySha256, f.authority.deepExecutionConfig.identitySha256);
    const context = { ...f.context, authority: { ...f.authority,
        implementationSha256: newImplementation, deepExecutionConfig: newConfig } };
    const { run, sentinel } = migrateWithContext(f, processId, context, newImplementation, newConfig);
    await assert.rejects(run, error => error === sentinel);
});

test('assertState 与当前上下文比较时忽略执行路由，来源字段与实现变化仍被拒绝', async t => {
    const { f, state } = await completedProcess(t);
    const paperIds = f.members.map(item => item.paperId).sort();
    const newConfig = executionIdentity({ env: { PAPER_ANALYZER_MODEL: 'muse-ember-1.1' } });
    assert.doesNotThrow(() => processApi.assertState(state, {
        authority: { ...f.authority, deepExecutionConfig: newConfig }, paperIds }));
    assert.throws(() => processApi.assertState(state, {
        authority: { ...f.authority, deepExecutionConfig: newConfig, catalogSha256: H('changed-catalog') },
        paperIds }), /会议进程记录的来源、筛选、配置或论文集合与当前输入不一致/);
    assert.throws(() => processApi.assertState(state, {
        authority: { ...f.authority, deepExecutionConfig: newConfig, implementationSha256: H('other-implementation') },
        paperIds }), /会议进程记录的来源、筛选、配置或论文集合与当前输入不一致/);
});

test('来源、筛选或其它 authority 字段真正变化时，实现迁移仍被拒绝', async t => {
    const { f, processId } = await completedProcess(t);
    const newImplementation = H('implementation-next');
    const newConfig = executionIdentity({ env: { PAPER_ANALYZER_MODEL: 'muse-ember-1.1' } });
    const changes = {
        conferenceId: 'other-2026',
        catalogName: 'other-catalog.json',
        reportName: 'other-report.json',
        filterId: '22222222-2222-4222-8222-222222222222',
        catalogSha256: H('other-catalog'),
        reportSha256: H('other-report'),
        filterPolicySha256: H('other-policy'),
        selectionReceiptSha256: H('other-selection'),
        selectedMemberSetSha256: H('other-member-set'),
        deepExecutionConfig: { changed: 'not-a-valid-config' }
    };
    for (const [field, value] of Object.entries(changes)) {
        if (field === 'deepExecutionConfig') continue;
        const context = { ...f.context, authority: { ...f.authority,
            implementationSha256: newImplementation, deepExecutionConfig: newConfig, [field]: value } };
        const { run, sentinel } = migrateWithContext(f, processId, context, newImplementation, newConfig);
        await assert.rejects(run, error => error !== sentinel
            && /来源、筛选或其余配置与原进程不一致，不能迁移实现。/.test(error.message), field);
    }
});

test('helper 只忽略实现指纹与执行路由，其余 authority 字段逐项比较', () => {
    const base = { conferenceId: 'odyssey-2026', catalogSha256: H('catalog'),
        implementationSha256: H('implementation-a'), tagCatalogVersion: 'v2', tagCatalogSha256: H('tags-a'),
        deepExecutionConfig: executionIdentity() };
    const next = { ...base, implementationSha256: H('implementation-b'),
        tagCatalogVersion: 'v3', tagCatalogSha256: H('tags-b'),
        deepExecutionConfig: executionIdentity({ env: { PAPER_ANALYZER_MODEL: 'muse-ember-1.1' } }) };
    assert.equal(migration.sameAuthorityExceptImplementationAndRoute(base, next), true);
    assert.equal(migration.sameAuthorityExceptImplementationAndRoute(base,
        { ...next, catalogSha256: H('catalog-changed') }), false);
    assert.equal(migration.withoutExecutionRoute(base).deepExecutionConfig, undefined);
    assert.equal(migration.withoutExecutionRoute(base).implementationSha256, undefined);
    assert.equal(migration.withoutExecutionRoute(base).catalogSha256, base.catalogSha256);
});
