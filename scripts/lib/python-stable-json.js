'use strict';

// Python `json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))`
// 的原始字节兼容哈希。审查失败记录可能包含 Python 浮点坐标（例如 108.0），
// JS 经 JSON.parse 后只剩数字 108，无法还原 `.0`；因此对已写盘的既有证据，
// 从原始 JSON 文本保留数字字面量再规范化，既不改写证据，也能让 JS 自校验
// 与 Python 侧 sha256 一致。键按 Unicode 码点排序，与 Python sort_keys 一致。

const crypto = require('node:crypto');

function decodeString(text, start) {
    let i = start + 1;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') {
            const raw = text.slice(start, i + 1);
            return { value: JSON.parse(raw), end: i + 1 };
        }
        i += 1;
    }
    throw new Error('JSON 字符串未闭合');
}

function skipWhitespace(text, index) {
    let i = index;
    while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i += 1;
    return i;
}

function parseValue(text, start) {
    let i = skipWhitespace(text, start);
    const ch = text[i];
    if (ch === '"') {
        const { value, end } = decodeString(text, i);
        return { node: { type: 'string', value }, end };
    }
    if (ch === '{') {
        i += 1; i = skipWhitespace(text, i);
        const values = new Map();
        if (text[i] === '}') return { node: { type: 'object', values }, end: i + 1 };
        while (true) {
            i = skipWhitespace(text, i);
            if (text[i] !== '"') throw new Error('JSON 对象键非法');
            const key = decodeString(text, i); i = skipWhitespace(text, key.end);
            if (text[i] !== ':') throw new Error('JSON 对象缺少冒号');
            const value = parseValue(text, i + 1);
            values.set(key.value, value.node);
            i = skipWhitespace(text, value.end);
            if (text[i] === ',') { i += 1; continue; }
            if (text[i] === '}') return { node: { type: 'object', values }, end: i + 1 };
            throw new Error('JSON 对象未闭合');
        }
    }
    if (ch === '[') {
        i += 1; i = skipWhitespace(text, i);
        const items = [];
        if (text[i] === ']') return { node: { type: 'array', items }, end: i + 1 };
        while (true) {
            const value = parseValue(text, i);
            items.push(value.node);
            i = skipWhitespace(text, value.end);
            if (text[i] === ',') { i += 1; continue; }
            if (text[i] === ']') return { node: { type: 'array', items }, end: i + 1 };
            throw new Error('JSON 数组未闭合');
        }
    }
    const literal = /^(true|false|null)/.exec(text.slice(i));
    if (literal) return { node: { type: 'literal', raw: literal[1] }, end: i + literal[1].length };
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) return { node: { type: 'number', raw: number[0] }, end: i + number[0].length };
    throw new Error('JSON 值非法');
}

function compareCodePoints(left, right) {
    const a = Array.from(left), b = Array.from(right);
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
        const difference = a[i].codePointAt(0) - b[i].codePointAt(0);
        if (difference !== 0) return difference;
    }
    return a.length - b.length;
}

function serialize(node) {
    if (node.type === 'string') return JSON.stringify(node.value);
    if (node.type === 'number' || node.type === 'literal') return node.raw;
    if (node.type === 'array') return `[${node.items.map(serialize).join(',')}]`;
    if (node.type === 'object') {
        const entries = [...node.values.entries()].sort((a, b) => compareCodePoints(a[0], b[0]));
        return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${serialize(value)}`).join(',')}}`;
    }
    throw new Error('JSON 节点类型非法');
}

function canonicalPythonJsonFromRaw(rawBytes, omitTopLevelKeys = []) {
    const text = Buffer.isBuffer(rawBytes) ? rawBytes.toString('utf8') : String(rawBytes);
    const parsed = parseValue(text, 0);
    if (skipWhitespace(text, parsed.end) !== text.length) throw new Error('JSON 尾部存在多余内容');
    if (parsed.node.type !== 'object') throw new Error('需要 JSON 对象');
    for (const key of omitTopLevelKeys) parsed.node.values.delete(key);
    return serialize(parsed.node);
}

function pythonStableHashFromRaw(rawBytes, omitTopLevelKeys = []) {
    const canonical = canonicalPythonJsonFromRaw(rawBytes, omitTopLevelKeys);
    return crypto.createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
}

module.exports = { canonicalPythonJsonFromRaw, pythonStableHashFromRaw };
