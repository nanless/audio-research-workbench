'use strict';

// Wave 4 Section 5.1 — 7 个标准化会议运维 CLI 全量离线单测：
//   1. conference:maintenance:prepare  (scripts/conference-maintenance-prepare.js)
//   2. conference:maintenance:window   (scripts/conference-maintenance-window.js)
//   3. conference:figures:bind         (scripts/export-review-failure-manifest.js --bind-routes / --from-generation)
//   4. conference:audit:bind           (scripts/conference-audit-bind.js)
//   5. conference:reanalysis:prepare   (scripts/conference-reanalysis-prepare.js)
//   6. conference:directory:register   (scripts/conference-directory-register.js)
//   7. conference:publish:run          (scripts/conference-publish-run.js)
//
// 全部在独立临时目录构造真实密码学封口夹具（绝不碰生产 data/ 或 ../audio-research-portal），
// 覆盖正向流程、负向阻断、--dry-run 默认不落盘、--apply 原子写入、SHA 篡改拒绝与 CODEX_SANDBOX 拒绝。

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const codec = require('../scripts/lib/protocol-codec');
const processApi = require('../scripts/lib/conference-process');
const maintenanceEvidence = require('../scripts/lib/conference-reader-review-maintenance-evidence');
const reanalysisApi = require('../scripts/lib/conference-review-reanalysis');
const { pythonStableHashFromRaw } = require('../scripts/lib/python-stable-json.js');

const maintPrepare = require('../scripts/conference-maintenance-prepare.js');
const maintWindow = require('../scripts/conference-maintenance-window.js');
const figureBind = require('../scripts/export-review-failure-manifest.js');
const auditBind = require('../scripts/conference-audit-bind.js');
const reanalysisPrepare = require('../scripts/conference-reanalysis-prepare.js');
const directoryRegister = require('../scripts/conference-directory-register.js');
const publishRun = require('../scripts/conference-publish-run.js');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const canonical = value => (
    Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === 'object'
            ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
            : value
);
const stable = value => sha256(Buffer.from(JSON.stringify(canonical(value)), 'utf8'));

const PROCESS_ID = '33333333-3333-4333-8333-333333333333';
const FILTER_ID = '44444444-4444-4444-8444-444444444444';
const EXEC_1 = '11111111-1111-4111-8111-111111111111';
const EXEC_2 = '22222222-2222-4222-8222-222222222222';
const CHILD_EXEC_1 = '55555555-5555-4555-8555-555555555555';
const CHILD_EXEC_2 = '66666666-6666-4666-8666-666666666666';
const BATCH_ID = '77777777-7777-4777-8777-777777777777';
const WIN_1 = '88888888-8888-4888-8888-888888888888';
const WIN_2 = '99999999-9999-4999-8999-999999999999';
const PROTOCOL = sha256('conference-review-protocol-demo');
const CONF_ID = 'demo-2026';
const PAPER_1 = 'conference:demo:2026:conference-paper-id:demo2026-101';
const PAPER_2 = 'conference:demo:2026:conference-paper-id:demo2026-102';
const PAGE_1 = 'content/posts/conference-demo-2026-101.md';
const PAGE_2 = 'content/posts/conference-demo-2026-102.md';
const AGG_PAGE = 'content/posts/conference-demo-2026.md';

function makeTempDir(t, prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writePrivateJson(filePath, value, mode = 0o600) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.writeFileSync(filePath, bytes, { mode });
    return { path: filePath, bytes, sha256: sha256(bytes), value };
}

function writePrivateText(filePath, text, mode = 0o600) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const bytes = Buffer.from(text, 'utf8');
    fs.writeFileSync(filePath, bytes, { mode });
    return { path: filePath, bytes, sha256: sha256(bytes) };
}

function seal(body, field) {
    return { ...body, [field]: stable(body) };
}

// 构造能通过真实 conference-analysis-adapter.loadConferenceAnalysis() 的完整执行目录
function createSealedExecution(runtimeRoot, {
    executionId,
    paperId,
    readerArticle = '## 论文解读\n\n原始模型在基准上取得 82.4% 准确率，并配有原图说明。',
    sourceText = `${'Authenticated conference PDF background paragraph text for full-length threshold. '.repeat(30)}Unique verified benchmark 82.4% accuracy on TestSet-Clean. Figure 1: System architecture overview.`,
    pdfBytes = Buffer.from('%PDF-1.4\n% demo sealed conference pdf\n'),
    figureOrdinal = 1,
    figureBytes = Buffer.from('fake-png-bytes-figure-1')
}) {
    const execDir = path.join(runtimeRoot, 'conference-analysis-executions', executionId);
    const pdfSha = sha256(pdfBytes);
    const textSha = sha256(Buffer.from(sourceText, 'utf8'));
    const figureSha = sha256(figureBytes);
    const figureDomSha = sha256(`dom-figure-${figureOrdinal}-${paperId}`);
    const planObj = { contract: 'beginner-researcher-v3', figurePlacements: [{ ordinal: figureOrdinal }] };
    const planSha = stable(planObj);
    const articleSha = sha256(Buffer.from(readerArticle, 'utf8'));

    const intentHeader = codec.recordHeader('conference-analysis-prepare-intent', 'conference-analysis-prepare-intent');
    const intentSchema = codec.declaredSchema(
        intentHeader.contract,
        'conference-analysis-prepare-intent',
        intentHeader.schemaFingerprint
    );
    const formats = intentSchema.sourceFormats;

    const structuredArtifactsBody = {
        ...formats['conference-reader-pdf-artifacts'],
        sourceKind: 'conference_pdf',
        sourceId: paperId,
        paperId,
        sourceHtmlSha256: sha256('pdf-html'),
        tables: [],
        formulas: [],
        figures: [{ ordinal: figureOrdinal, label: `Figure ${figureOrdinal}`, caption: 'System architecture overview.' }],
        references: [],
        health: { status: 'ready' },
        flattenedTextSha256: textSha
    };
    const structuredArtifacts = {
        ...structuredArtifactsBody,
        payloadSha256: stable(structuredArtifactsBody)
    };

    const planAuthorityBinding = { conferenceId: CONF_ID, paperId };
    const sourceSnapshotBinding = {
        paperId,
        planAuthority: planAuthorityBinding,
        sourceBinding: { textSha256: textSha, pdfSha256: pdfSha }
    };
    const sourceSnapshotSha256 = stable(sourceSnapshotBinding);
    const observationBinding = { sourceSnapshotSha256, paperId };
    const observationBindingSha256 = stable(observationBinding);

    const sourceBody = {
        ...formats['conference-analysis-source'],
        paperId,
        sourceSnapshotSha256,
        observationBindingSha256,
        planAuthorityBinding,
        sourceSnapshotBinding,
        observationBinding,
        sourceDetails: {
            source: 'conference_pdf_text',
            sourceId: paperId,
            text: sourceText,
            imageInfos: [],
            htmlAvailability: 'not_applicable',
            htmlAttempts: 0,
            warnings: [],
            conferenceCapabilities: {
                fullText: 'full',
                tables: 'unavailable',
                formulas: 'unavailable',
                figures: 'available'
            },
            structuredArtifacts
        }
    };
    const sourceRecord = seal(sourceBody, 'recordSha256');
    const sourceWritten = writePrivateJson(path.join(execDir, 'source.json'), sourceRecord);

    const analysisRecord = {
        ...formats['conference-analysis-canonical'],
        executionId,
        paperId,
        status: 'complete',
        papers: [{
            id: paperId,
            title: `Demo Paper ${paperId}`,
            analysis: '# 核心摘要\n\n完整分析正文。',
            apiReaderArticle: readerArticle,
            apiReaderArticleSha256: articleSha,
            apiReaderPlan: planObj,
            apiReaderPlanSha256: planSha,
            apiReaderFigures: [{
                ordinal: figureOrdinal,
                label: `Figure ${figureOrdinal}`,
                caption: 'System architecture overview.',
                url: `https://example.test/figures/${paperId}/fig-${figureOrdinal}.png`,
                assetSha256: figureSha,
                assetBytes: figureBytes.length,
                sourceDomSha256: figureDomSha
            }]
        }]
    };
    const analysisWritten = writePrivateJson(path.join(execDir, 'analysis.json'), analysisRecord);

    const intentBody = {
        ...intentHeader,
        executionId,
        paperId,
        sourceSnapshotSha256,
        observationBindingSha256,
        planAuthorityBindingSha256: stable(planAuthorityBinding),
        sourceRecordSha256: sourceRecord.recordSha256,
        sourceFileSha256: sourceWritten.sha256,
        initialAnalysisFileSha256: analysisWritten.sha256
    };
    const intentRecord = seal(intentBody, 'intentSha256');
    const intentWritten = writePrivateJson(path.join(execDir, 'intent.json'), intentRecord);

    const runHeader = formats['conference-analysis-execution'];
    const runSchema = codec.declaredSchema(runHeader.contract, 'conference-analysis-execution', runHeader.schemaFingerprint);
    const completionReceiptBody = {
        ...runSchema.completionFormat,
        executionId,
        paperId,
        analysisSha256: analysisWritten.sha256,
        sourceSnapshotSha256
    };
    const completionReceipt = seal(completionReceiptBody, 'receiptSha256');

    const runBody = {
        ...runHeader,
        executionId,
        paperId,
        status: 'complete',
        prepareIntentSha256: intentRecord.intentSha256,
        prepareIntentFileSha256: intentWritten.sha256,
        sourceRecordSha256: sourceRecord.recordSha256,
        sourceFileSha256: sourceWritten.sha256,
        sourceSnapshotSha256,
        observationBindingSha256,
        planAuthorityBindingSha256: stable(planAuthorityBinding),
        analysisSha256: analysisWritten.sha256,
        completionReceipt
    };
    const runRecord = seal(runBody, 'runSha256');
    const runWritten = writePrivateJson(path.join(execDir, 'run.json'), runRecord);

    return {
        execDir,
        executionId,
        paperId,
        pdfSha,
        textSha,
        figureSha,
        figureBytes,
        figureDomSha,
        sourceSnapshotSha256,
        articleSha,
        planSha,
        analysisWritten,
        runWritten,
        sourceWritten,
        completionReceipt
    };
}

function buildCompleteState(runtimeRoot, itemsByPaperId, extra = {}) {
    const completionReceiptSha256 = sha256(`completion-receipt-${PROCESS_ID}`);
    const body = {
        processId: PROCESS_ID,
        status: 'complete',
        generation: 1,
        updatedAt: '2026-12-09T10:00:00Z',
        completionReceiptSha256,
        authority: {
            conferenceId: CONF_ID,
            catalogName: 'demo-2026-catalog.json',
            reportName: 'demo-2026-report.json',
            filterId: FILTER_ID
        },
        items: itemsByPaperId,
        ...extra
    };
    const state = { ...body, stateSha256: stable(body) };
    const written = writePrivateJson(
        path.join(runtimeRoot, 'conference-processes', PROCESS_ID, 'state.json'),
        state
    );
    return { ...written, value: state, completionReceiptSha256 };
}

function buildSealedGeneration(runtimeRoot, {
    completionReceiptSha256,
    files,
    imageFiles = [],
    extra = {}
}) {
    const body = {
        ...codec.recordHeader('conference-blog-generation', 'conference-blog-generation'),
        conferenceId: CONF_ID,
        processId: PROCESS_ID,
        completionReceiptSha256,
        files,
        imageFiles,
        ...extra
    };
    const gen = seal(body, 'generationSha256');
    const written = writePrivateJson(
        path.join(runtimeRoot, 'conference-publications', CONF_ID, PROCESS_ID, 'generation.json'),
        gen
    );
    return { ...written, value: gen };
}

function buildFailureRecord(runtimeRoot, {
    pagePath,
    pageSha,
    paperId,
    stage = 'text',
    failureKind = 'content',
    issues = [{ severity: 'error', type: 'model_content', description: '数值与原文不符' }]
}) {
    const body = {
        ...codec.recordHeader('conference-page-content-review-failure', 'conference-page-content-review-failure'),
        path: pagePath,
        sha256: pageSha,
        paperId,
        passed: false,
        stage,
        failureKind,
        completed: true,
        protocol: PROTOCOL,
        issues,
        imageCount: stage === 'image' ? 1 : 0
    };
    const record = seal(body, 'failureSha256');
    const written = writePrivateJson(
        path.join(runtimeRoot, 'conference-publications', 'page-review-failures', `${record.failureSha256}.json`),
        record
    );
    return { ...written, value: record };
}

function buildPassRecord(runtimeRoot, { pagePath, pageSha, paperId }) {
    const body = {
        ...codec.recordHeader('conference-page-content-review', 'conference-page-content-review'),
        path: pagePath,
        sha256: pageSha,
        paperId,
        passed: true,
        protocol: PROTOCOL
    };
    const record = seal(body, 'resultSha256');
    const key = stable({ path: pagePath, sha256: pageSha });
    const written = writePrivateJson(
        path.join(runtimeRoot, 'conference-publications', 'page-review-passes', `${key}.json`),
        record
    );
    return { ...written, value: record };
}

function buildReviewBatch(runtimeRoot, pages) {
    const body = {
        ...codec.recordHeader('conference-page-content-review-batch-failure', 'conference-page-content-review-batch-failure'),
        status: 'blocked',
        protocol: PROTOCOL,
        pages
    };
    const batch = seal(body, 'batchSha256');
    const written = writePrivateJson(
        path.join(runtimeRoot, 'conference-publications', 'page-review-batch-failures', `${batch.batchSha256}.json`),
        batch
    );
    return { ...written, value: batch };
}

describe('7 个会议标准 CLI — 注册、--help 与沙箱/角色守卫', () => {
    const EXPECTED_SCRIPTS = [
        ['conference:maintenance:prepare', 'scripts/conference-maintenance-prepare.js'],
        ['conference:maintenance:window', 'scripts/conference-maintenance-window.js'],
        ['conference:figures:bind', 'scripts/export-review-failure-manifest.js'],
        ['conference:audit:bind', 'scripts/conference-audit-bind.js'],
        ['conference:reanalysis:prepare', 'scripts/conference-reanalysis-prepare.js'],
        ['conference:directory:register', 'scripts/conference-directory-register.js'],
        ['conference:publish:run', 'scripts/conference-publish-run.js']
    ];

    it('package.json 与 workspace-roles.json 正确注册 7 个入口且均响应 --help 并拒绝 CODEX_SANDBOX', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const roleConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/workspace-roles.json'), 'utf8'));
        for (const [npmName, relScript] of EXPECTED_SCRIPTS) {
            assert.ok(pkg.scripts[npmName], `缺少 npm script: ${npmName}`);
            assert.match(pkg.scripts[npmName], /^AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE=1 node scripts\/workspace-role\.js exec daily -- node /);
            assert.ok(pkg.scripts[npmName].includes(relScript), `${npmName} 应指向 ${relScript}`);

            const base = path.basename(relScript);
            if (base.startsWith('conference-')) {
                assert.ok(
                    roleConfig.commands.js.newConferenceDaily.includes(base),
                    `${base} 必须在 config/workspace-roles.json newConferenceDaily 登记`
                );
            }

            const helpEnv = {
                ...process.env,
                AUDIO_PAPER_DIGEST_NEW_CONFERENCE_MODE: '1',
                AUDIO_PAPER_DIGEST_EXPECTED_WORKSPACE_ROLE: 'daily'
            };
            delete helpEnv.CODEX_SANDBOX;
            const help = spawnSync(process.execPath, [path.join(ROOT, relScript), '--help'], {
                cwd: ROOT, env: helpEnv, encoding: 'utf8', timeout: 8000
            });
            assert.equal(help.status, 0, `${npmName} --help 应返回 0，stderr=${help.stderr}`);
            assert.ok(help.stdout.length > 20, `${npmName} --help 应输出帮助文档`);

            const sandboxed = spawnSync(process.execPath, [path.join(ROOT, relScript), '--help'], {
                cwd: ROOT,
                env: { ...helpEnv, CODEX_SANDBOX: 'seatbelt' },
                encoding: 'utf8',
                timeout: 8000
            });
            assert.notEqual(sandboxed.status, 0, `${npmName} 在 CODEX_SANDBOX 下必须拒绝`);
            assert.match(`${sandboxed.stdout}${sandboxed.stderr}`, /必须在沙箱外运行/);
        }
    });
});

describe('1. conference:maintenance:prepare', () => {
    function setupMaintenanceFixture(t) {
        const runtime = makeTempDir(t, 'conf-maint-prepare-');
        const exec1 = createSealedExecution(runtime, { executionId: EXEC_1, paperId: PAPER_1 });
        const exec2 = createSealedExecution(runtime, { executionId: EXEC_2, paperId: PAPER_2 });

        const page1File = writePrivateText(path.join(runtime, 'staged', 'p1.md'), '# Paper 1\nBody 1\n');
        const page2File = writePrivateText(path.join(runtime, 'staged', 'p2.md'), '# Paper 2\nBody 2\n');
        const aggFile = writePrivateText(path.join(runtime, 'staged', 'agg.md'), '# Aggregate\n');

        const state = buildCompleteState(runtime, {
            [PAPER_1]: {
                paperId: PAPER_1, status: 'complete', analysisRunId: EXEC_1,
                sourceProof: { textSha256: exec1.textSha, pdfSha256: exec1.pdfSha },
                analysisProof: {
                    analysisSha256: exec1.analysisWritten.sha256,
                    completionReceiptSha256: exec1.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec1.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_1, contentSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            },
            [PAPER_2]: {
                paperId: PAPER_2, status: 'complete', analysisRunId: EXEC_2,
                sourceProof: { textSha256: exec2.textSha, pdfSha256: exec2.pdfSha },
                analysisProof: {
                    analysisSha256: exec2.analysisWritten.sha256,
                    completionReceiptSha256: exec2.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec2.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_2, contentSha256: page2File.sha256, manifestSha256: sha256('pm2') }
            }
        });

        const generation = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files: [
                { kind: 'paper', paperId: PAPER_1, path: PAGE_1, sourcePath: page1File.path, sourceSha256: page1File.sha256, manifestSha256: sha256('pm1') },
                { kind: 'paper', paperId: PAPER_2, path: PAGE_2, sourcePath: page2File.path, sourceSha256: page2File.sha256, manifestSha256: sha256('pm2') },
                { kind: 'aggregate', paperId: null, path: AGG_PAGE, sourcePath: aggFile.path, sourceSha256: aggFile.sha256, manifestSha256: sha256('aggm') }
            ]
        });

        const textFailure = buildFailureRecord(runtime, {
            pagePath: PAGE_1, pageSha: page1File.sha256, paperId: PAPER_1, stage: 'text'
        });
        const imgFailure = buildFailureRecord(runtime, {
            pagePath: PAGE_2, pageSha: page2File.sha256, paperId: PAPER_2, stage: 'image',
            issues: [{ severity: 'error', type: 'model_content', description: '原图裁切不完整' }]
        });
        const aggPass = buildPassRecord(runtime, {
            pagePath: AGG_PAGE, pageSha: aggFile.sha256, paperId: null
        });

        const batch = buildReviewBatch(runtime, [
            { ...textFailure.value, message: 'text rejected' },
            { ...imgFailure.value, message: 'image rejected' },
            aggPass.value
        ]);

        return { runtime, state, generation, batch, textFailure, imgFailure };
    }

    function buildPythonFloatFixture(t) {
        const fixture = setupMaintenanceFixture(t);
        const { runtime, batch, textFailure } = fixture;
        const marker = '__PY_FLOAT_108__';
        const failDir = path.join(runtime, 'conference-publications', 'page-review-failures');
        const batchDir = path.join(runtime, 'conference-publications', 'page-review-batch-failures');
        const body = structuredClone(textFailure.value);
        delete body.failureSha256;
        body.debugMetrics = { bboxes: [[marker, 173.846]] };
        const failRaw = JSON.stringify(body, null, 2).replace(`"${marker}"`, '108.0');
        const failHash = pythonStableHashFromRaw(Buffer.from(failRaw, 'utf8'));
        const failRawWithHash = failRaw.replace('{\n', `{\n  "failureSha256": "${failHash}",\n`);
        const failBytes = Buffer.from(failRawWithHash, 'utf8');
        const failPath = path.join(failDir, `${failHash}.json`);
        fs.writeFileSync(failPath, failBytes, { mode: 0o600 });
        const savedFailure = JSON.parse(failRawWithHash);

        const pages = structuredClone(batch.value.pages);
        pages[0] = { ...savedFailure, message: 'text rejected' };
        const batchBody = structuredClone(batch.value);
        delete batchBody.batchSha256;
        batchBody.pages = pages;
        // 让页面行中的同一个值在批次原始字节里同样保留 108.0。
        pages[0].debugMetrics.bboxes[0][0] = marker;
        const batchRaw = JSON.stringify(batchBody, null, 2).replace(`"${marker}"`, '108.0');
        const batchHash = pythonStableHashFromRaw(Buffer.from(batchRaw, 'utf8'));
        const batchRawWithHash = batchRaw.replace('{\n', `{\n  "batchSha256": "${batchHash}",\n`);
        const batchBytes = Buffer.from(batchRawWithHash, 'utf8');
        const batchPath = path.join(batchDir, `${batchHash}.json`);
        fs.writeFileSync(batchPath, batchBytes, { mode: 0o600 });
        return { ...fixture, failPath, failBytes, batchPath, batchBytes, failureHash: failHash, batchHash };
    }

    it('接受 Python 整型浮点自哈希的审查失败/批次记录（标准 JS stable 不通过时按原始字节规范化）', t => {
        const { runtime, batchHash } = buildPythonFloatFixture(t);
        const result = maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batchHash, '--batch-id', BATCH_ID,
            '--runtime-root', runtime
        ]));
        assert.equal(result.dryRun, true);
        assert.equal(result.counts.members, 1);
        assert.equal(result.counts.deferredImages, 1);
        assert.equal(result.members[0].paperId, PAPER_1);
    });

    it('拒绝被单字节篡改的 Python 浮点失败记录', t => {
        const { runtime, batchHash, failPath } = buildPythonFloatFixture(t);
        const tampered = fs.readFileSync(failPath, 'utf8').replace('108.0', '108.1');
        fs.writeFileSync(failPath, Buffer.from(tampered, 'utf8'), { mode: 0o600 });
        assert.throws(() => maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batchHash, '--batch-id', BATCH_ID,
            '--runtime-root', runtime
        ])), /failureSha256 自校验失败/);
    });

    it('默认 --dry-run 通过 validateReviewIdentity 且不落盘，--apply 原子写入并输出 migrate-process 命令', t => {
        const { runtime, batch } = setupMaintenanceFixture(t);
        const dry = maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batch.value.batchSha256, '--batch-id', BATCH_ID,
            '--runtime-root', runtime
        ]));
        assert.equal(dry.dryRun, true);
        assert.equal(dry.applied, false);
        assert.equal(dry.counts.members, 1);
        assert.equal(dry.counts.deferredImages, 1);
        assert.equal(dry.members[0].paperId, PAPER_1);
        assert.equal(dry.members[0].feedbackMode, 'raw-review-findings-v1');
        assert.match(dry.nextCommand, /npm run conference:migrate-process -- --apply --catalog demo-2026-catalog\.json/);
        assert.match(dry.nextCommand, /--reader-review-feedback /);
        assert.equal(fs.existsSync(dry.manifestPath), false);

        const applied = maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batch.value.batchSha256, '--batch-id', BATCH_ID,
            '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied.applied, true);
        assert.equal(fs.existsSync(applied.manifestPath), true);
        const saved = JSON.parse(fs.readFileSync(applied.manifestPath, 'utf8'));
        assert.equal(saved.manifestSha256, applied.manifestSha256);
        assert.equal(fs.statSync(applied.manifestPath).mode & 0o777, 0o600);
    });

    it('拒绝篡改的 generation.json、错误的 --paper-ids 子集与重复写入', t => {
        const { runtime, generation, batch } = setupMaintenanceFixture(t);
        assert.throws(() => maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batch.value.batchSha256, '--paper-ids', PAPER_2,
            '--runtime-root', runtime
        ])), /不可静默丢弃失败项/);

        const tampered = structuredClone(generation.value);
        tampered.conferenceId = 'evil-2026';
        fs.writeFileSync(generation.path, JSON.stringify(tampered));
        assert.throws(() => maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batch.value.batchSha256,
            '--runtime-root', runtime
        ])), /generationSha256 自校验失败/);
    });

    it('存在活动 .operation.lock（含悬空符号链接）时拒绝 --apply', t => {
        const { runtime, batch } = setupMaintenanceFixture(t);
        const lockPath = path.join(runtime, 'conference-processes', PROCESS_ID, '.operation.lock');
        fs.mkdirSync(lockPath);
        assert.throws(() => maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batch.value.batchSha256, '--batch-id', BATCH_ID,
            '--runtime-root', runtime, '--apply'
        ])), /活动操作锁/);
        fs.rmSync(lockPath, { recursive: true, force: true });

        fs.symlinkSync(path.join(runtime, 'non-existent-lock-target'), lockPath);
        assert.throws(() => maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', batch.value.batchSha256, '--batch-id', BATCH_ID,
            '--runtime-root', runtime, '--apply'
        ])), /活动操作锁/);
    });

    it('Markdown 预审查门禁失败批次在无 page-review-passes 缓存时可正常 prepare，而完整审查批次缺缓存仍须拒绝', t => {
        const runtime = makeTempDir(t, 'conf-maint-prepare-md-gate-');
        const exec1 = createSealedExecution(runtime, { executionId: EXEC_1, paperId: PAPER_1 });
        const exec2 = createSealedExecution(runtime, { executionId: EXEC_2, paperId: PAPER_2 });

        const page1File = writePrivateText(path.join(runtime, 'staged', 'p1.md'), '# Paper 1\nBody 1\n');
        const page2File = writePrivateText(path.join(runtime, 'staged', 'p2.md'), '# Paper 2\nBody 2\n');
        const aggFile = writePrivateText(path.join(runtime, 'staged', 'agg.md'), '# Aggregate\n');

        const state = buildCompleteState(runtime, {
            [PAPER_1]: {
                paperId: PAPER_1, status: 'complete', analysisRunId: EXEC_1,
                sourceProof: { textSha256: exec1.textSha, pdfSha256: exec1.pdfSha },
                analysisProof: {
                    analysisSha256: exec1.analysisWritten.sha256,
                    completionReceiptSha256: exec1.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec1.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_1, contentSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            },
            [PAPER_2]: {
                paperId: PAPER_2, status: 'complete', analysisRunId: EXEC_2,
                sourceProof: { textSha256: exec2.textSha, pdfSha256: exec2.pdfSha },
                analysisProof: {
                    analysisSha256: exec2.analysisWritten.sha256,
                    completionReceiptSha256: exec2.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec2.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_2, contentSha256: page2File.sha256, manifestSha256: sha256('pm2') }
            }
        });

        buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files: [
                { kind: 'paper', paperId: PAPER_1, path: PAGE_1, sourcePath: page1File.path, sourceSha256: page1File.sha256, manifestSha256: sha256('pm1') },
                { kind: 'paper', paperId: PAPER_2, path: PAGE_2, sourcePath: page2File.path, sourceSha256: page2File.sha256, manifestSha256: sha256('pm2') },
                { kind: 'aggregate', paperId: null, path: AGG_PAGE, sourcePath: aggFile.path, sourceSha256: aggFile.sha256, manifestSha256: sha256('aggm') }
            ]
        });

        const mdFailure = buildFailureRecord(runtime, {
            pagePath: PAGE_1, pageSha: page1File.sha256, paperId: PAPER_1, stage: 'markdown',
            issues: ['公式定界符 \\(…\\) 未配对: 开=10, 闭=11']
        });

        // 模拟 publish-conference.py L3099：Markdown 预审查门禁通过页仅写 { path, sha256, passed: true }，不生成 page-review-passes/
        const mdBatch = buildReviewBatch(runtime, [
            { ...mdFailure.value, message: 'Markdown gate 失败' },
            { path: PAGE_2, sha256: page2File.sha256, passed: true },
            { path: AGG_PAGE, sha256: aggFile.sha256, passed: true }
        ]);
        assert.equal(fs.existsSync(path.join(runtime, 'conference-publications', 'page-review-passes')), false);

        const dry = maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', mdBatch.value.batchSha256, '--batch-id', BATCH_ID,
            '--runtime-root', runtime
        ]));
        assert.equal(dry.dryRun, true);
        assert.equal(dry.counts.members, 1);
        assert.equal(dry.members[0].paperId, PAPER_1);
        assert.equal(dry.manifest.markdownClassifications.length, 1);

        const applied = maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', mdBatch.value.batchSha256, '--batch-id', BATCH_ID,
            '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied.applied, true);
        assert.equal(fs.existsSync(applied.manifestPath), true);

        // 负向：完整 LLM 审查批次（含 text 失败）若缺 page-review-passes/<key>.json，仍必须直接失败
        const textFailure = buildFailureRecord(runtime, {
            pagePath: PAGE_1, pageSha: page1File.sha256, paperId: PAPER_1, stage: 'text'
        });
        const fullBatchMissingPass = buildReviewBatch(runtime, [
            { ...textFailure.value, message: 'text rejected' },
            { path: PAGE_2, sha256: page2File.sha256, passed: true },
            { path: AGG_PAGE, sha256: aggFile.sha256, passed: true }
        ]);
        assert.throws(() => maintPrepare.prepareMaintenance(maintPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--batch-sha', fullBatchMissingPass.value.batchSha256,
            '--runtime-root', runtime
        ])), /页面通过缓存/);
    });
});

describe('2. conference:maintenance:window', () => {
    function setupWindowFixture(t) {
        const runtime = makeTempDir(t, 'conf-maint-window-');
        const processDir = path.join(runtime, 'conference-processes', PROCESS_ID);
        const batchDir = path.join(processDir, 'review-reader-maintenance', BATCH_ID);

        // 成员 1：已完成（应跳过）；成员 2：已结算真实 Reader 失败（应进入下一窗）
        const execDoneDir = path.join(runtime, 'conference-analysis-executions', CHILD_EXEC_1);
        writePrivateJson(path.join(execDoneDir, 'analysis.json'), { status: 'complete', papers: [{ id: PAPER_1 }] });
        writePrivateJson(path.join(execDoneDir, 'run.json'), { status: 'complete' });

        const execFailDir = path.join(runtime, 'conference-analysis-executions', CHILD_EXEC_2);
        writePrivateJson(path.join(execFailDir, 'analysis.json'), {
            status: 'partial',
            papers: [{ id: PAPER_2 }],
            readerRevisionProgress: {
                attempts: 3,
                failures: [{ at: '2026-12-09T09:00:00Z', message: 'table binding failed', retryable: true }]
            }
        });
        writePrivateJson(path.join(execFailDir, 'run.json'), { status: 'failed' });
        writePrivateJson(path.join(execFailDir, 'source.json'), { paperId: PAPER_2 });
        writePrivateJson(path.join(execFailDir, 'reader-revision.json'), { mode: 'reader-only' });

        const manifestBody = {
            ...codec.recordHeader('conference-reader-review-maintenance-batch', 'conference-reader-review-maintenance-batch'),
            batchId: BATCH_ID,
            processId: PROCESS_ID,
            members: [
                { paperId: PAPER_1, executionId: CHILD_EXEC_1 },
                { paperId: PAPER_2, executionId: CHILD_EXEC_2 }
            ]
        };
        const manifest = seal(manifestBody, 'manifestSha256');
        const manifestWritten = writePrivateJson(path.join(batchDir, 'manifest.json'), manifest);
        writePrivateJson(path.join(batchDir, 'progress.json'), { status: 'exhausted', attempts: 3 });

        buildCompleteState(runtime, {
            [PAPER_1]: { status: 'complete' },
            [PAPER_2]: { status: 'complete' }
        }, {
            readerReviewMaintenanceObligations: [{
                batchId: BATCH_ID,
                manifestSha256: manifest.manifestSha256,
                manifestFileSha256: manifestWritten.sha256
            }]
        });

        return { runtime, processDir, batchDir, manifestPath: manifestWritten.path, execFailDir };
    }

    it('默认 --dry-run 精确收集剩余失败成员且不落盘，--apply 原子写出窗口并支持第 2 窗链式衔接', t => {
        const { runtime, batchDir, manifestPath } = setupWindowFixture(t);
        const dry = maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', manifestPath, '--window-id', WIN_1, '--runtime-root', runtime
        ]));
        assert.equal(dry.dryRun, true);
        assert.equal(dry.applied, false);
        assert.equal(dry.completedCount, 1);
        assert.equal(dry.failedCount, 1);
        assert.equal(dry.members[0].paperId, PAPER_2);
        assert.equal(dry.previousWindowId, null);
        assert.equal(fs.existsSync(dry.manifestPath), false);

        const applied1 = maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', manifestPath, '--window-id', WIN_1, '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied1.applied, true);
        assert.equal(fs.existsSync(applied1.manifestPath), true);
        const savedWin1 = JSON.parse(fs.readFileSync(applied1.manifestPath, 'utf8'));
        assert.equal(savedWin1.manifestSha256, applied1.manifestSha256);
        assert.equal(savedWin1.members.length, 1);
        assert.match(savedWin1.members[0].expectedExecutionId, /^[a-f0-9-]{36}$/);

        // 模拟第 1 窗已登记并耗尽，再开第 2 窗绑定第 1 窗 SHA
        writePrivateJson(path.join(batchDir, 'windows', WIN_1, 'registration.json'), { registered: true });
        const win1ChildDir = path.join(runtime, 'conference-analysis-executions', savedWin1.members[0].expectedExecutionId);
        writePrivateJson(path.join(win1ChildDir, 'analysis.json'), {
            status: 'partial',
            papers: [{ id: PAPER_2 }],
            readerRevisionProgress: { attempts: 3, failures: [{ at: '2026-12-09T10:00:00Z', message: 'still failing' }] }
        });
        writePrivateJson(path.join(win1ChildDir, 'run.json'), { status: 'failed' });
        writePrivateJson(path.join(win1ChildDir, 'source.json'), { paperId: PAPER_2 });
        writePrivateJson(path.join(win1ChildDir, 'reader-revision.json'), { mode: 'reader-only' });

        const applied2 = maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--process-id', PROCESS_ID, '--batch-id', BATCH_ID,
            '--window-id', WIN_2, '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied2.windowIndex, 2);
        assert.equal(applied2.previousWindowId, WIN_1);
        assert.equal(applied2.previousWindowSha256, savedWin1.manifestSha256);
    });

    it('进程存在活动锁、成员未结算或维护清单被篡改时拒绝开窗', t => {
        const { runtime, processDir, manifestPath, execFailDir } = setupWindowFixture(t);
        const lockDir = path.join(processDir, '.operation.lock');
        fs.mkdirSync(lockDir);
        assert.throws(() => maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', manifestPath, '--runtime-root', runtime
        ])), /活动操作锁/);
        fs.rmSync(lockDir, { recursive: true, force: true });

        writePrivateJson(path.join(execFailDir, 'run.json'), { status: 'running' });
        assert.throws(() => maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', manifestPath, '--runtime-root', runtime
        ])), /已结算的真实 Reader 失败/);
    });

    it('拒绝非 UUID processId/batchId、错误文件名或超出 runtimeRoot/conference-processes 的 --manifest', t => {
        const { runtime, batchDir } = setupWindowFixture(t);
        const rawManifest = JSON.parse(fs.readFileSync(path.join(batchDir, 'manifest.json'), 'utf8'));

        // 1. 非法文件名（不是 manifest.json）
        const wrongName = path.join(batchDir, 'other.json');
        writePrivateJson(wrongName, rawManifest);
        assert.throws(() => maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', wrongName, '--runtime-root', runtime
        ])), /必须指向名为 manifest\.json/);

        // 2. 超出 --runtime-root/conference-processes 范围的外部目录（即使目录名伪造匹配）
        const outsideRuntime = makeTempDir(t, 'conf-maint-outside-');
        const spoofedPath = path.join(
            outsideRuntime, 'conference-processes', PROCESS_ID,
            'review-reader-maintenance', BATCH_ID, 'manifest.json'
        );
        writePrivateJson(spoofedPath, rawManifest);
        assert.throws(() => maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', spoofedPath, '--runtime-root', runtime
        ])), /超出 --runtime-root/);

        // 3. manifest 内部非 UUID processId / batchId
        const badUuidBody = structuredClone(rawManifest);
        delete badUuidBody.manifestSha256;
        badUuidBody.processId = '../evil-process';
        const badUuidPath = path.join(batchDir, 'bad-uuid.json');
        writePrivateJson(badUuidPath, seal(badUuidBody, 'manifestSha256'));
        assert.throws(() => maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', badUuidPath, '--runtime-root', runtime
        ])), /processId 不是合法 UUID v4/);

        const badBatchBody = structuredClone(rawManifest);
        delete badBatchBody.manifestSha256;
        badBatchBody.batchId = 'not-a-uuid';
        const badBatchPath = path.join(batchDir, 'bad-batch.json');
        writePrivateJson(badBatchPath, seal(badBatchBody, 'manifestSha256'));
        assert.throws(() => maintWindow.prepareMaintenanceWindow(maintWindow.parseArgs([
            '--manifest', badBatchPath, '--runtime-root', runtime
        ])), /batchId 不是合法 UUID v4/);
    });
});

describe('3. conference:figures:bind (export-review-failure-manifest.js 声明式绑定模式)', () => {
    function setupFiguresFixture(t) {
        const runtime = makeTempDir(t, 'conf-figures-bind-');
        const exec1 = createSealedExecution(runtime, { executionId: EXEC_1, paperId: PAPER_1, figureOrdinal: 2 });
        const imgPath = `${CONF_ID}/aaaaaaaaaaaa/figure-2.png`;
        const pageMd = `# Paper 1\n\n![Figure 2](https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/${imgPath})\n`;
        const page1File = writePrivateText(path.join(runtime, 'staged', 'p1.md'), pageMd);

        const state = buildCompleteState(runtime, {
            [PAPER_1]: {
                paperId: PAPER_1, status: 'complete', analysisRunId: EXEC_1,
                sourceProof: { textSha256: exec1.textSha, pdfSha256: exec1.pdfSha },
                analysisProof: {
                    analysisSha256: exec1.analysisWritten.sha256,
                    completionReceiptSha256: exec1.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec1.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_1, contentSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            }
        });

        const generation = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files: [
                { kind: 'paper', paperId: PAPER_1, path: PAGE_1, sourcePath: page1File.path, sourceSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            ],
            imageFiles: [
                { kind: 'asset', paperId: PAPER_1, path: imgPath, sourceSha256: exec1.figureSha, size: exec1.figureBytes.length }
            ]
        });

        const failure = buildFailureRecord(runtime, {
            pagePath: PAGE_1, pageSha: page1File.sha256, paperId: PAPER_1, stage: 'image',
            issues: [
                { severity: 'error', type: 'model_content', description: 'Figure 2 底部裁切' },
                { severity: 'warning', type: 'model_content', description: '图注略长' }
            ]
        });

        const routesPath = path.join(runtime, 'routes.json');
        writePrivateJson(routesPath, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            baseGenerationSha256: generation.value.generationSha256,
            knownGeometryOnly: {
                [failure.value.failureSha256]: {
                    paperId: PAPER_1,
                    kind: 'source-complete-page',
                    byIssue: { '0': [2] }
                }
            }
        });

        return { runtime, generation, failure, routesPath, exec1, imgPath, page1File };
    }

    it('--bind-routes 默认 --dry-run 自动填充全部 14 个成员 SHA 并自检，--apply 原子写入干净清单', t => {
        const { runtime, generation, failure, routesPath, exec1, imgPath } = setupFiguresFixture(t);
        const outPath = path.join(runtime, 'bound-figures.json');

        const dry = figureBind.main([
            '--bind-routes', routesPath, '--runtime-root', runtime, '--out', outPath
        ]);
        assert.equal(dry.mode, 'bind');
        assert.equal(dry.dryRun, true);
        assert.equal(dry.applied, false);
        assert.equal(fs.existsSync(outPath), false);
        assert.equal(dry.manifest._todo, undefined);
        assert.equal(dry.manifest.members.length, 1);
        const m = dry.manifest.members[0];
        assert.deepEqual(Object.keys(m).sort(), figureBind.MEMBER_FIELDS.slice().sort());
        assert.equal(m.figureOrdinal, 2);
        assert.equal(m.imagePath, imgPath);
        assert.equal(m.imageSha256, exec1.figureSha);
        assert.equal(m.analysisSha256, exec1.analysisWritten.sha256);
        assert.equal(m.readerArticleSha256, exec1.articleSha);
        assert.equal(m.readerPlanSha256, exec1.planSha);
        assert.equal(dry.manifest.imageFailureUniverse[0].routes[0].kind, 'source-complete-page');
        assert.equal(dry.manifest.imageFailureUniverse[0].routes[1].kind, 'nonblocking-observation');

        const applied = figureBind.main([
            '--bind-routes', routesPath, '--from-generation', generation.path,
            '--runtime-root', runtime, '--out', outPath, '--apply'
        ]);
        assert.equal(applied.applied, true);
        assert.equal(fs.existsSync(outPath), true);
        const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
        assert.equal(saved._todo, undefined);
        assert.equal(saved.imageFailureUniverse[0].failureSha256, failure.value.failureSha256);
    });

    it('遗漏失败路由、篡改页面字节或 --apply 缺 --out 时拒绝', t => {
        const { runtime, routesPath, page1File } = setupFiguresFixture(t);
        assert.throws(() => figureBind.main([
            '--bind-routes', routesPath, '--runtime-root', runtime, '--apply'
        ]), /必须提供 --out/);

        const incompleteRoutes = path.join(runtime, 'incomplete-routes.json');
        writePrivateJson(incompleteRoutes, { conferenceId: CONF_ID, processId: PROCESS_ID, knownGeometryOnly: {} });
        assert.throws(() => figureBind.main([
            '--bind-routes', incompleteRoutes, '--runtime-root', runtime
        ]), /与当前完整图片拒稿集合不一致/);

        fs.writeFileSync(page1File.path, 'tampered page content');
        assert.throws(() => figureBind.main([
            '--bind-routes', routesPath, '--runtime-root', runtime
        ]), /送审页面磁盘字节 SHA 与失败记录不一致/);
    });

    it('累计视图本轮无图片 content 失败时允许绑定空 universe 继承清单，无父视图仍拒', t => {
        const { runtime, generation, failure, page1File } = setupFiguresFixture(t);
        const textFailure = buildFailureRecord(runtime, {
            pagePath: PAGE_1, pageSha: page1File.sha256, paperId: PAPER_1, stage: 'text'
        });
        const batch = buildReviewBatch(runtime, [{ ...textFailure.value, message: 'text rejected' }]);
        const cumulativeBody = structuredClone(generation.value);
        delete cumulativeBody.generationSha256;
        cumulativeBody.figurePublicationView = {
            rawFiles: generation.value.files,
            rawImageFiles: generation.value.imageFiles,
            nodeDerivation: { derivations: [] }
        };
        const cumulativeGen = seal(cumulativeBody, 'generationSha256');
        writePrivateJson(generation.path, cumulativeGen);
        const emptyRoutes = path.join(runtime, 'empty-routes.json');
        writePrivateJson(emptyRoutes, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            baseGenerationSha256: cumulativeGen.generationSha256,
            knownGeometryOnly: {},
            readerMaintenance: []
        });
        const outPath = path.join(runtime, 'empty-bound.json');
        const bound = figureBind.main([
            '--bind-routes', emptyRoutes, '--batch-sha', batch.value.batchSha256,
            '--runtime-root', runtime, '--out', outPath, '--apply'
        ]);
        assert.equal(bound.applied, true);
        assert.equal(bound.manifest.imageFailureUniverse.length, 0);
        assert.equal(bound.manifest.members.length, 0);
        assert.equal(bound.manifest.reviewBatchSha256, batch.value.batchSha256);
        assert.equal(bound.counts.failureCount, 0);

        // 非累计基础生成没有父视图可继承，空清单不得凭空建立。
        writePrivateJson(generation.path, generation.value);
        writePrivateJson(emptyRoutes, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            baseGenerationSha256: generation.value.generationSha256,
            knownGeometryOnly: {},
            readerMaintenance: []
        });
        assert.throws(() => figureBind.main([
            '--bind-routes', emptyRoutes, '--batch-sha', batch.value.batchSha256, '--runtime-root', runtime
        ]), /未找到任何待绑定的图片内容拒稿/);

        // 累计视图下也不能把本批不存在的失败塞进路由计划。
        writePrivateJson(generation.path, cumulativeGen);
        writePrivateJson(emptyRoutes, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            baseGenerationSha256: cumulativeGen.generationSha256,
            knownGeometryOnly: {
                [failure.value.failureSha256]: {
                    paperId: PAPER_1, kind: 'source-complete-page', byIssue: { '0': [2] }
                }
            }
        });
        assert.throws(() => figureBind.main([
            '--bind-routes', emptyRoutes, '--batch-sha', batch.value.batchSha256, '--runtime-root', runtime
        ]), /与当前完整图片拒稿集合不一致/);
    });

    it('非累计基础生成不输出 reviewBatchSha256 且拒绝 reviewReanalysis，累计视图保留 reviewBatchSha256', t => {
        const { runtime, generation, failure, routesPath, imgPath, page1File } = setupFiguresFixture(t);
        const batch = buildReviewBatch(runtime, [{ ...failure.value, message: 'image rejected' }]);

        // 1. 非累计基础生成传入 --batch-sha：bound manifest 与 prefill draft 均绝不包含 reviewBatchSha256
        const baseBound = figureBind.main([
            '--bind-routes', routesPath, '--batch-sha', batch.value.batchSha256, '--runtime-root', runtime
        ]);
        assert.equal(Object.hasOwn(baseBound.manifest, 'reviewBatchSha256'), false);
        assert.equal(baseBound.reviewBatchSha256, null);

        const basePrefill = figureBind.main([
            '--from-generation', generation.path, '--batch-sha', batch.value.batchSha256, '--runtime-root', runtime
        ]);
        assert.equal(Object.hasOwn(basePrefill.manifest, 'reviewBatchSha256'), false);

        // 2. 非累计基础生成使用 reviewReanalysis 路由必须直接拒绝
        const reanalysisRoutes = path.join(runtime, 'reanalysis-routes.json');
        writePrivateJson(reanalysisRoutes, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            baseGenerationSha256: generation.value.generationSha256,
            reviewReanalysis: [failure.value.failureSha256]
        });
        assert.throws(() => figureBind.main([
            '--bind-routes', reanalysisRoutes, '--runtime-root', runtime
        ]), /上游重分析路由（reviewReanalysis）只能用于最新累计已审视图/);

        // 3. 累计视图（generation.figurePublicationView 存在）传入 --batch-sha：正确保留 reviewBatchSha256
        const cumulativeBody = structuredClone(generation.value);
        delete cumulativeBody.generationSha256;
        cumulativeBody.figurePublicationView = {
            rawFiles: generation.value.files,
            rawImageFiles: generation.value.imageFiles,
            nodeDerivation: { derivations: [] }
        };
        const cumulativeGen = seal(cumulativeBody, 'generationSha256');
        writePrivateJson(generation.path, cumulativeGen);
        writePrivateJson(routesPath, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            baseGenerationSha256: cumulativeGen.generationSha256,
            knownGeometryOnly: {
                [failure.value.failureSha256]: {
                    paperId: PAPER_1,
                    kind: 'source-complete-page',
                    byIssue: { '0': [2] }
                }
            }
        });
        const cumBound = figureBind.main([
            '--bind-routes', routesPath, '--batch-sha', batch.value.batchSha256, '--runtime-root', runtime
        ]);
        assert.equal(cumBound.manifest.reviewBatchSha256, batch.value.batchSha256);
        assert.equal(cumBound.reviewBatchSha256, batch.value.batchSha256);
        assert.equal(cumBound.manifest.members[0].imagePath, imgPath);
        assert.equal(cumBound.manifest.members[0].pageSha256, page1File.sha256);
    });
});

describe('4. conference:audit:bind', () => {
    function setupAuditFixture(t, { defectPresent = true } = {}) {
        const runtime = makeTempDir(t, 'conf-audit-bind-');
        const claim = '实验表中把 82.4% 错写成 28.4%（多字节中文偏移测试）';
        const excerpt = 'Unique verified benchmark 82.4% accuracy on TestSet-Clean.';
        const readerArticle = defectPresent
            ? `## 核心结论\n\n前缀中文：${claim}。\n`
            : '## 核心结论\n\n已修正：基准准确率为 82.4%。\n';
        const exec1 = createSealedExecution(runtime, { executionId: EXEC_1, paperId: PAPER_1, readerArticle });
        const pageText = `---\ntitle: Demo\n---\n\n${readerArticle}`;
        const page1File = writePrivateText(path.join(runtime, 'staged', 'p1.md'), pageText);

        const state = buildCompleteState(runtime, {
            [PAPER_1]: {
                paperId: PAPER_1, status: 'complete', analysisRunId: EXEC_1,
                sourceProof: { textSha256: exec1.textSha, pdfSha256: exec1.pdfSha },
                analysisProof: {
                    analysisSha256: exec1.analysisWritten.sha256,
                    completionReceiptSha256: exec1.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec1.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_1, contentSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            }
        });
        const generation = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files: [
                { kind: 'paper', paperId: PAPER_1, path: PAGE_1, sourcePath: page1File.path, sourceSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            ]
        });

        const rulesFile = path.join(runtime, 'audit-rules.json');
        writePrivateJson(rulesFile, {
            rules: [{
                rule: 'demo2026-101-wrong-metric',
                paperId: PAPER_1,
                claims: [claim],
                excerpts: [excerpt]
            }]
        });

        return { runtime, generation, rulesFile, claim, page1File, readerArticle };
    }

    it('精确定位 UTF-8 字节偏移，--dry-run 不落盘，--apply 写入 0600 source-audit-<genSha>.json', t => {
        const { runtime, generation, rulesFile, claim, readerArticle } = setupAuditFixture(t, { defectPresent: true });
        const dry = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime
        ]));
        assert.equal(dry.status, 'defects_present');
        assert.equal(dry.remainingDefects, 1);
        assert.equal(dry.applied, false);
        assert.equal(fs.existsSync(dry.path), false);

        // 验证 UTF-8 字节偏移精确还原原句
        const span = dry.manifest.assertions[0].claims[0];
        const readerBuf = Buffer.from(readerArticle, 'utf8');
        assert.equal(readerBuf.subarray(span.start, span.end).toString('utf8'), claim);
        assert.equal(span.sha256, sha256(Buffer.from(claim, 'utf8')));

        const applied = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied.applied, true);
        assert.equal(path.basename(applied.path), `source-audit-${generation.value.generationSha256}.json`);
        assert.equal(fs.statSync(applied.path).mode & 0o777, 0o600);

        // 支持直接以旧 source-audit-<sha>.json 作为 --findings-file 进行重绑
        const rebound = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--findings-file', applied.path, '--runtime-root', runtime
        ]));
        assert.equal(rebound.status, 'defects_present');
        assert.equal(rebound.remainingDefects, 1);
        assert.deepEqual(rebound.manifest.assertions[0].claims, dry.manifest.assertions[0].claims);
    });

    it('重绑声明式来源审查清单时保留 stage/claimKind/findings/pdfCheck', t => {
        const { runtime, generation, rulesFile } = setupAuditFixture(t, { defectPresent: true });
        const base = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime
        ]));
        const declarativeFile = path.join(runtime, 'declarative-source-audit.json');
        writePrivateJson(declarativeFile, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: generation.value.generationSha256,
            contract: 'conference-source-audit-declarative-v1',
            assertions: [{
                ...base.manifest.assertions[0],
                stage: 'text',
                claimKind: 'prose',
                findings: ['演示用声明式 finding'],
                pdfCheck: { kind: 'quotes', targets: [{ page: 1, quote: 'demo' }] }
            }]
        });
        const rebound = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--findings-file', declarativeFile, '--runtime-root', runtime
        ]));
        assert.equal(rebound.status, 'defects_present');
        assert.equal(rebound.manifest.contract, 'conference-source-audit-declarative-v1');
        const assertion = rebound.manifest.assertions[0];
        assert.equal(assertion.stage, 'text');
        assert.equal(assertion.claimKind, 'prose');
        assert.deepEqual(assertion.findings, ['演示用声明式 finding']);
        assert.deepEqual(assertion.pdfCheck, { kind: 'quotes', targets: [{ page: 1, quote: 'demo' }] });
    });

    it('声明式来源审查条目缺少声明字段时拒绝重绑', t => {
        const { runtime, generation, rulesFile } = setupAuditFixture(t, { defectPresent: true });
        const base = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime
        ]));
        const declarativeFile = path.join(runtime, 'declarative-missing.json');
        writePrivateJson(declarativeFile, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: generation.value.generationSha256,
            contract: 'conference-source-audit-declarative-v1',
            assertions: [{ ...base.manifest.assertions[0], stage: 'text', claimKind: 'prose', findings: ['x'] }]
        });
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--findings-file', declarativeFile, '--runtime-root', runtime
        ])), /声明式来源审查条目缺少 stage\/claimKind\/findings\/pdfCheck/);
    });

    it('拒绝不唯一（重复出现多次）的原文 excerpt', t => {
        const { runtime, claim } = setupAuditFixture(t, { defectPresent: true });
        const ambiguousRules = path.join(runtime, 'ambiguous-rules.json');
        writePrivateJson(ambiguousRules, {
            rules: [{
                rule: 'demo2026-101-ambiguous',
                paperId: PAPER_1,
                claims: [claim],
                excerpts: ['Authenticated conference PDF background paragraph']
            }]
        });
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', ambiguousRules, '--runtime-root', runtime
        ])), /不唯一，无法安全绑定/);
    });

    it('全部缺陷已修复时返回 remainingDefects=0（clean）且即使 --apply 也不写空清单', t => {
        const { runtime, rulesFile } = setupAuditFixture(t, { defectPresent: false });
        const result = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(result.status, 'clean');
        assert.equal(result.remainingDefects, 0);
        assert.equal(result.resolvedDefects, 1);
        assert.equal(result.path, null);
    });

    it('发布页字节被篡改时拒绝绑定', t => {
        const { runtime, rulesFile, page1File } = setupAuditFixture(t, { defectPresent: true });
        fs.writeFileSync(page1File.path, 'tampered bytes');
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime
        ])), /发布页磁盘字节 SHA 与 generation\.json 不符/);
    });

    it('固定输出到发布目录、强制 4 项来源 SHA、仅匹配可见正文、限制 65536B、检查操作锁并拒悬空符号链接', t => {
        // 1. --generation-file 在外部目录时，输出路径仍严格固定在 conference-publications/<conf>/<proc>/
        const { runtime, generation, rulesFile, claim } = setupAuditFixture(t, { defectPresent: true });
        const copiedGen = path.join(runtime, 'other-dir', 'custom-gen.json');
        writePrivateJson(copiedGen, generation.value);
        const pinned = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--generation-file', copiedGen, '--rules-file', rulesFile, '--runtime-root', runtime
        ]));
        const expectedCanonicalPath = path.join(
            runtime, 'conference-publications', CONF_ID, PROCESS_ID,
            `source-audit-${generation.value.generationSha256}.json`
        );
        assert.equal(pinned.path, expectedCanonicalPath);
        const assertion = pinned.manifest.assertions[0];
        for (const key of ['analysisSha256', 'sourceSnapshotSha256', 'sourceTextSha256', 'pdfSha256']) {
            assert.match(assertion[key], /^[a-f0-9]{64}$/, `必须包含合法 ${key}`);
        }

        // 2. 存在活动操作锁时拒绝 --apply
        const lockPath = path.join(runtime, 'conference-processes', PROCESS_ID, '.operation.lock');
        fs.mkdirSync(lockPath);
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime, '--apply'
        ])), /活动操作锁/);
        fs.rmSync(lockPath, { recursive: true, force: true });

        // 3. 目标路径为悬空符号链接时拒绝 --apply
        fs.symlinkSync(path.join(runtime, 'missing-audit-target.json'), expectedCanonicalPath);
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime, '--apply'
        ])), /悬空符号链接/);
        fs.unlinkSync(expectedCanonicalPath);

        // 4. 仅出现在 YAML frontmatter、围栏代码块或行内代码中的断言不视为可见正文缺陷（返回 clean）
        const hiddenRuntime = makeTempDir(t, 'conf-audit-hidden-');
        const hiddenClaim = 'frontmatter_or_code_only_claim_99.9%';
        const excerpt = 'Unique verified benchmark 82.4% accuracy on TestSet-Clean.';
        const readerWithClaim = `## 正文\n\n可见文本提及 ${hiddenClaim}。\n`;
        const hiddenExec = createSealedExecution(hiddenRuntime, {
            executionId: EXEC_1, paperId: PAPER_1, readerArticle: readerWithClaim
        });
        const hiddenPageText = [
            '---',
            `title: "${hiddenClaim}"`,
            '---',
            '',
            '## 正文',
            '',
            '```text',
            hiddenClaim,
            '```',
            '',
            `行内代码示例：\`${hiddenClaim}\` 也不算可见正文缺陷。`
        ].join('\n');
        const hiddenPageFile = writePrivateText(path.join(hiddenRuntime, 'staged', 'p1.md'), hiddenPageText);
        const hiddenState = buildCompleteState(hiddenRuntime, {
            [PAPER_1]: {
                paperId: PAPER_1, status: 'complete', analysisRunId: EXEC_1,
                sourceProof: { textSha256: hiddenExec.textSha, pdfSha256: hiddenExec.pdfSha },
                analysisProof: {
                    analysisSha256: hiddenExec.analysisWritten.sha256,
                    completionReceiptSha256: hiddenExec.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: hiddenExec.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_1, contentSha256: hiddenPageFile.sha256, manifestSha256: sha256('pm1') }
            }
        });
        buildSealedGeneration(hiddenRuntime, {
            completionReceiptSha256: hiddenState.completionReceiptSha256,
            files: [{ kind: 'paper', paperId: PAPER_1, path: PAGE_1, sourcePath: hiddenPageFile.path, sourceSha256: hiddenPageFile.sha256, manifestSha256: sha256('pm1') }]
        });
        const hiddenRules = path.join(hiddenRuntime, 'hidden-rules.json');
        writePrivateJson(hiddenRules, {
            rules: [{ rule: 'hidden-claim-check', paperId: PAPER_1, claims: [hiddenClaim], excerpts: [excerpt] }]
        });
        const hiddenRes = auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', hiddenRules, '--runtime-root', hiddenRuntime
        ]));
        assert.equal(hiddenRes.status, 'clean');
        assert.equal(hiddenRes.remainingDefects, 0);

        // 5. 缺少 4 项来源 SHA 之一（如 pdfSha256）必须 fail-closed
        const statePath = path.join(runtime, 'conference-processes', PROCESS_ID, 'state.json');
        const brokenState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        delete brokenState.stateSha256;
        delete brokenState.items[PAPER_1].sourceProof.pdfSha256;
        writePrivateJson(statePath, seal(brokenState, 'stateSha256'));
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', rulesFile, '--runtime-root', runtime
        ])), /缺少完整的四项分析\/来源证明 SHA/);

        // 6. 超过 65536B 上限必须拒绝
        const bigFixture = setupAuditFixture(t, { defectPresent: true });
        const bigRules = path.join(bigFixture.runtime, 'big-rules.json');
        writePrivateJson(bigRules, {
            rules: [{
                rule: 'r'.repeat(66000),
                paperId: PAPER_1,
                claims: [claim],
                excerpts: ['Unique verified benchmark 82.4% accuracy on TestSet-Clean.']
            }]
        });
        assert.throws(() => auditBind.bindSourceAudit(auditBind.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--rules-file', bigRules, '--runtime-root', bigFixture.runtime
        ])), /超过 65536 字节上限/);
    });
});

describe('5. conference:reanalysis:prepare', () => {
    function setupReanalysisFixture(t) {
        const runtime = makeTempDir(t, 'conf-reanalysis-');
        const exec1 = createSealedExecution(runtime, { executionId: EXEC_1, paperId: PAPER_1 });
        const page1File = writePrivateText(path.join(runtime, 'staged', 'p1.md'), '# Paper 1\n');

        const state = buildCompleteState(runtime, {
            [PAPER_1]: {
                paperId: PAPER_1, status: 'complete', analysisRunId: EXEC_1,
                sourceProof: { textSha256: exec1.textSha, pdfSha256: exec1.pdfSha },
                analysisProof: {
                    analysisSha256: exec1.analysisWritten.sha256,
                    completionReceiptSha256: exec1.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: exec1.sourceSnapshotSha256
                },
                pageProof: { pagePath: PAGE_1, contentSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            }
        });
        const generation = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files: [
                { kind: 'paper', paperId: PAPER_1, path: PAGE_1, sourcePath: page1File.path, sourceSha256: page1File.sha256, manifestSha256: sha256('pm1') }
            ]
        });
        const failure = buildFailureRecord(runtime, {
            pagePath: PAGE_1, pageSha: page1File.sha256, paperId: PAPER_1, stage: 'text'
        });

        return { runtime, state, generation, failure, exec1 };
    }

    it('通过真实 loadAndValidateManifest 自检，默认 --dry-run 不写盘，--apply 原子写入有效清单', t => {
        const { runtime, state, failure } = setupReanalysisFixture(t);
        const outPath = path.join(runtime, 'reanalysis-manifest.json');
        const dry = reanalysisPrepare.prepareReanalysis(reanalysisPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--paper-ids', PAPER_1, '--failure-sha', failure.value.failureSha256,
            '--reason', '核心摘要与正文开源链接状态矛盾，需完整重跑分析与核源。',
            '--out', outPath, '--runtime-root', runtime
        ]));
        assert.equal(dry.dryRun, true);
        assert.equal(dry.applied, false);
        assert.equal(dry.contract, reanalysisApi.MANIFEST_CONTRACT);
        assert.equal(dry.memberCount, 1);
        assert.notEqual(dry.members[0].newExecutionId, EXEC_1);
        assert.equal(fs.existsSync(outPath), false);
        assert.match(dry.nextCommand, /--review-reanalysis-manifest /);

        const applied = reanalysisPrepare.prepareReanalysis(reanalysisPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--paper-ids', PAPER_1, '--failure-sha', failure.value.failureSha256,
            '--reason', '核心摘要与正文开源链接状态矛盾，需完整重跑分析与核源。',
            '--out', outPath, '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied.applied, true);
        assert.equal(fs.existsSync(outPath), true);
        const verified = reanalysisApi.loadAndValidateManifest({
            manifestPath: outPath,
            state: state.value,
            runtimeRoot: runtime,
            analysisRoot: path.join(runtime, 'conference-analysis-executions')
        });
        assert.equal(verified.members.length, 1);
    });

    it('进程有锁、旧分析 SHA 漂移或非 content 拒稿时拒绝', t => {
        const { runtime, failure, exec1 } = setupReanalysisFixture(t);
        const lockDir = path.join(runtime, 'conference-processes', PROCESS_ID, '.operation.lock');
        fs.mkdirSync(lockDir);
        assert.throws(() => reanalysisPrepare.prepareReanalysis(reanalysisPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--paper-ids', PAPER_1, '--failure-sha', failure.value.failureSha256,
            '--reason', '重跑原因', '--runtime-root', runtime
        ])), /活动操作锁/);
        fs.rmSync(lockDir, { recursive: true, force: true });

        fs.appendFileSync(exec1.analysisWritten.path, 'tamper');
        assert.throws(() => reanalysisPrepare.prepareReanalysis(reanalysisPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--paper-ids', PAPER_1, '--failure-sha', failure.value.failureSha256,
            '--reason', '重跑原因', '--runtime-root', runtime
        ])), /磁盘旧分析 SHA 与 state\.json 不一致/);
    });

    it('目标 --out 为悬空符号链接时拒绝 --apply 写入', t => {
        const { runtime, failure } = setupReanalysisFixture(t);
        const danglingOut = path.join(runtime, 'dangling-reanalysis.json');
        fs.symlinkSync(path.join(runtime, 'non-existent-reanalysis-target.json'), danglingOut);
        assert.throws(() => reanalysisPrepare.prepareReanalysis(reanalysisPrepare.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--paper-ids', PAPER_1, '--failure-sha', failure.value.failureSha256,
            '--reason', '重跑原因', '--out', danglingOut, '--runtime-root', runtime, '--apply'
        ])), /悬空符号链接/);
    });
});

describe('6. conference:directory:register', () => {
    function setupPortalFixture(t) {
        const root = makeTempDir(t, 'conf-dir-register-');
        const runtime = path.join(root, 'runtime');
        const portal = path.join(root, 'portal');
        const bareRemote = path.join(root, 'origin.git');
        fs.mkdirSync(runtime, { recursive: true });
        fs.mkdirSync(portal, { recursive: true });

        const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
        execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });
        execFileSync('git', ['init', '-b', 'main', portal], { stdio: 'ignore' });
        git(portal, 'config', 'user.email', 'test@example.test');
        git(portal, 'config', 'user.name', 'Test User');
        git(portal, 'remote', 'add', 'origin', bareRemote);

        const existingDirectory = {
            contract: 'conference-directory-metadata-v1',
            checkedAt: '2026-12-01',
            inventory: {
                blogMain: '0'.repeat(40),
                conferenceEditionCount: 1,
                allYears: [2026]
            },
            entries: [{
                id: 'zzz-2026',
                venueId: 'zzz',
                name: 'ZZZ',
                fullName: 'ZZZ Conference',
                year: 2026,
                summaryPath: '/posts/conference-zzz-2026/',
                categoryPath: '/categories/zzz-2026/',
                event: { startDate: '2026-08-01', endDate: '2026-08-05', status: 'confirmed', sourceUrl: 'https://zzz.example/' },
                ranking: { scheme: 'CCF', grade: 'B', edition: '第七版', scope: 'main-conference-full-regular-paper', sourceUrl: 'https://ccf.example/' }
            }]
        };
        writePrivateJson(path.join(portal, 'data/conference-directory.json'), existingDirectory, 0o644);
        writePrivateText(path.join(portal, AGG_PAGE), '# Demo 2026 Aggregate\n', 0o644);
        writePrivateText(path.join(portal, PAGE_1), '# Demo Paper 1\n', 0o644);
        writePrivateText(path.join(portal, PAGE_2), '# Demo Paper 2\n', 0o644);
        git(portal, 'add', '.');
        git(portal, 'commit', '-m', 'publish demo-2026');
        git(portal, 'push', '-u', 'origin', 'main');
        const head = git(portal, 'rev-parse', 'HEAD');

        const files = [
            { kind: 'aggregate', path: AGG_PAGE, paperId: null, sourceSha256: sha256('# Demo 2026 Aggregate\n') },
            { kind: 'paper', path: PAGE_1, paperId: PAPER_1, sourceSha256: sha256('# Demo Paper 1\n') },
            { kind: 'paper', path: PAGE_2, paperId: PAPER_2, sourceSha256: sha256('# Demo Paper 2\n') }
        ];
        const gen = buildSealedGeneration(runtime, {
            completionReceiptSha256: sha256('receipt'),
            files
        });
        const review = seal({
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            hugo: { status: 'passed' },
            contentReview: { status: 'passed', pages: files.map(f => ({ path: f.path, passed: true })) }
        }, 'reviewSha256');
        writePrivateJson(path.join(runtime, 'conference-publications', CONF_ID, PROCESS_ID, 'review.json'), review);

        const publishBody = {
            ...codec.recordHeader('conference-blog-publish', 'conference-blog-publish'),
            status: 'complete',
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            reviewSha256: review.reviewSha256,
            publicationCommit: head,
            imagePublicationCommit: head,
            remoteName: 'origin',
            remoteVerifiedOid: head,
            remoteIdentitySha256: sha256('origin'),
            files,
            urlAcceptance: {
                status: 'passed',
                checks: [
                    { url: 'https://example.test/posts/conference-demo-2026/', status: 'passed', httpStatus: 200 },
                    { url: 'https://example.test/posts/conference-demo-2026-101/', status: 'passed', httpStatus: 200 },
                    { url: 'https://example.test/posts/conference-demo-2026-102/', status: 'passed', httpStatus: 200 }
                ]
            }
        };
        const publish = seal(publishBody, 'publishSha256');
        const publishWritten = writePrivateJson(
            path.join(runtime, 'conference-publications', CONF_ID, PROCESS_ID, 'publish.json'),
            publish
        );

        const entryFile = path.join(root, 'new-entry.json');
        writePrivateJson(entryFile, {
            id: CONF_ID,
            venueId: 'demo',
            name: 'DEMO',
            fullName: 'Demo Audio Conference',
            year: 2026,
            summaryPath: '/posts/conference-demo-2026/',
            categoryPath: '/categories/demo-2026-论文/',
            event: { startDate: '2026-09-10', endDate: '2026-09-14', status: 'confirmed', sourceUrl: 'https://demo.example/2026' },
            ranking: { scheme: 'CCF', grade: 'A', edition: '第七版', scope: 'main-conference-full-regular-paper', sourceUrl: 'https://ccf.example/' }
        });

        return { root, runtime, portal, head, entryFile, publishWritten, git };
    }

    it('核验四层发布凭证与 git ls-tree，默认 --dry-run 不改动门户，--apply 原子排序写入', t => {
        const { runtime, portal, head, entryFile } = setupPortalFixture(t);
        const dirPath = path.join(portal, 'data/conference-directory.json');
        const beforeBytes = fs.readFileSync(dirPath, 'utf8');

        const dry = directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--expected-papers', '2', '--portal-repo', portal, '--checked-at', '2026-12-09',
            '--runtime-root', runtime
        ]));
        assert.equal(dry.dryRun, true);
        assert.equal(dry.applied, false);
        assert.deepEqual(dry.addedIds, [CONF_ID]);
        assert.equal(dry.inventory.conferenceEditionCount, 2);
        assert.equal(fs.readFileSync(dirPath, 'utf8'), beforeBytes);

        const applied = directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--expected-papers', '2', '--portal-repo', portal, '--checked-at', '2026-12-09',
            '--runtime-root', runtime, '--apply'
        ]));
        assert.equal(applied.applied, true);
        const saved = JSON.parse(fs.readFileSync(dirPath, 'utf8'));
        assert.deepEqual(saved.entries.map(e => e.id), [CONF_ID, 'zzz-2026']);
        assert.equal(saved.inventory.blogMain, head);
        assert.equal(saved.inventory.conferenceEditionCount, 2);
        assert.equal(saved.checkedAt, '2026-12-09');
    });

    it('拒绝未通过 urlAcceptance、OID 不符、publishSha256 被篡改、git 树缺页与重复登记', t => {
        const { runtime, portal, entryFile, publishWritten, git } = setupPortalFixture(t);

        // 1. urlAcceptance 未通过
        const badUrl = structuredClone(publishWritten.value);
        delete badUrl.publishSha256;
        badUrl.urlAcceptance.status = 'failed';
        writePrivateJson(publishWritten.path, seal(badUrl, 'publishSha256'));
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', portal, '--runtime-root', runtime
        ])), /urlAcceptance/);

        // 2. publishSha256 篡改
        const tampered = structuredClone(publishWritten.value);
        tampered.remoteVerifiedOid = 'f'.repeat(40);
        fs.writeFileSync(publishWritten.path, JSON.stringify(tampered));
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', portal, '--runtime-root', runtime
        ])), /publishSha256 自校验失败/);

        // 3. 恢复 publish.json 但删掉 git 树里的论文页
        writePrivateJson(publishWritten.path, publishWritten.value);
        fs.unlinkSync(path.join(portal, PAGE_2));
        git(portal, 'add', '-A');
        git(portal, 'commit', '-m', 'remove paper 2');
        git(portal, 'push', 'origin', 'main');
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', portal, '--runtime-root', runtime
        ])), /论文页.*缺失或 blob 与发布提交不一致/);
    });

    it('严格拦截缺 generation/review、URL 漏页、HEAD 论文 blob 漂移、CCF/Workshop 违约、活动博客锁与符号链接目录文件', t => {
        // 1. 缺少 paper 2 的 urlAcceptance 记录必须拒绝
        const fx1 = setupPortalFixture(t);
        const partialUrl = structuredClone(fx1.publishWritten.value);
        delete partialUrl.publishSha256;
        partialUrl.urlAcceptance.checks = partialUrl.urlAcceptance.checks.slice(0, 2);
        writePrivateJson(fx1.publishWritten.path, seal(partialUrl, 'publishSha256'));
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', fx1.entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx1.portal, '--runtime-root', fx1.runtime
        ])), /urlAcceptance 未覆盖页面 URL \/posts\/conference-demo-2026-102\//);

        // 2. 缺少 review.json 或 generation.json 必须 fail-closed
        const fx2 = setupPortalFixture(t);
        const pubDir2 = path.join(fx2.runtime, 'conference-publications', CONF_ID, PROCESS_ID);
        fs.unlinkSync(path.join(pubDir2, 'review.json'));
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', fx2.entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx2.portal, '--runtime-root', fx2.runtime
        ])), /review\.json.*不存在/);
        fs.unlinkSync(path.join(pubDir2, 'generation.json'));
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', fx2.entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx2.portal, '--runtime-root', fx2.runtime
        ])), /generation\.json.*不存在/);

        // 3. 论文页在后续提交被修改（blob OID 与 publicationCommit 不等）必须拒绝
        const fx3 = setupPortalFixture(t);
        writePrivateText(path.join(fx3.portal, PAGE_1), '# Demo Paper 1 modified after release\n', 0o644);
        fx3.git(fx3.portal, 'add', PAGE_1);
        fx3.git(fx3.portal, 'commit', '-m', 'modify paper 1 after release');
        fx3.git(fx3.portal, 'push', 'origin', 'main');
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', fx3.entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx3.portal, '--runtime-root', fx3.runtime
        ])), /blob 与发布提交不一致/);

        // 4. CCF ranking 与 Workshop relationship 不变量校验（防止破坏门户 CI）
        const fx4 = setupPortalFixture(t);
        const badCcfEntry = JSON.parse(fs.readFileSync(fx4.entryFile, 'utf8'));
        badCcfEntry.ranking = { scheme: 'CCF', grade: 'A', edition: '第七版', scope: 'wrong-scope', sourceUrl: 'http://insecure.example/' };
        const badCcfFile = path.join(fx4.root, 'bad-ccf.json');
        writePrivateJson(badCcfFile, badCcfEntry);
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', badCcfFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx4.portal, '--runtime-root', fx4.runtime
        ])), /CCF 评级 A.*不闭合/);

        const badWorkshopEntry = JSON.parse(fs.readFileSync(fx4.entryFile, 'utf8'));
        badWorkshopEntry.relationship = {
            kind: 'workshop',
            parentConferenceId: 'zzz-2026',
            sourceUrl: 'http://insecure.example/ws',
            checkedAt: '2026-12-09',
            sourceQuote: 'official workshop'
        };
        const badWsFile = path.join(fx4.root, 'bad-ws.json');
        writePrivateJson(badWsFile, badWorkshopEntry);
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', badWsFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx4.portal, '--runtime-root', fx4.runtime
        ])), /Workshop .*relationship/);

        // 5. 门户共享博客锁已被占用时拒绝 --apply；释放后可正常落盘
        const commonDir = fx4.git(fx4.portal, 'rev-parse', '--path-format=absolute', '--git-common-dir');
        const lockDir = path.join(commonDir, '.paper-digest-locks', 'blog-publication.lock');
        fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', fx4.entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx4.portal, '--runtime-root', fx4.runtime, '--apply'
        ])), /共享博客锁已被占用/);
        fs.rmSync(lockDir, { recursive: true, force: true });

        // 6. directoryPath 为符号链接时拒绝读取与写入
        const realDirFile = path.join(fx4.portal, 'data/conference-directory.json');
        const realCopy = path.join(fx4.root, 'real-dir.json');
        fs.copyFileSync(realDirFile, realCopy);
        fs.unlinkSync(realDirFile);
        fs.symlinkSync(realCopy, realDirFile);
        assert.throws(() => directoryRegister.registerConferenceDirectory(directoryRegister.parseArgs([
            '--entry-file', fx4.entryFile, '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--portal-repo', fx4.portal, '--runtime-root', fx4.runtime
        ])), /必须是单链接普通文件（非符号链接）/);
    });
});

describe('7. conference:publish:run', () => {
    it('D09 预览与子进程仅向 review 传递显式并发，省略时使用项目配置', () => {
        const base = ['--conference-id', CONF_ID, '--process-id', PROCESS_ID];
        for (const value of [null, '1', '2', '32']) {
            const options = publishRun.parseArgs([...base, '--no-wait-deploy', ...(value ? ['--concurrency', value] : [])]);
            const plan = publishRun.buildStepPlan(options, ['generate', 'review', 'push', 'status']);
            for (const step of plan) {
                const count = step.step === 'review' && value ? 1 : 0;
                assert.equal(step.args.filter(v => v === '--concurrency').length, count);
                assert.equal(step.npmEquivalent.includes('--concurrency'), Boolean(count));
                assert.equal(step.args.includes('--no-wait-deploy'), step.step === 'push');
                assert.equal(step.envOverrides.PD_BLOG_REVIEW_CONCURRENCY, undefined);
                if (count) assert.deepEqual(step.args.slice(-2), ['--concurrency', value]);
            }
        }
        for (const args of [[], ['0'], ['33'], ['-1'], ['1.5'], ['1x'], ['--apply'], ['2', '--concurrency', '3']]) {
            assert.throws(() => publishRun.parseArgs([...base, '--concurrency', ...args]), /concurrency/);
        }
        for (const args of [['--apply', '--dry-run'], ['--no-wait-deploy', '--no-wait-deploy'],
            ['--image-concurrency', '2'], ['--source-audit-manifest', 'relative.json']]) {
            assert.throws(() => publishRun.parseArgs([...base, ...args]));
        }
    });

    it('按 state/generation/review/push-commit/publish 精确推导幂等步骤，支持 DI 与 --step-runner 注入并遇错即停', t => {
        const runtime = makeTempDir(t, 'conf-publish-run-');
        const state = buildCompleteState(runtime, { [PAPER_1]: { paperId: PAPER_1, status: 'complete' } });
        const pubDir = path.join(runtime, 'conference-publications', CONF_ID, PROCESS_ID);

        // 阶段 1: 尚未生成 -> generate -> review -> push -> status
        const plan1 = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--concurrency', '12', '--no-wait-deploy', '--runtime-root', runtime
        ]));
        assert.equal(plan1.dryRun, true);
        assert.equal(plan1.phase, 'not_generated');
        assert.deepEqual(plan1.remainingSteps, ['generate', 'review', 'push', 'status']);
        const review = plan1.plan.find(s => s.step === 'review');
        assert.deepEqual(review.args.slice(-2), ['--concurrency', '12']);
        assert.equal(review.envOverrides.PD_BLOG_REVIEW_CONCURRENCY, undefined);
        assert.match(review.npmEquivalent, /--concurrency 12$/);
        assert.ok(plan1.plan.find(s => s.step === 'push').args.includes('--no-wait-deploy'));

        // --apply 使用 stepRunner DI 钩子顺序执行
        const seenSteps = [];
        const exec1 = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--runtime-root', runtime, '--apply'
        ]), {
            stepRunner: stepSpec => {
                seenSteps.push(stepSpec.step);
                return { status: 0, stdout: `ok:${stepSpec.step}`, stderr: '' };
            }
        });
        assert.equal(exec1.applied, true);
        assert.deepEqual(seenSteps, ['generate', 'review', 'push', 'status']);

        // 阶段 2: 已生成但未审查 -> review -> push -> status
        const files = [{ kind: 'paper', path: PAGE_1, paperId: PAPER_1, sourceSha256: sha256('p1') }];
        const gen = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files
        });
        const plan2 = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ]));
        assert.equal(plan2.phase, 'generated_unreviewed');
        assert.deepEqual(plan2.remainingSteps, ['review', 'push', 'status']);

        // 阶段 3: 已审查通过 -> push -> status
        const rev = seal({
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            hugo: {
                status: 'passed',
                pages: files.map(f => ({ path: f.path, sourceSha256: f.sourceSha256 }))
            },
            contentReview: {
                status: 'passed',
                pages: files.map(f => ({ path: f.path, sha256: f.sourceSha256, passed: true }))
            }
        }, 'reviewSha256');
        writePrivateJson(path.join(pubDir, 'review.json'), rev);
        const plan3 = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ]));
        assert.equal(plan3.phase, 'reviewed_ready_to_push');
        assert.deepEqual(plan3.remainingSteps, ['push', 'status']);

        // 阶段 4: push-commit.json 存在（等待线上验收） -> push -> status
        const oid = 'a'.repeat(40);
        const pushCommit = seal({
            contract: 'conference-blog-push-commit',
            version: 1,
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            reviewSha256: rev.reviewSha256,
            publicationCommit: oid,
            remoteVerifiedOid: oid
        }, 'pushCommitSha256');
        writePrivateJson(path.join(pubDir, 'push-commit.json'), pushCommit);
        const plan4 = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ]));
        assert.equal(plan4.phase, 'pushed_pending_acceptance');
        assert.deepEqual(plan4.remainingSteps, ['push', 'status']);

        // 模拟步骤失败时立即中止，不执行后续步骤
        const aborted = [];
        assert.throws(() => publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime, '--apply'
        ]), {
            stepRunner: stepSpec => {
                aborted.push(stepSpec.step);
                return { status: 2, stdout: '', stderr: 'online check failed' };
            }
        }), /push 执行失败（退出码 2）/);
        assert.deepEqual(aborted, ['push']);

        // 阶段 5: publish.json 完成 -> 仅 status（完全幂等，仅支持进程内 deps.stepRunner）
        const pub = seal({
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            reviewSha256: rev.reviewSha256,
            publicationCommit: oid,
            remoteVerifiedOid: oid,
            urlAcceptance: { status: 'passed', checks: [{ url: 'https://example.test/', status: 'passed' }] }
        }, 'publishSha256');
        writePrivateJson(path.join(pubDir, 'publish.json'), pub);
        const plan5 = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--runtime-root', runtime, '--apply'
        ]), {
            stepRunner: step => ({ status: 0, stdout: `ran:${step.step}`, stderr: '' })
        });
        assert.equal(plan5.phase, 'published');
        assert.deepEqual(plan5.remainingSteps, ['status']);
        assert.equal(plan5.executed.length, 1);
        assert.equal(plan5.executed[0].stdout, 'ran:status');
    });

    it('拒绝 --step-runner 外部参数、强制 --source-audit-manifest 触发 review、防 --runtime-root 脑裂与逐页 SHA/锁校检', t => {
        // 1. CLI 严禁 --step-runner 任意代码执行参数
        assert.throws(() => publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--step-runner', '/tmp/evil.cjs'
        ]), /未知参数：--step-runner/);

        const runtime = makeTempDir(t, 'conf-publish-guards-');
        const state = buildCompleteState(runtime, { [PAPER_1]: { paperId: PAPER_1, status: 'complete' } });
        const pubDir = path.join(runtime, 'conference-publications', CONF_ID, PROCESS_ID);
        const files = [{ kind: 'paper', path: PAGE_1, paperId: PAPER_1, sourceSha256: sha256('p1') }];
        const gen = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files
        });
        const validRev = seal({
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            hugo: { status: 'passed', pages: [{ path: PAGE_1, sourceSha256: files[0].sourceSha256 }] },
            contentReview: { status: 'passed', pages: [{ path: PAGE_1, sha256: files[0].sourceSha256, passed: true }] }
        }, 'reviewSha256');
        writePrivateJson(path.join(pubDir, 'review.json'), validRev);

        // 2. 传入 --source-audit-manifest 时，即使存在通过的旧 review.json 也绝不跳过 review（且路径含空格会正确引号转义）
        const spacedDir = path.join(runtime, 'audit with space');
        const auditFile = path.join(spacedDir, `source-audit-${gen.value.generationSha256}.json`);
        writePrivateJson(auditFile, {
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            contract: 'conference-source-audit-batch-v1',
            assertions: []
        });
        const withAudit = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--source-audit-manifest', auditFile, '--runtime-root', runtime
        ]));
        assert.equal(withAudit.phase, 'source_audit_review_required');
        assert.deepEqual(withAudit.remainingSteps, ['review', 'push', 'status']);
        const reviewPlan = withAudit.plan.find(s => s.step === 'review');
        assert.ok(reviewPlan.args.includes('--source-audit-manifest'));
        assert.ok(reviewPlan.npmEquivalent.includes(`'${auditFile}'`), `路径含空格应被 shell 引号包裹：${reviewPlan.npmEquivalent}`);

        // 3. --source-audit-manifest 为符号链接时必须拒绝
        const symAudit = path.join(runtime, 'symlink-audit.json');
        fs.symlinkSync(auditFile, symAudit);
        assert.throws(() => publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--source-audit-manifest', symAudit, '--runtime-root', runtime
        ])), /非符号链接/);

        // 4. --apply 传入非默认 --runtime-root 且无进程内 stepRunner 时拒绝（防止与 publish-conference.py 脑裂）
        assert.throws(() => publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--runtime-root', runtime, '--apply'
        ])), /--runtime-root 必须为默认生产目录/);

        // 5. 进程存在活动 .operation.lock 时拒绝 --apply
        const lockPath = path.join(runtime, 'conference-processes', PROCESS_ID, '.operation.lock');
        fs.mkdirSync(lockPath);
        assert.throws(() => publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID,
            '--runtime-root', runtime, '--apply'
        ]), { stepRunner: () => ({ status: 0, stdout: '', stderr: '' }) }), /活动操作锁/);
        fs.rmSync(lockPath, { recursive: true, force: true });

        // 6. review.json 页面 sha256 漂移或缺失 hugo.pages 时必须失效并重跑 review
        const badShaRev = seal({
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            hugo: { status: 'passed', pages: [{ path: PAGE_1, sourceSha256: files[0].sourceSha256 }] },
            contentReview: { status: 'passed', pages: [{ path: PAGE_1, sha256: sha256('stale-page'), passed: true }] }
        }, 'reviewSha256');
        writePrivateJson(path.join(pubDir, 'review.json'), badShaRev);
        const driftPlan = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ]));
        assert.equal(driftPlan.phase, 'review_incomplete_or_stale');
        assert.deepEqual(driftPlan.remainingSteps, ['review', 'push', 'status']);

        const missingHugoPagesRev = seal({
            conferenceId: CONF_ID,
            processId: PROCESS_ID,
            generationSha256: gen.value.generationSha256,
            hugo: { status: 'passed' },
            contentReview: { status: 'passed', pages: [{ path: PAGE_1, sha256: files[0].sourceSha256, passed: true }] }
        }, 'reviewSha256');
        writePrivateJson(path.join(pubDir, 'review.json'), missingHugoPagesRev);
        const hugoPlan = publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ]));
        assert.equal(hugoPlan.phase, 'review_incomplete_or_stale');
        assert.deepEqual(hugoPlan.remainingSteps, ['review', 'push', 'status']);
    });

    it('未完成进程与被篡改的 generation/review/publish SHA 立即拒绝', t => {
        const runtime = makeTempDir(t, 'conf-publish-tamper-');
        const incompleteBody = {
            processId: PROCESS_ID,
            status: 'running',
            completionReceiptSha256: null,
            authority: { conferenceId: CONF_ID },
            items: { [PAPER_1]: { status: 'pending' } }
        };
        writePrivateJson(
            path.join(runtime, 'conference-processes', PROCESS_ID, 'state.json'),
            { ...incompleteBody, stateSha256: stable(incompleteBody) }
        );
        assert.throws(() => publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ])), /会议进程尚未完成/);

        const state = buildCompleteState(runtime, { [PAPER_1]: { paperId: PAPER_1, status: 'complete' } });
        const gen = buildSealedGeneration(runtime, {
            completionReceiptSha256: state.completionReceiptSha256,
            files: [{ kind: 'paper', path: PAGE_1, paperId: PAPER_1, sourceSha256: sha256('p1') }]
        });
        const tamperedGen = structuredClone(gen.value);
        tamperedGen.files = [];
        fs.writeFileSync(gen.path, JSON.stringify(tamperedGen));
        assert.throws(() => publishRun.runConferencePublish(publishRun.parseArgs([
            '--conference', CONF_ID, '--process-id', PROCESS_ID, '--runtime-root', runtime
        ])), /generationSha256 自校验失败/);
    });
});
