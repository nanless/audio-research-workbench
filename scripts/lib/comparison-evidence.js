'use strict';

// Compare only explicitly paired measurements. Unknown contexts must not be
// converted to zeroes or to a new computed claim in the article.
const decimal = /^[+-]?\d{1,12}(?:\.\d{1,8})?$/;
function compareChange({ from, to, reported, relative = false, direction = 1 }) {
    const strings = [from, to, reported].map(String);
    if (!strings.every(s => decimal.test(s)) || ![1,-1].includes(direction)) return 'review';
    const [a,b,d] = strings.map(Number);
    if (relative && a <= 0) return 'review';
    const actual = (b - a) * direction * (relative ? 100 / a : 1);
    const err = Math.abs(actual - d);
    if (err < 1e-9) return 'match';
    const radii = strings.map(x => 0.5 * 10 ** -(x.split('.')[1]?.length || 0));
    if (relative && a <= radii[0]) return 'review';
    const uncertainty = relative
        ? 100 * (radii[1] + Math.abs(b / a) * radii[0]) / (a - radii[0])
        : radii[0] + radii[1];
    return err <= uncertainty + radii[2] + 1e-9 ? 'review' : 'conflict';
}

function changeIssues(text) {
    const issues = [];
    for (const sentence of text.split(/[。！？]/u)) {
        if (/误称|说法错误|并非|假设|例如|大约|近似|不应|不能据/.test(sentence)) continue;
        const clean = sentence.replace(/\s*±\s*\d+(?:\.\d+)?(?=%)/g, '');
        const pairs = [...clean.matchAll(/(上升|下降|降低|增加)\s*(\d+(?:\.\d+)?)\s*个([^，。\d\s]{1,8}点)\s*[与和、]\s*(\d+(?:\.\d+)?)\s*个([^，。\d\s]{1,8}点)/gu)];
        const endpoints = clean.match(/从\s*([\d.]+)%\s*[与和、]\s*([\d.]+)%\s*(?:升至|降至|变为)\s*([\d.]+)%\s*[与和、]\s*([\d.]+)%[，,]?\s*以及\s*([\d.]+)%\s*[与和、]\s*([\d.]+)%/u);
        if (pairs.length === 2 && endpoints && pairs[0][3] === pairs[1][3] && pairs[0][5] === pairs[1][5]) {
            pairs.forEach((pair, i) => {
                for (const j of [0,1]) {
                    const from = endpoints[1+j], to = endpoints[3+2*i+j], reported = pair[2+2*j];
                    if (compareChange({from,to,reported,direction:/下降|降低/.test(pair[1]) ? -1 : 1}) === 'conflict') {
                        issues.push(pair[3+2*j] + '的起点 ' + from + '%、终点 ' + to + '% 与所称变化 ' + reported + ' 不符，请核对基线行');
                    }
                }
            });
        }
        for (const m of clean.matchAll(/从\s*([\d.]+)%\s*(升至|降至|提高到|降低到)\s*([\d.]+)%[，,]\s*(相对)?(上升|下降|提高|降低)\s*([\d.]+)\s*(个百分点|%)/gu)) {
            if (Boolean(m[4]) !== (m[7] === '%')) continue;
            if (compareChange({from:m[1],to:m[3],reported:m[6],relative:!!m[4],direction:/降/.test(m[5])?-1:1}) === 'conflict') {
                issues.push(m[0] + ' 的起止值与变化不符');
            }
        }
    }
    return issues;
}

// Count fractions before rounding. A pooled ratio cannot establish an
// all-languages claim. A carried group name is valid only within one table.
function editShareIssues(text, table, onReview) {
    const sentences = text.split(/[。！？\n]+/).filter(s => /(?:四语中|各语言|每种语言|所有语种)/.test(s));
    if (sentences.length !== 1) return [];
    text = sentences[0];
    if (!/(?:四语中|各语言|每种语言|所有语种)/.test(text) || /合并|汇总|例外|并非|误称/.test(text)) return [];
    const columns = ['Lang.', 'Model', 'Sub. (%)','Del. (%)','Ins. (%)'].map(label =>
        table.header.findIndex(s => s.trim() === label));
    if (columns.includes(-1) || new Set(table.header.map(s => s.trim())).size !== table.header.length) return [];
    const groups = new Map();
    let language = '';
    for (const row of table.rows) {
        const [lang, model, ...cells] = columns.map(c => String(row[c] ?? '').trim());
        language = lang || language;
        const counts = cells.map(cell => cell.match(/^(\d{1,7}|\d{1,3}(?:,\d{3}){1,2})\s*\(\d+(?:\.\d+)?\)$/)?.[1]);
        if (!language || !model || counts.some(n => !n)) return [];
        const [s,d,i] = counts.map(n => Number(n.replaceAll(',','')));
        if (s + d + i > Math.floor(Math.sqrt(Number.MAX_SAFE_INTEGER))) return [];
        if (!groups.has(language)) groups.set(language,new Map());
        if (!s && !d && !i || groups.get(language).has(model)) return [];
        groups.get(language).set(model,{ total:s+d+i, 删除:d, 插入:i, 替换:s });
    }
    if (groups.size < 2) return [];
    const first = [...groups.values()][0];
    if (first.size !== 2) return [];
    const [left,right] = [...first.keys()].sort((a,b)=>text.indexOf(a)-text.indexOf(b));
    if (!text.includes(left) || !text.includes(right)) return [];
    if (left.includes(right) || right.includes(left)
        || [...groups.values()].some(g => g.size !== 2 || !g.has(left) || !g.has(right))) return [];
    const explicit = /各语言|每种语言|所有语种|占比(?:均|都|全部)/.test(text)
        && /相较|相比|比起/.test(text.slice(text.indexOf(left) + left.length, text.indexOf(right)));
    const issues = [];
    for (const m of text.matchAll(/(替换|删除|插入)占比(?:均|都|全部)?(更高|更低|高于|低于)/g)) {
        for (const [lang,group] of groups) {
            const a = group.get(left), b = group.get(right);
            if (!a || !b || group.size !== 2) continue;
            const delta = a[m[1]] * b.total - b[m[1]] * a.total;
            if (delta * (m[2].includes('高') ? 1 : -1) < 0) {
                const message = lang + ' 的' + m[1] + '占全部编辑次数比例为 ' +
                    left + ' ' + a[m[1]] + '/' + a.total + '、' + right + ' ' + b[m[1]] + '/' + b.total + '，请区分合并与逐组判断';
                if (explicit) issues.push(message);
                else onReview?.(message);
            }
        }
    }
    return issues;
}
function columnIssues(text, tables) {
    const issues = [];
    for (const m of text.matchAll(/([A-Za-z][\w-]*)\s+(WER|CER|PER)\s*从\s*([\d.]+)%\s*(?:降至|升至|变为)\s*([\d.]+)%/g)) {
        const [,dataset,metric,from,to] = m;
        const clean = str => str.replace(/[\s%\[\]()↑↓]/g,'');
        const columns = tables.flatMap(table => table.header.map((h,i) => ({h,i,table})))
            .filter(({h}) => h.includes('%') && clean(h) === dataset+metric);
        if (columns.length !== 1) continue;
        const {table,i,h} = columns[0];
        const values = col => table.rows.map(r => String(r[col]).trim().replace(/%$/,''));
        if (!values(i).includes(from) || values(i).includes(to)) continue;
        const alternatives = table.header.filter((name,j) => name.includes(metric) && values(j).includes(to));
        if (alternatives.length === 1) issues.push(h + ' 中没有 ' + to + '%，该值见 ' + alternatives[0] + '，请核对分组');
    }
    return issues;
}
module.exports = {compareChange, changeIssues, editShareIssues, columnIssues};
