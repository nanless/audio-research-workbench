'use strict';

// 将历史拒稿定位到已签稿既有行，只转交可从封存 PDF 唯一重放的数值原句。
const path = require('node:path');
const crypto = require('node:crypto');
const { readRegular, strictJson } = require('./publication-file-primitives');
const { stableHash } = require('./historical-conference-page-projections');
const quoted = require('./reader-sealed-pdf-quote-evidence');
const verified = new WeakMap();
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const whole = n => Number.isSafeInteger(n) && n >= 0;
function check(ok, message) {
    if (!ok) throw new Error('历史原句核验失败：' + message);
}
function exact(value, fields) {
    check(value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).sort().join(',') === fields.slice().sort().join(','), '只接受原句地址，禁止自由文本或附加指令');
}
function routeKeys(route) {
    if (!Object.hasOwn(route,'evidence')) return route;
    exact(route,['action','key','evidence']);
    check(['reader','upstream'].includes(route.action),'只有待修的真实内容项可以引用原文');
    return { key:route.key,action:route.action };
}
function attach(targets, routes) {
    const referenced = new Map(routes.filter(r=>Object.hasOwn(r,'evidence')).map(r=>[r.key,r.evidence]));
    for (const t of targets) {
        const records=[];
        for (const i of t.issues) {
            if (!referenced.has(i.key)) continue;
            const item=referenced.get(i.key);
            exact(item,['targetSha256','issueSha256','fragments']);
            check(i.kind==='content' && ['text','images'].includes(i.unit) && item.targetSha256===stableHash(t)
                && item.issueSha256===stableHash(i), '原签、来源、分流、问题或整篇错误集合变化');
            check(Array.isArray(item.fragments) && item.fragments.length>=1 && item.fragments.length<=8,
                '每个问题只接受一至八段数值证据');
            for(const f of item.fragments) {
                exact(f,['page','start','end','rawSha256','node']);
                exact(f.node,['field','line','lineSha256']);
                check(whole(f.page) && f.page>0 && whole(f.start) && whole(f.end) && f.end-f.start>=12
                    && f.end-f.start<=220 && digest(f.rawSha256) && whole(f.node.line) && f.node.line>0
                    && digest(f.node.lineSha256) && (f.node.field==='apiReaderArticle'
                        || t.action==='upstream' && f.node.field==='analysis'), '越界的页码、原句或节点');
            }
            records.push({key:i.key,...item});
            referenced.delete(i.key);
        }
        if (records.length) {
            const all=records.flatMap(r=>r.fragments);
            check(all.length<=8 && new Set(all.map(f=>f.rawSha256)).size===all.length, '单篇原句重复或超过八处');
            t.factEvidence=records;
        }
    }
    check(!referenced.size,'证据没有对应的待修事实');
}
// 限制为原数据行、量值与单位。不从请求中读取评论、改写措辞、替换值或 URL。
const units=new Set(('a an of the at on to from and by in with over into where per for across approximately '
    +'score h f db ms g hz khz s sec seconds second hour hours m k million thousand percentage percent '
    +'points samples conversation frames conditions noise keywords fp int dtw lite precision accuracy '
    +'these goals jep av l b encoder judgments method methods clips native languages unique '
    +'countries origin d vlog lmvd on acc points').split(' '));
function safeFragment(raw) {
    check(/^[a-zA-Z0-9 %.,:+()\n\t/±×−–-]+$/.test(raw) && !/\/\//.test(raw)
        && (raw.replace(/-\n/g,'').toLowerCase().match(/[a-z]+/g)||[]).every(w=>units.has(w)),
    '只支持可验证数值行和计量单位，其他叙述需独立复核');
}
function numbers(text) {
    const out=new Set();
    const normalized=text.replace(/-\n/g,'').replace(/(?<=\d),(?=\d{3}(?:[^\d]|$))/g,'');
    for(const m of normalized.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)(?:\s*(million|M)\b)?(?!\d|\.\d)/g)){
        const value=Number(m[1])*(m[2]?1000000:1);
        if (Number.isFinite(value) && ((m[1].includes('.') && m[1].replace('.','').length>=3) || value>=10 && !m[1].includes('.') || value>=100000)) {
            out.add(String(value));
        }
    }
    return out;
}
function recoverParent(entry,t,manifestSha256,root){
    const original=path.join(root,t.parent.runId,t.parent.source.sourceRunIdentitySha256);
    check(original===entry.analysis.directory && stableHash(entry)===t.parent.parentEntrySha256,'父稿目录或登记表不符');
    let data=readRegular(path.join(original,'analysis.json'));
    if(data.sha256!==t.parent.analysisFileSha256) {
        data=readRegular(path.join(original,'review-corrections',manifestSha256,'parent-analysis.json'));
    }
    const record=strictJson(data.bytes,'拒稿原签');
    check(data.sha256===t.parent.analysisFileSha256 && stableHash(record)===t.parent.analysisRecordSha256
        && record.directPaperId===t.paperId && record.sourceSha256===t.parent.source.textSha256,
    '原签分析字节、论文或正文来源不一致');
    return record;
}
function resolve(view, manifest, t, files) {
    if(!t.factEvidence) return;
    verified.delete(t);
    const entry=view.entries.get(t.paperId);
    const parent=recoverParent(entry,t,manifest.manifestSha256,files.historicalDirectRewriteExecutionDir);
    const source=t.parent.source;
    const expectation={rootDir:files.freshArxivFetchedSourcesDir,arxivId:t.paperId.slice(6),
        generation:source.generation,sourceManifestSha256:source.sourceManifestSha256,
        sourceSnapshotSha256:source.sourceSnapshotSha256,snapshotMode:'historical'};
    // 仅用四文件核过的历史来源调用已有引文提取器。先按页取原始字符，再核唯一片段凭证。
    const {document}=quoted.deriveBundle(expectation);
    check(document.available && document.pdfSha256===source.pdfSha256, '封存 PDF 不可核验');
    const codepoints=Array.from(document.rawFullText);
    const fragments=t.factEvidence.flatMap(r=>r.fragments);
    const raw=fragments.map(f=>{
        const bounds=document.pageRanges.find(p=>p.page===f.page);
        check(bounds && bounds.rawStartCodePoint+f.end<=bounds.rawEndCodePoint,'原句超出原始页');
        const text=codepoints.slice(bounds.rawStartCodePoint+f.start,bounds.rawStartCodePoint+f.end).join('');
        check(sha(text)===f.rawSha256,'原文字符或页码漂移');
        safeFragment(text);
        return text;
    });
    const results=quoted.deriveBundle(expectation,raw).results;
    const messages=new Map();
    let position=0;
    for(const record of t.factEvidence) {
        const issue=t.issues.find(i=>i.key===record.key);
        const page=readRegular(path.join(view.dir,'generation','bundle',issue.path));
        check(page.sha256===issue.pageSha256, '原拒稿页面变化');
        const onPage=numbers(page.bytes.toString('utf8')), reported=numbers(issue.description);
        const anchors=new Set();
        const sources=[];
        for(const f of record.fragments){
            const proof=results[position++], e=proof.evidence;
            check(proof.eligible && e.rawFragmentSha256===f.rawSha256 && e.rawFragment===raw[position-1]
                && e.pdfSha256===source.pdfSha256 && e.pages.length===1 && e.pages[0].page===f.page
                && e.pages[0].fragmentStartCodePoint===f.start && e.pages[0].fragmentEndCodePoint===f.end,
            '封存 PDF 引文不能在指定原页及字符位置唯一重放');
            const line=parent[f.node.field]?.split('\n')[f.node.line-1];
            check(line && sha(line)===f.node.lineSha256, '原稿节点不存在或原句字节变化');
            const values=numbers(line);
            const overlap=[...numbers(e.rawFragment)].filter(x=>reported.has(x)&&onPage.has(x)&&values.has(x));
            check(overlap.length>0,'原文、既有节点、刊登页面和拒稿缺共同数值锚点');
            for(const x of overlap)anchors.add(x);
            sources.push({field:f.node.field,line:f.node.line,page:f.page,quote:e.rawFragment});
        }
        check(anchors.size>=2 && (anchors.size>=3 || [...anchors].some(a=>a.includes('.') || Number(a)>=100000)),
            '同一问题必须有两个不同的共同数值，普通整数须有三个');
        messages.set(issue.key,'请仅核对下列已绑定原稿位置和 PDF 数值证据。需要复算时，分别注明作者报告值和按显示数字复算的结果。'
            +'若原文不同位置存在口径或精度差异，保留各自来源和适用条件，不要强行统一。\n'+JSON.stringify(sources));
    }
    verified.set(t,{sha256:stableHash(t),messages});
}
function issueGuidance(target, issue) {
    if(!target.factEvidence?.some(r=>r.key===issue.key)) return null;
    const bound=verified.get(target);
    check(bound && stableHash(target)===bound.sha256 && bound.messages.has(issue.key),'原始证据未经重放或已变化');
    return {severity:'error',description:bound.messages.get(issue.key)};
}
module.exports={routeKeys,attach,resolve,issueGuidance};
