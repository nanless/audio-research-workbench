'use strict';
// Input is an explicit JSON array, never search production directories.
const { compareResourceAttribution } = require('./lib/reader-resource-binding');
const { strictJson } = require('./lib/strict-json');
if (require.main === module) {
    if (process.env.CODEX_SANDBOX) throw new Error('需要本机隔离环境');
    const rows = strictJson(require('node:fs').readFileSync(0), '资源对照');
    if (!Array.isArray(rows)) throw new Error('需提供资源对照数组');
    process.stdout.write(JSON.stringify(rows.map(compareResourceAttribution)) + '\n');
}
