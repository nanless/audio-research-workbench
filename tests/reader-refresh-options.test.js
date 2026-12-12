'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRefreshOptions } = require('../scripts/lib/reader-refresh-options');

test('D01 解析不加载配置、日志或反馈文件，显式值优先', () => {
    const args = ['--feedback-file', '/not-readable/sample.json', '2601.00001'];
    assert.equal(parseRefreshOptions(args).concurrency, 5);
    assert.equal(parseRefreshOptions(args, { apiReaderConcurrency: 2 }).concurrency, 2);
    assert.equal(parseRefreshOptions([...args, '--concurrency', '60']).concurrency, 60);
    assert.throws(() => parseRefreshOptions([...args, '--rounds', '11']), /rounds/);
    assert.throws(() => parseRefreshOptions([...args, '--all']), /--all/);
    assert.throws(() => parseRefreshOptions(['--all', '--date', '2026-02-29']), /有效/);
    assert(!Object.keys(require.cache).some(name => /scripts\/(?:config|log-setup|deep-analyzer)\.js$/.test(name)));
});
