'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPrompt } = require('../scripts/utils');
const { readDeclaredPromptEvidenceBytes } = require('../scripts/lib/prompt-evidence');
const { teachingFeedback } = require('../scripts/lib/reader-ordinal-format');

// Digest of the last file before the teaching changes, including its prose outside the fence.
const prior = [
    ['deep-analysis', 'a04274f06257c3cbc76e98994d2d23f7555c5cf0285e12a3cc43ba17cdc918df', '恰好相等'],
    ['gap-fill', '188fe2f0db041290d5c022466f6b0f461839e84393e54175cc1d814700d82a0d', '误引的增量'],
    ['structure-repair', '9babe79d45ee44f6d29dd4feb6b5c022336c8d1eca272482cb4b10cc9a39023c', '未授权章节'],
    ['method-fill', '3e1dd6c5e204c7a0df2f852fc061ce3687c2f052b97a898d5c800bd96bf8ca25', '反向采样步长'],
    ['table-fill', '632dca7a7f1505a559f6b4aea5ceb70f7ae4879b27ff06415f35e24f9444b270', '首条测量数据'],
    ['core-summary-repair', '0e152a23c18547c37db985532bff6c187ab3aadf539020e1772be8e1c24eb28a', '合并的比例'],
    ['api-reader-article', '7df2c3de423ca4e65df677d7937655fb4e3e1de0d3c0bf11c6555631e58e6b17', '缺少对应像素'],
    ['api-reader-repair', 'f56e9e5c581ce6a873532b6027963f8c0af04ff736c49d31921e7e2023af29a9', '只在授权节点'],
];
test('首围栏含分工要求，旧模板可按原字节重读，参数集合不变', () => {
    for (const [name, originalFileSha256, phrase] of prior) {
        const path = 'prompts/current/' + name + '.md';
        const old = readDeclaredPromptEvidenceBytes(path, originalFileSha256).toString('utf8');
        const fence = old.match(/^(`{3,}|~{3,})(?:text)?\r?\n([\s\S]*?)\r?\n\1/m)[2];
        const vars = Object.fromEntries([...fence.matchAll(/\{([a-zA-Z_]\w+)\}/g)]
            .map(([, key]) => [key, 'BOUND_' + key]));
        const legacy = loadPrompt(path, vars, { originalFileSha256 });
        const current = loadPrompt(path, vars);
        assert.ok(current.includes(phrase), name);
        assert.ok(!legacy.includes(phrase), name);
        assert.doesNotMatch(current, /\{[a-zA-Z_]\w+\}/);
        for (const value of Object.values(vars)) assert.ok(current.includes(value), name + value);
    }
});
test('给普通正文修补说明计算边界，不向纯表格、图注或空目标追加教学任务', () => {
    assert.equal(teachingFeedback([]), '');
    for (const path of ['/tableBindings/0', '/figurePlacements/0', '/formulaBindings/1']) {
        assert.equal(teachingFeedback([{path}]), '');
    }
    const notice = teachingFeedback([{path:'/sections/1/body'}]);
    assert.match(notice, /许可节点/);
    assert.match(notice, /阈值相等/);
    assert.match(notice, /缺少依据的数值不得补写/);
});
