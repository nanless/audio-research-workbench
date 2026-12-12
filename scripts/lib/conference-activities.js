'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest, reviewState } = require('./research-links');
const codec = require('./protocol-codec');
const contract = 'conference-activity-plan';

function planActivities(conference, rows, reviews = {}) {
    if (!conference || conference.id !== 'eccv-2026' || conference.year !== 2026) throw Error('尚未核验该会议的多展示规则');
    if (!reviews || typeof reviews !== 'object' || Array.isArray(reviews)) throw Error('活动复核表无效');
    const groups = [], byPdf = new Map(), byId = new Map(), representatives = new Map();
    const activities = rows.map(({record,sha256}, metadataIndex) => {
        if (!record || byId.has(record.id) || !/^eccv2026-\d+$/.test(record.id)) throw Error('活动身份缺失或重复');
        byId.set(record.id,record);
        if (sha256 != null) {
            if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('PDF 摘要无效');
            if (!byPdf.has(sha256)) byPdf.set(sha256,[]);
            byPdf.get(sha256).push(record);
        }
        return {id:record.id, metadataIndex, track:record.track, recordUrl:record.recordUrl,
            pdfFile:record.pdfFile, pdfSha256:sha256 ?? null, metadataSha256:digest(record)};
    });
    const known = new Set();
    for (const [pdfSha256, set] of byPdf) {
        if (set.length < 2) continue;
        const ordered = [...set].sort((a,b)=>a.id < b.id ? -1 : 1);
        const first = ordered[0];
        const ids = ordered.map(r=>r.id);
        const evidenceSha256 = digest({conference,pdfSha256,records:ordered});
        known.add(evidenceSha256);
        const eligible = ordered.every(r=>r.title && r.title===first.title
            && Array.isArray(r.authors) && r.authors.length && isDeepStrictEqual(r.authors,first.authors)
            && r.doi===first.doi && r.pdfUrl===first.pdfUrl
            && /^https:\/\/media\.eventhosts\.cc\/Conferences\/ECCV2026\/pdfs\/\d+\.pdf$/.test(r.pdfUrl)
            && r.pdfFile==='pdfs/'+r.id+'.pdf'
            && ['Accept Poster','Spotlight','Oral'].includes(r.track)
            && r.recordUrl==='https://eccv.ecva.net/virtual/2026/'+
                ({'Accept Poster':'poster',Spotlight:'spotlight',Oral:'oral'}[r.track] || 'invalid')+'/'+r.id.split('-')[1])
            && new Set(ordered.map(r=>r.track)).size===ordered.length
            && ordered.some(r=>r.track==='Accept Poster');
        const {confirmed} = reviewState(evidenceSha256,reviews[evidenceSha256] ?? []);
        if (confirmed && !eligible) throw Error('同 PDF 的作者、题名、官方地址或展示关系冲突，禁止合并');
        const primary = confirmed ? ordered.find(r=>r.track==='Accept Poster').id : null;
        if (primary) for (const id of ids) representatives.set(id,primary);
        groups.push({ids,pdfSha256,evidenceSha256,eligible,primary});
    }
    if (Object.keys(reviews).some(key=>!known.has(key))) throw Error('活动复核表引用了其他版本或会议');
    for (const row of activities) row.representative = representatives.get(row.id) || row.id;
    const analysisIds = [...new Set(activities.map(a=>a.representative))].sort();
    return codec.record(contract,{conference,activities,groups,reviews,analysisIds,
        activitySetSha256:digest(activities),analysisSetSha256:digest(analysisIds)});
}

function assertProjection(plan, members) {
    if (!codec.isCurrentHeader(plan,contract) || digest(plan.activities)!==plan.activitySetSha256
        || digest(plan.analysisIds)!==plan.analysisSetSha256
        || !isDeepStrictEqual(members.map(m=>m.identity.value).sort(),plan.analysisIds)) throw Error('活动与分析成员集合不匹配');
    const reps = new Set(plan.analysisIds);
    const byId = new Map(plan.activities.map(a=>[a.id,a]));
    if (byId.size!==plan.activities.length || plan.activities.some((a,i)=>a.metadataIndex!==i || !reps.has(a.representative))
        || members.some(m=>byId.get(m.identity.value)?.metadataIndex!==m.metadataIndex)) throw Error('活动映射有遗漏或重复');
}

function assertSelected(plan, identities) {
    const ids = new Set(plan.analysisIds);
    if (new Set(identities).size!==identities.length || identities.some(id=>!ids.has(id))) {
        throw Error('暂存或导入包含重复展示或未授权身份');
    }
}
module.exports = { planActivities, assertProjection, assertSelected };
