'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test'), assert = require('node:assert/strict');
const child = require('node:child_process');
const api = require('../scripts/lib/daily-column-release');
const binding = require('../scripts/lib/reader-resource-binding');
const score = require('../scripts/lib/publication-score');

test('Require adjacent visible author statement, column evidence and a unique full-document release URL', () => {
    const code = `
import sys,fitz
sys.path.insert(0,'scripts')
from reader_daily_pdf_column_release import project
url="https://github.com/test-owner/example"
def fixture(case):
    with fitz.open() as doc:
        p=doc.new_page(width=612,height=792)
        def text(x,y,v,hidden=False):
            p.insert_text((x,y),v,fontname='Times-Roman',fontsize=10,render_mode=3 if hidden else 0)
        text(54,400,'and ranks first.')
        text(132,400,('Their' if case=='other' else 'Our')+' code and models are available at',case=='hidden')
        text(54,414,url+'.')
        text(60,429,'Index Terms - example.')
        text(315,400,'models (X [20], Y [21], Meta-')
        if case!='missing':text(315,414,'CLIP 2 bigG/14 [22]).')
        if case=='duplicate': doc.new_page().insert_text((20,20),url)
        if case=='retraction': doc.new_page().insert_text((20,20),'Our release was withdrawn.')
        return doc.tobytes()
for case in ['original','hidden','other','missing','duplicate','retraction']:
    print(case,bool(project(fixture(case),url)))
`;
    const result = child.execFileSync('bash', ['scripts/python-runtime.sh', '-B', '-c', code],
        { cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8' });
    assert.deepEqual(result.trim().split('\n'), [
        'original True', 'hidden False', 'other False', 'missing False', 'duplicate False', 'retraction False'
    ]);
});

test('An interleaved line, file presence or a self-issued proof cannot promote a resource', () => {
    const url = 'https://github.com/test-owner/example';
    const sourceQuote = 'Our code and models are available at models (X [20], Y [21], Meta-\n ' + url;
    const text = sourceQuote + '. CLIP 2 bigG/14 [22]).';
    const row = {type:'third_party', origin:'paper_source', originalUrl:url, finalUrl:url, redirects:[],
        status:200, availability:'available', retryable:false, sourceQuote};
    const identity = {sourceTextSha256:require('node:crypto').createHash('sha256').update(text).digest('hex'),
        resources:[row]};
    const probe = [{platform:'github',url,canonicalUrl:url,repoId:'test-owner/example',ok:true,status:200,
        fileListingStatus:'complete',hasCodeFiles:true,hasWeightFiles:true,hasDatasetFiles:true,
        treeTruncated:false,privateRepo:false,placeholderSuspected:false}];
    assert.deepEqual(binding.paperSourceResourceFacets(text,url),['third_party']);
    assert.throws(()=>score.preflightPublication(identity,text,probe,'2401.12345'), {code:'PUBLICATION_EVIDENCE_REVIEW'});
    assert.equal(api.authorize(identity.resources,{arxivId:'2401.12345'},text,probe),identity.resources);
    for (const roles of [['code'],['model'],['dataset'],['code','model','dataset'],['code','model']]) {
        const resources = roles.map(type=>({...row,type,dailyPdfColumnRelease:{url}}));
        assert.throws(()=>api.checkSet({resources},probe), {code:'DAILY_COLUMN_RELEASE_INTEGRITY'});
    }
});
