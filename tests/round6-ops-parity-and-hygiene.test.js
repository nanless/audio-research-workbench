'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const recover = require('../scripts/recover.js');
const doctor = require('../scripts/doctor.js');
const scorecard = require('../scripts/digest-scorecard.js');
const impact = require('../scripts/impact.js');

const PROC_UUID = '11111111-2222-4333-8444-555555555555';
const PUB_UUID = '22222222-3333-4444-8555-666666666666';

test('Round 6: recover.js matches real blog-review-help-v1, conference-processes/<uuid>/state.json, and historical-direct-rewrite-registries schemas', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-recover-'));
    try {
        // 1. Daily blog-review-help-v1 schema + sourceFailureSha256 match/mismatch
        const currentDir = path.join(tmpDir, 'current');
        fs.mkdirSync(currentDir, { recursive: true });
        const failureBytes = Buffer.from(JSON.stringify({ date: '2026-12-13', files: [], issues: [] }), 'utf8');
        const failureSha = crypto.createHash('sha256').update(failureBytes).digest('hex');
        fs.writeFileSync(path.join(currentDir, 'blog-review-failure-2026-12-13.json'), failureBytes);
        fs.writeFileSync(path.join(currentDir, 'blog-review-help-2026-12-13.json'), JSON.stringify({
            contract: 'blog-review-help-v1',
            sourceFailureSha256: failureSha,
            entries: [{
                path: 'content/posts/2026-12-13-paper.md',
                route: 'table-unit-fix',
                claim: '表格第 2 列缺少单位',
                howToFix: '核对原表 DOM 并补全 dB 单位'
            }]
        }));
        const dailyState = recover.collectSavedRecoveryState('2026-12-13', { currentDir });
        assert.deepEqual(dailyState.reviewHelpHints, ['2026-12-13-paper.md: [table-unit-fix] 核对原表 DOM 并补全 dB 单位']);
        const renderedDaily = recover.render('2026-12-13', dailyState.failures, [], dailyState);
        assert.match(renderedDaily, /blog-review-help/);

        // Stale blog-review-help (mismatched sourceFailureSha256) must be ignored
        fs.writeFileSync(path.join(currentDir, 'blog-review-help-2026-12-13.json'), JSON.stringify({
            contract: 'blog-review-help-v1',
            sourceFailureSha256: 'f'.repeat(64),
            entries: [{ path: 'stale.md', howToFix: 'old hint' }]
        }));
        const dailyStale = recover.collectSavedRecoveryState('2026-12-13', { currentDir });
        assert.equal(dailyStale.reviewHelpHints, undefined);

        // 2. Real conference layout: conference-processes/<uuid>/state.json + conference-publications/<confId>/<uuid>/
        const runtimeDir = path.join(tmpDir, 'runtime');
        const procDir = path.join(runtimeDir, 'conference-processes', PROC_UUID);
        fs.mkdirSync(procDir, { recursive: true });
        fs.writeFileSync(path.join(procDir, 'state.json'), JSON.stringify({
            authority: { conferenceId: 'icassp-2026' },
            items: {
                'conference:icassp:2026:paper-id:p1': { status: 'failed', lastError: 'ECONNRESET' }
            }
        }));
        // Archive subdirs like page-review-failures must be ignored
        fs.mkdirSync(path.join(runtimeDir, 'conference-publications', 'page-review-failures'), { recursive: true });
        const pubDir = path.join(runtimeDir, 'conference-publications', 'icassp-2026', PROC_UUID);
        fs.mkdirSync(pubDir, { recursive: true });
        fs.writeFileSync(path.join(pubDir, 'generation.json'), JSON.stringify({ files: [] }));

        const confState = recover.collectConferenceRecoveryState({ runtimeDir, conferenceId: 'icassp-2026' });
        assert.equal(confState.workflow, 'conference');
        assert.equal(confState.conferenceId, 'icassp-2026');
        assert.equal(confState.status, 'collected');
        assert.ok(confState.failures.some(f => f.paperId === 'conference:icassp:2026:paper-id:p1'));
        const reviewPending = confState.failures.find(f => f.code === 'blog-review-pending');
        assert.ok(reviewPending);
        assert.equal(
            reviewPending.command,
            `npm run conference:publish:review -- --conference-id icassp-2026 --process-id ${PROC_UUID}`
        );
        const renderedConf = recover.render('conference:icassp-2026', confState.failures, recover.plan(confState.failures), confState);
        assert.match(renderedConf, new RegExp(`页面 icassp-2026/${PROC_UUID}`));

        // 3. Real history layout: historical-direct-rewrite-registries/*.pause + historical-direct-publications/<uuid>/
        const histRegDir = path.join(runtimeDir, 'historical-direct-rewrite-registries');
        fs.mkdirSync(histRegDir, { recursive: true });
        fs.writeFileSync(path.join(histRegDir, 'plan-abc.pause'), JSON.stringify({
            reason: { code: 'external-pause', detail: '用户手动暂停' }
        }));
        const histPubDir = path.join(runtimeDir, 'historical-direct-publications', PUB_UUID);
        fs.mkdirSync(histPubDir, { recursive: true });
        const oid = 'a'.repeat(40);
        fs.writeFileSync(path.join(histPubDir, 'plan.json'), '{}');
        fs.writeFileSync(path.join(histPubDir, 'review.json'), '{}');
        fs.writeFileSync(path.join(histPubDir, 'publication.json'), JSON.stringify({ remoteVerifiedOid: oid }));
        // webVerified true but pagesDeployVerified false must still be flagged
        fs.writeFileSync(path.join(histPubDir, 'online-verification.json'), JSON.stringify({
            publicationId: PUB_UUID,
            remoteVerifiedOid: oid,
            webVerified: true,
            pagesDeployVerified: false
        }));

        const histState = recover.collectHistoryRecoveryState({ runtimeDir });
        assert.equal(histState.workflow, 'history');
        assert.equal(histState.status, 'collected');
        const pauseItem = histState.failures.find(f => f.code === 'workflow-paused');
        assert.ok(pauseItem);
        assert.equal(pauseItem.command, 'npm run history:status -- --plan <PLAN_FILE>');
        assert.ok(histState.failures.some(f => f.code === 'online-verify-pending'));

        // 4. Safety: --execute is refused on conference/history, and buildExecutionArgs blocks push/publish scripts
        assert.throws(
            () => recover.main(['--workflow=conference', '--execute', '--yes'], { runtimeDir }),
            /--execute 仅允许在 --workflow daily/
        );
        assert.throws(
            () => recover.main(['--workflow', 'history', '--date', '2026-12-13'], { runtimeDir }),
            /--date 仅适用于 --workflow daily/
        );
        assert.equal(recover.buildExecutionArgs('npm run blog:push -- --date 2026-12-13', '2026-12-13'), null);
        assert.equal(
            recover.buildExecutionArgs(`npm run conference:publish:push -- --conference-id icassp-2026 --process-id ${PROC_UUID}`, '2026-12-13'),
            null
        );
        assert.equal(
            recover.buildExecutionArgs(`npm run history:publication -- publish --apply --publication-id ${PUB_UUID}`, '2026-12-13'),
            null
        );

        // 5. Corrupt JSON in conference/history marks status: 'blocked'
        fs.writeFileSync(path.join(pubDir, 'review.json'), '{broken json');
        const blockedConf = recover.collectConferenceRecoveryState({ runtimeDir, conferenceId: 'icassp-2026' });
        assert.equal(blockedConf.status, 'blocked');
        assert.ok(blockedConf.blockers.length > 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Round 6: doctor.js detects llm-usage flat backlog, stale locks (ownerPid/hostname/truncation), and does not truncate on real workspace', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-doctor-'));
    try {
        assert.equal(doctor.evaluateLlmUsageFlatBacklog(doctor.measureLlmUsageFlatBacklog(tmpRoot)).ok, 'ok');
        assert.equal(doctor.evaluateStaleWorkflowLocks(doctor.measureStaleWorkflowLocks(tmpRoot)).ok, 'ok');
        assert.equal(doctor.evaluateStaleWorkflowLocks({ staleLocks: [], scanned: 5001, truncated: true, error: null }).ok, 'warn');
        assert.equal(doctor.evaluateStaleWorkflowLocks({ staleLocks: [], scanned: 0, truncated: false, error: 'EACCES' }).ok, 'warn');

        // Flat llm-usage backlog warning with low test threshold
        const usageDir = path.join(tmpRoot, 'data', 'runtime', 'llm-usage');
        fs.mkdirSync(usageDir, { recursive: true });
        for (let i = 0; i < 6; i += 1) {
            fs.writeFileSync(path.join(usageDir, `evt-${i}.json`), '{}');
        }
        const backlogInfo = doctor.measureLlmUsageFlatBacklog(tmpRoot, { threshold: 5 });
        assert.equal(backlogInfo.exceeded, true);
        assert.equal(doctor.evaluateLlmUsageFlatBacklog(backlogInfo).ok, 'warn');

        // Stale lock with ownerPid string on local host vs live PID vs foreign host
        const regLockDead = path.join(tmpRoot, 'data', 'runtime', 'historical-direct-rewrite-registries', 'plan.direct-run-operation.lock');
        fs.mkdirSync(regLockDead, { recursive: true });
        fs.writeFileSync(path.join(regLockDead, 'owner.json'), JSON.stringify({ ownerPid: '999999', hostname: 'my-host' }));
        const foreignFreshLock = path.join(tmpRoot, 'data', 'runtime', 'historical-direct-publications', 'other.lock');
        fs.mkdirSync(foreignFreshLock, { recursive: true });
        fs.writeFileSync(path.join(foreignFreshLock, 'owner.json'), JSON.stringify({ pid: 999999, hostname: 'other-host' }));

        const lockInfo = doctor.measureStaleWorkflowLocks(tmpRoot, {
            hostname: 'my-host',
            isPidAlive: () => false
        });
        assert.deepEqual(lockInfo.staleLocks, ['historical-direct-rewrite-registries/plan.direct-run-operation.lock']);
        const lockCheck = doctor.evaluateStaleWorkflowLocks(lockInfo);
        assert.equal(lockCheck.ok, 'warn');

        // Real workspace scan must NOT truncate on page-review-failures
        const realLockInfo = doctor.measureStaleWorkflowLocks(path.join(__dirname, '..'));
        assert.equal(realLockInfo.truncated, false);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('Round 6: digest-scorecard.js supports --conference filtering on real conference:<venue>:<year>:<kind>:<id> paperIds', () => {
    const parsed = scorecard.parseArgs(['--conference', 'EMNLP-2026', '--json']);
    assert.equal(parsed.conference, 'emnlp-2026');
    assert.equal(parsed.workflow, 'conference');

    assert.throws(
        () => scorecard.parseArgs(['--workflow', 'daily', '--conference', 'icassp-2026']),
        /不能与 --workflow daily\|history 同时使用/
    );

    assert.equal(
        scorecard.extractEventConferenceId({ paperId: 'conference:emnlp:2026:conference-paper-id:2026.emnlp-main.1913' }),
        'emnlp-2026'
    );
    assert.equal(scorecard.extractEventConferenceId({ paperId: 'conference:icassp-2026:p01' }), 'icassp-2026');
    assert.equal(scorecard.extractEventConferenceId({ conferenceId: 'ICML-2026', paperId: 'x' }), 'icml-2026');
    assert.equal(scorecard.extractEventConferenceId({ paperId: '2612.00001' }), null);

    const card = scorecard.buildScorecard([], {
        dates: ['2026-12-13'],
        source: 'daily-index',
        workflow: 'conference',
        conference: 'emnlp-2026'
    });
    assert.equal(card.conference, 'emnlp-2026');
    const text = scorecard.formatTextScorecard(card);
    assert.match(text, /conference=emnlp-2026/);
});

test('Round 6: impact.js eliminates tests/* truncation and uses real package.json entries for podcast, web, and Round 5 shared cores', () => {
    const recoverImpact = impact.impactOf('scripts/recover.js');
    assert.equal(recoverImpact.matched, true);
    assert.ok(!recoverImpact.tests.includes('tests/*'), 'utility scripts must not fall back to broad tests/* wildcard');
    assert.ok(recoverImpact.tests.includes('tests/recover*'));

    const podcastImpact = impact.impactOf('scripts/publish-daily-podcast.js');
    assert.equal(podcastImpact.matched, true);
    assert.ok(podcastImpact.entries.includes('podcast:generate'));

    const indexttsImpact = impact.impactOf('scripts/indextts_synth.py');
    assert.equal(indexttsImpact.matched, true);
    assert.ok(indexttsImpact.entries.includes('podcast:generate'));

    const webImpact = impact.impactOf('web/tag-explorer/index.html');
    assert.equal(webImpact.matched, true);
    assert.ok(webImpact.entries.includes('tags:serve'));

    const sharedCoreImpact = impact.impactOf('scripts/lib/git-publication-primitives.js');
    assert.equal(sharedCoreImpact.matched, true);
    assert.ok(sharedCoreImpact.tests.includes('tests/round5-cross-workflow-unification.test.js'));
});
