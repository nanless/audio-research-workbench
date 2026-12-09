'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    LIFECYCLE_GC_CONTRACT,
    LIFECYCLE_GC_DEFAULT_CATEGORIES,
    LIFECYCLE_REJECTED_EVIDENCE_UNSUPPORTED_REASON,
    RECLAIMED_REJECTED_BULK_CONTRACT,
    RECLAIMED_REJECTED_BULK_FILENAME,
    getStorageStatus,
    buildLifecycleGcPlan,
    runLifecycleGc,
    buildPdfDedupePlan,
    getPdfDuplicateReport,
    writeAtomicJsonFile,
    main
} = require('../scripts/runtime-storage.js');
const storageReport = require('../scripts/storage-report.js');

const NOW_MS = Date.parse('2026-12-09T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function sha256(content) {
    return crypto.createHash('sha256').update(content).digest('hex');
}

function makeProject() {
    const projectRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'runtime-lifecycle-gc-test-'));
    fs.mkdirSync(path.join(projectRoot, 'data', 'current'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'data', 'archive'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'data', 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'logs'), { recursive: true });
    return projectRoot;
}

function writeFile(projectRoot, relative, content = 'x', mtimeMs = NOW_MS - 10 * DAY_MS) {
    const filePath = path.join(projectRoot, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    const date = new Date(mtimeMs);
    fs.utimesSync(filePath, date, date);
    return filePath;
}

function writeJson(projectRoot, relative, obj, mtimeMs = NOW_MS - 10 * DAY_MS) {
    return writeFile(projectRoot, relative, `${JSON.stringify(obj, null, 2)}\n`, mtimeMs);
}

function setDirMtime(projectRoot, relative, mtimeMs) {
    const dirPath = path.join(projectRoot, relative);
    const date = new Date(mtimeMs);
    fs.utimesSync(dirPath, date, date);
}

function createStagingLeaf(projectRoot, uuid, tagSha, rendererSha, options = {}) {
    const relDir = `data/runtime/conference-page-staging/${uuid}/${tagSha}/${rendererSha}`;
    const mtimeMs = options.mtimeMs ?? (NOW_MS - 10 * DAY_MS);
    const assetMtimeMs = options.assetMtimeMs ?? mtimeMs;
    writeFile(projectRoot, `${relDir}/page.md`, options.pageContent ?? '# Paper Page\n', mtimeMs);
    writeFile(projectRoot, `${relDir}/assets/fig1.png`, options.assetContent ?? 'PNGDATA123456', assetMtimeMs);
    setDirMtime(projectRoot, `${relDir}/assets`, assetMtimeMs);
    if (options.manifestSha256 !== null) {
        writeJson(projectRoot, `${relDir}/manifest.json`, {
            contract: 'conference-page-stage-manifest-v1',
            version: 1,
            analysisExecutionId: uuid,
            manifestSha256: options.manifestSha256 || sha256(`${uuid}/${tagSha}/${rendererSha}`)
        }, mtimeMs);
    }
    setDirMtime(projectRoot, relDir, mtimeMs);
    return path.join(projectRoot, relDir);
}

function createConferenceEvidenceSetup(projectRoot, confConfig) {
    const {
        conferenceId,
        processId,
        filterId,
        evidenceRunId,
        publishState = 'passed', // 'passed' | 'failed' | 'no-url-acceptance' | 'unpublished'
        completionStatus = 'complete',
        papers = [],
        extraFilterRuns = [],
        extraProcessPaperIds = []
    } = confConfig;

    // 1. conference-publications
    if (publishState !== 'unpublished') {
        const pubObj = {
            contract: 'conference-publication-receipt-v1',
            conferenceId,
            processId,
            remoteVerifiedOid: 'a'.repeat(40)
        };
        if (publishState === 'passed') {
            pubObj.urlAcceptance = { status: 'passed', verifiedAt: '2026-12-01T00:00:00.000Z' };
        } else if (publishState === 'failed') {
            pubObj.urlAcceptance = { status: 'failed' };
        }
        writeJson(projectRoot, `data/runtime/conference-publications/${conferenceId}/${processId}/publish.json`, pubObj);
    }

    // 2. conference-processes
    const procItems = {};
    for (const p of papers) {
        if (p.decision === 'included') {
            procItems[p.paperId] = { paperId: p.paperId, status: 'complete' };
        }
    }
    for (const pid of extraProcessPaperIds) {
        procItems[pid] = { paperId: pid, status: 'pending' };
    }
    writeJson(projectRoot, `data/runtime/conference-processes/${processId}/state.json`, {
        contract: 'conference-process-state-v1',
        processId,
        authority: { conferenceId, filterId },
        items: procItems
    });

    // 3. conference-filters
    const decisions = {};
    const included = [];
    for (const p of papers) {
        decisions[p.paperId] = { status: p.decision };
        if (p.decision === 'included') {
            included.push({ paperId: p.paperId, sourceSha256: sha256(p.paperId) });
        }
    }
    writeJson(projectRoot, `data/runtime/conference-filters/${filterId}/state.json`, {
        contract: 'conference-filter-state-v1',
        filterId,
        input: {
            conferenceId,
            evidence: { runId: evidenceRunId }
        },
        completion: completionStatus === null ? undefined : { status: completionStatus },
        decisions
    });
    writeJson(projectRoot, `data/runtime/conference-filters/${filterId}/selection-receipt.json`, {
        contract: 'conference-filter-selection-receipt-v5',
        filterId,
        included
    });

    for (const extra of extraFilterRuns) {
        writeJson(projectRoot, `data/runtime/conference-filters/${extra.filterId}/state.json`, {
            contract: 'conference-filter-state-v1',
            filterId: extra.filterId,
            input: {
                conferenceId: extra.conferenceId || conferenceId,
                evidence: { runId: evidenceRunId }
            },
            completion: { status: extra.completionStatus ?? 'complete' },
            decisions: extra.decisions || {}
        });
        if (extra.included) {
            writeJson(projectRoot, `data/runtime/conference-filters/${extra.filterId}/selection-receipt.json`, {
                contract: 'conference-filter-selection-receipt-v5',
                filterId: extra.filterId,
                included: extra.included
            });
        }
        if (extra.verifiedPublishProcessId) {
            writeJson(projectRoot, `data/runtime/conference-processes/${extra.verifiedPublishProcessId}/state.json`, {
                contract: 'conference-process-state-v1',
                processId: extra.verifiedPublishProcessId,
                authority: { conferenceId: extra.conferenceId || conferenceId, filterId: extra.filterId },
                items: {}
            });
            writeJson(
                projectRoot,
                `data/runtime/conference-publications/${extra.conferenceId || conferenceId}/${extra.verifiedPublishProcessId}/publish.json`,
                {
                    contract: 'conference-publication-receipt-v1',
                    conferenceId: extra.conferenceId || conferenceId,
                    processId: extra.verifiedPublishProcessId,
                    remoteVerifiedOid: 'b'.repeat(40),
                    urlAcceptance: { status: 'passed' }
                }
            );
        }
    }

    // 4. conference-filter-evidence-runs
    const members = [];
    const createdItems = {};
    for (const p of papers) {
        const itemName = p.itemName || sha256(p.paperId);
        const itemRel = `data/runtime/conference-filter-evidence-runs/${evidenceRunId}/items/${itemName}`;
        const pdfBytes = Buffer.from(p.pdfBytes || `%PDF-1.7-content-${p.paperId}`);
        const pdfHash = sha256(pdfBytes);
        const artifactsStr = JSON.stringify({
            visualAudit: { pages: [{ pngBase64: 'A'.repeat(2048) }] },
            paperId: p.paperId
        });
        const artifactsHash = sha256(artifactsStr);

        writeFile(projectRoot, `${itemRel}/paper.pdf`, pdfBytes);
        writeFile(projectRoot, `${itemRel}/artifacts.json`, artifactsStr);
        writeFile(projectRoot, `${itemRel}/text.txt`, `Extracted text for ${p.paperId}\n`);
        writeJson(projectRoot, `${itemRel}/metadata.json`, { paperId: p.paperId, conference: { id: conferenceId } });
        writeJson(projectRoot, `${itemRel}/request.json`, { paperId: p.paperId });
        writeJson(projectRoot, `${itemRel}/evidence-receipt.json`, {
            contract: 'conference-filter-evidence-receipt-v1',
            runId: evidenceRunId,
            paperId: p.paperId,
            discovery: { pdfSha256: pdfHash }
        });
        writeJson(projectRoot, `${itemRel}/extraction-receipt.json`, {
            contract: 'conference-pdf-extraction-receipt-v2',
            paperId: p.paperId,
            source: { pdf: { file: 'paper.pdf', sha256: pdfHash } }
        });

        members.push({ paperId: p.paperId, itemName, status: 'ready' });
        createdItems[p.paperId] = {
            itemDir: path.join(projectRoot, itemRel),
            itemName,
            pdfHash,
            pdfBytesLen: pdfBytes.length,
            artifactsHash,
            artifactsBytesLen: Buffer.byteLength(artifactsStr, 'utf8')
        };
    }

    writeJson(projectRoot, `data/runtime/conference-filter-evidence-runs/${evidenceRunId}/state.json`, {
        contract: 'conference-filter-evidence-state-v1',
        binding: { runId: evidenceRunId, conference: { id: conferenceId } },
        members
    });
    writeJson(projectRoot, `data/runtime/conference-filter-evidence-runs/${evidenceRunId}/evidence-catalog.json`, { members });
    writeJson(projectRoot, `data/runtime/conference-filter-evidence-runs/${evidenceRunId}/evidence-report.json`, { total: members.length });

    return createdItems;
}

describe('生命周期存储回收 (lifecycle-gc)', () => {
    it('staging: 完整保留 process/publication/aggregate/maintenance/figure-crop/review/superseded 引用，并对全部无活跃兄弟世代及嵌套文件严格执行 7 天宽限期', () => {
        const projectRoot = makeProject();
        try {
            const tag = '1'.repeat(64);
            const liveProcSha = sha256('live-proc');
            const liveUpgradeSha = sha256('live-upgrade');
            const liveAggSha = sha256('live-agg');
            const liveMaintSha = sha256('live-maint');
            const liveAdoptionSha = sha256('live-adoption');
            const liveFigureCropSha = sha256('live-figure-crop');
            const liveReviewSha = sha256('live-review');
            const liveSupersededGenSha = sha256('live-superseded-gen');

            // 12 个必须保留的活跃/冷重放引用世代
            const liveProcDir = createStagingLeaf(projectRoot, 'uuid-proc', tag, 'a'.repeat(64), {
                manifestSha256: liveProcSha,
                mtimeMs: NOW_MS - 1 * DAY_MS
            });
            const liveUpgradeDir = createStagingLeaf(projectRoot, 'uuid-upgrade', tag, 'b'.repeat(64), {
                manifestSha256: liveUpgradeSha
            });
            const livePubFileDir = createStagingLeaf(projectRoot, 'uuid-pub-file', tag, 'c'.repeat(64));
            const livePubImgDir = createStagingLeaf(projectRoot, 'uuid-pub-img', tag, 'd'.repeat(64));
            const liveFpvRawFileDir = createStagingLeaf(projectRoot, 'uuid-fpv-file', tag, 'e'.repeat(64));
            const liveFpvRawImgDir = createStagingLeaf(projectRoot, 'uuid-fpv-img', tag, 'f'.repeat(64));
            const liveAggDir = createStagingLeaf(projectRoot, 'uuid-agg', tag, '0'.repeat(64), {
                manifestSha256: liveAggSha
            });
            const liveMaintDir = createStagingLeaf(projectRoot, 'uuid-maint', tag, '6'.repeat(64), {
                manifestSha256: liveMaintSha
            });
            const liveAdoptionDir = createStagingLeaf(projectRoot, 'uuid-adoption', tag, '7'.repeat(64), {
                manifestSha256: liveAdoptionSha
            });
            const liveFigureCropDir = createStagingLeaf(projectRoot, 'uuid-figcrop', tag, '8'.repeat(64), {
                manifestSha256: liveFigureCropSha
            });
            const liveReviewDir = createStagingLeaf(projectRoot, 'uuid-review', tag, '9'.repeat(64), {
                manifestSha256: liveReviewSha
            });
            const liveSupersededGenDir = createStagingLeaf(projectRoot, 'uuid-supgen', tag, 'a1'.repeat(32), {
                manifestSha256: liveSupersededGenSha
            });

            // 4 个应被回收的明确未引用世代
            const supersededWithManifest = createStagingLeaf(projectRoot, 'uuid-proc', tag, '1'.repeat(64), {
                manifestSha256: sha256('old-superseded'),
                mtimeMs: NOW_MS - 2 * DAY_MS // 早于同 UUID 的 liveProcDir (NOW_MS - 1d)
            });
            const oldOrphanWithManifest = createStagingLeaf(projectRoot, 'uuid-old-orphan', tag, '2'.repeat(64), {
                manifestSha256: sha256('old-orphan-manifest'),
                mtimeMs: NOW_MS - 8 * DAY_MS // 超过 7 天且零引用
            });
            const supersededNoManifest = createStagingLeaf(projectRoot, 'uuid-proc', tag, '3'.repeat(64), {
                manifestSha256: null,
                mtimeMs: NOW_MS - 3 * DAY_MS // 早于同 UUID 的 liveProcDir (NOW_MS - 1d)
            });
            const staleNoManifest = createStagingLeaf(projectRoot, 'uuid-stale-orphan', tag, '4'.repeat(64), {
                manifestSha256: null,
                mtimeMs: NOW_MS - 8 * DAY_MS // 超过 7 天且零引用
            });

            // 4 个应被 7 天宽限期保留的近期未提交世代（Blocker #6 回归验证）
            const recentOrphanWithManifest = createStagingLeaf(projectRoot, 'uuid-recent-orphan-manifest', tag, '5'.repeat(64), {
                manifestSha256: sha256('recent-orphan-manifest'),
                mtimeMs: NOW_MS - 2 * DAY_MS // 有 validManifest 但无活跃兄弟且 < 7 天，必须保留！
            });
            const recentIncompleteNoManifest = createStagingLeaf(projectRoot, 'uuid-recent-wip', tag, '51'.repeat(32), {
                manifestSha256: null,
                mtimeMs: NOW_MS - 2 * DAY_MS
            });
            const oldLeafWithRecentNestedAsset = createStagingLeaf(projectRoot, 'uuid-nested-asset-recent', tag, '52'.repeat(32), {
                manifestSha256: sha256('nested-recent-asset'),
                mtimeMs: NOW_MS - 10 * DAY_MS,
                assetMtimeMs: NOW_MS - 1 * DAY_MS // 叶目录本身 10 天前，但 assets/fig1.png 仅 1 天前，必须保留！
            });
            const newerSiblingBeforeCommit = createStagingLeaf(projectRoot, 'uuid-proc', tag, '53'.repeat(32), {
                manifestSha256: sha256('newer-than-live'),
                mtimeMs: NOW_MS - 12 * 60 * 60 * 1000 // 比 liveProcDir 更新且 < 7 天（尚未提交 state.json），必须保留！
            });

            // 写入权威引用：process state.json + source-upgrade + review-reader-maintenance + review-reanalysis-adoption
            writeJson(projectRoot, 'data/runtime/conference-processes/proc-1/state.json', {
                processId: 'proc-1',
                items: {
                    p1: { analysisRunId: 'uuid-proc', pageProof: { manifestSha256: liveProcSha } }
                }
            });
            writeJson(projectRoot, 'data/runtime/conference-processes/proc-1/source-upgrade-abc/state.json', {
                upgradeId: 'abc',
                items: {
                    p2: { analysisRunId: 'uuid-upgrade', pageProof: { manifestSha256: liveUpgradeSha } }
                }
            });
            writeJson(projectRoot, 'data/runtime/conference-processes/proc-1/review-reader-maintenance/batch-1/baseline-state.json', {
                items: {
                    pMaint: { pageProof: { manifestSha256: liveMaintSha } }
                }
            });
            writeJson(projectRoot, 'data/runtime/conference-processes/proc-1/review-reanalysis-adoption-001.json', {
                adopted: { manifestSha256: liveAdoptionSha }
            });

            // 写入权威引用：publication generation.json + figure-crop-derivations + review.json + generation.superseded-*.json
            writeJson(projectRoot, 'data/runtime/conference-publications/demo-2026/proc-1/generation.json', {
                files: [{
                    sourcePath: `/Users/old/audio-paper-digest/data/runtime/conference-page-staging/uuid-pub-file/${tag}/${'c'.repeat(64)}/page.md`
                }],
                imageFiles: [{
                    sourcePath: `/Users/old/audio-research-workbench/data/runtime/conference-page-staging/uuid-pub-img/${tag}/${'d'.repeat(64)}/assets/fig1.png`
                }],
                figurePublicationView: {
                    rawFiles: [{
                        sourcePath: `data/runtime/conference-page-staging/uuid-fpv-file/${tag}/${'e'.repeat(64)}/page.md`
                    }],
                    rawImageFiles: [{
                        sourcePath: `data/runtime/conference-page-staging/uuid-fpv-img/${tag}/${'f'.repeat(64)}/assets/fig1.png`
                    }]
                }
            });
            writeJson(projectRoot, 'data/runtime/conference-publications/demo-2026/proc-1/figure-crop-derivations/hash1/proof.json', {
                originalStageManifestSha256: liveFigureCropSha
            });
            writeJson(projectRoot, 'data/runtime/conference-publications/demo-2026/proc-1/review.json', {
                pages: [{ stageManifestSha256: liveReviewSha }]
            });
            writeJson(projectRoot, 'data/runtime/conference-publications/demo-2026/proc-1/generation.superseded-123456789abc.json', {
                files: [{ manifestSha256: liveSupersededGenSha }]
            });

            // 写入权威引用：aggregate manifest.json
            writeJson(projectRoot, 'data/runtime/conference-aggregates/demo-2026/agg-1/manifest.json', {
                members: [{ paperId: 'p-agg', pageManifestSha256: liveAggSha }]
            });

            // Dry-run 检查
            const plan = buildLifecycleGcPlan({ projectRoot, nowMs: NOW_MS, scope: 'staging' });
            assert.equal(plan.contract, LIFECYCLE_GC_CONTRACT);
            assert.equal(plan.mode, 'dry-run');
            assert.deepEqual(plan.blockers, []);
            assert.equal(plan.categories.staging.retained.referenced, 12);
            assert.equal(plan.categories.staging.retained.recent, 4);

            const candidatePaths = plan.candidates.map(c => c.path).sort();
            assert.deepEqual(candidatePaths, [
                supersededWithManifest,
                oldOrphanWithManifest,
                supersededNoManifest,
                staleNoManifest
            ].sort());
            // Dry-run 绝不删任何目录
            for (const p of candidatePaths) assert.equal(fs.existsSync(p), true);

            // --apply 执行回收
            const applied = runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'staging', apply: true });
            assert.equal(applied.mode, 'apply');
            assert.equal(applied.reclaimedCount, 4);
            assert.ok(applied.reclaimedBytes > 0);
            for (const p of candidatePaths) assert.equal(fs.existsSync(p), false, `应已删除 ${p}`);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/conference-page-staging/uuid-old-orphan')), false);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/conference-page-staging/uuid-stale-orphan')), false);

            // 全部 12 个引用目录与 4 个宽限期内目录必须 100% 完好
            for (const kept of [
                liveProcDir,
                liveUpgradeDir,
                livePubFileDir,
                livePubImgDir,
                liveFpvRawFileDir,
                liveFpvRawImgDir,
                liveAggDir,
                liveMaintDir,
                liveAdoptionDir,
                liveFigureCropDir,
                liveReviewDir,
                liveSupersededGenDir,
                recentOrphanWithManifest,
                recentIncompleteNoManifest,
                oldLeafWithRecentNestedAsset,
                newerSiblingBeforeCommit
            ]) {
                assert.equal(fs.existsSync(kept), true, `不应删除 ${kept}`);
            }

            // 再次执行幂等
            const second = runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'staging', apply: true });
            assert.equal(second.reclaimedCount, 0);
        } finally {
            fs.rmSync(projectRoot, { recursive: true, force: true });
        }
    });

    it('sources: 递归扫描嵌套 implementationSha256/sourceGeneration 及 runs/staging/staging-specs/analysis-executions，仅回收真正无引用 generation', () => {
        const projectRoot = makeProject();
        try {
            const shaLedger = 'a'.repeat(64);
            const shaProcNested = 'b'.repeat(64);
            const shaPub = 'c'.repeat(64);
            const shaCss = 'd'.repeat(64);
            const shaRun = '1'.repeat(64);
            const shaStaging = '2'.repeat(64);
            const shaSpec = '3'.repeat(64);
            const shaAnalysisExec = '4'.repeat(64);
            const shaUnused = 'e'.repeat(64);

            for (const sha of [shaLedger, shaProcNested, shaPub, shaCss, shaRun, shaStaging, shaSpec, shaAnalysisExec, shaUnused]) {
                writeFile(projectRoot, `data/runtime/conference-sources/generation-${sha}/demo-2026/paper.pdf`, `%PDF-${sha.slice(0, 8)}`);
            }
            // 旧版非 generation-* 目录必须永不回收
            writeFile(projectRoot, 'data/runtime/conference-sources/aistats-2026-2026/paper/pdf.pdf', '%PDF-legacy');

            // 覆盖全部 8 个引用根及深层嵌套字段（Non-blocking #1 回归验证）
            writeJson(projectRoot, `data/runtime/conference-ledgers/demo-2026-1234567890abcdef-${shaLedger.slice(0, 12)}-ledger.json`, {
                conference: { id: 'demo-2026', year: 2026 },
                members: []
            });
            writeJson(projectRoot, 'data/runtime/conference-processes/proc-src/state.json', {
                processId: 'proc-src',
                nested: { deep: { sourceImplementationSha256: shaProcNested } },
                items: {}
            });
            writeJson(projectRoot, 'data/runtime/conference-publications/demo-2026/proc-pub/generation.json', {
                metadata: { implementationSha256: shaPub },
                files: []
            });
            writeFile(projectRoot, `data/runtime/conference-staging-sources/paper-00112233445566778899aabb-${shaCss.slice(0, 12)}.pdf`, '%PDF-staged');
            writeJson(projectRoot, `data/runtime/conference-runs/demo-2026-1234567890abcdef-${shaRun.slice(0, 12)}-run.json`, {
                run: { status: 'ready' }
            });
            writeJson(projectRoot, `data/runtime/conference-staging/demo-2026-1234567890abcdef-${shaStaging.slice(0, 12)}-staging-receipt.json`, {
                staging: { ok: true }
            });
            writeJson(projectRoot, `data/runtime/conference-staging-specs/demo-2026-1234567890abcdef-${shaSpec.slice(0, 12)}-source-seal.json`, {
                seal: { ok: true }
            });
            writeJson(projectRoot, 'data/runtime/conference-analysis-executions/exec-1/publication-evidence.json', {
                evidence: { descriptor: { sourceGeneration: `generation-${shaAnalysisExec}` } }
            });

            const plan = buildLifecycleGcPlan({ projectRoot, nowMs: NOW_MS, scope: 'sources' });
            assert.deepEqual(plan.blockers, []);
            assert.equal(plan.categories.sources.retained.referenced, 8);
            assert.equal(plan.categories.sources.retained.nonGeneration, 1);
            assert.equal(plan.candidates.length, 1);
            assert.equal(plan.candidates[0].generation, `generation-${shaUnused}`);

            const applied = runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'sources', apply: true });
            assert.equal(applied.reclaimedCount, 1);
            assert.equal(fs.existsSync(path.join(projectRoot, `data/runtime/conference-sources/generation-${shaUnused}`)), false);
            for (const sha of [shaLedger, shaProcNested, shaPub, shaCss, shaRun, shaStaging, shaSpec, shaAnalysisExec]) {
                assert.equal(fs.existsSync(path.join(projectRoot, `data/runtime/conference-sources/generation-${sha}`)), true);
            }
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/conference-sources/aistats-2026-2026')), true);
        } finally {
            fs.rmSync(projectRoot, { recursive: true, force: true });
        }
    });

    it('scratch: 扫描 archive 与全部日更运行目录并保护含 official-modality-scope-v1 的 filter-scope-v1', () => {
        const projectRoot = makeProject();
        try {
            // 应回收的未引用临时目录
            const expectedReclaim = [
                'data/runtime/branch-cleanup-20261015-012255',
                'data/runtime/project-cleanup-20261103',
                'data/runtime/aborted-1117',
                'data/runtime/daily-tag-cards-20261016',
                'data/runtime/daily-resume-20261011-20261014-093646'
            ];
            for (const dir of expectedReclaim) {
                writeFile(projectRoot, `${dir}/sample.txt`, `payload-${dir}`);
            }

            // Blocker #5 回归验证：被各参考根引用的目录全部受保护
            writeFile(projectRoot, 'data/runtime/daily-20261020-full/operator-manifest.json', '{}');
            writeJson(projectRoot, 'data/current/blog-generation-manifest-2026-10-20.json', {
                manifestFile: '/old/audio-paper-digest/data/runtime/daily-20261020-full/operator-manifest.json'
            });
            writeFile(projectRoot, 'data/runtime/daily-20261016-full/a.json', '{}');
            writeJson(projectRoot, 'data/archive/2026-10-16/manifest.json', {
                source: 'data/runtime/daily-20261016-full/a.json'
            });
            writeFile(projectRoot, 'data/runtime/daily-execution-20261015/run.json', '{}');
            writeJson(projectRoot, 'data/runtime/daily-acceptance/2026-10-15/audit.json', {
                ref: 'data/runtime/daily-execution-20261015/run.json'
            });
            writeFile(projectRoot, 'data/runtime/aborted-ref-pub-inputs/x.json', '{}');
            writeJson(projectRoot, 'data/runtime/daily-publication-inputs/2026-12-01/input.json', {
                ref: 'data/runtime/aborted-ref-pub-inputs/x.json'
            });
            writeFile(projectRoot, 'data/runtime/aborted-ref-repub/x.json', '{}');
            writeJson(projectRoot, 'data/runtime/blog-republication-archives/2026-09-08/manifest.json', {
                ref: 'data/runtime/aborted-ref-repub/x.json'
            });
            writeFile(projectRoot, 'data/runtime/aborted-referenced-by-pub/note.txt', 'keep');
            writeJson(projectRoot, 'data/runtime/conference-publications/demo-2026/proc-1/generation.json', {
                note: 'data/runtime/aborted-referenced-by-pub/note.txt'
            });

            // Blocker #5 回归验证：data/archive/*/filter-decisions.json 含 official-modality-scope-v1 时
            // 即使不出现字面 "filter-scope-v1"，也必须保护 fetched-arxiv-sources/filter-scope-v1！
            writeFile(projectRoot, 'data/runtime/fetched-arxiv-sources/filter-scope-v1/2026-10-11/source.pdf', '%PDF-old-v1');
            writeJson(projectRoot, 'data/archive/2026-10-11/filter-decisions.json', {
                policy: 'official-modality-scope-v1',
                decisions: []
            });
            writeFile(projectRoot, 'data/runtime/fetched-arxiv-sources/filter-scope/2026-12-01/source.pdf', '%PDF-active');
            writeFile(projectRoot, 'data/runtime/daily-execution-notes/notes.md', 'keep');

            const plan = buildLifecycleGcPlan({ projectRoot, nowMs: NOW_MS, scope: 'scratch' });
            assert.deepEqual(plan.blockers, []);
            assert.equal(plan.categories.scratch.retained.referenced, 7);
            assert.deepEqual(
                plan.candidates.map(c => c.relativePath).sort(),
                expectedReclaim.slice().sort()
            );

            const applied = runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'scratch', apply: true });
            assert.equal(applied.reclaimedCount, expectedReclaim.length);
            for (const dir of expectedReclaim) {
                assert.equal(fs.existsSync(path.join(projectRoot, dir)), false);
            }
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/fetched-arxiv-sources/filter-scope-v1/2026-10-11/source.pdf')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/daily-20261016-full/a.json')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/daily-execution-20261015/run.json')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/aborted-ref-pub-inputs/x.json')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/aborted-ref-repub/x.json')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/daily-20261020-full/operator-manifest.json')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/aborted-referenced-by-pub/note.txt')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/fetched-arxiv-sources/filter-scope/2026-12-01/source.pdf')), true);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/daily-execution-notes/notes.md')), true);
        } finally {
            fs.rmSync(projectRoot, { recursive: true, force: true });
        }
    });

    it('rejected-evidence (Blocker #4 + Non-blocking #3): 默认 --scope all 排除，显式 --scope 仅支持只读预览并拒绝 --apply；跳过含未完成/未验证同会议兄弟 filter 的 run；核验回执路径绑定与 0o600 权限', () => {
        const projectRoot = makeProject();
        try {
            // 会议 A：单一已完成且已验证发布 filter -> 仅被拒论文出现在只读预览中
            const confAItems = createConferenceEvidenceSetup(projectRoot, {
                conferenceId: 'aaai-2026',
                processId: 'proc-aaai',
                filterId: 'filter-aaai',
                evidenceRunId: 'ev-aaai',
                publishState: 'passed',
                completionStatus: 'complete',
                papers: [
                    { paperId: 'aaai:selected-1', decision: 'included' },
                    { paperId: 'aaai:pending-1', decision: 'pending' },
                    { paperId: 'aaai:rejected-1', decision: 'excluded' }
                ]
            });

            // 会议 B（同会议兄弟 filter 未验证/未完成）：Blocker #4(c)(i) 回归验证 — 必须整批跳过！
            createConferenceEvidenceSetup(projectRoot, {
                conferenceId: 'cvpr-2026',
                processId: 'proc-cvpr',
                filterId: 'filter-cvpr-published',
                evidenceRunId: 'ev-cvpr',
                publishState: 'passed',
                completionStatus: 'complete',
                papers: [
                    { paperId: 'cvpr:selected-1', decision: 'included' },
                    { paperId: 'cvpr:rejected-1', decision: 'excluded' }
                ],
                extraFilterRuns: [{
                    filterId: 'filter-cvpr-sibling-pending',
                    conferenceId: 'cvpr-2026',
                    completionStatus: 'pending',
                    decisions: { 'cvpr:rejected-1': { status: 'excluded' } }
                }]
            });

            // 会议 C（同会议兄弟 filter 已 complete 但未绑定 verified publish.json）：也必须整批跳过！
            createConferenceEvidenceSetup(projectRoot, {
                conferenceId: 'aistats-2026',
                processId: 'proc-aistats',
                filterId: 'filter-aistats-published',
                evidenceRunId: 'ev-aistats',
                publishState: 'passed',
                completionStatus: 'complete',
                papers: [
                    { paperId: 'aistats:rejected-1', decision: 'excluded' }
                ],
                extraFilterRuns: [{
                    filterId: 'filter-aistats-sibling-unverified',
                    conferenceId: 'aistats-2026',
                    completionStatus: 'complete',
                    decisions: { 'aistats:rejected-1': { status: 'excluded' } }
                }]
            });

            // 会议 D：filter 自身 completion.status !== 'complete' -> 必须跳过
            createConferenceEvidenceSetup(projectRoot, {
                conferenceId: 'acl-2026',
                processId: 'proc-acl',
                filterId: 'filter-acl',
                evidenceRunId: 'ev-acl',
                publishState: 'passed',
                completionStatus: 'pending',
                papers: [{ paperId: 'acl:rejected-1', decision: 'excluded' }]
            });

            // 会议 E：未发布 -> 必须跳过
            createConferenceEvidenceSetup(projectRoot, {
                conferenceId: 'icml-2026',
                processId: 'proc-icml',
                filterId: 'filter-icml',
                evidenceRunId: 'ev-icml',
                publishState: 'unpublished',
                papers: [{ paperId: 'icml:rejected-1', decision: 'excluded' }]
            });

            // 1. 默认 --scope all 不含 rejected-evidence
            const allPlan = buildLifecycleGcPlan({ projectRoot, nowMs: NOW_MS, scope: 'all' });
            assert.deepEqual(allPlan.selectedCategories, [...LIFECYCLE_GC_DEFAULT_CATEGORIES]);
            assert.equal(allPlan.advisoryOnly, false);
            assert.equal(allPlan.categories['rejected-evidence'].enabled, false);
            assert.equal(allPlan.categories['rejected-evidence'].advisoryOnly, true);
            assert.equal(allPlan.categories['rejected-evidence'].applyBlockedReason, LIFECYCLE_REJECTED_EVIDENCE_UNSUPPORTED_REASON);
            assert.equal(allPlan.candidates.some(c => c.category === 'rejected-evidence'), false);

            // 2. 显式 --scope rejected-evidence 只读预览准确识别仅会议 A 的被拒论文（保留 selected 与 pending，跳过 B/C/D/E）
            const advisoryPlan = buildLifecycleGcPlan({ projectRoot, nowMs: NOW_MS, scope: 'rejected-evidence' });
            assert.equal(advisoryPlan.mode, 'dry-run');
            assert.equal(advisoryPlan.advisoryOnly, true);
            assert.equal(advisoryPlan.applyBlockedReason, LIFECYCLE_REJECTED_EVIDENCE_UNSUPPORTED_REASON);
            assert.equal(advisoryPlan.categories['rejected-evidence'].advisoryOnly, true);
            assert.equal(advisoryPlan.categories['rejected-evidence'].applyBlockedReason, LIFECYCLE_REJECTED_EVIDENCE_UNSUPPORTED_REASON);
            assert.deepEqual(advisoryPlan.blockers, []);
            assert.equal(advisoryPlan.categories['rejected-evidence'].stats.eligibleEvidenceRuns, 1);
            const rejectedDir = confAItems['aaai:rejected-1'].itemDir;
            assert.deepEqual(
                advisoryPlan.candidates.map(c => c.path).sort(),
                [path.join(rejectedDir, 'artifacts.json'), path.join(rejectedDir, 'paper.pdf')].sort()
            );

            // 3. --scope rejected-evidence --apply 必须明确拒绝且不动磁盘任何文件
            assert.throws(
                () => runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'rejected-evidence', apply: true }),
                err => err.code === 'STORAGE_LIFECYCLE_GC_UNSUPPORTED_APPLY'
                    && /conference-filter-evidence\.js/.test(err.message)
                    && err.plan.advisoryOnly === true
                    && err.plan.applyBlockedReason === LIFECYCLE_REJECTED_EVIDENCE_UNSUPPORTED_REASON
            );
            assert.equal(fs.existsSync(path.join(rejectedDir, 'artifacts.json')), true);
            assert.equal(fs.existsSync(path.join(rejectedDir, 'paper.pdf')), true);

            // 4. 验证 writeAtomicJsonFile 使用 0o600 权限，以及 isVerifiedReclaimedRejectedPdf 交叉核验 itemName 与 evidenceRunId（Non-blocking #3）
            const receiptPath = path.join(rejectedDir, RECLAIMED_REJECTED_BULK_FILENAME);
            writeAtomicJsonFile(receiptPath, {
                contract: RECLAIMED_REJECTED_BULK_CONTRACT,
                version: 1,
                evidenceRunId: 'ev-aaai',
                itemName: confAItems['aaai:rejected-1'].itemName,
                files: {
                    'paper.pdf': { sha256: confAItems['aaai:rejected-1'].pdfHash, bytes: confAItems['aaai:rejected-1'].pdfBytesLen }
                }
            });
            if (process.platform !== 'win32') {
                assert.equal(fs.lstatSync(receiptPath).mode & 0o777, 0o600, '审计回执权限必须为 0o600');
            }
            // 移除 paper.pdf 模拟已回收场景：正确路径绑定回执通过 pdf-dedupe 校验
            fs.unlinkSync(path.join(rejectedDir, 'paper.pdf'));
            const validDupReport = getPdfDuplicateReport({ projectRoot, nowMs: NOW_MS });
            assert.equal(validDupReport.missingDeclaredPdfCount, 0);
            const validDedupePlan = buildPdfDedupePlan({ projectRoot, nowMs: NOW_MS });
            assert.equal(validDedupePlan.missingDeclaredPdfCount, 0);
            assert.deepEqual(validDedupePlan.blockers, []);

            // 伪造/跨 item 移植回执（itemName 不匹配）必须 fail-closed 触发 missing_declared_pdf
            writeAtomicJsonFile(receiptPath, {
                contract: RECLAIMED_REJECTED_BULK_CONTRACT,
                version: 1,
                evidenceRunId: 'ev-aaai',
                itemName: 'wrong-other-item-name',
                files: {
                    'paper.pdf': { sha256: confAItems['aaai:rejected-1'].pdfHash, bytes: confAItems['aaai:rejected-1'].pdfBytesLen }
                }
            });
            const wrongItemDedupe = buildPdfDedupePlan({ projectRoot, nowMs: NOW_MS });
            assert.ok(wrongItemDedupe.blockers.some(b => b.type === 'missing_declared_pdf'));

            // 跨 run 移植回执（evidenceRunId 不匹配）也必须 fail-closed 触发 missing_declared_pdf
            writeAtomicJsonFile(receiptPath, {
                contract: RECLAIMED_REJECTED_BULK_CONTRACT,
                version: 1,
                evidenceRunId: 'wrong-other-run',
                itemName: confAItems['aaai:rejected-1'].itemName,
                files: {
                    'paper.pdf': { sha256: confAItems['aaai:rejected-1'].pdfHash, bytes: confAItems['aaai:rejected-1'].pdfBytesLen }
                }
            });
            const wrongRunDedupe = buildPdfDedupePlan({ projectRoot, nowMs: NOW_MS });
            assert.ok(wrongRunDedupe.blockers.some(b => b.type === 'missing_declared_pdf'));
        } finally {
            fs.rmSync(projectRoot, { recursive: true, force: true });
        }
    });

    it('安全阻断：活跃运行锁（含深度 3-4 锁）、共享博客锁、符号链接、损坏引用 JSON 或 TOCTOU 变化时 --apply 严格中止且不删任何文件', () => {
        // 1. data/current 存活锁阻断
        {
            const projectRoot = makeProject();
            try {
                const scratchDir = path.join(projectRoot, 'data/runtime/aborted-lock-test');
                writeFile(projectRoot, 'data/runtime/aborted-lock-test/a.txt', 'data');
                writeJson(projectRoot, 'data/current/.full-fetch-run.lock/owner.json', {
                    hostname: os.hostname(),
                    pid: process.pid
                });
                assert.throws(
                    () => runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'scratch', apply: true }),
                    err => err.code === 'STORAGE_LIFECYCLE_GC_BLOCKED'
                        && err.plan.blockers.some(b => b.type === 'active_lock')
                );
                assert.equal(fs.existsSync(scratchDir), true);
            } finally {
                fs.rmSync(projectRoot, { recursive: true, force: true });
            }
        }

        // 2. 深度 3-4 runtime 运行锁阻断（Non-blocking #2 回归验证）
        for (const lockRel of [
            'data/runtime/conference-processes/proc-1/source-upgrade-abc/.operation.lock/owner.json',
            'data/runtime/conference-publications/demo-2026/proc-1/.lock/owner.json',
            'data/runtime/daily-fresh-source-runs/run-1/sources/2611.00001/.lock/owner.json'
        ]) {
            const projectRoot = makeProject();
            try {
                const scratchDir = path.join(projectRoot, 'data/runtime/aborted-deep-lock');
                writeFile(projectRoot, 'data/runtime/aborted-deep-lock/a.txt', 'data');
                writeJson(projectRoot, lockRel, { hostname: os.hostname(), pid: process.pid });
                assert.throws(
                    () => runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'scratch', apply: true }),
                    err => err.code === 'STORAGE_LIFECYCLE_GC_BLOCKED'
                        && err.plan.blockers.some(b => b.type === 'active_lock'),
                    `未捕获深层锁 ${lockRel}`
                );
                assert.equal(fs.existsSync(scratchDir), true);
            } finally {
                fs.rmSync(projectRoot, { recursive: true, force: true });
            }
        }

        // 3. 共享博客锁阻断
        {
            const projectRoot = makeProject();
            const blogRepo = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'lifecycle-blog-repo-'));
            try {
                const gitCommon = path.join(blogRepo, '.git');
                fs.mkdirSync(path.join(gitCommon, '.paper-digest-locks', 'blog-publication.lock'), { recursive: true });
                fs.writeFileSync(
                    path.join(gitCommon, '.paper-digest-locks', 'blog-publication.lock', 'owner.json'),
                    JSON.stringify({ hostname: os.hostname(), pid: process.pid })
                );
                const envFile = path.join(projectRoot, '.env');
                fs.writeFileSync(envFile, `PAPER_DIGEST_BLOG_REPO=${blogRepo}\n`, { mode: 0o600 });
                const scratchDir = path.join(projectRoot, 'data/runtime/aborted-blog-lock');
                writeFile(projectRoot, 'data/runtime/aborted-blog-lock/a.txt', 'data');
                assert.throws(
                    () => runLifecycleGc({
                        projectRoot,
                        nowMs: NOW_MS,
                        scope: 'scratch',
                        apply: true,
                        envFile,
                        spawnSync: () => ({ status: 0, stdout: `${fs.realpathSync(gitCommon)}\n`, stderr: '' })
                    }),
                    err => err.code === 'STORAGE_LIFECYCLE_GC_BLOCKED'
                        && err.plan.blockers.some(b => b.type === 'active_lock')
                );
                assert.equal(fs.existsSync(scratchDir), true);
            } finally {
                fs.rmSync(projectRoot, { recursive: true, force: true });
                fs.rmSync(blogRepo, { recursive: true, force: true });
            }
        }

        // 4. 候选目录内符号链接阻断
        {
            const projectRoot = makeProject();
            try {
                const target = writeFile(projectRoot, 'data/runtime/aborted-symlink/real.txt', 'keep');
                const victim = writeFile(projectRoot, 'data/runtime/aborted-clean/other.txt', 'also-keep');
                fs.symlinkSync(target, path.join(projectRoot, 'data/runtime/aborted-symlink/link.txt'));
                assert.throws(
                    () => runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'scratch', apply: true }),
                    err => err.code === 'STORAGE_LIFECYCLE_GC_BLOCKED'
                        && err.plan.blockers.some(b => b.type === 'symlink')
                );
                assert.equal(fs.existsSync(target), true);
                assert.equal(fs.existsSync(victim), true);
            } finally {
                fs.rmSync(projectRoot, { recursive: true, force: true });
            }
        }

        // 5. data/current JSON 损坏时 scratch apply 阻断
        {
            const projectRoot = makeProject();
            try {
                const scratchDir = path.join(projectRoot, 'data/runtime/aborted-broken-json');
                writeFile(projectRoot, 'data/runtime/aborted-broken-json/a.txt', 'data');
                writeFile(projectRoot, 'data/current/broken.json', '{not valid json');
                assert.throws(
                    () => runLifecycleGc({ projectRoot, nowMs: NOW_MS, scope: 'scratch', apply: true }),
                    err => err.code === 'STORAGE_LIFECYCLE_GC_BLOCKED'
                        && err.plan.blockers.some(b => b.type === 'invalid_json')
                );
                assert.equal(fs.existsSync(scratchDir), true);
            } finally {
                fs.rmSync(projectRoot, { recursive: true, force: true });
            }
        }

        // 6. TOCTOU: 扫描后至 apply 前出现新引用时阻断
        {
            const projectRoot = makeProject();
            try {
                const scratchDir = path.join(projectRoot, 'data/runtime/aborted-toctou');
                writeFile(projectRoot, 'data/runtime/aborted-toctou/a.txt', 'data');
                assert.throws(
                    () => runLifecycleGc({
                        projectRoot,
                        nowMs: NOW_MS,
                        scope: 'scratch',
                        apply: true,
                        beforeApply() {
                            writeJson(projectRoot, 'data/current/late-ref.json', { path: 'data/runtime/aborted-toctou/a.txt' });
                        }
                    }),
                    err => err.code === 'STORAGE_LIFECYCLE_GC_BLOCKED'
                        && err.plan.blockers.some(b => b.type === 'changed')
                );
                assert.equal(fs.existsSync(scratchDir), true);
            } finally {
                fs.rmSync(projectRoot, { recursive: true, force: true });
            }
        }
    });

    it('Blocker #7: status 与 storage-report 默认不跑 lifecycle-gc（零延迟回归），显式 --with-lifecycle-gc 才附加分类汇总', () => {
        const projectRoot = makeProject();
        const logs = [];
        const origLog = console.log;
        try {
            const shaUnused = 'f'.repeat(64);
            writeFile(projectRoot, `data/runtime/conference-sources/generation-${shaUnused}/demo/p.pdf`, '%PDF-unused-src');
            writeFile(projectRoot, 'data/runtime/aborted-cli-check/tmp.bin', '1234567890');
            createStagingLeaf(projectRoot, 'uuid-cli-orphan', '1'.repeat(64), '2'.repeat(64), {
                manifestSha256: sha256('cli-orphan'),
                mtimeMs: NOW_MS - 10 * DAY_MS
            });

            // 参数校验
            assert.throws(() => main(['lifecycle-gc', '--unknown']), /lifecycle-gc 未知参数/);
            assert.throws(() => main(['lifecycle-gc', '--apply', '--apply']), /lifecycle-gc 重复参数/);
            assert.throws(() => main(['lifecycle-gc', '--dry-run', '--apply']), /不能同时传递/);
            assert.throws(() => main(['lifecycle-gc', '--scope']), /缺少参数值/);
            assert.throws(() => main(['lifecycle-gc', '--scope', 'invalid']), /不支持的 --scope/);
            assert.throws(() => main(['status', '--verbose']), /不接受参数/);
            assert.throws(() => main(['status', '--with-lifecycle-gc', '--with-lifecycle-gc']), /重复参数/);

            // 默认 getStorageStatus 不包含 lifecycleGc（不触发昂贵扫描）
            const fastStatus = getStorageStatus({ projectRoot, nowMs: NOW_MS });
            assert.equal(fastStatus.projectRoot, projectRoot);
            assert.ok(Array.isArray(fastStatus.targets));
            assert.equal(Object.hasOwn(fastStatus, 'lifecycleGc'), false);

            // 显式 includeLifecycleSummary: true 或 CLI status --with-lifecycle-gc 才包含 lifecycleGc
            console.log = line => logs.push(String(line));
            const withGcStatus = main(['status', '--with-lifecycle-gc'], { projectRoot, nowMs: NOW_MS });
            assert.ok(withGcStatus.lifecycleGc);
            assert.equal(withGcStatus.lifecycleGc.totalCandidateCount, 3);
            assert.equal(withGcStatus.lifecycleGc.categories.staging.candidateCount, 1);
            assert.equal(withGcStatus.lifecycleGc.categories.sources.candidateCount, 1);
            assert.equal(withGcStatus.lifecycleGc.categories.scratch.candidateCount, 1);
            assert.equal(withGcStatus.lifecycleGc.categories['rejected-evidence'].enabled, false);
            assert.match(logs.join('\n'), /生命周期可回收预览/);

            // CLI lifecycle-gc --json (默认 dry-run, scope=all)
            logs.length = 0;
            const returned = main(['lifecycle-gc', '--dry-run', '--scope=all', '--json'], { projectRoot, nowMs: NOW_MS });
            const parsed = JSON.parse(logs.join('\n'));
            assert.equal(parsed.contract, LIFECYCLE_GC_CONTRACT);
            assert.equal(parsed.mode, 'dry-run');
            assert.deepEqual(parsed.selectedCategories, [...LIFECYCLE_GC_DEFAULT_CATEGORIES]);
            assert.equal(parsed.totalCandidateCount, 3);
            assert.equal(returned.totalReclaimableBytes, parsed.totalReclaimableBytes);
            assert.equal(fs.existsSync(path.join(projectRoot, 'data/runtime/aborted-cli-check/tmp.bin')), true);

            // storage-report.js 默认不附 lifecycleGc；--json 保持旧键且 lifecycleGc 为 null
            logs.length = 0;
            const exitDefaultJson = storageReport.main(['--json'], { projectRoot, nowMs: NOW_MS });
            assert.equal(exitDefaultJson, 0);
            const defaultReportJson = JSON.parse(logs.join('\n'));
            assert.equal(defaultReportJson.projectRoot, projectRoot);
            assert.ok(Array.isArray(defaultReportJson.targets));
            assert.equal(defaultReportJson.lifecycleGc, null);
            assert.ok(Array.isArray(defaultReportJson.advice));

            // storage-report.js --with-lifecycle-gc --json 附加分类汇总
            logs.length = 0;
            const exitWithGcJson = storageReport.main(['--json', '--with-lifecycle-gc'], { projectRoot, nowMs: NOW_MS });
            assert.equal(exitWithGcJson, 0);
            const withGcReportJson = JSON.parse(logs.join('\n'));
            assert.equal(withGcReportJson.lifecycleGc.totalCandidateCount, 3);

            // storage-report.js --with-lifecycle-gc 文本模式输出各类别预览与保留建议
            logs.length = 0;
            const exitText = storageReport.main(['--with-lifecycle-gc'], { projectRoot, nowMs: NOW_MS });
            assert.equal(exitText, 0);
            const textOutput = logs.join('\n');
            assert.match(textOutput, /生命周期可回收预览/);
            assert.match(textOutput, /staging/);
            assert.match(textOutput, /sources/);
            assert.match(textOutput, /scratch/);
            assert.match(textOutput, /保留建议/);
        } finally {
            console.log = origLog;
            fs.rmSync(projectRoot, { recursive: true, force: true });
        }
    });
});
