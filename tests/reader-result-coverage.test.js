'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readerResultTableRequirement, validateReaderResultTableCoverage,
    compileReaderTableSelections } = require('../scripts/lib/reader-tables.js');

function sourceTables(caption = 'Table 1: Quantitative enhancement results across datasets') {
    const matrix = [['Model', 'OVRL', 'SIG'], ['Baseline', '3.09', '3.50'], ['Adapted', '3.14', '3.48']];
    return { tables: [{ ordinal: 1, caption, recoveryStatus: 'complete', sourceDomSha256: 'a'.repeat(64),
        matrix, headerRows: [0], bodyRows: [1, 2], cells: matrix.flatMap((row, rowIndex) => row.map((text, column) => ({
            row: rowIndex, column, rowspan: 1, colspan: 1, header: rowIndex === 0,
            text, sourceDomSha256: 'b'.repeat(64)
        }))) }] };
}
const markdown = '| Model | OVRL | SIG |\n| --- | --- | --- |\n| Baseline | 3.09 | 3.50 |\n| Adapted | 3.14 | 3.48 |';

test('结果表中的约数仍是测量值，配置和不足四格的数字不能充数', () => {
    const artifacts = sourceTables();
    const body = '| 比较 | 指标 | 增量 |\n|---|---|---|\n'
        + '| 滤波器 | SI-SNR | 约 1.2 dB 提升 |\n'
        + '| 滤波器 | SDR | 约 0.9 dB 提升 |\n'
        + '| 后处理 | SI-SNR | 约 11.5 dB 提升 |\n'
        + '| 后处理 | SDR | 约 10 dB 提升 |';
    assert.equal(validateReaderResultTableCoverage([{ kind: 'result', body }], artifacts).numericResultTables, 1);
    for (const invalid of [
        body.split('\n').slice(0, -1).join('\n'),
        body.replaceAll('约 ', '模型约 '),
        '| 配置 | A | B |\n|---|---|---|\n| 学习率 | 约 0.001 | 约 0.002 |\n| 批量大小 | 约 64 | 约 128 |'
    ]) assert.throws(() => validateReaderResultTableCoverage([{ kind: 'result', body: invalid }], artifacts), /主结果表覆盖不足/);
    assert.throws(() => validateReaderResultTableCoverage([{ kind: 'experiment_setup', body }], artifacts), /主结果表覆盖不足/);
});

test('结果表里按失败序列数与总数报告的定量结果计入测量值', () => {
    const artifacts = sourceTables();
    const body = '| Method | Family | Year | EuRoC ATE↓ | TUM fr1 ATE↓ |\n|---|---|---|---|---|\n'
        + '| ORB-SLAM [82] | Feature-based SLAM | 2015 | fails 2 / 11 | fails 6 / 9 |\n'
        + '| DSO [719] | Direct sparse odometry | 2017 | 0.601 | – |\n'
        + '| ORB-SLAM3 [736] | Feature-based SLAM | 2021 | fails 1 / 11 | fails 5 / 9 |\n'
        + '| DROID-SLAM [86] | Differentiable dense BA | 2021 | 0.022 | 0.038 |';
    assert.equal(validateReaderResultTableCoverage([{ kind: 'result', body }], artifacts).numericResultTables, 1);
});

test('只有明确的量化来源结果表题才触发额外的结果表要求', () => {
    assert.equal(readerResultTableRequirement(sourceTables()).minimumResultTables, 1);
    for (const caption of ['', 'Authors and affiliations', 'Training configuration results', 'Dataset statistics comparison']) {
        assert.equal(readerResultTableRequirement(sourceTables(caption)).minimumResultTables, 0);
    }
    const incomplete = sourceTables();
    incomplete.tables[0].recoveryStatus = 'partial';
    assert.equal(readerResultTableRequirement(incomplete).minimumResultTables, 0);
    assert.equal(readerResultTableRequirement({ tables: {} }).minimumResultTables, 0);
    const textOnly = sourceTables();
    textOnly.tables[0].matrix = [['Conclusion', 'Status'], ['Theorem', 'proved']];
    assert.equal(readerResultTableRequirement(textOnly).minimumResultTables, 0);
});

test('数据集表和配置表不能顶替 result 或 ablation 小节里的数字表', () => {
    const artifacts = sourceTables();
    const before = JSON.stringify(artifacts);
    assert.throws(() => validateReaderResultTableCoverage([
        { kind: 'training', body: markdown }, { kind: 'experiment_setup', body: markdown },
        { kind: 'result', body: 'Only a qualitative summary.' }
    ], artifacts), /主结果表覆盖不足/);
    assert.equal(validateReaderResultTableCoverage([{ kind: 'result', body: markdown }], artifacts).numericResultTables, 1);
    assert.equal(validateReaderResultTableCoverage([{ kind: 'ablation', body: markdown }], artifacts).numericResultTables, 1);
    assert.equal(JSON.stringify(artifacts), before);
});

test('先编译合法的原表选择，再检查结果覆盖', () => {
    const artifacts = sourceTables();
    const compiled = compileReaderTableSelections([{ kind: 'result', body: '[[TABLE_1]]' }], [
        { tableIndex: 1, selection: { sourceTableOrdinal: 1, sourceRows: [0, 1, 2], sourceColumns: [0, 1, 2] } }
    ], artifacts);
    assert.equal(validateReaderResultTableCoverage(compiled.sections, artifacts).numericResultTables, 1);
});

test('缺失的结果会一起诊断，修复既接受空的结果小节也接受表格绑定', () => {
    const { collectDraftIssues, buildRepairTargets } = require('../scripts/lib/reader-repair.js');
    const draft = { sections: [
        { kind: 'training', heading: 'Training', body: markdown },
        { kind: 'experiment_setup', heading: 'Data', body: markdown },
        { kind: 'result', heading: 'Results', body: 'Only qualitative conclusions.' }
    ], conceptBridges: [], figurePlacements: [], formulaBindings: [], tableBindings: [1, 2].map(tableIndex => ({
        tableIndex, sourceType: 'source_quotes', sourceTableOrdinal: null, cellBindings: [],
        sourceQuotes: ['Original source has the quoted result values.']
    })) };
    const issues = collectDraftIssues(draft, null, { structuredArtifacts: sourceTables() });
    assert.ok(issues.some(issue => issue.code === 'reader_result_table_missing'));
    const paths = buildRepairTargets(draft, issues).map(target => target.path);
    assert.ok(paths.some(value => value === '/sections/2/body' || value === '/sections/2'));
    assert.ok(paths.includes('/tableBindings/1'));
});

test('提示词约定在任何模型调用之前说明来源结果表要求', () => {
    const { buildReaderContractNotice } = require('../scripts/lib/reader-contract.js');
    assert.match(buildReaderContractNotice(readerResultTableRequirement(sourceTables())), /result 或 ablation 小节须呈现至少 1 张带数字的结果表/);
    assert.doesNotMatch(buildReaderContractNotice(readerResultTableRequirement({ tables: [] })), /result 或 ablation.*带数字的结果表/);
});


test('同格明确结果变化计为测量，日期型号与编号不能替代结果', () => {
    const body = '| 比较对象 | 结果比较 |\n| --- | --- |\n'
        + '| A | 从67.6到76.3，对照模型为75.9 |\n'
        + '| B | 从73.6到81.9 |\n'
        + '| C | 由5.1降至4.2 |\n'
        + '| D | 从88.75%提高到90.25% |';
    assert.equal(validateReaderResultTableCoverage([{kind:'result',body}],sourceTables()).numericResultTables,1);
    for (const value of ['从2024年到2025年','从2024-01-01到2025-01-01','从Model1到Model2','从1号到2号','从编号1到编号2']) {
        const invalid = body.replace(/(?:从|由)[^|\n]+/g,value+' ');
        assert.throws(()=>validateReaderResultTableCoverage([{kind:'result',body:invalid}],sourceTables()),/覆盖不足/,value);
    }
});

test('中文单位的实测值计为测量，年份编号与数量仍不能充数', () => {
    const artifacts = sourceTables();
    const positive = '| 条件 | 成功率 | 策略耗时 | 效率 |\n|---|---|---|---|\n'
        + '| 固定最好策略 | 70.45% | 14.51秒每场景 | 1.00倍 |\n'
        + '| 学出路由器 | 71.55% | 11.05秒每场景 | 1.33倍 |';
    assert.equal(validateReaderResultTableCoverage([{ kind: 'result', body: positive }], artifacts).numericResultTables, 1);
    const ratio = '| 测试床 | 参考 | 效率倍数 |\n|---|---|---|\n'
        + '| 代码 | 总是用Opus | 25.5倍 |\n| 文本 | 总是用GPT-4 | 7.1倍 |\n'
        + '| 图像 | 固定生成器 | 1.35× |\n| 机器人 | 固定策略 | 1.33倍 |';
    assert.equal(validateReaderResultTableCoverage([{ kind: 'ablation', body: ratio }], artifacts).numericResultTables, 1);
    for (const invalid of [
        '| 条件 | 年份 | 版本 | 数量 | 编号 |\n|---|---|---|---|---|\n'
            + '| A | 2024年 | 第2版 | 1个 | 编号3 |\n| B | 2025年 | 第3版 | 2个 | 编号4 |',
        '| 条件 | 年份 | 数量 | 说明 |\n|---|---|---|---|\n'
            + '| A | 2024年 | 1个 | 同一协议 |\n| B | 2025年 | 2个 | 同一协议 |'
    ]) assert.throws(() => validateReaderResultTableCoverage([{ kind: 'result', body: invalid }], artifacts), /主结果表覆盖不足/);
});

test('结果变化格式不免除逐字来源检查', () => {
    const { bindApiReaderSourceEvidence } = require('../scripts/deep-analyzer');
    const body = '| 方法 | 结果比较 |\n| --- | --- |\n| A | 从67.6到76.3 |\n| B | 从73.6到81.9 |\n| C | 从5.1到4.2 |\n| D | 从88.75到90.25 |';
    assert.equal(validateReaderResultTableCoverage([{kind:'result',body}],sourceTables()).numericResultTables,1);
    const artifacts = sourceTables();
    artifacts.flattenedTextSha256 = require('node:crypto').createHash('sha256').update('Only unrelated source text is present.').digest('hex');
    const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
    artifacts.payloadSha256 = require('node:crypto').createHash('sha256').update(JSON.stringify(normalize(artifacts))).digest('hex');
    assert.throws(() => bindApiReaderSourceEvidence(body, [{tableIndex:1,sourceType:'source_quotes',
        sourceTableOrdinal:null,cellBindings:[],sourceQuotes:['This quoted result is absent from the original source.']}], [], {
        sourceText:'Only unrelated source text is present.',structuredArtifacts:artifacts
    }), /不是全文中的 exact sourceQuote/);
});

test('结果数字后紧跟升降箭头及同格差值计为实测结果，普通不完整表仍拒绝', () => {
    const artifacts = sourceTables('Table III: Comparison between the evaluation results obtained using only SP-MSR and those obtained when SP-MSR was incorporated into training');
    const positive = '| Method | clean instrument scenario | separated instrument scenario |\n'
        + '| --- | --- | --- |\n'
        + '| SP-MSR | 69.36 | 62.63↓6.73 |\n'
        + '| ML-Based Method | 71.84 | 72.14↑0.30 |';
    assert.equal(validateReaderResultTableCoverage([{ kind: 'result', body: positive }], artifacts).numericResultTables, 1);
    const arrowsWithoutDelta = positive.replace('62.63↓6.73', '62.63↓').replace('72.14↑0.30', '72.14↑');
    assert.equal(validateReaderResultTableCoverage([{ kind: 'result', body: arrowsWithoutDelta }], artifacts).numericResultTables, 1);
    const incomplete = positive.replace('62.63↓6.73', '—').replace('72.14↑0.30', '—');
    assert.throws(() => validateReaderResultTableCoverage([{ kind: 'result', body: incomplete }], artifacts), /主结果表覆盖不足/);
    const configWithYears = '| 配置 | 年份变化 | 编号变化 |\n| --- | --- | --- |\n'
        + '| A | 2024↑2025 | 编号1↑编号2 |\n| B | 2025↑2026 | 编号2↑编号3 |';
    assert.throws(() => validateReaderResultTableCoverage([{ kind: 'result', body: configWithYears }], artifacts), /主结果表覆盖不足/);
});
