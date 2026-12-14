'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const acqExt = require('../scripts/lib/official-conference-acquisition-extended.js');
const acqCli = require('../scripts/official-conference-acquire.js');
const discovery = require('../scripts/lib/conference-discovery.js');
const evidenceApi = require('../scripts/lib/conference-filter-evidence.js');
const filter = require('../scripts/lib/conference-filter.js');
const codec = require('../scripts/lib/protocol-codec.js');
const paperIdentity = require('../scripts/lib/paper-identity.js');

const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const SAMPLE_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');

function makeTmpDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeResponse(status, payload, contentType = 'text/html; charset=utf-8', extraHeaders = {}) {
    const buf = Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
    const headersMap = new Map([
        ['content-type', contentType],
        ['content-length', String(buf.length)],
        ...Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])
    ]);
    return {
        status,
        headers: {
            get(name) {
                return headersMap.get(String(name).toLowerCase()) ?? null;
            }
        },
        body: { async cancel() {} },
        async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
    };
}

function assertAllPapersMeetIdentityContract(papers) {
    assert.ok(papers.length > 0);
    for (const paper of papers) {
        assert.match(paper.id, /^[A-Za-z0-9._-]{1,200}$/, `invalid id: ${paper.id}`);
        assert.equal(paperIdentity.validateOfficialUrl(paper.recordUrl, paper.id), paper.recordUrl);
        assert.ok(Array.isArray(paper.authors) && paper.authors.length >= 1 && paper.authors.length <= 1000);
        assert.equal(new Set(paper.authors).size, paper.authors.length);
        if (paper.pdfUrl !== null) {
            assert.notEqual(paper.pdfUrl, paper.recordUrl);
        }
    }
}

test('2026 extended providers registry exposes all 32 conferences and CLI parses every one', t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-registry-');
    const expectedProviders = [
        // 16 active vertical 2026 + 3 existing vertical
        'dcase-2026', 'smc-2026', 'avsp-2026', 'mlcslm-2026', 'wochat-2026', 'dc-2026',
        'sigdial-2026', 'iwsds-2026', 'sigul-2026', 'speakable-2026', 'salma-2026',
        'impactspeech-2026', 'nlp4musa-2026', 'trustaudio-2026', 'audio-aaai-2026',
        'ismir-2026', 'waspaa-2025', 'asru-2025', 'slt-2026',
        // 11 active general 2026 + 2 existing/2025 general
        'emnlp-2026', 'eccv-2026', 'lrec-2026', 'wacv-2026', 'ijcai-2026',
        'aacl-2026', 'conll-2026', 'starsem-2026', 'neurips-2026', 'neurips-2025',
        'icme-2026', 'acmmm-2026', 'icmr-2026'
    ];
    const listed = acqExt.listProviderIds();
    assert.equal(listed.length, expectedProviders.length);
    for (const id of expectedProviders) {
        assert.equal(acqExt.hasProvider(id), true, `missing provider ${id}`);
        const provider = acqExt.providerFor(id);
        const parsed = acqCli.parseArgs(
            ['catalog', '--provider', id, '--conference-id', id, '--year', String(provider.conference.year), '--dry-run'],
            { acquisitionRoot: tmpRoot }
        );
        assert.equal(parsed.providerId, id);
        assert.equal(parsed.year, provider.conference.year);
    }
});

test('dcase-proceedings-html parses DCASE 2026 HTML including non-ASCII percent-encoded PDF URL, nested affiliations, and end-to-end discovery', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-dcase-');
    const dcaseHtml = `
      <div class="tab-pane">
        <div class="row paper-card">
          <div class="col-md-1"><span class="item-tag">P3-1</span></div>
          <div class="col-md-11">
            <h4><strong>Acoustic Scene Classification with Domain Generalization</strong></h4>
            <p><em>Ayşe Argın (Istanbul Technical University (ITU); Dept. of ECE); Jan-Erik Lindqvist (Aalto University)</em></p>
            <p>
              <a href="#collapse-62" data-toggle="collapse">Abstract</a>
              <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Argın_62.pdf">PDF</a>
            </p>
            <div id="collapse-62" class="panel-collapse collapse">
              <div class="panel-body"><p class="text-justify">We investigate acoustic scene classification across mismatched recording devices.</p></div>
            </div>
          </div>
        </div>
        <div class="row paper-card">
          <div class="col-md-1"><span class="item-tag">O1-2</span></div>
          <div class="col-md-11">
            <h4>Sound Event Localization in Reverberant Rooms</h4>
            <p><em>Wei Chen (Acoustic Lab); Maria Gomez (Audio Research)</em></p>
            <p>
              <button data-target="#collapse-7">Abstract</button>
              <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_Chen_7.pdf">PDF</a>
            </p>
            <div id="collapse-7" class="collapse">
              <div class="panel-body"><p class="text-justify">Joint DOA estimation and sound event detection.</p></div>
            </div>
          </div>
        </div>
      </div>
    `;
    const provider = acqExt.providerFor('dcase-2026');
    const parsed = acqExt.parseDcaseProceedingsHtml(dcaseHtml, provider);
    assert.equal(parsed.papers.length, 2);
    assertAllPapersMeetIdentityContract(parsed.papers);

    const p62 = parsed.papers.find(p => p.id === 'dcase2026-62');
    assert.ok(p62);
    assert.equal(p62.title, 'Acoustic Scene Classification with Domain Generalization');
    assert.deepEqual(p62.authors, ['Ayşe Argın', 'Jan-Erik Lindqvist']);
    assert.equal(p62.track, 'P3-1');
    assert.equal(p62.abstract, 'We investigate acoustic scene classification across mismatched recording devices.');
    assert.equal(p62.recordUrl, 'https://dcase.community/workshop2026/proceedings');
    assert.equal(p62.pdfUrl, 'https://dcase.community/documents/workshop2026/proceedings/DCASE2026Workshop_Arg%C4%B1n_62.pdf');
    assert.equal(acqExt.validateUrlForProvider(provider, p62.pdfUrl, 'pdf'), p62.pdfUrl);

    // End-to-end acquireCatalog -> downloadPapers -> verifyAcquisition -> conference-discovery
    const dcaseDir = path.join(tmpRoot, 'dcase-2026');
    const deps = {
        fetch: async url => {
            if (url === provider.indexUrl) return makeResponse(200, dcaseHtml, 'text/html; charset=utf-8');
            if (url.endsWith('.pdf')) return makeResponse(200, SAMPLE_PDF, 'application/pdf');
            return makeResponse(404, 'not found', 'text/plain');
        }
    };
    const catRes = await acqExt.acquireCatalog({ providerId: 'dcase-2026', outputRoot: dcaseDir, apply: true }, deps);
    assert.equal(catRes.papers, 2);
    const dlRes = await acqExt.downloadPapers({ providerId: 'dcase-2026', outputRoot: dcaseDir, apply: true }, deps);
    assert.equal(dlRes.downloaded, 2);
    assert.equal(dlRes.complete, true);
    const verRes = acqExt.verifyAcquisition({ providerId: 'dcase-2026', outputRoot: dcaseDir });
    assert.equal(verRes.complete, true);
    const disc = discovery.discoverConference({
        adapter: 'official-proceedings',
        year: 2026,
        conferenceId: 'dcase-2026',
        metadataFile: path.join(dcaseDir, 'metadata.json'),
        pdfRoot: dcaseDir,
        acquisitionRoot: dcaseDir
    });
    assert.equal(disc.manifest.members.length, 2);
    assert.ok(disc.manifest.members.every(m => m.match.kind === 'exact'));
});

test('zenodo-json stopBeforeYear stops safely on smc-2026, encodes PDF URLs, and rejects truncated or extra-page replay tampering', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-smc-');
    const provider = acqExt.providerFor('smc-2026');
    assert.equal(provider.stopBeforeYear, true);
    assert.match(provider.indexUrl, /communities=smc&size=25&sort=mostrecent/);
    assert.equal(acqExt.providerFor('ismir-2026').parser, 'ismir-program-json');
    assert.equal(acqExt.providerFor('ismir-2026').indexUrl, 'https://ismir2026program.ismir.net/papers.json');

    const page2Url = 'https://zenodo.org/api/records?communities=smc&page=2&size=25&sort=mostrecent';
    const page3Url = 'https://zenodo.org/api/records?communities=smc&page=3&size=25&sort=mostrecent';
    const page1 = {
        hits: {
            hits: [
                {
                    id: 19900001,
                    doi: '10.5281/zenodo.19900001',
                    metadata: {
                        title: 'Differentiable Physical Modeling for String Synthesis',
                        publication_date: '2026-07-04',
                        creators: [{ name: 'Elena Rossi' }, { name: 'Marco Bianchi' }],
                        description: '<p>Physical modeling audio synthesis.</p>',
                        conference: { title: 'SMC 2026' }
                    },
                    files: [{
                        key: 'SMC 2026 Paper 01.pdf',
                        links: { self: 'https://zenodo.org/api/records/19900001/files/SMC 2026 Paper 01.pdf/content' }
                    }]
                },
                {
                    id: 19800002,
                    metadata: {
                        title: 'Older 2025 SMC Paper on Same Page',
                        publication_date: '2025-07-10',
                        creators: [{ name: 'Old Author' }],
                        description: 'From 2025.'
                    },
                    files: [{
                        key: 'old.pdf',
                        links: { self: 'https://zenodo.org/api/records/19800002/files/old.pdf/content' }
                    }]
                }
            ]
        },
        links: { next: page2Url }
    };
    const page2AllOld = {
        hits: {
            hits: [{
                id: 19700003,
                metadata: {
                    title: 'Another 2025 SMC Paper',
                    publication_date: '2025-07-09',
                    creators: [{ name: 'Old Author 2' }],
                    description: 'From 2025.'
                },
                files: []
            }]
        },
        links: { next: page3Url }
    };

    assert.equal(acqExt.shouldStopZenodoPagination(page1, provider), false);
    assert.equal(acqExt.shouldStopZenodoPagination(page2AllOld, provider), true);

    const fetchedUrls = [];
    const smcDir = path.join(tmpRoot, 'smc-2026');
    const deps = {
        fetch: async url => {
            fetchedUrls.push(url);
            if (url === provider.indexUrl) return makeResponse(200, page1, 'application/json');
            if (url === page2Url) return makeResponse(200, page2AllOld, 'application/json');
            if (url === page3Url) throw new Error('Should NOT fetch page 3 after stopBeforeYear triggered on page 2');
            return makeResponse(404, {}, 'application/json');
        }
    };

    const catRes = await acqExt.acquireCatalog({ providerId: 'smc-2026', outputRoot: smcDir, apply: true }, deps);
    assert.equal(catRes.papers, 1);
    assert.deepEqual(fetchedUrls, [provider.indexUrl, page2Url]);
    const replayed = acqExt.replayCatalog('smc-2026', smcDir);
    assertAllPapersMeetIdentityContract(replayed.metadata.papers);
    assert.equal(
        replayed.metadata.papers[0].pdfUrl,
        'https://zenodo.org/api/records/19900001/files/SMC%202026%20Paper%2001.pdf/content'
    );

    // Tamper #1: Truncating receipt to only page 1 (which still has a 2026 hit + links.next) MUST fail replay!
    const receiptPath = path.join(smcDir, 'catalog.receipt.json');
    const origReceiptBytes = fs.readFileSync(receiptPath);
    const truncatedReceipt = JSON.parse(origReceiptBytes.toString('utf8'));
    truncatedReceipt.responses = [truncatedReceipt.responses[0]];
    const { receiptSha256: _s1, ...truncCore } = truncatedReceipt;
    truncatedReceipt.receiptSha256 = acqExt.stableHash(truncCore);
    fs.writeFileSync(receiptPath, Buffer.from(`${JSON.stringify(truncatedReceipt, null, 2)}\n`), { mode: 0o600 });
    assert.throws(() => acqExt.replayCatalog('smc-2026', smcDir), /links\.next|目录不完整/);

    // Tamper #2: Page 2 missing publication_date + links.next MUST NOT satisfy stopBeforeYear!
    fs.writeFileSync(receiptPath, origReceiptBytes, { mode: 0o600 });
    const page2NoDate = structuredClone(page2AllOld);
    delete page2NoDate.hits.hits[0].metadata.publication_date;
    assert.equal(acqExt.shouldStopZenodoPagination(page2NoDate, provider), false);

    // Tamper #3: Appending a 3rd page AFTER stopBeforeYear already triggered on page 2 MUST fail replay!
    const page3Path = path.join(smcDir, 'responses', 'page-003.json');
    const page3Bytes = Buffer.from(JSON.stringify({ hits: { hits: [] }, links: {} }), 'utf8');
    fs.writeFileSync(page3Path, page3Bytes, { mode: 0o600 });
    const extraReceipt = JSON.parse(origReceiptBytes.toString('utf8'));
    extraReceipt.responses.push({
        file: 'responses/page-003.json',
        sha256: sha(page3Bytes),
        bytes: page3Bytes.length,
        requestedUrl: page3Url,
        finalUrl: page3Url,
        redirects: [],
        responseStatus: 200,
        observedAt: '2026-11-28T00:00:00.000Z'
    });
    const { receiptSha256: _s2, ...extraCore } = extraReceipt;
    extraReceipt.receiptSha256 = acqExt.stableHash(extraCore);
    fs.writeFileSync(receiptPath, Buffer.from(`${JSON.stringify(extraReceipt, null, 2)}\n`), { mode: 0o600 });
    assert.throws(() => acqExt.replayCatalog('smc-2026', smcDir), /早停|多余分页/);
});

test('acl-anthology-html supports live div.d-sm-flex, multi-volume emnlp-2026 & aacl-2026, and single-volume 2026 workshops', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-acl-');
    const makeAclDivEntry = (paperId, title, authors, abstract) => `
      <div class="d-sm-flex align-items-stretch mb-3">
        <div class="d-block mr-2 text-nowrap list-button-row">
          <a class="badge badge-primary align-middle mr-1" href="https://aclanthology.org/${paperId}.pdf">pdf</a>
        </div>
        <span class="d-block">
          <strong><a class="align-middle" href="/${paperId}/">${title}</a></strong><br>
          ${authors.map(a => `<a href="/people/${a[0].toLowerCase()}/${a.toLowerCase().replace(/\s+/g, '-')}/">${a}</a>`).join(', ')}
        </span>
      </div>
      <div class="card bg-light mb-2 collapse abstract-collapse" id="abstract-${paperId.replace(/\./g, '--')}">
        <div class="card-body p-3 small">${abstract}</div>
      </div>
    `;

    // 1. Multi-volume EMNLP 2026 (vol-001.html + vol-002.html)
    const emnlpMainHtml = makeAclDivEntry('2026.emnlp-main.0', 'Frontmatter', ['Chair'], '')
        + makeAclDivEntry('2026.emnlp-main.1', 'Streaming Speech Translation with Codec Tokens', ['Alice Lin', 'Bob Wu'], 'Main track abstract.');
    const emnlpFindingsHtml = makeAclDivEntry('2026.findings-emnlp.42', 'Prosody-Aware Spoken QA', ['Carol Sun'], 'Findings track abstract.');

    const emnlpDir = path.join(tmpRoot, 'emnlp-2026');
    const emnlpProvider = acqExt.providerFor('emnlp-2026');
    const emnlpCat = await acqExt.acquireCatalog({ providerId: 'emnlp-2026', outputRoot: emnlpDir, apply: true }, {
        fetch: async url => {
            if (url === 'https://aclanthology.org/volumes/2026.emnlp-main/') return makeResponse(200, emnlpMainHtml);
            if (url === 'https://aclanthology.org/volumes/2026.findings-emnlp/') return makeResponse(200, emnlpFindingsHtml);
            return makeResponse(404, 'missing');
        }
    });
    assert.equal(emnlpCat.papers, 2);
    assert.ok(fs.existsSync(path.join(emnlpDir, 'responses/vol-001.html')));
    assert.ok(fs.existsSync(path.join(emnlpDir, 'responses/vol-002.html')));
    const emnlpReplayed = acqExt.replayCatalog('emnlp-2026', emnlpDir);
    assertAllPapersMeetIdentityContract(emnlpReplayed.metadata.papers);
    assert.deepEqual(emnlpReplayed.metadata.papers.map(p => [p.id, p.track, p.abstract]), [
        ['2026.emnlp-main.1', 'EMNLP 2026 Main', 'Main track abstract.'],
        ['2026.findings-emnlp.42', 'Findings of EMNLP 2026', 'Findings track abstract.']
    ]);
    assert.equal(acqExt.validateUrlForProvider(emnlpProvider, emnlpProvider.indexUrl, 'index'), emnlpProvider.indexUrl);

    // Multi-volume tamper: dropping vol-002 MUST fail replay
    const emnlpReceiptFile = path.join(emnlpDir, 'catalog.receipt.json');
    const badEmnlpReceipt = JSON.parse(fs.readFileSync(emnlpReceiptFile, 'utf8'));
    badEmnlpReceipt.responses = [badEmnlpReceipt.responses[0]];
    const { receiptSha256: _eSha, ...badEmnlpCore } = badEmnlpReceipt;
    badEmnlpReceipt.receiptSha256 = acqExt.stableHash(badEmnlpCore);
    fs.writeFileSync(emnlpReceiptFile, Buffer.from(`${JSON.stringify(badEmnlpReceipt, null, 2)}\n`), { mode: 0o600 });
    assert.throws(() => acqExt.replayCatalog('emnlp-2026', emnlpDir), /多卷 HTML 目录必须绑定全部/);

    // 2. Multi-volume AACL 2026 (3 volumes)
    const aaclDir = path.join(tmpRoot, 'aacl-2026');
    const aaclCat = await acqExt.acquireCatalog({ providerId: 'aacl-2026', outputRoot: aaclDir, apply: true }, {
        fetch: async url => {
            if (url === 'https://aclanthology.org/volumes/2026.aacl-long/') {
                return makeResponse(200, makeAclDivEntry('2026.aacl-long.5', 'Spoken Long Paper', ['Dan Kim'], 'Long abs.'));
            }
            if (url === 'https://aclanthology.org/volumes/2026.aacl-short/') {
                return makeResponse(200, makeAclDivEntry('2026.aacl-short.3', 'Spoken Short Paper', ['Eva Park'], 'Short abs.'));
            }
            if (url === 'https://aclanthology.org/volumes/2026.findings-aacl/') {
                return makeResponse(200, makeAclDivEntry('2026.findings-aacl.9', 'Audio Findings Paper', ['Fay Zhou'], 'Findings abs.'));
            }
            return makeResponse(404, 'missing');
        }
    });
    assert.equal(aaclCat.papers, 3);
    const aaclReplayed = acqExt.replayCatalog('aacl-2026', aaclDir);
    assertAllPapersMeetIdentityContract(aaclReplayed.metadata.papers);
    assert.deepEqual(aaclReplayed.metadata.papers.map(p => p.track), [
        'AACL 2026 Long', 'AACL 2026 Short', 'Findings of AACL 2026'
    ]);

    // 3. Single-volume ACL 2026 conferences/workshops
    for (const [providerId, paperId, expectedTrack] of [
        ['sigdial-2026', '2026.sigdial-1.4', 'SIGDIAL 2026'],
        ['iwsds-2026', '2026.iwsds-1.2', 'IWSDS 2026'],
        ['sigul-2026', '2026.sigul-1.7', 'SIGUL 2026'],
        ['speakable-2026', '2026.speakable-1.1', 'SPEAKABLE 2026'],
        ['salma-2026', '2026.salma-1.8', 'SALMA 2026'],
        ['impactspeech-2026', '2026.impactspeech-1.3', 'ImpactSpeech 2026'],
        ['nlp4musa-2026', '2026.nlp4musa-1.6', 'NLP4MusA 2026'],
        ['trustaudio-2026', '2026.trustaudio-1.9', 'TrustAudio 2026'],
        ['lrec-2026', '2026.lrec-1.11', 'LREC 2026 Main'],
        ['conll-2026', '2026.conll-main.2', 'CoNLL 2026'],
        ['starsem-2026', '2026.starsem-conference.5', '*SEM 2026']
    ]) {
        const prov = acqExt.providerFor(providerId);
        const parsed = acqExt.parseEmnlpCatalogHtml(
            makeAclDivEntry(paperId, `${providerId} Audio Study`, ['Test Author'], 'Abstract.'),
            prov
        );
        assert.equal(parsed.papers.length, 1, providerId);
        assert.equal(parsed.papers[0].track, expectedTrack);
        assertAllPapersMeetIdentityContract(parsed.papers);
    }
});

test('isca-html parses avsp/mlcslm/wochat/dc 2026 and skips Keynote w3-card (traum26_wochat.html)', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-isca-');
    const wochatHtml = `
      <nav><a href="../index.html">Archive Home</a><a href="index.html">TOC</a></nav>
      <div class="w3-card">
        <h4>Keynote: Embodied Conversational Agents</h4>
        <a class="w3-text" href="traum26_wochat.html">
          <p>Dialogue Agents in the Wild<br><span class="w3-text-theme">David Traum</span></p>
        </a>
      </div>
      <div class="w3-card">
        <h4>Session 1: Multimodal Chatbots</h4>
        <a class="w3-text" href="smith26_wochat.html">
          <p>Turn-Taking Prediction in Spoken Dialogue<br><span class="w3-text-theme">Alice Smith, Bob Jones and Carol Lee</span></p>
        </a>
        <a class="w3-text" href="tanaka26_wochat.html">
          <p>Expressive Backchannel Generation<br><span class="w3-text-theme">Kenji Tanaka; Yuki Mori</span></p>
        </a>
      </div>
    `;
    const provider = acqExt.providerFor('wochat-2026');
    const parsed = acqExt.parseIscaCatalogHtml(wochatHtml, provider);
    assert.equal(parsed.papers.length, 2);
    assertAllPapersMeetIdentityContract(parsed.papers);
    assert.equal(parsed.papers.some(p => p.id === 'traum26_wochat'), false);
    assert.deepEqual(parsed.papers[0].authors, ['Alice Smith', 'Bob Jones', 'Carol Lee']);
    assert.equal(parsed.papers[0].pdfUrl, 'https://www.isca-archive.org/wochat_2026/smith26_wochat.pdf');
    assert.equal(parsed.papers[0].track, 'Session 1: Multimodal Chatbots');
    assert.deepEqual(parsed.papers[1].authors, ['Kenji Tanaka', 'Yuki Mori']);

    const wochatDir = path.join(tmpRoot, 'wochat-2026');
    const catRes = await acqExt.acquireCatalog({ providerId: 'wochat-2026', outputRoot: wochatDir, apply: true }, {
        fetch: async () => makeResponse(200, wochatHtml)
    });
    assert.equal(catRes.papers, 2);
    assert.equal(acqExt.replayCatalog('wochat-2026', wochatDir).metadata.papers.length, 2);
});

test('pmlr-html parses Audio-AAAI 2026 (PMLR v312) with raw.githubusercontent.com PDFs and enforces strict PDF identity', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-pmlr-');
    const pmlrHtml = `
      <div class="paper">
        <p class="title">Neural Acoustic Fields for Spatial Audio Reasoning</p>
        <p class="details">
          <span class="authors">Wei&nbsp;Zhang,&nbsp;Priya&nbsp;Patel</span>
        </p>
        <p class="links">
          [<a href="https://proceedings.mlr.press/v312/zhang26a.html">abs</a>]
          [<a href="https://raw.githubusercontent.com/mlresearch/v312/main/assets/zhang26a/zhang26a.pdf">Download PDF</a>]
        </p>
      </div>
      <div class="paper">
        <p class="title">Self-Supervised Audio Codec Distillation</p>
        <p class="details"><span class="authors">Hannah&nbsp;Kim</span></p>
        <p class="links">
          [<a href="/v312/kim26b.html">abs</a>]
          [<a href="/v312/kim26b/kim26b.pdf">Download PDF</a>]
        </p>
      </div>
    `;
    const provider = acqExt.providerFor('audio-aaai-2026');
    const parsed = acqExt.parsePmlrCatalogHtml(pmlrHtml, provider);
    assert.equal(parsed.papers.length, 2);
    assertAllPapersMeetIdentityContract(parsed.papers);
    const zhang = parsed.papers.find(p => p.id === 'zhang26a');
    assert.deepEqual(zhang.authors, ['Wei Zhang', 'Priya Patel']);
    assert.equal(zhang.recordUrl, 'https://proceedings.mlr.press/v312/zhang26a.html');
    assert.equal(zhang.pdfUrl, 'https://raw.githubusercontent.com/mlresearch/v312/main/assets/zhang26a/zhang26a.pdf');

    // Host/path security checks
    assert.throws(
        () => acqExt.validateUrlForProvider(provider, 'https://raw.githubusercontent.com/v312/zhang26a.html', 'record'),
        /主机不在白名单中/
    );
    assert.throws(
        () => acqExt.validateUrlForProvider(provider, 'https://raw.githubusercontent.com/otherorg/v312/main/assets/zhang26a/zhang26a.pdf', 'pdf'),
        /路径不符合白名单/
    );
    assert.throws(
        () => acqExt.parsePmlrCatalogHtml(`
          <div class="paper">
            <p class="title">Mismatched PDF</p>
            <span class="authors">A. Author</span>
            <a href="https://proceedings.mlr.press/v312/foo26a.html">abs</a>
            <a href="https://raw.githubusercontent.com/mlresearch/v312/main/assets/bar26b/bar26b.pdf">pdf</a>
          </div>
        `, provider),
        /缺少绑定身份的官方 PDF/
    );

    const pmlrDir = path.join(tmpRoot, 'audio-aaai-2026');
    const deps = {
        fetch: async url => {
            if (url === provider.indexUrl) return makeResponse(200, pmlrHtml);
            if (url.endsWith('.pdf')) return makeResponse(200, SAMPLE_PDF, 'application/pdf');
            return makeResponse(404, 'missing');
        }
    };
    const catRes = await acqExt.acquireCatalog({ providerId: 'audio-aaai-2026', outputRoot: pmlrDir, apply: true }, deps);
    assert.equal(catRes.papers, 2);
    const dlRes = await acqExt.downloadPapers({ providerId: 'audio-aaai-2026', outputRoot: pmlrDir, apply: true }, deps);
    assert.equal(dlRes.complete, true);
    assert.equal(acqExt.verifyAcquisition({ providerId: 'audio-aaai-2026', outputRoot: pmlrDir }).complete, true);
});

test('eccv-virtual-json acquires responses/index.json, validates dual-host URLs, and integrates with discovery', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-eccv-');
    const provider = acqExt.providerFor('eccv-2026');
    const eccvPayload = {
        count: 2,
        results: [
            {
                id: 4102,
                name: 'Audio-Visual 4D Scene Reconstruction',
                authors: [{ fullname: 'Liam Chen' }, { fullname: 'Sofia Rossi' }],
                virtualsite_url: '/virtual/2026/oral/4102',
                paper_pdf_url: 'https://media.eventhosts.cc/Conferences/ECCV2026/pdfs/4102.pdf',
                abstract: 'We fuse binaural audio &amp; multi-view video.',
                decision: 'Oral',
                eventtype: 'Oral'
            },
            {
                id: 5890,
                name: 'Lip-Synced Video Synthesis from Whisper Features',
                authors: ['Nora Patel'],
                virtualsite_url: 'https://eccv.ecva.net/virtual/2026/poster/5890',
                paper_pdf_url: 'https://media.eventhosts.cc/Conferences/ECCV2026/pdfs/5890.pdf',
                abstract: 'High-fidelity audio-driven talking heads.',
                decision: '',
                eventtype: 'Poster'
            }
        ]
    };

    const eccvDir = path.join(tmpRoot, 'eccv-2026');
    let capturedAccept = null;
    const deps = {
        fetch: async (url, init) => {
            if (url === provider.indexUrl) {
                capturedAccept = init?.headers?.Accept;
                return makeResponse(200, eccvPayload, 'application/json; charset=utf-8');
            }
            if (url.startsWith('https://media.eventhosts.cc/Conferences/ECCV2026/pdfs/')) {
                return makeResponse(200, SAMPLE_PDF, 'application/pdf');
            }
            return makeResponse(404, {}, 'application/json');
        }
    };

    const catRes = await acqExt.acquireCatalog({ providerId: 'eccv-2026', outputRoot: eccvDir, apply: true }, deps);
    assert.equal(catRes.papers, 2);
    assert.equal(capturedAccept, 'application/json');
    assert.ok(fs.existsSync(path.join(eccvDir, 'responses/index.json')));
    const replayed = acqExt.replayCatalog('eccv-2026', eccvDir);
    assertAllPapersMeetIdentityContract(replayed.metadata.papers);
    assert.equal(replayed.metadata.papers[0].id, 'eccv2026-4102');
    assert.equal(replayed.metadata.papers[0].abstract, 'We fuse binaural audio & multi-view video.');
    assert.equal(replayed.metadata.papers[0].track, 'Oral');
    assert.equal(replayed.metadata.papers[1].track, 'Poster');

    const dlRes = await acqExt.downloadPapers({ providerId: 'eccv-2026', outputRoot: eccvDir, apply: true }, deps);
    assert.equal(dlRes.complete, true);
    const disc = discovery.discoverConference({
        adapter: 'official-proceedings',
        year: 2026,
        conferenceId: 'eccv-2026',
        metadataFile: path.join(eccvDir, 'metadata.json'),
        pdfRoot: eccvDir,
        acquisitionRoot: eccvDir
    });
    assert.equal(disc.manifest.members.length, 2);

    // Security: wrong PDF host MUST fail closed
    assert.throws(
        () => acqExt.parseEccvVirtualJson({
            results: [{
                id: 99,
                name: 'Evil Host',
                authors: ['A'],
                virtualsite_url: '/virtual/2026/poster/99',
                paper_pdf_url: 'https://eccv.ecva.net/Conferences/ECCV2026/pdfs/99.pdf'
            }]
        }, provider),
        /主机不在白名单中/
    );
});

test('cvf-html parses WACV 2026 authsearch forms, fallback PDF URL, and strict ?day=all query equality', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-wacv-');
    const provider = acqExt.providerFor('wacv-2026');
    assert.equal(
        acqExt.validateUrlForProvider(provider, 'https://openaccess.thecvf.com/WACV2026?day=all', 'index'),
        'https://openaccess.thecvf.com/WACV2026?day=all'
    );
    assert.throws(
        () => acqExt.validateUrlForProvider(provider, 'https://openaccess.thecvf.com/WACV2026?day=2026-03-01', 'index'),
        /严格等于固定入口/
    );

    const wacvHtml = `
      <dl>
        <dt class="ptitle"><br><a href="/content/WACV2026/html/Han_AudioVisual_Tracking_WACV_2026_paper.html">Audio-Visual Object Tracking in Crowded Scenes</a></dt>
        <dd>
          <form action="/WACV2026" method="post" class="authsearch"><input type="hidden" name="query_author" value="Ke Han"><a href="#">Ke Han</a>,</form>
          <form action="/WACV2026" method="post" class="authsearch"><input type="hidden" name="query_author" value="Mei Lin"><a href="#">Mei Lin</a></form>
        </dd>
        <dd>
          [<a href="/content/WACV2026/papers/Han_AudioVisual_Tracking_WACV_2026_paper.pdf">pdf</a>]
        </dd>
        <dt class="ptitle"><br><a href="/content/WACV2026/html/Zhou_Foley_2.5D_WACV_2026_paper.html">2.5D Foley Synthesis from Video</a></dt>
        <dd>Hao Zhou, Sara Ali<br>[<a href="/content/WACV2026/supplemental/Zhou_supp.zip">supp</a>]</dd>
      </dl>
    `;
    const parsed = acqExt.parseCvfCatalogHtml(wacvHtml, provider);
    assert.equal(parsed.papers.length, 2);
    assertAllPapersMeetIdentityContract(parsed.papers);
    const han = parsed.papers.find(p => p.id === 'Han_AudioVisual_Tracking_WACV_2026_paper');
    assert.deepEqual(han.authors, ['Ke Han', 'Mei Lin']);
    assert.equal(han.pdfUrl, 'https://openaccess.thecvf.com/content/WACV2026/papers/Han_AudioVisual_Tracking_WACV_2026_paper.pdf');
    const zhou = parsed.papers.find(p => p.id === 'Zhou_Foley_2.5D_WACV_2026_paper');
    assert.deepEqual(zhou.authors, ['Hao Zhou', 'Sara Ali']);
    assert.equal(zhou.pdfUrl, 'https://openaccess.thecvf.com/content/WACV2026/papers/Zhou_Foley_2.5D_WACV_2026_paper.pdf');

    const wacvDir = path.join(tmpRoot, 'wacv-2026');
    const catRes = await acqExt.acquireCatalog({ providerId: 'wacv-2026', outputRoot: wacvDir, apply: true }, {
        fetch: async () => makeResponse(200, wacvHtml)
    });
    assert.equal(catRes.papers, 2);
    assert.equal(acqExt.replayCatalog('wacv-2026', wacvDir).metadata.papers.length, 2);
});

test('ijcai-html parses IJCAI 2026 rows, tracks, DOIs, and skips frontmatter rows without PDFs', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-ijcai-');
    const provider = acqExt.providerFor('ijcai-2026');
    const ijcaiHtml = `
      <div class="section">
        <h2>Main Track</h2>
        <div class="subsection">
          <h3>Speech and Audio</h3>
          <div class="paper_wrapper paper-row">
            <a class="title" href="/proceedings/2026/0">Preface</a>
            <div class="authors">Program Chairs</div>
          </div>
          <div class="paper_wrapper paper-row">
            <a class="title" href="/proceedings/2026/42">Zero-Shot Voice Conversion with Flow Matching</a>
            <div class="authors"><a href="#">Lin Wei</a>, <a href="#">Omar Hassan</a></div>
            <div class="paper-row__actions">
              <a href="/proceedings/2026/0042.pdf">PDF</a>
              <a href="https://doi.org/10.24963/ijcai.2026/42">DOI</a>
            </div>
          </div>
        </div>
      </div>
    `;
    const parsed = acqExt.parseIjcaiCatalogHtml(ijcaiHtml, provider);
    assert.equal(parsed.papers.length, 1);
    assertAllPapersMeetIdentityContract(parsed.papers);
    assert.equal(parsed.papers[0].id, 'ijcai2026-0042');
    assert.equal(parsed.papers[0].recordUrl, 'https://ijcai.org/proceedings/2026/42');
    assert.equal(parsed.papers[0].pdfUrl, 'https://ijcai.org/proceedings/2026/0042.pdf');
    assert.equal(parsed.papers[0].doi, '10.24963/ijcai.2026/42');
    assert.equal(parsed.papers[0].track, 'Speech and Audio');
    assert.deepEqual(parsed.papers[0].authors, ['Lin Wei', 'Omar Hassan']);

    const ijcaiDir = path.join(tmpRoot, 'ijcai-2026');
    const catRes = await acqExt.acquireCatalog({ providerId: 'ijcai-2026', outputRoot: ijcaiDir, apply: true }, {
        fetch: async () => makeResponse(200, ijcaiHtml)
    });
    assert.equal(catRes.papers, 1);
    assert.equal(acqExt.replayCatalog('ijcai-2026', ijcaiDir).metadata.papers.length, 1);
});

test('conference-filter resolves all 15 new vertical 2026 families including slt, preserves prior + pre-SLT policy SHAs (CI + local + dynamic), and validates request envelopes for smc-2026 & audio-aaai-2026', t => {
    const PRIOR_CI_POLICY_SHA = 'd5dc1c860ac7ca5d94ab187153f0cf1259da546662e6b5476c6f0c494b075f1b';
    const PRIOR_LOCAL_POLICY_SHA = 'bf7194bce90917fb2df5e04f8c4b4fa7de35814c1be539304f7cf4267c9049fb';
    const PRIOR_PRE_SLT_CI_POLICY_SHA = 'caa3a38f24eb7545096b774fb0cc5f534857ff4aa39da747957e11d5d6957dd2';
    const PRIOR_PRE_SLT_LOCAL_POLICY_SHA = '3cb6b2564f400182de39e6466660df51145fb21dbf792ac6a2b900d96d12646c';
    for (const priorSha of [
        PRIOR_CI_POLICY_SHA,
        PRIOR_LOCAL_POLICY_SHA,
        filter.PRIOR_2026_VERTICAL_FAMILY_FILTER_POLICY_SHA256,
        PRIOR_PRE_SLT_CI_POLICY_SHA,
        PRIOR_PRE_SLT_LOCAL_POLICY_SHA,
        filter.PRIOR_PRE_SLT_FILTER_POLICY_SHA256
    ]) {
        assert.match(priorSha, /^[a-f0-9]{64}$/);
        assert.ok(filter.LEGACY_FILTER_POLICY_SHA256_LIST.includes(priorSha), `missing from LEGACY_FILTER_POLICY_SHA256_LIST: ${priorSha}`);
        assert.equal(filter.ACCEPTED_FILTER_POLICY_SHA256.has(priorSha), true, `missing from ACCEPTED_FILTER_POLICY_SHA256: ${priorSha}`);
        assert.notEqual(filter.LLM_FILTER_POLICY_SHA256, priorSha);
    }

    // Existing CORE_AUDIO_CONFERENCE_IDS remains byte-for-byte unchanged
    assert.deepEqual(filter.CORE_AUDIO_CONFERENCE_IDS, [
        'asru-2025', 'chime-2026', 'dafx-2026', 'dcase-2026', 'icmc-2026', 'interspeech-2026',
        'ismir-2026', 'iwslt-2026', 'jep-2026', 'nime-2026', 'odyssey-2026', 'speechprosody-2026',
        'waspaa-2025'
    ]);

    const expectedNewFamilies = [
        ['smc-2026', 'Sound and Music Computing'],
        ['avsp-2026', 'Auditory-Visual Speech Processing'],
        ['mlcslm-2026', 'Multilingual Conversational Speech Language Model'],
        ['wochat-2026', 'Workshop on Chatbots and Agentic Technologies (ISCA)'],
        ['dc-2026', 'ISCA Doctoral Consortium'],
        ['sigdial-2026', 'SIGDIAL Discourse and Dialogue'],
        ['iwsds-2026', 'Spoken Dialogue Systems Technology'],
        ['sigul-2026', 'Under-resourced Languages and Speech'],
        ['speakable-2026', 'Speech Language Models in Low-Resource Settings'],
        ['salma-2026', 'Speech and Audio Language Models'],
        ['impactspeech-2026', 'Impact of Speech Technology'],
        ['nlp4musa-2026', 'NLP for Music and Audio'],
        ['trustaudio-2026', 'Trustworthy Speech and Audio AI'],
        ['audio-aaai-2026', 'Audio-Centric AI (Audio-AAAI)'],
        ['audio-aaai-2027', 'Audio-Centric AI (Audio-AAAI)'],
        ['slt-2026', 'IEEE Spoken Language Technology Workshop'],
        ['slt-2027', 'IEEE Spoken Language Technology Workshop']
    ];
    for (const [conferenceId, expectedLabel] of expectedNewFamilies) {
        assert.equal(filter.resolveCoreAudioConferenceLabel(conferenceId), expectedLabel, conferenceId);
        assert.equal(filter.isCoreAudioConference(conferenceId), true, conferenceId);
        const evalRes = filter.evaluateConferenceKeywordPrefilter(
            { title: 'Generic Optimization Study', abstract: 'We study general optimization with convergence bounds and ablation studies across benchmarks.' },
            conferenceId
        );
        assert.equal(evalRes.pass, true, conferenceId);
        assert.equal(evalRes.conferenceCategoryFallback, true, conferenceId);
        assert.equal(evalRes.conferenceCategoryLabel, expectedLabel, conferenceId);
    }
    // Pre-2025 or general AI/multimedia conferences do NOT get core audio fallback
    assert.equal(filter.resolveCoreAudioConferenceLabel('smc-2024'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('slt-2024'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('audio-aaai-2024'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('eccv-2026'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('wacv-2026'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('ijcai-2026'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('icme-2026'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('acmmm-2026'), null);
    assert.equal(filter.resolveCoreAudioConferenceLabel('icmr-2026'), null);

    // Full prepareFilter -> requestEnvelope -> normalizeRequestEnvelope roundtrip for smc-2026 and audio-aaai-2026
    for (const [conferenceId, expectedLabel, paperSpec] of [
        [
            'smc-2026',
            'Sound and Music Computing',
            {
                id: 'zenodo-19900001',
                title: 'Generic Mathematical Model of Vibrating Plates',
                authors: ['Elena Rossi'],
                abstract: 'We study a general finite difference scheme with stability bounds across numerical benchmarks and mathematical settings.',
                pdfFile: 'pdfs/zenodo-19900001.pdf',
                recordUrl: 'https://zenodo.org/records/19900001',
                pdfUrl: 'https://zenodo.org/api/records/19900001/files/paper.pdf/content',
                doi: '10.5281/zenodo.19900001',
                track: 'SMC 2026'
            }
        ],
        [
            'audio-aaai-2026',
            'Audio-Centric AI (Audio-AAAI)',
            {
                id: 'zhang26a',
                title: 'Generic Benchmark Evaluation Protocol',
                authors: ['Wei Zhang'],
                abstract: 'We present a general benchmark design with controlled experiments, quantitative comparisons, and ablation studies.',
                pdfFile: 'pdfs/zhang26a.pdf',
                recordUrl: 'https://proceedings.mlr.press/v312/zhang26a.html',
                pdfUrl: 'https://raw.githubusercontent.com/mlresearch/v312/main/assets/zhang26a/zhang26a.pdf',
                doi: null,
                track: 'Audio-AAAI 2026'
            }
        ]
    ]) {
        const root = makeTmpDir(t, `conf-filter-${conferenceId}-`);
        for (const name of ['filters', 'catalogs', 'reports', 'pdf', 'evidence']) {
            fs.mkdirSync(path.join(root, name), { mode: 0o700 });
        }
        const metadataFile = path.join(root, 'metadata.json');
        fs.writeFileSync(metadataFile, JSON.stringify({ conference: { id: conferenceId, year: 2026 }, papers: [paperSpec] }), { mode: 0o600 });
        const pdfPath = path.join(root, 'pdf', ...paperSpec.pdfFile.split('/'));
        fs.mkdirSync(path.dirname(pdfPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(pdfPath, SAMPLE_PDF, { mode: 0o600 });

        const found = discovery.discoverConference({
            adapter: 'official-proceedings',
            conferenceId,
            year: 2026,
            metadataFile,
            pdfRoot: path.join(root, 'pdf')
        });
        const catalogFile = path.join(root, 'catalogs', 'conference.json');
        const reportFile = path.join(root, 'reports', 'conference.json');
        fs.writeFileSync(catalogFile, discovery.canonicalBytes(found.manifest), { mode: 0o600 });
        fs.writeFileSync(reportFile, discovery.canonicalBytes(found.report), { mode: 0o600 });
        const discoveryHandle = discovery.loadDiscoveryHandle(catalogFile, reportFile);

        const evidenceRunId = '55555555-5555-4555-8555-555555555555';
        const stamp = '2026-11-28T00:00:00.000Z';
        evidenceApi.prepareEvidence({
            evidenceRunsRoot: path.join(root, 'evidence'),
            runId: evidenceRunId,
            discoveryHandle,
            apply: true,
            limit: 1,
            now: stamp,
            extract: (itemRoot, { request, replay }) => {
                const text = Buffer.from(`Abstract\n${replay.metadataRecord.abstract}\n1 Introduction\nBody.`);
                const artifacts = Buffer.from(`${JSON.stringify({ pages: [{ page: 1, textStart: 0, textEnd: text.length }] }, null, 2)}\n`);
                const receipt = Buffer.from('{"fixture":true}\n');
                fs.writeFileSync(path.join(itemRoot, 'text.txt'), text);
                fs.writeFileSync(path.join(itemRoot, 'artifacts.json'), artifacts);
                fs.writeFileSync(path.join(itemRoot, 'extraction-receipt.json'), receipt);
                return {
                    paperId: request.paperId,
                    sourceIdentity: request.sourceIdentity,
                    pdf: { sha256: request.source.pdf.sha256 },
                    text: { file: 'text.txt', sha256: sha(text) },
                    artifacts: { file: 'artifacts.json', sha256: sha(artifacts) },
                    receipt: { file: 'extraction-receipt.json', fileSha256: sha(receipt), receiptSha256: 'a'.repeat(64) },
                    verification: { verificationSha256: 'b'.repeat(64) }
                };
            }
        });
        const evidenceHandle = evidenceApi.loadEvidenceHandle({
            evidenceRunsRoot: path.join(root, 'evidence'),
            runId: evidenceRunId,
            discoveryHandle
        });
        const boundSpec = filter.buildProductionSpec({
            endpoint: 'https://example.test/v1',
            model: 'muse-spark-1.3-contributor',
            tagCatalogSha256: sha('tag-catalog'),
            discoveryHandle,
            evidenceHandle
        });
        const filterId = '11111111-1111-4111-8111-111111111111';
        const state = filter.prepareFilter({
            filterRoot: path.join(root, 'filters'),
            discoveryHandle,
            evidenceHandle,
            spec: boundSpec,
            filterId,
            now: stamp
        });
        const paperId = Object.keys(state.decisions)[0];
        // Core audio fallback keeps the paper pending for LLM instead of keyword-excluding it!
        assert.equal(state.decisions[paperId].status, 'pending', conferenceId);

        const envelope = filter.requestEnvelope({ state, paperId, discoveryHandle, evidenceHandle });
        assert.equal(envelope.filter.conferenceCategoryLabel, expectedLabel);
        const normalized = filter.normalizeRequestEnvelope(envelope);
        assert.equal(normalized.filter.conferenceCategoryLabel, expectedLabel);

        // Tampering conferenceCategoryLabel to null MUST fail normalizeRequestEnvelope!
        const tampered = structuredClone(envelope);
        tampered.filter.conferenceCategoryLabel = null;
        delete tampered.requestSha256;
        tampered.requestSha256 = filter.stableHash(tampered);
        assert.throws(() => filter.normalizeRequestEnvelope(tampered), /会议类别回退映射已变化/);
    }
});

test('adversarial hardening: cross-volume redirects, Zenodo query/backfill/0-author, ISCA nav links, IJCAI external/PDF-title, ACL nested wrappers, encoded traversal', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-hardening-');

    // [HIGH-2] Forged cross-volume redirect (vol-001 -> vol-002) MUST fail in BOTH fetchOfficialExtended and replayCatalog
    const emnlp = acqExt.providerFor('emnlp-2026');
    const vol1Url = emnlp.indexUrls[0];
    const vol2Url = emnlp.indexUrls[1];
    await assert.rejects(
        () => acqExt.fetchOfficialExtended({
            provider: emnlp,
            url: vol1Url,
            kind: 'index',
            maxBytes: acqExt.MAX_INDEX_BYTES
        }, {
            fetch: async () => ({
                status: 302,
                headers: { get: k => k.toLowerCase() === 'location' ? vol2Url : null },
                body: { async cancel() {} }
            })
        }),
        /重定向偏离固定入口/
    );

    const emnlpTamperDir = path.join(tmpRoot, 'emnlp-cross-vol');
    const vol1Html = `<div class="d-sm-flex"><span class="d-block"><strong><a class="align-middle" href="/2026.emnlp-main.1/">Main Paper</a></strong><br><a href="/people/a/">Alice</a></span></div>`;
    const vol2Html = `<div class="d-sm-flex"><span class="d-block"><strong><a class="align-middle" href="/2026.findings-emnlp.1/">Findings Paper</a></strong><br><a href="/people/b/">Bob</a></span></div>`;
    await acqExt.acquireCatalog({ providerId: 'emnlp-2026', outputRoot: emnlpTamperDir, apply: true }, {
        fetch: async url => makeResponse(200, url === vol1Url ? vol1Html : vol2Html)
    });
    const receiptFile = path.join(emnlpTamperDir, 'catalog.receipt.json');
    const tamperedReceipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    tamperedReceipt.responses[0].redirects = [{ status: 302, from: vol1Url, to: vol2Url }];
    tamperedReceipt.responses[0].finalUrl = vol2Url;
    const { receiptSha256: _old, ...tamperedCore } = tamperedReceipt;
    tamperedReceipt.receiptSha256 = acqExt.stableHash(tamperedCore);
    fs.writeFileSync(receiptFile, Buffer.from(`${JSON.stringify(tamperedReceipt, null, 2)}\n`), { mode: 0o600 });
    assert.throws(() => acqExt.replayCatalog('emnlp-2026', emnlpTamperDir), /重定向偏离固定入口/);

    // [MEDIUM-1 & LOW-1] Zenodo api query param whitelist + recordPath
    const smc = acqExt.providerFor('smc-2026');
    assert.equal(acqExt.validateUrlForProvider(smc, 'https://zenodo.org/records/19900001', 'record'), 'https://zenodo.org/records/19900001');
    assert.throws(() => acqExt.validateUrlForProvider(smc, 'https://zenodo.org/other/19900001', 'record'), /record 路径不符合白名单/);
    for (const badApiUrl of [
        'https://zenodo.org/api/records?communities=smc&sort=bestmatch',
        'https://zenodo.org/api/records?communities=smc&communities=ismir&sort=mostrecent',
        'https://zenodo.org/api/records?communities=smc&q=audio&sort=mostrecent',
        'https://zenodo.org/api/records?communities=smc&type=poster&sort=mostrecent',
        'https://zenodo.org/api/records?communities=smc&all_versions=1&sort=mostrecent'
    ]) {
        assert.throws(() => acqExt.validateUrlForProvider(smc, badApiUrl, 'api'), /查询参数|排序参数|社区参数/, badApiUrl);
    }

    // [MEDIUM-2] Zenodo stopBeforeYear does NOT prematurely stop on 2026-uploaded backfill of older papers
    const backfilledPage = {
        hits: {
            hits: [{
                id: 20001,
                created: '2026-08-15T10:00:00+00:00',
                metadata: { publication_date: '2024-07-04', title: 'Backfilled 2024 SMC Paper', creators: [{ name: 'A' }] }
            }]
        },
        links: { next: 'https://zenodo.org/api/records?communities=smc&page=2&size=25&sort=mostrecent' }
    };
    assert.equal(acqExt.shouldStopZenodoPagination(backfilledPage, smc), false);
    const genuinelyOlderPage = {
        hits: {
            hits: [{
                id: 20002,
                created: '2025-07-10T10:00:00+00:00',
                metadata: { publication_date: '2025-07-04', title: 'Real 2025 SMC Paper', creators: [{ name: 'B' }] }
            }]
        },
        links: { next: 'https://zenodo.org/api/records?communities=smc&page=3&size=25&sort=mostrecent' }
    };
    assert.equal(acqExt.shouldStopZenodoPagination(genuinelyOlderPage, smc), true);
    // Mixed created presence (one hit missing created) MUST NOT trigger early stop
    const mixedCreatedPage = {
        hits: {
            hits: [
                { id: 20003, created: '2025-07-10T10:00:00+00:00', metadata: { publication_date: '2025-07-04' } },
                { id: 20004, metadata: { publication_date: '2025-07-03' } }
            ]
        }
    };
    assert.equal(acqExt.shouldStopZenodoPagination(mixedCreatedPage, smc), false);

    // [LOW-2 & LOW-3] Encoded path traversal rejection, DCASE apostrophe surname, Zenodo 0-creator skip & bad PDF fallback
    const dcase = acqExt.providerFor('dcase-2026');
    assert.throws(
        () => acqExt.validateUrlForProvider(dcase, 'https://dcase.community/documents/workshop2026/proceedings/DCASE2026Workshop_%2e%2e_12.pdf', 'pdf'),
        /目录穿越/
    );
    assert.throws(
        () => acqExt.validateUrlForProvider(dcase, 'https://dcase.community/documents/workshop2026/proceedings/DCASE2026Workshop_a%2fb_12.pdf', 'pdf'),
        /目录穿越/
    );
    const dcaseApostropheHtml = `
      <div class="row">
        <h4><strong>Spatial Audio Tagging</strong></h4>
        <p><em>Conor O'Brien (Trinity College)</em></p>
        <a href="/documents/workshop2026/proceedings/DCASE2026Workshop_O'Brien_12.pdf">PDF</a>
      </div>
    `;
    const dcaseParsed = acqExt.parseDcaseProceedingsHtml(dcaseApostropheHtml, dcase);
    assert.equal(dcaseParsed.papers[0].id, 'dcase2026-12');
    assert.equal(dcaseParsed.papers[0].pdfUrl, "https://dcase.community/documents/workshop2026/proceedings/DCASE2026Workshop_O'Brien_12.pdf");

    const zenodoHardened = acqExt.parseZenodoRecordsPages([{
        hits: {
            hits: [
                {
                    id: 30001,
                    metadata: { title: 'SMC 2026 Cover Metadata Only', publication_date: '2026-07-01', creators: [] },
                    files: []
                },
                {
                    id: 30002,
                    metadata: { title: 'Valid Paper With Traversal PDF', publication_date: '2026-07-01', creators: [{ name: 'Real Author' }] },
                    files: [{ key: '..bad.pdf', links: { self: 'https://zenodo.org/api/records/30002/files/%2e%2ebad.pdf/content' } }]
                }
            ]
        }
    }], smc);
    assert.equal(zenodoHardened.papers.length, 1);
    assert.equal(zenodoHardened.papers[0].id, 'zenodo-30002');
    assert.equal(zenodoHardened.papers[0].pdfUrl, null);
    assert.equal(zenodoHardened.papers[0].pdfFile, null);

    // [MEDIUM-3] ISCA skips nav/header/footer auxiliary links and authorless card links
    const avsp = acqExt.providerFor('avsp-2026');
    const iscaNavHtml = `
      <header><a href="author_index.html">Authors</a></header>
      <nav><a href="committees.html">Committees</a><a href="about_avsp.html">About</a></nav>
      <div class="w3-card">
        <h4>Committee & Links</h4>
        <a href="program_overview.html">Program Overview</a>
      </div>
      <div class="w3-card">
        <h4>Session 1</h4>
        <a class="w3-text" href="lee26_avsp.html"><p>Audio-Visual Lip Reading<br><span class="w3-text-theme">Min Lee, Alex Cho</span></p></a>
      </div>
    `;
    const iscaParsed = acqExt.parseIscaCatalogHtml(iscaNavHtml, avsp);
    assert.equal(iscaParsed.papers.length, 1);
    assert.equal(iscaParsed.papers[0].id, 'lee26_avsp');

    // [MEDIUM-4] IJCAI ignores external .pdf links before official PDF and handles PDF-linked title
    const ijcai = acqExt.providerFor('ijcai-2026');
    const ijcaiHardenedHtml = `
      <div class="section">
        <h2>Audio Track</h2>
        <div class="paper_wrapper paper-row">
          <a class="title" href="/proceedings/2026/0077.pdf">Neural Vocoder Acceleration</a>
          <div class="authors">Chen Li, Dana Kim</div>
          <div class="paper-row__actions">
            <a href="https://arxiv.org/pdf/2601.00077.pdf">arXiv PDF</a>
            <a href="/proceedings/2026/77">Details</a>
            <a href="/proceedings/2026/0077.pdf">Official PDF</a>
          </div>
        </div>
      </div>
    `;
    const ijcaiHardened = acqExt.parseIjcaiCatalogHtml(ijcaiHardenedHtml, ijcai);
    assert.equal(ijcaiHardened.papers.length, 1);
    assert.equal(ijcaiHardened.papers[0].id, 'ijcai2026-0077');
    assert.equal(ijcaiHardened.papers[0].title, 'Neural Vocoder Acceleration');
    assert.equal(ijcaiHardened.papers[0].recordUrl, 'https://ijcai.org/proceedings/2026/77');
    assert.equal(ijcaiHardened.papers[0].pdfUrl, 'https://ijcai.org/proceedings/2026/0077.pdf');

    // [LOW-4] ACL skips outer wrapper .d-sm-flex and off-host/query/hash links
    const aclNestedHtml = `
      <div class="d-sm-flex outer-wrapper">
        <div class="d-sm-flex">
          <span class="d-block">
            <strong><a class="align-middle" href="https://evil.example/2026.emnlp-main.99/">Off-Host Paper</a></strong>
            <a href="/people/evil/">Evil Author</a>
          </span>
        </div>
        <div class="d-sm-flex">
          <span class="d-block">
            <strong><a class="align-middle" href="/2026.emnlp-main.10/?foo=1">Query Paper</a></strong>
            <a href="/people/q/">Query Author</a>
          </span>
        </div>
        <div class="d-sm-flex">
          <span class="d-block">
            <strong><a class="align-middle" href="/2026.emnlp-main.11/">Clean Paper One</a></strong><br>
            <a href="/people/a/">Alice One</a>
          </span>
        </div>
        <div class="d-sm-flex">
          <span class="d-block">
            <strong><a class="align-middle" href="/2026.emnlp-main.12/">Clean Paper Two</a></strong><br>
            <a href="/people/b/">Bob Two</a>
          </span>
        </div>
      </div>
    `;
    const aclNested = acqExt.parseEmnlpCatalogHtml(aclNestedHtml, emnlp);
    assert.equal(aclNested.papers.length, 2);
    assert.deepEqual(aclNested.papers[0].authors, ['Alice One']);
    assert.deepEqual(aclNested.papers[1].authors, ['Bob Two']);
});

test('ismir-program-json parses ISMIR 2026 program JSON, enforces Drive PDF query contract, and integrates with discovery', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-ismir-');
    const provider = acqExt.providerFor('ismir-2026');
    const ismirDir = path.join(tmpRoot, 'ismir-2026');
    const sampleJson = [
        {
            id: 3,
            content: {
                title: 'Off-Manifold Robustness in Synthesizer Inversion',
                authors: ['Ben Hayes'],
                abstract: 'Generative synthesizer inversion via flow matching.',
                pdf_path: 'https://drive.google.com/file/d/1iYlovqiPXqwZKlBfYJmrIMXKNu8KNbuY/preview'
            }
        }
    ];
    const parsed = acqExt.parseIsmirProgramJson(sampleJson, provider);
    assert.equal(parsed.papers.length, 1);
    assert.equal(parsed.papers[0].id, 'ismir2026-3');
    assert.equal(parsed.papers[0].recordUrl, 'https://ismir2026program.ismir.net/poster_3.html');
    assert.equal(parsed.papers[0].pdfUrl, 'https://drive.usercontent.google.com/download?id=1iYlovqiPXqwZKlBfYJmrIMXKNu8KNbuY&export=download');

    assert.throws(
        () => acqExt.validateUrlForProvider(provider, 'https://drive.usercontent.google.com/download?id=1iYlovqiPXqwZKlBfYJmrIMXKNu8KNbuY&export=download&extra=1', 'pdf'),
        /必须包含规范的/
    );
    assert.throws(
        () => acqExt.parseIsmirProgramJson([{ id: 4, content: { title: 'Bad PDF', authors: ['A'], pdf_path: 'https://evil.example/a.pdf' } }], provider),
        /缺少有效的官方 PDF 链接/
    );

    const deps = {
        fetch: async url => {
            if (url === provider.indexUrl) return makeResponse(200, JSON.stringify(sampleJson), 'application/json');
            if (url === parsed.papers[0].pdfUrl) return makeResponse(200, Buffer.from('%PDF-1.4\nismir-3\n%%EOF\n'), 'application/octet-stream');
            return makeResponse(404, 'not found', 'text/plain');
        },
        detectProxy: () => 'http://127.0.0.1:7890',
        createDispatcher: () => ({})
    };
    const cat = await acqExt.acquireCatalog({ providerId: 'ismir-2026', outputRoot: ismirDir, apply: true }, deps);
    assert.equal(cat.papers, 1);
    const dl = await acqExt.downloadPapers({ providerId: 'ismir-2026', outputRoot: ismirDir, apply: true }, deps);
    assert.equal(dl.downloaded, 1);
    assert.equal(acqExt.verifyAcquisition({ providerId: 'ismir-2026', outputRoot: ismirDir }).complete, true);
});

test('acm-local-manifest parses acmmm-2026 & icmr-2026, seals local PDFs, integrates with discovery, and rejects bad DOI/query/host/mismatches', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-acm-');
    const acmmm = acqExt.providerFor('acmmm-2026');
    const icmr = acqExt.providerFor('icmr-2026');
    assert.equal(acqExt.isLocalManifestParser(acmmm.parser), true);
    assert.equal(acqExt.isLocalManifestParser(icmr.parser), true);

    // Positive: DOI-derived query-free recordUrl/pdfUrl + explicit /doi/abs/ recordUrl
    const parsed = acqExt.parseAcmLocalManifest({
        papers: [
            {
                id: 'acmmm26-001',
                doi: '10.1145/3767308.3767401',
                title: 'Audio-Visual Event Localization with Sparse Transformers',
                authors: ['Lin Wu', 'Maya Chen'],
                abstract: 'Multimodal audio-visual event localization.',
                pdfFile: 'acmmm26-001.pdf'
            },
            {
                id: 'acmmm26-002',
                doi: 'https://doi.org/10.1145/3767308.3767402',
                recordUrl: 'https://dl.acm.org/doi/abs/10.1145/3767308.3767402',
                pdfUrl: 'https://dl.acm.org/doi/pdf/10.1145/3767308.3767402',
                title: 'Spatial Sound Synthesis for VR Scenes',
                authors: ['Kenji Sato'],
                pdfFile: 'pdfs/acmmm26-002.pdf'
            }
        ]
    }, acmmm);
    assert.equal(parsed.papers.length, 2);
    assertAllPapersMeetIdentityContract(parsed.papers);
    assert.equal(parsed.papers[0].recordUrl, 'https://dl.acm.org/doi/10.1145/3767308.3767401');
    assert.equal(parsed.papers[0].pdfUrl, 'https://dl.acm.org/doi/pdf/10.1145/3767308.3767401');
    assert.equal(parsed.papers[0].track, 'ACM MM 2026');
    assert.equal(parsed.papers[1].recordUrl, 'https://dl.acm.org/doi/abs/10.1145/3767308.3767402');

    // Negative: query string on pdfUrl or recordUrl rejected
    assert.throws(() => acqExt.parseAcmLocalManifest({
        papers: [{
            id: 'bad-q',
            doi: '10.1145/3767308.3767403',
            pdfUrl: 'https://dl.acm.org/doi/pdf/10.1145/3767308.3767403?download=1',
            title: 'Query PDF',
            authors: ['A']
        }]
    }, acmmm), /不得包含查询参数/);
    // Negative: wrong proceedings DOI prefix rejected
    assert.throws(() => acqExt.parseAcmLocalManifest({
        papers: [{
            id: 'wrong-proc',
            doi: '10.1145/3805622.3805701',
            title: 'ICMR paper fed to ACM MM',
            authors: ['A']
        }]
    }, acmmm), /路径不符合白名单/);
    // Negative: off-host URL rejected
    assert.throws(() => acqExt.parseAcmLocalManifest({
        papers: [{
            id: 'evil-host',
            recordUrl: 'https://evil.example/doi/10.1145/3767308.1',
            pdfUrl: 'https://dl.acm.org/doi/pdf/10.1145/3767308.1',
            title: 'Evil Host',
            authors: ['A']
        }]
    }, acmmm), /主机不在白名单中/);
    // Negative: mismatched recordUrl & pdfUrl DOI rejected
    assert.throws(() => acqExt.parseAcmLocalManifest({
        papers: [{
            id: 'mismatch',
            recordUrl: 'https://dl.acm.org/doi/10.1145/3767308.100',
            pdfUrl: 'https://dl.acm.org/doi/pdf/10.1145/3767308.200',
            title: 'Mismatch',
            authors: ['A']
        }]
    }, acmmm), /DOI 不一致/);
    // Negative: duplicate pdfFile rejected
    assert.throws(() => acqExt.parseAcmLocalManifest({
        papers: [
            { id: 'p1', doi: '10.1145/3767308.101', title: 'P1', authors: ['A'], pdfFile: 'dup.pdf' },
            { id: 'p2', doi: '10.1145/3767308.102', title: 'P2', authors: ['B'], pdfFile: 'dup.pdf' }
        ]
    }, acmmm), /重复的 pdfFile/);

    // End-to-end ICMR 2026 local sealing + discovery
    const icmrDir = path.join(tmpRoot, 'icmr-2026');
    fs.mkdirSync(path.join(icmrDir, 'responses'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(icmrDir, 'pdfs'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(icmrDir, 'responses/proceedings.json'), JSON.stringify({
        papers: [{
            id: 'icmr26-001',
            doi: '10.1145/3805622.3805701',
            title: 'Cross-Modal Audio-Text Music Retrieval',
            authors: ['Nora Lin'],
            abstract: 'Audio-text retrieval.',
            pdfFile: 'icmr26-001.pdf'
        }]
    }), { mode: 0o600 });
    const icmrCat = await acqExt.acquireCatalog({ providerId: 'icmr-2026', outputRoot: icmrDir, apply: true });
    assert.equal(icmrCat.papers, 1);
    assert.equal(acqExt.verifyAcquisition({ providerId: 'icmr-2026', outputRoot: icmrDir }).complete, false);
    fs.writeFileSync(path.join(icmrDir, 'pdfs/icmr26-001.pdf'), SAMPLE_PDF, { mode: 0o600 });
    const icmrSeal = await acqExt.downloadPapers({ providerId: 'icmr-2026', outputRoot: icmrDir, apply: true });
    assert.equal(icmrSeal.complete, true);
    assert.equal(icmrSeal.downloaded, 1);
    const icmrVer = acqExt.verifyAcquisition({ providerId: 'icmr-2026', outputRoot: icmrDir });
    assert.equal(icmrVer.complete, true);
    const icmrDisc = discovery.discoverConference({
        adapter: 'official-proceedings',
        year: 2026,
        conferenceId: 'icmr-2026',
        metadataFile: path.join(icmrDir, 'metadata.json'),
        pdfRoot: icmrDir,
        acquisitionRoot: icmrDir
    });
    assert.equal(icmrDisc.manifest.members[0].match.kind, 'exact');
});

test('openreview-local-manifest parses neurips-2026, enforces exact ?id=<forumId> and host separation, seals local PDFs, and integrates with discovery', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-neurips-');
    const neurips = acqExt.providerFor('neurips-2026');
    assert.equal(neurips.parser, 'openreview-local-manifest');
    assert.equal(acqExt.isLocalManifestParser(neurips.parser), true);

    const parsed = acqExt.parseOpenreviewLocalManifest({
        papers: [
            {
                id: 'neurips26-1001',
                forumId: 'AbCdEf_1234',
                recordUrl: 'https://neurips.cc/virtual/2026/oral/1001',
                title: 'Unified Speech and Music Foundation Model',
                authors: ['Alice Zhang', 'Bob Li'],
                abstract: 'Unified audio foundation model.',
                track: 'Oral',
                pdfFile: 'neurips26-1001.pdf'
            },
            {
                id: 'neurips26-2002',
                recordUrl: 'https://neurips.cc/virtual/2026/poster/2002',
                pdfUrl: 'https://openreview.net/pdf?id=XyZ987-6543',
                title: 'Zero-Shot Acoustic Scene Generation',
                authors: ['Carol Sun'],
                pdfFile: 'pdfs/neurips26-2002.pdf'
            }
        ]
    }, neurips);
    assert.equal(parsed.papers.length, 2);
    assertAllPapersMeetIdentityContract(parsed.papers);
    assert.equal(parsed.papers[0].pdfUrl, 'https://openreview.net/pdf?id=AbCdEf_1234');
    assert.equal(parsed.papers[1].track, 'NeurIPS 2026');

    // Negative: query string on recordUrl rejected
    assert.throws(() => acqExt.validateUrlForProvider(neurips, 'https://neurips.cc/virtual/2026/poster/2002?tab=1', 'record'), /不得包含查询参数/);
    // Negative: OpenReview host as recordUrl rejected (recordHosts = ['neurips.cc'])
    assert.throws(() => acqExt.validateUrlForProvider(neurips, 'https://openreview.net/virtual/2026/poster/2002', 'record'), /主机不在白名单中/);
    // Negative: neurips.cc host as pdfUrl rejected (pdfHosts = ['openreview.net'])
    assert.throws(() => acqExt.validateUrlForProvider(neurips, 'https://neurips.cc/pdf?id=AbCdEf_1234', 'pdf'), /主机不在白名单中/);
    // Negative: malformed / short / extra query param OpenReview PDF URL rejected
    for (const badPdf of [
        'https://openreview.net/pdf',
        'https://openreview.net/pdf?id=short',
        'https://openreview.net/pdf?id=AbCdEf_1234&extra=1',
        'https://openreview.net/pdf?other=AbCdEf_1234',
        'https://openreview.net/pdf?id=bad$chars!'
    ]) {
        assert.throws(() => acqExt.validateUrlForProvider(neurips, badPdf, 'pdf'), /必须包含规范的 \?id=<forumId>/, badPdf);
    }
    // Negative: forumId mismatch with pdfUrl rejected
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({
        papers: [{
            id: 'mismatch',
            forumId: 'AbCdEf_1234',
            recordUrl: 'https://neurips.cc/virtual/2026/spotlight/3003',
            pdfUrl: 'https://openreview.net/pdf?id=OtherId_9999',
            title: 'Mismatch',
            authors: ['A']
        }]
    }, neurips), /forumId 与 pdfUrl 不一致/);

    // End-to-end local seal + verify + discovery
    const neuripsDir = path.join(tmpRoot, 'neurips-2026');
    fs.mkdirSync(path.join(neuripsDir, 'responses'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(neuripsDir, 'pdfs'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(neuripsDir, 'responses/proceedings.json'), JSON.stringify({
        papers: [{
            id: 'neurips26-1001',
            forumId: 'AbCdEf_1234',
            recordUrl: 'https://neurips.cc/virtual/2026/oral/1001',
            title: 'Unified Speech and Music Foundation Model',
            authors: ['Alice Zhang'],
            pdfFile: 'neurips26-1001.pdf'
        }]
    }), { mode: 0o600 });
    const cat = await acqExt.acquireCatalog({ providerId: 'neurips-2026', outputRoot: neuripsDir, apply: true });
    assert.equal(cat.papers, 1);
    fs.writeFileSync(path.join(neuripsDir, 'pdfs/neurips26-1001.pdf'), SAMPLE_PDF, { mode: 0o600 });
    const seal = await acqExt.downloadPapers({ providerId: 'neurips-2026', outputRoot: neuripsDir, apply: true });
    assert.equal(seal.complete, true);
    assert.equal(acqExt.verifyAcquisition({ providerId: 'neurips-2026', outputRoot: neuripsDir }).complete, true);
    const disc = discovery.discoverConference({
        adapter: 'official-proceedings',
        year: 2026,
        conferenceId: 'neurips-2026',
        metadataFile: path.join(neuripsDir, 'metadata.json'),
        pdfRoot: neuripsDir,
        acquisitionRoot: neuripsDir
    });
    assert.equal(disc.manifest.members[0].match.kind, 'exact');
});

test('slt-2026 & icme-2026 IEEE local manifests seal locally and bind discovery cleanly', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-ieee-');
    for (const [providerId, paperId, arnumber, expectedTrack] of [
        ['slt-2026', 'slt26-001', '10990001', 'SLT 2026'],
        ['icme-2026', 'icme26-001', '10990002', 'ICME 2026']
    ]) {
        const dir = path.join(tmpRoot, providerId);
        fs.mkdirSync(path.join(dir, 'responses'), { recursive: true, mode: 0o700 });
        fs.mkdirSync(path.join(dir, 'pdfs'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'responses/proceedings.json'), JSON.stringify({
            papers: [{
                id: paperId,
                arnumber,
                title: `${expectedTrack} Speech Paper`,
                authors: ['Hao Lin'],
                pdfFile: `${paperId}.pdf`
            }]
        }), { mode: 0o600 });
        const cat = await acqExt.acquireCatalog({ providerId, outputRoot: dir, apply: true });
        assert.equal(cat.papers, 1);
        const replayed = acqExt.replayCatalog(providerId, dir);
        assert.equal(replayed.metadata.papers[0].track, expectedTrack);
        fs.writeFileSync(path.join(dir, `pdfs/${paperId}.pdf`), SAMPLE_PDF, { mode: 0o600 });
        const seal = await acqExt.downloadPapers({ providerId, outputRoot: dir, apply: true });
        assert.equal(seal.complete, true);
        const disc = discovery.discoverConference({
            adapter: 'official-proceedings',
            year: 2026,
            conferenceId: providerId,
            metadataFile: path.join(dir, 'metadata.json'),
            pdfRoot: dir,
            acquisitionRoot: dir
        });
        assert.equal(disc.manifest.members[0].match.kind, 'exact');
    }
});

test('speed upgrades: extended concurrency 1..16, concurrent ACL multi-volume fetch, single-layer retry budget, no redundant apply PDF re-reads, and cached dir inode verification', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-speed-');

    // 1. CLI & downloadPapers concurrency bounds: extended 1..16, base 1..5
    assert.equal(acqExt.EXTENDED_MAX_CONCURRENCY, 16);
    const parsedExt16 = acqCli.parseArgs(
        ['download', '--provider', 'dcase-2026', '--conference-id', 'dcase-2026', '--year', '2026', '--apply', '--concurrency', '16'],
        { acquisitionRoot: tmpRoot }
    );
    assert.equal(parsedExt16.concurrency, 16);
    assert.throws(
        () => acqCli.parseArgs(['download', '--provider', 'dcase-2026', '--conference-id', 'dcase-2026', '--year', '2026', '--apply', '--concurrency', '17'], { acquisitionRoot: tmpRoot }),
        /1 到 16/
    );
    assert.throws(
        () => acqCli.parseArgs(['download', '--provider', 'odyssey-2026', '--conference-id', 'odyssey-2026', '--year', '2026', '--apply', '--concurrency', '6'], { acquisitionRoot: tmpRoot }),
        /1 到 5/
    );

    // 2. Multi-volume ACL Anthology fetches concurrently with deterministic vol-001..vol-002 ordering even under out-of-order completion
    const emnlpDir = path.join(tmpRoot, 'emnlp-2026');
    const vol1Html = `<div class="d-sm-flex"><span class="d-block"><strong><a class="align-middle" href="/2026.emnlp-main.1/">Main Speech Paper</a></strong><br><a href="/people/a/">Alice</a></span></div>`;
    const vol2Html = `<div class="d-sm-flex"><span class="d-block"><strong><a class="align-middle" href="/2026.findings-emnlp.2/">Findings Audio Paper</a></strong><br><a href="/people/b/">Bob</a></span></div>`;
    let activeFetches = 0;
    let maxActiveFetches = 0;
    await acqExt.acquireCatalog({ providerId: 'emnlp-2026', outputRoot: emnlpDir, apply: true }, {
        fetch: async url => {
            activeFetches += 1;
            maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
            // Delay vol-1 longer than vol-2 to prove deterministic ordering
            await new Promise(resolve => setTimeout(resolve, url.includes('emnlp-main') ? 30 : 5));
            activeFetches -= 1;
            if (url.includes('emnlp-main')) return makeResponse(200, vol1Html);
            if (url.includes('findings-emnlp')) return makeResponse(200, vol2Html);
            return makeResponse(404, 'missing');
        }
    });
    assert.equal(maxActiveFetches, 2);
    const emnlpReceipt = JSON.parse(fs.readFileSync(path.join(emnlpDir, 'catalog.receipt.json'), 'utf8'));
    assert.deepEqual(emnlpReceipt.responses.map(r => [r.file, r.requestedUrl]), [
        ['responses/vol-001.html', 'https://aclanthology.org/volumes/2026.emnlp-main/'],
        ['responses/vol-002.html', 'https://aclanthology.org/volumes/2026.findings-emnlp/']
    ]);

    // 3. Single-layer retry budget: retries=0 -> 1 attempt; retries=1 -> 2 attempts with Retry-After; retries=2 -> at most 3 attempts (no nested 4x4 amplification!)
    let retry0Calls = 0;
    await assert.rejects(() => acqExt.downloadPapers(
        { providerId: 'emnlp-2026', outputRoot: emnlpDir, apply: true, retries: 0, limit: 1 },
        {
            sleep: async () => {},
            fetch: async () => {
                retry0Calls += 1;
                return makeResponse(503, 'unavailable', 'text/plain');
            }
        }
    ), /HTTP 503/);
    assert.equal(retry0Calls, 1);

    let retry2Calls = 0;
    const retrySleeps = [];
    await assert.rejects(() => acqExt.downloadPapers(
        { providerId: 'emnlp-2026', outputRoot: emnlpDir, apply: true, retries: 2, limit: 1 },
        {
            sleep: async ms => { retrySleeps.push(ms); },
            retryBaseDelayMs: 10,
            random: () => 0.5,
            fetch: async () => {
                retry2Calls += 1;
                return makeResponse(429, 'rate limited', 'text/plain', retry2Calls === 1 ? { 'retry-after': '2' } : {});
            }
        }
    ), /HTTP 429/);
    assert.equal(retry2Calls, 3);
    assert.deepEqual(retrySleeps, [2000, 20]);

    // 4. Download with limit=1 tracks verified & missing without full-corpus trailing re-reads, and subsequent apply verifies reused paper once (not 3x!)
    const dl1 = await acqExt.downloadPapers(
        { providerId: 'emnlp-2026', outputRoot: emnlpDir, apply: true, limit: 1, concurrency: 8 },
        { fetch: async () => makeResponse(200, SAMPLE_PDF, 'application/pdf') }
    );
    assert.equal(dl1.downloaded, 1);
    assert.equal(dl1.verified, 1);
    assert.equal(dl1.missing, 1);
    assert.equal(dl1.complete, false);
    assert.equal(dl1.concurrency, 8);

    const openCounts = new Map();
    const origOpenSync = fs.openSync;
    const openMock = t.mock.method(fs, 'openSync', (target, ...args) => {
        const key = String(target);
        openCounts.set(key, (openCounts.get(key) || 0) + 1);
        return origOpenSync.call(fs, target, ...args);
    });
    try {
        const dl2 = await acqExt.downloadPapers(
            { providerId: 'emnlp-2026', outputRoot: emnlpDir, apply: true, concurrency: 16 },
            { fetch: async () => makeResponse(200, SAMPLE_PDF, 'application/pdf') }
        );
        assert.equal(dl2.downloaded, 1);
        assert.equal(dl2.reused, 1);
        assert.equal(dl2.verified, 2);
        assert.equal(dl2.missing, 0);
        assert.equal(dl2.complete, true);
    } finally {
        openMock.mock.restore();
    }
    const firstPdfPath = path.join(emnlpDir, 'pdfs', '2026.emnlp-main.1.pdf');
    // Previously opened 3x (before status + processPaper + after status); now opened exactly 1x!
    assert.equal(openCounts.get(firstPdfPath), 1);

    // 5. verifyAcquisition caches verified directory (dev, ino) to avoid repeated realpathSync walks
    let realpathCalls = 0;
    const origRealpath = fs.realpathSync;
    const realpathMock = t.mock.method(fs, 'realpathSync', (...args) => {
        realpathCalls += 1;
        return origRealpath.apply(fs, args);
    });
    try {
        const ver = acqExt.verifyAcquisition({ providerId: 'emnlp-2026', outputRoot: emnlpDir });
        assert.equal(ver.complete, true);
    } finally {
        realpathMock.mock.restore();
    }
    // 4 directories (root, responses, pdfs, receipts) verified once each (<= 5 realpathSync calls total, not O(N))
    assert.ok(realpathCalls <= 5, `expected cached realpathSync calls <= 5, got ${realpathCalls}`);
});

test('versioned arXiv PDF mode acquires, downloads via arxivOriginGate (official-arxiv-pdf-http, 0600), verifies, and discovers across neurips/acmmm/icmr/icme/slt-2026', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-arxiv-matched-');
    const { ArxivOriginGate } = require('../scripts/lib/arxiv-origin-gate.js');

    // 1. NeurIPS 2026 + ACM MM 2026 + ICMR 2026 + ICME 2026 with strict exact-title + surname-overlap arxivMatch
    const cases = [
        {
            providerId: 'neurips-2026',
            paper: {
                id: 'neurips26-7001',
                forumId: 'AbCdEf_7001',
                recordUrl: 'https://neurips.cc/virtual/2026/oral/7001',
                pdfUrl: 'https://arxiv.org/pdf/2605.12345v2.pdf',
                title: 'Unified Speech-to-Music: Foundation Models',
                authors: ['Alice Zhang', 'Bob Li'],
                abstract: 'Speech and music foundation model.',
                track: 'Oral',
                pdfFile: 'neurips26-7001.pdf',
                arxivMatch: {
                    arxivVersionedId: '2605.12345v2',
                    arxivTitle: 'unified speech to music foundation models',
                    arxivAuthors: ['A. Zhang', 'Carol Wang']
                }
            }
        },
        {
            providerId: 'acmmm-2026',
            paper: {
                id: 'acmmm26-7002',
                doi: '10.1145/3767308.3767901',
                recordUrl: 'https://dl.acm.org/doi/10.1145/3767308.3767901',
                pdfUrl: 'https://arxiv.org/pdf/2606.23456v1.pdf',
                title: 'Spatial Audio Scene Graph Generation',
                authors: ['Mei Chen', 'David Kim'],
                pdfFile: 'acmmm26-7002.pdf',
                arxivMatch: {
                    arxivVersionedId: '2606.23456v1',
                    arxivTitle: 'Spatial Audio Scene Graph Generation.',
                    arxivAuthors: ['Chen, Mei', 'Other Author']
                }
            }
        },
        {
            providerId: 'icmr-2026',
            paper: {
                id: 'icmr26-7003',
                doi: '10.1145/3805622.3805703',
                recordUrl: 'https://dl.acm.org/doi/abs/10.1145/3805622.3805703',
                pdfUrl: 'https://arxiv.org/pdf/2604.34567v3.pdf',
                title: 'Cross-Modal Audio Retrieval at Scale',
                authors: ['Hao Wu'],
                pdfFile: 'icmr26-7003.pdf',
                arxivMatch: {
                    arxivVersionedId: '2604.34567v3',
                    arxivTitle: 'Cross-Modal Audio Retrieval at Scale',
                    arxivAuthors: ['Hao Wu', 'Lin Zhou']
                }
            }
        },
        {
            providerId: 'icme-2026',
            paper: {
                id: 'icme26-7004',
                arnumber: '10997004',
                recordUrl: 'https://ieeexplore.ieee.org/document/10997004',
                pdfUrl: 'https://arxiv.org/pdf/2603.45678v1.pdf',
                title: 'Low-Bitrate Neural Speech Coding',
                authors: ['José Müller'],
                pdfFile: 'icme26-7004.pdf',
                arxivMatch: {
                    arxivVersionedId: '2603.45678v1',
                    arxivTitle: 'Low Bitrate Neural Speech Coding',
                    arxivAuthors: ['Jose Muller']
                }
            }
        }
    ];

    for (const { providerId, paper } of cases) {
        const dir = path.join(tmpRoot, providerId);
        fs.mkdirSync(path.join(dir, 'responses'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'responses/proceedings.json'), JSON.stringify({ papers: [paper] }), { mode: 0o600 });

        const cat = await acqExt.acquireCatalog({ providerId, outputRoot: dir, apply: true });
        assert.equal(cat.papers, 1, providerId);
        const storedMetadata = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'));
        assert.deepEqual(Object.keys(storedMetadata.papers[0]).sort(), [...acqExt.PAPER_FIELDS].sort(), `${providerId} must keep exact 9 PAPER_FIELDS`);
        assertAllPapersMeetIdentityContract(storedMetadata.papers);

        const gate = new ArxivOriginGate({ maxConcurrency: 2 });
        let gateRunCount = 0;
        let rateLimitRecorded = 0;
        const origRun = gate.run.bind(gate);
        const origRecord = gate.recordRateLimitResponse.bind(gate);
        gate.run = (...args) => { gateRunCount += 1; return origRun(...args); };
        gate.recordRateLimitResponse = (...args) => { rateLimitRecorded += 1; return origRecord(...args); };

        let fetchCalls = 0;
        const canonicalNoExtUrl = paper.pdfUrl.slice(0, -4);
        const dl = await acqExt.downloadPapers(
            { providerId, outputRoot: dir, apply: true, retries: 1 },
            {
                arxivOriginGate: gate,
                sleep: async () => {},
                retryBaseDelayMs: 0,
                fetch: async url => {
                    fetchCalls += 1;
                    if (providerId === 'neurips-2026' && fetchCalls === 1) {
                        assert.equal(url, paper.pdfUrl);
                        return makeResponse(429, 'rate limited', 'text/plain', { 'retry-after': '1' });
                    }
                    if (providerId === 'icmr-2026' && url === paper.pdfUrl) {
                        return makeResponse(301, '', 'text/html; charset=utf-8', { location: new URL(canonicalNoExtUrl).pathname });
                    }
                    if (providerId === 'icmr-2026' && url === canonicalNoExtUrl) {
                        return makeResponse(200, SAMPLE_PDF, 'application/pdf');
                    }
                    assert.equal(url, paper.pdfUrl);
                    return makeResponse(200, SAMPLE_PDF, 'application/pdf');
                }
            }
        );
        assert.equal(dl.complete, true, providerId);
        assert.equal(dl.downloaded, 1, providerId);
        assert.ok(gateRunCount >= 1, `${providerId} must route arxiv.org through arxivOriginGate`);
        if (providerId === 'neurips-2026') {
            assert.equal(rateLimitRecorded, 1);
            assert.equal(fetchCalls, 2);
        }

        const pdfPath = path.join(dir, 'pdfs', `${paper.id}.pdf`);
        assert.equal(fs.lstatSync(pdfPath).mode & 0o777, 0o600, `${providerId} PDF must be 0600`);
        const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'receipts', `${paper.id}.json`), 'utf8'));
        assert.equal(receipt.acquisitionMode, 'official-arxiv-pdf-http', providerId);
        assert.equal(receipt.requestedUrl, paper.pdfUrl);
        if (providerId === 'icmr-2026') {
            assert.equal(receipt.finalUrl, canonicalNoExtUrl);
            assert.deepEqual(receipt.redirects, [{ status: 301, from: paper.pdfUrl, to: canonicalNoExtUrl }]);
        } else {
            assert.equal(receipt.finalUrl, paper.pdfUrl);
        }

        const ver = acqExt.verifyAcquisition({ providerId, outputRoot: dir });
        assert.equal(ver.complete, true, providerId);

        const disc = discovery.discoverConference({
            adapter: 'official-proceedings',
            year: 2026,
            conferenceId: providerId,
            metadataFile: path.join(dir, 'metadata.json'),
            pdfRoot: dir,
            acquisitionRoot: dir
        });
        assert.equal(disc.manifest.members.length, 1, providerId);
        assert.equal(disc.manifest.members[0].match.kind, 'exact', providerId);
    }

    // 2. SLT 2026 with shared attend.ieee.org/slt-2026/program recordUrl across 2 papers + authorSource: 'arxiv-exact-title-match'
    const sltDir = path.join(tmpRoot, 'slt-2026-arxiv');
    fs.mkdirSync(path.join(sltDir, 'responses'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sltDir, 'responses/proceedings.json'), JSON.stringify({
        papers: [
            {
                id: 'slt26-prog-001',
                recordUrl: 'https://attend.ieee.org/slt-2026/program',
                pdfUrl: 'https://arxiv.org/pdf/2609.10001v1.pdf',
                title: 'Streaming Spoken Language Understanding',
                authors: ['Yan Liu', 'Kenji Sato'],
                pdfFile: 'slt26-prog-001.pdf',
                arxivMatch: {
                    arxivVersionedId: '2609.10001v1',
                    arxivTitle: 'Streaming Spoken Language Understanding',
                    arxivAuthors: ['Yan Liu', 'Kenji Sato'],
                    authorSource: 'arxiv-exact-title-match'
                }
            },
            {
                id: 'slt26-prog-002',
                recordUrl: 'https://attend.ieee.org/slt-2026/program',
                pdfUrl: 'https://arxiv.org/pdf/2609.10002v2.pdf',
                title: 'Code-Switching ASR with Prosody Prompts',
                authors: ['Priya Nair'],
                pdfFile: 'slt26-prog-002.pdf',
                arxivMatch: {
                    arxivVersionedId: '2609.10002v2',
                    arxivTitle: 'Code Switching ASR with Prosody Prompts',
                    arxivAuthors: ['Priya Nair'],
                    authorSource: 'arxiv-exact-title-match'
                }
            }
        ]
    }), { mode: 0o600 });
    const sltCat = await acqExt.acquireCatalog({ providerId: 'slt-2026', outputRoot: sltDir, apply: true });
    assert.equal(sltCat.papers, 2);
    const sltDl = await acqExt.downloadPapers(
        { providerId: 'slt-2026', outputRoot: sltDir, apply: true },
        {
            arxivOriginGate: new ArxivOriginGate({ maxConcurrency: 2 }),
            sleep: async () => {},
            fetch: async () => makeResponse(200, SAMPLE_PDF, 'application/pdf')
        }
    );
    assert.equal(sltDl.complete, true);
    assert.equal(sltDl.downloaded, 2);
    assert.equal(acqExt.verifyAcquisition({ providerId: 'slt-2026', outputRoot: sltDir }).complete, true);
    const sltDisc = discovery.discoverConference({
        adapter: 'official-proceedings',
        year: 2026,
        conferenceId: 'slt-2026',
        metadataFile: path.join(sltDir, 'metadata.json'),
        pdfRoot: sltDir,
        acquisitionRoot: sltDir
    });
    assert.equal(sltDisc.manifest.members.length, 2);
    assert.ok(sltDisc.manifest.members.every(m => m.match.kind === 'exact'));
});

test('versioned arXiv PDF mode fails closed on unversioned/abs/query/recordUrl/mismatched title/0 author overlap/tampered receipt', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-arxiv-neg-');
    const neurips = acqExt.providerFor('neurips-2026');
    const acmmm = acqExt.providerFor('acmmm-2026');
    const slt = acqExt.providerFor('slt-2026');
    const waspaa = acqExt.providerFor('waspaa-2025');

    // URL validation negatives
    for (const badPdf of [
        'https://arxiv.org/pdf/2605.12345.pdf',
        'https://arxiv.org/pdf/2605.12345v0.pdf',
        'https://arxiv.org/abs/2605.12345v1',
        'https://arxiv.org/pdf/2605.12345v1.pdf?download=1',
        'https://export.arxiv.org/pdf/2605.12345v1.pdf',
        'https://www.arxiv.org/pdf/2605.12345v1.pdf'
    ]) {
        assert.equal(acqExt.isVersionedArxivPdfUrl(badPdf), false, badPdf);
        assert.throws(() => acqExt.validateUrlForProvider(neurips, badPdf, 'pdf'), /白名单|查询参数|版本号/, badPdf);
        assert.throws(() => acqExt.validateUrlForProvider(acmmm, badPdf, 'pdf'), /白名单|查询参数|版本号/, badPdf);
        assert.throws(() => acqExt.validateUrlForProvider(slt, badPdf, 'pdf'), /白名单|查询参数|版本号/, badPdf);
    }

    // arxiv.org NEVER allowed as recordUrl on any of the 5 providers
    for (const id of ['neurips-2026', 'acmmm-2026', 'icmr-2026', 'icme-2026', 'slt-2026']) {
        const prov = acqExt.providerFor(id);
        assert.throws(() => acqExt.validateUrlForProvider(prov, 'https://arxiv.org/abs/2605.12345v1', 'record'), /主机不在白名单中/, id);
        assert.throws(() => acqExt.validateUrlForProvider(prov, 'https://arxiv.org/pdf/2605.12345v1.pdf', 'record'), /主机不在白名单中/, id);
    }

    // SLT cross-host recordUrl rejected & non-opted-in IEEE provider (waspaa-2025) still rejects arxiv.org
    assert.throws(() => acqExt.validateUrlForProvider(slt, 'https://attend.ieee.org/document/10990001', 'record'), /路径不符合白名单/);
    assert.throws(() => acqExt.validateUrlForProvider(slt, 'https://ieeexplore.ieee.org/slt-2026/program', 'record'), /路径不符合白名单/);
    assert.throws(() => acqExt.validateUrlForProvider(waspaa, 'https://arxiv.org/pdf/2605.12345v1.pdf', 'pdf'), /主机不在白名单中/);

    // Manifest arxivMatch negatives
    const validBase = {
        id: 'neurips26-neg-1',
        recordUrl: 'https://neurips.cc/virtual/2026/oral/9001',
        pdfUrl: 'https://arxiv.org/pdf/2605.12345v1.pdf',
        title: 'Neural Audio Codec with Residual Vector Quantization',
        authors: ['Alice Zhang', 'Bob Li'],
        arxivMatch: {
            arxivVersionedId: '2605.12345v1',
            arxivTitle: 'Neural Audio Codec with Residual Vector Quantization',
            arxivAuthors: ['Alice Zhang']
        }
    };
    // 1. Missing arxivMatch
    const noMatch = structuredClone(validBase);
    delete noMatch.arxivMatch;
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [noMatch] }, neurips), /必须提供 arxivMatch/);

    // 2. arxivVersionedId mismatch
    const wrongId = structuredClone(validBase);
    wrongId.arxivMatch.arxivVersionedId = '2605.12345v2';
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [wrongId] }, neurips), /pdfUrl 与 arxivMatch\.arxivVersionedId 不一致/);

    // 3. Mismatched title (zero fuzzy/cross-title allowance)
    const wrongTitle = structuredClone(validBase);
    wrongTitle.arxivMatch.arxivTitle = 'Neural Audio Codec with Residual Vector Quantization Extended';
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [wrongTitle] }, neurips), /严格规范化后不一致/);

    // 4. Zero author surname overlap
    const zeroOverlap = structuredClone(validBase);
    zeroOverlap.arxivMatch.arxivAuthors = ['Carol Smith', 'David Patel'];
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [zeroOverlap] }, neurips), /姓氏重叠/);

    // 5. authorSource: 'arxiv-exact-title-match' requires exact authors equality
    const badAuthorSource = structuredClone(validBase);
    badAuthorSource.authors = ['Alice Zhang'];
    badAuthorSource.arxivMatch.arxivAuthors = ['Alice Zhang', 'Extra Author'];
    badAuthorSource.arxivMatch.authorSource = 'arxiv-exact-title-match';
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [badAuthorSource] }, neurips), /完全一致/);

    // 6. ACM normalizedDoi !== recordDoi still rejected when using versioned arXiv PDF
    assert.throws(() => acqExt.parseAcmLocalManifest({
        papers: [{
            id: 'acmmm26-bad-doi',
            doi: '10.1145/3767308.3767999',
            recordUrl: 'https://dl.acm.org/doi/10.1145/3767308.3767001',
            pdfUrl: 'https://arxiv.org/pdf/2605.12345v1.pdf',
            title: 'Exact Title Match',
            authors: ['Alice Zhang'],
            arxivMatch: {
                arxivVersionedId: '2605.12345v1',
                arxivTitle: 'Exact Title Match',
                arxivAuthors: ['Alice Zhang']
            }
        }]
    }, acmmm), /doi 与 recordUrl 不一致/);

    // 7. Tampered acquisitionMode ('local-sealed-pdf' instead of 'official-arxiv-pdf-http') or 0644 PDF permissions fail replay
    // Also: arXiv PDF redirect changing version (v1 -> v2) or dropping version MUST fail closed
    const driftDir = path.join(tmpRoot, 'neurips-redirect-drift');
    fs.mkdirSync(path.join(driftDir, 'responses'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(driftDir, 'responses/proceedings.json'), JSON.stringify({ papers: [validBase] }), { mode: 0o600 });
    await acqExt.acquireCatalog({ providerId: 'neurips-2026', outputRoot: driftDir, apply: true });
    for (const badLocation of ['/pdf/2605.12345v2', '/pdf/2605.12345', '/pdf/2605.99999v1']) {
        await assert.rejects(() => acqExt.downloadPapers(
            { providerId: 'neurips-2026', outputRoot: driftDir, apply: true },
            {
                sleep: async () => {},
                fetch: async () => makeResponse(301, '', 'text/html', { location: badLocation })
            }
        ), /偏离固定版本/, badLocation);
    }

    const tamperDir = path.join(tmpRoot, 'neurips-tamper');
    fs.mkdirSync(path.join(tamperDir, 'responses'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(tamperDir, 'responses/proceedings.json'), JSON.stringify({ papers: [validBase] }), { mode: 0o600 });
    await acqExt.acquireCatalog({ providerId: 'neurips-2026', outputRoot: tamperDir, apply: true });
    await acqExt.downloadPapers(
        { providerId: 'neurips-2026', outputRoot: tamperDir, apply: true },
        { sleep: async () => {}, fetch: async () => makeResponse(200, SAMPLE_PDF, 'application/pdf') }
    );
    const pdfPath = path.join(tamperDir, 'pdfs', 'neurips26-neg-1.pdf');
    fs.chmodSync(pdfPath, 0o644);
    assert.throws(() => acqExt.verifyAcquisition({ providerId: 'neurips-2026', outputRoot: tamperDir }), /0600/);
    fs.chmodSync(pdfPath, 0o600);
    const receiptPath = path.join(tamperDir, 'receipts', 'neurips26-neg-1.json');
    const tamperedReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    tamperedReceipt.acquisitionMode = 'local-sealed-pdf';
    const { receiptSha256: _rSha, ...rCore } = tamperedReceipt;
    tamperedReceipt.receiptSha256 = acqExt.stableHash(rCore);
    fs.writeFileSync(receiptPath, `${JSON.stringify(tamperedReceipt, null, 2)}\n`, { mode: 0o600 });
    assert.throws(() => acqExt.verifyAcquisition({ providerId: 'neurips-2026', outputRoot: tamperDir }), /绑定不匹配/);
});

test('same-authors-minor-title-edit mode passes d<=2 real-style edits with exact author multiset + year window and fails closed on every violation', async t => {
    const tmpRoot = makeTmpDir(t, 'conf-2026-minor-title-edit-');
    const neurips = acqExt.providerFor('neurips-2026');
    const acmmm = acqExt.providerFor('acmmm-2026');
    const slt = acqExt.providerFor('slt-2026');

    // Apostrophe folding in exact-title mode: Unicode right single quotation mark matches ASCII apostrophe
    assert.equal(
        acqExt.normalizeStrictTitleForArxivMatch("Simpson\u2019s Paradox in Audio Evaluation"),
        acqExt.normalizeStrictTitleForArxivMatch("Simpson's Paradox in Audio Evaluation")
    );
    const exactApostrophe = acqExt.parseOpenreviewLocalManifest({
        papers: [{
            id: 'neurips26-apos-1',
            recordUrl: 'https://neurips.cc/virtual/2026/oral/8101',
            pdfUrl: 'https://arxiv.org/pdf/2605.11111v1.pdf',
            title: "Simpson\u2019s Paradox in Speech Benchmarks",
            authors: ['Alice Zhang'],
            arxivMatch: {
                matchMode: 'exact-title',
                arxivVersionedId: '2605.11111v1',
                arxivTitle: "Simpson's Paradox in Speech Benchmarks",
                arxivAuthors: ['Alice Zhang']
            }
        }]
    }, neurips);
    assert.equal(exactApostrophe.papers.length, 1);

    // Positive: d=1 (HQ-MPDS vs HQ-MPSD) and d=2 (Ultra-Long vs Infinite-Length) + diacritic-folded identical author multiset
    const dir = path.join(tmpRoot, 'acmmm-minor-edit');
    fs.mkdirSync(path.join(dir, 'responses'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'responses/proceedings.json'), JSON.stringify({
        papers: [
            {
                id: 'acmmm26-edit-d1',
                doi: '10.1145/3767308.3768001',
                recordUrl: 'https://dl.acm.org/doi/10.1145/3767308.3768001',
                pdfUrl: 'https://arxiv.org/pdf/2604.22221v1.pdf',
                title: 'HQ-MPDS: High-Quality Multi-Modal Phoneme Dataset',
                authors: ['José Müller', 'Wei Zhang'],
                pdfFile: 'acmmm26-edit-d1.pdf',
                arxivMatch: {
                    matchMode: 'same-authors-minor-title-edit',
                    arxivVersionedId: '2604.22221v1',
                    arxivTitle: 'HQ-MPSD: High-Quality Multi-Modal Phoneme Dataset',
                    arxivAuthors: ['W. Zhang', 'Jose Muller']
                }
            },
            {
                id: 'acmmm26-edit-d2',
                doi: '10.1145/3767308.3768002',
                recordUrl: 'https://dl.acm.org/doi/10.1145/3767308.3768002',
                pdfUrl: 'https://arxiv.org/pdf/2412.22222v2.pdf',
                title: 'StableAvatar: Ultra-Long Audio-Driven Avatar Synthesis',
                authors: ['Alice Li', 'Bob Wang', 'Carol Li'],
                pdfFile: 'acmmm26-edit-d2.pdf',
                arxivMatch: {
                    matchMode: 'same-authors-minor-title-edit',
                    arxivVersionedId: '2412.22222v2',
                    arxivTitle: 'StableAvatar: Infinite-Length Audio-Driven Avatar Synthesis',
                    arxivAuthors: ['A. Li', 'C. Li', 'B. Wang']
                }
            }
        ]
    }), { mode: 0o600 });

    const cat = await acqExt.acquireCatalog({ providerId: 'acmmm-2026', outputRoot: dir, apply: true });
    assert.equal(cat.papers, 2);
    const dl = await acqExt.downloadPapers(
        { providerId: 'acmmm-2026', outputRoot: dir, apply: true },
        { sleep: async () => {}, fetch: async () => makeResponse(200, SAMPLE_PDF, 'application/pdf') }
    );
    assert.equal(dl.complete, true);
    assert.equal(dl.downloaded, 2);
    assert.equal(acqExt.verifyAcquisition({ providerId: 'acmmm-2026', outputRoot: dir }).complete, true);
    const disc = discovery.discoverConference({
        adapter: 'official-proceedings',
        year: 2026,
        conferenceId: 'acmmm-2026',
        metadataFile: path.join(dir, 'metadata.json'),
        pdfRoot: dir,
        acquisitionRoot: dir
    });
    assert.equal(disc.manifest.members.length, 2);
    assert.ok(disc.manifest.members.every(m => m.match.kind === 'exact'));

    // Also verify d=2 swap ("Large Audio Language Models" vs "Audio Large Language Models") and d=1 drop ("ReFree-S2V" vs "ReFree")
    assert.equal(
        acqExt.wordLevenshteinDistance(
            acqExt.tokenizeTitleForArxivMatch('Large Audio Language Models for Speech'),
            acqExt.tokenizeTitleForArxivMatch('Audio Large Language Models for Speech')
        ),
        2
    );
    assert.equal(
        acqExt.wordLevenshteinDistance(
            acqExt.tokenizeTitleForArxivMatch('ReFree-S2V: Reference-Free Speech to Video'),
            acqExt.tokenizeTitleForArxivMatch('ReFree: Reference-Free Speech to Video')
        ),
        1
    );

    // Negative fail-closed tests for same-authors-minor-title-edit
    const baseMinor = {
        id: 'neurips26-minor-neg',
        recordUrl: 'https://neurips.cc/virtual/2026/oral/8200',
        pdfUrl: 'https://arxiv.org/pdf/2605.33333v1.pdf',
        title: 'StableAvatar: Ultra-Long Audio-Driven Avatar Synthesis',
        authors: ['Alice Li', 'Bob Wang'],
        arxivMatch: {
            matchMode: 'same-authors-minor-title-edit',
            arxivVersionedId: '2605.33333v1',
            arxivTitle: 'StableAvatar: Infinite-Length Audio-Driven Avatar Synthesis',
            arxivAuthors: ['Alice Li', 'Bob Wang']
        }
    };

    // 1. d >= 3 rejected
    const dist3 = structuredClone(baseMinor);
    dist3.arxivMatch.arxivTitle = 'StableAvatar: Infinite-Length Audio-Driven Video Synthesis';
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [dist3] }, neurips), /编辑距离为 3/);

    // 2. < 4 tokens rejected
    const shortTitle = structuredClone(baseMinor);
    shortTitle.title = 'Audio Codec Model';
    shortTitle.arxivMatch.arxivTitle = 'Speech Codec Model';
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [shortTitle] }, neurips), /词元数少于 4/);

    // 3. Missing / extra author (surname count mismatch) rejected
    const extraAuthor = structuredClone(baseMinor);
    extraAuthor.arxivMatch.arxivAuthors = ['Alice Li', 'Bob Wang', 'Carol Chen'];
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [extraAuthor] }, neurips), /官方作者数与 arxivMatch\.arxivAuthors 不一致/);

    // 4. Same count but different surname multiset rejected
    const multisetMismatch = structuredClone(baseMinor);
    multisetMismatch.authors = ['Alice Li', 'Carol Li', 'Bob Wang'];
    multisetMismatch.arxivMatch.arxivAuthors = ['Alice Li', 'Bob Wang', 'Dave Wang'];
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [multisetMismatch] }, neurips), /姓氏集合与 arxivMatch\.arxivAuthors 未完全一致/);

    // 5. authorSource: 'arxiv-exact-title-match' forbidden in same-authors-minor-title-edit
    const withAuthorSource = structuredClone(baseMinor);
    withAuthorSource.arxivMatch.authorSource = 'arxiv-exact-title-match';
    assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [withAuthorSource] }, neurips), /禁止使用 authorSource/);

    // 6. slt-2026 forbidden from using same-authors-minor-title-edit (must stay exact-title only)
    assert.throws(() => acqExt.parseIeeeLocalManifest({
        papers: [{
            id: 'slt26-minor-forbidden',
            recordUrl: 'https://attend.ieee.org/slt-2026/program',
            pdfUrl: 'https://arxiv.org/pdf/2605.33333v1.pdf',
            title: 'StableAvatar: Ultra-Long Audio-Driven Avatar Synthesis',
            authors: ['Alice Li', 'Bob Wang'],
            arxivMatch: {
                matchMode: 'same-authors-minor-title-edit',
                arxivVersionedId: '2605.33333v1',
                arxivTitle: 'StableAvatar: Infinite-Length Audio-Driven Avatar Synthesis',
                arxivAuthors: ['Alice Li', 'Bob Wang']
            }
        }]
    }, slt), /仅允许 exact-title/);

    // 7. Out-of-window arXiv year (e.g. 2101 or 2312 or 2701 for 2026 conference) rejected
    for (const badId of ['2101.12345v1', '2312.12345v1', '2701.12345v1']) {
        const badYear = structuredClone(baseMinor);
        badYear.pdfUrl = `https://arxiv.org/pdf/${badId}.pdf`;
        badYear.arxivMatch.arxivVersionedId = badId;
        assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [badYear] }, neurips), /超出允许窗口/, badId);
    }

    // 8. Unknown matchMode rejected
    for (const badMode of ['fuzzy', '', null, 123]) {
        const badMatchMode = structuredClone(baseMinor);
        badMatchMode.arxivMatch.matchMode = badMode;
        assert.throws(() => acqExt.parseOpenreviewLocalManifest({ papers: [badMatchMode] }, neurips), /matchMode 不受支持/, String(badMode));
    }
});
