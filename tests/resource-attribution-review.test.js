'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { compareResourceAttribution } = require('../scripts/lib/reader-resource-binding');
const url = 'https://github.com/org/project';
function check(sourceText, update = {}) {
    const sourceSha256 = require('node:crypto').createHash('sha256').update(sourceText).digest('hex');
    return compareResourceAttribution({ paperId:'test-v1', sourceText, sourceSha256,
        resource:{originalUrl:url,type:'third_party'}, ...update });
}
test('同址保留每个原句，正文证据不能被探测结果替代', () => {
    const source = 'Heading\nCode — ' + url + '\nOur code and dataset are available at ' + url;
    const r = check(source);
    assert.deepEqual(r.mentions.map(m=>m.line), [2,3]);
    assert.deepEqual(r.roles,['code','dataset']);
    assert.equal(r.owner,'author');
    assert.equal(r.rejectThirdPartyReplay,true);
    assert.ok(r.mentions.every(m=>source.includes(m.quote)));
    assert.equal(check(url,{probe:{ok:true,url,hasCodeFiles:true}}).owner,'unresolved');
    assert.throws(()=>check(source,{sourceSha256:'bad'}));
});
test('引用依赖、同名长地址、撤回和混合归属', () => {
    assert.equal(check('Baseline model: '+url).owner,'third_party');
    assert.equal(check('Code — '+url+'-other').mentions.length,0);
    assert.notEqual(check('We will release our code at '+url).owner,'author');
    assert.equal(check('Code — '+url+'\n\nBaseline model: '+url).owner,'unresolved');
    assert.equal(check('We introduce a dataset22\n 2\nThe dataset can be found at '+url).mentions[0].footnote,'2');
});
