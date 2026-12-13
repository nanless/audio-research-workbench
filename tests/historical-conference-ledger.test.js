'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ledgerFixture } = require('./helpers/historical-ledger-fixture');
const local = require('../scripts/lib/historical-conference-local-sources');
const authority = require('../scripts/lib/historical-conference-ledger');
const plans = require('../scripts/lib/historical-direct-rewrite-plan');

function temp(t) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'independent-ledger-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('无独立会议证明的目录不能用相似的 generation 名称进入清单', t => {
    const dir = temp(t);
    const root = path.join(dir, 'generation-' + 'a'.repeat(64));
    fs.mkdirSync(root);
    const configured = require('../scripts/config').FILES.conferenceSourceCacheDir;
    const realpath = fs.realpathSync;
    const probe = t.mock.method(fs, 'realpathSync', (name, ...args) => {
        assert.notEqual(name, configured, '范围外来源不能探测配置的来源目录');
        return realpath(name, ...args);
    });
    try {
        assert.throws(() => authority.loadAuthority(root, 'emnlp-2026'), /台账拒绝：来源目录不属于/);
    } finally { probe.mock.restore(); }
});

test('配置范围内缺目录、非目录和符号链接均拒绝，不自动创建来源或台账', t => {
    const dir = temp(t);
    const files = require('../scripts/config').FILES;
    const original = { conferenceSourceCacheDir: files.conferenceSourceCacheDir,
        conferenceSourceLedgerDir: files.conferenceSourceLedgerDir };
    t.after(() => Object.assign(files, original));
    const cache = path.join(dir, 'conference-sources');
    const ledgers = path.join(dir, 'conference-ledgers');
    Object.assign(files, { conferenceSourceCacheDir: cache, conferenceSourceLedgerDir: ledgers });
    const load = () => authority.loadAuthority(path.join(cache, 'generation-' + 'a'.repeat(64)), 'emnlp-2026');
    const missing = error => /台账拒绝/.test(error.message) && error.cause?.code === 'ENOENT';
    assert.throws(load, missing);
    assert.equal(fs.existsSync(cache), false);
    fs.writeFileSync(cache, 'not a directory');
    assert.throws(load, /台账拒绝：会议证明目录不安全/);
    fs.unlinkSync(cache);
    fs.symlinkSync(dir, cache, 'dir');
    assert.throws(load, /台账拒绝：会议证明目录不安全/);
    fs.unlinkSync(cache);
    fs.mkdirSync(cache);
    assert.throws(load, missing);
    assert.equal(fs.existsSync(ledgers), false);
});

test('首次建清单前把两份合法 PDF 互换，扫描和旧计划重放均拒绝', t => {
    const f = ledgerFixture(t, temp(t));
    const file = path.join(f.bundle(2062, 'First'), 'pdf.pdf');
    const other = path.join(f.bundle(10, 'Second'), 'pdf.pdf');
    const first = fs.readFileSync(file), second = fs.readFileSync(other);
    const build = () => local.buildLocalSourcesManifest({ conferenceSourcesRoot: f.root });
    fs.writeFileSync(file, second);
    fs.writeFileSync(other, first);
    assert.throws(build, /台账.*PDF/);
    fs.writeFileSync(file, first);
    fs.writeFileSync(other, second);
    const manifest = build();
    const entry = manifest.records.find(r => r.paperId.endsWith('.2062'));
    const item = { paperId: entry.paperId, route: { kind: 'conference-local-pdf', writerInputs: entry.sources } };
    assert.equal(entry.sources[0].pdf.acquisition.receipt, null);
    assert.equal(plans.verifyConferenceWriterInputs(item).sources, 1);
    fs.writeFileSync(file, second);
    assert.throws(() => plans.verifyConferenceWriterInputs(item), /PDF/);
    fs.writeFileSync(file, first);
    authority.loadAuthority.mock.restore();
    assert.throws(() => plans.verifyConferenceWriterInputs(item), /台账/);
    assert.throws(() => local.assertManifest(manifest), /台账/);
});

test('账本中的元数据摘要即使匹配，也要复核官方 URL、DOI、ID 和年份', t => {
    const f = ledgerFixture(t, temp(t));
    for (const overrides of [{ recordUrl: 'https://example.org/' }, { pdfUrl: 'https://example.org/x.pdf' },
        { doi: '10.18653/v1/2026.findings-emnlp.10' }, { id: '2026.findings-emnlp.10' }, { year: 2024 }]) {
        f.bundle(2062, 'First', overrides);
        assert.throws(() => local.buildLocalSourcesManifest({ conferenceSourcesRoot: f.root }), /台账|年份|DOI/);
    }
});

test('移动整个目录、修改 metadata 或篡改独立账本均不能重新签入', t => {
    const dir = temp(t), f = ledgerFixture(t, dir);
    const source = f.bundle(2062, 'First');
    const build = () => local.buildLocalSourcesManifest({ conferenceSourcesRoot: f.root });
    const moved = source + '-other';
    fs.renameSync(source, moved);
    assert.throws(build, /ENOENT|台账/);
    fs.renameSync(moved, source);
    const metadata = path.join(source, 'metadata.json'), bytes = fs.readFileSync(metadata);
    fs.appendFileSync(metadata, ' ');
    assert.throws(build, /台账/);
    fs.writeFileSync(metadata, bytes);
    const file = path.join(dir, 'ledger-1.json');
    const changed = JSON.parse(fs.readFileSync(file));
    changed.members[0].pdfSha256 = 'a'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(changed));
    assert.throws(build, /SHA|inputSha256|evidence/);
});
