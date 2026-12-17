#!/usr/bin/env node
'use strict';

const { requireExternalRuntime } = require('./env-loader.js');
if (require.main === module) {
    requireExternalRuntime('withdraw-pending-fact-feedback.js', { enforceWorkspaceRole: true });
}

const fs = require('node:fs');
const path = require('node:path');
const Config = require('./config.js');
const daily = require('./lib/daily-fresh-source-plan.js');
const { readJsonFileStrict, updateJsonFileLocked, withPaperAnalysisLock, isSuccessfulAnalysisRecord,
    getIncompleteAnalysisContentReason, hasValidIntegratedApiReaderRecords } = require('./analysis-engine.js');
const { normalizedId } = require('./utils.js');
const withdrawal = require('./lib/pending-fact-feedback-withdrawal.js');
const dispositions = require('./lib/daily-fact-dispositions.js');

function parseArgs(argv) {
    const options = { manifest: null, apply: false, json: false };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--apply') options.apply = true;
        else if (arg === '--json') options.json = true;
        else if (arg === '--manifest') {
            const next = argv[++index];
            if (typeof next !== 'string' || !next.trim() || next.startsWith('--')) {
                throw new Error('--manifest 缺少绝对路径');
            }
            options.manifest = next;
        } else {
            throw new Error(`无法识别参数：${arg}`);
        }
    }
    if (!options.manifest || !path.isAbsolute(options.manifest)) {
        throw new Error('用法: npm run fact-feedback:withdraw -- --manifest /绝对路径/manifest.json [--apply] [--json]');
    }
    return options;
}

function engineHooks() {
    return { isSuccessfulAnalysisRecord, getIncompleteAnalysisContentReason,
        hasValidIntegratedApiReaderRecords };
}

function findPaper(data, paperId) {
    const papers = Array.isArray(data) ? data : (data?.papers || []);
    const matches = papers.filter(paper => normalizedId(paper) === paperId);
    if (matches.length !== 1) throw new Error(`当前分析结果中论文 ${paperId} 数量不为 1`);
    return matches[0];
}

function planFor(data) {
    const papers = Array.isArray(data) ? data : (data?.papers || []);
    return daily.requireDailyFreshSourceRecoveryPlan(data, { papers, label: 'pending feedback withdrawal' });
}

function previewEntry(manifestInfo, entry, data) {
    const plan = planFor(data);
    if (plan.runId !== manifestInfo.manifest.runId || plan.batchDate !== manifestInfo.manifest.batchDate) {
        throw new Error('当前封存计划与撤回清单的 run/date 不一致');
    }
    const paper = findPaper(data, entry.paperId);
    const built = withdrawal.fillBuiltFromDisk({
        paper, plan, manifest: manifestInfo.manifest, entry,
        manifestFile: manifestInfo.file, manifestSha256: manifestInfo.sha256
    });
    withdrawal.dryRunCheck(built, engineHooks());
    return { plan, paper, built };
}

async function withdrawPendingFeedback(manifestPath, options = {}) {
    const manifestInfo = withdrawal.readManifest(manifestPath);
    const initial = readJsonFileStrict(Config.FILES.deepAnalysisResult);
    const previews = manifestInfo.manifest.withdrawals.map(entry => ({
        entry,
        ...previewEntry(manifestInfo, entry, initial)
    }));
    const summaries = previews.map(({ entry, built }) => ({
        paperId: entry.paperId,
        feedbackSha256: entry.feedbackSha256,
        withdrawalId: built.withdrawalId,
        beforePaperSha256: built.beforePaperSha256,
        afterPaperSha256: built.afterPaperSha256,
        recordPath: built.recordPath,
        candidates: built.candidates.length,
        latestFailureSnapshot: built.latestFailureSnapshot,
        disposition: options.apply ? null : 'planned-withdrawn'
    }));
    if (!options.apply) return { applied: false, authorization: manifestInfo.manifest.authorization,
        manifestSha256: manifestInfo.sha256, withdrawals: summaries };

    for (const item of previews) {
        const entry = item.entry;
        await withPaperAnalysisLock(item.paper, async () => {
            const fresh = readJsonFileStrict(Config.FILES.deepAnalysisResult);
            const currentPaper = findPaper(fresh, entry.paperId);
            if (daily.stableHash(currentPaper) !== entry.expectedPaperSha256) {
                throw new Error(`论文 ${entry.paperId} 父稿 CAS 已变化，拒绝撤回`);
            }
            const current = withdrawal.fillBuiltFromDisk({
                paper: currentPaper, plan: planFor(fresh), manifest: manifestInfo.manifest, entry,
                manifestFile: manifestInfo.file, manifestSha256: manifestInfo.sha256
            });
            if (current.beforePaperSha256 !== entry.expectedPaperSha256) {
                throw new Error(`论文 ${entry.paperId} 撤回前父稿摘要不一致`);
            }
            withdrawal.writeRecord(current.recordPath, current.recordBytes);
            dispositions.append({
                plan: current.plan,
                paper: currentPaper,
                proof: current.pendingProof,
                feedback: current.feedback,
                kind: 'withdrawn',
                withdrawalRecordSha256: current.record.recordSha256,
                withdrawalId: current.withdrawalId
            });
            if (!isSuccessfulAnalysisRecord(current.afterPaper)
                || !hasValidIntegratedApiReaderRecords(current.afterPaper)
                || getIncompleteAnalysisContentReason(current.afterPaper) !== null) {
                throw new Error(`论文 ${entry.paperId} 撤回后仍未满足原成功稿完整性检查，未写入分析结果`);
            }
            updateJsonFileLocked(Config.FILES.deepAnalysisResult, latest => {
                const latestPaper = findPaper(latest, entry.paperId);
                if (daily.stableHash(latestPaper) !== entry.expectedPaperSha256) {
                    throw new Error(`论文 ${entry.paperId} 在撤回写入前被并发修改`);
                }
                if (Array.isArray(latest)) {
                    return latest.map(paper => normalizedId(paper) === entry.paperId ? current.afterPaper : paper);
                }
                return { ...latest,
                    papers: (latest.papers || []).map(paper =>
                        normalizedId(paper) === entry.paperId ? current.afterPaper : paper)
                };
            });
            const saved = readJsonFileStrict(Config.FILES.deepAnalysisResult);
            if (daily.stableHash(findPaper(saved, entry.paperId)) !== current.afterPaperSha256) {
                throw new Error(`论文 ${entry.paperId} 撤回保存后回读父稿摘要不一致`);
            }
            const summary = summaries.find(item => item.paperId === entry.paperId);
            summary.disposition = 'withdrawn';
        });
    }
    return { applied: true, authorization: manifestInfo.manifest.authorization,
        manifestSha256: manifestInfo.sha256, withdrawals: summaries };
}

if (require.main === module) {
    try {
        const options = parseArgs(process.argv.slice(2));
        withdrawPendingFeedback(options.manifest, { apply: options.apply })
            .then(result => {
                if (options.json) console.log(JSON.stringify(result, null, 2));
                else {
                    console.log(`${result.applied ? '✅ 已撤回' : 'ℹ️  预检通过（未写入）'}：`
                        + result.withdrawals.map(item => `${item.paperId}:${item.feedbackSha256.slice(0, 12)}`).join(', '));
                    if (!result.applied) console.log('加 --apply 才写入不可变撤回记录、处置链与分析结果');
                }
            })
            .catch(error => {
                console.error(`❌ 撤回失败：${error.code || 'ERROR'}：${error.message}`);
                process.exitCode = 1;
            });
    } catch (error) {
        console.error(`❌ 撤回参数错误：${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { parseArgs, withdrawPendingFeedback };
