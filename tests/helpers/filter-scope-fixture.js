'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Config = require('../../scripts/config.js');
// 默认路径的保护检查也在独立目录完成，不遍历用户累积的论文、PDF 和付费记录。
// 各测试仍须证明它没有改动自己未获授权的默认文件。
const savedFiles = { ...Config.FILES };
const savedDataDir = Config.DATA_DIR;
const savedArchiveDir = Config.ARCHIVE_DIR;
const savedCurrentDir = Config.CURRENT_DIR;
let isolatedDefaults;
test.before(() => {
    isolatedDefaults = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'filter-scope-defaults-'));
    Config.DATA_DIR = isolatedDefaults;
    Config.ARCHIVE_DIR = path.join(isolatedDefaults, 'archive');
    Config.CURRENT_DIR = path.join(isolatedDefaults, 'current');
    for (const key of Object.keys(Config.FILES)) {
        if (typeof Config.FILES[key] === 'string') Config.FILES[key] = path.join(isolatedDefaults, key);
    }
    fs.mkdirSync(Config.FILES.freshArxivFetchedSourcesDir, { recursive: true });
    fs.writeFileSync(path.join(Config.FILES.freshArxivFetchedSourcesDir, '保留来源.txt'), '未经授权不能改动的原始来源。');
    fs.writeFileSync(path.join(isolatedDefaults, '保留记录.json'), JSON.stringify({ note: '已有论文和付费记录必须保留' }));
    const archiveDay = path.join(Config.ARCHIVE_DIR, '2026-10-01');
    fs.mkdirSync(archiveDay, { recursive: true });
    fs.writeFileSync(path.join(archiveDay, 'deep-analysis-result.json'), JSON.stringify({ papers: [] }));
});
test.after(() => {
    Object.assign(Config.FILES, savedFiles);
    Config.DATA_DIR = savedDataDir;
    Config.ARCHIVE_DIR = savedArchiveDir;
    Config.CURRENT_DIR = savedCurrentDir;
    if (isolatedDefaults) fs.rmSync(isolatedDefaults, { recursive: true, force: true });
});
function treeSnapshot(root) {
    if (!fs.existsSync(root)) return null;
    const rows = [];
    const visit = directory => {
        for (const name of fs.readdirSync(directory).sort()) {
            const filename = path.join(directory, name);
            const stat = fs.lstatSync(filename);
            if (stat.isDirectory()) visit(filename);
            else rows.push([path.relative(root, filename), stat.mode, stat.isSymbolicLink()
                ? fs.readlinkSync(filename)
                : crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex')]);
        }
    };
    visit(root);
    return rows;
}
function fixture(t) {
    const original = Config.FILES.freshArxivFetchedSourcesDir;
    assert.ok(isolatedDefaults && path.dirname(original) === isolatedDefaults,
        '只允许对本轮隔离的默认来源目录做递归快照');
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'filter-scope-public-'));
    const before = treeSnapshot(original);
    Config.FILES.freshArxivFetchedSourcesDir = path.join(root, 'sources');
    t.after(() => {
        Config.FILES.freshArxivFetchedSourcesDir = original;
        try {
            assert.deepEqual(treeSnapshot(original), before, '默认来源目录原字节必须保持');
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}
module.exports = { fixture, treeSnapshot };
