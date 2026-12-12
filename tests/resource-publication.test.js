'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { publicationFacts } = require('../scripts/lib/resource-publication');
const { publicationScore } = require('../scripts/lib/publication-score');
const policy = require('../config/scoring-rubric.json').publicationPolicy;
const hash = require('node:crypto').createHash('sha256').update('source').digest('hex');
const item = (type, availability='available') => ({ type, originalUrl:'https://example.org/'+type, availability });
const probe = r => ({url:r.originalUrl, ok:true, hasCodeFiles:r.type==='code',
    hasDatasetFiles:r.type==='dataset',hasWeightFiles:r.type==='model'});
function decide(resources, type='方法研究', promise=null, probes=resources.map(probe)) {
    return publicationScore(type, {resources,sourceTextSha256:hash}, 'source', probes,promise,()=>true);
}
test('按资源状态裁决，承诺、试听与占位不能互换',()=>{
    assert.equal(decide([item('demo')]).score,1.5);
    for (const type of ['third_party','reproduction']) assert.equal(decide([item(type)]).score,0);
    assert.equal(decide([item('demo','unavailable')]).score,0);
    assert.equal(decide([item('demo','temporarily_unreachable')]).score,0);
    const empty=[{...probe(item('code')),hasCodeFiles:false,placeholderSuspected:true}];
    assert.equal(decide([item('code')],'方法研究',null,empty).score,0);
    assert.equal(decide([item('code')],'方法研究',{},empty).score,3);
    for (const probes of [[],[{...empty[0],treeTruncated:true}], [{...probe(item('code')),gated:true}]])
        assert.throws(()=>decide([item('code')],'方法研究',null,probes),{code:'PUBLICATION_EVIDENCE_REVIEW'});
    assert.equal(publicationFacts(item('code'), [probe(item('model'))]).status,'unknown');
});
test('七类核心集合和文档证据决定档位，数据集不代替评测代码',()=>{
    assert.equal(decide([item('dataset')],'数据集与基准').score,6);
    for (const [type, sets] of Object.entries(policy.requiredAlternatives)) for (const keys of sets) {
        const resources=keys.map(k=>item(k));
        assert.equal(decide(resources,type).score,8);
        resources[0].documentationEvidence={completeness:'complete',capabilities:{installation:true,inference:true,fineTuning:true}};
        assert.equal(decide(resources,type).score,10);
    }
});
