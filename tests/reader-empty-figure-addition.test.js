'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Config = require('../scripts/config');
const daily = require('../scripts/lib/daily-fresh-source-plan');
const repair = require('../scripts/lib/reader-repair');
const protocol = require('../scripts/lib/protocol-codec');
const manifest = require('../scripts/manifest-new');
const operator = require('../scripts/lib/daily-reader-operator-correction');
const emptyFigure = require('../scripts/lib/reader-empty-figure-addition');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const placement = {
    figureOrdinal: 1, targetKind: 'result', marker: '[[FIGURE_1]]',
    chineseCaption: '语音梯度对齐、早退速度与准确率权衡，以及分层 KV 缓存的常量级活跃内存。',
    focusPoints: ['语音桥把第 0 层语音梯度尖峰降低 16.8 倍。',
        '中学退出在约 2 倍速度下匹配满深度检测。', '分层缓存的活跃内存随帧数保持平坦。']
};

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'operator-empty-figure-'));
    const previous = { dailyFreshSourceRunsDir: Config.FILES.dailyFreshSourceRunsDir,
        deepAnalysisResult: Config.FILES.deepAnalysisResult };
    Config.FILES.dailyFreshSourceRunsDir = path.join(root, 'runs');
    Config.FILES.deepAnalysisResult = path.join(root, 'formal.json');
    t.after(() => { Object.assign(Config.FILES, previous); fs.rmSync(root, { recursive: true, force: true }); });
    const papers = [{ arxivId: '2610.90000', error: 'Saved Reader failure', analysisManifest: { stages: {} } }];
    const plan = daily.createDailyFreshSourcePlan({ batchDate: '2026-10-11', batchId: 'empty-figure-addition', papers });
    const sourceText = 'Official methods report mean squared error against the frozen teacher. '.repeat(180);
    await daily.captureDailyFreshSources(plan, { concurrency: 1,
        capture: options => require('../scripts/lib/fresh-arxiv-rewrite-source').captureFreshArxivRewriteSource(options, {
            fetchText: async id => ({ text: sourceText, source: 'html', sourceId: id,
                url: `https://arxiv.org/html/${id}`, fetchedAt: '2026-10-11T00:00:00.000Z', imageInfos: [], warnings: [] }),
            fetchPdf: async id => ({ bytes: Buffer.from(`%PDF-1.7\n${id}\n%%EOF\n`),
                url: `https://arxiv.org/pdf/${id}`, fetchedAt: '2026-10-11T00:00:01.000Z' })
        }) });
    const paper = papers[0], details = daily.readDailyFreshSource(plan, paper);
    paper.sourceSha256 = details.freshSourceDescriptor.sourceSha256;
    paper.analysisManifest.sourceAcquisition = { sourceSha256: paper.sourceSha256 };
    daily.withDailyFreshAnalysisContext(plan, () => require('../scripts/lib/fresh-analysis-context')
        .attachFreshSourceRecord(paper, paper.analysisManifest, details));
    const kinds = require('../scripts/lib/reader-draft-order').READER_SECTION_KINDS;
    const draft = { version: 3, readerTitle: 'Synthetic saved failure', oneSentenceThesis: 'Material preparation only.',
        sections: kinds.map(kind => ({ kind, heading: kind, body: kind.repeat(130) })),
        conceptBridges: Array.from({ length: 4 }, () => ({})), figurePlacements: [], tableBindings: [], formulaBindings: [] };
    const resultIndex = kinds.indexOf('result');
    assert.notEqual(resultIndex, -1);
    draft.sections[resultIndex].body += '\n\n[[FIGURE_1]]\n\n就地观察原图的机制结果。';
    const identity = { paperId: paper.arxivId, sourceSha256: paper.sourceSha256,
        freshAnalysis: daily.withDailyFreshAnalysisContext(plan, () => require('../scripts/lib/fresh-analysis-context').freshAnalysisIdentity(paper.arxivId)),
        inputFingerprint: 'synthetic saved input, not current input qualification' };
    const payload = { status: 'failed', draft, rawDraft: JSON.stringify(draft), issues: [{ path: null, message: 'synthetic failure' }],
        attempts: 1, fullAttempts: 1, noProgress: 0, failureSignature: 'synthetic',
        imageEvidence: [{ kind: 'figure', ordinal: 1, status: 'ready' }] };
    const dir = plan.readerAttemptsDir;
    const save = () => {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (const name of fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) fs.unlinkSync(path.join(dir, name));
        payload.rawDraft = JSON.stringify(payload.draft);
        return repair.saveFailedCandidate(dir, identity, payload);
    };
    const candidate = save();
    const specFile = path.join(root, 'specs.json');
    const spec = () => ({ paperId: '2610.90000', replacements: [
        { path: '/figurePlacements', value: [placement] },
        { path: `/sections/${resultIndex}/body`, value: draft.sections[resultIndex].body }
    ] });
    fs.writeFileSync(specFile, JSON.stringify(spec()));
    fs.writeFileSync(Config.FILES.deepAnalysisResult, JSON.stringify({ batchDate: plan.batchDate,
        dailyFreshSourceRun: daily.dailyFreshSourceReference(plan), papers }));
    return { root, plan, paper, draft, payload, candidate, save, specFile, spec, identities: identity };
}

test('空figurePlacements受控新增：仅官方ordinal=1证据+当前failed+空数组+单对象可零请求恢复', async t => {
    const f = await fixture(t);
    assert.equal(emptyFigure.isOfficialOrdinalOneFigureEvidence(f.payload), true);
    assert.equal(emptyFigure.isEmptyFigurePlacementsAddition(f.draft, [placement]), true);
    const code = manifest.main(['--spec', f.specFile, '--write']);
    assert.equal(code, 0);
    const outDir = fs.readdirSync(f.root).find(name => name.startsWith('operator-corrections-'));
    assert.ok(outDir);
    const manifestFile = path.join(f.root, outDir, 'operator-manifest.json');
    const before = sha(fs.readFileSync(f.candidate));
    let proof;
    await daily.withDailyFreshAnalysisContext(f.plan, () => operator.withCorrections(manifestFile, f.plan, [f.paper], () => {
        const env = JSON.parse(fs.readFileSync(f.candidate));
        const got = operator.current(f.paper, env.identity);
        assert.ok(got && got.proof);
        proof = got.proof;
        assert.deepEqual(got.payload.draft.figurePlacements, [placement]);
        assert.deepEqual(got.payload.draft.sections, f.draft.sections);
        assert.equal(got.payload.draft.sections.find(section => section.kind === 'result').body.match(/\[\[FIGURE_1\]\]/g).length, 1);
        assert.equal(got.payload.attempts, 1);
        assert.equal(got.payload.fullAttempts, 1);
        assert.equal(got.proof.newReaderApiRequests, 0);
        return got;
    }));
    assert.equal(operator.execution(proof).newReaderApiRequests, 0);
    assert.equal(sha(fs.readFileSync(f.candidate)), before);
    // The same operator replay remains checked after a fresh process would read it again.
    await daily.withDailyFreshAnalysisContext(f.plan, () => operator.withCorrections(manifestFile, f.plan, [f.paper], () => {
        const env = JSON.parse(fs.readFileSync(f.candidate));
        assert.deepEqual(operator.current(f.paper, env.identity).payload.draft.figurePlacements, [placement]);
    }));
});

test('默认reader patch仍拒绝向空figurePlacements写入内容，受控开关也仅接受精确形状', async t => {
    const f = await fixture(t);
    const build = (draft, value) => ({
        ...protocol.recordHeader('reader-node-patch', 'reader-node-patch'), draftSha256: repair.hashDraft(draft),
        replacements: [{ path: '/figurePlacements', oldSha256: repair.hashDraft(draft.figurePlacements), value }]
    });
    assert.ok(repair.parseRepairableDraft(f.draft));
    assert.throws(() => repair.applyReaderPatch(structuredClone(f.draft), build(f.draft, [placement]), ['/figurePlacements']), /无图清除只允许/);
    for (const value of [[], [placement, placement], [{ ...placement, figureOrdinal: 2 }], [null], placement]) {
        assert.equal(emptyFigure.isEmptyFigurePlacementsAddition(f.draft, value), false);
        assert.throws(() => repair.applyReaderPatch(structuredClone(f.draft), build(f.draft, value), ['/figurePlacements'],
            { allowEmptyFigurePlacementsAddition: true }), /无图清除只允许/);
    }
    const nonempty = structuredClone(f.draft);
    nonempty.figurePlacements = [placement];
    assert.equal(emptyFigure.isEmptyFigurePlacementsAddition(nonempty, [placement]), false);
    assert.throws(() => repair.applyReaderPatch(structuredClone(nonempty), build(nonempty, [placement]), ['/figurePlacements'],
        { allowEmptyFigurePlacementsAddition: true }), /无图清除只允许/);
});

test('无官方图证据、非failed、错ordinal/不可用证据均拒；失败/成功稿不可冒充', async t => {
    const f = await fixture(t);
    for (const evidence of [[], [{ kind: 'figure', ordinal: 2, status: 'ready' }],
        [{ kind: 'table', ordinal: 1, status: 'ready' }], [{ kind: 'figure', ordinal: 1, status: 'unavailable' }]]) {
        f.payload.imageEvidence = evidence;
        f.save();
        assert.throws(() => manifest.main(['--spec', f.specFile, '--dry-run']), /只适用于当前failed草稿|official|ordinal=1/);
        assert.equal(emptyFigure.isOfficialOrdinalOneFigureEvidence(f.payload), false);
    }
    const completedPayload = { ...f.payload, status: 'completed' };
    assert.equal(emptyFigure.isOfficialOrdinalOneFigureEvidence(completedPayload), false);
    assert.throws(() => manifest.buildSpecPreview({ paper: f.paper, draft: f.draft, spec: f.spec(),
        found: { absolutePath: f.candidate, envelopeSha256: 'a'.repeat(64), envelope: { payload: completedPayload } }, sourceDescriptor: {} }),
    /只适用于当前failed草稿/);
});

test('越界index、非空图位替换或非法value不能借新增能力通过', async t => {
    const f = await fixture(t);
    for (const badPath of ['/figurePlacements/0', '/figurePlacements/1', '/figurePlacements/2']) {
        fs.writeFileSync(f.specFile, JSON.stringify({ paperId: '2610.90000', replacements: [{ path: badPath, value: placement }] }));
        assert.throws(() => manifest.main(['--spec', f.specFile, '--dry-run']),
            err => /节点不存在|非法|只接受|out.?of.?range|未授权/.test(err.message));
    }
    for (const value of [[], placement, [placement, placement], [{ ...placement, figureOrdinal: 2 }]]) {
        fs.writeFileSync(f.specFile, JSON.stringify({ paperId: '2610.90000', replacements: [{ path: '/figurePlacements', value }] }));
        assert.throws(() => manifest.main(['--spec', f.specFile, '--dry-run']), /空 figurePlacements|非法|只接受/);
    }
    // Ordinary operator paths remain unchanged.
    assert.equal(require('../scripts/lib/reader-patch-paths').isAuthorizedReaderPatchPath('/sections/0/body'), true);
    assert.equal(require('../scripts/lib/reader-patch-paths').isAuthorizedReaderPatchPath('/figurePlacements'), false);
    assert.equal(require('../scripts/lib/reader-patch-paths').isAuthorizedReaderPatchPath('/figurePlacements/0'), true);
});
