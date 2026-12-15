'use strict';
// DRAFT primitive guard tests. They do not manufacture or simulate successful
// authenticated PDF capability, scientific completion or publication eligibility.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const { createRequire, wrap } = require('node:module');
const filename = path.resolve(__dirname, '../scripts/lib/conference-publication-figure-crop.js');
// Expose only private file guards in this VM test instance, never the real API.
// A separate JS realm would change deep equality of genuine parsed JSON and constructed proof objects.
const testModule = { exports: {} };
const initialize = vm.runInThisContext(wrap(fs.readFileSync(filename, 'utf8')
    + '\nmodule.exports.testOnly={regular,findBaseGeneration,selfHash,imagePath,writeImmutable,retainNonblockingObservation,validatePublicationViewRoute,operation,maintenancePublicationHistory,freezeData,viewOwnerCompletion,inheritanceDecision,cumulativeReviewBatch,compatibleReplayImplementation,reviewContainsImage,verifyReviewReanalysisRoute,actualState,assertCompletionOwnerUnchanged};'), { filename });
initialize(testModule.exports, createRequire(filename), testModule, filename, path.dirname(filename));
const api = testModule.exports.testOnly;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const scratch = path.resolve(__dirname, '../../diagnostics/node-guard-fixtures');
fs.mkdirSync(scratch, { recursive: true });
function fixture(t) {
    const directory = fs.mkdtempSync(path.join(scratch, 'guard-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const body = { contract: 'conference-blog-generation-v1', version: 2, conferenceId: 'test-2026',
        processId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', files: [], imageFiles: [] };
    const value = { ...body, generationSha256: hash(JSON.stringify(canonical(body))) };
    const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n'), physical = hash(bytes);
    fs.writeFileSync(path.join(directory, 'generation.json'), bytes, { mode: 0o600 });
    return { directory, value, bytes, physical };
}
test('real physical and semantic generation pair finds active file', t => {
    const f = fixture(t); const found = api.findBaseGeneration(f.directory, f.value.generationSha256, f.physical);
    assert.equal(found.sha256, f.physical); assert.ok(found.bytes.equals(f.bytes));
});
test('base remains readable after actual superseded archive and new active bytes', t => {
    const f = fixture(t), archived = path.join(f.directory, 'generation.superseded-' + f.physical.slice(0, 12) + '.json');
    fs.renameSync(path.join(f.directory, 'generation.json'), archived);
    const body = { changed: true }, value = { ...body, generationSha256: hash(JSON.stringify(body)) };
    fs.writeFileSync(path.join(f.directory, 'generation.json'), JSON.stringify(value));
    assert.equal(api.findBaseGeneration(f.directory, f.value.generationSha256, f.physical).filename, archived);
});
test('same semantic JSON with different physical bytes cannot substitute original file', t => {
    const f = fixture(t); fs.writeFileSync(path.join(f.directory, 'generation.json'), JSON.stringify(f.value));
    assert.throws(() => api.findBaseGeneration(f.directory, f.value.generationSha256, f.physical), /唯一/);
});
test('duplicate real original file is rejected instead of arbitrarily selecting', t => {
    const f = fixture(t); fs.writeFileSync(path.join(f.directory, 'generation.superseded-' + f.physical.slice(0, 12) + '.json'), f.bytes);
    assert.throws(() => api.findBaseGeneration(f.directory, f.value.generationSha256, f.physical), /唯一/);
});
test('symlink and hardlink cannot supply authoritative generation bytes', t => {
    const f = fixture(t), active = path.join(f.directory, 'generation.json'), saved = path.join(f.directory, 'saved.json');
    fs.renameSync(active, saved); fs.symlinkSync(saved, active);
    assert.throws(() => api.regular(active), /符号链接/); fs.unlinkSync(active); fs.linkSync(saved, active);
    assert.throws(() => api.regular(active), /链接数/);
});
test('new controlled PNG path preserves existing narrow path format', () => {
    assert.equal(api.imagePath('test-2026/0123456789ab/figure-2.png', 'test-2026'), 'test-2026/0123456789ab/figure-2.png');
    for (const candidate of ['test-2026/../figure-2.png', 'other/0123456789ab/figure-2.png', 'test-2026/0123456789ab/figure-2-new.png'])
        assert.throws(() => api.imagePath(candidate, 'test-2026'), /图片路径/);
});
test('immutable derived files preserve original bytes and refuse path redirection', t => {
    const f = fixture(t), target = path.join(f.directory, 'derived', 'pixels.png');
    api.writeImmutable(target, Buffer.from('exact original draft fixture'));
    api.writeImmutable(target, Buffer.from('exact original draft fixture'));
    assert.throws(() => api.writeImmutable(target, Buffer.from('different')), /不可覆盖/);
    const link = path.join(f.directory, 'linked'); fs.symlinkSync(path.join(f.directory, 'derived'), link);
    assert.throws(() => api.writeImmutable(path.join(link, 'other.png'), Buffer.from('no')), /目录不安全/);
});

test('only actual explicit warning/info can be retained without blocking', () => {
    for (const severity of ['warning', 'info', 'WARNING']) {
        const issue = { severity, description: 'Original observation with full detail', type: 'model_content', original: ['untouched'] };
        const saved = api.retainNonblockingObservation(issue, { issueIndex: 3, failureSha256: 'a'.repeat(64) });
        assert.equal(JSON.stringify(saved.originalIssue), JSON.stringify(issue));
        assert.equal(saved.doesNotGrantReviewPass, true);
        assert.match(saved.issueSha256, /^[a-f0-9]{64}$/);
        assert.notEqual(saved.originalIssue, issue);
    }
});
test('blocking error, missing or unknown severity never becomes nonblocking', () => {
    for (const issue of [{ severity: 'error' }, {}, { severity: 'unknown' }, { severity: 'warning ' }, { severity: null }])
        assert.throws(() => api.retainNonblockingObservation(issue, { issueIndex: 0 }), /原明确warning\/info/);
});

test('source-page-view accepts real ordinal set without inventing a defect classification', () => {
    assert.equal(api.validatePublicationViewRoute({issueIndex:0,kind:'source-page-view',figureOrdinals:[1,3]}), null);
});
test('source-page-view cannot select arbitrary profile rectangle page or fake success', () => {
    for (const extra of [{profile:'full'}, {rect:[0,0,1,1]}, {page:9}, {passed:true}, {evidencePath:'/tmp/free'}]) {
        assert.throws(()=>api.validatePublicationViewRoute({issueIndex:0,kind:'source-page-view',figureOrdinals:[1],...extra}), /不得/);
    }
});
test('source-page-view still requires unique positive actual ordinal identities', () => {
    for (const ordinals of [[],[1,1],[0],['1'],[-1],[1.5]]) {
        assert.throws(()=>api.validatePublicationViewRoute({issueIndex:0,kind:'source-page-view',figureOrdinals:ordinals}), /序号/);
    }
});
test('explicit complete source page can name only the rejected issue and original figure ordinal', () => {
    const route = { issueIndex: 2, kind: 'source-complete-page', figureOrdinals: [3] };
    assert.equal(api.validatePublicationViewRoute(route), null);
    for (const extra of [{ page: 8 }, { profile: 'complete' }, { cropBox: [0, 0, 200, 500] }]) {
        assert.throws(() => api.validatePublicationViewRoute({ ...route, ...extra }), /不得/);
    }
});
test('cumulative input requires a complete real review surface with no omitted pages', t => {
    const f = fixture(t), codec = require('../scripts/lib/protocol-codec');
    const location = path.join(f.directory, 'conference-publications', 'page-review-batch-failures');
    fs.mkdirSync(location, { recursive: true });
    const files = [
        { path: 'content/paper.md', kind: 'paper', sourceSha256: 'a'.repeat(64) },
        { path: 'content/summary.md', kind: 'aggregate', sourceSha256: 'b'.repeat(64) }
    ];
    const body = { ...codec.recordHeader('conference-page-content-review-batch-failure', 'conference-page-content-review-batch-failure'),
        protocol: 'd'.repeat(64), status: 'blocked',
        pages: [{ path: files[0].path, sha256: files[0].sourceSha256, passed: false,
            stage: 'image', failureKind: 'content', protocol: 'd'.repeat(64), completed: true, failureSha256: 'f'.repeat(64) },
        { path: files[1].path, sha256: files[1].sourceSha256, passed: true }] };
    const save = value => {
        const batchSha256 = hash(JSON.stringify(canonical(value)));
        fs.writeFileSync(path.join(location, batchSha256 + '.json'), JSON.stringify({ ...value, batchSha256 }));
        return batchSha256;
    };
    const incomplete = save({ ...body, pages: [body.pages[0]] });
    assert.throws(() => api.cumulativeReviewBatch(f.directory, { files }, body.protocol, incomplete), /完整/);
    const batchSha = save(body);
    save({ ...body, pages: [{ ...body.pages[0], failureSha256: '2'.repeat(64) }, body.pages[1]] });
    assert.equal(api.cumulativeReviewBatch(f.directory, { files }, body.protocol, batchSha).value.batchSha256, batchSha);
    assert.throws(() => api.cumulativeReviewBatch(f.directory,
        { files: [{ ...files[0], sourceSha256: '0'.repeat(64) }, files[1]] }, body.protocol, batchSha), /完整/);
});
test('archived completion keeps the original figure owner when current completion is different', t => {
    const f = fixture(t), codec = require('../scripts/lib/protocol-codec');
    const { processId, conferenceId } = f.value;
    const directory = path.join(f.directory, 'conference-processes', processId);
    fs.mkdirSync(directory, { recursive: true });
    const make = paperId => {
        const body = { ...codec.recordHeader('conference-process-completion-receipt', 'conference-process-completion-receipt'),
            processId, authority: { conferenceId }, items: [{
                paperId, analysisRunId: '11111111-1111-4111-8111-111111111111',
                sourceProof: {}, analysisProof: {}, pageProof: {}
            }] };
        return { ...body, receiptSha256: hash(JSON.stringify(canonical(body))) };
    };
    const original = make('older'), current = make('newer');
    const archive = 'completion-receipt-' + hash(JSON.stringify(canonical(original))).slice(0, 16) + '.json';
    fs.writeFileSync(path.join(directory, archive), JSON.stringify(original));
    fs.writeFileSync(path.join(directory, 'completion-receipt.json'), JSON.stringify(current));
    const lookup = { processId, conferenceId, completionReceiptSha256: original.receiptSha256 };
    const historical = api.viewOwnerCompletion(f.directory, lookup);
    assert.equal(historical.state.value.items.older.status, 'complete');
    assert.equal(historical.state.sha256, undefined);
    const activeFile = path.join(directory, 'state.json');
    const activeState = { processId, status: 'complete', authority: { conferenceId }, completionReceiptSha256: current.receiptSha256,
        items: { newer: { ...current.items[0], status: 'complete' } } };
    fs.writeFileSync(activeFile, JSON.stringify(activeState));
    const live = api.actualState(f.directory, processId, conferenceId);
    assert.notEqual(live.completion.sha256, historical.completion.sha256);
    assert.doesNotThrow(() => api.assertCompletionOwnerUnchanged(f.directory, processId, conferenceId, historical, { value: lookup }));
    fs.appendFileSync(activeFile, '\n');
    assert.doesNotThrow(() => api.assertCompletionOwnerUnchanged(f.directory, processId, conferenceId, historical, { value: lookup }));
    assert.throws(() => api.assertCompletionOwnerUnchanged(f.directory, processId, conferenceId, live, null), /当前完整state/);
    fs.appendFileSync(path.join(directory, archive), '\n');
    assert.throws(() => api.assertCompletionOwnerUnchanged(f.directory, processId, conferenceId, historical, { value: lookup }), /累计重放期间改变/);
    assert.throws(() => api.viewOwnerCompletion(f.directory, { ...lookup, completionReceiptSha256: 'a'.repeat(64) }), /缺少/);
});
test('prior display uses unchanged signed source pixels, retires omitted ordinals and refuses changed figures', () => {
    const figure = { ordinal: 4, url: 'authenticated:4', sourceDomSha256: 'a'.repeat(64),
        assetSha256: 'b'.repeat(64), assetBytes: 2048, label: 'Figure 5', caption: 'Figure 5. Yes.' };
    const pdf = 'c'.repeat(64);
    const proof = { figureUrl: figure.url, sourceDomSha256: figure.sourceDomSha256, originalReaderPixelSha256: figure.assetSha256,
        imageSize: figure.assetBytes, originalPdfSha256: pdf,
        geometryProof: { figureNumber: 5, originalReaderCaptionSha256: hash(figure.caption) } };
    assert.equal(api.inheritanceDecision(proof, figure, pdf), 'retain');
    assert.equal(api.inheritanceDecision(proof, undefined, pdf), 'retired');
    assert.equal(api.inheritanceDecision(proof, { ...figure, caption: 'changed' }, pdf), 'needs-current-review');
    assert.equal(api.inheritanceDecision(proof, { ...figure, assetSha256: 'd'.repeat(64) }, pdf), 'needs-current-review');
    assert.equal(api.inheritanceDecision(proof, figure, 'd'.repeat(64)), 'needs-current-review');
});
test('second-pass member actually appears as a standalone reviewed image reference', () => {
    const asset = { path: 'test-2026/0123456789ab/figure-2.png' };
    const url = 'https://example.test/' + asset.path;
    assert.equal(api.reviewContainsImage(Buffer.from('[![caption](' + url + ')](' + url + ')'), asset), true);
    assert.equal(api.reviewContainsImage(Buffer.from('[ordinary link](' + url + ')'), asset), false);
    assert.equal(api.reviewContainsImage(Buffer.from('![a](' + url + ')\n![b](' + url + ')'), asset), false);
});
test('upstream image reanalysis disposition requires real old and new CAS, native adoption and original manifest', t => {
    const f = fixture(t), reanalysis = require('../scripts/lib/conference-review-reanalysis');
    const { processId, conferenceId, generationSha256 } = f.value;
    const paperId = 'conference:test:2026:conference-paper-id:one';
    const failure = { paperId, failureSha256: 'f'.repeat(64) };
    const before = { paperId, analysisRunId: '11111111-1111-4111-8111-111111111111',
        analysisProof: { analysisSha256: 'a'.repeat(64) }, pageProof: { contentSha256: 'b'.repeat(64) },
        sourceProof: { pdfSha256: 'c'.repeat(64) } };
    const oldMember = { paperId, previousExecutionId: before.analysisRunId,
        previousAnalysisFileSha256: before.analysisProof.analysisSha256, reviewFailureSha256: failure.failureSha256,
        reason: 'Verify the sealed figure' };
    const manifestFile = path.join(f.directory, 'reanalyze.json');
    const manifestBytes = JSON.stringify({ contract: reanalysis.MANIFEST_CONTRACT, conferenceId, processId,
        baseGenerationSha256: generationSha256, members: [oldMember] });
    fs.writeFileSync(manifestFile, manifestBytes);
    const manifestSha256 = hash(manifestBytes);
    const after = { paperId, analysisRunId: reanalysis.reanalysisExecutionId(processId, paperId, manifestSha256),
        sourceProof: before.sourceProof, analysisProof: { analysisSha256: 'd'.repeat(64) },
        pageProof: { contentSha256: 'e'.repeat(64) } };
    const receiptBody = { contract: reanalysis.RECEIPT_CONTRACT, processId, conferenceId, paperId, manifestFile, manifestSha256,
        reviewFailureSha256: failure.failureSha256, previousExecutionId: before.analysisRunId,
        previousAnalysisFileSha256: before.analysisProof.analysisSha256, newExecutionId: after.analysisRunId,
        previousItem: before, previousItemSha256: hash(JSON.stringify(canonical(before))),
        proof: { analysisProof: after.analysisProof, pageProof: after.pageProof } };
    const receiptSha256 = hash(JSON.stringify(canonical(receiptBody)));
    const directory = path.join(f.directory, 'conference-processes', processId);
    fs.mkdirSync(directory, { recursive: true });
    const receiptFile = 'review-reanalysis-adoption-' + after.analysisRunId + '-111111111111.json';
    fs.writeFileSync(path.join(directory, receiptFile), JSON.stringify({ ...receiptBody, receiptSha256 }));
    after.reviewReanalysisAdoption = { receiptFile, receiptSha256 };
    const input = { route: { adoptionReceiptFile: receiptFile, adoptionReceiptSha256: receiptSha256 },
        failure, base: f, before, after, runtimeRoot: f.directory, historical: false };
    assert.equal(api.verifyReviewReanalysisRoute(input).length, 2);
    // Same adopted analysisRunId + analysisProof after a 0-LLM postprocess re-render (e.g. KaTeX sanitizer)
    // updates pageProof.contentSha256/manifestSha256 while preserving pagePath and staying distinct from before.
    const rerenderedBefore = { ...before, pageProof: { contentSha256: 'b'.repeat(64), manifestSha256: '1'.repeat(64), pagePath: 'content/posts/one.md' } };
    const adoptedPageProof = { contentSha256: 'e'.repeat(64), manifestSha256: '2'.repeat(64), pagePath: 'content/posts/one.md' };
    const rerenderedReceiptBody = { ...receiptBody, previousItem: rerenderedBefore,
        previousItemSha256: hash(JSON.stringify(canonical(rerenderedBefore))),
        proof: { analysisProof: after.analysisProof, pageProof: adoptedPageProof } };
    const rerenderedReceiptSha = hash(JSON.stringify(canonical(rerenderedReceiptBody)));
    const rerenderedReceiptFile = 'review-reanalysis-adoption-' + after.analysisRunId + '-222222222222.json';
    fs.writeFileSync(path.join(directory, rerenderedReceiptFile), JSON.stringify({ ...rerenderedReceiptBody, receiptSha256: rerenderedReceiptSha }));
    const rerenderedAfter = { ...after,
        pageProof: { contentSha256: '9'.repeat(64), manifestSha256: '8'.repeat(64), pagePath: 'content/posts/one.md' },
        reviewReanalysisAdoption: { receiptFile: rerenderedReceiptFile, receiptSha256: rerenderedReceiptSha } };
    const rerenderedInput = { route: { adoptionReceiptFile: rerenderedReceiptFile, adoptionReceiptSha256: rerenderedReceiptSha },
        failure, base: f, before: rerenderedBefore, after: rerenderedAfter, runtimeRoot: f.directory, historical: false };
    assert.equal(api.verifyReviewReanalysisRoute(rerenderedInput).length, 2);
    assert.throws(() => api.verifyReviewReanalysisRoute({ ...rerenderedInput,
        after: { ...rerenderedAfter, pageProof: { ...rerenderedAfter.pageProof, pagePath: 'content/posts/other.md' } } }), /原拒稿/);
    assert.throws(() => api.verifyReviewReanalysisRoute({ ...rerenderedInput,
        after: { ...rerenderedAfter, pageProof: { ...rerenderedAfter.pageProof, contentSha256: rerenderedBefore.pageProof.contentSha256 } } }), /原拒稿/);
    assert.throws(() => api.verifyReviewReanalysisRoute({ ...rerenderedInput,
        after: { ...rerenderedAfter, analysisProof: { analysisSha256: '7'.repeat(64) } } }), /原拒稿/);
    assert.throws(() => api.verifyReviewReanalysisRoute({ ...input,
        failure: { ...failure, failureSha256: '1'.repeat(64) } }), /原拒稿/);
    assert.throws(() => api.verifyReviewReanalysisRoute({ ...input,
        after: { ...after, reviewReanalysisAdoption: null } }), /未采纳/);
    fs.writeFileSync(manifestFile, manifestBytes + '\n');
    assert.throws(() => api.verifyReviewReanalysisRoute(input), /真失败/);
});

test('normal public input cannot inject historical baseline or maintenance authority as JSON', () => {
    for (const extra of [{maintenanceHandle:{}}, {baselineState:{}}, {history:true}]) {
        assert.throws(()=>api.operation({runtimeRoot:'/unused',conferenceId:'test-2026',processId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',manifestPath:'/unused.json',expectedGenerationSha256:'a'.repeat(64),...extra}, false), /未知字段/);
    }
});
test('history replay bridge is synchronous and confined to expected existing derivation', () => {
    const exported = testModule.exports;
    assert.throws(()=>exported.replayPublicationFigureCropsForMaintenance({}, {}), /私有能力/);
    assert.throws(()=>exported.replayPublicationFigureCropsForMaintenance({expectedDerivation:{}}, null), /私有能力/);
    assert.equal(exported.replayPublicationFigureCropsForMaintenance.constructor.name, 'Function');
});

test('private cache outcome is deeply immutable rather than a mutable permission object', () => {
    const original={derivations:[{sha256:'a'.repeat(64)}]}, frozen=api.freezeData(structuredClone(original));
    assert.ok(Object.isFrozen(frozen));assert.ok(Object.isFrozen(frozen.derivations));assert.ok(Object.isFrozen(frozen.derivations[0]));
    assert.throws(()=>{frozen.derivations[0].sha256='b'.repeat(64);}, TypeError);
    original.derivations[0].sha256='c'.repeat(64);
    assert.equal(frozen.derivations[0].sha256,'a'.repeat(64));
});
