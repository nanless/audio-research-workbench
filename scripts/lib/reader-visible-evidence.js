'use strict';

// Offsets are UTF-16 code units, like the enclosing prompt budget. Keep the
// original row numbers by admitting a contiguous prefix, never a sliced cell.
const VERSION = 'complete-source-rows-v2';
function selectionVersion(declared, preserve) {
    if (!preserve) return VERSION;
    if (Object.hasOwn(declared, 'evidenceSelectionVersion')) {
        if (![VERSION, 'task-focused-v1'].includes(declared.evidenceSelectionVersion)) {
            throw new Error('Reader 证据选择版本未登记');
        }
        return declared.evidenceSelectionVersion;
    }
    // A request-policy-only description can represent the current writer
    // before it has produced evidence. Never upgrade a stored legacy record.
    const currentPolicy = !Object.hasOwn(declared, 'evidenceSha256')
        && require('node:util').isDeepStrictEqual(declared.readerProtocols,
            require('./reader-stage-protocols').currentPipeline());
    return currentPolicy ? VERSION : 'task-focused-v1';
}

function qualifier(source, end) {
    // A condition beginning at a block boundary must travel with its number.
    // Avoid silently borrowing the rest of a different sentence.
    const next = source.slice(end, end + 320);
    if (!/^\s*(?:(?:only|except|unless|excluding|restricted to|on the (?:dev|test|validation))\b|仅|只在|不包括|除外)/iu.test(next)) return '';
    return next.match(/^[^。！？!?\n]*?(?:[。！？!?\n]|\.(?=\s|$))/u)?.[0]
        || (end + next.length === source.length ? next : '\n[限定条件未完整展示，请勿据此作比较]');
}

function matrixBlock(table, headerRows, budget) {
    const rows = table.matrix || [];
    const columns = rows[0]?.length || 0;
    const prefix = 'TABLE_' + table.ordinal;
    const parts = [];
    let length = 2;
    let result = null;
    for (let i = 0; i < Math.min(40, rows.length); i++) {
        const line = JSON.stringify(rows[i]);
        length += line.length + (i ? 1 : 0);
        if (length > budget) break;
        parts.push(line);
        const partial = parts.length < rows.length;
        const shape = { rows: rows.length, columns, shownRows: parts.length, role: 'unknown' };
        if (partial) Object.assign(shape, {
            shownRowIndexes: parts.map((_, index) => index),
            omitted: parts.length === 40 ? 'row-limit' : 'character-budget'
        });
        const metadata = prefix + '_SHAPE: ' + JSON.stringify(shape) + '\n';
        if (metadata.length + length <= budget && (!partial ||
            (headerRows.some(h => h <= i) && !headerRows.includes(i)))) {
            result = { text: metadata + '[' + parts.join(',') + ']', count: parts.length };
        }
    }
    return result;
}

function completeArtifactLines({ figures, formulas, tables, available, describe, budget }) {
    const lines = ['[READER_ARTIFACTS] 结构化原文图表与公式（正文细节必须优先引用这里）'];
    const tableIds = [], formulaIds = [];
    const labels = () => ['TABLE_ORDINALS_AVAILABLE: ' + JSON.stringify(tableIds),
        'FORMULA_ORDINALS_AVAILABLE: ' + JSON.stringify(formulaIds)];
    const capacity = () => budget - [...lines, ...labels()].join('\n').length - 1;
    if (capacity() < -1) throw new Error('Reader 结构化证据预算不足以声明可见范围');
    const omit = (label, reason) => {
        const line = label + '_OMITTED: ' + reason;
        if (line.length <= capacity()) lines.push(line);
    };
    for (const figure of figures) {
        const pair = 'FIGURE_' + figure.ordinal + ': ' + figure.caption + '\nFIGURE_' + figure.ordinal + '_URL: ' + figure.url;
        if (pair.length <= capacity()) lines.push(pair);
        else omit('FIGURE_' + figure.ordinal, 'character-budget');
    }
    const offset = lines.length;
    for (const formula of formulas) {
        const latex = String(formula.latex || '').trim();
        const line = 'FORMULA_' + formula.ordinal + ': ' + latex;
        formulaIds.push(formula.ordinal);
        if (latex && line.length <= capacity()) lines.push(line);
        else {
            formulaIds.pop();
            omit('FORMULA_' + formula.ordinal, 'missing-or-over-budget');
        }
    }
    for (const [i, table] of tables.entries()) {
        const { header, headerRows, metadata } = describe(table);
        const eligible = available.includes(table.ordinal);
        if (eligible) tableIds.push(table.ordinal);
        const intro = header + '\n' + metadata + '\n';
        const remaining = capacity() - intro.length;
        const share = Math.min(remaining, Math.max(256, Math.floor(remaining / (tables.length - i))));
        const block = matrixBlock(table, headerRows, share);
        if (block) {
            const visibleIntro = intro.replace(/"maximumRowIndex":\d+/, '"maximumRowIndex":' + (block.count - 1));
            lines.push(visibleIntro + block.text);
        } else {
            if (eligible) tableIds.pop();
            omit('TABLE_' + table.ordinal, 'no-complete-rows-in-budget');
        }
    }
    lines.splice(offset, 0, ...labels());
    return lines.join('\n');
}

// Only the structured suffix is authoritative. Recheck against the source matrix
// before consulting row numbers, including when a repair uses narrower evidence.
function assertVisibleSelections(draft, evidence, artifacts, previous) {
    const suffix = String(evidence).split(/^\[READER_ARTIFACTS\] /m).at(-1);
    if (!artifacts || suffix === evidence) return;
    const formulaLedger = suffix.match(/^FORMULA_ORDINALS_AVAILABLE: (\[[^\n]*\])$/m);
    if (formulaLedger && Array.isArray(draft?.formulaBindings)) {
        const ids = new Set(JSON.parse(formulaLedger[1]));
        for (const [index, item] of draft.formulaBindings.entries()) {
            if (previous && JSON.stringify(item) === JSON.stringify(previous.formulaBindings?.[index])) continue;
            const marker = /^\[\[FORMULA_(\d+)\]\]$/.exec(item?.marker);
            if ((Number.isInteger(item?.formulaOrdinal) && !ids.has(item.formulaOrdinal))
                || (marker && !ids.has(Number(marker[1])))) {
                throw Object.assign(new Error('formulaBindings[' + index + '] 引用了本轮未展示的公式'),
                    { code: 'READER_FORMULA_NOT_VISIBLE' });
            }
        }
    }
    const visible = new Map();
    for (const [, id, raw, data] of suffix.matchAll(/^TABLE_(\d+)_SHAPE: (\{[^\n]+\})\n(\[.*\])$/gm)) {
        const table = artifacts.tables?.find(t => t.ordinal === +id);
        const shape = JSON.parse(raw);
        const rows = JSON.parse(data);
        if (!table || !Array.isArray(rows) || rows.length !== shape.shownRows
            || shape.rows !== table.matrix.length || shape.columns !== table.matrix[0]?.length
            || (shape.shownRowIndexes && JSON.stringify(shape.shownRowIndexes) !== JSON.stringify(rows.map((_, i) => i))) ||
            JSON.stringify(rows) !== JSON.stringify(table.matrix.slice(0, rows.length))) {
            throw new Error('Reader 表格展示记录与原表不一致');
        }
        visible.set(+id, rows.length);
    }
    for (const [index, item] of (Array.isArray(draft?.tableBindings) ? draft.tableBindings : []).entries()) {
        if (previous && JSON.stringify(item) === JSON.stringify(previous.tableBindings?.[index])) continue;
        const selection = item?.selection;
        const id = selection?.sourceTableOrdinal ?? item?.completeTable?.sourceTableOrdinal ?? item?.sourceTableOrdinal;
        if (!Number.isInteger(id)) continue;
        const count = visible.get(id);
        const table = artifacts.tables?.find(t => t.ordinal === id);
        let rows = selection?.sourceRows;
        if (Array.isArray(rows) && count) {
            // 校验编译时实际展示的表头，包括唯一表头被补入或移到首位的情况。
            const tables = require('./reader-tables');
            const effective = tables.effectiveReaderTableRows(table);
            const headers = effective.inferred ? effective.headerRows : tables.effectiveReaderTableHeaderRows(table);
            rows = tables.putReaderTableHeaderFirst(rows, headers);
        }
        if (!count || (selection ? !Array.isArray(rows) || rows.some(r => r >= count) : count !== table?.matrix.length)) {
            const total = Array.isArray(table?.matrix) ? table.matrix.length : 0;
            const tablesApi = require('./reader-tables');
            const fullVisible = (artifacts.tables || []).filter(t => Number.isInteger(t?.ordinal)
                && t.ordinal >= 1 && t.ordinal !== id
                && Array.isArray(t.matrix) && visible.get(t.ordinal) === t.matrix.length
                && tablesApi.assessReaderTableSelectionEligibility(t).eligible).map(t => t.ordinal);
            const guidance = !count
                ? `（本轮未展示该表；完整展示的可选原表序号=${JSON.stringify(fullVisible)}，请改选这些原表、改为基于全文逐字引文的 source_quotes，或删除该表改用正文叙述。）`
                : `（本轮仅展示前 ${count}/${total} 行，合法行号为 0..${count - 1}，不得使用 completeTable 或引用 >= ${count} 的行号；完整展示的可选原表序号=${JSON.stringify(fullVisible)}。请仅选用 0..${count - 1} 行、或改选上述完整展示的原表，或改为基于全文逐字引文的 source_quotes，或删除该表改用正文叙述。）`;
            throw Object.assign(new Error('tableBindings[' + index + '] 引用了本轮未展示的原表行，sourceTableOrdinal=' + id + guidance),
                { code: 'READER_TABLE_NOT_VISIBLE' });
        }
        if (!selection && Array.isArray(table.matrix[0])) {
            const issue = require('./reader-column-identity').headerIssue(table.matrix[0]);
            if (issue) {
                const tablesApi = require('./reader-tables');
                const eligibility = tablesApi.assessReaderCompleteTableEligibility(table);
                const alternatives = (artifacts.tables || []).filter(candidate => Number.isInteger(candidate?.ordinal)
                    && candidate.ordinal >= 1 && candidate.ordinal !== id
                    && tablesApi.assessReaderTableSelectionEligibility(candidate).eligible).map(candidate => candidate.ordinal);
                const message = `tableBindings[${index}] ${issue}；sourceTableOrdinal=${id}`
                    + `；其他可选择原表序号=${JSON.stringify(alternatives)}。`
                    + '该原表表头本身存在数据行混入或歧义，不能使用 selection、completeTable 或 artifact_table 绑定，'
                    + '请改选上述合格原表，或改为基于全文逐字引文的 source_quotes，或删除该坏表改用正文叙述。';
                throw Object.assign(new Error(message), {
                    code: 'READER_TABLE_COLUMN_IDENTITY_INVALID',
                    readerIssues: [{
                        code: tablesApi.READER_SOURCE_TABLE_ISSUE_CODE,
                        path: `/tableBindings/${index}`,
                        sourceTableOrdinal: id,
                        reasonCodes: eligibility.reasonCodes.length ? eligibility.reasonCodes : ['header_identity_unavailable'],
                        sourceTableEligibility: eligibility,
                        message
                    }]
                });
            }
        }
        if (selection && Array.isArray(selection.sourceColumns) && Array.isArray(rows)
            && Array.isArray(table.matrix[rows[0]])) {
            const issue = require('./reader-column-identity').columnIdentityIssue(
                table, rows[0], selection.sourceColumns);
            if (issue) {
                const message = `tableBindings[${index}] ${issue}；sourceTableOrdinal=${id}`;
                throw Object.assign(new Error(message), {
                    code: 'READER_TABLE_COLUMN_IDENTITY_INVALID',
                    readerIssues: [{
                        code: 'reader_table_column_identity_invalid',
                        path: `/tableBindings/${index}`,
                        sourceTableOrdinal: id,
                        message
                    }]
                });
            }
        }
    }
}
module.exports = { VERSION, selectionVersion, qualifier, matrixBlock, completeArtifactLines, assertVisibleSelections };
