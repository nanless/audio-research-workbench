'use strict';
// Narrow orchestration for operator-authored core-summary corrections in an
// already migrated, stopped conference process. It only creates a fresh child
// analysis through the normal adapter, stages it through the normal renderer,
// and adopts it atomically. Old analyses, receipts, attempts and fees remain.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./conference-core-summary-correction');

function fail(message) {
    throw Object.assign(new Error('会议核心摘要受控修正保存拒绝：' + message), {
        code: 'CONFERENCE_CORE_SUMMARY_CORRECTION_APPLY_REJECTED', scope: 'run', retryable: false
    });
}

function storeManifest(directory, manifest) {
    const root = path.join(directory, 'core-summary-corrections');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = path.join(root, `${manifest.sha256}.json`);
    try {
        const stat = fs.lstatSync(root);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) fail('修正清单目录不合法');
        fs.writeFileSync(file, manifest.bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = fs.readFileSync(file);
        if (!existing.equals(manifest.bytes)) fail('同 SHA 的已存修正清单字节不同');
    }
    return file;
}

async function applyAndStageBatch({ manifestPath, directory, state, shared }, deps) {
    const adapter = deps.adapter;
    const manifest = core.readManifest(manifestPath);
    const m = manifest.value;
    const stateFile = path.join(directory, 'state.json');
    const onDisk = adapter.readJsonRecord(stateFile);
    if (onDisk.sha256 !== m.stateFileSha256 || state.stateSha256 !== m.stateSha256
        || state.stateSha256 !== onDisk.value.stateSha256 || state.processId !== m.processId) {
        fail('清单未绑定当前已停稳的 process state');
    }
    if (state.status !== 'complete' || Object.values(state.items).some(item => item.status !== 'complete')) {
        fail('仅接受已完整结算且无未完成成员的进程状态');
    }
    const analysisRoot = deps.files.conferenceAnalysisDir;
    const storedPath = storeManifest(directory, manifest);
    const planHandle = shared.planHandle;
    const sourceRoot = shared.sourceCacheRoot;
    const completed = [];
    for (const record of m.records) {
        const original = state.items[record.paperId];
        if (!original || original.status !== 'complete') fail(`成员不在完整状态中：${record.paperId}`);
        if (original.analysisRunId !== record.parentExecutionId) fail('清单父执行与当前 process 指针不符');
        if (original.analysisProof?.analysisSha256 !== record.parentAnalysisFileSha256) fail('清单父分析 SHA 与 process 记录不符');
        const parent = adapter.loadConferenceAnalysis({ analysisRoot, executionId: record.parentExecutionId });
        if (parent.run.status !== 'complete' || parent.analysis.status !== 'complete'
            || parent.analysisFileSha256 !== record.parentAnalysisFileSha256
            || parent.runFileSha256 !== record.parentRunFileSha256
            || parent.sourceFileSha256 !== record.parentSourceFileSha256
            || parent.run.paperId !== record.paperId) fail('原父稿 CAS 与清单不符');
        const sourceText = parent.source.sourceDetails.text;
        if (core.sha256(sourceText) !== parent.analysis.papers[0].sourceSha256) fail('原父稿来源全文 SHA 不闭合');
        const built = core.buildCorrectedRecord({ record, parentPaper: parent.analysis.papers[0], sourceText,
            manifest: m, manifestSha256: manifest.sha256, manifestPath: storedPath });
        const childDirectory = path.join(analysisRoot, record.childExecutionId);
        if (fs.existsSync(childDirectory)) fail('子执行目录已存在；为避免覆盖旧证据，请使用新的 childExecutionId');
        const result = await deps.engine.withPaperAnalysisLock({ id: record.paperId }, async () => {
            adapter.prepareConferenceAnalysis({ analysisRoot, paperId: record.paperId,
                executionId: record.childExecutionId, planHandle, sourceRoot, now: record.appliedAt });
            const pending = adapter.loadConferenceAnalysis({ analysisRoot, executionId: record.childExecutionId });
            if (pending.analysis.status === 'complete' || pending.run.status !== 'source_ready') fail('新子运行初始状态不合法');
            if (core.sha256(pending.source.sourceDetails.text) !== core.sha256(sourceText)) fail('新子运行来源全文与原父稿不同');
            carryReaderFigureAssets({ parentDirectory: parent.directory,
                childDirectory: pending.directory, figures: built.paper.apiReaderFigures || [], sha256: core.sha256 });
            // apiReaderFigures are covered by the Reader stage's own figuresSha256.
            // Only cachePath changed (bytes/SHA stay exact), so rebind that stage
            // digest to the child's new cache paths; count/article/plan unchanged.
            if ((built.paper.apiReaderFigures || []).length) {
                const readerStage = built.paper.analysisManifest?.stages?.apiReaderArticle;
                if (!readerStage || readerStage.figureCount !== built.paper.apiReaderFigures.length) fail('Reader 阶段图数与 apiReaderFigures 不符');
                readerStage.figuresSha256 = core.stableSha256(built.paper.apiReaderFigures);
            }
            const analysisBody = { ...pending.analysis, status: 'complete', completedAt: record.appliedAt,
                generation: pending.analysis.generation + 1, papers: [built.paper],
                stats: { ...(pending.analysis.stats && !Array.isArray(pending.analysis.stats) ? pending.analysis.stats : {}),
                    analysisStatus: 'complete' } };
            adapter.replaceJson(path.join(pending.directory, 'analysis.json'), analysisBody, pending.analysisFileSha256);
            adapter.sealCompletedRun(adapter.loadConferenceAnalysis({ analysisRoot, executionId: record.childExecutionId }));
            const sealed = adapter.loadConferenceAnalysis({ analysisRoot, executionId: record.childExecutionId });
            if (sealed.run.status !== 'complete' || sealed.analysis.status !== 'complete') fail('子运行未完成封存');
            return sealed;
        }, { recoveryPolicy: deps.engine.LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY });
        const child = adapter.loadConferenceAnalysis({ analysisRoot, executionId: record.childExecutionId });
        const page = deps.postprocess.stagePaper({ analysisRoot, executionId: record.childExecutionId,
            tagCatalogPath: deps.files.tagCatalogFile, stagingRoot: deps.files.conferencePageStagingDir,
            planHandle, sourceRoot, apply: true });
        if (page.status !== 'staged') fail(`受控修正稿未通过正常页面后处理：${record.paperId}`);
        if (page.manifest.paperId !== record.paperId
            || page.manifest.analysisExecutionId !== record.childExecutionId
            || page.manifest.analysisSha256 !== child.analysisFileSha256
            || page.manifest.completionReceiptSha256 !== child.run.completionReceipt?.receiptSha256
            || page.manifest.sourceSnapshotSha256 !== child.run.sourceSnapshotSha256) fail('修正稿暂存凭证绑定不一致');
        completed.push({ record, original, child, page });
    }
    const ordered = completed.map(row => row.record.paperId).sort();
    const next = await withSortedPaperLocks(ordered, deps.engine, () => deps.engine.updateJsonFileLocked(stateFile, current => {
        const checked = require('./conference-process').assertState(current);
        if (checked.stateSha256 !== m.stateSha256
            || adapter.readJsonRecord(stateFile).sha256 !== m.stateFileSha256
            || adapter.readJsonRecord(manifest.path).sha256 !== manifest.sha256) fail('原子采纳前状态或清单已改变');
        const value = structuredClone(checked);
        for (const { record, original, child, page } of completed) {
            const previous = value.items[record.paperId];
            if (core.stableSha256(previous) !== core.stableSha256(original)) fail('原成员记录在采纳前发生变化');
            // Previous Reader/reanalysis adoption markers are bound to the old
            // analysisRunId and its readerRevision. The corrected child is a new
            // scientific lineage, so those live markers move verbatim into this
            // adoption record (old state bytes also remain in history) instead
            // of falsely claiming the new child is still that Reader revision.
            const previousBindings = {};
            for (const key of ['textMaintenanceAdoption', 'reviewReanalysisAdoption',
                'sourceResourceCorrectionAdoption', 'readerRevision', 'coreSummaryCorrectionAdoption']) {
                if (previous[key] !== undefined) previousBindings[key] = structuredClone(previous[key]);
            }
            const item = { ...previous, status: 'complete', analysisRunId: record.childExecutionId,
                analysisProof: { ...(previous.analysisProof || {}), analysisSha256: child.analysisFileSha256,
                    completionReceiptSha256: child.run.completionReceipt.receiptSha256,
                    sourceSnapshotSha256: child.run.sourceSnapshotSha256 },
                pageProof: { manifestSha256: page.manifest.manifestSha256,
                    contentSha256: page.manifest.contentSha256, pagePath: page.manifest.pagePath },
                coreSummaryCorrectionAdoption: { manifestFile: storedPath, manifestSha256: manifest.sha256,
                    previousStateSha256: checked.stateSha256, previousItemSha256: core.stableSha256(previous),
                    previousExecutionId: record.parentExecutionId, parentAnalysisFileSha256: record.parentAnalysisFileSha256,
                    beforeSummarySha256: record.beforeSummarySha256, afterSummarySha256: record.afterSummarySha256,
                    previousBindings,
                    newApiRequests: 0, appliedAt: record.appliedAt },
                lastError: null, lastFailure: null, retryNotBefore: null, reviewRequired: null, updatedAt: record.appliedAt };
            for (const key of ['readerRevision', 'textMaintenanceAdoption', 'reviewReanalysisAdoption',
                'sourceResourceCorrectionAdoption', 'coreSummaryCorrectionAdoption', 'readerRefreshRequired']) delete item[key];
            value.items[record.paperId] = item;
        }
        value.status = 'running'; value.aggregate = null; value.completionReceiptSha256 = null;
        value.generation = checked.generation + 1; value.updatedAt = deps.now();
        value.stateSha256 = require('./conference-process').stateDigest(value);
        return require('./conference-process').assertState(value);
    }));
    return next;
}

// The renderer reads sealed Reader figure bytes from the current execution's
// own reader-assets directory. Carry those exact cached bytes forward and
// rebind only cachePath; article/figure/asset SHAs and every other paper field
// stay byte-identical.
function carryReaderFigureAssets({ parentDirectory, childDirectory, figures, sha256 }) {
    if (!figures.length) return;
    const parentAssets = path.join(parentDirectory, 'reader-assets');
    const childAssets = path.join(childDirectory, 'reader-assets');
    fs.mkdirSync(childAssets, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(childAssets);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) fail('子运行 reader-assets 目录不合法');
    for (const figure of figures) {
        const filename = String(figure.assetFilename || '');
        if (!/^figure-\d+-[a-f0-9]{16}\.png$/.test(filename)
            || figure.cachePath !== path.join(parentAssets, filename)) fail('原父稿 Figure 缓存路径不合法');
        const bytes = fs.readFileSync(path.join(parentAssets, filename));
        if (bytes.length !== figure.assetBytes || sha256(bytes) !== figure.assetSha256) fail('原父稿 Figure 缓存字节与记录不符');
        const targetFile = path.join(childAssets, filename);
        if (fs.existsSync(targetFile)) {
            if (!fs.readFileSync(targetFile).equals(bytes)) fail('子运行 Figure 缓存已存在且字节不同');
        } else fs.writeFileSync(targetFile, bytes, { flag: 'wx', mode: 0o600 });
        figure.cachePath = targetFile;
    }
}

function withSortedPaperLocks(ids, engine, callback) {
    return ids.reduceRight((next, id) => () => engine.withPaperAnalysisLock({ id }, next,
        { recoveryPolicy: engine.LOCAL_DEAD_PROCESS_OPERATION_LOCK_RECOVERY }), callback)();
}

module.exports = { applyAndStageBatch, storeManifest, carryReaderFigureAssets };
