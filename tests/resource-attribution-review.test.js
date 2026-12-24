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

// 同址数字脚注的窄归属修正：只在已有第一方同型作者锚点、脚注无独立资源
// facet、且唯一第三方信号是泛化 “we use/adopt/evaluate” 时继承作者归属。
// 强第三方证据、混合归属、无锚点、不同资源类型以及原文未发布承诺仍拒绝。
const codeResource = { originalUrl: url, type: 'code', origin: 'paper_source' };
test('作者页首Code徽标与同址数字脚注：弱generic上下文不覆盖明确作者归属', () => {
    const source = 'Project report\n Project Team\n Code: ' + url +
        '\n...\nour GitHub repository1 provides an optional reference pipeline.\n ...\nWe adopt interleaved decimal\n 1' + url;
    const r = check(source, { resource: codeResource });
    assert.deepEqual(r.mentions.map(m => [m.line, m.footnote, m.owner, m.third, m.roles]), [
        [3, null, 'author', false, ['code']],
        [8, '1', 'author', false, []]
    ]);
    assert.equal(r.owner, 'author');
    assert.equal(r.review, 'check-facets');
    assert.equal(r.mentions.length, 2);
    assert.ok(r.mentions.every(m => source.includes(m.quote)));
});
test('弱generic数字脚注仅在先前有明确作者同型资源锚点时继承', () => {
    const anchored = 'Code — ' + url + '\nWe adopt interleaved decimal\n 1' + url;
    assert.equal(check(anchored, { resource: codeResource }).owner, 'author');
    const unanchored = 'We adopt interleaved decimal\n 1' + url;
    assert.equal(check(unanchored, { resource: codeResource }).owner, 'third_party');
});
test('baseline、third-party、prior work、their code等强第三方归属仍拒绝混合作者', () => {
    for (const line of ['Baseline model: ' + url, 'We adopt a baseline implementation at ' + url,
        'We evaluate third-party code from ' + url, 'We adopt prior work at ' + url,
        'Their code is available at ' + url]) {
        assert.equal(check(line, { resource: codeResource }).owner, 'third_party', line);
    }
    const mixed = 'Code — ' + url + '\nBaseline model: ' + url;
    assert.equal(check(mixed, { resource: codeResource }).owner, 'unresolved');
    const strongFootnote = 'Code — ' + url + '\nWe adopt a baseline implementation from prior work.1\n 1' + url;
    assert.equal(check(strongFootnote, { resource: codeResource }).owner, 'unresolved');
});
test('无数字脚注的普通同址混用仍按原规则拒绝', () => {
    assert.equal(check('Code — ' + url + '\n\nWe adopt ' + url, { resource: codeResource }).owner, 'unresolved');
    assert.equal(check('Code — ' + url + '\n\nBaseline model: ' + url, { resource: codeResource }).owner, 'unresolved');
});
test('第三方resource、不同facet、脚注自带资源角色及未发布措辞均不继承', () => {
    const text = 'Code — ' + url + '\nWe adopt interleaved decimal\n 1' + url;
    assert.equal(check(text, { resource: { originalUrl: url, type: 'third_party', origin: 'paper_source' } }).owner, 'unresolved');
    assert.equal(check('Model weights — ' + url + '\nWe adopt interleaved decimal\n 1' + url, { resource: codeResource }).owner, 'unresolved');
    assert.equal(check('Code — ' + url + '\nWe adopt this code.1\n 1' + url, { resource: codeResource }).owner, 'unresolved');
    const deferred = 'We will release our code at ' + url + '\nWe adopt interleaved decimal\n 1' + url;
    assert.equal(check(deferred, { resource: codeResource }).owner, 'unresolved');
});
