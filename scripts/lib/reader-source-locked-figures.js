'use strict';
// 只识别程序按源 PDF 图注锁定生成的图片 alt。最终的 Markdown 图片由程序按
// apiReaderFigures 的 caption/label/url 注入；模型可控正文若再次写出同一旧句，
// 这里不会删除，必须由事实反馈校验继续拒绝。
function stripSourceLockedFigureAlts(paper, text) {
    const source = String(text || '');
    if (!paper || !Array.isArray(paper.apiReaderFigures) || !source) return source;
    // 延迟加载，避免 daily-fact-review 与 deep-analyzer 的模块环在载入期互等。
    const deep = require('../deep-analyzer');
    let output = source;
    for (const figure of paper.apiReaderFigures) {
        const alt = deep.readerFigureAlt(figure);
        if (typeof alt !== 'string' || !alt.trim()) continue;
        const urls = new Set([figure.url, figure.sourceLocationUrl]
            .filter(url => typeof url === 'string' && url));
        for (const url of urls) {
            const markdown = `![${alt}](${url})`;
            if (output.includes(markdown))
                output = output.split(markdown).join(`![](${url})`);
        }
    }
    return output;
}
module.exports = { stripSourceLockedFigureAlts };
