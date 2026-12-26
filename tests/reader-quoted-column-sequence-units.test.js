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
