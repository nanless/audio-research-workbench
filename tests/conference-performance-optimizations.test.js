'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const acqExt = require('../scripts/lib/official-conference-acquisition-extended.js');
const discovery = require('../scripts/lib/conference-discovery.js');
const filter = require('../scripts/lib/conference-filter.js');
const staging = require('../scripts/lib/conference-staging.js');
const processApi = require('../scripts/lib/conference-process.js');
const postprocess = require('../scripts/lib/conference-postprocess.js');
const publicationFiles = require('../scripts/lib/publication-file-primitives.js');
const workflowFiles = require('../scripts/lib/workflow-implementation-files.js');
const migration = require('../scripts/migrate-conference-process.js');
const stagePool = require('../scripts/lib/conference-complete-stage-pool.js');
const adapter = require('../scripts/lib/conference-analysis-adapter.js');
const codec = require('../scripts/lib/protocol-codec');
const utils = require('../scripts/utils.js');
const engine = require('../scripts/analysis-engine.js');
const paperIdentity = require('../scripts/lib/paper-identity.js');
const extractionFixture = require('./helpers/conference-extraction-fixture.js');
const evidenceFixture = require('./helpers/conference-filter-evidence-fixture.js');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const STAMP = '2026-10-15T00:00:00.000Z';
const SAMPLE_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

function executionIdentity() {
    const analysisConfig = Object.fromEntries(processApi.DEEP_EXECUTION_LIMIT_FIELDS
        .map(field => [field, /Temperature$/.test(field) ? 0.1 : 1000]));
    return processApi.deepExecutionConfigIdentity({
        env: {
            PAPER_ANALYZER_MODEL: 'muse-spark-1.3-contributor',
            PAPER_ANALYZER_ENDPOINT: 'https://opencode.ai/zen/go/v1',
            PD_OPENAI_RESPONSES_REASONING_EFFORT: 'low',
            PD_OPENAI_RESPONSES_STREAM: '1'
        },
        analysisConfig,
        secondaryModelConfig: {},
        utilsApi: utils
    });
}

function makeTmpDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeResponse(status, body, contentType) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    return {
        status,
        headers: { get: name => (name.toLowerCase() === 'content-type' ? contentType : null) },
        async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
    };
}

test('parseEmnlpCatalogHtml 与 parseDcaseProceedingsHtml 预索引 Map 与直接回退解析结果完全一致', () => {
    const emnlpHtml = `
      <!doctype html><html><body>
        <p class="d-sm-flex align-items-stretch">
          <span class="d-block">
            <strong><a class="align-middle" href="/2026.emnlp-main.1/">Speech Codec Tokenization</a></strong><br>
            <a href="/people/alice-smith/">Alice Smith</a> | <a href="/people/bob-lee/">Bob Lee</a>
          </span>
        </p>
        <div class="card collapse abstract-collapse" id="abstract-2026--emnlp-main--1">
          <div class="card-body">Indexed abstract for main paper 1.</div>
        </div>
        <div class="d-sm-flex align-items-stretch">
          <span class="d-block">
            <strong><a href="/2026.emnlp-main.2/">Sibling Fallback Abstract Paper</a></strong><br>
            <a href="/people/carol-ng/">Carol Ng</a>
          </span>
        </div>
        <div class="abstract-collapse">
          <div class="card-body">Adjacent sibling abstract fallback.</div>
        </div>
        <p class="d-sm-flex align-items-stretch">
          <span class="d-block">
            <strong><a class="align-middle" href="/2026.emnlp-main.3/">Non-collapse Container Abstract</a></strong><br>
            <a href="/people/dan-wu/">Dan Wu</a>
          </span>
        </p>
        <section id="abstract-2026--emnlp-main--3">
          <div class="card-body">Section container abstract text.</div>
        </section>
      </body></html>
    `;
    const parsedEmnlp = acqExt.parseEmnlpCatalogHtml(emnlpHtml, acqExt.providerFor('emnlp-2026'));
    assert.equal(parsedEmnlp.papers.length, 3);
    assert.equal(parsedEmnlp.papers.find(p => p.id === '2026.emnlp-main.1').abstract, 'Indexed abstract for main paper 1.');
    assert.equal(parsedEmnlp.papers.find(p => p.id === '2026.emnlp-main.2').abstract, 'Adjacent sibling abstract fallback.');
    assert.equal(parsedEmnlp.papers.find(p => p.id === '2026.emnlp-main.3').abstract, 'Section container abstract text.');

    const dcaseHtml = `
      <!doctype html><html><body>
        <div class="row">
          <h4><strong>Audio Event Detection One</strong></h4>
          <p><em>Alice Example; Bob Example</em></p>
          <span class="item-tag">P1-1</span>
          <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Example_11.pdf">PDF</a>
          <a href="#collapse-11">Abstract</a>
        </div>
        <div id="collapse-11" class="collapse"><div class="panel-body"><p class="text-justify">First DCASE abstract via href.</p></div></div>
        <div class="row">
          <h4><strong>Audio Event Detection Two</strong></h4>
          <p><em>Carol Example</em></p>
          <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Example_22.pdf">PDF</a>
          <button data-target="#collapse-22">Abstract</button>
        </div>
        <div id="collapse-22" class="collapse"><div class="panel-body"><p>Second DCASE abstract via data-target.</p></div></div>
        <div class="row">
          <h4><strong>Audio Event Detection Three</strong></h4>
          <p><em>Dan Example</em></p>
          <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Example_33.pdf">PDF</a>
          <div class="collapse"><div class="panel-body">Inline fallback abstract.</div></div>
        </div>
      </body></html>
    `;
    const parsedDcase = acqExt.parseDcaseProceedingsHtml(dcaseHtml, acqExt.providerFor('dcase-2026'));
    assert.equal(parsedDcase.papers.length, 3);
    assert.equal(parsedDcase.papers.find(p => p.id === 'dcase2026-11').abstract, 'First DCASE abstract via href.');
    assert.equal(parsedDcase.papers.find(p => p.id === 'dcase2026-22').abstract, 'Second DCASE abstract via data-target.');
    assert.equal(parsedDcase.papers.find(p => p.id === 'dcase2026-33').abstract, 'Inline fallback abstract.');
});

test('verifyAcquisition 返回非可枚举 replayed/pdfReceiptSet，validateAcquisitionReceiptBinding 复用并保持篡改拦截', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-perf-verify-');
    const provider = acqExt.providerFor('dcase-2026');
    const dcaseHtml = `
      <!doctype html><html><body>
        <div class="row">
          <h4><strong>Acoustic Scene Robustness</strong></h4>
          <p><em>Alice Example; Bob Example</em></p>
          <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Example_10.pdf">PDF</a>
          <a href="#collapse-10">Abstract</a>
        </div>
        <div id="collapse-10" class="collapse"><div class="panel-body"><p class="text-justify">Robust scene analysis.</p></div></div>
        <div class="row">
          <h4><strong>Sound Event Localization</strong></h4>
          <p><em>Carol Example</em></p>
          <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Example_20.pdf">PDF</a>
          <a href="#collapse-20">Abstract</a>
        </div>
        <div id="collapse-20" class="collapse"><div class="panel-body"><p class="text-justify">Localization in reverberant rooms.</p></div></div>
      </body></html>
    `;
    const dcaseDir = path.join(tmpRoot, 'dcase-2026');
    const deps = {
        fetch: async url => {
            if (url === provider.indexUrl) return makeResponse(200, dcaseHtml, 'text/html; charset=utf-8');
            if (url.endsWith('.pdf')) return makeResponse(200, SAMPLE_PDF, 'application/pdf');
            return makeResponse(404, 'not found', 'text/plain');
        }
    };
    await acqExt.acquireCatalog({ providerId: 'dcase-2026', outputRoot: dcaseDir, apply: true }, deps);
    const incomplete = acqExt.verifyAcquisition({ providerId: 'dcase-2026', outputRoot: dcaseDir });
    assert.equal(incomplete.complete, false);
    assert.equal(incomplete.pdfReceiptSet, null);
    assert.ok(incomplete.replayed);

    await acqExt.downloadPapers({ providerId: 'dcase-2026', outputRoot: dcaseDir, apply: true }, deps);
    const verified = acqExt.verifyAcquisition({ providerId: 'dcase-2026', outputRoot: dcaseDir });
    assert.equal(verified.complete, true);
    assert.ok(verified.replayed);
    assert.equal(verified.pdfReceiptSet.length, 2);
    // Non-enumerable: JSON output for CLI remains compact and unchanged
    const serialized = JSON.parse(JSON.stringify(verified));
    assert.equal('replayed' in serialized, false);
    assert.equal('pdfReceiptSet' in serialized, false);

    // Verify bit-for-bit parity with manual replayPdfReceipt calculation
    const expectedPdfReceiptSet = verified.replayed.metadata.papers.map(paper => {
        const receipt = acqExt.replayPdfReceipt(verified.replayed, paper);
        const receiptFile = path.join(verified.replayed.paths.receipts, `${paper.id}.json`);
        return { paperId: paper.id, receiptSha256: receipt.receiptSha256, receiptFileSha256: acqExt.sha256(fs.readFileSync(receiptFile)) };
    });
    assert.deepEqual(verified.pdfReceiptSet, expectedPdfReceiptSet);

    // Count calls inside discoverConference + loadDiscoveryHandle: extended path should NOT call replayCatalog/replayPdfReceipt again
    const origReplayCatalog = acqExt.replayCatalog;
    const origReplayPdfReceipt = acqExt.replayPdfReceipt;
    const origVerify = acqExt.verifyAcquisition;
    let verifyCalls = 0;
    let directReplayCatalogCalls = 0;
    let directReplayPdfCalls = 0;
    try {
        acqExt.verifyAcquisition = (...args) => { verifyCalls += 1; return origVerify(...args); };
        acqExt.replayCatalog = (...args) => { directReplayCatalogCalls += 1; return origReplayCatalog(...args); };
        acqExt.replayPdfReceipt = (...args) => { directReplayPdfCalls += 1; return origReplayPdfReceipt(...args); };
        const disc = discovery.discoverConference({
            adapter: 'official-proceedings', year: 2026, conferenceId: 'dcase-2026',
            metadataFile: path.join(dcaseDir, 'metadata.json'), pdfRoot: dcaseDir, acquisitionRoot: dcaseDir
        });
        assert.equal(verifyCalls, 1, 'discoverConference should call verifyAcquisition once');
        assert.equal(directReplayCatalogCalls, 0, 'discoverConference should reuse verified.replayed');
        assert.equal(directReplayPdfCalls, 0, 'discoverConference should reuse verified.pdfReceiptSet');

        const catalogFile = path.join(tmpRoot, 'catalog.json');
        const reportFile = path.join(tmpRoot, 'report.json');
        fs.writeFileSync(catalogFile, discovery.canonicalBytes(disc.manifest), { mode: 0o600 });
        fs.writeFileSync(reportFile, discovery.canonicalBytes(disc.report), { mode: 0o600 });

        verifyCalls = 0;
        discovery.loadDiscoveryHandle(catalogFile, reportFile);
        assert.equal(verifyCalls, 1, 'loadDiscoveryHandle should call verifyAcquisition once');
        assert.equal(directReplayCatalogCalls, 0, 'loadDiscoveryHandle should reuse verified.replayed');
        assert.equal(directReplayPdfCalls, 0, 'loadDiscoveryHandle should reuse verified.pdfReceiptSet');

        // Tampering a PDF byte must still be rejected immediately
        const targetPdf = path.join(dcaseDir, 'pdfs', 'dcase2026-10.pdf');
        fs.writeFileSync(targetPdf, Buffer.concat([SAMPLE_PDF, Buffer.from('\n%tampered\n')]), { mode: 0o600 });
        assert.throws(() => discovery.loadDiscoveryHandle(catalogFile, reportFile), /不匹配|PDF/);
    } finally {
        acqExt.verifyAcquisition = origVerify;
        acqExt.replayCatalog = origReplayCatalog;
        acqExt.replayPdfReceipt = origReplayPdfReceipt;
    }
});

test('StateDigestChain 跨块（>256 篇）、乱序更新、块边界与 Unicode 原因保持逐字节 SHA 一致并拦截篡改', () => {
    const count = 550; // spans 3 blocks of 256 (0..255, 256..511, 512..549)
    const paperIds = [];
    for (let i = 0; i < count; i += 1) {
        const prefix = i % 7 === 0 ? 'DRiffusion' : i % 7 === 1 ? 'Demo2Tutorial' : 'paper';
        paperIds.push(`conference:emnlp:2026:acl-id:${prefix}-${String(i).padStart(4, '0')}`);
    }
    paperIds.sort((a, b) => a.localeCompare(b));

    const decisions = {};
    for (const paperId of paperIds) {
        decisions[paperId] = {
            sourceSha256: sha256(`src:${paperId}`),
            status: 'pending',
            reason: null,
            responseSha256: null,
            usage: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
        };
    }
    const header = codec.recordHeader(filter.CONTRACT, 'conference-filter');
    const filterId = '11111111-1111-4111-8111-111111111111';
    const candidateSetSha256 = filter.stableHash(paperIds.map(paperId => ({ paperId, sourceSha256: decisions[paperId].sourceSha256 })));
    const evidence = {
        runId: '22222222-2222-4222-8222-222222222222',
        catalogSha256: sha256('ev-cat'),
        reportSha256: sha256('ev-rep'),
        stateSha256: sha256('ev-state'),
        memberSetSha256: sha256('ev-members'),
        locator: {
            ...codec.recordHeader(codec.contract('conference-abstract-locator'), 'conference-abstract-locator'),
            implementationSha256: sha256('locator-impl')
        }
    };
    const inputCore = {
        discoveryContract: discovery.CONTRACT,
        conferenceId: 'emnlp-2026',
        catalogSha256: sha256('cat'),
        candidateSetSha256,
        filterPolicySha256: filter.LLM_FILTER_POLICY_SHA256,
        promptSha256: filter.LLM_FILTER_PROMPT_SHA256,
        model: 'fixture-model',
        endpointProtocol: 'openai-responses',
        endpointIdentitySha256: sha256('endpoint'),
        tagCatalogSha256: sha256('tags'),
        evidenceCatalogContract: codec.contract('conference-filter-evidence-catalog'),
        specSha256: sha256('spec'),
        evidence
    };
    const input = { ...inputCore, inputSha256: filter.stableHash(inputCore) };
    const state = {
        ...header,
        filterId,
        createdAt: STAMP,
        input,
        decisions,
        completion: {
            total: count,
            included: 0,
            excluded: 0,
            pending: count,
            failed: 0,
            status: 'pending',
            decisionSetSha256: filter.stableHash(decisions)
        },
        attempts: []
    };
    state.stateSha256 = filter.stateDigest(state);

    // Exercise block boundaries (0, 255, 256, 257, 511, 512, 549), out-of-order updates, failed->included retry, and UTF-8 reasons
    const indices = [256, 0, 512, 255, 257, 511, 549, 10, 300, 10];
    let step = 0;
    for (const idx of indices) {
        step += 1;
        const paperId = paperIds[idx];
        const priorStateSha256 = state.stateSha256;
        const fromStatus = state.decisions[paperId].status;
        const isRetryTarget = idx === 10 && fromStatus === 'pending';
        const toStatus = isRetryTarget ? 'failed' : (step % 2 === 0 ? 'included' : 'excluded');
        const reason = `中文理由-${step}-αβγ-${toStatus}`;
        const responseSha256 = toStatus === 'failed' ? null : sha256(`resp:${step}`);
        const usage = isRetryTarget
            ? { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 }
            : { requests: fromStatus === 'failed' ? 2 : 0, inputTokens: fromStatus === 'failed' ? 25 : 0,
                outputTokens: fromStatus === 'failed' ? 12 : 0, totalTokens: fromStatus === 'failed' ? 37 : 0 };
        const result = { status: toStatus, reason, responseSha256, usage };
        const operationId = `00000000-0000-4000-8000-${String(step).padStart(12, '0')}`;
        const patch = { operationId, expectedStateSha256: priorStateSha256, paperId, result };
        const patchSha256 = filter.stableHash(patch);
        state.decisions[paperId] = { sourceSha256: state.decisions[paperId].sourceSha256, ...result };
        const counts = { included: 0, excluded: 0, pending: 0, failed: 0 };
        for (const d of Object.values(state.decisions)) counts[d.status] += 1;
        state.completion = {
            total: count,
            ...counts,
            status: counts.pending === 0 && counts.failed === 0 ? 'complete' : 'pending',
            decisionSetSha256: filter.stableHash(state.decisions)
        };
        const attempt = {
            operationId,
            paperId,
            fromStatus,
            toStatus,
            reason,
            responseSha256,
            usage,
            recordedAt: new Date(Date.parse(STAMP) + step * 1000).toISOString(),
            priorStateSha256,
            nextStateSha256: '',
            patchSha256,
            patch,
            decisionArtifactName: `decision-${step}.json`,
            decisionArtifactSha256: sha256(`art:${step}`),
            decisionArtifactFileSha256: sha256(`art-file:${step}`)
        };
        state.attempts.push(attempt);
        const expectedDigest = filter.stateDigest(state);
        state.stateSha256 = expectedDigest;
        attempt.nextStateSha256 = expectedDigest;
    }

    const checked = filter.assertFilterState(state);
    assert.equal(checked.stateSha256, state.stateSha256);
    assert.equal(checked.completion.decisionSetSha256, state.completion.decisionSetSha256);

    // Tamper middle attempt nextStateSha256 -> must throw
    const tampered = structuredClone(state);
    tampered.attempts[4].nextStateSha256 = '0'.repeat(64);
    assert.throws(() => filter.assertFilterState(tampered), /nextStateSha256|state SHA/);
});

test('loadSelectionHandle 与 readFilter 保持完整防篡改检查并消除重复读取', t => {
    const root = makeTmpDir(t, 'conf-perf-filter-');
    const catalogDir = path.join(root, 'catalogs');
    const reportDir = path.join(root, 'reports');
    const pdfRoot = path.join(root, 'pdfs');
    const filterRoot = path.join(root, 'filters');
    for (const d of [catalogDir, reportDir, pdfRoot, filterRoot]) fs.mkdirSync(d, { mode: 0o700 });

    const records = ['100', '200'].map(value => ({ arnumber: value, title: `Filter Perf ${value}` }));
    const metadataFile = path.join(root, 'metadata.json');
    fs.writeFileSync(metadataFile, JSON.stringify(records), { mode: 0o600 });
    for (const r of records) fs.writeFileSync(path.join(pdfRoot, `${r.title}.pdf`), extractionFixture.buildPdf(r.title), { mode: 0o600 });
    const { manifest, report } = discovery.discoverConference({ adapter: 'icassp', year: 2026, metadataFile, pdfRoot });
    const catalogFile = path.join(catalogDir, 'catalog.json');
    const reportFile = path.join(reportDir, 'report.json');
    fs.writeFileSync(catalogFile, discovery.canonicalBytes(manifest), { mode: 0o600 });
    fs.writeFileSync(reportFile, discovery.canonicalBytes(report), { mode: 0o600 });
    const discoveryHandle = discovery.loadDiscoveryHandle(catalogFile, reportFile);

    const filterId = '33333333-3333-4333-8333-333333333333';
    const { evidenceHandle } = evidenceFixture.createEvidenceHandle({ root, discoveryHandle, now: STAMP });
    let state = filter.prepareFilter({
        filterRoot, discoveryHandle, evidenceHandle,
        spec: evidenceFixture.createFilterSpec({ discoveryHandle, evidenceHandle,
            overrides: { model: 'fixture-model', endpointIdentitySha256: sha256('endpoint') } }),
        filterId, now: STAMP
    });
    for (const [idx, val] of ['100', '200'].entries()) {
        const paperId = paperIdentity.canonicalConferencePaperId({ id: 'icassp-2026', year: 2026 }, { type: 'icassp-arnumber', value: val });
        const status = idx === 0 ? 'included' : 'excluded';
        const artifact = filter.buildDecisionArtifact({
            state, paperId, operationId: `44444444-4444-4444-8444-00000000000${idx + 1}`,
            actor: { type: 'manual', id: 'reviewer' }, model: null, endpointProtocol: 'manual',
            requestBytes: `req-${val}`, responseBytes: `res-${val}`, status, reason: `${status} ok`, usage: {}, now: STAMP
        });
        const filename = filter.writeDecisionArtifact({ filterRoot, filterId, decisionName: `decision-${val}.json`, artifact });
        state = filter.applyDecision({ filterRoot, filterId, decisionHandle: filter.loadDecisionHandle(filename), owner: 'test', now: STAMP });
    }

    const selectionHandle = filter.loadSelectionHandle(filterRoot, filterId, discoveryHandle);
    const snap = filter.selectionHandleSnapshot(selectionHandle);
    assert.equal(snap.included.length, 1);

    // Tamper selection-receipt.json -> must be rejected by loadSelectionHandle
    const receiptFile = path.join(filterRoot, filterId, 'selection-receipt.json');
    const origReceiptBytes = fs.readFileSync(receiptFile);
    const badReceipt = JSON.parse(origReceiptBytes.toString('utf8'));
    badReceipt.included = [];
    fs.writeFileSync(receiptFile, JSON.stringify(badReceipt, null, 2) + '\n', { mode: 0o600 });
    assert.throws(() => filter.loadSelectionHandle(filterRoot, filterId, discoveryHandle), /selection receipt/);
    fs.writeFileSync(receiptFile, origReceiptBytes, { mode: 0o600 });

    // Symlink in decisions/ -> must still be rejected by hoisted safeDirectory + safeDirectJsonInVerifiedDir
    const decFile = path.join(filterRoot, filterId, 'decisions', 'decision-100.json');
    const decBackup = path.join(root, 'decision-100-outside.json');
    fs.renameSync(decFile, decBackup);
    fs.symlinkSync(decBackup, decFile);
    assert.throws(() => filter.loadSelectionHandle(filterRoot, filterId, discoveryHandle), /unsafe/);
});

test('conference-process 与 conference-staging 使用批量 replayDiscoveryMembers 并保留单成员回退与篡改检查', t => {
    const root = makeTmpDir(t, 'conf-perf-bulk-replay-');
    const catalogDir = path.join(root, 'catalogs');
    const reportDir = path.join(root, 'reports');
    const pdfRoot = path.join(root, 'pdfs');
    const filterRoot = path.join(root, 'filters');
    const sourceRoot = path.join(root, 'sources');
    for (const d of [catalogDir, reportDir, pdfRoot, filterRoot, sourceRoot]) fs.mkdirSync(d, { mode: 0o700 });

    const records = ['100', '200'].map(value => ({ arnumber: value, title: `Bulk Paper ${value}` }));
    const metadataFile = path.join(root, 'metadata.json');
    fs.writeFileSync(metadataFile, JSON.stringify(records), { mode: 0o600 });
    for (const r of records) fs.writeFileSync(path.join(pdfRoot, `${r.title}.pdf`), extractionFixture.buildPdf(r.title), { mode: 0o600 });
    const { manifest, report } = discovery.discoverConference({ adapter: 'icassp', year: 2026, metadataFile, pdfRoot });
    const catalogFile = path.join(catalogDir, 'catalog.json');
    const reportFile = path.join(reportDir, 'report.json');
    fs.writeFileSync(catalogFile, discovery.canonicalBytes(manifest), { mode: 0o600 });
    fs.writeFileSync(reportFile, discovery.canonicalBytes(report), { mode: 0o600 });
    const discoveryHandle = discovery.loadDiscoveryHandle(catalogFile, reportFile);

    const filterId = '55555555-5555-4555-8555-555555555555';
    const { evidenceHandle } = evidenceFixture.createEvidenceHandle({ root, discoveryHandle, now: STAMP });
    let state = filter.prepareFilter({
        filterRoot, discoveryHandle, evidenceHandle,
        spec: evidenceFixture.createFilterSpec({ discoveryHandle, evidenceHandle,
            overrides: { model: 'fixture-model', endpointIdentitySha256: sha256('endpoint') } }),
        filterId, now: STAMP
    });
    for (const [idx, val] of ['100', '200'].entries()) {
        const paperId = paperIdentity.canonicalConferencePaperId({ id: 'icassp-2026', year: 2026 }, { type: 'icassp-arnumber', value: val });
        const artifact = filter.buildDecisionArtifact({
            state, paperId, operationId: `66666666-6666-4666-8666-00000000000${idx + 1}`,
            actor: { type: 'manual', id: 'reviewer' }, model: null, endpointProtocol: 'manual',
            requestBytes: `req-${val}`, responseBytes: `res-${val}`, status: 'included', reason: 'included ok', usage: {}, now: STAMP
        });
        const filename = filter.writeDecisionArtifact({ filterRoot, filterId, decisionName: `decision-${val}.json`, artifact });
        state = filter.applyDecision({ filterRoot, filterId, decisionHandle: filter.loadDecisionHandle(filename), owner: 'test', now: STAMP });
    }
    const selectionHandle = filter.loadSelectionHandle(filterRoot, filterId, discoveryHandle);

    // Prepare extraction receipts for both members
    const members = [];
    for (const val of ['100', '200']) {
        const sourceIdentity = `icassp-arnumber:${val}`;
        const replay = discovery.replayDiscoveryMember(discoveryHandle, sourceIdentity);
        const snap = discovery.discoveryHandleSnapshot(discoveryHandle);
        const pdf = fs.readFileSync(path.join(snap.candidateManifest.pdfRoot, replay.match.candidates[0].path));
        const ext = extractionFixture.runProductionExtraction({
            sourceRoot, value: val, pdfBytes: pdf, stamp: STAMP,
            discoveryBinding: {
                catalogSha256: replay.catalogSha256,
                metadataSnapshotSha256: replay.metadataSnapshotSha256,
                metadataIndex: replay.metadataIndex,
                metadataRecordSha256: replay.metadataRecordSha256
            }
        });
        members.push({ paperId: ext.paperId, sourceIdentity: ext.sourceIdentity, receiptName: ext.receiptName });
    }
    members.sort((a, b) => a.paperId.localeCompare(b.paperId));
    const extractionManifest = {
        ...codec.recordHeader(staging.EXTRACTION_CONTRACT, 'conference-reviewed-extraction'),
        conference: { id: 'icassp-2026', year: 2026 },
        review: { actor: 'reviewer', reviewedAt: STAMP },
        members,
        membersSha256: staging.stableHash(members)
    };
    const extractionBytes = staging.canonicalBytes(extractionManifest);

    // Count bulk vs single replay calls during bindInputs & loadStagingHandle(replay:true)
    const origBulk = discovery.replayDiscoveryMembers;
    const origSingle = discovery.replayDiscoveryMember;
    let bulkCalls = 0;
    let singleCalls = 0;
    try {
        discovery.replayDiscoveryMembers = (...args) => { bulkCalls += 1; return origBulk(...args); };
        discovery.replayDiscoveryMember = (...args) => { singleCalls += 1; return origSingle(...args); };
        const staged = staging.bindInputs({
            selectionHandle, discoveryHandle, extractionManifest,
            extractionFileSha256: sha256(extractionBytes),
            extractionSourceRoot: sourceRoot, importManifestName: 'import.json', replay: false
        });
        assert.equal(bulkCalls, 1, 'bindInputs should call replayDiscoveryMembers once');
        assert.equal(singleCalls, 0, 'bindInputs should not fall back to per-member replayDiscoveryMember');

        const stagingRoot = path.join(root, 'staging');
        fs.mkdirSync(stagingRoot, { mode: 0o700 });
        const written = staging.writeStagingBundle({
            stagingRoot, importManifestName: 'import.json', receiptName: 'receipt.json', staged
        });
        bulkCalls = 0;
        singleCalls = 0;
        staging.loadStagingHandle(written.importFile, written.receiptFile, selectionHandle, discoveryHandle, sourceRoot, { replay: true });
        assert.equal(bulkCalls, 1, 'replayStagingSources should call replayDiscoveryMembers once');
        assert.equal(singleCalls, 0, 'replayStagingSources should not call per-member replayDiscoveryMember');

        // Tamper metadata.json -> must still fail with CONFERENCE_STAGING_INTEGRITY
        const origMeta = fs.readFileSync(metadataFile);
        fs.writeFileSync(metadataFile, JSON.stringify([{ arnumber: '100', title: 'Tampered' }]), { mode: 0o600 });
        assert.throws(
            () => staging.loadStagingHandle(written.importFile, written.receiptFile, selectionHandle, discoveryHandle, sourceRoot, { replay: true }),
            error => error.code === 'CONFERENCE_STAGING_INTEGRITY' && /discovery metadata record cannot be replayed/.test(error.message)
        );
        fs.writeFileSync(metadataFile, origMeta, { mode: 0o600 });
    } finally {
        discovery.replayDiscoveryMembers = origBulk;
        discovery.replayDiscoveryMember = origSingle;
    }

    // Verify conference-process loadAuthority uses replayDiscoveryMembers once when available, and falls back when omitted
    const tagCatalogFile = path.resolve(__dirname, '../config/tag-catalog.json');
    const makeMockDeps = (withBulk) => {
        let bulk = 0;
        let single = 0;
        const officialDiscovery = {
            catalogSha256: sha256('cat'),
            reportSha256: sha256('rep'),
            candidateManifest: { adapter: 'official-proceedings', conference: { id: 'emnlp-2026', year: 2026 }, pdfRoot: root, metadataSnapshot: { file: metadataFile, sha256: sha256('m') } }
        };
        const fakeSelection = {
            conferenceId: 'emnlp-2026',
            filterPolicySha256: sha256('pol'),
            selectionReceiptSha256: sha256('sel'),
            selectedMemberSetSha256: sha256('set'),
            included: [
                { paperId: 'p1', sourceIdentity: 'id:1' },
                { paperId: 'p2', sourceIdentity: 'id:2' }
            ]
        };
        const replayedList = fakeSelection.included.map(item => ({
            sourceIdentity: item.sourceIdentity,
            match: { kind: 'exact', candidates: [{ path: `${item.paperId}.pdf`, sha256: sha256(item.paperId) }] }
        }));
        const mockDiscovery = {
            loadDiscoveryHandle: () => ({}),
            discoveryHandleSnapshot: () => officialDiscovery,
            replayDiscoveryMember: (_h, sid) => { single += 1; return replayedList.find(r => r.sourceIdentity === sid); },
            ...(withBulk ? { replayDiscoveryMembers: () => { bulk += 1; return replayedList; } } : {})
        };
        const deps = {
            files: {
                conferenceDiscoveryCatalogDir: catalogDir,
                conferenceDiscoveryReportDir: reportDir,
                conferenceFiltersDir: filterRoot,
                tagCatalogFile
            },
            discovery: mockDiscovery,
            filter: { loadSelectionHandle: () => ({}), selectionHandleSnapshot: () => fakeSelection },
            ledger: { readRegularJson: file => ({ value: JSON.parse(fs.readFileSync(file, 'utf8')), sha256: sha256(fs.readFileSync(file)) }) },
            implementationSha256: () => sha256('impl'),
            deepExecutionConfigIdentity: () => executionIdentity()
        };
        return { deps, counts: () => ({ bulk, single }) };
    };

    const withBulk = makeMockDeps(true);
    processApi.loadAuthority({ catalogName: 'c.json', reportName: 'r.json', filterId }, withBulk.deps);
    assert.deepEqual(withBulk.counts(), { bulk: 1, single: 0 });

    const withoutBulk = makeMockDeps(false);
    processApi.loadAuthority({ catalogName: 'c.json', reportName: 'r.json', filterId }, withoutBulk.deps);
    assert.deepEqual(withoutBulk.counts(), { bulk: 0, single: 2 });
});

test('conference-postprocess implementationFingerprint 缓存命中跳过 closure 扫描，文件或 protocols 目录变动即完整回退', () => {
    const baseline = postprocess.implementationFingerprint();
    const origCollect = workflowFiles.collectWorkflowImplementationFiles;
    const origRead = publicationFiles.readRegular;
    const origReaddir = fs.readdirSync;
    let collectCalls = 0;
    let readCalls = 0;
    try {
        workflowFiles.collectWorkflowImplementationFiles = (...args) => { collectCalls += 1; return origCollect(...args); };
        publicationFiles.readRegular = (...args) => { readCalls += 1; return origRead(...args); };

        // Warm call: must NOT call collectWorkflowImplementationFiles, MUST still re-read & hash files, and return deep clone
        const second = postprocess.implementationFingerprint();
        assert.equal(collectCalls, 0, 'unchanged call should use cached file list without re-running collectWorkflowImplementationFiles');
        assert.ok(readCalls > 10, 'cached fast path must still re-read and hash every file');
        assert.deepEqual(second, baseline);
        second.implementationSha256 = '0'.repeat(64);
        assert.equal(postprocess.implementationFingerprint().implementationSha256, baseline.implementationSha256, 'mutating returned object must not corrupt cache');

        // File SHA mutation -> must fall back to full collectWorkflowImplementationFiles and produce updated SHA
        const rulesPath = path.resolve(__dirname, '../scripts/lib/validation-rules.json');
        publicationFiles.readRegular = (file, ...args) => {
            readCalls += 1;
            const res = origRead(file, ...args);
            if (path.resolve(file) !== rulesPath) return res;
            const bytes = Buffer.concat([res.bytes, Buffer.from('\n ')]);
            return { ...res, bytes, sha256: sha256(bytes) };
        };
        const mutated = postprocess.implementationFingerprint();
        assert.equal(collectCalls, 1, 'file SHA change must fall back to full collectWorkflowImplementationFiles');
        assert.notEqual(mutated.implementationSha256, baseline.implementationSha256);

        // Restore readRegular -> falls back once to recompute original baseline, then caches again
        publicationFiles.readRegular = (...args) => { readCalls += 1; return origRead(...args); };
        const restored = postprocess.implementationFingerprint();
        assert.equal(collectCalls, 2);
        assert.deepEqual(restored, baseline);

        // Protocol directory listing mutation -> must fall back to full collectWorkflowImplementationFiles
        const protocolsDir = fs.realpathSync(path.resolve(__dirname, '../config/protocols'));
        let simulatedExtraProtocol = true;
        fs.readdirSync = (dir, ...args) => {
            const list = origReaddir(dir, ...args);
            if (simulatedExtraProtocol && path.resolve(String(dir)) === protocolsDir && Array.isArray(list) && typeof list[0] === 'string') {
                simulatedExtraProtocol = false; // only inject during cache check so fallback collection succeeds cleanly
                return [...list, 'synthetic-extra-protocol.json'];
            }
            return list;
        };
        const afterDirChange = postprocess.implementationFingerprint();
        assert.equal(collectCalls, 3, 'config/protocols directory change must fall back to full collectWorkflowImplementationFiles');
        assert.deepEqual(afterDirChange, baseline);
    } finally {
        workflowFiles.collectWorkflowImplementationFiles = origCollect;
        publicationFiles.readRegular = origRead;
        fs.readdirSync = origReaddir;
    }
});

test('migrate-conference-process 在实现未变且非 retained 时只调用一次 prepareShared 并保留来源连续性校验', async t => {
    const root = makeTmpDir(t, 'conf-perf-migrate-');
    const processDir = path.join(root, 'processes');
    const analysisDir = path.join(root, 'analysis');
    const stagingDir = path.join(root, 'staging');
    const aggregateDir = path.join(root, 'aggregate');
    for (const d of [processDir, analysisDir, stagingDir, aggregateDir]) fs.mkdirSync(d, { mode: 0o700 });

    const implSha = sha256('impl-same');
    const deepExec = executionIdentity();
    const members = [{ paperId: 'conference:emnlp:2026:acl-id:p1', sourceIdentity: 'acl-id:p1' }];
    const authority = {
        conferenceId: 'emnlp-2026',
        catalogName: 'c.json',
        reportName: 'r.json',
        filterId: '77777777-7777-4777-8777-777777777777',
        catalogSha256: sha256('cat'),
        reportSha256: sha256('rep'),
        filterPolicySha256: sha256('pol'),
        selectionReceiptSha256: sha256('sel'),
        selectedMemberSetSha256: processApi.stableHash(members.map(m => m.paperId)),
        tagCatalogVersion: 'paper-tag-catalog-v2',
        tagCatalogSha256: sha256('tags'),
        implementationSha256: implSha,
        deepExecutionConfig: deepExec
    };
    const sourceProof = {
        requestSha256: sha256('req'), receiptSha256: sha256('rec'), verificationSha256: sha256('ver'),
        textSha256: sha256('txt'), artifactsSha256: sha256('art'), pdfSha256: sha256('pdf')
    };
    const sharedObj = {
        planHandle: {}, sourceCacheRoot: root, planReceiptSha256: sha256('plan'),
        sealed: [{ paperId: members[0].paperId, sourceIdentity: members[0].sourceIdentity, receiptName: 'r.json', proof: sourceProof }]
    };
    const context = {
        files: {
            conferenceProcessDir: processDir, conferenceAnalysisDir: analysisDir,
            conferencePageStagingDir: stagingDir, conferenceAggregateDir: aggregateDir,
            tagCatalogFile: path.resolve(__dirname, '../config/tag-catalog.json')
        },
        authority,
        members
    };
    let prepareCalls = 0;
    let tick = 0;
    const makeDeps = (processPaper) => ({
        files: context.files,
        engine,
        maxRounds: 1,
        loadAuthority: () => context,
        implementationSha256: () => implSha,
        deepExecutionConfigIdentity: () => deepExec,
        now: () => new Date(Date.parse(STAMP) + (tick++ * 1000)).toISOString(),
        prepareShared: async () => { prepareCalls += 1; return sharedObj; },
        processPaper,
        aggregate: async (_ctx, _sh, ids) => ({
            manifest: {
                aggregateId: processApi.stableHash(ids).slice(0, 32),
                manifestSha256: sha256('agg-m'),
                markdownSha256: sha256('agg-c'),
                pagePath: 'content/posts/conference-emnlp-2026.md'
            }
        })
    });

    // Initial run fails paper 1 so process is partial
    const first = await processApi.runConferenceProcess(
        { apply: true, concurrency: 1, catalogName: 'c.json', reportName: 'r.json', filterId: authority.filterId },
        makeDeps(async () => { throw Object.assign(new Error('transient fail'), { retryable: true }); })
    );
    assert.equal(first.status, 'partial');

    // Now run migrateAndRun with same implementation & !retained -> prepareShared must be called ONLY ONCE!
    prepareCalls = 0;
    const resumed = await migration.migrateAndRun(
        { apply: true, retryFailed: true, concurrency: 1, catalogName: 'c.json', reportName: 'r.json', filterId: authority.filterId, fromProcessId: first.processId },
        {
            dependencies: makeDeps(async (_ctx, _sh, item) => ({
                analysisProof: { analysisSha256: sha256(item.paperId), completionReceiptSha256: sha256('comp'), sourceSnapshotSha256: sha256('snap') },
                pageProof: { manifestSha256: sha256('pm'), contentSha256: sha256('pc'), pagePath: 'content/p1.md' }
            }))
        }
    );
    assert.equal(resumed.status, 'complete');
    assert.equal(prepareCalls, 1, 'migrateAndRun must pass shared into runConferenceProcessLocked so prepareShared runs once');
});

test('conference-complete-stage-pool assertAggregateStageBatchUnchanged 只加载一次 canonical analysis 并仍执行 verifyPlanAuthority', () => {
    // Structural & behavioral check via source inspection + readVerifiedStageResult parity
    const poolSource = fs.readFileSync(path.resolve(__dirname, '../scripts/lib/conference-complete-stage-pool.js'), 'utf8');
    const fnStart = poolSource.indexOf('function assertAggregateStageBatchUnchanged(');
    const fnEnd = poolSource.indexOf('\nasync function runStagePool(', fnStart);
    assert.ok(fnStart >= 0 && fnEnd > fnStart);
    const fnBody = poolSource.slice(fnStart, fnEnd);
    assert.match(fnBody, /const\s*\{\s*loaded\s*\}\s*=\s*readVerifiedStageResult\(/);
    assert.doesNotMatch(fnBody, /verifyStageResult\(/);
    assert.doesNotMatch(fnBody, /assertStageCanonical\(/);
    assert.match(fnBody, /adapter\.verifyPlanAuthority\(\s*loaded,/);
});
