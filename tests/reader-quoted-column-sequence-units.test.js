'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const binding = require('../scripts/lib/reader-source-evidence-binding');

test('逐格换行 PDF quote 完整覆盖列名及所有数据行时认可列头单位证据', () => {
    const table = {
        header: ['Method', 'AUC (%)', 'EER (%)'],
        rows: [['Baseline model', '95.0', '9.74'], ['CL ALL [11]', '95.7', '11.1']],
    };
    const quote = 'AUC (%)\nEER (%)\nMethod\nAUC (%)\nEER (%)\n'
        + 'Baseline model\n95.0\n9.74\nCL ALL [11]\n95.7\n11.1';
    assert.deepEqual(binding.readerTableHeaderUnitEvidenceFailures(table, [quote]), []);

    const changed = structuredClone(table);
    changed.rows[0][1] = '95.1';
    assert.ok(binding.readerTableHeaderUnitEvidenceFailures(changed, [quote]).length > 0);

    const incomplete = structuredClone(table);
    incomplete.rows[1].pop();
    assert.ok(binding.readerTableHeaderUnitEvidenceFailures(incomplete, [quote]).length > 0);
});

test('两行分组表头压平为复合列名时仍按原分组与指标顺序逐格核验', () => {
    const table = {
        header: ['Method', 'ASV19 AUC (%)', 'ASV19 EER (%)', 'FOR AUC (%)', 'FOR EER (%)'],
        rows: [
            ['Baseline model', '95.0', '9.74', '49.8', '50.2'],
            ['CL ALL [11]', '95.7', '11.1', '99.0 (94.0)', '4.20 (13.6)'],
        ],
    };
    const quote = 'TABLE II\nASV19\nFOR\nMethod\nAUC (%)\nEER (%)\nAUC (%)\nEER (%)\n'
        + 'Baseline model\n95.0\n9.74\n49.8\n50.2\nCL ALL [11]\n95.7\n11.1\n99.0 (94.0)\n4.20 (13.6)';
    assert.deepEqual(binding.readerTableHeaderUnitEvidenceFailures(table, [quote]), []);
    const changed = structuredClone(table);
    changed.rows[0][3] = '49.9';
    assert.ok(binding.readerTableHeaderUnitEvidenceFailures(changed, [quote]).length > 0);
    const wrongGroup = structuredClone(table);
    wrongGroup.header[2] = 'ITW EER (%)';
    assert.ok(binding.readerTableHeaderUnitEvidenceFailures(wrongGroup, [quote]).length > 0);
});
