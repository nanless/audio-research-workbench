'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sectionRanges, changedProtectedSections, extractAnalysisSection } = require('../scripts/lib/analysis-section-titles');
const { mergeSectionByTitle, extractSectionByTitle } = require('../scripts/lib/public-resource-probe');
const { parseAnalysis } = require('../scripts/utils');
const { emptyAnalysisSections, REQUIRED_ANALYSIS_SECTIONS: titles, validateTopLevelSectionContract, hashAnalysisWithMaskedCoreSummary } = require('../scripts/analysis-contract');
const { validAnalysisText } = require('./valid-analysis-fixture');
const clean = validAnalysisText().replace('## 毒舌点评', '## 论文评价');

test('same-level sections respect fenced examples, nested headings, CRLF and exterior bytes', () => {
    for (const [name, field] of [['方法概述和架构','architecture'], ['实验结果','results']]) {
        for (const newline of ['\n','\r\n']) {
            const old = ['输入。','### 编码器','旧值 8 kHz。','~~~text','## 实验结果','~~~','### 解码','末尾。'].join(newline);
            const input = mergeSectionByTitle(clean.replaceAll('\n',newline),name,old);
            assert.equal(sectionRanges(input).length,13);
            assert.equal(extractSectionByTitle(input,name),old);
            assert.ok(parseAnalysis(input)[field].includes('末尾。'));
            const fixed = mergeSectionByTitle(input,name,'新值 16 kHz。');
            assert.equal(fixed,input.replace(old,'新值 16 kHz。'));
        }
    }
});
test('empty body is different from a missing heading or a statement of non-disclosure', () => {
    assert.equal(titles.length,13);
    for (const name of titles) {
        assert.deepEqual(emptyAnalysisSections(mergeSectionByTitle(clean,name,'')),[name]);
        assert.deepEqual(emptyAnalysisSections(mergeSectionByTitle(clean,name,'原文未说明。')),[]);
        assert.ok(validateTopLevelSectionContract(clean.replace('## '+name+'\n','')));
        assert.ok(validateTopLevelSectionContract(clean+'\n## '+name+'\n正文'));
    }
    assert.equal(validateTopLevelSectionContract(validAnalysisText()),null);
});
test('table repair may not silently rewrite an unrelated chapter', () => {
    const t = mergeSectionByTitle(clean,'实验结果','正确结果。');
    assert.deepEqual(changedProtectedSections(clean,t,['实验表格: 列数'],titles),[]);
    assert.deepEqual(changedProtectedSections(clean,mergeSectionByTitle(t,'细节详述','新增设备。'),['实验表格: 列数'],titles),['细节详述']);
});

test('mergeSectionByTitle preserves leading blank line after ## 核心摘要 so masked structure hash stays invariant', () => {
    const withBlank = clean.replace('## 核心摘要\n', '## 核心摘要\n\n');
    const merged = mergeSectionByTitle(withBlank, '核心摘要', '**问题与瓶颈：** 更新后的核心摘要正文。');
    assert.match(merged, /## 核心摘要\n\n\*\*问题与瓶颈：\*\* 更新后的核心摘要正文。/);
    assert.equal(hashAnalysisWithMaskedCoreSummary(merged), hashAnalysisWithMaskedCoreSummary(withBlank));
    // 无前导空行时不凭空插入空行，保持单换行原样。
    const mergedNoBlank = mergeSectionByTitle(clean, '核心摘要', '**问题与瓶颈：** 单换行核心摘要。');
    assert.match(mergedNoBlank, /## 核心摘要\n\*\*问题与瓶颈：\*\* 单换行核心摘要。/);
    assert.equal(hashAnalysisWithMaskedCoreSummary(mergedNoBlank), hashAnalysisWithMaskedCoreSummary(clean));
    // 空内容仍按空节处理。
    assert.deepEqual(emptyAnalysisSections(mergeSectionByTitle(withBlank, '核心摘要', '')), ['核心摘要']);
});
