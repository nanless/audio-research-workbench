'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const child = require('node:child_process');
const { Module, createRequire, wrap } = require('node:module');

const root = path.resolve(__dirname, '..');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const stable = require('../scripts/lib/conference-process').stableHash;
const extraction = require('../scripts/lib/conference-extraction-receipt');
const parser = require('../scripts/lib/reader-author-parser');
const { buildPdf, runProductionExtraction } = require('./helpers/conference-extraction-fixture');

function loadCropInternals() {
    const filename = path.join(root, 'scripts/lib/conference-publication-figure-crop.js');
    const mod = { exports: {} };
    const fn = vm.runInThisContext(wrap(
        fs.readFileSync(filename, 'utf8')
        + '\nmodule.exports._phaseCTest = { compatibleReplayImplementation, regular, hash, BEFORE_PHASE_C_MODULE_SHA, BEFORE_PHASE_C_CANONICAL_PDF_REPLAY_SHA, BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA, BEFORE_REPLAY_PERF_MODULE_SHA, BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA, BEFORE_COMPLETE_PAGE_MODULE_SHA };'
    ), { filename });
    fn(mod.exports, createRequire(filename), mod, filename, path.dirname(filename));
    return mod.exports._phaseCTest;
}

function loadAuthorSourceInternals() {
    const filename = require.resolve('../scripts/lib/conference-publication-author-source');
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = Module._nodeModulePaths(path.dirname(filename));
    compiled._compile(
        fs.readFileSync(filename, 'utf8')
        + '\nmodule.exports._phaseCTest = { loadPublicationExtractionSnapshot, matchingRetainedEnhancedProfile, RETAINED_ENHANCED_EXTRACTOR_PROFILES };',
        filename
    );
    return compiled.exports;
}

function loadRetainedReplayInternals() {
    const filename = require.resolve('../scripts/lib/conference-retained-source-replay');
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = Module._nodeModulePaths(path.dirname(filename));
    compiled._compile(
        fs.readFileSync(filename, 'utf8')
        + '\nmodule.exports._phaseCTest = { matchingRetainedEnhancedProfile, RETAINED_ENHANCED_EXTRACTOR_PROFILES };',
        filename
    );
    return compiled.exports;
}

const oldAuthorSha = 'f3e91f2c5f718a48c8998dc88a631c3386ae087a257a0483c926db7d75443deb';
const middleAuthorSha = 'bc1c76a3f9e0fa34eded99ca683bc427e8144740ff626bd6ce2fda38ec266a81';
const currentAuthorSha = '499c20c27131db777eac31eb9fa8863280c4838dd24aaaee8d2559c7e1fa1274';
const oldEnhancedSha = 'd8d413f0af932b31429c442f8023507c5486086cd604333415ab8cba801d04a4';
const middleEnhancedSha = '62cc122590dcba549b538542010601993a7eb18ec093c28e36454bc0142b2548';
const newEnhancedSha = '9950264fc64e08ffb16bf75ef726f5e1621ad1e8f478599434de82d2cf572eca';
const currentEnhancedSha = '80b0f5709254d388f97b886f991b06d6aea637dcd4ed5afd25c06818491b0165';
const oldPinnedSha = '79226ff6829397b5e9db04f6ec7a8a66d47db017041073cd3a5430fd9da9647e';
const middlePinnedSha = 'c893cd25a79fc9463af0276dea3c15b8e58a57462b7bed733b5210e25b908011';
const oldAuthor = () => require('../scripts/lib/git-file-bytes').readGitBlob(root,
    '6bcbd0d81499aba88620262736ac2e95462275db', oldAuthorSha);
const middleAuthor = () => require('../scripts/lib/git-file-bytes').readGitBlob(root,
    '735c553270d760773042a8f02c80ec05c9d8ee04', middleAuthorSha);

test('pin both author revisions, the ordinary extractor, both enhanced profiles and the unchanged crop', () => {
    assert.equal(sha(oldAuthor()), oldAuthorSha);
    assert.equal(sha(middleAuthor()), middleAuthorSha);
    assert.equal(sha(fs.readFileSync(path.join(root, 'scripts/pdf_author_extract.py'))), currentAuthorSha);
    assert.equal(extraction.EXTRACTOR_ENHANCED_IMPLEMENTATION_SHA256, currentEnhancedSha);
    assert.equal(stable({ ...extraction.EXTRACTOR_ENHANCED_DEPENDENCY_SHA256S,
        'pdf_author_extract.py': oldAuthorSha }), oldPinnedSha);
    assert.equal(stable({ ...extraction.EXTRACTOR_ENHANCED_DEPENDENCY_SHA256S,
        'pdf_author_extract.py': middleAuthorSha }), middlePinnedSha);
    const expected = {
        'scripts/pdf_author_extract.py': currentAuthorSha,
        'scripts/conference_extractor.py': '36254b211c07e4070c6b1ed805764ce04b2b63572907ab581d9b21b75f03406b',
        'scripts/conference_publication_figure_crop.py': 'feface01c610b4172ed32ae9dd0e374034c1b87cd015c7c5f0cc7c36ed8fdd43'
    };
    for (const [rel, expectedSha] of Object.entries(expected)) {
        assert.equal(sha(fs.readFileSync(path.join(root, rel))), expectedSha, `${rel} must remain byte-identical`);
    }
});

test('replay actual pre/post regex extraction bytes without relabelling either profile', t => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'conference-author-replay-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const scripts = path.join(root, 'scripts');
    for (const [revision, expected] of [[scripts, currentEnhancedSha]]) {
        const generated = runProductionExtraction({ sourceRoot: dir, value: '902',
            pdfBytes: buildPdf('Conference author version fixture', 150), stamp: '2026-12-09T00:00:00.000Z',
            discoveryBinding: { catalogSha256: 'a'.repeat(64), metadataSnapshotSha256: 'b'.repeat(64),
                metadataIndex: 0, metadataRecordSha256: 'c'.repeat(64) } });
        const { names } = generated;
        const load = replay => extraction.extractionHandleSnapshot(
            extraction.loadExtractionHandle(dir, names.receipt, { replay }));
        assert.equal(load(true).text.provenance.implementationSha256, extraction.EXTRACTOR_IMPLEMENTATION_SHA256);
        for (const key of ['receipt', 'text', 'artifacts']) fs.unlinkSync(path.join(dir, names[key]));
        child.execFileSync('bash', [path.join(scripts, 'python-runtime.sh'), '-B', '-c',
            'import sys; from pathlib import Path; sys.path[:0]=sys.argv[1:3]; from conference_layout_extractor import run_extraction_enhanced; run_extraction_enhanced(sys.argv[3], apply=True, source_root=Path(sys.argv[4]))',
            revision, scripts, names.request, dir], { cwd: root });
        const bytes = () => Object.values(names).map(name => sha(fs.readFileSync(path.join(dir, name))));
        const before = bytes();
        const file = path.join(dir, names.receipt);
        const receipt = JSON.parse(fs.readFileSync(file));
        assert.equal(receipt.extractor.implementationSha256, expected);
        assert.equal(extraction.isCurrentExtractorReceipt(receipt), expected === currentEnhancedSha);
        for (const replay of [false, true]) {
            const snapshot = load(replay);
            assert.equal(snapshot.text.provenance.implementationSha256, expected);
            assert.equal(snapshot.artifacts.provenance.implementationSha256, expected);
            assert.equal(snapshot.receipt.receiptSha256, receipt.receiptSha256);
        }
        assert.deepEqual(bytes(), before);
        const writeResealed = changed => {
            const { receiptSha256, ...body } = changed;
            fs.writeFileSync(file, JSON.stringify({ ...body, receiptSha256: stable(body) }));
        };
        fs.writeFileSync(file, JSON.stringify({ ...receipt, receiptSha256: '0'.repeat(64) }));
        assert.throws(() => load(false), /凭证自身/);
        for (const mutate of [
            ext => { ext.implementationSha256 = oldPinnedSha; },
            ext => { ext.dependencySha256s['pdf_author_extract.py'] = oldAuthorSha; },
            ext => {
                ext.dependencySha256s['figure_crop_quality_gate.py'] = '0'.repeat(64);
                ext.implementationSha256 = stable(ext.dependencySha256s);
            }
        ]) {
            const changed = structuredClone(receipt);
            mutate(changed.extractor);
            writeResealed(changed);
            assert.equal(extraction.isCurrentExtractorReceipt(changed), false);
            assert.throws(() => load(false), /增强布局抽取器/);
        }
        // Same JSON values, different bytes. Even a freshly recomputed receipt cannot pass Python replay.
        const artifact = path.join(dir, names.artifacts);
        fs.appendFileSync(artifact, ' ');
        receipt.artifacts.sha256 = sha(fs.readFileSync(artifact));
        writeResealed(receipt);
        assert.throws(() => load(true), /指定 Python 程序重新核验抽取结果失败/);
    }
});

test('pre-Phase-C (90d3ec5c) enhanced extractor profile is registered in BOTH author-source and retained-source-replay', t => {
    const expectedDeps = {
        'conference_layout_extractor.py': '89eb43d6d38e8c4b54589a0657adf8efbd4be57e2e49fe032ca4a8aa5adc31bd',
        'conference_extractor.py': '36254b211c07e4070c6b1ed805764ce04b2b63572907ab581d9b21b75f03406b',
        'pdf_figure_table_extract.py': '9ac8020f84599216c6123c4a56110c3d012d5863bb872927fa7ca2a7c306ea76',
        'pdf_author_extract.py': 'f3e91f2c5f718a48c8998dc88a631c3386ae087a257a0483c926db7d75443deb'
    };
    const expectedImpl = '68bac4004ffae403a6f8fb9e802a8e5c1773f549bb1901a68c3b6174f7fa26a8';
    assert.equal(stable(expectedDeps), expectedImpl);

    const authorSource = loadAuthorSourceInternals();
    const retainedReplay = loadRetainedReplayInternals();
    for (const [label, mod] of [['author-source', authorSource], ['retained-source-replay', retainedReplay]]) {
        const found = mod._phaseCTest.RETAINED_ENHANCED_EXTRACTOR_PROFILES.find(
            p => p.implementationSha256 === expectedImpl
        );
        assert.ok(found, `missing 90d3ec5c profile in ${label}`);
        assert.deepEqual(found.dependencySha256s, expectedDeps);
    }

    // Exercise cold-replay loading of a 90d3ec5c enhanced receipt when live extractor differs
    const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'phase-c1-retained-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const generated = runProductionExtraction({
        sourceRoot: tmpDir,
        value: '901',
        pdfBytes: buildPdf('Phase C-1 retained enhanced profile fixture', 150),
        stamp: '2026-12-09T00:00:00.000Z',
        discoveryBinding: {
            catalogSha256: 'a'.repeat(64),
            metadataSnapshotSha256: 'b'.repeat(64),
            metadataIndex: 0,
            metadataRecordSha256: 'c'.repeat(64)
        }
    });
    const receiptFile = path.join(tmpDir, generated.receiptName);
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    delete receipt.schemaFingerprint;
    receipt.contract = extraction.RECEIPT_ENHANCED_CONTRACT;
    receipt.extractor = {
        contract: extraction.EXTRACTOR_ENHANCED_CONTRACT,
        name: extraction.EXTRACTOR_ENHANCED_NAME,
        implementationSha256: expectedImpl,
        dependencySha256s: expectedDeps,
        backend: { name: extraction.BACKEND_NAME, version: extraction.BACKEND_VERSION }
    };
    const { receiptSha256: _ignored, ...body } = receipt;
    receipt.receiptSha256 = stable(body);
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });

    const item = {
        paperId: generated.paperId,
        sourceIdentity: generated.sourceIdentity,
        sourceProof: { receiptSha256: receipt.receiptSha256 }
    };
    const snapshot = authorSource._phaseCTest.loadPublicationExtractionSnapshot(tmpDir, generated.receiptName, receipt, item);
    assert.equal(snapshot.verification.contract, extraction.VERIFICATION_ENHANCED_CONTRACT);
    assert.equal(snapshot.receipt.receiptSha256, receipt.receiptSha256);
    assert.equal(snapshot.text.provenance.implementationSha256, expectedImpl);
});

test('pre-76db2c10 stdout-quiet enhanced extractor profile is retained in both replay registries', () => {
    const expectedImpl = middleEnhancedSha;
    const expectedDeps = {
        'conference_layout_extractor.py': '6805c44ef604a8489ba00b85bfc3fec018eb7b9e6aee1f85e61a3076a99397b6',
        'conference_extractor.py': '36254b211c07e4070c6b1ed805764ce04b2b63572907ab581d9b21b75f03406b',
        'pdf_figure_table_extract.py': '7f68d4fc6bc5c1abe7722a422196db73dbd23bbc9037a84f3629fd3d00226338',
        'pdf_author_extract.py': middleAuthorSha,
        'figure_crop_quality_gate.py': '704cdc93466a770a4e145ed3caffeb3519cc0695ccceebf21db16a6abe0e37b5'
    };
    assert.equal(stable(expectedDeps), expectedImpl);
    const authorSource = loadAuthorSourceInternals();
    const retainedReplay = loadRetainedReplayInternals();
    for (const [label, internals] of [['author source', authorSource], ['retained replay', retainedReplay]]) {
        const found = internals._phaseCTest.RETAINED_ENHANCED_EXTRACTOR_PROFILES.find(
            profile => profile.implementationSha256 === expectedImpl
        );
        assert.ok(found, `missing 76db2c10 profile in ${label}`);
        assert.deepEqual(found.dependencySha256s, expectedDeps);
    }
    const receipt = {
        contract: extraction.RECEIPT_ENHANCED_CONTRACT,
        extractor: {
            contract: extraction.EXTRACTOR_ENHANCED_CONTRACT,
            name: extraction.EXTRACTOR_ENHANCED_NAME,
            implementationSha256: expectedImpl,
            dependencySha256s: expectedDeps,
            backend: { name: extraction.BACKEND_NAME, version: extraction.BACKEND_VERSION }
        }
    };
    assert.equal(authorSource._phaseCTest.matchingRetainedEnhancedProfile(receipt).implementationSha256, expectedImpl);
    assert.equal(retainedReplay._phaseCTest.matchingRetainedEnhancedProfile(receipt).implementationSha256, expectedImpl);
});

test('retained 995 enhanced extractor profile replays exact old receipt but rejects a changed dependency', () => {
    const expectedImpl = newEnhancedSha;
    const expectedDeps = {
        'conference_layout_extractor.py': '6805c44ef604a8489ba00b85bfc3fec018eb7b9e6aee1f85e61a3076a99397b6',
        'conference_extractor.py': '36254b211c07e4070c6b1ed805764ce04b2b63572907ab581d9b21b75f03406b',
        'pdf_figure_table_extract.py': '7f68d4fc6bc5c1abe7722a422196db73dbd23bbc9037a84f3629fd3d00226338',
        'pdf_author_extract.py': currentAuthorSha,
        'figure_crop_quality_gate.py': '704cdc93466a770a4e145ed3caffeb3519cc0695ccceebf21db16a6abe0e37b5'
    };
    assert.equal(stable(expectedDeps), expectedImpl);
    assert.notEqual(extraction.EXTRACTOR_ENHANCED_IMPLEMENTATION_SHA256, expectedImpl);
    const authorSource = loadAuthorSourceInternals();
    const retainedReplay = loadRetainedReplayInternals();
    for (const [label, internals] of [['author source', authorSource], ['retained replay', retainedReplay]]) {
        const found = internals._phaseCTest.RETAINED_ENHANCED_EXTRACTOR_PROFILES.find(
            profile => profile.implementationSha256 === expectedImpl
        );
        assert.ok(found, `missing 995 profile in ${label}`);
        assert.deepEqual(found.dependencySha256s, expectedDeps);
        const receipt = {
            contract: extraction.RECEIPT_ENHANCED_CONTRACT,
            extractor: {
                contract: extraction.EXTRACTOR_ENHANCED_CONTRACT,
                name: extraction.EXTRACTOR_ENHANCED_NAME,
                implementationSha256: expectedImpl,
                dependencySha256s: expectedDeps,
                backend: { name: extraction.BACKEND_NAME, version: extraction.BACKEND_VERSION }
            }
        };
        assert.equal(internals._phaseCTest.matchingRetainedEnhancedProfile(receipt).implementationSha256, expectedImpl);
        const changed = {
            ...receipt,
            extractor: { ...receipt.extractor,
                dependencySha256s: { ...expectedDeps, 'pdf_author_extract.py': '0'.repeat(64) } }
        };
        assert.equal(internals._phaseCTest.matchingRetainedEnhancedProfile(changed), null);
    }
});

test('compatibleReplayImplementation accepts 90d3ec5c SHAs (cumulative & non-cumulative) and rejects forged retainedSourceReplaySha256', () => {
    const crop = loadCropInternals();
    const implFiles = [
        ['moduleSha256', 'scripts/lib/conference-publication-figure-crop.js'],
        ['cliSha256', 'scripts/lib/conference-publication-figure-crop-replay-cli.js'],
        ['geometrySha256', 'scripts/conference_publication_figure_crop.py'],
        ['sharedPageGeometrySha256', 'scripts/reader_pdf_page_geometry.py'],
        ['canonicalPdfReplaySha256', 'scripts/lib/conference-reader-publication-evidence.js'],
        ['retainedSourceReplaySha256', 'scripts/lib/conference-retained-source-replay.js']
    ];
    const live = Object.fromEntries(implFiles.map(([k, rel]) => [k, crop.regular(path.join(root, rel)).sha256]));
    const liveWithComplete = {
        ...live,
        completePageCliSha256: crop.regular(path.join(root, 'scripts/conference_publication_original_page.py')).sha256
    };

    const saved90d = {
        ...live,
        moduleSha256: crop.BEFORE_PHASE_C_MODULE_SHA,
        canonicalPdfReplaySha256: crop.BEFORE_PHASE_C_CANONICAL_PDF_REPLAY_SHA,
        retainedSourceReplaySha256: crop.BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
    };
    assert.deepEqual(crop.compatibleReplayImplementation(saved90d, live, true), saved90d);
    assert.deepEqual(crop.compatibleReplayImplementation(saved90d, live, false), saved90d);

    const saved90dComplete = {
        ...liveWithComplete,
        moduleSha256: crop.BEFORE_PHASE_C_MODULE_SHA,
        canonicalPdfReplaySha256: crop.BEFORE_PHASE_C_CANONICAL_PDF_REPLAY_SHA,
        retainedSourceReplaySha256: crop.BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
    };
    assert.deepEqual(crop.compatibleReplayImplementation(saved90dComplete, liveWithComplete, true), saved90dComplete);
    assert.deepEqual(crop.compatibleReplayImplementation(saved90dComplete, liveWithComplete, false), saved90dComplete);

    // Older 0c5bbc39 with pre-Phase-C retainedSourceReplaySha256 also cold-replays
    const saved0c5OldRetained = {
        ...live,
        moduleSha256: crop.BEFORE_REPLAY_PERF_MODULE_SHA,
        canonicalPdfReplaySha256: crop.BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA,
        retainedSourceReplaySha256: crop.BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
    };
    assert.deepEqual(crop.compatibleReplayImplementation(saved0c5OldRetained, live, true), saved0c5OldRetained);

    // Forged retainedSourceReplaySha256 MUST be rejected
    const forgedRetained = { ...saved90d, retainedSourceReplaySha256: 'c'.repeat(64) };
    assert.deepEqual(crop.compatibleReplayImplementation(forgedRetained, live, true), live);
});

test('scoped staging-source receipt lookup handles >20,000 unrelated files while enforcing symlink, hardlink, and duplicate SHA checks', t => {
    const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'phase-c1-scoped-receipts-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const sourceRoot = path.join(tmpRoot, 'conference-staging-sources');
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'conference-discovery-catalogs'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'conference-discovery-reports'), { recursive: true });

    const paperId = 'conference:eccv:2026:conference-paper-id:eccv2026-9999';
    const prefix = `paper-${sha(paperId).slice(0, 24)}-`;
    const receiptSha = 'a'.repeat(64);
    const targetName = `${prefix}111111111111-extraction-receipt.json`;
    fs.writeFileSync(
        path.join(sourceRoot, targetName),
        JSON.stringify({ paperId, receiptSha256: receiptSha }) + '\n',
        { mode: 0o600 }
    );

    // Create 20,005 unrelated canonical receipt files (exceeding the legacy 20,000-file cliff!)
    for (let i = 0; i < 20005; i++) {
        const fakeHex = i.toString(16).padStart(24, '0');
        fs.writeFileSync(
            path.join(sourceRoot, `paper-${fakeHex}-aaaaaaaaaaaa-extraction-receipt.json`),
            '{}',
            { mode: 0o600 }
        );
    }

    // Load conference-publication-author-source with stubbed discovery handle only
    const filename = require.resolve('../scripts/lib/conference-publication-author-source');
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    const nativeReq = mod.require.bind(mod);
    const sourceIdentity = 'eccv-2026:eccv2026-9999';
    mod.require = req => {
        if (req === './conference-discovery.js') {
            return {
                loadDiscoveryHandle: () => ({ fake: true }),
                discoveryHandleSnapshot: () => ({
                    catalogSha256: '1'.repeat(64),
                    reportSha256: '2'.repeat(64),
                    candidateManifest: {
                        conference: { id: 'eccv-2026' },
                        adapter: 'official-proceedings',
                        pdfRoot: tmpRoot
                    }
                }),
                replayDiscoveryMembers: () => [{
                    sourceIdentity,
                    match: { kind: 'exact', candidates: [{ path: 'eccv2026-9999.pdf', sha256: '3'.repeat(64) }] }
                }]
            };
        }
        return nativeReq(req);
    };
    mod._compile(fs.readFileSync(filename, 'utf8'), filename);
    const { preparePublicationAuthorSources } = mod.exports;

    const item = {
        analysisRunId: '11111111-1111-4111-8111-111111111111',
        sourceIdentity,
        sourceProof: { receiptSha256: receiptSha },
        analysisProof: { analysisSha256: '4'.repeat(64) },
        pageProof: { manifestSha256: '5'.repeat(64) }
    };
    const input = {
        runtimeRoot: tmpRoot,
        state: {
            authority: {
                conferenceId: 'eccv-2026',
                catalogName: 'cat.json',
                reportName: 'rep.json',
                catalogSha256: '1'.repeat(64),
                reportSha256: '2'.repeat(64)
            },
            items: { [paperId]: item }
        },
        completion: {
            items: [{
                paperId,
                analysisRunId: item.analysisRunId,
                sourceProof: item.sourceProof,
                analysisProof: item.analysisProof,
                pageProof: item.pageProof
            }]
        }
    };

    const t0 = performance.now();
    const prepared = preparePublicationAuthorSources(input);
    const elapsedMs = performance.now() - t0;
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].retained.name, targetName);
    assert.ok(elapsedMs < 5000, `scoped receipt lookup should be fast even with 20,005 unrelated files, took ${elapsedMs}ms`);

    // Duplicate receiptSha256 on same target prefix MUST be rejected
    const dupName = `${prefix}222222222222-extraction-receipt.json`;
    fs.writeFileSync(path.join(sourceRoot, dupName), JSON.stringify({ paperId, receiptSha256: receiptSha }) + '\n', { mode: 0o600 });
    assert.throws(() => preparePublicationAuthorSources(input), /SHA 重复/);
    fs.unlinkSync(path.join(sourceRoot, dupName));

    // Hardlinked target receipt (nlink === 2) MUST be rejected
    const hardlinkPath = path.join(tmpRoot, 'hardlink.json');
    fs.linkSync(path.join(sourceRoot, targetName), hardlinkPath);
    assert.throws(() => preparePublicationAuthorSources(input), /普通文件/);
    fs.unlinkSync(hardlinkPath);

    // Symlinked target receipt MUST be rejected
    const symName = `${prefix}333333333333-extraction-receipt.json`;
    fs.symlinkSync(path.join(sourceRoot, targetName), path.join(sourceRoot, symName));
    assert.throws(() => preparePublicationAuthorSources(input), /普通文件/);
    fs.unlinkSync(path.join(sourceRoot, symName));
});

test('extractPdfPage1AuthorsBatchSync and primePdfPage1AuthorCache match single-file extraction and reject forged evidence', t => {
    const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'phase-c1-pdf-batch-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // Generate 3 real multi-author PDFs via PyMuPDF
    const pyGen = `
import fitz, sys
from pathlib import Path
out = Path(sys.argv[1])
specs = [
    ("p1.pdf", "First Synthetic Paper", "Alice Smith, Bob Jones", "Example University"),
    ("p2.pdf", "Second Synthetic Paper", "Carol Lee, Dan Wu", "Audio Research Lab"),
    ("p3.pdf", "Third Synthetic Paper", "Eve Park", "Speech Institute"),
]
for fname, title, authors, aff in specs:
    doc = fitz.open()
    page = doc.new_page(width=600, height=800)
    page.insert_text((72, 72), title, fontsize=15)
    page.insert_text((72, 108), authors, fontsize=11)
    page.insert_text((72, 130), aff, fontsize=10)
    page.insert_text((72, 180), "Abstract", fontsize=12)
    page.insert_text((72, 200), "Synthetic body text.", fontsize=10)
    (out / fname).write_bytes(doc.tobytes())
    doc.close()
`;
    const genRes = child.spawnSync('bash', [path.join(root, 'scripts/python-runtime.sh'), '-c', pyGen, tmpDir], {
        cwd: root, encoding: 'utf8', timeout: 30000
    });
    assert.equal(genRes.status, 0, genRes.stderr);

    const files = ['p1.pdf', 'p2.pdf', 'p3.pdf'].map(name => {
        const pdfPath = path.join(tmpDir, name);
        const bytes = fs.readFileSync(pdfPath);
        return { pdfPath, bytes, expectedPdfSha256: sha(bytes) };
    });

    // Baseline single-file extraction
    parser.clearReaderAuthorVerificationCaches();
    const singleResults = files.map(f => parser.extractPdfPage1AuthorsSync(f.bytes, { contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2 }));

    // Batched extraction on fresh cache
    parser.clearReaderAuthorVerificationCaches();
    const batchEntries = parser.extractPdfPage1AuthorsBatchSync(
        files.map(({ pdfPath, expectedPdfSha256 }) => ({ pdfPath, expectedPdfSha256 })),
        { contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2 }
    );
    assert.equal(batchEntries.length, files.length);

    // Subsequent single-file calls MUST hit cache (0 misses, 3 hits!) and match baseline identically
    const beforeStats = parser.getReaderAuthorVerificationCacheStats();
    assert.equal(beforeStats.pdfPage1Misses, 0);
    const cachedResults = files.map(f => parser.extractPdfPage1AuthorsSync(f.bytes, { contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2 }));
    assert.deepEqual(cachedResults, singleResults);
    const afterStats = parser.getReaderAuthorVerificationCacheStats();
    assert.equal(afterStats.pdfPage1Hits, files.length);
    assert.equal(afterStats.pdfPage1Misses, 0);

    // primePdfPage1AuthorCache rejects forged evidence (bad sourceDomSha256)
    parser.clearReaderAuthorVerificationCaches();
    const forged = {
        pdfSha256: files[0].expectedPdfSha256,
        contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2,
        evidence: {
            contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2,
            mode: 'single_institution',
            pdfSha256: files[0].expectedPdfSha256,
            sourceEvidence: 'forged',
            sourceEvidenceSha256: sha('forged'),
            sourceDomSha256: '0'.repeat(64),
            authors: [{ name: 'Fake', affiliations: ['Fake Univ'] }]
        }
    };
    assert.equal(parser.primePdfPage1AuthorCache([forged]), 0);
    assert.equal(parser.getReaderAuthorVerificationCacheStats().pdfPage1Entries, 0);

    // primePdfPage1AuthorCache holds >256 entries without evicting (up to 4096)
    const manyNulls = Array.from({ length: 400 }, (_, i) => ({
        pdfSha256: i.toString(16).padStart(64, '0'),
        contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2,
        evidence: null
    }));
    assert.equal(parser.primePdfPage1AuthorCache(manyNulls), 400);
    assert.equal(parser.getReaderAuthorVerificationCacheStats().pdfPage1Entries, 400);
});

test('conference-publication-author-replay-cli.js uses relaxed MAX_LANES_PER_REPLAY formula', () => {
    const src = fs.readFileSync(path.join(root, 'scripts/lib/conference-publication-author-replay-cli.js'), 'utf8');
    assert.match(src, /MAX_LANES_PER_REPLAY\s*=\s*Math\.min\(8,\s*Math\.max\(4,\s*Math\.floor\(os\.cpus\(\)\.length\s*\/\s*2\)\)\)/);
});
