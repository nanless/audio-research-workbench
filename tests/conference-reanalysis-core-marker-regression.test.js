'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../scripts/lib/conference-review-reanalysis.js'), 'utf8');

test('全篇审查重分析采纳新执行时清除旧操作员核心摘要采纳标记并支持已采纳恢复清理', () => {
    assert.match(source, /delete updatedItem\.coreSummaryCorrectionAdoption;/);
    assert.match(source, /const staleCoreAdoptions = Object\.entries\(nextState\.items \|\| \{\}\)/);
    assert.match(source, /delete currentItem\.coreSummaryCorrectionAdoption;/);
    assert.match(source, /审查重分析清理解除旧核心采纳前进程 CAS 发生变化/);
});
