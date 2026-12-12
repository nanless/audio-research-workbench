'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const contract = require('../scripts/lib/reader-contract');
const format = require('../scripts/lib/reader-record-format');
test('new structured writing retains the floor across all source lengths; replay keeps its original rule', () => {
    for (const [sourceTextChars, legacy] of [[17999,3200],[18000,3800],[44999,3800],[45000,5000]]) {
        const options = {profile:format.INTEGRATED,editorialProfile:format.STRUCTURED_EDITORIAL,sourceTextChars};
        assert.equal(contract.readerRequirements(options).minimumChineseChars,legacy);
        const current = {...options,newWriting:true};
        assert.equal(contract.readerRequirements(current).minimumChineseChars,5000);
        assert.match(contract.buildReaderContractNotice(current),/5000–18000/);
    }
});
test('post-assembly prose floor excludes tables and captions', () => {
    for (const total of [4999,5000,18000,18001]) {
        const call = () => contract.validateNewReaderLength('甲'.repeat(total), 5, 'source');
        if (total===5000 || total===18000) assert.equal(call().total,total);
        else assert.throws(call,/5000-18000/);
    }
    for (const sections of [4,10]) assert.throws(()=>contract.validateNewReaderLength('甲'.repeat(5000),sections,'x'));
    const padded = '甲'.repeat(4499)+'\n|乙|'.repeat(501);
    assert.throws(()=>contract.validateNewReaderLength(padded,5,'x'));
    assert.equal(contract.validateNewReaderLength('甲'+padded,9,'x').prose,4500);
});
test('first request, repair and signed replay use the selected source-length rule', () => {
    const deep = require('../scripts/deep-analyzer');
    const repair = require('../scripts/lib/reader-repair');
    const codec = require('../scripts/lib/protocol-codec');
    const draft = {
        ...codec.recordHeader('reader-draft', 'reader-draft'),
        readerTitle: '短来源的篇幅检查', oneSentenceThesis:'定位短来源的修补预检与正式检查之间的差异。',
        conceptBridges:[], figurePlacements:[], tableBindings:[], formulaBindings:[],
        sections:[{kind:'problem', heading:'短来源的解释', body:'甲'.repeat(3793)}]
    };
    const sourceText = 'x'.repeat(16450);
    const notice = extra => deep.buildApiReaderMechanicalContract({sourceText,...extra}).mechanicalContract;
    for (const extra of [{}, {candidateDraft:draft}]) {
        assert.match(notice(extra), /5000–18000/);
        assert.match(notice(extra), /必须不少于 4500/);
    }
    assert.match(notice({signedRecoveryDraft:draft}), /3200–18000/);
    const estimate = newWriting => repair.collectDraftIssues(draft,null,{sourceText,newWriting})
        .find(i => i.code === 'reader_length_preflight');
    assert.equal(estimate(false), undefined);
    assert.match(estimate(true).message, /5000–18000/);
    const article = ['甲', '\ufeff|乙|', '\x85|丙|', ' ![丁](url)', '\u3000*论文图',
        '> **看图路径', '**戊 × 己：**', '庚'].join('\n');
    assert.deepEqual(contract.countReaderLength(article), {total:14,prose:3});
});
test('plan schema binds the length rule upstream even with matching selection and request policy', () => {
    const deep = require('../scripts/deep-analyzer');
    const codec = require('../scripts/lib/protocol-codec');
    const protocols = require('../scripts/lib/reader-stage-protocols');
    const current = protocols.currentPipeline();
    const previous = structuredClone(current);
    previous.article = codec.historicalHeader('beginner-researcher', format.INTEGRATED, format.PRE_LENGTH_PLAN_FP);
    const paper = {arxivId:'2612.05282v1',title:'Reader 篇幅版本'};
    const stage = {
        status:'complete',
        evidenceSelectionVersion:require('../scripts/lib/reader-visible-evidence').VERSION,
        promptTextContract:deep.currentPromptTextContract('apiReaderArticle'),
        repairPromptTextContract:deep.currentPromptTextContract('apiReaderRepair'),
        readerProtocols:current
    };
    const base = fields => deep.buildRecoveryFingerprints(paper,'测试原文',paper.arxivId,
        {stages:{apiReaderArticle:fields}}).apiReaderArticle;
    const before = JSON.stringify(previous);
    const old = base({...stage,readerProtocols:previous});
    assert.notEqual(base(stage),old);
    assert.equal(JSON.stringify(previous),before);
    assert.equal(format.planLengthPolicy(previous.article),null);
    assert.equal(format.planLengthPolicy(current.article),format.NEW_LENGTH_POLICY);
    assert.equal(format.currentNumeralEra(previous.article),true);
    assert.equal(format.currentNumeralEra(current.article),true);
    assert.deepEqual(format.draftHeaderForSavedPlan(current.article),
        format.draftHeaderForSavedPlan(previous.article));
    const draft = format.draftFormat(format.draftHeaderForSavedPlan(current.article));
    assert.deepEqual(format.compiledPlanHeader(draft,{newWriting:false}),previous.article);
    assert.deepEqual(format.compiledPlanHeader(draft,{newWriting:true}),current.article);
    const notice = deep.buildApiReaderMechanicalContract({
        sourceText:'x'.repeat(16450),signedRecoveryDraft:draft.header,
        signedLengthPolicy:format.planLengthPolicy(current.article)
    });
    assert.match(notice.mechanicalContract,/必须不少于 4500/);
});
