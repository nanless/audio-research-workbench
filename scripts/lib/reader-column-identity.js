'use strict';

// The flag is an instruction to recheck the original table. Never split a
// sealed cell into invented labels and measurements.
function headerIssue(header) {
    if (!Array.isArray(header) || !header.length) return '';
    const cells = header.map(v => String(v || '').trim());
    if (cells.filter(name => /^pass$/i.test(name)).length > 1) return '重复 pass 指标无法区分统计定义，请核对上标与分母';
    const measurements = cells.slice(1).filter(v =>
        /(?:^|\s)[+−-]?\d+\.\d+(?:\s*(?:±|\/)\s*\d+\.\d+)?%?$/.test(v));
    const rowLabel = /^(?:method|model|system|source|metrics?(?:\[%\])?)\s+\S/i.test(cells[0]);
    const packedSeries = cells.filter(v => /(?:\s\d+\.\d+){3,}$/.test(v)).length >= 2;
    const weekly = /\b[A-Za-z]{3,9}\s+\d{1,2}[-–]\d{1,2}\b/.test(cells[0])
        && cells.filter(v => /^\d+\s*\/\s*\d+$/.test(v)).length >= 2;
    if ((rowLabel && measurements.length >= 2) || packedSeries || weekly) return '疑似数据行进入表头，请核对原表与同版 PDF';
    return '';
}

function columnIdentityIssue(table, row, columns) {
    const labels = columns.map(c => table.matrix[row][c]);
    const issue = headerIssue(labels);
    if (issue) return issue;
    // 只选一个数据集，或从不同数据集各选一个指标，都会让重名列在子集中消失。
    // 仅当原表明确给出跨列分组表头时，才用未选中的同名列判定歧义。
    if (row > 0 && Array.isArray(table.cells)) {
        const parents = new Map();
        const above = table.matrix[row - 1];
        for (const cell of table.cells) {
            if (cell?.row !== row - 1 || cell.header !== true
                || !Number.isInteger(cell.column) || cell.column < 0
                || !Number.isInteger(cell.colspan) || cell.colspan < 2) continue;
            for (let c = cell.column; c < Math.min(above.length, cell.column + cell.colspan); c++) {
                if (above[c]) parents.set(c, above[c]);
            }
        }
        for (const column of columns) {
            const name = table.matrix[row][column];
            if (!name || !parents.has(column)) continue;
            for (const [other, group] of parents) {
                if (group !== parents.get(column) && table.matrix[row][other] === name) {
                    return '同名列缺少区分它们的上层分组，请使用 completeTable 保留完整原表';
                }
            }
        }
    }
    for (const [i, name] of labels.entries()) {
        if (!name || labels.indexOf(name) === i) continue;
        const other = columns[labels.indexOf(name)];
        const parent = table.matrix.slice(0, row).some(above =>
            above[other] && above[columns[i]] && above[other] !== above[columns[i]]);
        if (parent) return '同名列缺少区分它们的上层分组，请保留完整原表';
    }
    return '';
}

module.exports = { headerIssue, columnIdentityIssue };
