'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { filterCounts, filterTransports, normalizeLegacyFilterBreakdown } = require('../scripts/lib/daily-filter-counts');
const usage = require('../scripts/lib/llm-usage');

test('funnel partitions pending decisions, PDF 404 and reused model results', () => {
    const decisions=['keyword_prefilter','scope_body_audio_anchor_prefilter','official_pdf_404_skipped',
        'conclusion_line','format_repair:last_line'].map((parseSource,i)=>({parseSource,related:i===4}));
    decisions.push({related:null,retryable:true});
    const stats = filterCounts(7, decisions, 1);
    assert.deepEqual(stats.filterBreakdown,{keyword:1,body:1,modelAccept:1,modelReject:1,other:1,pending:2,reused:1});
    assert.equal(stats.llmDecided,4);
    assert.equal(stats.llmCandidates,6);
});

test('只有历史 pdf404:0 可归一化，非零跳过或其他多余字段仍拒绝', () => {
    const current = { keyword: 1, body: 1, modelAccept: 1, modelReject: 1, other: 1, pending: 2, reused: 1 };
    assert.deepEqual(normalizeLegacyFilterBreakdown({ ...current, pdf404: 0 }), current);
    assert.deepEqual(normalizeLegacyFilterBreakdown({ ...current, pdf404: 1 }), { ...current, pdf404: 1 });
    assert.deepEqual(normalizeLegacyFilterBreakdown({ ...current, extra: 0 }), { ...current, extra: 0 });
    assert.equal(normalizeLegacyFilterBreakdown(null), null);
});

test('physical requests pair by event id, not by decision count', () => {
    const context=usage.usageContext({stage:'dailyFilter', filterBatchId:'a'.repeat(16), unitId:'b'.repeat(64),contentAttempt:1});
    assert.equal(context.filterBatchId,'a'.repeat(16));
    const pair=(eventId,attempt,fields={})=>['request_started','request'].map(kind=>({
        ...context,eventId,kind,transportStarted:true,transportAttempt:attempt,...fields
    }));
    const events=[...pair('1',1),...pair('1',1),...pair('2',2),...pair('3',1,{contentAttempt:2}),
        pair('4',1)[0],pair('5',1,{transportStarted:false})[1],...pair('6',null),pair('7',1)[0],pair('7',2)[1]];
    assert.deepEqual(filterTransports(events),{sent:4,blocked:1,pending:1,ambiguous:1,missingAttempt:1,repairs:1,unassigned:0});
});

test('conflicting labels stay unresolved regardless of field order or fallback', async () => {
    const parse = require('../scripts/lib/filter-decision').parseFilterDecisionDetails;
    const fetcher = require('../scripts/fetch-papers');
    const conference = require('../scripts/lib/conference-filter');
    for (const source of ['结论：相关\n结论：不相关','结论：不相关\n结论：相关',
        '{"related":false,"decision":true}','{"decision":true,"related":false}',
        '{"related":true,"related":false}', '{"related":true}\n不相关', '结论：相关\nno']) {
        const d=parse(source);
        assert.equal(d.related,null);
        assert.equal(d.suggestedRelated,null);
        assert.throws(()=>conference.parseLlmDecisionText(source));
        let calls=0;
        await fetcher.repairMalformedFilterDecision(d,'p',async()=>{calls++;});
        assert.equal(calls,0);
    }
    assert.equal(parse('理由：原判断：相关。\n结论：不相关').related,false);
    assert.equal(parse('{"related":true,"decision":"yes"}').related,true);
    const result=await fetcher.repairMalformedFilterDecision(parse('论文只讨论文本，与声音无关。'),'p',async()=>'结论：相关');
    assert.equal(result.related,null);
    assert.match(result.rawResponse,/format-repair/);
});

test('daily usage assigns a cross-date filter transport to the terminal day once',()=>{
    const context={stage:'dailyFilter',paperId:'2612.10000',unitId:'a'.repeat(64),filterBatchId:'b'.repeat(16),transportAttempt:1};
    const end=usage.buildLlmUsageEvent({context,request:{},protocol:'openai',transportStarted:true,statusCode:200});
    const start={...end,kind:'request_started'};
    const pairingEvents=[start,end];
    assert.equal(usage.summarizeLlmUsage([start],{pairingEvents}).filterTransports.sent,0);
    assert.equal(usage.summarizeLlmUsage([end],{pairingEvents}).filterTransports.sent,1);
    assert.equal(usage.summarizeLlmUsage([start]).filterTransports.pending,1);
});
