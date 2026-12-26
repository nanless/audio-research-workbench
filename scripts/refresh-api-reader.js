#!/usr/bin/env node
'use strict';

const { requireExternalRuntime } = require('./env-loader.js');
if (require.main === module) {
    requireExternalRuntime('refresh-api-reader.js', { enforceWorkspaceRole: true });
}
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeStageSummary } = require('./log-setup');
const { printErrorGuidance, redactSensitive } = require('./lib/error-guidance.js');
const refreshRecoveryEntryScope = new (require('node:async_hooks').AsyncLocalStorage)();
const Config = require('./config.js');
const {
    refreshApiReaderArticleFromSource,
    hasReviewedCompletedPrimaryReaderSeed,
    hasReviewedReaderFactLocalSeed,
    refreshApiScoringAndReaderFromSource,
    refreshApiReaderAuthorsFromSource,
    refreshApiReaderFiguresFromSource,
    normalizeApiReaderFigureMarkdown,
    stableFingerprint,
    repairApiReaderArticleAndPlanBindings,
    restoreReaderSelectedTableBytes,
    rewriteApiReaderFigureNarratives,
    normalizeApiReaderTablePasteArtifacts,
    normalizeReaderProseFormatting,
    commitDeferredReaderCandidate
} = require('./deep-analyzer.js');
const {
    readJsonFileStrict,
    updateJsonFileLocked,
    isSuccessfulAnalysisRecord,
    withPaperAnalysisLock,
    hasValidIntegratedApiReaderRecords,
    getIntegratedApiReaderRecordDiagnostics,
    getAnalysisRunSummary
} = require('./analysis-engine.js');
const dailyFreshSources = require('./lib/daily-fresh-source-plan.js');
const { effectiveReaderTableRows } = require('./lib/reader-tables.js');
const {
    updateAnalysisDigestStatuses,
    inferAnalysisBatchDate,
    normalizeCompatibleBatchDate
} = require('./digest-status.js');
const dailyFactReview = require('./lib/daily-fact-review.js');
const { normalizedId, getBeijingISOString } = require('./utils.js');
const { runFailureRounds } = require('./lib/analysis-failure-rounds.js');
const { writeAnalysisBatchReport } = require('./lib/analysis-batch-report.js');

const { parseRefreshOptions, MAX_REFRESH_CONCURRENCY } = require('./lib/reader-refresh-options');
const persistenceErrors = new WeakSet();
const scoringRefresh = require('./lib/daily-scoring-refresh-checkpoint');
function persistRefresh(write) {
    try { return write(); }
    catch (error) {
        if (error && (typeof error === 'object' || typeof error === 'function')) persistenceErrors.add(error);
        throw error;
    }
}

function parseRefreshCliArgs(args) {
    const options = parseRefreshOptions(args, Config.ANALYSIS_CONFIG);
    if (options.reviewFeedbackFile) {
        let feedback;
        try {
            feedback = JSON.parse(fs.readFileSync(options.reviewFeedbackFile, 'utf8'));
        } catch (error) {
            throw new Error(`读取逐篇反馈失败：${options.reviewFeedbackFile}：${error.message}`, { cause: error });
        }
        if (!feedback || Array.isArray(feedback) || typeof feedback !== 'object') {
            throw new Error(`逐篇反馈必须是以论文 ID 为键的对象：${options.reviewFeedbackFile}`);
        }
        const rawIds = options.ids;
        const invalidIds = rawIds.filter(id => !/^\d{4}\.\d{4,5}$/.test(normalizedId(id)));
        const ids = rawIds.map(normalizedId);
        const duplicateIds = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
        const feedbackKeys = Object.keys(feedback);
        const missing = ids.filter(id => !Object.hasOwn(feedback, id));
        const extra = feedbackKeys.filter(key => !ids.includes(key));
        if (invalidIds.length || duplicateIds.length || missing.length || extra.length) {
            const details = [
                invalidIds.length ? `无效或规范化后为空的 ID ${invalidIds.join(', ')}` : '',
                duplicateIds.length ? `重复 ID ${duplicateIds.join(', ')}` : '',
                missing.length ? `缺少反馈 ${missing.join(', ')}` : '',
                extra.length ? `多出反馈 ${extra.join(', ')}` : ''
            ].filter(Boolean);
            throw new Error('逐篇反馈必须恰好覆盖全部指定论文，且 ID 唯一：'
                + `文件 ${options.reviewFeedbackFile}；${details.join('；')}。`);
        }
        for (const id of ids) {
            if (typeof feedback[id] !== 'string' || !feedback[id].trim() || feedback[id].length > 4000) {
                throw new Error(`逐篇反馈 ${id} 必须是 1–4000 字符的非空文字（来自 ${options.reviewFeedbackFile}）。`);
            }
            feedback[id] = feedback[id].trim();
        }
        options.reviewFeedbackById = feedback;
    }
    if (options.factFeedbackFiles.length > 0) {
        parseAndValidateFactFeedbackFiles(options.factFeedbackFiles, options.all ? null : options.ids, options);
    }
    return options;
}

function parseAndValidateFactFeedbackFiles(factFeedbackFiles, targetIds = null, options = {}) {
    if (factFeedbackFiles === undefined || factFeedbackFiles === null) return new Map();
    if (!Array.isArray(factFeedbackFiles)) {
        throw new Error('factFeedbackFiles 必须为非空文件路径数组。');
    }
    if (factFeedbackFiles.length === 0) return new Map();
    if (options.authorsOnly || options.figuresOnly || options.surfaceBindingsOnly
        || (options.scoringAndReader && (options.reviewFeedback || options.reviewFeedbackFile))) {
        throw new Error('--fact-feedback-file 只能用于完整Reader刷新或严格standalone评分刷新，不能与 --authors-only、--figures-only、--surface-bindings-only 或额外Reader反馈同时使用。');
    }
    const factReview = require('./lib/daily-fact-review');
    const targetSet = Array.isArray(targetIds)
        ? new Set(targetIds.map(id => normalizedId(id)).filter(Boolean))
        : null;
    const byPaperId = new Map();
    for (const file of factFeedbackFiles) {
        if (typeof file !== 'string' || !file.trim()) {
            throw new Error('factFeedbackFiles 必须为非空文件路径数组。');
        }
        const feedback = factReview.readFeedback(file);
        if (options.scoringAndReader && !factReview.strictStandaloneScoringFeedback(feedback)) {
            throw new Error(`--scoring-and-reader --fact-feedback-file ${file} 只允许严格scoring-only包：仅非空scoringFeedback/rejectedScoringClaims/sourceQuotes，其余内容、范围反馈和拒绝声明全空。`);
        }
        const paperId = normalizedId({ arxivId: feedback.paperId });
        if (!paperId) {
            throw new Error(`事实反馈文件缺少有效的论文 ID：${file}`);
        }
        if (byPaperId.has(paperId)) {
            throw new Error(`同一论文不能提供多份事实反馈文件：${paperId}（${byPaperId.get(paperId).file}；${file}）`);
        }
        if (targetSet !== null && !targetSet.has(paperId)) {
            throw new Error(`事实反馈文件指向的论文不在本次刷新目标中：${paperId}（文件 ${file}；目标 ${[...targetSet].join(', ') || '无'}）`);
        }
        byPaperId.set(paperId, { file, feedback });
    }
    return byPaperId;
}

function hasCurrentReader(paper, options) {
    return !scoringRefresh.hasCheckpoint(paper) && !scoringRefresh.hasPreservedCheckpoint(paper, options)
        && hasValidIntegratedApiReaderRecords(paper)
        && !paper?.latestAnalysisAttemptError;
}

function resolveSavedAnalysisBatchDate(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
    const explicit = normalizeCompatibleBatchDate(payload.batchDate);
    if (explicit) return explicit;
    // batchDate 变成必填之前写下的历史记录，仍带着当时不可变的运行起始时间戳。
    // 这里绝不能退回到系统时钟：持久化身份缺失时必须直接失败。
    for (const value of [
        payload.timestamp,
        payload.deepAnalysisCompletedAt,
        payload.deepAnalysisLastAttemptAt,
        payload.lastUpdated
    ]) {
        const normalized = normalizeCompatibleBatchDate(value);
        if (normalized) return normalized;
    }
    return '';
}

function resolveBatchRefreshIds(options) {
    if (!options.all) return options.ids;
    const payload = readJsonFileStrict(Config.FILES.deepAnalysisResult);
    if (Array.isArray(payload) || !Array.isArray(payload?.papers)) {
        throw new Error('按日期全量刷新时，分析结果必须是包含论文数组的对象。');
    }
    const papers = payload.papers;
    const savedBatchDate = resolveSavedAnalysisBatchDate(payload);
    if (savedBatchDate !== options.date) {
        throw new Error(`分析结果的批次日期为 ${savedBatchDate || '未知'}，不能按 ${options.date} 全量刷新。`);
    }
    const currentReaderCheck = options.isCurrentReaderFn || hasCurrentReader;
    const selectPending = () => papers.filter(paper => !currentReaderCheck(paper));
    let skippedProtected = 0;
    let pending;
    if (options.isCurrentReaderFn) {
        pending = options.surfaceBindingsOnly ? papers : selectPending();
    } else {
        const entryPlan = dailyFreshSources.requireDailyFreshSourceRecoveryPlan(payload, {
            label: '读者文章全量选择来源'
        });
        if (options.surfaceBindingsOnly) {
            pending = papers.filter(paper => {
                const blocked = getDailyOperatorOrRetainedCandidateRefreshBlockReason(paper, entryPlan, options);
                if (blocked && currentReaderCheck(paper)) {
                    skippedProtected += 1;
                    return false;
                }
                return true;
            });
        } else {
            pending = dailyFreshSources.withDailyFreshAnalysisContext(entryPlan, selectPending);
        }
    }
    console.log(
        `📋 读者文章全量刷新，批次日期为 ${options.date}`
        + ` | papers=${papers.length} | pending=${pending.length}`
        + ` | current=${papers.length - pending.length - skippedProtected}`
        + (skippedProtected > 0 ? ` | skipped_protected=${skippedProtected}` : '')
        + ` | concurrency=${options.concurrency}`
    );
    return pending.map(paper => normalizedId(paper)).filter(Boolean);
}

async function refreshApiReaders(targetIds, options = {}) {
    return require('./lib/analysis-stop-control').withAnalysisStopControl(() => refreshApiReadersInternal(targetIds, options));
}

function readRefreshEntryPlan(resultPath, targetIds = null, options = {}) {
    const factFeedbackById = parseAndValidateFactFeedbackFiles(options.factFeedbackFiles, targetIds, options);
    const payload = readJsonFileStrict(resultPath);
    const entryPlan = dailyFreshSources.requireDailyFreshSourceRecoveryPlan(payload, {
        label: '读者文章批次入口'
    });
    const rows = Array.isArray(payload) ? payload : payload?.papers;
    const boundByPaperId = new Map();
    if (factFeedbackById.size > 0) {
        const factReview = require('./lib/daily-fact-review');
        for (const [id, entry] of factFeedbackById) {
            const paper = Array.isArray(rows) ? rows.find(candidate => normalizedId(candidate) === id) : null;
            if (!paper) {
                throw new Error(`事实反馈文件指向的论文不在当前分析结果中：${id}（文件 ${entry.file}）`);
            }
            boundByPaperId.set(id, factReview.validateFeedback(entry.feedback, entryPlan, paper));
        }
    }
    if (Array.isArray(targetIds) && targetIds.length > 0) {
        assertBatchTargetsMayRefreshDailyReader(payload, entryPlan, targetIds, options, boundByPaperId);
    }
    return entryPlan;
}

function validateRefreshFinalSources(resultPath, entryPlan) {
    const payload = readJsonFileStrict(resultPath);
    dailyFreshSources.requireFinalDailyFreshSourceRecoveryPlan(payload, {
        entryPlan, label: '读者文章结束来源核验'
    });
}

async function refreshApiReadersInternal(targetIds, options = {}) {
    const entryPlan = readRefreshEntryPlan(Config.FILES.deepAnalysisResult, targetIds, options);
    return refreshRecoveryEntryScope.run(entryPlan, async () => {
        let result, failure;
        try { result = await refreshApiReadersWithEntryPlan(targetIds, options); }
        catch (error) { failure = error; }
        try { validateRefreshFinalSources(Config.FILES.deepAnalysisResult, entryPlan); }
        catch (error) {
            if (failure) throw new AggregateError([failure, error],
                `Reader 刷新失败，结束来源核验亦失败：${error.message}`, { cause: failure });
            throw error;
        }
        if (failure) throw failure;
        return result;
    });
}

async function refreshApiReadersWithEntryPlan(targetIds, options = {}) {
    const ids = [...new Set(targetIds.map(normalizedId).filter(Boolean))];
    const factFeedbackById = parseAndValidateFactFeedbackFiles(options.factFeedbackFiles, ids, options);
    const config = Config.ANALYSIS_CONFIG || {};
    const concurrency = options.concurrency ?? config.apiReaderConcurrency ?? 5;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_REFRESH_CONCURRENCY) {
        throw new RangeError(`concurrency must be an integer in 1..${MAX_REFRESH_CONCURRENCY}`);
    }
    const failures = new Map();
    const stop = require('./lib/analysis-stop-control');
    let runStopError = null, roundResult;
    const completedRounds = [];
    const runId = crypto.randomUUID();
    const report = state => writeAnalysisBatchReport({ runId, flow: 'reader-refresh',
        sourceRun: dailyFreshSources.dailyFreshSourceReference(refreshRecoveryEntryScope.getStore()),
        targetIds: ids, ...state });
    try {
        roundResult = await runFailureRounds(ids, {
            concurrency,
            maxRounds: options.maxRounds ?? config.batchMaxRounds ?? 3,
            getItemId: id => id,
            onRunStop: error => stop.requestAnalysisStop(error.code || 'reader_batch_failure'),
            manualHandoffMaxItems: config.manualHandoffMaxItems ?? 5,
            manualHandoffMinRounds: config.manualHandoffMinRounds ?? 3,
            manualHandoffNoProgressRounds: config.manualHandoffNoProgressRounds ?? 3,
            shouldStop: () => {
                if (runStopError) return runStopError;
                if (stop.isAnalysisStopRequested()) stop.assertMayStartRequest();
                return false;
            },
            runItem: async id => {
                try {
                    const itemFeedbackEntry = factFeedbackById.get(id);
                    const itemOptions = {
                        ...options,
                        ...(options.reviewFeedbackById ? { reviewFeedback: options.reviewFeedbackById[id] } : {}),
                        ...(factFeedbackById.size > 0
                            ? { factFeedbackFiles: itemFeedbackEntry ? [itemFeedbackEntry.file] : [] }
                            : {})
                    };
                    const result = await refreshApiReader(id, itemOptions);
                    failures.delete(id);
                    return { success: true, result };
                } catch (error) {
                    if (error?.code === stop.CODE && error.result) {
                        runStopError ||= error;
                        failures.delete(id);
                        return { success: true, result: error.result };
                    }
                    failures.set(id, { id, error: error.message, code: error.code || null });
                    console.error(`❌ ${id} 刷新失败: ${error.message}`);
                    // Only explicitly classified content failures may repeat. Source,
                    // storage and provider errors stop dispatch and retain their identity.
                    if (persistenceErrors.has(error) || error.scope === 'run'
                        || error.code === 'DAILY_FRESH_SOURCE_PLAN_INTEGRITY'
                        || /^(?:EIO|ENOSPC|EROFS|EACCES|EPERM|EMFILE|ENFILE|EDQUOT|EFBIG|ENOENT|ESTALE|EISDIR|ENOTDIR|ELOOP)$/.test(error.code || '')
                        || /^ERR_FS_/.test(error.code || '')) throw error;
                    return { success: false, error: error.message, code: error.code,
                        retryable: error.retryable === true, result: error.result };
                }
            },
            onRoundStart: context => {
                console.log(`📋 Reader 第 ${context.round}/${context.maxRounds} 轮 | pending=${context.inputIds.length}`);
            },
            onRoundDone: context => {
                const { outcomes, manualHandoff, ...record } = context;
                completedRounds.push(record);
                report({ roundsCompleted: context.round, rounds: completedRounds, manualHandoff });
            }
        });
    } catch (error) {
        error.failures = [...failures.values()];
        error.results = (error.outcomes || []).filter(item => item?.success === true).map(item => item.result);
        try { error.batchReportPath = report({ stopped: true, rounds: error.rounds || [],
            failedIds: [...failures.keys()], unstartedIds: error.unstartedIds || [],
            manualHandoff: error.manualHandoff || null }); }
        catch (reportError) { throw new AggregateError([error, reportError], 'Reader 刷新与诊断保存均失败', { cause: error }); }
        throw error;
    }
    const results = roundResult.outcomes.filter(item => item?.success === true).map(item => item.result);
    const batchReportPath = report({ rounds: roundResult.rounds, stopped: false,
        failedIds: roundResult.failedIds, unstartedIds: roundResult.unstartedIds,
        manualHandoff: roundResult.manualHandoff });
    if (failures.size) {
        const error = new Error(`API reader 批量刷新失败 ${failures.size}/${ids.length}: ${[...failures.keys()].join(', ')}`);
        Object.assign(error, { failures: [...failures.values()], results, rounds: roundResult.rounds,
            manualHandoff: roundResult.manualHandoff, batchReportPath });
        throw error;
    }
    return results;
}

function canRepairScoringBinding(paper) {
    const manifest = paper?.analysisManifest;
    const scoring = manifest?.stages?.scoringAudit;
    const reader = manifest?.stages?.apiReaderArticle;
    const article = String(paper?.apiReaderArticle || '');
    const articleSha256 = article
        ? crypto.createHash('sha256').update(article).digest('hex') : '';
    const reusableRevisionSeed = article.length > 0
        && paper?.apiReaderPlan && typeof paper.apiReaderPlan === 'object'
        && require('./lib/reader-record-format').isIntegratedPlan(paper.apiReaderPlan)
        && paper.apiReaderPlan.contract === manifest?.contracts?.apiReaderArticle
        && paper.apiReaderArticleSha256 === articleSha256
        && paper.apiReaderPlanSha256 === stableFingerprint(paper.apiReaderPlan);
    return typeof paper?.analysis === 'string' && paper.analysis.trim().length > 0
        && require('./lib/analysis-quality-format').manifestHeader(manifest) !== null
        && scoring?.status === 'complete'
        && require('./lib/scoring-record-format').hasScoringAuditFormat(scoring)
        && (reader?.status === 'complete'
            || (reader?.status === 'invalid_output' && reusableRevisionSeed))
        && require('./lib/reader-record-format').isStructuredContract(manifest?.contracts?.apiReaderArticle);
}

function canRepairSurfaceBinding(paper) {
    return typeof paper?.apiReaderArticle === 'string'
        && paper.apiReaderArticle.trim().length > 0
        && paper?.apiReaderPlan && typeof paper.apiReaderPlan === 'object'
        && paper?.analysisManifest?.stages?.apiReaderArticle?.status === 'complete'
        && !paper?.latestAnalysisAttemptError;
}

function hasValidActiveReaderFactScope(paper, plan, options = {}) {
    if (options.authorsOnly || options.figuresOnly || options.surfaceBindingsOnly) {
        return false;
    }
    if (paper.apiReaderFactFeedbackCorrection !== undefined
        || paper.analysisManifest?.stages?.apiReaderArticle?.factReviewClaimLocationCorrection !== undefined) {
        return false;
    }
    const requested = normalizedId(paper);
    if (!requested) return false;
    const activeFact = require('./lib/daily-fact-review').current(requested);
    if (!activeFact || activeFact.scoringOnly || activeFact.coreOnly) {
        if (!(options.scoringAndReader && activeFact?.standaloneScoringOnly === true
            && activeFact.scoringOnly === true)) return false;
    }
    if (options.scoringAndReader && activeFact?.standaloneScoringOnly === true) {
        const pendingProof = paper.analysisFactReviewObligation;
        // 首次独立评分反馈在预锁检查时尚未持久化 obligation；
        // 只对已由 withStandaloneScoringFactReview 建立、严格 scoring-only 的
        // 新包放行这一次无旧 proof 的预检。锁内保存时仍须登记并逐字核对 proof。
        if (options.preLockReadOnly === true && pendingProof === undefined
            && require('./lib/daily-fact-review').strictStandaloneScoringFeedback(activeFact.feedback)) return true;
        return Boolean(pendingProof
            && require('./lib/daily-fresh-source-plan').stableHash(pendingProof) === dailyFreshSources.stableHash(activeFact.proof)
            && activeFact.scoringOnly === true && activeFact.standaloneScoringOnly === true);
    }
    if (!activeFact || activeFact.scoringOnly || activeFact.coreOnly) {
        return false;
    }
    const activeProof = activeFact.readerBound?.proof || activeFact.proof;
    if (Object.hasOwn(paper, 'analysisFactReviewObligation')
        && JSON.stringify(activeProof) !== JSON.stringify(paper.analysisFactReviewObligation)) {
        return false;
    }
    const existingStageFactReview = paper.analysisManifest?.stages?.apiReaderArticle?.factReview;
    if (existingStageFactReview !== undefined && !activeFact.readerOnly
        && JSON.stringify(activeProof) !== JSON.stringify(existingStageFactReview)) {
        return false;
    }
    return Boolean(activeFact.readerOnly
        || options.readerFactLocalRevision === true
        || canRepairCompletedPrimaryReader(paper, plan, options));
}

function getDailyOperatorOrRetainedCandidateRefreshBlockReason(paper, plan, options = {}) {
    if (!paper || typeof paper !== 'object'
        || !plan || typeof plan.runId !== 'string' || !plan.runId
        || typeof plan.readerAttemptsDir !== 'string' || !plan.readerAttemptsDir) {
        return null;
    }
    const requested = normalizedId(paper);
    if (!requested) return null;
    const stage = paper.analysisManifest?.stages?.apiReaderArticle;
    const hasSignedOperatorHistory = stage?.legacyBatchRoot !== undefined
        || Array.isArray(stage?.operatorHistory)
        || stage?.contentMode === 'reader-source-operator-revision';
    const hasStageOperatorMarker = hasSignedOperatorHistory
        || stage?.executionKind === 'operator'
        || stage?.model === 'operator-local'
        || stage?.protocol === 'local_operator'
        || stage?.ordinalPatchHistory?.reason === 'operator-correction-supersedes-ordinal-completion'
        || (stage?.operatorProvenance !== undefined
            && (stage.operatorProvenance?.executionKind === 'operator'
                || require('./lib/daily-reader-operator-correction').hasOperatorProofMarker(stage.operatorProvenance)));
    const hasOrdinalStageMarker = paper.analysisManifest?.contracts?.readerTargetOrdinalPatch !== undefined
        || stage?.ordinalPatchContract !== undefined
        || stage?.ordinalPatchSchemaFingerprint !== undefined
        || stage?.ordinalPatchCompilations !== undefined
        || stage?.ordinalCompletionProof !== undefined;
    const hasBoundReaderFactReview = Object.hasOwn(paper, 'analysisFactReviewObligation')
        || paper.apiReaderFactFeedbackCorrection !== undefined
        || stage?.factReviewClaimLocationCorrection !== undefined
        || (!options.authorsOnly && stage?.factReview !== undefined);

    let hasPaidFingerprint = false;
    let hasOrdinaryOrdinalCompletion = false;
    let hasRetainedOrdinal = false;
    if (fs.existsSync(plan.readerAttemptsDir)) {
        const completionsDir = path.join(plan.readerAttemptsDir, 'ordinal-completions');
        hasOrdinaryOrdinalCompletion = fs.existsSync(completionsDir)
            && fs.readdirSync(completionsDir).some(name =>
                name.startsWith(`${requested}-`) && /^\d{4}\.\d{4,5}-\d{8}\.json$/.test(name));
        if (!hasStageOperatorMarker) {
            const operator = require('./lib/daily-reader-operator-correction');
            hasPaidFingerprint = operator.hasPaidFingerprintCompletion(paper, plan.readerAttemptsDir);
            if (!hasPaidFingerprint && !hasOrdinaryOrdinalCompletion && !options.authorsOnly) {
                hasRetainedOrdinal = operator.hasRetainedOrdinalCandidate(paper, plan.readerAttemptsDir);
            }
        }
    }

    const hasUnsupersededOrdinalCompletion = !hasStageOperatorMarker && !hasPaidFingerprint
        && (hasOrdinalStageMarker || hasOrdinaryOrdinalCompletion)
        && paper.readerRevisionHistory === undefined;

    const hasCompleteOrdinalProofForAuthorsOnly = hasUnsupersededOrdinalCompletion
        && Boolean(stage?.ordinalCompletionProof?.path && stage?.ordinalCompletionProof?.sha256);

    if (options.authorsOnly
        && !hasSignedOperatorHistory
        && !hasPaidFingerprint
        && (!hasUnsupersededOrdinalCompletion || hasCompleteOrdinalProofForAuthorsOnly)
        && !hasBoundReaderFactReview) {
        return null;
    }

    if (!hasStageOperatorMarker
        && !hasPaidFingerprint
        && !hasUnsupersededOrdinalCompletion
        && !hasRetainedOrdinal
        && !hasBoundReaderFactReview) {
        return null;
    }

    if (!hasStageOperatorMarker && !hasPaidFingerprint
        && hasValidActiveReaderFactScope(paper, plan, options)) {
        return null;
    }

    if (hasStageOperatorMarker || hasPaidFingerprint) {
        return '已有人工作业完成的 Reader 记录（executionKind=operator / operatorProvenance）';
    }
    if (hasUnsupersededOrdinalCompletion) {
        return '已有未接替的日更序号补丁完成证明（ordinalCompletionProof / ordinal-completions）';
    }
    if (hasRetainedOrdinal) {
        return '存在保留的日更序号补丁候选（retained ordinal candidate）';
    }
    return '已绑定受控事实审查记录（factReview / analysisFactReviewObligation）且缺少匹配的活动事实审查作用域';
}

const CONTROLLED_READER_RECOVERY_HINT =
    '请改用受控恢复入口：先用 npm run fact-feedback:new 生成受控事实反馈文件，再运行 '
    + 'npm run batch -- --fact-feedback-file <FILE> --reader-fact-local'
    + '（或整篇受控恢复 npm run batch -- --fact-feedback-file <FILE>；'
    + '或 npm run batch -- --reader-signed-corrections <manifest> --fact-feedback-file <FILE> / '
    + 'npm run batch -- --reader-operator-corrections <manifest>）。';

function formatControlledReaderRecoveryHint(options = {}) {
    const feedbackFile = Array.isArray(options?.factFeedbackFiles) && options.factFeedbackFiles.length === 1
        && typeof options.factFeedbackFiles[0] === 'string' && options.factFeedbackFiles[0].trim()
        ? options.factFeedbackFiles[0].trim()
        : '<FILE>';
    return CONTROLLED_READER_RECOVERY_HINT.replace(/<FILE>/g, feedbackFile);
}

function assertMayRefreshDailyReaderRecord(paper, plan, options = {}) {
    const reason = getDailyOperatorOrRetainedCandidateRefreshBlockReason(paper, plan, options);
    if (!reason) return;
    const requested = normalizedId(paper) || '未知论文';
    const error = new Error(
        `${requested} ${reason}，不能直接使用 api:reader:refresh（refresh-api-reader.js）覆盖，`
        + `否则会丢失事实审查证明与过期快照并导致 validate:data 失败。${formatControlledReaderRecoveryHint(options)}`
    );
    error.code = 'DAILY_OPERATOR_READER_REFRESH_FORBIDDEN';
    error.retryable = false;
    throw error;
}

function assertBatchTargetsMayRefreshDailyReader(payload, entryPlan, targetIds, options = {}, boundByPaperId = null) {
    if (!Array.isArray(targetIds) || !targetIds.length) return;
    const rows = Array.isArray(payload) ? payload : payload?.papers;
    if (!Array.isArray(rows)) return;
    const blocked = [];
    const factReview = boundByPaperId && boundByPaperId.size > 0 ? require('./lib/daily-fact-review') : null;
    for (const rawId of targetIds) {
        const id = normalizedId(rawId);
        if (!id) continue;
        const paper = rows.find(candidate => normalizedId(candidate) === id);
        if (!paper) continue;
        const itemOptions = options.reviewFeedbackById
            ? { ...options, reviewFeedback: options.reviewFeedbackById[id] } : options;
        // 预锁作用域只在回调内有效；把标志传给回调，仅放行首次尚无
        // obligation 的严格独立评分包，锁内登记时仍须逐字核对 proof。
        const preLockItemOptions = options.scoringAndReader
            ? { ...itemOptions, preLockReadOnly: true } : itemOptions;
        const bound = boundByPaperId?.get(id) || null;
        const check = () => getDailyOperatorOrRetainedCandidateRefreshBlockReason(paper, entryPlan, preLockItemOptions);
        const reason = bound && factReview
            ? (options.scoringAndReader
                ? factReview.withStandaloneScoringFactReview(bound, paper, check, { preLockReadOnly: true })
                : factReview.withFactReview(bound, check))
            : check();
        if (reason) blocked.push({ id, reason });
    }
    if (!blocked.length) return;
    const summary = blocked.map(item => `${item.id}（${item.reason}）`).join('；');
    const error = new Error(
        `批量刷新包含不能直接通过 api:reader:refresh 覆盖的日更论文：${summary}。`
        + `直接刷新会丢失事实审查证明与过期快照并导致 validate:data 失败；本次未发起任何模型请求。${formatControlledReaderRecoveryHint(options)}`
    );
    error.code = 'DAILY_OPERATOR_READER_REFRESH_FORBIDDEN';
    error.retryable = false;
    error.blockedIds = blocked.map(item => item.id);
    throw error;
}

function hasInjectedRefreshOperation(options = {}) {
    const ops = options?.operations;
    if (!ops || typeof ops !== 'object') return false;
    if (options.surfaceBindingsOnly) return false;
    if (options.authorsOnly) return typeof ops.authors === 'function';
    if (options.figuresOnly) return typeof ops.figures === 'function';
    if (options.scoringAndReader) return typeof ops.scoringAndReader === 'function' || typeof ops.article === 'function';
    return typeof ops.article === 'function';
}

function assertRefreshedReaderRecordValidBeforeSave(previous, refreshed, _plan, options = {}) {
    const customOperation = hasInjectedRefreshOperation(options);
    if (typeof hasValidIntegratedApiReaderRecords === 'function') {
        const enforceReader = !customOperation || hasValidIntegratedApiReaderRecords(previous);
        if (enforceReader && !hasValidIntegratedApiReaderRecords(refreshed)) {
            const diagnostics = typeof getIntegratedApiReaderRecordDiagnostics === 'function'
                ? getIntegratedApiReaderRecordDiagnostics(refreshed)
                : [];
            const detail = diagnostics.map(item => item?.message).filter(Boolean).join('；')
                || 'Reader 的协议、正文、计划、作者、资源或阶段证明未通过冷核';
            const requested = normalizedId(refreshed) || normalizedId(previous) || '未知论文';
            const error = new Error(
                `${requested} 刷新后的 Reader 记录未通过完整集成资格冷核（${detail}），已拒绝覆盖正式分析文件 deep-analysis-result.json。`
                + CONTROLLED_READER_RECOVERY_HINT
            );
            error.code = 'REFRESHED_API_READER_RECORD_INVALID';
            error.retryable = false;
            throw error;
        }
    }
    if (typeof isSuccessfulAnalysisRecord === 'function'
        && !refreshed?.latestAnalysisAttemptError
        && (!customOperation || isSuccessfulAnalysisRecord(previous))
        && !isSuccessfulAnalysisRecord(refreshed)) {
        const requested = normalizedId(refreshed) || normalizedId(previous) || '未知论文';
        const error = new Error(
            `${requested} 刷新后的整篇记录未通过正式成功资格冷核（isSuccessfulAnalysisRecord），已拒绝覆盖正式分析文件 deep-analysis-result.json。`
            + CONTROLLED_READER_RECOVERY_HINT
        );
        error.code = 'REFRESHED_API_READER_RECORD_INVALID';
        error.retryable = false;
        throw error;
    }
}

function canRepairCompletedPrimaryReader(paper, plan, options = {}) {
    if (options.scoringAndReader || options.surfaceBindingsOnly
        || options.authorsOnly || options.figuresOnly || !String(options.reviewFeedback || '').trim()) return false;
    const facts = require('./lib/daily-fact-review');
    const active = facts.current(normalizedId(paper));
    if (!active || active.scoringOnly) return false;
    if (options.readerFactLocalRevision === true) {
        const bound = facts.validateFeedback(active.feedback, plan, paper);
        const source = dailyFreshSources.readDailyFreshSource(plan, paper);
        return dailyFreshSources.withDailyFreshAnalysisContext(plan, () => facts.withFactReview(bound, () =>
            hasReviewedReaderFactLocalSeed(paper, source.text, options.reviewFeedback)));
    }
    if (!active.feedback.primaryFeedback?.trim()) return false;
    const bound = facts.validateFeedback(active.feedback, plan, paper);
    const source = dailyFreshSources.readDailyFreshSource(plan, paper);
    return dailyFreshSources.withDailyFreshAnalysisContext(plan, () => facts.withFactReview(bound, () =>
        hasReviewedCompletedPrimaryReaderSeed(paper, source.text, options.reviewFeedback)));
}

async function refreshApiReader(targetId, options = {}) {
    if (options.naturalResourceProse !== undefined && typeof options.naturalResourceProse !== 'boolean') {
        throw new Error('naturalResourceProse 必须为布尔值');
    }
    if (options.rebindReaderResourcesIdentitySha256 !== undefined) {
        if (typeof options.rebindReaderResourcesIdentitySha256 !== 'string'
            || !/^[a-f0-9]{64}$/.test(options.rebindReaderResourcesIdentitySha256)) {
            throw new Error('rebindReaderResourcesIdentitySha256 须为 64 位小写 SHA256');
        }
        if (options.authorsOnly || options.figuresOnly || options.surfaceBindingsOnly
            || options.scoringAndReader || options.readerFactLocalRevision === true
            || options.naturalResourceProse === true || options.reviewFeedback
            || options.reviewFeedbackFile || (options.factFeedbackFiles && options.factFeedbackFiles.length)
            || options.operations) {
            throw new Error('Reader资源身份重绑不能混用其他刷新模式、反馈或注入操作');
        }
    }
    if (options.readerFactLocalRevision === true && (options.scoringAndReader
        || options.authorsOnly || options.figuresOnly || options.surfaceBindingsOnly)) {
        throw new Error('事实局部修订只能刷新Reader正文');
    }
    return require('./lib/analysis-stop-control').withAnalysisStopControl(async () => {
        const result = await refreshApiReaderInternal(targetId, options);
        try { require('./lib/analysis-stop-control').assertMayStartRequest(); }
        catch (error) { error.result = result; throw error; }
        return result;
    });
}

function finishReviewedPrimaryReaderRefresh(previous, refreshed, plan, options = {}) {
    if (!canRepairCompletedPrimaryReader(previous, plan, options)) {
        throw new Error('已完成主文的 Reader 成功收尾缺少原授权');
    }
    const facts = require('./lib/daily-fact-review');
    const engine = require('./analysis-engine');
    const sameMainStages = value => Object.fromEntries(Object.entries(value.analysisManifest.stages)
        .filter(([key]) => key !== 'apiReaderArticle'));
    const protectedKeys = ['parsed', 'analysisCheckpoint', 'analysisStageCheckpoints',
        'freshRewriteProvenance', 'sourceSha256', 'usedTextSha256', 'scoringRubricVersion',
        'analysisSource', 'sourceId', 'sourceTextChars', 'digestStatus', 'error'];
    for (const key of protectedKeys) {
        if (Object.hasOwn(previous, key) !== Object.hasOwn(refreshed, key)
            || JSON.stringify(previous[key]) !== JSON.stringify(refreshed[key])) {
            throw new Error(`Reader 成功收尾改变了受保护字段 ${key}`);
        }
    }
    const failureKeys = ['latestAnalysisAttemptError', 'latestAnalysisAttemptAt',
        'latestAnalysisAttemptErrorCode', 'latestAnalysisAttemptRetryable'];
    for (const key of failureKeys) {
        if (Object.hasOwn(previous, key) !== Object.hasOwn(refreshed, key)
            || JSON.stringify(previous[key]) !== JSON.stringify(refreshed[key])) {
            throw new Error('Reader 成功收尾的原失败身份不同');
        }
    }
    if (normalizedId(previous) !== normalizedId(refreshed)
        || JSON.stringify(previous.analysisManifest.sourceAcquisition)
            !== JSON.stringify(refreshed.analysisManifest.sourceAcquisition)) {
        throw new Error('Reader 成功收尾改变了论文或来源身份');
    }
    if (refreshed.analysis !== previous.analysis
        || JSON.stringify(sameMainStages(refreshed)) !== JSON.stringify(sameMainStages(previous))
        || refreshed.latestAnalysisAttemptError !== previous.latestAnalysisAttemptError) {
        throw new Error('Reader 成功收尾改变了主文、其他阶段或原失败身份');
    }
    facts.validateRepairedClaims('apiReaderArticle', refreshed.apiReaderArticle, normalizedId(refreshed));
    const reason = engine.getIncompleteAnalysisContentReason(refreshed);
    if (reason) throw new Error(`Reader 成功收尾仍有未完成内容：${reason}`);
    const stage = refreshed.analysisManifest.stages.apiReaderArticle;
    const requestedFeedbackSha = require('node:crypto').createHash('sha256')
        .update(String(options.reviewFeedback || '').trim()).digest('hex');
    if (stage.reviewFeedbackSha256 !== requestedFeedbackSha
        || options.readerFactLocalRevision === true && !stage.factReview
        || stage.factReview && JSON.stringify(stage.factReview)
            !== JSON.stringify(facts.current(normalizedId(previous)).proof)) {
        throw new Error('新 Reader 的反馈身份与本次授权不同');
    }
    const completedAt = Date.parse(stage.refreshedAt);
    const hadFailure = Boolean(previous.latestAnalysisAttemptError || previous.error
        || previous.digestStatus?.latestAttemptStatus === 'analysis_failed');
    const previousReader = previous.analysisManifest?.stages?.apiReaderArticle;
    const oldCompletionKey = Object.hasOwn(previousReader || {}, 'refreshedAt')
        ? 'refreshedAt' : Object.hasOwn(previousReader || {}, 'updatedAt') ? 'updatedAt' : null;
    const previousCompletedAt = oldCompletionKey ? previousReader[oldCompletionKey] : undefined;
    // 正常成功稿没有失败时间；不能把不存在的失败转成 NaN 后拒绝已付费修订。
    // 有失败仍严格核原失败时间，存在旧 Reader 完成时间时也必须晚于它。
    if (!Number.isFinite(completedAt)
        || (hadFailure || options.readerFactLocalRevision !== true)
            && (!Number.isFinite(Date.parse(previous.latestAnalysisAttemptAt))
                || !(completedAt > Date.parse(previous.latestAnalysisAttemptAt)))
        || oldCompletionKey !== null
            && (!Number.isFinite(Date.parse(previousCompletedAt))
                || !(completedAt > Date.parse(previousCompletedAt)))) {
        throw new Error('Reader 成功收尾没有晚于原失败或旧 Reader 的有效完成记录');
    }
    const result = structuredClone(refreshed);
    const failure = Object.fromEntries(Object.entries(previous).filter(([key]) =>
        key.startsWith('latestAnalysisAttempt') || key === 'error' || key === 'digestStatus'));
    result.readerCompletedPrimaryRecoveryHistory = [...(previous.readerCompletedPrimaryRecoveryHistory || []), {
        contract: 'reviewed-completed-primary-reader-finish-v1', failure,
        ...(options.readerFactLocalRevision === true ? { mode: 'signed-reader-fact-local-repair-v1' } : {}),
        feedbackSha256: facts.current(normalizedId(previous)).proof.feedbackSha256,
        originalFactReview: structuredClone(facts.current(normalizedId(previous)).proof),
        readerExecution: { fingerprint: stage.fingerprint, attempts: stage.attempts,
            fullAttempts: stage.fullAttempts, transportFailures: stage.transportFailures },
        note: options.readerFactLocalRevision === true
            ? '正常Reader事实修复完成转换；保留原主文和评分证明，新Reader使用本次真实反馈与执行记录。'
            : '正常完成状态转换记录；沿用原事实审查与已付费Reader执行，不是新模型审查证明。',
        readerArticleSha256: stage.articleSha256, completedAt: stage.refreshedAt
    }];
    for (const key of failureKeys) delete result[key];
    if (result.error === previous.latestAnalysisAttemptError) result.error = null;
    if (result.digestStatus?.latestAttemptStatus === 'analysis_failed') {
        result.digestStatus = { ...result.digestStatus, latestAttemptStatus: 'analyzed', error: null };
    }
    if (!engine.isSuccessfulAnalysisRecord(result)) throw new Error('Reader 收尾后仍不满足完整成功资格');
    require('./lib/reader-candidate-transactions').transferDeferredReaderCandidate(refreshed, result);
    return result;
}

// 在同步读取范围内核验整批，只让当前论文和来源计划进入异步刷新。
// 其他论文的正文不应随模型请求一起留在内存中。
function readRefreshTargetAndPlan(resultPath, requested, entryPlan = null) {
    const payload = readJsonFileStrict(resultPath);
    const papers = Array.isArray(payload) ? payload : payload.papers;
    const paper = papers.find(paper => normalizedId(paper) === requested);
    const plan = entryPlan
        ? dailyFreshSources.requireLockedDailyFreshSourceRecoveryPlan(payload, {
            entryPlan, paper, label: '读者文章当前论文'
        })
        : dailyFreshSources.requireDailyFreshSourceRecoveryPlan(payload, {
            papers, label: 'API Reader recovery'
        });
    return { paper, plan };
}

async function refreshApiReaderInternal(targetId, options = {}) {
    const requested = normalizedId(targetId);
    if (!requested) throw new Error('用法: node scripts/refresh-api-reader.js <arxiv-id>');
    const factFeedbackById = parseAndValidateFactFeedbackFiles(options.factFeedbackFiles, [requested], options);
    const factEntry = factFeedbackById.get(requested) || null;
    const resultPath = Config.FILES.deepAnalysisResult;
    const { paper: existing, plan: initialDailySourcePlan } =
        readRefreshTargetAndPlan(resultPath, requested, refreshRecoveryEntryScope.getStore());
    const runPreLockChecks = () => {
        if (!options.scoringAndReader && (scoringRefresh.hasCheckpoint(existing) || scoringRefresh.hasPreservedCheckpoint(existing)))
            scoringRefresh.assertNoPending(existing);
        if (options.rebindReaderResourcesIdentitySha256 !== undefined) {
            if (!existing || !isSuccessfulAnalysisRecord(existing)
                || Object.hasOwn(existing, 'analysisFactReviewObligation') || existing.latestAnalysisAttemptError) {
                throw new Error(`${requested} 不是完整成功且无待办的记录，不能重绑 Reader 资源身份。`);
            }
            return;
        }
        if (existing) assertMayRefreshDailyReaderRecord(existing, initialDailySourcePlan,
            factEntry && options.scoringAndReader ? { ...options, preLockReadOnly: true } : options);
        if (!existing || (!isSuccessfulAnalysisRecord(existing)
            && !(options.scoringAndReader && (canRepairScoringBinding(existing) || scoringRefresh.hasCheckpoint(existing)
                || scoringRefresh.hasPreservedCheckpoint(existing)))
            && !(options.surfaceBindingsOnly && canRepairSurfaceBinding(existing))
            && !canRepairCompletedPrimaryReader(existing, initialDailySourcePlan, options))) {
            throw new Error(`${requested} 的已有分析记录不满足所选刷新模式的条件，不能开始刷新。`);
        }
    };
    if (factEntry) {
        if (!existing) {
            throw new Error(`${requested} 的已有分析记录不满足所选刷新模式的条件，不能开始刷新。`);
        }
        const factReview = require('./lib/daily-fact-review');
        const initialBound = factReview.validateFeedback(factEntry.feedback, initialDailySourcePlan, existing);
        if (options.scoringAndReader) {
            factReview.withStandaloneScoringFactReview(initialBound, existing, runPreLockChecks,
                { preLockReadOnly: true });
        } else {
            factReview.withFactReview(initialBound, runPreLockChecks);
        }
    } else {
        runPreLockChecks();
    }

    let result, failure;
    try {
        result = await withPaperAnalysisLock(existing, async () => {
        const { paper: storedAnalysisRecord, plan: lockedDailySourcePlan } =
            readRefreshTargetAndPlan(resultPath, requested, refreshRecoveryEntryScope.getStore() || initialDailySourcePlan);
        // pendingFactFeedback.register attaches the new obligation to this
        // in-memory object before saving; compare saves with the canonical
        // record bytes actually read under the lock, not that pending wiring.
        const canonicalIdentityAtLock = stableFingerprint(storedAnalysisRecord);
        const runLockedRefresh = async () => {
        if (!options.scoringAndReader && (scoringRefresh.hasCheckpoint(storedAnalysisRecord) || scoringRefresh.hasPreservedCheckpoint(storedAnalysisRecord)))
            scoringRefresh.assertNoPending(storedAnalysisRecord);
        if (options.rebindReaderResourcesIdentitySha256 !== undefined) {
            if (!storedAnalysisRecord || !isSuccessfulAnalysisRecord(storedAnalysisRecord)
                || Object.hasOwn(storedAnalysisRecord, 'analysisFactReviewObligation') || storedAnalysisRecord.latestAnalysisAttemptError) {
                throw new Error(`取得分析锁后，${requested} 不是完整成功且无待办的记录，不能重绑 Reader 资源身份。`);
            }
        } else {
            if (storedAnalysisRecord) assertMayRefreshDailyReaderRecord(storedAnalysisRecord, lockedDailySourcePlan, options);
            if (!storedAnalysisRecord || (!isSuccessfulAnalysisRecord(storedAnalysisRecord)
                && !(options.scoringAndReader && (canRepairScoringBinding(storedAnalysisRecord) || scoringRefresh.hasCheckpoint(storedAnalysisRecord)
                    || scoringRefresh.hasPreservedCheckpoint(storedAnalysisRecord)))
                && !(options.surfaceBindingsOnly && canRepairSurfaceBinding(storedAnalysisRecord))
                && !canRepairCompletedPrimaryReader(storedAnalysisRecord, lockedDailySourcePlan, options))) {
                throw new Error(`取得分析锁后，${requested} 的记录已不存在，或不再满足所选刷新模式的条件。`);
            }
        }
        if (!dailyFreshSources.isPaperBoundToPlan(storedAnalysisRecord, lockedDailySourcePlan)) {
            throw new Error(`${requested} 的分析结果与当前封存的日更来源不一致；请使用 npm run reanalyze 根据已封存来源重新分析。`);
        }
        let inputIdentity = canonicalIdentityAtLock;
        const scoringParent = structuredClone(storedAnalysisRecord);
        const saveCanonical = refreshed => {
            const saved = persistRefresh(() => updateJsonFileLocked(resultPath, payload => {
            const rows = Array.isArray(payload) ? payload : payload.papers;
            if (!Array.isArray(rows)) throw new Error('分析结果中的论文列表 papers 不是数组。');
            const matches = rows.map((paper, index) => normalizedId(paper) === requested ? index : -1)
                .filter(index => index >= 0);
            if (matches.length !== 1) throw new Error(`保存 ${requested} 时论文身份不唯一（匹配 ${matches.length} 条记录）。`);
            if (stableFingerprint(rows[matches[0]]) !== inputIdentity)
                throw new Error(`${requested} canonical_changed_during_refresh：正式分析结果在刷新期间被其他进程改写，本次结果未覆盖保存；请核对并发进程后重试。`);
            dailyFreshSources.requireLockedDailyFreshSourceRecoveryPlan(payload, {
                entryPlan: refreshRecoveryEntryScope.getStore() || initialDailySourcePlan,
                paper: rows[matches[0]], label: '保存日更Reader刷新' });
            if (normalizedId(refreshed) !== requested) throw new Error('刷新结果论文身份不同。');
            require('./lib/reader-paid-resolved-render').assertPaidResolvedRenderSnapshot();
            const updated = [...rows]; updated[matches[0]] = refreshed;
            if (Array.isArray(payload)) return updated;
            // 当前论文保存时仍处于它的事实反馈作用域；对其他论文验成功
            // 时须清空该作用域，否则会把同批已完成稿误记为失败。
            const summary = dailyFactReview.withoutActiveFactReview(() => getAnalysisRunSummary(updated));
            const next = { ...payload, papers: updated, status: summary.status,
                stats: { ...(payload.stats || {}), analysisStatus: summary.status,
                    remainingFailed: summary.remaining, analyzedSuccess: summary.success, analyzedFailed: summary.remaining },
                lastUpdated: getBeijingISOString() };
            if (summary.status === 'complete') next.deepAnalysisCompletedAt = next.lastUpdated;
            else delete next.deepAnalysisCompletedAt;
            return next;
            }));
            inputIdentity = stableFingerprint(refreshed);
            return saved;
        };
        const completedPrimaryRecoveryInput = canRepairCompletedPrimaryReader(
            storedAnalysisRecord, lockedDailySourcePlan, options) ? structuredClone(storedAnalysisRecord) : null;
        const refreshLabel = options.authorsOnly
            ? '作者与机构信息'
            : options.figuresOnly
                ? '论文图片'
            : options.surfaceBindingsOnly
                ? '文章内容与计划记录的对应关系'
            : options.scoringAndReader
                ? '评分重新审查与读者文章'
                : '读者文章';
        console.log(`📄 只刷新${refreshLabel}: ${storedAnalysisRecord.title || requested}`);
        const refreshOperations = options.operations || {};
        const refreshScoringFromDailySource = async sourceDetails => {
            if (!scoringRefresh.hasCheckpoint(storedAnalysisRecord)) {
                const preserved = scoringRefresh.readPreservedCheckpoint(storedAnalysisRecord,
                    lockedDailySourcePlan, sourceDetails, options.reviewFeedback);
                if (preserved) {
                    saveCanonical(preserved);
                    for (const key of Object.keys(storedAnalysisRecord)) delete storedAnalysisRecord[key];
                    Object.assign(storedAnalysisRecord, preserved);
                }
            }
            const pending = scoringRefresh.readCheckpoint(storedAnalysisRecord,
                lockedDailySourcePlan, sourceDetails, options.reviewFeedback);
            let checkpointSaved = !!pending;
            try {
                const refreshed = pending
                    ? scoringRefresh.hasCompletedReader(storedAnalysisRecord, pending) ? storedAnalysisRecord
                        : await (refreshOperations.article || refreshApiReaderArticleFromSource)(storedAnalysisRecord, sourceDetails, {
                            reviewFeedback: options.reviewFeedback, revisionSeed: pending.readerRevisionSeed,
                            readerResources: storedAnalysisRecord.apiReaderResources, resumeSavedSourceReader: true })
                    : await (refreshOperations.scoringAndReader || refreshApiScoringAndReaderFromSource)(
                        storedAnalysisRecord, sourceDetails, { reviewFeedback: options.reviewFeedback,
                            onScoringComplete: async (scored, metadata) => {
                                try {
                                    scoringRefresh.prepareCheckpoint(scored, scoringParent, lockedDailySourcePlan,
                                        sourceDetails, options.reviewFeedback, metadata);
                                    saveCanonical(scored);
                                }
                                catch (error) {
                                    error.scope = 'run'; error.retryable = false;
                                    scoringRefresh.preserveReturnedScoring(scored, scoringParent, error);
                                    throw error;
                                }
                                checkpointSaved = true;
                            } });
                return scoringRefresh.hasCheckpoint(refreshed)
                    ? scoringRefresh.finishCheckpoint(refreshed, lockedDailySourcePlan, sourceDetails, options.reviewFeedback)
                    : refreshed;
            } catch (error) {
                if (checkpointSaved && !persistenceErrors.has(error)) {
                    scoringRefresh.recordFailure(storedAnalysisRecord, lockedDailySourcePlan,
                        sourceDetails, options.reviewFeedback, error);
                    saveCanonical(storedAnalysisRecord);
                }
                throw error;
            }
        };
        const refreshFromDailySource = async sourceDetails => options.rebindReaderResourcesIdentitySha256 !== undefined
            ? require('./lib/analysis-stop-control').withModelRequestsForbidden(() =>
                require('./lib/reader-resource-sync').rebindReaderResourcesFromVerifiedBundle(
                    storedAnalysisRecord, sourceDetails, options.rebindReaderResourcesIdentitySha256))
            : options.authorsOnly
            ? (refreshOperations.authors || refreshApiReaderAuthorsFromSource)(storedAnalysisRecord, sourceDetails)
            : options.figuresOnly
                ? await (refreshOperations.figures || refreshApiReaderFiguresFromSource)(storedAnalysisRecord, sourceDetails)
                : options.scoringAndReader
                    ? await refreshScoringFromDailySource(sourceDetails)
                    : await (refreshOperations.article || refreshApiReaderArticleFromSource)(storedAnalysisRecord, sourceDetails, {
                        reviewFeedback: options.reviewFeedback,
                        readerFactLocalRevision: options.readerFactLocalRevision === true,
                        signedRevisionMinimalDisplay: options.signedRevisionMinimalDisplay,
                        naturalResourceProse: options.naturalResourceProse === true
                    });
        const repairSurfaceBindings = sourceDetails => {
                const repaired = JSON.parse(JSON.stringify(storedAnalysisRecord));
                repaired.apiReaderArticle = normalizeApiReaderFigureMarkdown(
                    repaired.apiReaderArticle,
                    repaired.apiReaderFigures
                );
                repaired.apiReaderArticle = rewriteApiReaderFigureNarratives(
                    repaired.apiReaderArticle, repaired.apiReaderFigures
                );
                repaired.apiReaderArticle = normalizeApiReaderTablePasteArtifacts(
                    repaired.apiReaderArticle
                );
                repaired.apiReaderArticle = repaired.apiReaderArticle.replace(
                    /采样率\s*1\s*般\s*16\s*千赫/g, match => normalizeReaderProseFormatting(match)
                );
                for (const binding of repaired.apiReaderPlan?.tableBindings || []) {
                    if (binding.sourceType !== 'artifact_table') continue;
                    const table = sourceDetails.structuredArtifacts?.tables?.find(item => (
                        item.ordinal === binding.sourceTableOrdinal
                        && item.sourceDomSha256 === binding.sourceTableDomSha256
                    ));
                    if (!table || effectiveReaderTableRows(table).inferenceContract
                        !== 'full-width-protocol-divider-header-v1') continue;
                    const headers = binding.cellBindings.filter(cell => cell.renderedRow === 0);
                    if (!headers.length || !headers.every(cell => (
                        table.headerRows.includes(cell.sourceRow)
                        && cell.sourceDomSha256 === headers[0].sourceDomSha256
                    ))) continue;
                    binding.cellBindings = binding.cellBindings.map(cell => {
                        if (cell.renderedRow !== 0) return cell;
                        const original = table.cells.find(candidate => candidate.row === 0
                            && candidate.column === cell.sourceColumn);
                        if (!original || table.matrix[0][cell.sourceColumn] !== original.text) {
                            throw new Error('读者文章的原表列标题缺少对应单元格，或与原表文本不一致。');
                        }
                        return { ...cell, sourceRow: 0, sourceText: original.text,
                            renderedText: original.text, sourceDomSha256: original.sourceDomSha256 };
                    });
                }
                repaired.apiReaderArticle = restoreReaderSelectedTableBytes(
                    repaired.apiReaderArticle,
                    repaired.apiReaderPlan?.tableBindings,
                    sourceDetails.structuredArtifacts
                );
                repaired.apiReaderArticleSha256 = crypto.createHash('sha256')
                    .update(repaired.apiReaderArticle).digest('hex');
                repairApiReaderArticleAndPlanBindings(repaired, repaired.analysisManifest);
                if (repaired.analysisManifest.stages.apiReaderArticle.articleSha256
                    !== repaired.apiReaderArticleSha256
                    || repaired.analysisManifest.stages.apiReaderArticle.sourceBindingsSha256
                        !== repaired.apiReaderPlan.sourceBindingsSha256) {
                    throw new Error(`${requested} 的文章内容调整后，正文或来源对应记录的 SHA 不一致。`);
                }
                const actualHeadings = [...repaired.apiReaderArticle.matchAll(/^###\s+(.+?)\s*$/gm)]
                    .map(match => match[1].trim());
                const plannedHeadings = repaired.apiReaderPlan?.sections?.map(section => section.heading.trim());
                if (!Array.isArray(plannedHeadings)
                    || actualHeadings.length !== plannedHeadings.length
                    || actualHeadings.some((heading, index) => heading !== plannedHeadings[index])) {
                    throw new Error(`${requested} 的文章小节标题与计划记录不一致。`);
                }
                const bridges = repaired.apiReaderPlan?.conceptBridges;
                if (!Array.isArray(bridges) || bridges.some(bridge => (
                    typeof bridge?.explanation !== 'string'
                    || !repaired.apiReaderArticle.includes(bridge.explanation)
                    || repaired.apiReaderArticle.includes(String(bridge?.marker || ''))
                ))) {
                    throw new Error(`${requested} 的文章计划中的术语组合说明格式无效、未出现在正文中，或正文仍含未替换的标记。`);
                }
                const articleFigureUrls = [...repaired.apiReaderArticle
                    .matchAll(/!\[(?:\\.|[^\]\\])*\]\((https:\/\/[^\s)]+)\)/g)]
                    .map(match => match[1]);
                const boundFigureUrls = Array.isArray(repaired.apiReaderFigures)
                    ? repaired.apiReaderFigures.map(item => item?.url)
                    : [];
                if (articleFigureUrls.length !== boundFigureUrls.length
                    || articleFigureUrls.some((url, index) => url !== boundFigureUrls[index])) {
                    throw new Error(`${requested} 的正文图片数量或顺序与图片记录不一致。`);
                }
                return repaired;
            };
        // 即使只调整正文与计划记录的对应关系，也要使用已核验的日更来源和图片。
        // 修改已保存的结果前，必须核对对应的封存文件，不能改用旧图片或缓存。
        const executeRefreshWithDailyContext = () => dailyFreshSources.withDailyFreshAnalysisContext(lockedDailySourcePlan, () =>
            dailyFreshSources.withDailyFreshPaperSource(
                lockedDailySourcePlan,
                storedAnalysisRecord,
                options.surfaceBindingsOnly ? repairSurfaceBindings : refreshFromDailySource,
                options
            ), { refreshReaderDiagnostics: options.refreshReaderDiagnostics }
        );
        let refreshed = await executeRefreshWithDailyContext();
        if (factEntry && options.scoringAndReader
            && require('./lib/daily-fact-review').current(requested)?.standaloneScoringOnly === true) {
            const pending = require('./lib/pending-fact-feedback');
            pending.recordVerified(refreshed, lockedDailySourcePlan);
            delete refreshed.analysisFactReviewObligation;
        }
        if (completedPrimaryRecoveryInput) {
            refreshed = finishReviewedPrimaryReaderRefresh(completedPrimaryRecoveryInput,
                refreshed, lockedDailySourcePlan, options);
        }
        assertRefreshedReaderRecordValidBeforeSave(storedAnalysisRecord, refreshed, lockedDailySourcePlan, options);
        const savedPayload = saveCanonical(refreshed);
        persistRefresh(() => commitDeferredReaderCandidate(refreshed));
        const savedRows = Array.isArray(savedPayload) ? savedPayload : savedPayload.papers;
        const savedRecord = savedRows.find(paper => normalizedId(paper) === requested);
        const batchDate = inferAnalysisBatchDate(
            [savedRecord], Array.isArray(savedPayload) ? {} : savedPayload
        );
        const sync = persistRefresh(() => updateAnalysisDigestStatuses([savedRecord], { batchDate }));
        console.log(options.rebindReaderResourcesIdentitySha256 !== undefined
            ? `✅ Reader资源身份已重绑 | resource_sha=${savedRecord.apiReaderResources.identitySha256}`
                + ` | count=${savedRecord.apiReaderResources.resources.length} | papers_sync=${sync.updated}`
            : options.surfaceBindingsOnly
            ? `✅ 文章内容与计划记录已对应 | plan_sha=${savedRecord.apiReaderPlanSha256}`
                + ` | papers_sync=${sync.updated}`
            : options.authorsOnly
            ? `✅ 作者与机构信息已刷新 | authors=${refreshed.apiReaderAuthors.authors.length} | papers_sync=${sync.updated}`
            : options.figuresOnly
                ? `✅ 论文图片已刷新 | figures=${refreshed.apiReaderFigures.length} | papers_sync=${sync.updated}`
            : `✅ ${options.scoringAndReader ? '评分重新审查与读者文章' : '读者文章'}刷新完成`
                + ` | score=${refreshed.parsed?.score}`
                + ` | sections=${refreshed.apiReaderPlan.sections.length}`
                + ` | figures=${refreshed.apiReaderFigures.length}`
                + ` | article_sha=${refreshed.apiReaderArticleSha256}`
                + ` | papers_sync=${sync.updated}`);
        return savedRecord;
        };
        if (factEntry) {
            if (!storedAnalysisRecord) {
                throw new Error(`取得分析锁后，${requested} 的记录已不存在，或不再满足所选刷新模式的条件。`);
            }
            const factReview = require('./lib/daily-fact-review');
            const lockedFeedback = factReview.readFeedback(factEntry.file);
            if (normalizedId({ arxivId: lockedFeedback.paperId }) !== requested) {
                throw new Error(`取得分析锁后，事实反馈文件的论文身份已变化：${factEntry.file}`);
            }
            const lockedBound = factReview.validateFeedback(lockedFeedback, lockedDailySourcePlan, storedAnalysisRecord);
            if (options.scoringAndReader) {
                if (!factReview.strictStandaloneScoringFeedback(lockedFeedback)) {
                    throw new Error(`${requested} 的 --scoring-and-reader 反馈必须是严格standalone scoring-only包`);
                }
                require('./lib/pending-fact-feedback').register(storedAnalysisRecord, lockedDailySourcePlan, lockedFeedback);
                return await factReview.withStandaloneScoringFactReview(lockedBound, storedAnalysisRecord, runLockedRefresh);
            }
            return await factReview.withFactReview(lockedBound, runLockedRefresh);
        }
        return await runLockedRefresh();
        });
    } catch (error) { failure = error; }
    // 结束来源核验是独立失败源：原刷新失败与收尾核验失败必须同时保留，
    // 不能像旧写法那样让 finally 里的错误覆盖真正的失败原因。
    try {
        if (!refreshRecoveryEntryScope.getStore()) {
            validateRefreshFinalSources(resultPath, initialDailySourcePlan);
        }
    } catch (error) {
        if (failure) throw new AggregateError([failure, error],
            `Reader 刷新失败，结束来源核验亦失败：${error.message}`, { cause: failure });
        throw error;
    }
    if (failure) throw failure;
    return result;
}

if (require.main === module) {
    requireExternalRuntime('refresh-api-reader.js', { enforceWorkspaceRole: true });
    let refreshStageStartedAt = Date.now();
    let refreshBatchDate = null;
    try {
        const options = parseRefreshCliArgs(process.argv.slice(2));
        refreshBatchDate = options.date || null;
        refreshStageStartedAt = Date.now();
        const ids = resolveBatchRefreshIds(options);
        writeStageSummary({
            stage: 'Reader', status: 'start', date: refreshBatchDate,
            message: `刷新 ${ids.length} 篇论文的 Reader 文章`
        });
        refreshApiReaders(ids, options).then(results => {
            console.log(`✅ 读者文章批量刷新已完成: ${results.length} 篇`);
            writeStageSummary({
                stage: 'Reader', status: 'ok', date: refreshBatchDate,
                elapsedMs: Date.now() - refreshStageStartedAt,
                message: `Reader 刷新完成 ${results.length} 篇`
            });
        }).catch(error => {
            console.error(`❌ API 读者文章刷新失败: ${error.message}`);
            writeStageSummary({
                stage: 'Reader', status: 'error', date: refreshBatchDate,
                elapsedMs: Date.now() - refreshStageStartedAt,
                message: `Reader 刷新失败: ${redactSensitive(error.message)}`
            });
            printErrorGuidance(error, { stage: 'api-reader' });
            process.exitCode = 1;
        });
    } catch (error) {
        console.error(`❌ ${error.message}`);
        writeStageSummary({
            stage: 'Reader', status: 'error', date: refreshBatchDate,
            elapsedMs: Date.now() - refreshStageStartedAt,
            message: `Reader 刷新入口失败: ${redactSensitive(error.message)}`
        });
        printErrorGuidance(error, { stage: 'api-reader' });
        process.exitCode = 1;
    }
}

module.exports = {
    refreshApiReader,
    refreshApiReaders,
    parseRefreshCliArgs,
    resolveBatchRefreshIds,
    hasCurrentReader,
    resolveSavedAnalysisBatchDate,
    canRepairScoringBinding,
    canRepairCompletedPrimaryReader,
    finishReviewedPrimaryReaderRefresh,
    getDailyOperatorOrRetainedCandidateRefreshBlockReason,
    hasValidActiveReaderFactScope,
    assertMayRefreshDailyReaderRecord,
    CONTROLLED_READER_RECOVERY_HINT,
    formatControlledReaderRecoveryHint,
    MAX_REFRESH_CONCURRENCY
};
