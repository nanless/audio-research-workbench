#!/usr/bin/env node
'use strict';
// Reattach only historical checkpoint bytes already retained in a paper's own
// stale snapshots, when their SHA-256 exactly matches the frozen tag stage
// output/input evidence. No model calls, no invented bytes, no proof rewriting.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Config = require('./config.js');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function selectArchivedCheckpoints(paper) {
    const stage = paper?.analysisManifest?.stages?.tagSelection;
    const records = paper?.analysisStaleSnapshots;
    if (!stage || !Array.isArray(records)) throw new Error('缺少旧标签阶段记录或可核查的历史快照');
    if (!['complete', 'not_needed'].includes(stage.status)) throw new Error('旧标签阶段不是已完成终态');
    if (!/^[a-f0-9]{64}$/.test(String(stage.registrySha256 || ''))
        || !/^[a-f0-9]{64}$/.test(String(stage.inputAnalysisSha256 || ''))
        || !/^[a-f0-9]{64}$/.test(String(stage.outputAnalysisSha256 || ''))) throw new Error('旧标签阶段哈希不完整');
    let tag = null, structure = null;
    for (const snapshot of records) {
        const cps = snapshot?.payload?.analysisStageCheckpoints;
        if (!cps || typeof cps !== 'object') continue;
        if (typeof cps.tagSelection === 'string' && sha(cps.tagSelection) === stage.outputAnalysisSha256) tag = cps.tagSelection;
        if (typeof cps.structureRepair === 'string' && sha(cps.structureRepair) === stage.inputAnalysisSha256) structure = cps.structureRepair;
    }
    if (typeof tag !== 'string' || !tag) throw new Error('历史快照中没有与标签阶段输出摘要完全一致的原检查点字节');
    if (stage.status === 'complete' && (typeof structure !== 'string' || !structure)) throw new Error('历史快照中没有与标签阶段输入摘要完全一致的结构修复检查点字节');
    return { tagSelection: tag, ...(structure ? { structureRepair: structure } : {}) };
}

async function main(argv) {
    const apply = argv.includes('--apply');
    const ids = argv.filter(x => !x.startsWith('--'));
    if (!ids.length || ids.some(id => !/^\d{4}\.\d{4,5}$/.test(id))) throw new Error('用法: --apply 2612.xxxxx [...]');
    const engine = require('./analysis-engine');
    for (const id of ids) {
        await engine.withPaperAnalysisLock({ arxivId: id }, async () => {
            const all = engine.readJsonFileStrict(Config.FILES.deepAnalysisResult);
            const paper = all.papers.find(p => engine.getIncompleteAnalysisContentReason(p) !== null && String(p.arxivId).replace(/v\d+$/, '') === id);
            if (!paper) throw new Error(`目标不是当前阻断论文：${id}`);
            const selected = selectArchivedCheckpoints(paper);
            const restored = structuredClone(paper);
            restored.analysisStageCheckpoints = { ...(restored.analysisStageCheckpoints || {}), ...selected };
            const before = engine.getIncompleteAnalysisContentReason(paper), after = engine.getIncompleteAnalysisContentReason(restored);
            if (after !== null || !engine.isSuccessfulAnalysisRecord(restored)) throw new Error(`恢复候选未通过既有冷核：${id}：${after}`);
            console.log(JSON.stringify({ id, apply, before, after, attached: Object.keys(selected), hashes: Object.fromEntries(Object.entries(selected).map(([k, v]) => [k, sha(v)])) }));
            if (!apply) return;
            const dir = path.join(__dirname, '..', 'data', 'runtime', 'archived-tag-checkpoint-recovery');
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(dir, `${id}-before-${Date.now()}.json`), JSON.stringify(paper) + '\n', { mode: 0o600, flag: 'wx' });
            engine.updateJsonFileLocked(Config.FILES.deepAnalysisResult, current => ({
                ...current, papers: current.papers.map(p => p === undefined ? p : (String(p.arxivId).replace(/v\d+$/, '') === id ? restored : p))
            }), { checkpointPaperId: id, checkpointTimingReason: 'archived_tag_checkpoint_recovery' });
        });
    }
}
module.exports = { selectArchivedCheckpoints };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error('[archived-tag-checkpoint-recovery] ' + e.message); process.exitCode = 1; });
