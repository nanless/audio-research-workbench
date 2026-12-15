'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {headerIssue, columnIdentityIssue} = require('../scripts/lib/reader-column-identity');
const {parseArxivStructuredArtifactsFromHtml: parse, bindStructuredArtifactsToText} = require('../scripts/lib/arxiv-html-structured-artifacts');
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

test('bindApiReaderSourceEvidence enforces headerIssue parity on artifact_table bindings', () => {
    const { bindApiReaderSourceEvidence } = require('../scripts/lib/reader-source-evidence-binding');
    assert.equal(headerIssue([]), '');
    const html = '<article>'
        + '<figure class="ltx_table"><figcaption>Table 1: clean results.</figcaption><table class="ltx_tabular">'
        + '<thead><tr><th>Metrics[%]</th><th>XACLE ρ</th><th>XACLE r</th></tr></thead>'
        + '<tbody><tr><td>RELATE-Score</td><td>33.5</td><td>34.2</td></tr></tbody></table></figure>'
        + '<figure class="ltx_table"><figcaption>Table 2: merged ablation header.</figcaption><table class="ltx_tabular">'
        + '<thead><tr><th>Metrics[%] (a) Dahlia (full)</th><th>XACLE ρ 65.1 ± 0.2</th><th>XACLE r 67.1 ± 0.8</th></tr></thead>'
        + '<tbody><tr><td>(b) w/o blending</td><td>63.5 ± 1.4</td><td>65.6 ± 2.5</td></tr></tbody></table></figure>'
        + '<figure class="ltx_table"><figcaption>Table 3: merged diarization header.</figcaption><table class="ltx_tabular">'
        + '<thead><tr><th>Source LS</th><th>NSF1 3–4spk MHM 20.7</th><th>AMI 180s MHM 22.0</th></tr></thead>'
        + '<tbody><tr><td>+TTS</td><td>17.3</td><td>21.4</td></tr></tbody></table></figure>'
        + '</article>';
    const sourceText = 'Table 1 clean results. Table 2 merged ablation header. Table 3 merged diarization header.';
    const artifacts = bindStructuredArtifactsToText(parse(html, '2612.00001v1'), sourceText);
    const toMarkdown = matrix => [
        '| ' + matrix[0].join(' | ') + ' |',
        '| ' + matrix[0].map(() => '---').join(' | ') + ' |',
        ...matrix.slice(1).map(row => '| ' + row.join(' | ') + ' |')
    ].join('\n');
    const makeBinding = table => ({
        tableIndex: 1,
        sourceType: 'artifact_table',
        sourceTableOrdinal: table.ordinal,
        cellBindings: table.matrix.flatMap((row, r) => row.map((_, c) => ({
            renderedRow: r, renderedColumn: c, sourceRow: r, sourceColumn: c
        }))),
        sourceQuotes: []
    });

    // Positive: clean artifact_table binds cleanly
    const cleanTable = artifacts.tables[0];
    const cleanResult = bindApiReaderSourceEvidence(
        toMarkdown(cleanTable.matrix), [makeBinding(cleanTable)], [],
        { structuredArtifacts: artifacts, sourceText, sections: [] }
    );
    assert.equal(cleanResult.tableBindings.length, 1);
    assert.equal(cleanResult.tableBindings[0].sourceTableOrdinal, 1);

    // Negative: merged data-in-header artifact_table (2611.41822 / 2612.01804 pattern) is rejected
    // with structured reader_source_table_unrenderable so JS never passes what Python rejects.
    for (const dirtyTable of [artifacts.tables[1], artifacts.tables[2]]) {
        assert.throws(
            () => bindApiReaderSourceEvidence(
                toMarkdown(dirtyTable.matrix), [makeBinding(dirtyTable)], [],
                { structuredArtifacts: artifacts, sourceText, sections: [] }
            ),
            err => {
                assert.equal(err.code, 'READER_TABLE_COLUMN_IDENTITY_INVALID');
                assert.equal(err.readerIssues?.[0]?.code, 'reader_source_table_unrenderable');
                assert.equal(err.readerIssues?.[0]?.path, '/tableBindings/0');
                assert.equal(err.readerIssues?.[0]?.sourceTableOrdinal, dirtyTable.ordinal);
                assert.match(err.message, /其他可选择原表序号=\[1\]/);
                return true;
            }
        );
    }
});
