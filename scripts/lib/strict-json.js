'use strict';

// 迭代扫描 JSON 字符串以检测重复对象键：避免 `"(?:\\[\s\S]|[^"\\])*"` 正则在多 MB base64 字符串上触发 V8 回溯栈溢出。
function assertNoDuplicateJsonKeys(source, { onDuplicate, onInvalidKey } = {}) {
    const text = String(source ?? '');
    const stack = [];
    const len = text.length;
    for (let i = 0; i < len; i += 1) {
        const ch = text.charCodeAt(i);
        if (ch === 34 /* " */) {
            const start = i;
            i += 1;
            while (i < len) {
                const c = text.charCodeAt(i);
                if (c === 92 /* \ */) {
                    i += 2;
                    continue;
                }
                if (c === 34 /* " */) break;
                i += 1;
            }
            const top = stack[stack.length - 1];
            if (i < len && top?.object && top.expectKey) {
                const token = text.slice(start, i + 1);
                let key;
                try {
                    key = JSON.parse(token);
                } catch (error) {
                    if (typeof onInvalidKey === 'function') onInvalidKey(error, token);
                    throw error;
                }
                if (top.keys.has(key)) {
                    if (typeof onDuplicate === 'function') onDuplicate(key);
                    throw new Error(`Duplicate JSON key: ${key}`);
                }
                top.keys.add(key);
                top.expectKey = false;
            }
        } else if (ch === 123 /* { */) {
            stack.push({ object: true, keys: new Set(), expectKey: true });
        } else if (ch === 91 /* [ */) {
            stack.push({ object: false });
        } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
            stack.pop();
        } else if (ch === 44 /* , */) {
            const top = stack[stack.length - 1];
            if (top?.object) top.expectKey = true;
        }
    }
}

// 跨协议共用的严格 JSON 读取：拒绝损坏编码与重复字段。
function strictJson(bytes, label) {
    let source;
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error(`${label} 必须使用有效的 UTF-8 编码。`); }
    // 模型有时把 JSON 包在 Markdown 代码围栏里；只要整段就是一个围栏，
    // 去掉围栏后仍按同一严格规则校验，不改变重复字段与编码检查。
    const fenced = /^\s*```[A-Za-z]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(source);
    if (fenced) source = fenced[1];
    assertNoDuplicateJsonKeys(source, {
        onInvalidKey: (error) => {
            const reason = String(error?.message || '').replace(/^JSON\.parse:\s*/, '').trim();
            throw new Error(`${label} JSON 键语法非法: ${reason || '无效字符串字面量'}`);
        },
        onDuplicate: (key) => {
            throw new Error(`${label} 的 JSON 中出现重复字段：${key}`);
        }
    });
    // 只补充解析器给出的位置与原因（例如第 1626 字符的 "Expected ',' or ']' after
    // array element"）。这类信息只说明括号/逗号在哪一层写坏，不含模型正文，也不改变
    // 任何判定：仍然抛错、仍然不尝试修复或截断响应。
    try { return JSON.parse(source); } catch (error) {
        const reason = String(error?.message || '').replace(/^JSON\.parse:\s*/, '').trim();
        throw new Error(`${label} 的内容不是有效的 JSON${reason ? `（${reason}）` : ''}。`);
    }
}

module.exports = { assertNoDuplicateJsonKeys, strictJson };
