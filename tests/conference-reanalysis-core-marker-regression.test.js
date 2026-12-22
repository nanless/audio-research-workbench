'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const reanalysisSource = fs.readFileSync(path.join(__dirname, '../scripts/lib/conference-review-reanalysis.js'), 'utf8');
const migrateSource = fs.readFileSync(path.join(__dirname, '../scripts/migrate-conference-process.js'), 'utf8');

test('全篇审查重分析采纳新执行时清除旧操作员核心摘要标记并可幂等清理中断状态', () => {
    assert.match(reanalysisSource, /delete updatedItem\.coreSummaryCorrectionAdoption;/);
    assert.match(reanalysisSource, /function clearStaleCoreSummaryAdoptionMarkers\(/);
    assert.match(reanalysisSource, /reviewReanalysisAdoption\?\.newExecutionId === item\.analysisRunId/);
    assert.match(reanalysisSource, /delete currentItem\.coreSummaryCorrectionAdoption;/);
    assert.match(reanalysisSource, /审查重分析清理旧核心采纳前进程 CAS 发生变化/);
    assert.match(migrateSource, /clearStaleCoreSummaryAdoptionMarkers\(\{ stateFile, state, deps \}\)/);
    assert.match(migrateSource, /state\.status === 'running'/);
});
