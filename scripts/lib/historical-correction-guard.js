'use strict';

const fs = require('node:fs');
const path = require('node:path');
const protocols = require('./protocol-codec');

function checkPending(paper) {
    if (paper && (Object.hasOwn(paper, 'analysisFactReviewObligation') || paper.latestAnalysisAttemptError)) {
        throw new Error('历史稿仍有未结事实反馈或最新失败');
    }
}

// 新批次在按页复用前核对成对起止值。旧发布凭证仍按原协议读取。
function checkArticleChanges(filename, markdown) {
    const { changeIssues } = require('./comparison-evidence');
    let fence = null;
    for (const line of markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').split(/\r?\n/)) {
        if (fence) {
            const end = /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/.exec(line);
            if (end && end[1].startsWith(fence)) fence = null;
            continue;
        }
        fence = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
        if (fence || !line.includes('从') || /^(?: {4}|\t| *[|>])/.test(line)) continue;
        const issues = changeIssues(line);
        if (issues.length) throw new Error('历史稿数值不符：' + filename + '，' + issues.join('；'));
    }
}

function checkSourceRejections({ directory, files, readFailure, readPage, stableHash }) {
    const pages = new Map(files.filter(p => p.path.endsWith('.md')).map(p => [p.path, p]));
    for (const page of pages.values()) checkPending(page.paper);
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isDirectory() || fs.realpathSync(directory) !== directory) throw new Error('会议来源拒稿目录不安全');
    const compact = text => text.replace(/\s/gu, '');
    for (const name of fs.readdirSync(directory)) {
        if (!name.endsWith('.json')) continue;
        const { failureSha256, ...failure } = readFailure(path.join(directory, name));
        if (name !== failureSha256 + '.json' || stableHash(failure) !== failureSha256
            || !protocols.hasValidHeader(failure, 'conference-page-content-review-failure')
            || failure.passed !== false) throw new Error('会议拒稿证明损坏');
        const page = pages.get(failure.path);
        if (!page || failure.sourceAudit === undefined) continue;
        const { auditSha256, ...audit } = failure.sourceAudit;
        if (stableHash(audit) !== auditSha256 || audit.pagePath !== page.path
            || audit.pageSha256 !== failure.sha256 || audit.paperId !== failure.paperId
            || audit.reviewerKind !== 'independent-pdf-source-audit') throw new Error('原会议 PDF 证据不匹配');
        if (page.sha256 === failure.sha256) throw new Error('历史计划重用已被 PDF 审查拒绝的页面：' + page.path);
        if (failure.stage !== 'text') continue;
        let claims = audit.claimTexts;
        if (audit.contract === 'conference-source-audit-v1' && audit.rule === 'eccv2026-4648-table5-evaluation-domain') {
            // 与 Python 原登记规则一致。只有原句后紧接同一张错误分组表才匹配。
            const context = audit.claimText + '\n\n| Setting # | CIoU@0.3 |\n| --- | --- |\n| (c) | 41.84% |\n| Ours | 53.27% |';
            if (require('node:crypto').createHash('sha256').update(context).digest('hex') !== audit.claimTableContextSha256) {
                throw new Error('拒稿的原句和原表摘要不符');
            }
            claims = [context];
        }
        if (!Array.isArray(claims) || !claims.length
            || claims.some(item => typeof item !== 'string' || !compact(item))) throw new Error('拒稿原句缺失');
        const text = compact(readPage(page).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''));
        if (claims.every(item => text.includes(compact(item)))) {
            throw new Error('历史稿仍有会议 PDF 拒稿原句：' + page.path);
        }
    }
}

module.exports = { checkPending, checkSourceRejections, checkArticleChanges };
