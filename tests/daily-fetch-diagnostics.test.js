'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {replayWindows, watchPublished} = require('../scripts/lib/daily-fetch-diagnostics');
const id = '2612.13797';
function batch(day, since, until, papers, hf = []) {
    const entry = papers => ({ status:'complete', papers, health:{provider:{window:{covered:true},continuity:{expectedId:id,encounterVerified:true}}}});
    const batch = {batchId:day, batchDate:day, rawPapersSha256:'r', fetchSourcesSha256:'s'};
    return { checkpoint:{...batch, categoryOrder:['x','y'],arxiv:{x:entry(papers),y:entry(papers)},huggingface:entry(hf),
        fetchBoundary:{since,until,continuity:{originalSince:'2026-12-10',witnesses:{arxiv:['x','y'].map(categoryId=>({categoryId,published:'2026-12-09'}))}}}},
        raw:{...batch,papers},selected:{...batch,papers}};
}

test('共同窗口找回两类同篇，已发布版本只记录，不改变候选', () => {
    const p={arxivId:id+'v2',published:'2026-12-08T16:06:55Z',abstract:'method'};
    const a=batch('09','2026-12-06','2026-12-10',[]);
    const b=batch('11','2026-12-08','2026-12-11',[p]);
    const before=structuredClone(b);
    const result=replayWindows([a,b])[1];
    assert.deepEqual(result.cut,[{id,seenEarlier:false}]);
    assert.deepEqual(result.localWitness,[id]);
    assert.deepEqual(result.crossListed,[{id,categories:['x','y']}]);
    assert.deepEqual(b,before);
    const revisions=watchPublished(new Map([[id,'1']]));
    revisions.observe(p,'x'); revisions.observe({...p,arxivId:id+'v1'},'x');
    assert.deepEqual(revisions.rows(),[{id,version:'2',prior:'1',source:'x',reason:'newerRevision'}]);
    b.checkpoint.huggingface.papers.push({...p,abstract:'method with sound'});
    assert.equal(replayWindows([a,b])[1].differences[0].reason,'arxivPriority');
    assert.deepEqual(replayWindows([a,b])[1].cut,[]);
    b.checkpoint.arxiv.x.health.provider.continuity.encounterVerified=false;
    assert.throws(()=>replayWindows([a,b]),/来源覆盖/);
});
