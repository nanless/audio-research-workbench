'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const cfg = require('../scripts/config'), fresh = require('../scripts/lib/fresh-analysis-context');
const format = require('../scripts/lib/reader-ordinal-format');
const daily = require('../scripts/lib/daily-source-format');
const ordinal = require('../scripts/lib/reader-target-ordinal-patch');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const PAPER = '2612.28881v1', RUN = '11111111-1111-4111-8111-111111111111';

function fixture(t, mutate) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reader-ordinal-pointer-'));
    const runDir = path.join(root, RUN), attempts = path.join(runDir, 'reader-attempts');
    const completions = path.join(attempts, 'ordinal-completions');
    fs.mkdirSync(completions, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'run.json'), '{}', { mode: 0o600 });
    const prov = {
        ...daily.currentHeader('fresh-source-analysis'), runId: RUN,
        sourceSha256: '1'.repeat(64), structuredArtifactsSha256: '2'.repeat(64),
        sourceSnapshotSha256: '3'.repeat(64), sourceGeneration: 1, sourceManifestSha256: '4'.repeat(64)
    };
    const descriptor = {
        runId: RUN, sourceSha256: prov.sourceSha256,
        structuredArtifactsSha256: prov.structuredArtifactsSha256,
        sourceSnapshotSha256: prov.sourceSnapshotSha256,
        sourceGeneration: prov.sourceGeneration, sourceManifestSha256: prov.sourceManifestSha256
    };
    const files = [];
    for (const seq of [1, 2, 3]) {
        const value = {
            ...format.compilationHeader(), kind: 'normal-final-completion', paperId: '2612.28881', sequence: seq,
            freshRewriteProvenance: prov, articleSha256: 'a'.repeat(64), planSha256: 'b'.repeat(64),
            identity: { paperId: PAPER, sourceSha256: prov.sourceSha256, freshAnalysis: descriptor },
            records: [], normalization: {}
        };
        if (mutate) mutate(value, seq);
        const file = path.join(completions, `2612.28881-${String(seq).padStart(8, '0')}.json`);
        fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
        fs.chmodSync(file, 0o600);
        files.push(file);
    }
    const previous = { contract: 'daily-reader-revision-history-v1', reason: 'stage-invalidated',
        completionProof: { path: files[1], sha256: sha(fs.readFileSync(files[1])) },
        previousArticleSha256: 'c'.repeat(64), previousPlanSha256: 'd'.repeat(64),
        previousOrdinalPatchCompilations: [], recordedAt: new Date(0).toISOString() };
    const paper = {
        arxivId: PAPER, freshRewriteProvenance: prov, readerRevisionHistory: previous,
        apiReaderArticle: 'old article',
        analysisManifest: { freshRewriteProvenance: prov, stages: { apiReaderArticle: { status: 'complete' } } }
    };
    const originalRoot = cfg.FILES.dailyFreshSourceRunsDir;
    cfg.FILES.dailyFreshSourceRunsDir = root;
    t.after(() => { cfg.FILES.dailyFreshSourceRunsDir = originalRoot; fs.rmSync(root, { recursive: true, force: true }); });
    t.mock.method(fresh, 'isDailySourceRun', () => true);
    t.mock.method(fresh, 'readFreshSource', () => ({ freshSourceDescriptor: descriptor }));
    return { paper, files };
}

test('旧 Reader 阶段无 proof 时把目录中更新且已核验的完成文件登记为被接替历史', t => {
    const { paper, files } = fixture(t);
    assert.equal(ordinal.supersedeOrdinalCompletionBeforeReset(paper), true);
    assert.equal(paper.readerRevisionHistory.completionProof.path, files[2]);
    assert.equal(paper.readerRevisionHistory.completionProof.sha256, sha(fs.readFileSync(files[2])));
});

test('指针恢复拒绝历史指针摘要不符或最新完成文件归属/来源不符', t => {
    const badHistory = fixture(t);
    badHistory.paper.readerRevisionHistory.completionProof.sha256 = 'f'.repeat(64);
    assert.throws(() => ordinal.supersedeOrdinalCompletionBeforeReset(badHistory.paper), /orphaned ordinal completion history differs/);
    const badLatest = fixture(t, (value, seq) => { if (seq === 3) value.paperId = '2612.00000'; });
    assert.throws(() => ordinal.supersedeOrdinalCompletionBeforeReset(badLatest.paper), /orphaned ordinal completion differs/);
});
