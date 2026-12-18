'use strict';

// Fail-closed regression suite for retroactive-universe deadlock on sealed root
// figure-crop ancestors when a later review batch records a new transient -> content
// image failure on a page whose bytes were unchanged since the root base generation.
// Uses isolated temp FS + explicit PDF/source/stage doubles; never mutates live data
// and never relaxes any real manifest, hash, batch, or directory integrity guard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire, wrap } = require('node:module');

const codec = require('../scripts/lib/protocol-codec');
const pdfIdentity = require('../scripts/lib/conference-reader-pdf-identity');
const repoRoot = path.resolve(__dirname, '..');
const sourceFile = path.join(repoRoot, 'scripts/lib/conference-publication-figure-crop.js');
const sourceCode = fs.readFileSync(sourceFile, 'utf8');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
        : value;
const stable = value => hash(JSON.stringify(canonical(value)));
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function putFile(filename, data) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const bytes = Buffer.isBuffer(data) ? data : jsonBytes(data);
    fs.writeFileSync(filename, bytes, { mode: 0o600 });
    return { filename, bytes, sha256: hash(bytes) };
}

function createHarness(t) {
    const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'retroactive-universe-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const runtimeRoot = path.join(tmpRoot, 'data/runtime');
    const conferenceId = 'icme-fixture-2026';
    const processId = '9a13c6d0-0c90-4ef7-aeac-ab8d4b1515c4';
    const publicationDir = path.join(runtimeRoot, 'conference-publications', conferenceId, processId);
    const failuresDir = path.join(runtimeRoot, 'conference-publications', 'page-review-failures');
    const batchFailuresDir = path.join(runtimeRoot, 'conference-publications', 'page-review-batch-failures');
    const processDir = path.join(runtimeRoot, 'conference-processes', processId);
    fs.mkdirSync(publicationDir, { recursive: true });
    fs.mkdirSync(failuresDir, { recursive: true });
    fs.mkdirSync(batchFailuresDir, { recursive: true });
    fs.mkdirSync(processDir, { recursive: true });

    // Materialize implementation files under tmpRoot so regular() pins real files.
    const implRelPaths = [
        'scripts/lib/conference-publication-figure-crop.js',
        'scripts/lib/conference-publication-figure-crop-replay-cli.js',
        'scripts/conference_publication_figure_crop.py',
        'scripts/reader_pdf_page_geometry.py',
        'scripts/lib/conference-reader-publication-evidence.js',
        'scripts/lib/conference-retained-source-replay.js',
        'scripts/conference_publication_original_page.py'
    ];
    for (const rel of implRelPaths) {
        putFile(path.join(tmpRoot, rel), fs.readFileSync(path.join(repoRoot, rel)));
    }

    const protocol = hash('protocol-fa2885c5');
    const otherProtocol = hash('protocol-different');

    // Create 3 papers:
    //   p1: fails image/content on G0 -> fixed by root v2
    //   p2: fails image/content on G1 (after v2) -> routed reader-maintenance in v3
    //   p9: fails transient on G0 & G1 -> flips transient -> content on G2 (F9) -> fixed in v4
    const specs = [
        {
            key: 'p1',
            paperId: 'conference:icme:2026:conference-paper-id:icme2026-p1',
            executionId: '11111111-1111-4111-8111-111111111111',
            pagePath: 'content/posts/icme-p1.md',
            ordinals: [1]
        },
        {
            key: 'p2',
            paperId: 'conference:icme:2026:conference-paper-id:icme2026-p2',
            executionId: '22222222-2222-4222-8222-222222222222',
            pagePath: 'content/posts/icme-p2.md',
            ordinals: [1]
        },
        {
            key: 'p9',
            paperId: 'conference:icme:2026:conference-paper-id:icme2026-11791867',
            executionId: '99999999-9999-4999-8999-999999999999',
            pagePath: 'content/posts/icme-11791867.md',
            ordinals: [1, 4]
        }
    ];

    const papers = {};
    const stageByManifestSha = new Map();
    const loadedByExecutionId = new Map();
    const figuresByPaperId = new Map();

    for (const spec of specs) {
        const figures = spec.ordinals.map(ordinal => {
            const px = Buffer.from(`raw-pixels-${spec.key}-fig-${ordinal}`);
            return {
                ordinal,
                label: `Figure ${ordinal}`,
                caption: `Figure ${ordinal}: complete fixture caption for ${spec.key}.`,
                url: `https://fixture.invalid/${spec.key}-fig-${ordinal}.png`,
                sourceDomSha256: hash(`dom-${spec.key}-${ordinal}`),
                assetSha256: hash(px),
                assetBytes: px.length,
                rawBytes: px
            };
        });
        figuresByPaperId.set(spec.paperId, figures);

        const stageDir = path.join(runtimeRoot, 'conference-page-staging', spec.executionId, 'stage');
        const imageRecords = [];
        const stageAssets = [];
        const mdLines = [];
        for (const fig of figures) {
            const relImg = `${conferenceId}/${hash(`${spec.key}:${fig.ordinal}`).slice(0, 12)}/figure-${fig.ordinal}.png`;
            const staticPath = `static/images/conference/${relImg}`;
            const savedImg = putFile(path.join(stageDir, 'assets', staticPath), fig.rawBytes);
            stageAssets.push({ path: staticPath, sha256: fig.assetSha256, size: fig.assetBytes });
            imageRecords.push({
                kind: 'asset',
                paperId: spec.paperId,
                path: relImg,
                sourcePath: savedImg.filename,
                sourceSha256: fig.assetSha256,
                size: fig.assetBytes
            });
            mdLines.push(`![Figure ${fig.ordinal}](https://blog.invalid/images/conference/${relImg})`);
        }
        const pageBytes = Buffer.from(mdLines.join('\n') + '\n');
        const savedPage = putFile(path.join(stageDir, 'page.md'), pageBytes);
        const analysisSha = hash(`analysis-${spec.key}`);
        const snapshotSha = hash(`snapshot-${spec.key}`);
        const completionSha = hash(`completion-${spec.key}`);
        const stageBody = {
            paperId: spec.paperId,
            analysisExecutionId: spec.executionId,
            analysisSha256: analysisSha,
            sourceSnapshotSha256: snapshotSha,
            contentSha256: savedPage.sha256,
            assets: stageAssets
        };
        const stageObj = { ...stageBody, manifestSha256: stable(stageBody) };
        const savedStage = putFile(path.join(stageDir, 'manifest.json'), stageObj);
        stageByManifestSha.set(stageObj.manifestSha256, { ...savedStage, value: stageObj });

        for (const rec of imageRecords) rec.manifestSha256 = stageObj.manifestSha256;

        const readerArticle = `fixture Reader article for ${spec.key}`;
        const readerPlanSha = hash(`plan-${spec.key}`);
        const paperRecord = {
            id: spec.paperId,
            title: `Title ${spec.key}`,
            authors: ['Author A'],
            apiReaderArticle: readerArticle,
            apiReaderArticleSha256: hash(readerArticle),
            apiReaderPlan: { fixture: spec.key },
            apiReaderPlanSha256: readerPlanSha,
            sourceSha256: hash(`source-text-${spec.key}`),
            apiReaderFigures: figures.map(({ rawBytes, ...rest }) => rest)
        };
        const loaded = {
            directory: path.join(runtimeRoot, 'conference-analysis-executions', spec.executionId),
            analysis: { status: 'complete', papers: [paperRecord] },
            run: {
                status: 'complete',
                paperId: spec.paperId,
                executionId: spec.executionId,
                sourceSnapshotSha256: snapshotSha,
                completionReceipt: { receiptSha256: completionSha }
            },
            analysisFileSha256: analysisSha,
            sourceFileSha256: hash(`source-file-${spec.key}`),
            source: {
                sourceDetails: {
                    text: `source text ${spec.key}`,
                    structuredArtifacts: {
                        ...codec.historicalHeader('conference-reader-pdf-artifacts', 'visual-figures-only'),
                        payloadSha256: hash(`artifacts-${spec.key}`),
                        figures: figures.map(({ rawBytes, ...rest }) => ({ ...rest, images: [{ url: rest.url }] }))
                    }
                },
                sourceSnapshotBinding: { sourceBinding: { artifactsPayloadSha256: hash(`raw-artifacts-${spec.key}`) } },
                planAuthorityBinding: { fixture: spec.key }
            }
        };
        loadedByExecutionId.set(spec.executionId, loaded);

        const processItem = {
            status: 'complete',
            analysisRunId: spec.executionId,
            sourceProof: { pdfSha256: hash(`pdf-${spec.key}`) },
            analysisProof: {
                analysisSha256: analysisSha,
                sourceSnapshotSha256: snapshotSha,
                completionReceiptSha256: completionSha
            },
            pageProof: {
                contentSha256: savedPage.sha256,
                manifestSha256: stageObj.manifestSha256
            }
        };

        papers[spec.key] = {
            ...spec,
            figures,
            pageFileRecord: {
                kind: 'paper',
                paperId: spec.paperId,
                path: spec.pagePath,
                sourcePath: savedPage.filename,
                sourceSha256: savedPage.sha256,
                manifestSha256: stageObj.manifestSha256,
                size: pageBytes.length
            },
            imageRecords,
            processItem,
            paperRecord,
            analysisSha,
            snapshotSha,
            readerArticleSha: paperRecord.apiReaderArticleSha256,
            readerPlanSha
        };
    }

    // Aggregate page record
    const aggBytes = Buffer.from('# Aggregate fixture\n');
    const aggSaved = putFile(path.join(runtimeRoot, 'conference-aggregates', 'summary.md'), aggBytes);
    const aggRecord = {
        kind: 'aggregate',
        path: 'content/posts/icme-summary.md',
        sourcePath: aggSaved.filename,
        sourceSha256: aggSaved.sha256,
        size: aggBytes.length
    };

    // Write completion-receipt.json and state.json
    const completionItems = Object.values(papers)
        .map(p => ({ paperId: p.paperId, analysisRunId: p.executionId, sourceProof: p.processItem.sourceProof,
            analysisProof: p.processItem.analysisProof, pageProof: p.processItem.pageProof }))
        .sort((a, b) => a.paperId.localeCompare(b.paperId));
    const completionBody = {
        ...codec.recordHeader('conference-process-completion-receipt', 'conference-process-completion-receipt'),
        processId,
        authority: { conferenceId },
        items: completionItems
    };
    const completionObj = { ...completionBody, receiptSha256: stable(completionBody) };
    putFile(path.join(processDir, 'completion-receipt.json'), completionObj);

    const stateItems = Object.fromEntries(Object.values(papers).map(p => [p.paperId, p.processItem]));
    const stateObj = {
        processId,
        status: 'complete',
        authority: { conferenceId },
        completionReceiptSha256: completionObj.receiptSha256,
        items: stateItems
    };
    const savedState = putFile(path.join(processDir, 'state.json'), stateObj);

    // Helper: write a page-review-failures/<sha>.json record
    function writeFailure({ paperKey, pageSha256, stage = 'image', failureKind = 'content',
        proto = protocol, issues = [{ severity: 'error', description: 'figure defect' }] }) {
        const p = papers[paperKey];
        const body = {
            ...codec.recordHeader('conference-page-content-review-failure', 'conference-page-content-review-failure'),
            path: p.pagePath,
            sha256: pageSha256 || p.pageFileRecord.sourceSha256,
            paperId: p.paperId,
            passed: false,
            stage,
            protocol: proto,
            issues,
            completed: true,
            failureKind
        };
        const failureSha256 = stable(body);
        const full = { ...body, failureSha256 };
        const saved = putFile(path.join(failuresDir, `${failureSha256}.json`), full);
        return { ...saved, value: full };
    }

    // Helper: write a page-review-batch-failures/<sha>.json record matching a generation
    function writeBatchFailure(generation, { proto = protocol, failedByPath = new Map() }) {
        const pages = generation.files
            .filter(row => ['paper', 'aggregate'].includes(row.kind))
            .map(row => {
                const failed = failedByPath.get(row.path);
                if (!failed) return { path: row.path, sha256: row.sourceSha256, passed: true };
                return { ...failed.value, message: `failed ${row.path}` };
            });
        const body = {
            ...codec.recordHeader('conference-page-content-review-batch-failure', 'conference-page-content-review-batch-failure'),
            status: 'blocked',
            protocol: proto,
            pages
        };
        const batchSha256 = stable(body);
        const full = { ...body, batchSha256 };
        const saved = putFile(path.join(batchFailuresDir, `${batchSha256}.json`), full);
        return { ...saved, value: full };
    }

    // Helper: write a sealed generation (and archive previous active generation.json as superseded)
    function sealGeneration({ files, imageFiles, figurePublicationView = null }) {
        const activePath = path.join(publicationDir, 'generation.json');
        if (fs.existsSync(activePath)) {
            const prevBytes = fs.readFileSync(activePath);
            const prevSha = hash(prevBytes);
            fs.renameSync(activePath, path.join(publicationDir, `generation.superseded-${prevSha.slice(0, 12)}.json`));
        }
        const body = {
            ...codec.recordHeader('conference-blog-generation', 'conference-blog-generation'),
            conferenceId,
            processId,
            completionReceiptSha256: completionObj.receiptSha256,
            files,
            imageFiles,
            ...(figurePublicationView ? { figurePublicationView } : {})
        };
        const full = { ...body, generationSha256: stable(body) };
        const saved = putFile(activePath, full);
        return { ...saved, value: full };
    }

    // Helper: build projected files + figurePublicationView after derivePublicationFigureCrops succeeds
    function buildProjectedGeneration(rawFiles, rawImageFiles, manifestPath, outcome) {
        const files = rawFiles.map(rec => ({ ...rec }));
        const imageFiles = rawImageFiles.map(rec => ({ ...rec }));
        const viewDir = path.join(publicationDir, 'figure-publication-views', outcome.derivationSha256);
        const byPaper = new Map();
        for (const d of outcome.derivations) {
            const list = byPaper.get(d.paperId) || [];
            list.push(d);
            byPaper.set(d.paperId, list);
            imageFiles.push({
                kind: 'asset',
                paperId: d.paperId,
                path: d.newImagePath,
                sourcePath: d.derivedSourcePath,
                sourceSha256: d.sha256,
                size: d.size,
                manifestSha256: d.proofSha256
            });
        }
        for (let i = 0; i < files.length; i++) {
            const rec = files[i];
            if (rec.kind !== 'paper') continue;
            const actions = byPaper.get(rec.paperId);
            if (!actions || !actions.length) continue;
            let text = fs.readFileSync(rec.sourcePath, 'utf8');
            for (const a of actions) text = text.replace(a.originalUrl, a.newUrl);
            const projectedBytes = Buffer.from(text + `\n<!-- view:${outcome.derivationSha256.slice(0, 12)} -->\n`);
            const projectedSha = hash(projectedBytes);
            const projectedSaved = putFile(path.join(viewDir, `${projectedSha}.md`), projectedBytes);
            files[i] = { ...rec, sourcePath: projectedSaved.filename, sourceSha256: projectedSha, size: projectedBytes.length };
        }
        const viewBody = {
            ...codec.recordHeader('conference-publication-figure-view', 'conference-publication-figure-view'),
            conferenceId,
            processId,
            manifestPath,
            manifestFileSha256: outcome.manifestFileSha256,
            baseGenerationSha256: outcome.baseGenerationSha256,
            baseGenerationFileSha256: outcome.baseGenerationFileSha256,
            rawFiles,
            rawImageFiles,
            nodeDerivation: outcome
        };
        const figurePublicationView = { ...viewBody, viewSha256: stable(viewBody) };
        return sealGeneration({ files, imageFiles, figurePublicationView });
    }

    function buildMember(paperKey, figureOrdinal, failureRecord, reviewedPageSha256) {
        const p = papers[paperKey];
        const fig = p.figures.find(f => f.ordinal === figureOrdinal);
        const imgRec = p.imageRecords.find(r => r.path.endsWith(`/figure-${figureOrdinal}.png`));
        return {
            paperId: p.paperId,
            figureOrdinal,
            imagePath: imgRec.path,
            imageSha256: fig.assetSha256,
            imageSize: fig.assetBytes,
            pagePath: p.pagePath,
            pageSha256: reviewedPageSha256 || p.pageFileRecord.sourceSha256,
            analysisSha256: p.analysisSha,
            sourceSnapshotSha256: p.snapshotSha,
            reviewFailureSha256: failureRecord.value.failureSha256,
            figureUrl: fig.url,
            sourceDomSha256: fig.sourceDomSha256,
            readerArticleSha256: p.readerArticleSha,
            readerPlanSha256: p.readerPlanSha
        };
    }

    function writeManifest(name, { baseGen, proto = protocol, reviewBatchSha256 = undefined, imageFailureUniverse, members }) {
        const manifest = {
            ...codec.recordHeader('conference-publication-figure-crop-manifest', 'conference-publication-figure-crop-manifest'),
            conferenceId,
            processId,
            baseGenerationSha256: baseGen.value.generationSha256,
            baseGenerationFileSha256: baseGen.sha256,
            reviewProtocolSha256: proto,
            ...(reviewBatchSha256 !== undefined ? { reviewBatchSha256 } : {}),
            imageFailureUniverse,
            members
        };
        return putFile(path.join(publicationDir, name), manifest);
    }

    // Compile real conference-publication-figure-crop.js inside VM pointing root -> tmpRoot,
    // stubbing ONLY PDF/source/stage/geometry doubles (all file/hash/universe/batch guards are real).
    let onGeometryHook = null;
    let maintenanceScope = null;
    const maintenanceToken = {};
    const sourceHandles = new WeakMap();
    const pdfApi = {
        replayCanonicalReaderPdfSource: (paper, identity) => {
            const h = {};
            const p = Object.values(papers).find(x => x.paperId === paper.id);
            sourceHandles.set(h, {
                paperId: paper.id,
                pdfSha256: p.processItem.sourceProof.pdfSha256,
                sourceIdentity: identity,
                assertUnchanged: () => {}
            });
            return h;
        },
        readVerifiedPublicationReaderPdfSource: h => sourceHandles.get(h),
        readVerifiedPublicationReaderPdfAttestedFigureRef: () => ({
            eligible: false,
            reason: 'original_attested_figure_page_ref_unavailable'
        }),
        assertVerifiedPublicationReaderPdfSourcesUnchanged: handles => {
            for (const h of handles) assert.ok(sourceHandles.has(h));
        }
    };

    const sandbox = {
        fs, Buffer, structuredClone, console, process,
        __dirname: path.join(tmpRoot, 'scripts/lib'),
        __filename: path.join(tmpRoot, 'scripts/lib/conference-publication-figure-crop.js'),
        module: { exports: {} },
        require: id => {
            if (id === 'node:fs') return fs;
            if (id === 'node:path') return path;
            if (id === 'node:crypto') return crypto;
            if (id === 'node:util') {
                return {
                    isDeepStrictEqual: (a, b) => require('node:util').isDeepStrictEqual(
                        JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b))
                    )
                };
            }
            if (id === './protocol-codec') return codec;
            if (id === './python-stable-json.js') return require('../scripts/lib/python-stable-json.js');
            if (id === './repo-rename-path.js' || id === './repo-rename-path') return require('../scripts/lib/repo-rename-path.js');
            if (id === './conference-reader-pdf-identity') return pdfIdentity;
            if (id === './analysis-stop-control') return { withModelRequestsForbidden: fn => fn() };
            if (id === './conference-analysis-adapter') {
                return { loadConferenceAnalysis: ({ executionId }) => loadedByExecutionId.get(executionId) };
            }
            if (id === './conference-reader-publication-evidence') return pdfApi;
            if (id === '../deep-analyzer') {
                return { getApiReaderFigureInventory: artifacts => artifacts.figures };
            }
            if (id === './conference-process') {
                return { assertState: value => { assert.equal(value.processId, processId); return value; } };
            }
            if (id === './conference-postprocess') {
                return {
                    loadPreservedStage: ({ pageProof }) => {
                        const found = stageByManifestSha.get(pageProof.manifestSha256);
                        assert.ok(found, 'fixture stage missing');
                        return { directory: path.dirname(found.filename), manifestFileSha256: found.sha256 };
                    }
                };
            }
            if (id === './conference-reader-review-maintenance') {
                return {
                    readMaintenancePublicationHistory: h => {
                        assert.equal(h, maintenanceToken);
                        return maintenanceScope;
                    }
                };
            }
            throw new Error('unexpected require in fixture: ' + id);
        }
    };
    sandbox.fixtureGeometry = (source, paper, figure) => {
        if (onGeometryHook) onGeometryHook({ source, paper, figure });
        const pixels = Buffer.from(`derived-${paper.id}-fig-${figure.ordinal}`);
        const proof = {
            originalPdfSha256: source.pdfSha256,
            geometry: { page: figure.ordinal, caption: { rawText: figure.caption }, fullPage: true },
            fixture: true
        };
        proof.proofSha256 = stable(proof);
        return { pixels, proof, figureNumber: figure.ordinal };
    };
    const suffix = '\nrunGeometry = (source, paper, figure) => fixtureGeometry(source, paper, figure);\n'
        + 'module.exports._test = { operation, verifyRetroactiveRootFailureExtras };';
    vm.runInNewContext(sourceCode + suffix, sandbox);
    const cropApi = sandbox.module.exports;

    const rawFiles = [
        papers.p1.pageFileRecord,
        papers.p2.pageFileRecord,
        papers.p9.pageFileRecord,
        aggRecord
    ];
    const rawImageFiles = [
        ...papers.p1.imageRecords,
        ...papers.p2.imageRecords,
        ...papers.p9.imageRecords
    ];

    return {
        tmpRoot, runtimeRoot, conferenceId, processId, processDir, publicationDir,
        failuresDir, batchFailuresDir, protocol, otherProtocol,
        papers, rawFiles, rawImageFiles, savedState, stateObj,
        writeFailure, writeBatchFailure, sealGeneration, buildProjectedGeneration,
        buildMember, writeManifest, cropApi,
        setOnGeometryHook: fn => { onGeometryHook = fn; },
        setMaintenanceScope: scope => { maintenanceScope = scope; },
        maintenanceToken
    };
}

test('exact icme-2026 chain: G0(p9 transient) -> v2(G1) -> v3(B1 p9 transient, G2) -> B2 flips p9 to F9 -> plain replay(G2), derive(v4), replay(v4) all succeed', async t => {
    const h = createHarness(t);

    // 1. Base generation G0 (raw)
    const g0 = h.sealGeneration({ files: h.rawFiles, imageFiles: h.rawImageFiles });
    // On G0: p1 fails image/content (F1), p9 fails image/transient (T0)
    const f1 = h.writeFailure({ paperKey: 'p1', stage: 'image', failureKind: 'content' });
    h.writeFailure({ paperKey: 'p9', stage: 'image', failureKind: 'transient' });

    // 2. Root manifest v2 covers F1 (100% of G0 content failures) -> seals G1
    const m2 = h.writeManifest('figure-crop-manifest-v2.json', {
        baseGen: g0,
        imageFailureUniverse: [{
            failureSha256: f1.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p1', 1, f1)]
    });
    const outV2 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m2.filename,
        expectedGenerationSha256: g0.value.generationSha256
    });
    assert.equal(outV2.status, 'complete');
    assert.equal(outV2.derivations.length, 1);
    const g1 = h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m2.filename, outV2);

    // 3. Review G1 -> batch B1: p2 fails image/content (F2), p9 STILL fails transient (T1) on unchanged pageSha!
    const f2 = h.writeFailure({ paperKey: 'p2', stage: 'image', failureKind: 'content' });
    const t1 = h.writeFailure({
        paperKey: 'p9',
        stage: 'image',
        failureKind: 'transient',
        issues: [{ severity: 'error', description: 'transient timeout round 2' }]
    });
    const b1 = h.writeBatchFailure(g1.value, {
        failedByPath: new Map([
            [h.papers.p2.pagePath, f2],
            [h.papers.p9.pagePath, t1]
        ])
    });

    // Cumulative v3 (on G1, reviewBatchSha256 = B1) routes F2 via reader-maintenance (0 new crops, inherits p1)
    const evidenceFile = putFile(path.join(h.publicationDir, 'ev-f2.json'), { kind: 'reader-semantic' });
    const maintManifestFile = putFile(path.join(h.publicationDir, 'maint-f2.json'), { batch: 'fixture' });
    const m3 = h.writeManifest('figure-crop-manifest-v3.json', {
        baseGen: g1,
        reviewBatchSha256: b1.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f2.value.failureSha256,
            routes: [{
                issueIndex: 0,
                kind: 'reader-maintenance',
                evidencePath: evidenceFile.filename,
                evidenceSha256: evidenceFile.sha256,
                maintenanceManifestPath: maintManifestFile.filename,
                maintenanceManifestSha256: maintManifestFile.sha256
            }]
        }],
        members: []
    });
    const outV3 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m3.filename,
        expectedGenerationSha256: g1.value.generationSha256
    });
    assert.equal(outV3.status, 'complete');
    assert.equal(outV3.derivations.length, 1);
    const g2 = h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m3.filename, outV3);

    // 4. Later review batch B2 on G2: p9 (whose pageSha256 is UNCHANGED since G0!) flips transient -> content (F9)!
    const f9 = h.writeFailure({
        paperKey: 'p9',
        stage: 'image',
        failureKind: 'content',
        issues: [
            { severity: 'error', description: 'Figure 1 cropped' },
            { severity: 'error', description: 'Figure 4 cropped' }
        ]
    });
    const b2 = h.writeBatchFailure(g2.value, {
        failedByPath: new Map([[h.papers.p9.pagePath, f9]])
    });

    // 5a. Plain replay of G2 (v3) WITHOUT v4 MUST succeed (W1: B1 proves p9 was transient on G1)!
    const replayedG2 = await h.cropApi.replayPublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m3.filename,
        expectedGenerationSha256: g1.value.generationSha256,
        expectedDerivation: outV3
    });
    assert.equal(replayedG2.derivationSha256, outV3.derivationSha256);

    // 5b. Cumulative v4 (on G2, reviewBatchSha256 = B2, explicitly routing F9) MUST succeed!
    const m4 = h.writeManifest('figure-crop-manifest-v4.json', {
        baseGen: g2,
        reviewBatchSha256: b2.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f9.value.failureSha256,
            routes: [
                { issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] },
                { issueIndex: 1, kind: 'source-page-view', figureOrdinals: [4] }
            ]
        }],
        members: [
            h.buildMember('p9', 1, f9),
            h.buildMember('p9', 4, f9)
        ]
    });
    const outV4 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m4.filename,
        expectedGenerationSha256: g2.value.generationSha256
    });
    assert.equal(outV4.status, 'complete');
    assert.equal(outV4.derivations.length, 3); // 1 inherited (p1:1) + 2 newly derived (p9:1, p9:4)
    const g3 = h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m4.filename, outV4);
    assert.ok(g3.value.generationSha256);

    // 5c. Cold replay of sealed G3 (v4) MUST succeed and match byte-for-byte!
    const replayedG3 = await h.cropApi.replayPublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m4.filename,
        expectedGenerationSha256: g2.value.generationSha256,
        expectedDerivation: outV4
    });
    assert.equal(replayedG3.derivationSha256, outV4.derivationSha256);

    // 6. Negative: cumulative v4 OMITTING F9 from its imageFailureUniverse MUST STILL FAIL CLOSED!
    const m4Bad = h.writeManifest('figure-crop-manifest-v4-omit-f9.json', {
        baseGen: g2,
        reviewBatchSha256: b2.value.batchSha256,
        imageFailureUniverse: [],
        members: []
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m4Bad.filename,
            expectedGenerationSha256: g2.value.generationSha256
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );

    // 7. Negative: brand-new root manifest (replay=false) on G0 omitting F9 MUST STILL FAIL CLOSED!
    const m2NewOmitF9 = h.writeManifest('figure-crop-manifest-new-root-omit-f9.json', {
        baseGen: g0,
        imageFailureUniverse: [{
            failureSha256: f1.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p1', 1, f1)]
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m2NewOmitF9.filename,
            expectedGenerationSha256: g0.value.generationSha256
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );

    // 8. Negative: deleting a declared ancestor failure (F1) MUST STILL FAIL CLOSED during v4 replay!
    fs.unlinkSync(f1.filename);
    await assert.rejects(
        () => h.cropApi.replayPublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m4.filename,
            expectedGenerationSha256: g2.value.generationSha256,
            expectedDerivation: outV4
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );
});

test('2-level chain (no intermediate v3): G0 -> v1(G1) -> B1 flips p9 to F9 -> cumulative v2(B1) succeeds via W2; omitting F9 or unwitnessed top-level replay fails closed', async t => {
    const h = createHarness(t);
    const g0 = h.sealGeneration({ files: h.rawFiles, imageFiles: h.rawImageFiles });
    const f1 = h.writeFailure({ paperKey: 'p1', stage: 'image', failureKind: 'content' });
    h.writeFailure({ paperKey: 'p9', stage: 'image', failureKind: 'transient' });

    const m1 = h.writeManifest('figure-crop-manifest-v1.json', {
        baseGen: g0,
        imageFailureUniverse: [{
            failureSha256: f1.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p1', 1, f1)]
    });
    const outV1 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m1.filename,
        expectedGenerationSha256: g0.value.generationSha256
    });
    const g1 = h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m1.filename, outV1);

    // Batch B1 directly on G1 flips p9 transient -> content (F9). No intermediate batch witnessed p9 as transient on G1!
    const f9 = h.writeFailure({
        paperKey: 'p9',
        stage: 'image',
        failureKind: 'content',
        issues: [{ severity: 'error', description: 'Figure 1 cropped' }]
    });
    const b1 = h.writeBatchFailure(g1.value, {
        failedByPath: new Map([[h.papers.p9.pagePath, f9]])
    });

    // Negative: direct top-level replay of G1 (no descendant batch, no maintenance batch) MUST FAIL CLOSED!
    await assert.rejects(
        () => h.cropApi.replayPublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m1.filename,
            expectedGenerationSha256: g0.value.generationSha256,
            expectedDerivation: outV1
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );

    // Positive: cumulative v2 with reviewBatchSha256 = B1 covering F9 SUCCEEDS via W2!
    const m2 = h.writeManifest('figure-crop-manifest-v2.json', {
        baseGen: g1,
        reviewBatchSha256: b1.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f9.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p9', 1, f9)]
    });
    const outV2 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m2.filename,
        expectedGenerationSha256: g1.value.generationSha256
    });
    assert.equal(outV2.status, 'complete');
    assert.equal(outV2.derivations.length, 2);

    // Replay of v2 also succeeds!
    const replayedV2 = await h.cropApi.replayPublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m2.filename,
        expectedGenerationSha256: g1.value.generationSha256,
        expectedDerivation: outV2
    });
    assert.equal(replayedV2.derivationSha256, outV2.derivationSha256);

    // Positive: maintenance replay directly on G1 with verified reviewBatchSha256 = B1 and declaredFailureShas covering F9 succeeds!
    h.setMaintenanceScope({
        purpose: 'reader-maintenance-historical-publication-evidence',
        processId: h.processId,
        conferenceId: h.conferenceId,
        analysisRoot: path.join(h.runtimeRoot, 'conference-analysis-executions'),
        processDirectory: h.processDir,
        baselineState: h.stateObj,
        baselineStateFileSha256: h.savedState.sha256,
        generation: g1.value,
        generationFileSha256: g1.sha256,
        reviewBatchSha256: b1.value.batchSha256,
        declaredFailureShas: [f9.value.failureSha256],
        assertUnchanged: () => {}
    });
    const maintReplayed = h.cropApi.replayPublicationFigureCropsForMaintenance({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m1.filename,
        expectedGenerationSha256: g0.value.generationSha256,
        expectedDerivation: outV1
    }, h.maintenanceToken);
    assert.equal(maintReplayed.outcome.derivationSha256, outV1.derivationSha256);

    // Negative: maintenance replay on G1 when declaredFailureShas OMITS F9 (and B1 has content F9, not transient) MUST FAIL CLOSED!
    h.setMaintenanceScope({
        purpose: 'reader-maintenance-historical-publication-evidence',
        processId: h.processId,
        conferenceId: h.conferenceId,
        analysisRoot: path.join(h.runtimeRoot, 'conference-analysis-executions'),
        processDirectory: h.processDir,
        baselineState: h.stateObj,
        baselineStateFileSha256: h.savedState.sha256,
        generation: g1.value,
        generationFileSha256: g1.sha256,
        reviewBatchSha256: b1.value.batchSha256,
        declaredFailureShas: [],
        assertUnchanged: () => {}
    });
    assert.throws(
        () => h.cropApi.replayPublicationFigureCropsForMaintenance({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m1.filename,
            expectedGenerationSha256: g0.value.generationSha256,
            expectedDerivation: outV1
        }, h.maintenanceToken),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );
});

test('fail-closed security guards: modified root paper, short-circuit content failure W1 spoof, protocol mismatch, and mid-op TOCTOU drift all reject', async t => {
    const h = createHarness(t);
    const g0 = h.sealGeneration({ files: h.rawFiles, imageFiles: h.rawImageFiles });
    const f1 = h.writeFailure({ paperKey: 'p1', stage: 'image', failureKind: 'content' });

    const m1 = h.writeManifest('figure-crop-manifest-v1.json', {
        baseGen: g0,
        imageFailureUniverse: [{
            failureSha256: f1.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p1', 1, f1)]
    });
    const outV1 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m1.filename,
        expectedGenerationSha256: g0.value.generationSha256
    });
    const g1 = h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m1.filename, outV1);

    // Attack 1: Extra content failure on p1 (which root v1 ALREADY modified, changing p1's pageSha in G1!)
    // MUST FAIL CLOSED even if a descendant batch exists.
    const f1Extra = h.writeFailure({
        paperKey: 'p1',
        pageSha256: h.papers.p1.pageFileRecord.sourceSha256, // G0 raw sha!
        stage: 'image',
        failureKind: 'content',
        issues: [{ severity: 'error', description: 'second content failure on G0 raw p1' }]
    });
    const f2 = h.writeFailure({ paperKey: 'p2', stage: 'image', failureKind: 'content' });
    const b1 = h.writeBatchFailure(g1.value, {
        failedByPath: new Map([[h.papers.p2.pagePath, f2]])
    });
    const m2 = h.writeManifest('figure-crop-manifest-v2.json', {
        baseGen: g1,
        reviewBatchSha256: b1.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f2.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p2', 1, f2)]
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m2.filename,
            expectedGenerationSha256: g1.value.generationSha256
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );
    fs.unlinkSync(f1Extra.filename);

    // Attack 2: Short-circuit content failure on p9 in B1 (stage: 'text', failureKind: 'content')
    // CANNOT act as a W1 witness for an uncovered image/content failure F9 on p9!
    const f9Text = h.writeFailure({
        paperKey: 'p9',
        stage: 'text',
        failureKind: 'content',
        issues: [{ severity: 'error', description: 'text rejection short-circuit' }]
    });
    const f9Image = h.writeFailure({
        paperKey: 'p9',
        stage: 'image',
        failureKind: 'content',
        issues: [{ severity: 'error', description: 'omitted image content failure' }]
    });
    const b1TextShortCircuit = h.writeBatchFailure(g1.value, {
        failedByPath: new Map([
            [h.papers.p2.pagePath, f2],
            [h.papers.p9.pagePath, f9Text]
        ])
    });
    const m2SpoofW1 = h.writeManifest('figure-crop-manifest-v2-spoof-w1.json', {
        baseGen: g1,
        reviewBatchSha256: b1TextShortCircuit.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f2.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p2', 1, f2)]
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m2SpoofW1.filename,
            expectedGenerationSha256: g1.value.generationSha256
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );

    // Attack 3: Descendant batch under a DIFFERENT protocol CANNOT witness F9 under root's protocol!
    const f2OtherProto = h.writeFailure({
        paperKey: 'p2',
        stage: 'image',
        failureKind: 'content',
        proto: h.otherProtocol
    });
    const b1OtherProto = h.writeBatchFailure(g1.value, {
        proto: h.otherProtocol,
        failedByPath: new Map([[h.papers.p2.pagePath, f2OtherProto]])
    });
    const m2OtherProto = h.writeManifest('figure-crop-manifest-v2-other-proto.json', {
        baseGen: g1,
        proto: h.otherProtocol,
        reviewBatchSha256: b1OtherProto.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f2OtherProto.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p2', 1, f2OtherProto)]
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m2OtherProto.filename,
            expectedGenerationSha256: g1.value.generationSha256
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );

    // Attack 4: Mid-operation TOCTOU mutation adding a new failure to page-review-failures/ MUST FAIL CLOSED!
    const b1ValidW2 = h.writeBatchFailure(g1.value, {
        failedByPath: new Map([[h.papers.p9.pagePath, f9Image]])
    });
    const m2Valid = h.writeManifest('figure-crop-manifest-v2-toctou.json', {
        baseGen: g1,
        reviewBatchSha256: b1ValidW2.value.batchSha256,
        imageFailureUniverse: [{
            failureSha256: f9Image.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p9', 1, f9Image)]
    });
    let injected = false;
    h.setOnGeometryHook(() => {
        if (!injected) {
            injected = true;
            h.writeFailure({
                paperKey: 'p2',
                stage: 'image',
                failureKind: 'content',
                issues: [{ severity: 'error', description: 'mid-operation injected failure' }]
            });
        }
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m2Valid.filename,
            expectedGenerationSha256: g1.value.generationSha256
        }),
        /图片拒稿集合在操作中改变/
    );
});

test('zero-new image failures cumulative view inherits parent derivations; missing parent/protocol mismatch/root empty still fail closed', async t => {
    const h = createHarness(t);
    const g0 = h.sealGeneration({ files: h.rawFiles, imageFiles: h.rawImageFiles });
    const f1 = h.writeFailure({ paperKey: 'p1', stage: 'image', failureKind: 'content' });
    const m2 = h.writeManifest('figure-crop-manifest-empty-v2.json', {
        baseGen: g0,
        imageFailureUniverse: [{
            failureSha256: f1.value.failureSha256,
            routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [1] }]
        }],
        members: [h.buildMember('p1', 1, f1)]
    });
    const outV2 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m2.filename,
        expectedGenerationSha256: g0.value.generationSha256
    });
    assert.equal(outV2.status, 'complete');
    assert.equal(outV2.derivations.length, 1);
    const g1 = h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m2.filename, outV2);

    // Parent view exists, and this review batch has zero image/content failures
    // (only a text failure). An empty cumulative universe must inherit the old view.
    const textFailure = h.writeFailure({ paperKey: 'p2', stage: 'text', failureKind: 'content' });
    const b1 = h.writeBatchFailure(g1.value, {
        failedByPath: new Map([[h.papers.p2.pagePath, textFailure]])
    });
    const m3 = h.writeManifest('figure-crop-manifest-empty-v3.json', {
        baseGen: g1,
        reviewBatchSha256: b1.value.batchSha256,
        imageFailureUniverse: [],
        members: []
    });
    const outV3 = await h.cropApi.derivePublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m3.filename,
        expectedGenerationSha256: g1.value.generationSha256
    });
    assert.equal(outV3.status, 'complete');
    assert.equal(outV3.derivations.length, 1);
    assert.equal(outV3.derivations[0].paperId, h.papers.p1.paperId);
    assert.ok(outV3.parentGenerationViewSha256);
    h.buildProjectedGeneration(h.rawFiles, h.rawImageFiles, m3.filename, outV3);
    const replayed = await h.cropApi.replayPublicationFigureCrops({
        runtimeRoot: h.runtimeRoot,
        conferenceId: h.conferenceId,
        processId: h.processId,
        manifestPath: m3.filename,
        expectedGenerationSha256: g1.value.generationSha256,
        expectedDerivation: outV3
    });
    assert.equal(replayed.derivationSha256, outV3.derivationSha256);

    // Negative: cumulative view without a review batch still cannot be empty.
    const m3NoBatch = h.writeManifest('figure-crop-manifest-empty-no-batch.json', {
        baseGen: g1,
        imageFailureUniverse: [],
        members: []
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m3NoBatch.filename,
            expectedGenerationSha256: g1.value.generationSha256
        }),
        /累计出版视图须.*绑定.*真实父审查/
    );

    // Negative: wrong protocol on the empty cumulative manifest is rejected.
    const m3BadProto = h.writeManifest('figure-crop-manifest-empty-bad-protocol.json', {
        baseGen: g1,
        proto: h.otherProtocol,
        reviewBatchSha256: b1.value.batchSha256,
        imageFailureUniverse: [],
        members: []
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: m3BadProto.filename,
            expectedGenerationSha256: g1.value.generationSha256
        }),
        /累计出版视图须.*绑定.*真实父审查/
    );

    // Negative: no parent view at all cannot use an empty universe.
    const mRootEmpty = h.writeManifest('figure-crop-manifest-root-empty.json', {
        baseGen: g0,
        imageFailureUniverse: [],
        members: []
    });
    await assert.rejects(
        () => h.cropApi.derivePublicationFigureCrops({
            runtimeRoot: h.runtimeRoot,
            conferenceId: h.conferenceId,
            processId: h.processId,
            manifestPath: mRootEmpty.filename,
            expectedGenerationSha256: g0.value.generationSha256
        }),
        /清单没有逐项记录原同协议完整图片拒稿universe/
    );
});

test('compatibleReplayImplementation accepts be263ebb (fe690611c5a2) SHAs for both cumulative and root cold replay and rejects forged SHAs', () => {
    const mod = { exports: {} };
    const fn = vm.runInThisContext(wrap(
        sourceCode
        + '\nmodule.exports._compatTest = { compatibleReplayImplementation, regular, BEFORE_RETROACTIVE_UNIVERSE_FIX_MODULE_SHA, BEFORE_RETROACTIVE_UNIVERSE_FIX_CANONICAL_PDF_REPLAY_SHA, BEFORE_RETROACTIVE_UNIVERSE_FIX_RETAINED_SOURCE_REPLAY_SHA };'
    ), { filename: sourceFile });
    fn(mod.exports, createRequire(sourceFile), mod, sourceFile, path.dirname(sourceFile));
    const api = mod.exports._compatTest;

    const implFiles = [
        ['moduleSha256', 'scripts/lib/conference-publication-figure-crop.js'],
        ['cliSha256', 'scripts/lib/conference-publication-figure-crop-replay-cli.js'],
        ['geometrySha256', 'scripts/conference_publication_figure_crop.py'],
        ['sharedPageGeometrySha256', 'scripts/reader_pdf_page_geometry.py'],
        ['canonicalPdfReplaySha256', 'scripts/lib/conference-reader-publication-evidence.js'],
        ['retainedSourceReplaySha256', 'scripts/lib/conference-retained-source-replay.js']
    ];
    const live = Object.fromEntries(implFiles.map(([k, rel]) => [k, api.regular(path.join(repoRoot, rel)).sha256]));
    const liveWithComplete = {
        ...live,
        completePageCliSha256: api.regular(path.join(repoRoot, 'scripts/conference_publication_original_page.py')).sha256
    };

    const savedBe263 = {
        ...live,
        moduleSha256: api.BEFORE_RETROACTIVE_UNIVERSE_FIX_MODULE_SHA,
        canonicalPdfReplaySha256: api.BEFORE_RETROACTIVE_UNIVERSE_FIX_CANONICAL_PDF_REPLAY_SHA,
        retainedSourceReplaySha256: api.BEFORE_RETROACTIVE_UNIVERSE_FIX_RETAINED_SOURCE_REPLAY_SHA
    };
    assert.deepEqual(api.compatibleReplayImplementation(savedBe263, live, true), savedBe263);
    assert.deepEqual(api.compatibleReplayImplementation(savedBe263, live, false), savedBe263);

    const savedBe263Complete = {
        ...liveWithComplete,
        moduleSha256: api.BEFORE_RETROACTIVE_UNIVERSE_FIX_MODULE_SHA,
        canonicalPdfReplaySha256: api.BEFORE_RETROACTIVE_UNIVERSE_FIX_CANONICAL_PDF_REPLAY_SHA,
        retainedSourceReplaySha256: api.BEFORE_RETROACTIVE_UNIVERSE_FIX_RETAINED_SOURCE_REPLAY_SHA
    };
    assert.deepEqual(api.compatibleReplayImplementation(savedBe263Complete, liveWithComplete, true), savedBe263Complete);
    assert.deepEqual(api.compatibleReplayImplementation(savedBe263Complete, liveWithComplete, false), savedBe263Complete);

    // Previous pre-empty-inheritance module implementation must still replay old views.
    const savedZero = { ...live, moduleSha256: '403acce1bf79393d003d8f16bbef18e1d123d2c91962316f04d88e1e0a41e451' };
    assert.deepEqual(api.compatibleReplayImplementation(savedZero, live, true), savedZero);
    assert.deepEqual(api.compatibleReplayImplementation(savedZero, live, false), savedZero);
    const savedZeroComplete = { ...liveWithComplete, moduleSha256: '403acce1bf79393d003d8f16bbef18e1d123d2c91962316f04d88e1e0a41e451' };
    assert.deepEqual(api.compatibleReplayImplementation(savedZeroComplete, liveWithComplete, true), savedZeroComplete);

    // Forged module, geometry, or retained-source SHA MUST NOT match saved
    assert.deepEqual(api.compatibleReplayImplementation({ ...savedBe263, moduleSha256: 'a'.repeat(64) }, live, true), live);
    assert.deepEqual(api.compatibleReplayImplementation({ ...savedBe263, geometrySha256: 'b'.repeat(64) }, live, true), live);
    assert.deepEqual(api.compatibleReplayImplementation({ ...savedBe263, retainedSourceReplaySha256: 'c'.repeat(64) }, live, true), live);
});
