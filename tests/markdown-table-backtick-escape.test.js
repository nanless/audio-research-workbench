'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const tables = require('../scripts/lib/reader-tables');
const contract = require('../scripts/analysis-contract');

test('来源表格单元格的孤立反引号按表格语法转义并可对称还原', () => {
    const original = 'Cos`ı fan tutte';
    const escaped = tables.escapeMarkdownTableCell(original);
    assert.equal(escaped, 'Cos\\`ı fan tutte');
    const cells = contract.splitMarkdownTableRow(`| ${escaped} | 1790 |`);
    assert.deepEqual(cells, ['Cos\\`ı fan tutte', '1790']);
    assert.equal(tables.unescapeMarkdownTableCell(cells[0]), original);
});

test('反引号转义后 Markdown 表格仍保留末行全部列，不把合法单元格误报越界', () => {
    const row = ['Cos`ı fan tutte', '1790', '1.0', 'Dutch'];
    const markdown = [
        '| Opera | Count | Score | Language |',
        '| --- | --- | --- | --- |',
        '| Cos`ı fan tutte | 1790 | 1.0 | Dutch |',
        '| Cos`ı fan tutte | 1790 | 1.0 | Dutch |',
    ].map(line => line.startsWith('| ---') ? line
        : `| ${line.split('|').slice(1, -1).map(cell => tables.escapeMarkdownTableCell(cell.trim())).join(' | ')} |`).join('\n');
    const extracted = contract.extractMarkdownTables(markdown);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].invalidColumnCounts.length, 0);
    assert.deepEqual(extracted[0].rows.at(-1).slice(0, 4), row.map((cell, index) =>
        index === 0 ? tables.escapeMarkdownTableCell(cell) : cell));
});

test('竖线与反引号混合的原格按表格语法转义、往返无损', () => {
    for (const value of ['a | b`c', 'a | b', 'a`b', 'plain']) {
        const escaped = tables.escapeMarkdownTableCell(value);
        const cells = contract.splitMarkdownTableRow(`| ${escaped} | x |`);
        assert.equal(cells.length, 2);
        assert.equal(tables.unescapeMarkdownTableCell(cells[0]), value);
    }
});
