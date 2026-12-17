'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { canonicalPythonJsonFromRaw, pythonStableHashFromRaw } = require('../scripts/lib/python-stable-json.js');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

describe('python-stable-json：与 Python json.dumps 的原始字节哈希兼容', () => {
    it('保留原始整型浮点字面量 108.0、按码点排序键并保留非 ASCII 字符', () => {
        const raw = Buffer.from('{"b":2,"a":108.0,"c":[1.5,{"z":"中文😀","y":null}]}', 'utf8');
        const expectedCanonical = '{"a":108.0,"b":2,"c":[1.5,{"y":null,"z":"中文😀"}]}';
        // 期望值由 Python json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')) 计算。
        assert.equal(canonicalPythonJsonFromRaw(raw), expectedCanonical);
        assert.equal(pythonStableHashFromRaw(raw), '863d4ff3b51693d243170db08d5ac39ed83fb475159c6ebaa1ee504008379a65');
        assert.equal(pythonStableHashFromRaw(raw), sha256(Buffer.from(expectedCanonical, 'utf8')));
    });

    it('可忽略指定顶层字段并保留嵌套整型浮点字面量', () => {
        const raw = Buffer.from('{"batchSha256":"deadbeef","b":108.0,"a":"x"}', 'utf8');
        // 期望规范化为 {"a":"x","b":108.0}（由 Python 计算同字节 SHA-256）。
        assert.equal(pythonStableHashFromRaw(raw, ['batchSha256']),
            '335608671582034bec37021ab8062ba2fb8429e67a5e86c70388abc6e0fe3cb5');
    });

    it('无浮点的旧记录与 JS stable 结果一致', () => {
        const raw = Buffer.from('{"b":2,"a":"x"}', 'utf8');
        assert.equal(pythonStableHashFromRaw(raw), '768ca668c0f84dd39bf269e25c9a3f0af4812e41026b6fead9a2666078ef16f6');
    });

    it('一字节篡改会改变哈希，不变量不复用旧值', () => {
        const intact = Buffer.from('{"b":2,"a":108.0}', 'utf8');
        const changed = Buffer.from('{"b":2,"a":108.1}', 'utf8');
        assert.notEqual(pythonStableHashFromRaw(intact), pythonStableHashFromRaw(changed));
        assert.notEqual(pythonStableHashFromRaw(intact), 'some-other-declared-hash');
    });

    it('拒绝非对象、非法 JSON 与尾随内容', () => {
        assert.throws(() => canonicalPythonJsonFromRaw(Buffer.from('[1,2]', 'utf8')), /需要 JSON 对象/);
        assert.throws(() => canonicalPythonJsonFromRaw(Buffer.from('{"a":1} trailing', 'utf8')), /尾部存在多余内容/);
        assert.throws(() => canonicalPythonJsonFromRaw(Buffer.from('{"a":}', 'utf8')));
    });
});
