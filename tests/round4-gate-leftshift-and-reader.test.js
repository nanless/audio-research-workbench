'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const texConfig = require('../config/reader-tex-symbols.json');
const sourceDisplay = require('../scripts/lib/reader-source-display.js');
const readerTables = require('../scripts/lib/reader-tables.js');
const proseNorm = require('../scripts/lib/reader-prose-normalization.js');
const readerImplFp = require('../scripts/lib/reader-implementation-fingerprint.js');
const workflowImplFiles = require('../scripts/lib/workflow-implementation-files.js');

test('Round 4: config/reader-tex-symbols.json is single source of truth and tracked by fingerprint registries', () => {
    assert.ok(texConfig.symbols && texConfig.symbols.uparrow === '↑');
    assert.ok(texConfig.tableSymbols && texConfig.tableSymbols.Uparrow === '⇑');
    assert.equal(sourceDisplay.normalizeExplicitReaderSymbolProjection('r≥r\\geq'), 'r≥');
    assert.ok(
        sourceDisplay.normalizeReaderSourceDisplayArtifacts('4.1\\pm0.2').includes('±')
            || sourceDisplay.normalizeExplicitReaderSymbolProjection('×\\times') === '×',
        'reader-source-display must load symbols from config/reader-tex-symbols.json'
    );
    const tablesSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'reader-tables.js'), 'utf8');
    assert.match(tablesSrc, /reader-tex-symbols\.json/, 'reader-tables.js must load tableSymbols from shared config');
    assert.ok(
        readerImplFp.PARSER_CORE_FILES.includes('../config/reader-tex-symbols.json'),
        'reader-implementation-fingerprint PARSER_CORE_FILES must track config/reader-tex-symbols.json'
    );
    const pyClosure = workflowImplFiles.collectWorkflowImplementationFiles({
        root: path.join(__dirname, '..'),
        entryFiles: ['scripts/blog_formula_tex_display.py']
    });
    assert.ok(
        pyClosure.includes('config/reader-tex-symbols.json'),
        'Python-only dependency closure on blog_formula_tex_display.py must include config/reader-tex-symbols.json'
    );
});

test('Round 4: normalizeDeclaredReaderMarkerParagraphs protects multi-backticks, tables, blockquotes, indented/fenced code, and preserves unrelated blank lines', () => {
    const draft = {
        sections: [
            {
                kind: 'method_overview',
                heading: '架构设计',
                body: '整体结构如下所示：[[FIGURE_1]] 随后进入解码器。\n\n```text\nline1\n\n\nline2\n```'
            },
            {
                kind: 'component',
                heading: '损失函数',
                body: '训练目标由下列核心公式定义 [[FORMULA_1]] 并结合对比约束。'
            },
            {
                kind: 'result',
                heading: '主实验结果',
                body: '主要基准对比见下表 [[TABLE_1]] 结果稳定领先。'
            },
            {
                kind: 'limitation',
                heading: '受保护容器与代码示例',
                body: [
                    '不要误改双反引号 ``[[FIGURE_2]]`` 或表格单元格与引用块：',
                    '| 列1 | [[FIGURE_3]] |',
                    '| --- | --- |',
                    '> 引用中的 [[FIGURE_4]] 不可拆分',
                    '    [[FIGURE_5]]',
                    '```text',
                    '[[TABLE_2]]',
                    '```',
                    '```text',
                    '[[FORMULA_2]]',
                    '```'
                ].join('\n')
            }
        ],
        figurePlacements: [
            { figureOrdinal: 1, marker: '[[FIGURE_1]]', targetKind: 'method_overview' },
            { figureOrdinal: 2, marker: '[[FIGURE_2]]', targetKind: 'limitation' },
            { figureOrdinal: 3, marker: '[[FIGURE_3]]', targetKind: 'limitation' },
            { figureOrdinal: 4, marker: '[[FIGURE_4]]', targetKind: 'limitation' },
            { figureOrdinal: 5, marker: '[[FIGURE_5]]', targetKind: 'limitation' }
        ],
        formulaBindings: [
            { formulaOrdinal: 1, marker: '[[FORMULA_1]]', targetKind: 'component' },
            { formulaOrdinal: 2, marker: '[[FORMULA_2]]', targetKind: 'limitation' }
        ],
        tableBindings: [
            { tableIndex: 1 },
            { tableIndex: 2 }
        ],
        conceptBridges: []
    };

    proseNorm.normalizeDeclaredReaderMarkerParagraphs(draft);

    assert.ok(
        draft.sections[0].body.split(/\n\s*\n/).some(b => b.trim() === '[[FIGURE_1]]'),
        'inline [[FIGURE_1]] outside code must be promoted to standalone paragraph'
    );
    assert.ok(
        draft.sections[0].body.includes('```text\nline1\n\n\nline2\n```'),
        'unrelated triple newlines inside fenced code block must remain untouched'
    );
    assert.ok(
        draft.sections[1].body.split(/\n\s*\n/).some(b => b.trim() === '[[FORMULA_1]]'),
        'inline [[FORMULA_1]] outside code must be promoted to standalone paragraph'
    );
    assert.ok(
        draft.sections[2].body.split(/\n\s*\n/).some(b => b.trim() === '[[TABLE_1]]'),
        'inline [[TABLE_1]] outside code must be promoted to standalone paragraph'
    );
    assert.ok(
        draft.sections[3].body.includes('``[[FIGURE_2]]``'),
        'multi-backtick inline code marker must remain untouched'
    );
    assert.ok(
        draft.sections[3].body.includes('| 列1 | [[FIGURE_3]] |'),
        'markdown table cell marker must remain untouched'
    );
    assert.ok(
        draft.sections[3].body.includes('> 引用中的 [[FIGURE_4]] 不可拆分'),
        'blockquote inline marker must remain untouched'
    );
    assert.ok(
        draft.sections[3].body.includes('\n    [[FIGURE_5]]\n'),
        '4-space indented code marker must remain untouched'
    );
    assert.ok(
        draft.sections[3].body.includes('```text\n[[TABLE_2]]\n```'),
        'fenced [[TABLE_2]] must remain untouched without extra blank lines'
    );
    assert.ok(
        draft.sections[3].body.includes('```text\n[[FORMULA_2]]\n```'),
        'fenced [[FORMULA_2]] must remain untouched'
    );
});

test('Round 4: deep-analyzer.js passes candidate as 3rd argument to normalizeLiveModelNodePatchHeader', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'deep-analyzer.js'), 'utf8');
    assert.match(
        src,
        /repair\.normalizeLiveModelNodePatchHeader\(\s*patch\s*,\s*repairContext\.draftSha256\s*,\s*candidate\s*\)/,
        'normalizeLiveModelNodePatchHeader must receive candidate as 3rd argument'
    );
});
