'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { committedExpectations } = require('../scripts/lib/publication-web-evidence');
const verify = require('../scripts/verify-web');
const oid = 'b'.repeat(40);
const page = { file: 'content/posts/p.md', url: 'https://example.com/posts/p/' };
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const baseId = '2612.12345';
const resolvedId = baseId + 'v2';
const absUrl = 'https://arxiv.org/abs/' + resolvedId;
const pdfUrl = 'https://arxiv.org/pdf/' + resolvedId + '.pdf';
const citation = { arxivId: baseId, id: resolvedId, arxivVersionedId: resolvedId, absUrl, pdfUrl };
const sidecars = {
    'citation.json': JSON.stringify(citation),
    'rethink-context.json': JSON.stringify(citation),
    'citation.bib': 'eprint = {' + resolvedId + '}\nurl = {' + absUrl + '}',
    'citation.ris': 'ID  - ' + resolvedId + '\nUR  - ' + absUrl + '\nL1  - ' + pdfUrl
};

function fixture(files = sidecars, changes = {}) {
    const bytes = new Map();
    const records = {};
    for (const [name, body] of Object.entries(files)) {
        const url = '/client/papers/2026-12-11/2612-12345/' + name;
        records[name] = { url, sha256: hash(body) };
        bytes.set('static' + url, Buffer.from(body));
    }
    const proof = hash('manifest');
    const fields = { id: baseId, versioned_id: resolvedId, version: 2, abs_url: absUrl, pdf_url: pdfUrl };
    const markdown = ['---', 'title: "A & B"', ...Object.entries(fields).map(([k, v]) =>
        'paper_digest_arxiv_' + k + ': ' + JSON.stringify(v)),
    'paper_digest_version_manifest_sha256: "' + proof + '"',
    'paper_digest_sidecars: ' + JSON.stringify(records), '---', '[arXiv 原文](' + absUrl + ')'].join('\n');
    bytes.set(page.file, Buffer.from(markdown));
    const manifest = { files: [...bytes].map(([path, buf]) => ({ path, sha256: hash(buf) })),
        publicationVersions: { [page.file]: { candidateId: baseId, resolvedId, sourceManifestSha256: proof,
            attachments: [...bytes.keys()].filter(key => key !== page.file).sort(), ...changes } },
        publishedPapers: [{ arxivId: baseId, freshRewriteProvenance: { sourceManifestSha256: proof } }] };
    return committedExpectations(manifest, [page], oid,
        specs => new Map(specs.map(s => [s, bytes.get(s.slice(41))]))).get(page.file);
}

test('正式附件指向旧版或缺项时拒绝', () => {
    assert.equal(fixture().version, resolvedId);
    assert.throws(() => fixture(sidecars, { resolvedId: baseId + 'v1' }));
    assert.throws(() => fixture(sidecars, { attachments: [] }));
    assert.throws(() => fixture({ ...sidecars, 'citation.ris': sidecars['citation.ris'].replace('v2', 'v1') }));
    assert.throws(() => fixture({ 'citation.json': '{}' }));
});

test('完整标题、页面版号及四个附件独立核验', async () => {
    const compare = (title, version, badFile = '') => verify.checkedPublicationPage(page, fixture(), verify.SITE_TITLE_MARKER, {
        fetchImpl: async url => ({ url, status: 200, text: async () => url === page.url
            ? '<title>' + title + ' | 音频研究门户</title><p class=research-version>引用版本 ' + version + '</p>'
            : url.endsWith('/' + badFile) ? 'old' : sidecars[url.split('/').at(-1)] })
    });
    const valid = await compare('A &amp; B', resolvedId);
    assert.ok(valid.fullTitleOk && valid.versionOk && valid.attachments.length === 4 && valid.attachments.every(x => x.ok));
    assert.equal((await compare('另一篇标题', resolvedId)).fullTitleOk, false);
    assert.equal((await compare('A &amp; B', baseId + 'v1')).versionOk, false);
    assert.equal((await compare('A &amp; B', resolvedId, 'citation.bib')).attachments.filter(x => !x.ok).length, 1);
});

test('网页收尾检查清单、标题、重复页、附件和部署 job', () => {
    const { hasPageCoverage } = require('../scripts/lib/publication-web-evidence');
    const item = { ...page, status: 200, ok: true, titleOk: true, fullTitleOk: true,
        redirectOk: true, expectedTitle: '完整标题', title: '完整标题 | 站点' };
    const web = { pageEvidenceVersion: 1, checked: 1, expected: 1, ok: 1, failed: 0, partial: false,
        deploy: { status: 'completed', conclusion: 'success', jobVerified: true }, results: [item] };
    const files = [{ path: item.file }];
    assert.ok(hasPageCoverage(web, files));
    for (const changes of [{ title: '另一篇 | 站点' }, { attachmentsRequired: true }, { status: 204 },
        { expectedVersion: '2612.12345v1', actualVersions: ['2612.12345v2'], versionOk: true }]) {
        assert.ok(!hasPageCoverage({ ...web, results: [{ ...item, ...changes }] }, files));
    }
    assert.ok(!hasPageCoverage({ ...web, deploy: {} }, files));
    assert.ok(!hasPageCoverage({ ...web, ok: 2, expected: 2, checked: 2, results: [item, item] },
        [...files, { path: 'content/posts/b.md' }]));
});

test('日更新凭证不能用只有合计数的旧网页记录收尾', t => {
    const fs = require('node:fs');
    const path = require('node:path');
    const currentDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'verified-'));
    t.after(() => fs.rmSync(currentDir, { recursive: true }));
    const { readVerifiedDailyWebArtifact } = require('../scripts/publish-finish');
    const { recordHeader } = require('../scripts/lib/protocol-codec');
    const date = '2026-12-09';
    const manifest = JSON.stringify({ files: [{ path: page.file }] });
    fs.writeFileSync(path.join(currentDir, 'blog-generation-manifest-' + date + '.json'), manifest);
    const artifact = { ...recordHeader(verify.ARTIFACT_FORMAT, verify.ARTIFACT_FORMAT),
        publicationOid: oid, generationManifestSha256: hash(manifest), date,
        expected: 1, checked: 1, ok: 1, failed: 0, partial: false,
        deploy: { status: 'completed', conclusion: 'success', jobVerified: true } };
    function read(requireCoverage) {
        fs.writeFileSync(path.join(currentDir, 'web-verification-' + date + '.json'), JSON.stringify(artifact));
        return readVerifiedDailyWebArtifact({ currentDir, date, manifestSha: hash(manifest), receiptCommit: oid, requireCoverage }).verified;
    }
    assert.equal(read(false), true);
    assert.equal(read(true), false);
    artifact.pageEvidenceVersion = 1;
    artifact.results = [{ ...page, expectedTitle: '原题', title: '原题 | 站点', titleOk: true,
        status: 200, ok: true, fullTitleOk: true, redirectOk: true }];
    assert.equal(read(true), true);
    artifact.results[0].url = 'https://example.com/posts/different/';
    assert.equal(read(true), false);
});
