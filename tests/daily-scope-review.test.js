'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {simulate, signals} = require('../scripts/lib/daily-scope-review');
const {buildFilterInputSha256} = require('../scripts/lib/filter-input-contract');
const {assess} = require('../scripts/audit-filter-scope');
const fixtures = require('./fixtures/filter-scope/cases.json');

test('combined cues initiate review without awarding a positive decision', () => {
    const paper={title:'Ambient scribing',abstract:'Physicians recorded 20 consultations. An assistant transcribes patient conversation.',categories:['cs.HC']};
    const decision={related:false,parseSource:'keyword_prefilter',inputSha256:buildFilterInputSha256(paper)};
    const result=simulate(paper,decision);
    assert.equal(result.action,'reviewEvidence');
    assert.equal(result.needsSource,true);
    assert.equal(result.newlyProposedForModel,false);
    assert.equal(decision.related,false);
    assert.equal(simulate({...paper,isWithdrawn:true},decision),null);
    assert.throws(()=>simulate(paper,decision,'borrowed text'));
    for (const negative of ['Clinical notes and a recorded patient outcome','Transcription factor',
        'ASR attack success rate', 'Piano bench localization', 'We transcribe the chart to Markdown']) {
        assert.deepEqual(signals(negative),[]);
    }
    for (const positive of ['ASR refinement improves word error rate','Speech rate affects interruptions',
        'Recover MusicXML and pitch']) assert.equal(signals(positive).length,1);
});

test('frozen review counts both directions without duplicating a dated paper', () => {
    assert.equal(new Set(fixtures.map(r=>r.key)).size,fixtures.length);
    for (const [group,count] of Object.entries({stratified:24,weakCue:16,paired:8})) {
        assert.equal(fixtures.filter(r=>r.groups.includes(group)).length,count);
    }
    const packet={packets:[{token:'t'}]};
    const form=(reviewer,verdict)=>({reviewer,rows:[{token:'t',verdict,input:'speech',variable:'speech rate',metric:'interruptions',evidence:'abstract'}]});
    assert.throws(()=>assess(packet,[form('a','include'),form('a','include')]));
    assert.throws(()=>assess(packet,[form('a','include'),{reviewer:'b',rows:[]}]));
    assert.equal(assess(packet,[form('a','include'),form('b','exclude')])[0].needsAdjudication,true);
    assert.equal(assess(packet,[form('a','uncertain'),form('b','uncertain')])[0].needsAdjudication,true);
});

test('anonymous review keeps scientific metrics and removes byline, addresses and links',()=>{
    const {redact} = require('../scripts/audit-filter-scope');
    const source = {title:'A study',abstract:'A. Author 2612.12345v2 https://example.org',
        excerpt:'Study\nA. Author\nAbstract\nR@K and GrF1@θ\n1University of Somewhere\nContact: author@example.org\n1 Introduction'};
    const output = redact(source,['A. Author']);
    assert.doesNotMatch(JSON.stringify(output),/A\. Author|2612\.12345|https:|example\.org|University/);
    assert.match(output.excerpt,/R@K and GrF1@θ/);
    assert.match(output.excerpt,/Introduction/);
    assert.throws(()=>redact({...source,excerpt:'No clear heading'}));
});
