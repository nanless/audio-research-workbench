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

const beforeComparisonReview = {
    primaryAnalysis: 'deef57714c4c4818de3e968420940611df5d6bf9291b1a3b35155d1d805e21b7',
    revision: '7f998bbfe230715740b5d4101097769ca0598c9b147cad78a99505899d99b937',
    tableRepair: 'bed829582c462ef70ba6dcd0dbbfd86e9b163edd9979f0c0fb9c2ccfd2cec87a',
    apiReaderArticle: '75f734fb8781279407c92dd46a5db6484b2744adfab32f18e19fe2cc57597ee4',
    apiReaderRepair: '1a9e0042e488ac570099a29a741954bd434d7c66cb094cc50c31363b77ffd085'
};

test('比较口径修订保留输入顺序和输出协议，旧首围栏可由同路径声明冷读', () => {
    const versions = require('../scripts/lib/prompt-contracts');
    const evidence = require('../scripts/lib/prompt-evidence');
    const history = require('../scripts/lib/prompt-history');
    const codec = require('../scripts/lib/protocol-codec');
    const slots = text => [...text.matchAll(/\{([A-Za-z_]\w*)\}/g)].map(m => m[1]);
    for (const [stage, originalFileSha256] of Object.entries(beforeComparisonReview)) {
        const file = versions.currentTextStagePromptPath(stage);
        const old = readDeclaredPromptEvidenceBytes(file, originalFileSha256);
        const template = history.promptTemplateSha256(old.toString());
        const restored = evidence.declaredPromptTemplateEvidence(file, template);
        assert.equal(restored.fileSha256, originalFileSha256, stage);
        assert.deepEqual(restored.bytes, old);
        assert.notEqual(history.promptTemplateSha256(evidence.readPromptEvidenceBytes(file).toString()), template);
        const before = loadPrompt(file, {}, { originalFileSha256 });
        const now = loadPrompt(file, {});
        assert.deepEqual(slots(now), slots(before), stage);
        assert.deepEqual(now.match(/^## .+$/gm), before.match(/^## .+$/gm), stage);
        if (stage.startsWith('apiReader')) {
            const example = text => JSON.parse(text.match(/^\{"contract".+\}$|^\{\n  "contract"[\s\S]*?^\}$/m)[0]);
            const contract = stage === 'apiReaderArticle' ? 'reader-draft' : 'reader-node-patch';
            const sample = example(now);
            assert.ok(codec.isCurrentHeader(sample, contract), stage);
            const previous = example(before);
            assert.deepEqual(Object.keys(sample), Object.keys(previous));
            if (stage === 'apiReaderArticle') {
                assert.deepEqual(Object.keys(sample.implementationSpecs), Object.keys(previous.implementationSpecs));
            } else assert.deepEqual(sample, previous);
            assert.equal(JSON.parse(now.match(/例如 ("\\\\\(x\\\\\)")/)[1]), '\\(x\\)');
        }
    }
});

test('首写和审校按分母与子组解释比较，规格和补丁保留来源边界', () => {
    const read = name => loadPrompt('prompts/current/' + name + '.md', {});
    const main = read('deep-analysis'), revision = read('gap-fill'), table = read('table-fill');
    const article = read('api-reader-article'), repair = read('api-reader-repair');
    for (const text of [main, revision, table, article, repair]) {
        assert.match(text, /分母/);
        assert.match(text, /反例|逆向|反向|例外/);
        assert.match(text, /多(?:个条件|个因素|因素).*同.*变/);
    }
    for (const text of [main, revision, article, repair]) {
        assert.match(text, /模型名/);
        assert.match(text, /冻结/);
        assert.match(text, /附录/);
    }
    for (const text of [article, repair]) {
        assert.match(text, /所给材料未见附录/);
        assert.match(text, /25 个汉字/);
        assert.match(text, /950/);
    }
    assert.match(main, /全部错误数.*参考单位数/);
    assert.match(article, /不把表格和规格卡计入散文/);
    assert.match(article, /次数增加时占比仍可能下降/);
    assert.match(revision, /差值区间跨零/);
    assert.match(table, /缺标不能当零/);
    assert.match(repair, /原文已披露而草稿未展开/);
    assert.match(repair, /未授权的绑定与标记保持原样/);
});
