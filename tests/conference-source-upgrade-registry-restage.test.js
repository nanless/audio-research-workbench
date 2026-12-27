'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const upgrade = require('../scripts/lib/conference-source-upgrade');

const currentRegistry = 'b'.repeat(64);
const item = {
    analysisProof: { analysisSha256: 'a'.repeat(64), completionReceiptSha256: 'c'.repeat(64), sourceSnapshotSha256: 'd'.repeat(64) },
    pageProof: { manifestSha256: 'e'.repeat(64), contentSha256: 'f'.repeat(64), pagePath: 'content/posts/a.md' },
};
const staged = {
    manifest: { analysisSha256: item.analysisProof.analysisSha256,
        completionReceiptSha256: item.analysisProof.completionReceiptSha256,
        sourceSnapshotSha256: item.analysisProof.sourceSnapshotSha256,
        manifestSha256: item.pageProof.manifestSha256, contentSha256: item.pageProof.contentSha256,
        pagePath: item.pageProof.pagePath },
    tagMetadata: { registrySha256: 'b'.repeat(64) },
};

test('来源升级保留稿仅词表目录哈希过期时必须重暂存，不看页面字节是否相同', () => {
    assert.equal(upgrade.preservedStageRequiresRestage(staged, item, currentRegistry), false);
    const oldRegistry = structuredClone(staged);
    oldRegistry.tagMetadata.registrySha256 = '9'.repeat(64);
    assert.equal(upgrade.preservedStageRequiresRestage(oldRegistry, item, currentRegistry), true);
    const missingMeta = structuredClone(staged); delete missingMeta.tagMetadata;
    assert.equal(upgrade.preservedStageRequiresRestage(missingMeta, item, currentRegistry), true);
    const changedAnalysis = structuredClone(staged);
    changedAnalysis.manifest.analysisSha256 = '1'.repeat(64);
    assert.equal(upgrade.preservedStageRequiresRestage(changedAnalysis, item, currentRegistry), true);
    const changedPage = structuredClone(staged);
    changedPage.manifest.contentSha256 = '2'.repeat(64);
    assert.equal(upgrade.preservedStageRequiresRestage(changedPage, item, currentRegistry), true);
});
