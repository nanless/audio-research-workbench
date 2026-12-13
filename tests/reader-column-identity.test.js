'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {headerIssue, columnIdentityIssue} = require('../scripts/lib/reader-column-identity');
const {parseArxivStructuredArtifactsFromHtml: parse} = require('../scripts/lib/arxiv-html-structured-artifacts');
function source(header) {
    const html = '<article><figure class="ltx_table"><figcaption>Table 1: scores.</figcaption><table class="ltx_tabular"><thead>'
        + header + '</thead><tbody><tr><td>A</td><td>3.2</td><td>2.1</td></tr></tbody></table></figure></article>';
    return parse(html,'2612.00001v1').tables[0];
}
test('THEAD cannot silently turn baseline measurements into metric labels', () => {
    const t = source('<tr><th>System</th><th>WER</th><th>SIM</th></tr><tr><th>Noisy</th><th>64.28</th><th>1.00</th></tr>');
    assert.deepEqual(t.headerRows,[0]);
    assert.deepEqual(t.matrix[1],['Noisy','64.28','1.00']);
    assert.ok(t.bodyRows.includes(1));
    assert.deepEqual(source('<tr><th>Agent</th><th>pass</th><th>pass<sup>4</sup></th></tr>').matrix[0],['Agent','pass','pass^4']);
});
test('unresolved row roles are flagged without guessing replacements', () => {
    for (const h of [['System Noisy','WER 64.28','SIM 1.00'],['Source LS','P 20.7','Q 25.9'],
        ['Metrics[%] (a) Model','A 65.1 ± 0.2','B 67.1 ± 0.8'],['','A 2.02 2.17 5.07','B 1.96 2.13 4.95'],
        ['System baseline','A 0.8594/21.60','B 0.8544/21.49'],['1 - Oct 18-24','5/7','1 / 4']]) assert.ok(headerIssue(h));
    for (const h of [['Corpus','0.32 s','1.04 s'],['Method','Joint@0.5','Wan 2.7'],['A','B','B']]) assert.equal(headerIssue(h),'');
    assert.match(columnIdentityIssue({matrix:[['','Train','Dev'],['Language','Utts','Utts']]},1,[0,1,2]),/上层分组/);
    assert.equal(columnIdentityIssue({matrix:[['Model','X','X'],['Clutter','yes','no']]},0,[0,1,2]),'');
});

test('a subset cannot hide the other dataset by dropping its repeated metric columns', () => {
    const table = { matrix: [
        ['', 'PartialSpoof', 'PartialSpoof', 'LlamaPS', 'LlamaPS', 'Latency'],
        ['Detector', 'EER', 'FAR', 'EER', 'FAR', 'ms']
    ], cells: [1, 3].map(column => ({ row: 0, column, colspan: 2, header: true })) };
    for (const cols of [[0, 1, 2], [0, 1, 4], [0, 3, 4]]) {
        assert.match(columnIdentityIssue(table, 1, cols), /上层分组/);
    }
    assert.equal(columnIdentityIssue(table, 1, [0, 5]), '');
    assert.equal(columnIdentityIssue({ ...table, cells: [] }, 1, [0, 1, 4]), '');
});
