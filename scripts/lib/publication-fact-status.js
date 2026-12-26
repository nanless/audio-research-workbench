'use strict';

// 只读 D02 的追加记录。未登记从来不是新的一种发布资格。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { readHistory } = require('./daily-fact-dispositions');
const { strictJson } = require('./strict-json');

const hash = data => createHash('sha256').update(data).digest('hex');
function stable(value) {
    return hash(JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}

function readFeedback(directory, digest) {
    const file = path.join(directory, 'fact-feedback', digest + '.json');
    if (fs.realpathSync(file) !== file) throw new Error('反馈路径不安全');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024) throw new Error('原反馈文件无效');
        return strictJson(fs.readFileSync(fd), '事实反馈');
    } finally { fs.closeSync(fd); }
}

function factStatus(runDir, paper, date) {
    const paperId = String(paper.arxivId || paper.paper_id || '').replace(/v\d+$/, '');
    const runId = path.basename(runDir);
    const report = { paperId, runId, generation: 0, status: 'unrecorded', blocked: false };
    const block = reason => ({ ...report, blocked: true, status: 'unresolved', reason });
    try {
        const records = readHistory(runDir, paperId);
        const last = records.at(-1);
        if (last) Object.assign(report, { generation: last.generation, feedbackSha256: last.feedbackSha256,
            sha256: last.sha256, sourceFiles: last.sourceFiles, claims: last.claims,
            parentArticleSha256: last.parentArticleSha256, articleSha256: last.articleSha256 });
        if (Object.hasOwn(paper, 'analysisFactReviewObligation')) return block('正式稿仍有事实待办');
        if (!last) return report;
        if (last.kind !== 'verified' && last.kind !== 'withdrawn') {
            return block('反馈已登记但未完成核验');
        }
        const proof = paper.freshRewriteProvenance;
        const feedback = readFeedback(runDir, last.feedbackSha256);
        if (last.batchDate !== date || feedback.batchDate !== date || proof?.runId !== runId
            || feedback.runId !== runId || feedback.paperId !== paperId || stable(feedback) !== last.feedbackSha256
            || !isDeepStrictEqual(last.sourceFiles, feedback.sourceFiles)
            || last.sourceFiles['source-manifest.json'] !== proof.sourceManifestSha256
            || last.sourceFiles['source.txt'] !== paper.sourceSha256) return block('反馈或来源漂移');
        // A validated publish-only image exclusion removes a whole figure block
        // from apiReaderArticle and its plan. Fact dispositions remain bound to
        // the canonical pre-exclusion稿; v3 proof carries those original hashes.
        const exclusionView = paper.publishImageExclusionView;
        const originalView = exclusionView && typeof exclusionView === 'object'
            && exclusionView.version === 3 ? exclusionView : null;
        const articleSha = originalView ? originalView.sourceApiReaderArticleSha256
            : (paper.apiReaderArticle ? hash(paper.apiReaderArticle.trim()) : null);
        const planSha = originalView ? originalView.sourceApiReaderPlanSha256
            : (paper.apiReaderPlanSha256 || null);
        if (last.articleSha256 !== articleSha
            || last.planSha256 !== planSha
            || last.analysisSha256 !== hash(paper.analysis || '')) return block('处置与当前正式稿不同');
        // 官方撤回已解除误建且未消费的事实义务：保留处置审计，不冒充 verified，
        // 也不要求为已撤回的反馈补造阶段证明；当前稿仍须与撤回记录绑定一致。
        if (last.kind === 'withdrawn') return { ...report, status: 'withdrawn' };
        const stages = paper.analysisManifest?.stages || {};
        const active = field => Boolean(String(feedback[field] || '').trim());
        const primary = active('primaryFeedback');
        const required = [
            ['primaryAnalysis', primary], ['coreSummaryRepair', active('coreFeedback')],
            ['apiReaderArticle', primary || active('readerFeedback')], ['tagSelection', active('tagFeedback')],
            ['scoringAudit', primary, 'factReview'], ['scoringAudit', active('scoringFeedback'), 'scoringFactReview']
        ].filter(([, enabled]) => enabled);
        if (!required.length || !required.every(([stage, , field = 'factReview']) => {
            const stageRecord = stages[stage];
            const proof = stageRecord?.[field];
            // 核心摘要已满足约束时阶段按 not_needed 记录同反馈证明，
            // 与写入端 completed-bound-fact-feedback 的完成语义一致。
            // 标签局部修复真实执行后若正文逐字未改，也仅在相同有界SHA记录时记为完成。
            const unchangedTagSelection = stage === 'tagSelection'
                && stageRecord?.status === 'not_needed'
                && typeof stageRecord.inputAnalysisSha256 === 'string'
                && /^[a-f0-9]{64}$/.test(stageRecord.inputAnalysisSha256)
                && stageRecord.inputAnalysisSha256 === stageRecord.outputAnalysisSha256;
            const completed = stageRecord?.status === 'complete'
                || (stage === 'coreSummaryRepair' && stageRecord?.status === 'not_needed')
                || unchangedTagSelection;
            return completed && proof?.feedbackSha256 === last.feedbackSha256
                && proof.paperId === paperId && proof.runId === runId && isDeepStrictEqual(proof.sourceFiles, last.sourceFiles);
        })) return block('缺少同稿阶段反馈证明');
        return { ...report, status: 'verified' };
    } catch { return block('处置或原反馈无法重放'); }
}

module.exports = { factStatus };
