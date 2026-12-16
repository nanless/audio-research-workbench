'use strict';

// 核对已采纳稿仍重复计算的无调用会话，限定原退稿、双签、四份来源和同一张表。
const path = require('node:path');
const crypto = require('node:crypto');
const {isDeepStrictEqual:equal} = require('node:util');
const {readRegular,strictJson} = require('./publication-file-primitives');
const {stableHash} = require('./historical-conference-page-projections');
const guard = require('./historical-review-obligation');
const fresh = require('./fresh-arxiv-rewrite-source');

const paperId = 'arxiv:2611.25773';
const key = 'e8db827f23004fd6ed58680017323a6b35c4d185659e6ecdc7c44e1f17cf8228:0';
// 锚定已经核实的第 1 次采纳。它包含原始清单、原签、本文新签、派发、费用和暂存凭证摘要。
const acceptedSha = 'c8aa1e40c4bb78a073fabab10c42728d62ce5edad14d7b8ed6cda4f8320a807d';
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const rows = [0,1,2,6,7,9];
const range = [[69649,69984],[76748,76879],[77247,77306],[77364,77424],[77482,77896]];
const checked = (ok,message) => { if (!ok) throw new Error('历史合并格核验失败：'+message); };
const read = file => strictJson(readRegular(file).bytes,file);
const columns = [0,1,2,3,4,5,6,7];

function sourceProof(bundle,source) {
    checked(bundle.sourceManifestSha256===source.sourceManifestSha256 &&
        sha(bundle.pdf)===source.pdfSha256 && sha(bundle.text)===source.textSha256,'原四文件与签发来源不同');
    const table = bundle.runtimeDetails.structuredArtifacts.tables[11];
    checked(table.ordinal===12 && table.sourceDomSha256==='61d38510f23013ee0535406c66bcbe63a7ab0d0bacbf96fce1824829b96d6f06'
        && table.caption.includes('merged no-call cells include sessions with and without speech'), '表号、来源或合并说明变化');
    const text = Array.from(bundle.text);
    const fragments = range.map(([start,end])=>({start,end,rawSha256:sha(text.slice(start,end).join(''))}));
    const merged = [7,9].map((row,index)=>{
        const matches=table.cells.filter(c=>c.row===row && c.column===8);
        const expected=index===0 ? ['Qwen3-8B','134','85','25','16','40'] : ['DeepSeek','148','46','27','10','69'];
        const rowText=table.matrix[row];
        const cell=matches[0];
        checked(matches.length===1 && cell.colspan===2 && cell.rowspan===1 && cell.text===expected[5]
            && !table.cells.some(c=>c.row===row && c.column===9)
            && equal([rowText[2],...rowText.slice(4,9)],expected)
            && rowText[8]===rowText[9] && expected.slice(1).reduce((a,v)=>a+Number(v),0)===300,
        '两项后端会话数或列跨度变化');
        return {row,sourceDomSha256:cell.sourceDomSha256,text:cell.text};
    });
    return {sourceTableDomSha256:table.sourceDomSha256,ordinal:12,pdfPage:23,fragments,merged};
}

// 只接受原表的既有五个数据行。替换两列无调用投影，展示未调用之外的 Missing 和 Extra。
function verifySelection(binding,proof,corrected) {
    const cols=corrected ? columns : [0,1,2,3,4,5,8,9];
    checked(binding?.sourceType==='artifact_table' && binding.sourceTableOrdinal===12 &&
        binding.sourceTableDomSha256===proof.sourceTableDomSha256 && binding.tableIndex===1 &&
        binding.cellBindings.length===rows.length*cols.length, '表来源、行或列数量变化');
    for(const [y,row] of rows.entries()) for(const [x,col] of cols.entries()){
        const cells=binding.cellBindings.filter(c=>c.renderedRow===y && c.renderedColumn===x);
        const cell=cells[0];
        checked(cells.length===1 && cell.sourceRow===row && cell.sourceColumn===col,'单元格映射不符');
        if (!corrected && col>=8 && [7,9].includes(row)) {
            const m=proof.merged.find(v=>v.row===row);
            checked(m.sourceDomSha256===cell.sourceDomSha256 && m.text===cell.sourceText
                && m.text===cell.renderedText,'原签并未重复显示同一合并格');
        }
    }
}
function verifyCorrection(parent,next,proof) {
    const before=parent.apiReaderPlan, after=next.apiReaderPlan;
    const tables=after.tableBindings;
    checked(tables.filter(t=>t.sourceTableOrdinal===12).length===1,'修订仍有其他表 12 投影');
    verifySelection(tables[0],proof,true);
    const sections=article=>article.split(/^### /mu);
    const old=sections(parent.apiReaderArticle), updated=sections(next.apiReaderArticle);
    const section=updated[5] || '';
    checked(old.length===updated.length && old.every((text,i)=>i===5 || text===updated[i])
        && equal(before.tableBindings.slice(1),tables.slice(1))
        && ['sections','figurePlacements','formulaBindings','conceptBridges','implementationSpecs',
            'readerTitle','oneSentenceThesis'].every(k=>equal(before[k],after[k])),
    '修订越出原第五节和首表的范围');
    const compact=section.normalize('NFKC').replace(/[\s*\\{}]/gu,'');
    checked(!/332|69\|69|40\|40|(?:静默|有声)(?:为|各|共)?(?:69|40)个|(?:原文|论文)[^。]{0,12}算术出入/u.test(compact),
        '修订仍保留错误拆分或错误总数');
    for (const [model,counts] of [['DeepSeek',[148,46,27,10,69]],['Qwen3-8B',[134,85,25,16,40]]]) {
        const total=counts[4];
        const equation=counts.join('+')+'=300';
        const label=new RegExp('(?:[无未]调用(?:的会话)?(?:合计|共|总数为|为)?'+total+'(?![0-9])|'+total+'个[无未]调用)','u');
        const correct=compact.split(/[。；]/u).some(s=>{
            if (!s.includes(model) || !label.test(s)) return false;
            const values=s.match(/[0-9]+/gu)?.map(Number) || [];
            let pos=-1;
            return compact.includes(equation) || [...counts,300].every(v=>(pos=values.indexOf(v,pos+1))>=0);
        });
        checked(correct,'缺少后端无调用合计或会话数复算 '+model);
    }
}
function guidance() {
    return {severity:'error',description:
        '前次修订仍重复计算表 12 的合并格。只改 /sections/4/body 中第一张表、其导语和解读，以及 /tableBindings/0，保留其他已核实内容。'
        +'封存 PDF 第 23 页表 12 的图注明确，合并的无调用格包含有声和静默两类，只给合计。'
        +'原表行 7 和 9 的第 8 列跨两格，不能按展开后的重复数分拆。保留行索引 [0,1,2,6,7,9]，第一表改用列索引 [0,1,2,3,4,5,6,7]，末两列为 Missing 和 Extra，所有表格单元格同步重新绑定。'
        +'用原文交代无调用合计，分别写清 Qwen3-8B 后端无调用共 40 个、DeepSeek 后端无调用共 69 个，均无单独拆分。'
        +'请在正文明确写出 134+85+25+16+40=300 和 148+46+27+10+69=300 这两个算式。'
        +'不要保留 332、重复拆分或指责论文算错的说法。严格区分其他直接调用行已经给出分项的情况。'};
}

function derive(view,original,files,identity) {
    const item=original.targets.find(x=>x.paperId===paperId);
    const issue=item?.issues.find(x=>x.key===key);
    checked(item?.action==='reader' && issue?.kind==='content' && issue.unit==='text'
        && issue.paperId===paperId,'仅支持已核实的表 12 原始内容拒稿');
    const root=files.historicalDirectRewriteExecutionDir;
    const current=guard.marker(root,item.parent.runId);
    checked(current && (current.sha===acceptedSha || current.value.residualPriorSha256===acceptedSha),
        '原采纳状态不存在、已移交其他修订或并非本案');
    const directory=path.join(root,item.parent.runId,item.parent.source.sourceRunIdentitySha256,'review-corrections');
    const record=readRegular(current.sha===acceptedSha ? guard.filename(root,item.parent.runId)
        : path.join(directory,current.value.manifestSha256,'prior-state.json'));
    checked(record.sha256===acceptedSha,'父采纳凭证漂移');
    const state=strictJson(record.bytes,'上轮采纳');
    checked(state.manifestSha256===original.manifestSha256 && state.fulfilledTargetSha256===stableHash(item)
        && state.paperId===paperId && state.status==='accepted' && state.generation===1,
    '仅限已核实的第 1 轮父签与完整原清单');
    const transaction=path.join(directory,state.manifestSha256);
    const receipt=read(path.join(transaction,'ready.json'));
    const parent=receipt.entry;
    checked(stableHash(parent)===state.acceptedEntrySha256 && parent.attempts===item.parent.attempts+1
        && receipt.receiptSha256===state.receiptSha256 && equal(parent.source,item.parent.source),'父签或来源变化');
    const accepted=read(path.join(transaction,'analysis.json'));
    const prior=read(path.join(transaction,'parent-analysis.json'));
    const proof=sourceProof(fresh.readFreshArxivRewriteSource({
        rootDir:files.freshArxivFetchedSourcesDir,arxivId:paperId.slice(6),generation:parent.source.generation
    }),parent.source);
    for(const article of [prior,accepted]) verifySelection(article.apiReaderPlan.tableBindings[0],proof,false);
    const page=readRegular(path.join(parent.staging.directory,'pages',issue.path));
    const lines=accepted.apiReaderArticle.split('\n');
    checked(page.sha256==='207fd1e8e6900b0d27d0b07abac3606449cb2c8c038c4e3c398d3caf56ecc094'
        && lines[84].includes('332') && lines[82].includes('69 | 69')
        && issue.description.includes('69 | 69') && lines[81].includes('40 | 40')
        && [75,77,82,83,85].every(n=>page.bytes.includes(lines[n-1])),
    '已采纳稿或其暂存页未保留同一处错误');
    const residual={...proof,priorStateFileSha256:acceptedSha,priorReceiptSha256:state.receiptSha256,
        priorManifestSha256:state.manifestSha256,priorTargetSha256:state.fulfilledTargetSha256,
        pageSha256:page.sha256,articleSha256:accepted.apiReaderArticleSha256,planSha256:accepted.apiReaderPlanSha256,
        nodes:[75,77,82,83,85].map(line=>({line,lineSha256:sha(lines[line-1])})),
        feedbackSha256:stableHash(guidance())};
    const target={paperId,action:'reader',parent:identity(parent),issues:[issue],residual};
    const body={contract:'historical-review-residual-v1',header:view.header,targets:[target]};
    const manifest={...body,manifestSha256:stableHash(body)};
    checked(current.sha===acceptedSha || current.value.manifestSha256===manifest.manifestSha256,
        '已有不同的后续修订');
    return {parent,target,manifest,file:path.join(view.dir,'residual-'+manifest.manifestSha256+'.json')};
}
module.exports={derive,guidance,verifyCorrection,verifySelection};
