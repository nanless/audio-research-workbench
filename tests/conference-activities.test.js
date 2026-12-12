'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const discovery = require('../scripts/lib/conference-discovery');
const activities = require('../scripts/lib/conference-activities');
const acquisition = require('../scripts/lib/official-conference-acquisition-extended');
const links = require('../scripts/lib/research-links');
const event = (id, track) => ({id,name:'Example',authors:['Alpha','Beta'],decision:track,
    virtualsite_url:'/virtual/2026/'+(track==='Accept Poster'?'poster':'oral')+'/'+id,
    paper_pdf_url:'https://media.eventhosts.cc/Conferences/ECCV2026/pdfs/12.pdf'});
const poster = event(100,'Accept Poster'), oral = event(200,'Oral');
const metadata=()=>acquisition.parseEccvVirtualJson({results:[poster,oral]});
function confirm(group) {
    return {action:'confirm',reason:'fixture: same official PDF, distinct sessions',reviewer:'fixture',
        evidenceSha256:group.evidenceSha256,previous:null};
}

test('discovery preserves two sessions but admits exactly one reviewed analysis identity', t=>{
    const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'activities-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const metadataFile=path.join(dir,'metadata.json'),pdfRoot=path.join(dir,'pdf');
    fs.mkdirSync(path.join(pdfRoot,'pdfs'),{recursive:true});
    const data=metadata();
    fs.writeFileSync(metadataFile,JSON.stringify(data));
    for (const p of data.papers) fs.writeFileSync(path.join(pdfRoot,p.pdfFile),'%PDF-1.7\nSame paper');
    const args={metadataFile,pdfRoot,adapter:'official-proceedings',conferenceId:'eccv-2026',year:2026};
    const preview=discovery.discoverConference(args);
    assert.equal(preview.manifest.members.length,2);
    const group=preview.activityPreview[0];
    const review=confirm(group);
    const approved=discovery.discoverConference({...args,activityReviews:{[group.evidenceSha256]:[review]}});
    assert.equal(approved.report.counts.metadataRecords,2);
    assert.equal(approved.report.counts.orphanPdfFiles,0);
    assert.equal(approved.manifest.members.length,1);
    const files=['manifest','report'].map(k=>{
        const f=path.join(dir,k+'.json');
        fs.writeFileSync(f,discovery.canonicalBytes(approved[k]));
        return f;
    });
    const handle=discovery.loadDiscoveryHandle(...files);
    assert.equal(discovery.replayDiscoveryMembers(handle).length,1);
    assert.equal(require('../scripts/lib/conference-filter').catalogFromDiscoveryHandle(handle).members.length,1);
    assert.throws(()=>activities.assertSelected(approved.manifest.activityPlan,['eccv2026-200']));
    const revoked=discovery.discoverConference({...args,activityReviews:{[group.evidenceSha256]:[review,
        {...review,action:'revoke',previous:links.digest(review)}]}});
    assert.equal(revoked.manifest.members.length,2);
    approved.manifest.activityPlan.activities.pop();
    assert.throws(()=>discovery.validateDiscoveryBundle(approved.manifest,discovery.buildReport(approved.manifest)));
    fs.writeFileSync(path.join(pdfRoot,data.papers[1].pdfFile),'%PDF-1.7\nDifferent');
    assert.throws(()=>discovery.loadDiscoveryHandle(...files),/摘要变化/);
});

test('same title does not grant merging across different PDF, author, URL or conference',()=>{
    const {conference,papers}=metadata();
    const rows=papers.map(record=>({record,sha256:'a'.repeat(64)}));
    const group=activities.planActivities(conference,rows).groups[0];
    const review={[group.evidenceSha256]:[confirm(group)]};
    for(const patch of [{authors:['Beta','Alpha']},{title:'Other'},{pdfUrl:'https://example.com/new.pdf'}]) {
        const changed=[rows[0],{...rows[1],record:{...rows[1].record,...patch}}];
        const mismatch=activities.planActivities(conference,changed).groups[0];
        assert.equal(mismatch.eligible,false);
        assert.throws(()=>activities.planActivities(conference,changed,{[mismatch.evidenceSha256]:[confirm(mismatch)]}));
    }
    assert.throws(()=>activities.planActivities({...conference,year:2025},rows,review));
    assert.throws(()=>activities.planActivities(conference,[rows[0],{...rows[1],sha256:'b'.repeat(64)}],review));
    assert.throws(()=>acquisition.parseEccvVirtualJson({results:[poster,{...poster,name:'changed'}]}));
});
