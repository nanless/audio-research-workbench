'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { publicationFacts } = require('../scripts/lib/resource-publication');
const { publicationScore } = require('../scripts/lib/publication-score');
const policy = require('../config/scoring-rubric.json').publicationPolicy;
const hash = require('node:crypto').createHash('sha256').update('source').digest('hex');
const item = (type, availability='available') => ({
    type,
    originalUrl: type === 'model' ? 'https://huggingface.co/AudioLab/Model'
        : type === 'dataset' ? 'https://huggingface.co/datasets/AudioLab/Data'
        : type === 'code' ? 'https://github.com/AudioLab/Code'
        : 'https://example.org/' + type,
    availability
});
const probe = r => ({url:r.originalUrl, ok:true, hasCodeFiles:r.type==='code',
    hasDatasetFiles:r.type==='dataset',hasWeightFiles:r.type==='model'});
function decide(resources, type='方法研究', promise=null, probes=resources.map(probe)) {
    return publicationScore(type, {resources,sourceTextSha256:hash}, 'source', probes,promise,()=>true);
}
test('按资源状态裁决，承诺、试听、受控、未支持主机与占位不能互换',()=>{
    assert.equal(decide([item('demo')]).score,1.5);
    for (const type of ['third_party','reproduction']) assert.equal(decide([item(type)]).score,0);
    assert.equal(decide([item('demo','unavailable')]).score,0);
    assert.equal(decide([item('demo','temporarily_unreachable')]).score,0);
    const empty=[{...probe(item('code')),hasCodeFiles:false,placeholderSuspected:true}];
    assert.equal(decide([item('code')],'方法研究',null,empty).score,0);
    assert.equal(decide([item('code')],'方法研究',{},empty).score,3);
    // Supported host with missing probe or truncated tree still fails closed with PUBLICATION_EVIDENCE_REVIEW
    for (const probes of [[],[{...empty[0],treeTruncated:true}],[{...probe(item('code')),ok:false}]])
        assert.throws(()=>decide([item('code')],'方法研究',null,probes),{code:'PUBLICATION_EVIDENCE_REVIEW'});
    assert.throws(()=>decide([item('code','temporarily_unreachable')],'方法研究',null,[]),{code:'PUBLICATION_EVIDENCE_REVIEW'});
    assert.equal(publicationFacts(item('code'), [probe(item('model'))]).status,'unknown');
    // Restricted (gated) repo degrades honestly without crashing: 0 open-source score credit
    const gatedRes = decide([item('code')],'方法研究',null,[{...probe(item('code')),gated:true}]);
    assert.equal(gatedRes.score,0);
    assert.match(gatedRes.reason,/受控访问/);
    assert.equal(decide([item('code')],'方法研究',{},[{...probe(item('code')),gated:true}]).score,3);
    // Unsupported external host (e.g. github.io / modelscope / anonymous.4open.science / HF collections) degrades honestly: 0 credit
    for (const url of [
        'https://yuxinokk.github.io/MIME',
        'https://anonymous.4open.science/r/vibrics-523B/',
        'https://modelscope.cn/models/Org/Model',
        'https://huggingface.co/collections/org/suite'
    ]) {
        const res = { type: 'code', originalUrl: url, availability: 'available' };
        assert.equal(publicationFacts(res, []).status, 'unverified-host');
        const out = decide([res], '方法研究', null, []);
        assert.equal(out.score, 0);
        assert.match(out.reason, /暂不支持文件级核验/);
    }
});
test('HF 模型链接已有持久 401/404 证据可按 unavailable 继续评分，未记录超时仍拒且不得记可用',()=>{
    const model = item('model', 'temporarily_unreachable');
    for (const status of [401, 404]) {
        const out = decide([model], '方法研究', null, [{ url: model.originalUrl, ok: false, status }]);
        assert.equal(out.score, 0, '持久不可用不得改写为已开源或可用');
        assert.doesNotMatch(out.reason, /已核实|已开源|可访问/);
    }
    for (const probes of [
        [],
        [{ url: model.originalUrl, ok: false, status: null, error: 'ETIMEDOUT' }],
        [{ url: model.originalUrl, ok: false, status: 401, retryable: true }],
        [{ url: model.originalUrl, ok: false, status: 401 }, { url: model.originalUrl, ok: false, status: null }]
    ]) {
        assert.throws(() => decide([model], '方法研究', null, probes), { code: 'PUBLICATION_EVIDENCE_REVIEW' });
    }
    // 相同证据若指向其他资源类型，不自动放宽。
    const code = item('code', 'temporarily_unreachable');
    assert.throws(() => decide([code], '方法研究', null,
        [{ url: code.originalUrl, ok: false, status: 401 }]), { code: 'PUBLICATION_EVIDENCE_REVIEW' });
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
