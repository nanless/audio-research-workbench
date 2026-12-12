'use strict';

// The flag is an instruction to recheck the original table. Never split a
// sealed cell into invented labels and measurements.
function headerIssue(header) {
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
