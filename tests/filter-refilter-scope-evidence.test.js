'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const pipeline = require('../scripts/fetch-papers.js');
const fullFetch = require('../scripts/full-fetch.js');
const { fixture } = require('./helpers/filter-scope-fixture');

const batchDate = '2026-12-28';
const omniLike = {
    arxivId: '2612.35524',
    title: 'Omni-Agent: Harnessing Agents for Any Modality',
    abstract: 'We present an open harness for arbitrary modalities including audio. It attaches perception operators and evaluates general capabilities.',
    categories: ['cs.CV', 'cs.AI']
};

function metadataDecision(related, reason = '模型只读元数据的决定') {
    return { related, reason, rawResponse: JSON.stringify({ related, reason }),
        parseSource: 'conclusion_line', retryable: false, fallback: false };
}

test('CLI只为显式refilter开放全文证据开关且缺目标时拒绝', () => {
    assert.deepEqual(fullFetch.parseFullFetchArgs(['--date', batchDate, '--refilter', omniLike.arxivId,
        '--refilter-reason', '基于官方全文复核', '--refilter-scope-evidence']), {
        date: batchDate,
        refilterIds: [omniLike.arxivId],
        refilterReason: '基于官方全文复核',
        refilterScopeEvidence: true
    });
    assert.throws(() => fullFetch.parseFullFetchArgs(['--refilter-scope-evidence']), /必须与 --refilter/);
    assert.throws(() => fullFetch.parseFullFetchArgs(['--refilter', omniLike.arxivId, '--refilter-scope-evidence']),
        /指定论文复筛须提供有效的 arXiv ID 数组和非空复核原因/);
    assert.throws(() => fullFetch.parseFullFetchArgs(['--date', batchDate, '--refilter-reason', '原因',
        '--refilter-scope-evidence']), /指定论文复筛须提供有效的 arXiv ID 数组和非空复核原因/);
});

test('普通筛选对同一篇音频仅在摘要泛举的论文仍走元数据，不抓官方全文也不附证据', async t => {
    fixture(t);
    const before = JSON.stringify(omniLike);
    const route = require('../scripts/lib/daily-filter-prefilter.js').evaluateDailyFilterPrefilter(omniLike);
    assert.equal(route.pass, true);
    assert.equal(route.requiresScopeEvidence, false, '该论文正常路由本来不需要补证，是本回归的前提');
    const counts = { text: 0, pdf: 0, model: 0 };
    let prompt = '';
    let decisions;
    const selected = await pipeline.filterPapersWithLLM([omniLike], {
        batchSize: 1,
        delayBetweenBatches: 0,
        useKeywordPreFilter: true,
        decisionMetadata: { batchDate, filterModel: 'local-test-model',
            filterPromptHash: fullFetch.getFilterPromptHash() },
        decisionOptions: {
            scopeSourceOverrides: {
                fetchText: async () => { counts.text++; throw new Error('普通元数据路由不得抓全文'); },
                fetchPdf: async () => { counts.pdf++; throw new Error('普通元数据路由不得抓全文'); }
            },
            filterConfig: { endpoint: 'https://example.invalid/v1', key: 'local-test', model: 'local-test-model' },
            requestFn: async (url, endpoint, model, body) => {
                counts.model++;
                prompt = body.messages[0].content;
                return { statusCode: 200, body: { choices: [{ message: {
                    content: '{"related":true,"reason":"仅摘要路由的本地响应"}'
                }, finish_reason: 'stop' }] } };
            }
        },
        onBatchComplete: async snapshot => { decisions = snapshot.decisions; }
    });
    assert.equal(selected.length, 1);
    assert.deepEqual(counts, { text: 0, pdf: 0, model: 1 });
    assert.doesNotMatch(prompt, /<official-paper-scope>/);
    const savedDecision = decisions[omniLike.arxivId];
    assert.ok(savedDecision, '正常元数据路由必须保存正式决定');
    assert.equal(savedDecision.related, true);
    assert.equal(savedDecision.filterScopeEvidence, undefined);
    assert.equal(savedDecision.inputSha256, pipeline.buildFilterInputSha256(omniLike));
    assert.equal(JSON.stringify(omniLike), before, '候选对象不得被原地写入证据');
});

test('显式全文复筛参数只接受当前候选ID且不会自动改普通路由', async t => {
    fixture(t);
    let calls = 0;
    const options = {
        batchSize: 1,
        delayBetweenBatches: 0,
        useKeywordPreFilter: true,
        decisionMetadata: { batchDate, filterModel: 'local-test-model',
            filterPromptHash: fullFetch.getFilterPromptHash() },
        decisionFn: async () => { calls++; return metadataDecision(false); }
    };
    await assert.rejects(pipeline.filterPapersWithLLM([omniLike], {
        ...options, refilterScopeEvidenceIds: ['2612.99999']
    }), /不在本次候选集合/);
    assert.equal(calls, 0);
    await assert.rejects(pipeline.filterPapersWithLLM([omniLike], {
        ...options, refilterScopeEvidenceIds: '2612.35524'
    }), /必须是论文 ID 数组/);
    assert.equal(calls, 0);
});
