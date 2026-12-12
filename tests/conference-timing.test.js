'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const timing = require('../scripts/lib/conference-timing');
const { conferenceTimingReport, compareExtractionCache } = require('../scripts/lib/conference-timing-report');
const at = ms => new Date(Date.UTC(2026,10,11)+ms).toISOString();

test('计量按异步作用域区分论文，不泄露原文或掩盖业务异常', async () => {
    const records = [];
    const original = Error('PRIVATE');
    await Promise.all(['p1','p2'].map(async paperId => {
        const identity = { paperId, sink: row => records.push(row), key: 'PRIVATE' };
        await timing.withPaper(identity, async () => {
            await Promise.resolve();
            timing.dimensions({ structuredArtifacts: { figures: paperId === 'p1' ? [] : [1] } });
            await assert.rejects(timing.measure('analysis', () => { throw original; }), e => e === original);
        });
    }));
    assert.deepEqual(records.map(r => [r.paperId,r.figures,r.status]).sort(), [['p1',0,'failed'],['p2',1,'failed']]);
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
    const partial = { status: 'partial' };
    assert.equal(await timing.measure('analysis', () => partial, { paperId:'p1', sink:r => records.push(r) }), partial);
    assert.equal(records.at(-1).status, 'failed');
    assert.equal(timing.measureSync('stage', () => 7, { sink() { throw Error(); } }), 7);
    assert.equal(timing.downloadIdentity({ id: 'emnlp-2026', year: 2026 }, { id: '2026.emnlp-main.10' }, {}).paperId,
        'conference:emnlp:2026:conference-paper-id:2026.emnlp-main.10');
});

test('相同论文按抽取缓存、页数及图量对照，交叠区间不重复计时', () => {
    const rows = [100,80,50,10].map((durationMs,i) => ({ kind: 'conference_timing', phase: 'source_extract',
        status: 'ok', durationMs, at: at(100), paperId: 'p'+i, pages: 10, figures: 4, cache: 'cold', pdfSha256: 'a'.repeat(64) }));
    const warmed = rows.map(r => ({ ...r, cache: 'warm', durationMs: r.durationMs/2 }));
    const { cold, warm, paired } = compareExtractionCache(rows, warmed);
    assert.equal(paired.length, 4);
    const drift = structuredClone(warmed);
    drift[0].pdfSha256 = 'b'.repeat(64);
    drift[1].pages++;
    delete drift[2].figures;
    assert.deepEqual(compareExtractionCache(rows, drift).excluded, ['p0','p1','p2']);
    assert.equal(cold.observedUnionMs, 100);
    assert.equal(warm.observedUnionMs, 50);
    assert.deepEqual(cold.strata['source_extract/pages<=10/figures<=4/cold'].success, { count:4,p50Ms:50,p95Ms:100 });
    assert.equal(warm.strata['source_extract/pages<=10/figures<=4/warm'].success.p95Ms,50);
    assert.throws(() => conferenceTimingReport([...rows,{...rows[0],cache:'warm'}]), /不唯一/);
});

test('模型与审查按终态计量，区分未发、重试和跨流程记录', () => {
    const rows = [{ kind:'conference_timing',phase:'paper',paperId:'p',at:at(90),durationMs:90,status:'ok' }];
    const first = { kind:'request',paperId:'p',workflow:'conference',eventId:'a',durationMs:5,at:at(10),
        stage:'primaryAnalysis',transportStarted:true,outcome:'http_error',transportAttempt:1 };
    const last = { ...first, eventId:'b',transportAttempt:2,at:at(50),durationMs:30,outcome:'completed',
        usage:{status:'reported',totalTokens:40} };
    const r = conferenceTimingReport(rows, [first,last,{ ...last,eventId:'c',at:at(150),stage:'publish.text' },
        { ...first,eventId:'d',workflow:'daily' },{...first,eventId:'e',transportStarted:false}]);
    assert.equal(r.excludedRequests,1);
    assert.equal(r.cost.cumulative.knownTokens,80);
    assert.equal(r.byPhase.model.failure.p95Ms,5);
    assert.equal(r.byPhase['publish.text'].success.count,1);
    assert.equal(r.observedUnionMs,120);
    assert.equal(r.transport.intervalUnionMs,65);
    assert.throws(() => conferenceTimingReport(rows,[first,first]),/重复/);
});
