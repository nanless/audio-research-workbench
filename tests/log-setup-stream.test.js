'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function streamFixture(t, body, disabled = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-stream-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'PAPER_ANALYZER_API_KEY=example-private-value\n', { mode: 0o600 });
    const run = spawnSync(process.execPath, ['-e', `
        const { setupScriptLogging } = require('./scripts/log-setup');
        const log = setupScriptLogging('fixture.js', {
            logsDir: process.argv[1], envFile: process.argv[2], allowInTestProcess: true
        });
        const out = process.stdout, err = process.stderr;
        ${body}
    `, dir, envFile], {
        cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 15000,
        env: { PATH: process.env.PATH, HOME: dir, VERIFY_PROJECT_DISABLE_FILE_LOGS: disabled ? '1' : '0' }
    });
    assert.equal(run.status, 0, run.stderr);
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.log'));
    assert.equal(files.length, disabled ? 0 : 1);
    return { terminal: run.stdout + run.stderr, file: disabled ? null : fs.readFileSync(path.join(dir, files[0]), 'utf8') };
}

test('分块写入时先按流组合完整记录，文件和终端都不泄漏，保留 UTF-8 和回调', t => {
    const r = streamFixture(t, `
        const data = Buffer.from('正常输出：example-private-value\\n');
        let called = 0;
        for (const b of data) out.write(Buffer.from([b]), () => called++);
        err.write('Authoriza');
        out.write('安全消息\\n');
        err.write('tion: Bearer simulated-header\\n');
        out.write('https://person:');
        out.write('test-only@host.test/resource\\n');
        setImmediate(() => {
            if (called !== data.length) process.exitCode = 2;
            err.write('oc_s'); err.write('k_fake_long_value');
            log.close();
        });
    `);
    for (const text of [r.terminal, r.file]) {
        assert.match(text, /正常输出：\[REDACTED\]/);
        assert.match(text, /安全消息/);
        assert.match(text, /Authorization: \[REDACTED\]/);
        assert.doesNotMatch(text, /example-private|simulated-header|person:|test-only|fake_long_value|�/);
    }
});

test('禁用文件日志时退出仍处理无换行的尾行', t => {
    const r = streamFixture(t, `
        out.write('末行 pass');out.write('word: simulated-tail');process.exit(0);
    `, true);
    assert.match(r.terminal, /末行 password: \[REDACTED\]/);
    assert.doesNotMatch(r.terminal, /simulated-tail/);
});

test('超限行丢弃到换行，不打印后缀且保留下条记录', t => {
    const r = streamFixture(t, `
        out.write('x'.repeat(70000)); out.write('hidden-end\\nnext line\\n');log.close();
    `);
    for (const text of [r.terminal, r.file]) {
        assert.doesNotMatch(text, /hidden-end|x{128}/);
        assert.match(text, /next line/);
        assert.match(text, /超长/);
    }
});

test('接近上限的行保留普通内容和带前缀的密钥脱敏，关闭两次只输出一次', t => {
    const r = streamFixture(t, `
        out.write('x_'.repeat(31000));
        out.write(' VAR_CLOUD_SE'); out.write('CRET=some-sensitive-text\\r\\n');
        out.write('once-only');log.close();log.close();
    `);
    for (const text of [r.terminal, r.file]) {
        assert.ok(text.includes('x_'.repeat(31000)));
        assert.ok(text.includes("VAR_CLOUD_SECRET=[REDACTED]"));
        assert.doesNotMatch(text, /some-sensitive-text/);
        assert.equal(text.split('once-only').length, 2);
    }
});
