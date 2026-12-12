'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const links=require('../scripts/lib/research-links');

test('a paper link requires a review, preserves threshold hits and can be revoked',()=>{
    const left={identity:'arxiv:2610.04180v1',title:'MOV-AAD',authors:['A. Author'],sourceSha256:'a'.repeat(64),accepted:true,page:'daily',score:6.5};
    const right={identity:'conference:interspeech:2026:conference-paper-id:he26g_interspeech',
        title:'Mov-AAD',authors:['A Author'],sourceSha256:'b'.repeat(64),accepted:true,page:'conference',score:8.2};
    const pair=links.propose(left,right),key=pair.evidenceSha256;
    assert.equal(pair.sameAuthors,true);
    assert.equal(links.summarize([pair]).matchedResearchCount,2);
    const first={evidenceSha256:key,action:'confirm',previous:null,reviewer:'fixture',reason:'same public project'};
    const confirmed=links.summarize([pair],{[key]:[first]});
    assert.equal(confirmed.matchedResearchCount,1);
    assert.deepEqual(confirmed.rows[0].hits.map(x=>x.page),['conference']);
    const revoke={...first,action:'revoke',previous:links.digest(first),reason:'changed evidence'};
    assert.equal(links.summarize([pair],{[key]:[first,revoke]}).matchedResearchCount,2);
    assert.throws(()=>links.summarize([pair],{[key]:[revoke]}));
    assert.throws(()=>links.summarize([{...pair,left:{...left,sourceSha256:'c'.repeat(64)}}]));
    assert.equal(links.propose(left,{...right,authors:['Other Author']}).sameAuthors,false);
    assert.equal(links.propose(left,{...right,title:'New title'}),null);
    assert.equal(links.titleKey('Foo $360^\\circ$ bar'),links.titleKey('foo 360° bar'));
});
