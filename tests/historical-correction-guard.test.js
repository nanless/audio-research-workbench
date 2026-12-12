'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { checkSourceRejections, checkPending } = require('../scripts/lib/historical-correction-guard');
const formats = require('../scripts/lib/protocol-codec');
const stableHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('历史审查复用前阻止原页和仅改空格的来源拒稿', t => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'review-'));
    t.after(() => fs.rmSync(directory, { recursive: true }));
    const page = { path: 'content/posts/a.md', sha256: 'b'.repeat(64) };
    const audit = { pagePath: page.path, paperId: 'test', pageSha256: page.sha256,
        stage: 'text', claimKind: 'prose', claimTexts: ['误差降低 30%'], reviewerKind: 'independent-pdf-source-audit' };
    const family = 'conference-page-content-review-failure';
    const failure = { ...formats.recordHeader(family, family), passed: false, stage: 'text', paperId: 'test',
        path: page.path, sha256: page.sha256, sourceAudit: { ...audit, auditSha256: stableHash(audit) } };
    const failureSha256 = stableHash(failure);
    fs.writeFileSync(path.join(directory, failureSha256 + '.json'), JSON.stringify({ ...failure, failureSha256 }));
    const check = text => checkSourceRejections({ directory, files: [page], stableHash,
        readPage: () => text, readFailure: name => JSON.parse(fs.readFileSync(name)) });
    assert.throws(() => check(''), /重用/);
    page.sha256 = 'c'.repeat(64);
    assert.throws(() => check('改了标题。误差 降低30%。'), /原句/);
    check('误差降低3%。');
    assert.throws(() => checkPending({ analysisFactReviewObligation: {} }), /未结/);
});

test('历史更正不能因旧页通过而继续采用另一基线的增量', () => {
    const { checkArticleChanges } = require('../scripts/lib/historical-correction-guard');
    const claim = '全局仿射使误差上升 2.7 个音素点与 2.6 个词点，去掉校准则上升 3.6 个音素点与 4.4 个词点，'
        + '从 14.3 ± 0.3% 与 25.6 ± 0.2% 升至 17.2 ± 0.5% 与 28.6 ± 0.4%，以及 18.1 ± 0.6% 与 30.4 ± 0.5%。';
    assert.throws(() => checkArticleChanges('paper.md', claim), /基线行/);
    checkArticleChanges('paper.md', claim.replace('14.3', '14.5').replace('25.6 ± 0.2', '26.0 ± 0.4'));
    checkArticleChanges('paper.md', '~~~text\n' + claim + '\n~~~');
});
