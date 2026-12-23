#!/usr/bin/env node
'use strict';
// Controlled zero-request recovery for the 2026-12-23 r9 abort. It restores
// only frozen ledger manifest/proofs for named five papers; pending r9
// obligations, snapshots, dispositions, fees and current analysis remain.
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const Config = require('./config');
const { normalizedId, getBeijingISOString } = require('./utils');
const engine = require('./analysis-engine');
const daily = require('./lib/daily-fresh-source-plan');
const ledgerRecovery = require('./lib/ledger-manifest-recovery');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
async function main(args = process.argv.slice(2)) {
    const ids = [...new Set(args.map(normalizedId).filter(Boolean))];
    if (!ids.length || ids.some(id => !['2612.33359','2612.33695','2612.35372','2612.33277','2612.35317'].includes(id))) {
        throw new Error('用法: restore-daily-ledger-manifest <冻结的五篇论文ID>');
    }
    // Live papers.json is mutable (completed scoring syncs update it). Restore
    // must read only the frozen pre-restore registry backup, never live ledger.
    const ledgerPath = path.join(__dirname, '..', 'data/runtime/r9-recovery-backups-2044/papers.registry.pre-restore.json');
    const resultPath = Config.FILES.deepAnalysisResult;
    const ledgerStat = fs.lstatSync(ledgerPath);
    if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink() || (ledgerStat.mode & 0o077) !== 0
        || ledgerStat.size !== 154290236) throw new Error('冻结ledger备份不是权限0600的预期普通文件，停止恢复');
    const ledgerRaw = fs.readFileSync(ledgerPath);
    const ledgerSha = sha(ledgerRaw);
    if (ledgerSha !== ledgerRecovery.LEDGER_FILE_SHA256) throw new Error('ledger整文件SHA不匹配冻结值，停止恢复');
    const ledger = JSON.parse(ledgerRaw).papers;
    if (!ledger || typeof ledger !== 'object') throw new Error('ledger papers格式无效');
    const initial = engine.readJsonFileStrict(resultPath);
    const prepared = daily.prepareDailyFreshSourceRecoveryPayload(initial, engine.readJsonFileStrict(Config.FILES.filteredPapers), { label: '冻结ledger manifest恢复入口' });
    const entryPlan = daily.requireDailyFreshSourceRecoveryPlan(prepared, { papers: prepared.papers, label: '冻结ledger manifest恢复入口' });
    for (const id of ids) {
        const target = (Array.isArray(initial) ? initial : initial.papers).find(paper => normalizedId(paper) === id);
        if (!target) throw new Error(`当前分析结果不存在论文 ${id}`);
        await engine.withPaperAnalysisLock(target, async () => {
            const restored = engine.updateJsonFileLocked(resultPath, current => {
                const rows = Array.isArray(current) ? current : current.papers;
                const index = rows.findIndex(paper => normalizedId(paper) === id);
                if (index < 0) throw new Error(`锁内论文 ${id} 已不存在`);
                const paper = rows[index];
                const plan = daily.requireLockedDailyFreshSourceRecoveryPlan(current, { entryPlan, paper, label: `冻结ledger恢复 ${id}` });
                if (!Object.hasOwn(paper, 'analysisFactReviewObligation')) throw new Error(`${id} 缺少预期的r9 pending义务，拒绝恢复`);
                if (!paper.analysisStaleSnapshots?.length) throw new Error(`${id} 缺少原失效快照，拒绝恢复`);
                const value = ledgerRecovery.restorePaperFromLedger(paper, ledger[id], plan, {
                    ledgerFileSha256: ledgerSha, now: getBeijingISOString(),
                });
                const next = [...rows]; next[index] = value;
                if (Array.isArray(current)) return next;
                return { ...current, papers: next, lastUpdated: getBeijingISOString() };
            });
            const saved = (Array.isArray(restored) ? restored : restored.papers).find(paper => normalizedId(paper) === id);
            const reason = engine.getIncompleteAnalysisContentReason(saved);
            if (reason) throw new Error(`${id} 恢复后冷核未通过：${reason}`);
            if (!engine.hasValidIntegratedApiReaderRecords(saved)) throw new Error(`${id} 恢复后Reader集成记录冷核未通过`);
            console.log(`✅ 冻结ledger manifest已恢复 ${id} | stages=${Object.keys(saved.analysisManifest.stages).length} | pending=${saved.analysisFactReviewObligation.feedbackSha256.slice(0,12)} | snapshots=${saved.analysisStaleSnapshots.length} | request=0`);
        });
    }
}
if (require.main === module) {
    require('./env-loader.js').requireExternalRuntime('restore-daily-ledger-manifest.js', { enforceWorkspaceRole: true });
    main().catch(error => { console.error(`❌ ${error.message}`); process.exitCode = 1; });
}
module.exports = { main };
