'use strict';
// A match identifies a candidate counterexample, not an automatic correction.
// Keep source text out of validation errors and store line references only.
const topics = [
    ['替换维度', /替换.{0,6}维度|白化维度/, /(?:leading|first)\s+[\d,]+\s+(?:whitened\s+)?dimensions.{0,110}replac/i],
    ['积分步数', /采样步数|积分步数|Euler步数/i, /\d+\s+(?:Euler|ODE|solver|sampling)\s+steps?\b/i],
    ['温度', /采样温度|解码温度/, /\btemperature\s*(?:of|=|:)?\s*\d/i],
    ['批量', /批大小|批量大小|batch size/i, /\bbatch size\s*(?:of|=|:)?\s*\d/i],
    ['学习率', /学习率/, /\blearning rate\s*(?:of|=|:)?\s*\d/i],
    ['计算设备', /推理硬件|测试设备|目标设备|硬件型号/, /\b(?:CPU|GPU|RTX|Ryzen|H100|A100|H200)\b/i]
];
const unsupported = /(?:未(?:完整|明确|充分)?(?:披露|说明|给出|报告|提供|公开|交代)|没有(?:披露|说明|给出|报告|提供)|缺少|缺失|不详)/;
function reviewScoringClaims(audit, source) {
    if (typeof source !== 'string' || !source.trim()) throw new Error('评分反查需要同版封存原文');
    const lines = source.split('\n');
    const risks = [], assigned = new Map();
    for (const [dimension, item] of Object.entries(audit.dimensions)) {
        for (const part of item.reason.split(/[。；;，]/)) {
            const clause = part.replace(/\[[A-Z0-9_/-]+\]/g,'').trim();
            if (!unsupported.test(clause)) continue;
            if (clause.length >= 6 && assigned.has(clause) && assigned.get(clause) !== dimension)
                risks.push({ dimension, kind:'重复扣分待核', other:assigned.get(clause) });
            assigned.set(clause, dimension);
            if (dimension === 'reproducibility' && /可下载|配置文件(?:地址|URL)|下载链接/i.test(clause))
                risks.push({dimension,kind:'下载地址归开源，不据此扣复现分'});
            for (const [field, claim, evidence] of topics) {
                if (!claim.test(clause)) continue;
                const candidates = [];
                for (let i=0; i<lines.length && candidates.length<5; i++) {
                    if (evidence.test(lines[i])) candidates.push(i+1);
                }
                risks.push({dimension, field, lines:candidates, kind:candidates.length ? '原文有候选证据' : '当前检索未命中'});
            }
        }
    }
    return risks;
}
function enforceScoringClaims(audit, source) {
    const issues = reviewScoringClaims(audit, source);
    const reject = issues.filter(r => !r.lines || (r.lines.length && ['替换维度','积分步数'].includes(r.field)));
    if (reject.length) throw new Error('评分理由须区分模块和条件，已知下载限制不得重复扣分。请按原文核对或改为证据不足：'
        + JSON.stringify(reject.slice(0,6)));
    return issues;
}
module.exports = { reviewScoringClaims, enforceScoringClaims };
