#!/usr/bin/env node
'use strict';

// 受控恢复：仅当已审生成清单、回执、当前正文/Reader与可冷核的旧阶段证明一致时，
// 用生成时冻结的原始阶段清单和动作已审正文重建，绝不由 batch/模型重新生成。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Config = require('./config.js');

const IN_PROGRESS_ERROR = '深度分析仍在进行，已保存阶段记录。';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function validateAndBuildRecovery({ current, generationEntry, receipt, manifestBytes, expectedManifestSha }) {
    if (!manifestBytes || sha(manifestBytes) !== expectedManifestSha
        || receipt.generationManifestSha256 !== expectedManifestSha
        || receipt.date !== generationEntry.date) throw new Error('恢复清单未绑定当前已审回执字节');
    if (!current || !generationEntry || current.arxivId !== generationEntry.arxivId) throw new Error('恢复目标论文不一致');
    if (current.analysis !== generationEntry.analysis
        || current.apiReaderArticle !== generationEntry.apiReaderArticle
        || !same(current.apiReaderPlan, generationEntry.apiReaderPlan)) throw new Error('已审正文、Reader或计划字节与生成清单不一致');
    if (!same(current.parsed?.score, generationEntry.parsed?.score)
        || !same(current.parsed?.tags, generationEntry.parsed?.tags)
        || !same(current.parsed?.machineSummary, generationEntry.parsed?.machineSummary)
        || !same(current.parsed?.documentType, generationEntry.parsed?.documentType)
        || !same(current.parsed?.rankBucket, generationEntry.parsed?.rankBucket)
        || !same(current.parsed?.primaryTaskTag, generationEntry.parsed?.primaryTaskTag)
        || !same(current.parsed?.primaryMethodTag, generationEntry.parsed?.primaryMethodTag)) {
        throw new Error('已审 parsed 主投影与生成清单不一致');
    }
    if (!Object.hasOwn(current, 'analysisCheckpoint') || current.latestAnalysisAttemptError !== IN_PROGRESS_ERROR
        || !current.analysisManifest || !generationEntry.analysisManifest) throw new Error('论文不是可恢复的 interrupted in-progress 状态');
    const restored = structuredClone(current);
    restored.analysisManifest = structuredClone(generationEntry.analysisManifest);
    restored.analysisStageCheckpoints = { tagSelection: restored.analysis };
    for (const key of Object.keys(restored)) {
        if (key === 'analysisCheckpoint' || key.startsWith('latestAnalysisAttempt')) delete restored[key];
    }
    const facts = require('./lib/daily-fact-review');
    const proofCount = [];
    for (const [name, stage] of Object.entries(restored.analysisManifest.stages || {})) {
        for (const field of ['factReview', 'scoringFactReview']) {
            if (stage?.[field]) { facts.validateProof(stage[field]); proofCount.push(name + '.' + field); }
        }
    }
    const contract = require('./analysis-contract');
    const coreError = contract.validateCoreSummaryStageBinding(restored);
    if (coreError) throw new Error('核心摘要阶段绑定无效：' + coreError);
    const engine = require('./analysis-engine');
    if (engine.getIncompleteAnalysisContentReason(restored) !== null
        || !engine.isSuccessfulAnalysisRecord(restored)) throw new Error('恢复候选未通过既有冷核完整性/成功检查');
    return { restored, proofCount };
}

function parseArgs(argv) {
    const opts = { apply: false };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--apply') { opts.apply = true; continue; }
        if (!['--date', '--paper', '--generation-manifest', '--manifest-sha256', '--receipt'].includes(a)) throw new Error('未知参数：' + a);
        opts[a.slice(2)] = argv[++i];
    }
    for (const key of ['date', 'paper', 'generation-manifest', 'manifest-sha256', 'receipt']) if (!opts[key]) throw new Error('缺少 --' + key);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.date) || !/^\d{4}\.\d{4,5}$/.test(opts.paper) || !/^[a-f0-9]{64}$/.test(opts['manifest-sha256'])) throw new Error('参数格式无效');
    return opts;
}

async function main(argv) {
    const opts = parseArgs(argv);
    const manifestPath = path.resolve(opts['generation-manifest']);
    const manifestBytes = fs.readFileSync(manifestPath);
    const manifest = JSON.parse(manifestBytes);
    if (manifest.date !== opts.date) throw new Error('生成清单日期不匹配');
    const entries = manifest.publishedPapers.filter(p => String(p.arxivId).replace(/v\d+$/, '') === opts.paper);
    if (entries.length !== 1) throw new Error('生成清单目标论文不唯一');
    const entry = { ...entries[0], date: manifest.date };
    const receipt = JSON.parse(fs.readFileSync(path.resolve(opts.receipt)));
    const engine = require('./analysis-engine');
    const backupDir = path.join(Config.FILES.runtimeDir || path.join(__dirname, '..', 'data', 'runtime'), 'reviewed-manifest-recoveries');
    let backupPath = null;
    await engine.withPaperAnalysisLock({ arxivId: opts.paper }, async () => {
        const all = engine.readJsonFileStrict(Config.FILES.deepAnalysisResult);
        const idx = all.papers.findIndex(p => String(p.arxivId).replace(/v\d+$/, '') === opts.paper);
        if (idx < 0) throw new Error('当前分析结果找不到目标论文');
        const { restored, proofCount } = validateAndBuildRecovery({
            current: all.papers[idx], generationEntry: entry, receipt, manifestBytes, expectedManifestSha: opts['manifest-sha256']
        });
        console.log(JSON.stringify({ dryRun: !opts.apply, paper: opts.paper, proofCount, analysisSha256: sha(restored.analysis), stories: Object.keys(restored.analysisManifest.stages).length }));
        if (!opts.apply) return;
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        backupPath = path.join(backupDir, `${opts.paper}-before-${Date.now()}.json`);
        fs.writeFileSync(backupPath, JSON.stringify(all.papers[idx], null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        engine.updateJsonFileLocked(Config.FILES.deepAnalysisResult, current => {
            const next = current.papers.map((p, i) => i === idx ? restored : p);
            return { ...current, papers: next };
        }, { checkpointPaperId: opts.paper, checkpointTimingReason: 'reviewed_manifest_recovery' });
    });
    if (backupPath) {
        const journal = path.join(backupDir, 'history.jsonl');
        fs.appendFileSync(journal, JSON.stringify({ paper: opts.paper, recoveredAt: new Date().toISOString(), manifestSha256: opts['manifest-sha256'], backupPath }) + '\n', { mode: 0o600 });
    }
}
module.exports = { validateAndBuildRecovery, parseArgs, main };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error('[reviewed-manifest-recovery] ' + e.message); process.exitCode = 1; });
