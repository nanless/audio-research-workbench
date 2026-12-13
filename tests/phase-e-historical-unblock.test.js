'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const outdatedAudit = require('../scripts/historical-outdated-audit.js');
const arxivMetadata = require('../scripts/lib/historical-arxiv-publication-metadata.js');
const arxivMetadataCli = require('../scripts/historical-arxiv-publication-metadata.js');
const freshArxiv = require('../scripts/lib/fresh-arxiv-rewrite-source.js');
const confLocal = require('../scripts/lib/historical-conference-local-sources.js');
const alternatePdf = require('../scripts/lib/historical-icml-alternate-pdf-source.js');
const catalogApi = require('../scripts/lib/historical-direct-rewrite-input-catalog.js');
const planApi = require('../scripts/lib/historical-direct-rewrite-plan.js');
const runner = require('../scripts/lib/historical-direct-rewrite-runner.js');
const directControl = require('../scripts/lib/historical-direct-control.js');
const pageStaging = require('../scripts/lib/historical-direct-page-staging.js');
const directAggregate = require('../scripts/lib/historical-direct-aggregate.js');
const directAggregateCli = require('../scripts/historical-direct-aggregate.js');
const conferencePageMappingsApi = require('../scripts/lib/historical-conference-page-projections.js');
const workspaceRole = require('../scripts/workspace-role.js');
const proofReadScope = require('../scripts/lib/reader-proof-read-scope.js');
const pdfLayout = require('../scripts/lib/pdf-layout.js');
const codec = require('../scripts/lib/protocol-codec.js');
const { validAnalysisPaper, validLegacyApiAnalysisPaper } = require('./valid-analysis-fixture.js');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const pageKey = value => `page:${sha(value)}`;

function mkTmp(t, prefix) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeFile(filename, value, mode = 0o600) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filename, value, { mode });
    return sha(Buffer.isBuffer(value) ? value : Buffer.from(value));
}

function minimalPdf(tag = 'default') {
    return Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Title (${tag}) >>\nendobj\n%%EOF\n`);
}

function buildBatchAtomXml(entries) {
    const entryXml = entries.map(e => [
        '  <entry>',
        `    <id>http://arxiv.org/abs/${e.sourceId}</id>`,
        `    <updated>${e.updated}</updated>`,
        `    <published>${e.published}</published>`,
        `    <title>${e.title}</title>`,
        `    <summary>${e.abstract}</summary>`,
        ...e.authors.map(name => `    <author><name>${name}</name></author>`),
        '  </entry>'
    ].join('\n')).join('\n');
    return Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        + '<feed xmlns="http://www.w3.org/2005/Atom">\n'
        + `${entryXml}\n`
        + '</feed>\n',
        'utf8'
    );
}

async function seedFreshArxivSource(sourceRoot, arxivId, generation = 1) {
    const text = [
        `Paper ${arxivId}`,
        'Abstract',
        `Exact sealed abstract for ${arxivId}. `.repeat(4),
        'Keywords: speech, audio',
        '1 Introduction',
        'In our evaluation on the LibriSpeech test set, our model reduces WER from 10.2% to 9.8% compared with the baseline.'
    ].join('\n');
    const pdfBytes = minimalPdf(arxivId);
    return freshArxiv.captureFreshArxivRewriteSource({
        rootDir: sourceRoot,
        arxivId,
        generation,
        now: '2026-01-02T00:00:00.000Z'
    }, {
        fetchText: async () => ({
            source: 'html',
            sourceId: arxivId,
            text,
            title: `Paper ${arxivId}`,
            url: `https://arxiv.org/html/${arxivId}`,
            fetchedAt: '2026-01-02T00:00:00.000Z'
        }),
        fetchPdf: async () => ({
            bytes: pdfBytes,
            sourceId: arxivId,
            url: `https://arxiv.org/pdf/${arxivId}.pdf`,
            fetchedAt: '2026-01-02T00:00:01.000Z'
        }),
        extractPdfText: async () => ({
            text,
            title: `Paper ${arxivId}`,
            fetchedAt: '2026-01-02T00:00:01.000Z'
        })
    });
}

// =========================================================================
// 1. Outdated Audit: filename slug & body arXiv fallback + YAML 1.1 + cmds
// =========================================================================
test('outdated-audit: recovers paperId from filename slug & body arXiv link, tolerates Hugo YAML 1.1, and emits accurate commands', t => {
    const blog = mkTmp(t, 'phase-e-outdated-audit-');
    const posts = path.join(blog, 'content', 'posts');
    fs.mkdirSync(posts, { recursive: true });

    // Page 1: Hugo YAML 1.1 unindented multiline double-quoted description + filename slug arXiv ID
    writeFile(path.join(posts, '2026-04-19-enhancing-time-frequency-resolution-2604-12345.md'), [
        '---',
        'title: Enhancing: Time-Frequency Resolution',
        'date: 2026-04-19',
        'draft: false',
        'description: "First line of description',
        'continuation at column zero with colon: value"',
        'categories: [论文速递]',
        'paper_digest_page_type: paper',
        '---',
        'Legacy body without frontmatter paper ID.'
    ].join('\n'));

    // Page 2: Body arXiv link fallback only (no arXiv ID in filename or frontmatter)
    writeFile(path.join(posts, '2026-04-19-legacy-audio-codec.md'), [
        '---',
        'title: Legacy Audio Codec',
        'date: 2026-04-19',
        'draft: false',
        'categories: [论文速递]',
        'paper_digest_page_type: paper',
        '---',
        'Paper PDF: [arXiv](https://arxiv.org/pdf/2604.54321v2.pdf)'
    ].join('\n'));

    // Page 3: Daily summary
    writeFile(path.join(posts, '2026-04-19.md'), [
        '---',
        'title: "2026-04-19 日报"',
        'date: 2026-04-19',
        'draft: false',
        'categories: [论文速递]',
        'paper_digest_page_type: index',
        '---',
        'Daily summary.'
    ].join('\n'));

    const report = outdatedAudit.auditBlogPosts({ blogRepo: blog });
    assert.equal(report.reasonCounts['yaml-parse-error'] || 0, 0, 'YAML 1.1 quirks must parse with 0 errors');
    const paperPages = report.outdatedPages.filter(p => p.kind === 'paper');
    assert.equal(paperPages.length, 2);
    const ids = paperPages.map(p => p.paperId).sort();
    assert.deepEqual(ids, ['arxiv:2604.12345', 'arxiv:2604.54321']);
    const dailyCohort = report.dateCohorts.find(g => g.date === '2026-04-19');
    assert.ok(dailyCohort, 'daily cohort must exist');
    assert.deepEqual(dailyCohort.paperIds.slice().sort(), ['arxiv:2604.12345', 'arxiv:2604.54321']);
    const cmdText = report.recommendedCommands.flatMap(c => c.steps || []).join('\n');
    assert.match(cmdText, /history:metadata/, 'recommended commands must include history:metadata');
    assert.match(cmdText, /--projection|projection/, 'recommended commands must include aggregate projection');

    // Negative: unparseable content without frontmatter delimiters reports missing frontmatter cleanly
    const bad = outdatedAudit.parseFrontmatterAndBody('not frontmatter');
    assert.equal(bad.frontmatter, null);
});

// =========================================================================
// 2. ArXiv Publication Metadata: arxiv: prefix + batched id_list metadata-v2
// =========================================================================
test('arxiv-metadata: accepts arxiv: prefix, batches id_list into metadata-v2 sidecars, rejects tampering & missing proxy', async t => {
    assert.equal(arxivMetadata.arxivId('arxiv:2601.12345'), '2601.12345');
    assert.equal(arxivMetadata.arxivId('ARXIV:2601.12345'), '2601.12345');
    assert.equal(arxivMetadata.arxivId('2601.12345'), '2601.12345');
    assert.throws(() => arxivMetadata.arxivId('arxiv:not-an-id'), /arXiv ID/);
    // CLI parsePaperIds also accepts arxiv: prefix and deduplicates normalized IDs
    const parsedCli = arxivMetadataCli.parseArgs([
        '--dry-run', '--plan', '/tmp/plan.json', '--generation', '1',
        '--paper-ids', 'arxiv:2601.00001,ARXIV:2601.00002'
    ]);
    assert.deepEqual(parsedCli.paperIds, ['2601.00001', '2601.00002']);
    assert.throws(() => arxivMetadataCli.parseArgs([
        '--dry-run', '--plan', '/tmp/plan.json', '--generation', '1',
        '--paper-ids', 'arxiv:2601.00001,2601.00001'
    ]), /用法：/);

    const root = mkTmp(t, 'phase-e-arxiv-meta-v2-');
    const sourceRoot = path.join(root, 'sources');
    const metaRoot = path.join(root, 'metadata');
    const s1 = await seedFreshArxivSource(sourceRoot, '2601.00001', 1);
    const s2 = await seedFreshArxivSource(sourceRoot, '2601.00002', 1);

    const batchAtom = buildBatchAtomXml([
        {
            sourceId: '2601.00001v1',
            updated: '2026-01-01T00:00:00Z',
            published: '2025-12-31T00:00:00Z',
            title: 'Paper One Title',
            abstract: 'Official Atom abstract for 2601.00001.',
            authors: ['Alice Smith', 'Bob Lee']
        },
        {
            sourceId: '2601.00002v1',
            updated: '2026-01-01T00:00:00Z',
            published: '2025-12-31T00:00:00Z',
            title: 'Paper Two Title',
            abstract: 'Official Atom abstract for 2601.00002.',
            authors: ['Carol Chen']
        }
    ]);

    const seenRequests = [];
    const seenGateCalls = [];
    const requestFn = async (url, _headers, proxyUrl) => {
        seenRequests.push({ url, proxyUrl });
        return { status: 200, headers: { 'content-type': 'application/atom+xml' }, data: batchAtom.toString('utf8') };
    };
    const arxivOriginGate = {
        run: async fn => { seenGateCalls.push(true); return fn(); }
    };

    // Negative: missing HTTP CONNECT proxy fails closed
    await assert.rejects(
        () => arxivMetadata.fetchOfficialArxivMetadataBatch(
            [{ arxivId: '2601.00001', querySourceId: '2601.00001' }],
            { detectProxy: () => null, requestFn, arxivOriginGate }
        ),
        /代理|HTTP CONNECT|proxy/i
    );

    const sealResult = await arxivMetadata.sealPublicationMetadataBatch({
        rootDir: metaRoot,
        sourceRoot,
        arxivIds: ['arxiv:2601.00001', '2601.00002'],
        generation: 1,
        now: '2026-01-03T00:00:00.000Z'
    }, {
        batchSize: 50,
        now: () => '2026-01-03T00:00:00.000Z',
        detectProxy: () => 'http://127.0.0.1:7890',
        requestFn,
        arxivOriginGate
    });
    assert.equal(seenRequests.length, 1, 'both IDs must be fetched in ONE batched id_list request');
    assert.equal(seenGateCalls.length, 1, 'batch request must go through arxiv-origin-gate');
    assert.match(seenRequests[0].url, /id_list=2601\.00001,2601\.00002&max_results=2/);
    assert.equal(sealResult.results.size, 2);
    assert.equal(sealResult.batches.length, 1);

    // Replay both sealed metadata-v2 sidecars cleanly
    for (const [id, expectedAbstract] of [
        ['arxiv:2601.00001', 'Official Atom abstract for 2601.00001.'],
        ['2601.00002', 'Official Atom abstract for 2601.00002.']
    ]) {
        const replayed = arxivMetadata.readPublicationMetadata({
            rootDir: metaRoot,
            sourceRoot,
            arxivId: id,
            generation: 1
        });
        assert.equal(replayed.proof.contract, arxivMetadata.METADATA_V2_CONTRACT);
        assert.equal(replayed.proof.version, 2);
        assert.equal(replayed.proof.batchResponseSha256, sha(batchAtom));
        assert.equal(replayed.proof.atomResponseSha256, sha(batchAtom));
        assert.equal(replayed.abstract, expectedAbstract);
        assert.ok(replayed.proof.entryByteEnd > replayed.proof.entryByteStart);
    }

    // Negative: tamper metadata.atom.xml byte -> readPublicationMetadata MUST fail closed
    const atomFile = path.join(arxivMetadata.sidecarDirectory(metaRoot, '2601.00001', 1), arxivMetadata.ATOM_NAME);
    const origAtom = fs.readFileSync(atomFile);
    fs.writeFileSync(atomFile, Buffer.concat([origAtom, Buffer.from(' ')]), { mode: 0o600 });
    assert.throws(
        () => arxivMetadata.readPublicationMetadata({ rootDir: metaRoot, sourceRoot, arxivId: '2601.00001', generation: 1 }),
        err => err.code === 'HISTORICAL_ARXIV_PUBLICATION_METADATA_INTEGRITY'
    );
    fs.writeFileSync(atomFile, origAtom, { mode: 0o600 });
    assert.ok(s1 && s2);
});

// =========================================================================
// 3. Modern conference-sources/ & conference-staging-sources/ adapter
// =========================================================================
test('conference-local-sources: reads modern conference-sources & conference-staging-sources bundles and rejects symlinks/tampering', t => {
    const root = mkTmp(t, 'phase-e-modern-conf-');
    const sourcesRoot = path.join(root, 'conference-sources');
    const stagingRoot = path.join(root, 'conference-staging-sources');
    fs.mkdirSync(sourcesRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });

    // Direct conference-sources/<conf>/<paper> layout
    const directDir = path.join(sourcesRoot, 'aistats-2026-2026', 'conference-paper-id--naderi26a');
    writeFile(path.join(directDir, 'metadata.json'), JSON.stringify({
        conferenceId: 'aistats-2026',
        year: 2026,
        identity: { type: 'conference-paper-id', value: 'naderi26a' },
        title: 'Direct AISTATS Paper'
    }));
    const directPdf = minimalPdf('naderi26a');
    writeFile(path.join(directDir, 'pdf.pdf'), directPdf);

    // Generation-isolated conference-sources/generation-<sha64>/<conf>/<paper> layout
    const genDir = path.join(sourcesRoot, `generation-${'a'.repeat(64)}`, 'acl-2026-2026', 'conference-paper-id--2026.acl-long.1006');
    writeFile(path.join(genDir, 'metadata.json'), JSON.stringify({
        conferenceId: 'acl-2026',
        year: 2026,
        identity: { type: 'conference-paper-id', value: '2026.acl-long.1006' },
        title: 'Gen ACL Paper'
    }));
    const aclPdf = minimalPdf('acl-1006');
    writeFile(path.join(genDir, 'pdf.pdf'), aclPdf);

    // Staging source bundle with extraction receipt (1 ready + 1 blocked skipped cleanly)
    const readyPrefix = 'paper-00099a97b88a04463228e938-1070520a4d27';
    const readyMetaBytes = Buffer.from(JSON.stringify({
        conferenceId: 'interspeech-2026',
        year: 2026,
        identity: { type: 'conference-paper-id', value: 'lahtinen26_interspeech' },
        title: 'Staged Interspeech Paper'
    }));
    const readyPdfBytes = minimalPdf('interspeech-lahtinen');
    writeFile(path.join(stagingRoot, `${readyPrefix}-metadata.json`), readyMetaBytes);
    writeFile(path.join(stagingRoot, `${readyPrefix}.pdf`), readyPdfBytes);
    const receiptBody = {
        contract: 'conference-pdf-extraction-receipt-v1',
        version: 1,
        status: 'ready',
        paperId: 'conference:interspeech:2026:conference-paper-id:lahtinen26_interspeech',
        source: {
            metadata: { file: `${readyPrefix}-metadata.json`, sha256: sha(readyMetaBytes) },
            pdf: { file: `${readyPrefix}.pdf`, sha256: sha(readyPdfBytes) }
        }
    };
    const readyReceipt = { ...receiptBody, receiptSha256: confLocal.stableHash(receiptBody) };
    const readyReceiptFile = path.join(stagingRoot, `${readyPrefix}-extraction-receipt.json`);
    writeFile(readyReceiptFile, confLocal.prettyBytes(readyReceipt));

    const blockedPrefix = 'paper-25528e7deee5dddf02700c83-07d53fe90313';
    const blockedBody = {
        contract: 'conference-pdf-extraction-receipt-v1',
        version: 1,
        status: 'blocked',
        paperId: 'conference:jep:2026:conference-paper-id:bigi26_jep',
        source: {
            metadata: { file: `${blockedPrefix}-metadata.json`, sha256: 'a'.repeat(64) },
            pdf: { file: `${blockedPrefix}.pdf`, sha256: 'b'.repeat(64) }
        }
    };
    writeFile(path.join(stagingRoot, `${blockedPrefix}-extraction-receipt.json`),
        confLocal.prettyBytes({ ...blockedBody, receiptSha256: confLocal.stableHash(blockedBody) }));

    // 目录中的文件不能为自己背书。缺少会议台账时仅允许独立的暂存凭证路径。
    assert.throws(() => confLocal.buildLocalSourcesManifest({ conferenceSourcesRoot: sourcesRoot }), /台账/);
    assert.throws(() => confLocal.buildLocalSourcesManifest({
        conferenceSourcesRoot: path.dirname(path.dirname(genDir))
    }), /台账/);
    const manifest = confLocal.buildLocalSourcesManifest({ conferenceStagingSourcesRoot: stagingRoot });
    assert.equal(manifest.summary.canonicalPapers, 1);
    assert.equal(manifest.summary.directRewriteEligible, 1);
    assert.equal(confLocal.assertManifest(manifest), manifest);
    const interspeechRec = manifest.records.find(r => r.paperId === 'conference:interspeech:2026:conference-paper-id:lahtinen26_interspeech');
    assert.ok(interspeechRec);
    assert.equal(interspeechRec.sources[0].pdf.acquisition.sourceKind, confLocal.MODERN_CONFERENCE_SOURCE_KIND);
    assert.equal(interspeechRec.sources[0].pdf.acquisition.receipt.absolutePath, readyReceiptFile);

    // Negative 1: tampered staging PDF fails closed
    const tamperedPdf = path.join(stagingRoot, `${readyPrefix}.pdf`);
    fs.writeFileSync(tamperedPdf, minimalPdf('tampered'), { mode: 0o600 });
    assert.throws(
        () => confLocal.buildLocalSourcesManifest({ conferenceStagingSourcesRoot: stagingRoot }),
        /PDF 字节与 receipt SHA256 不一致/
    );
    fs.writeFileSync(tamperedPdf, readyPdfBytes, { mode: 0o600 });

    // Negative 2: symlinked PDF inside conference-sources fails closed
    const symlinkPaper = path.join(root, 'link-test', 'eacl-2026-2026', 'conference-paper-id--symlinked');
    writeFile(path.join(symlinkPaper, 'metadata.json'), JSON.stringify({
        conferenceId: 'eacl-2026',
        year: 2026,
        identity: { type: 'conference-paper-id', value: 'symlinked' },
        title: 'Symlink Paper'
    }));
    fs.symlinkSync(path.join(directDir, 'pdf.pdf'), path.join(symlinkPaper, 'pdf.pdf'));
    assert.throws(
        () => confLocal.buildLocalSourcesManifest({ conferenceSourcesRoot: path.join(root, 'link-test') }),
        /不允许是符号链接/
    );
});

// =========================================================================
// 4. Unified AUTHORIZED_PRIOR_PREPRINT_PAPER_ID constant
// =========================================================================
test('single constant: AUTHORIZED_PRIOR_PREPRINT_PAPER_ID is exported and unified across modules', () => {
    assert.equal(alternatePdf.AUTHORIZED_PRIOR_PREPRINT_PAPER_ID, 'conference:icml:2026:openreview-forum-id:n1mAjfRDZ6');
    assert.equal(catalogApi.AUTHORIZED_PRIOR_PREPRINT_PAPER_ID, alternatePdf.AUTHORIZED_PRIOR_PREPRINT_PAPER_ID);
});

// =========================================================================
// 5. Rewrite runner: latestFailure cleared on staged, NDJSON journal + crash replay, proof read scope
// =========================================================================
test('rewrite-runner: clears latestFailure on transition to staged, supports NDJSON journal compaction & crash replay, and activates proof read scope', async t => {
    const root = mkTmp(t, 'phase-e-runner-');
    const blog = path.join(root, 'blog');
    const DATE = '2026-08-08';
    const mkPage = (rel, arxivId) => {
        const content = `---\ntitle: arXiv ${arxivId}\ndate: ${DATE}\n---\n[arXiv](https://arxiv.org/abs/${arxivId})\n`;
        return {
            pageId: pageKey(rel),
            path: rel,
            primaryUrl: `https://example.test/${path.basename(rel, '.md')}/`,
            contentSha256: writeFile(path.join(blog, rel), content),
            kind: 'paper',
            scope: { type: 'daily', key: DATE },
            cohortDate: DATE,
            identityHints: { status: 'single', candidates: [{ scheme: 'arxiv', value: arxivId, sources: ['body:arxiv-link'] }] }
        };
    };
    const pages = [
        mkPage('content/posts/p1.md', '2608.00001'),
        mkPage('content/posts/p2.md', '2608.00002'),
        {
            pageId: pageKey(`content/posts/${DATE}.md`),
            path: `content/posts/${DATE}.md`,
            primaryUrl: `https://example.test/${DATE}/`,
            contentSha256: writeFile(path.join(blog, `content/posts/${DATE}.md`), `---\ntitle: Daily\ndate: ${DATE}\n---\nSummary\n`),
            kind: 'daily-summary',
            scope: { type: 'daily', key: DATE },
            cohortDate: DATE,
            identityHints: { status: 'none', candidates: [] }
        }
    ];
    const inventory = { counts: {}, ledgerSha256: sha('inv-ledger'), pageSetSha256: planApi.stableHash(pages), pages };
    const catalog = catalogApi.normalizeCatalog({
        ...codec.recordHeader(catalogApi.CONTRACT, 'historical-direct-local-input-catalog'),
        scope: catalogApi.SCOPE,
        scopeBinding: {
            inventoryPath: path.join(root, 'inv.json'),
            inventorySha256: sha('inv-file'),
            inventoryLedgerSha256: inventory.ledgerSha256,
            inventoryPageSetSha256: inventory.pageSetSha256,
            arxivPageCount: 2,
            singleArxivPageCount: 2,
            dailyPrimaryArxivBindingCount: 0,
            dailyIcmlPosterBindingCount: 0,
            dailyIcmlPosterRoutableBindingCount: 0,
            conferencePageCount: 0
        },
        inputs: [],
        summary: {
            arxivPapers: 2,
            arxivPages: 2,
            singleArxivPages: 2,
            dailyPrimaryArxivBindings: 0,
            dailyIcmlPosterBindings: 0,
            dailyIcmlPosterRoutableBindings: 0,
            conferencePapers: 0,
            canonicalRecords: 2,
            sourceRecords: 0,
            conferenceSourceSets: {}
        },
        dailyPrimaryArxivBindings: [],
        dailyPrimaryArxivBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterBindings: [],
        dailyIcmlPosterBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterRoutableBindings: [],
        dailyIcmlPosterRoutableBindingSetSha256: catalogApi.stableHash([]),
        icmlPosterAuthoritySha256: null,
        entries: [
            { paperId: 'arxiv:2608.00001', sources: [] },
            { paperId: 'arxiv:2608.00002', sources: [] }
        ]
    });
    const catalogSha = sha(Buffer.from(JSON.stringify(catalog)));
    const conferenceProj = conferencePageMappingsApi.buildConferencePageMappings({
        catalog, catalogFileSha256: catalogSha, inventory, blogRoot: blog
    });
    const plan = planApi.buildDirectRewritePlan({
        blogRoot: blog, catalog, catalogFileSha256: catalogSha, inventory, conferencePageProjections: conferenceProj
    });

    // Unit test 5a: transition() explicitly clears latestFailure when moving failed -> staged
    const now = '2026-12-09T00:00:00.000Z';
    let reg = runner.initialRegistry(plan, now);
    reg = runner.transition(reg, plan, 'arxiv:2608.00001', 'failed', {
        latestError: 'transient network error',
        latestFailure: { category: 'network', retryable: true, systemic: false, recordedAt: now }
    }, now);
    assert.ok(Object.hasOwn(reg.entries.find(e => e.paperId === 'arxiv:2608.00001'), 'latestFailure'));
    reg = runner.transition(reg, plan, 'arxiv:2608.00001', 'staged', {
        staging: { directory: '/tmp/staged' }
    }, now);
    const stagedEntry = reg.entries.find(e => e.paperId === 'arxiv:2608.00001');
    assert.equal(stagedEntry.status, 'staged');
    assert.equal(Object.hasOwn(stagedEntry, 'latestFailure'), false, 'latestFailure MUST be deleted on staged transition');
    assert.equal(stagedEntry.latestError, null, 'latestError MUST reset to null on staged transition');

    // Unit test 5b: NDJSON journal append, crash replay, and tamper rejection
    const registryRoot = path.join(root, 'registries');
    fs.mkdirSync(registryRoot, { recursive: true, mode: 0o700 });
    const regFile = runner.registryPath(registryRoot, plan, 1);
    const baseReg = runner.initialRegistry(plan, now);
    writeFile(regFile, `${JSON.stringify(baseReg, null, 2)}\n`);
    const journalFile = runner.registryJournalPath(regFile);
    const entry1 = { ...baseReg.entries[0], status: 'sourcing', attempts: 1, updatedAt: '2026-12-09T00:00:01.000Z' };
    const entry2 = { ...entry1, status: 'staged', latestError: null, updatedAt: '2026-12-09T00:00:02.000Z' };
    runner.appendRegistryJournalEntry(journalFile, { planSha256: plan.planSha256, seq: 1, entry: entry1, recordedAt: entry1.updatedAt });
    runner.appendRegistryJournalEntry(journalFile, { planSha256: plan.planSha256, seq: 2, entry: entry2, recordedAt: entry2.updatedAt });
    const replayed = runner.loadRegistryWithJournal(regFile, plan);
    assert.equal(replayed.replayedCount, 2);
    assert.equal(replayed.registry.entries[0].status, 'staged');
    assert.equal(replayed.registry.entries[1].status, 'pending');

    // Negative: tampered journal line SHA fails closed
    fs.appendFileSync(journalFile, `${JSON.stringify({ contract: runner.REGISTRY_JOURNAL_CONTRACT, version: 1, planSha256: plan.planSha256, seq: 3, paperId: entry1.paperId, status: 'failed', entry: { ...entry1, status: 'failed' }, recordedAt: now, recordSha256: '0'.repeat(64) })}\n`);
    assert.throws(() => runner.loadRegistryWithJournal(regFile, plan), /SHA drifted/);
    fs.unlinkSync(journalFile);
    fs.unlinkSync(regFile);

    // End-to-end test 5c: runDirectRewrite with retry after failure + NDJSON journal mode + proof read scope
    const roots = {
        registryRoot,
        executionRoot: path.join(root, 'executions'),
        stagingRoot: path.join(root, 'staging'),
        freshArxivSourceRoot: path.join(root, 'sources'),
        publicationMetadataRoot: path.join(root, 'metadata')
    };
    const srcMap = new Map();
    directControl.loadOrCreateSourceStatus({
        sourceRoot: roots.freshArxivSourceRoot,
        plan,
        generation: 1,
        apply: true,
        now: '2026-08-08T00:00:01.000Z'
    });
    for (const id of ['2608.00001', '2608.00002']) {
        srcMap.set(id, await seedFreshArxivSource(roots.freshArxivSourceRoot, id, 1));
        directControl.updateSourceStatus({
            sourceRoot: roots.freshArxivSourceRoot,
            plan,
            generation: 1,
            event: { paperId: `arxiv:${id}`, status: 'ready' },
            now: '2026-08-08T00:00:11.000Z'
        });
    }
    let failedOnce = false;
    let proofScopeActiveInsideAnalyze = false;
    const fakeRendererSha = sha('phase-e-renderer');
    const makeAnalysis = (item, sourceDescriptor, sourceDetails) => {
        const p = validLegacyApiAnalysisPaper(item.route.arxivId);
        const cur = validAnalysisPaper(item.route.arxivId);
        p.analysisManifest.stages.taxonomySeal = cur.analysisManifest.stages.taxonomySeal;
        p.analysisManifest.stages.coreSummaryRepair = cur.analysisManifest.stages.coreSummaryRepair;
        p.analysisManifest.contracts.taxonomy = cur.analysisManifest.contracts.taxonomy;
        p.analysisManifest.contracts.coreSummary = cur.analysisManifest.contracts.coreSummary;
        for (const f of ['coreSummaryInputAnalysisSha256', 'inputCoreSummarySha256', 'outputCoreSummarySha256']) {
            p.analysisManifest.stages.scoringAudit[f] = cur.analysisManifest.stages.scoringAudit[f];
        }
        const prov = runner.buildDirectSourceRecord(item, sourceDescriptor);
        p.directPaperId = item.paperId;
        p.title = `Fresh ${item.paperId}`;
        p.sourceSha256 = prov.sourceSha256;
        p.freshRewriteProvenance = prov;
        p.analysisManifest.freshRewriteProvenance = structuredClone(prov);
        p.analysisManifest.sourceAcquisition = {
            analysisSource: sourceDetails.source, sourceId: sourceDetails.sourceId,
            sourceTextChars: sourceDetails.text.length, usedTextChars: sourceDetails.text.length,
            fullTextChars: sourceDetails.text.length, fullTextAvailable: true, truncated: false,
            sourceSha256: prov.sourceSha256, usedTextSha256: prov.sourceSha256,
            structuredArtifactsSha256: prov.structuredArtifactsSha256, htmlAttempts: 1, warnings: []
        };
        const ai = p.apiReaderAuthors.identity;
        ai.sourceTextSha256 = prov.sourceSha256;
        ai.metadataSha256 = runner.stableHash(p.authors);
        ai.authors[0].nameBinding.metadataSha256 = ai.metadataSha256;
        ai.authors[0].affiliationBindings[0].sourceTextSha256 = prov.sourceSha256;
        p.apiReaderAuthors.sourceDomSha256 = prov.sourceSha256;
        p.apiReaderAuthors.identitySha256 = runner.stableHash(ai);
        p.apiReaderResources.sourceTextSha256 = prov.sourceSha256;
        p.apiReaderResources.identitySha256 = runner.stableHash({
            contract: p.apiReaderResources.contract,
            sourceTextSha256: prov.sourceSha256,
            resources: p.apiReaderResources.resources
        });
        Object.assign(p.analysisManifest.stages.apiReaderArticle, {
            readerAuthorsSha256: runner.stableHash(p.apiReaderAuthors),
            readerAuthorIdentitySha256: p.apiReaderAuthors.identitySha256,
            resourceIdentitySha256: p.apiReaderResources.identitySha256,
            sourceBindingsSourceTextSha256: prov.sourceSha256,
            structuredArtifactsSha256: prov.structuredArtifactsSha256
        });
        p.analysisManifest.stages.openSourceScan.resourceEvidenceSha256 = p.apiReaderResources.identitySha256;
        return p;
    };
    const readPubMeta = ({ arxivId }) => {
        const s = srcMap.get(arxivId);
        const abs = `Official Atom abstract for ${arxivId}.`;
        const snap = runner.stableHash({
            paperId: s.runtimeDetails.paperId,
            source: s.runtimeDetails.source,
            sourceId: s.runtimeDetails.sourceId,
            textSha256: sha(s.runtimeDetails.text),
            structuredArtifacts: s.runtimeDetails.structuredArtifacts
        });
        return {
            paperId: `arxiv:${arxivId}`,
            sourceManifestSha256: s.sourceManifestSha256,
            sourceSnapshotSha256: snap,
            sourceTextSha256: sha(s.runtimeDetails.text),
            abstract: abs,
            authors: ['Researcher A'],
            proof: {
                contract: 'historical-arxiv-publication-metadata-v1',
                paperId: `arxiv:${arxivId}`,
                manifestSha256: sha('m'),
                atomResponseSha256: sha('a'),
                metadataRecordSha256: sha('r'),
                abstractSha256: sha(abs),
                entryVersion: 1,
                entryUpdatedAt: '2026-01-01T00:00:00.000Z',
                publishedAt: '2025-12-31T00:00:00.000Z',
                observedAt: '2026-01-03T00:00:00.000Z',
                sourceId: arxivId,
                querySourceId: arxivId,
                sourceCapturedAt: '2026-01-02T00:00:00.000Z',
                sourceEarliestCapturedAt: '2026-01-02T00:00:00.000Z',
                sourceLatestCapturedAt: '2026-01-02T00:00:00.000Z',
                sourceName: `https://export.arxiv.org/api/query?id_list=${arxivId}&max_results=1`,
                sourceManifestSha256: s.sourceManifestSha256,
                sourceSnapshotSha256: snap,
                sourceTextSha256: sha(s.runtimeDetails.text),
                generation: 1
            }
        };
    };

    const runResult = await runner.runDirectRewrite({
        apply: true,
        plan,
        blogRoot: blog,
        ...roots,
        concurrency: 1,
        registryJournal: true,
        registrySnapshotInterval: 50
    }, {
        rendererImplementationSha256: () => fakeRendererSha,
        readPublicationMetadata: readPubMeta,
        renderDirectPage: packet => ({ markdown: `---\ndate: ${packet.cohortDate}\n---\n${packet.paper.apiReaderArticle}`, assets: [] }),
        analyze: async ({ item, sourceDescriptor, sourceDetails }) => {
            if (proofReadScope.readerProofReadScopeStats() !== null) {
                proofScopeActiveInsideAnalyze = true;
            }
            if (item.paperId === 'arxiv:2608.00001' && !failedOnce) {
                failedOnce = true;
                const err = new Error('transient single-paper parse failure');
                err.retryable = true;
                err.scope = 'paper';
                throw err;
            }
            return makeAnalysis(item, sourceDescriptor, sourceDetails);
        }
    });
    assert.equal(runResult.status, 'complete');
    assert.equal(runResult.staged, 2);
    assert.equal(proofScopeActiveInsideAnalyze, true, 'withReaderProofReadScope must be active during runDirectRewrite');
    assert.equal(fs.existsSync(journalFile), false, 'journal must be compacted & removed after final snapshot');
    const diskReg = JSON.parse(fs.readFileSync(runResult.registryFile, 'utf8'));
    for (const entry of diskReg.entries) {
        assert.equal(entry.status, 'staged');
        assert.equal(Object.hasOwn(entry, 'latestFailure'), false, `${entry.paperId} must NOT retain latestFailure after retry success`);
        assert.equal(entry.latestError, null);
    }
});

// =========================================================================
// 6. Page staging: scope/aggregateUrl forwarding, record.paper, publicationFigureContexts, metadata-v2, worker pool
// =========================================================================
test('page-staging: forwards scope & aggregateUrl, populates pixel-free paper & publicationFigureContexts, validates metadata-v2, and runs persistent Python worker pool', async t => {
    const root = mkTmp(t, 'phase-e-page-staging-');
    const confPaperId = 'conference:interspeech:2026:conference-paper-id:lahtinen26_interspeech';
    const pdfSha = sha('conf-pdf');
    const figImgBytes = Buffer.from('fake-png-bytes');
    const figImgSha = sha(figImgBytes);
    const figUrl = '/audio-research-portal/images/papers/2026-09-25/fig1.png';
    const readerText = `FRESH_CONF_READER\n\n![Figure 1](${figUrl})\n`;
    const analysis = {
        directPaperId: confPaperId,
        title: 'Interspeech Conference Paper',
        authors: ['Alice Researcher'],
        analysis: 'FRESH_CANONICAL',
        apiReaderArticle: readerText,
        apiReaderArticleSha256: sha(readerText),
        apiReaderFigures: [{
            ordinal: 1,
            label: 'Figure 1',
            url: figUrl,
            kind: 'pdf_crop',
            pdfPage: 3,
            targetPrintedFigureNumber: 1,
            completeTargetCaption: 'Figure 1: Architecture overview.',
            imageSha256: figImgSha,
            originalPdfSha256: pdfSha
        }]
    };
    const item = {
        paperId: confPaperId,
        runId: '22222222-2222-4222-8222-222222222222',
        route: { kind: 'conference-local-pdf', writerInputs: [] },
        projectionSha256: sha('conf-proj'),
        pages: [{
            pageKey: pageKey('conf-page-1'),
            pagePath: 'content/posts/conference-interspeech-2026-lahtinen26.md',
            primaryUrl: 'https://example.test/conference-interspeech-2026-lahtinen26/',
            cohortDate: '2026-09-25',
            scope: { type: 'conference', key: 'interspeech-2026' },
            pageContentSha256: sha('old-conf-page'),
            mapping: 'conference-title',
            historicalArxivLink: null
        }]
    };
    const sourceDescriptor = {
        kind: 'conference-local-pdf',
        paperId: confPaperId,
        sourceId: confPaperId,
        pdfSha256: pdfSha,
        textSha256: sha('conf-text'),
        structuredArtifactsSha256: sha('conf-artifacts'),
        sourceSnapshotSha256: sha('conf-snap')
    };
    const artifact = {
        paperId: confPaperId,
        runId: item.runId,
        route: 'conference-local-pdf',
        analysisFileSha256: sha('conf-analysis-file'),
        analysisRecordSha256: pageStaging.stableHash(analysis),
        sourceSnapshotSha256: sourceDescriptor.sourceSnapshotSha256
    };
    const seenPackets = [];
    const renderSha = sha('conf-renderer');
    const dirSync = path.join(root, 'sync');
    const dirAsync = path.join(root, 'async');
    const fakeRender = packet => {
        seenPackets.push(packet);
        return {
            markdown: `---\ntitle: "${packet.paper.title}"\ndate: ${packet.cohortDate}\n---\n${packet.paper.apiReaderArticle}`,
            assets: [{ path: 'static/images/papers/2026-09-25/fig1.png', base64: figImgBytes.toString('base64') }]
        };
    };
    const manifestSync = pageStaging.stageDirectPages({
        item, sourceDescriptor, publicationSource: null, artifact, analysis,
        directory: dirSync,
        stagingInputSha256: sha('si'),
        stagingBindingSha256: sha('sb'),
        dependencies: { rendererImplementationSha256: () => renderSha, assertCompleteAnalysis: () => {}, renderDirectPage: fakeRender }
    });
    assert.deepEqual(seenPackets[0].scope, { type: 'conference', key: 'interspeech-2026' });
    assert.match(seenPackets[0].aggregateUrl, /\/posts\/interspeech-2026\/$/);
    const pageRec = manifestSync.pages[0];
    assert.equal(pageRec.paper.directPaperId, confPaperId);
    assert.equal(pageRec.paper.sourceKind, 'conference');
    assert.equal(pageRec.paper.conferenceKey, 'interspeech-2026');
    assert.ok(pageRec.publicationFigureContexts[figUrl]);
    assert.equal(pageRec.publicationFigureContexts[figUrl].reviewTarget.displayMode, 'source-pdf-figure-crop');
    assert.equal(pageRec.publicationFigureContexts[figUrl].reviewTarget.pdfPage, 3);
    assert.equal(pageRec.publicationFigureContexts[figUrl].imageSha256, figImgSha);
    // Review blocking #1 parity: exact sourceNote & captionExtractionStatus validation matching publish-to-blog.py
    assert.equal(
        pageRec.publicationFigureContexts[figUrl].sourceNote,
        '原论文 PDF 第 3 页 Figure 1（出版显示裁切）'
    );
    assert.equal(
        pageStaging.expectedPublicationFigureSourceNote('source-pdf-full-page', 4, 2),
        '原论文 PDF 第 4 页，本文讨论 Figure 2（完整原页）'
    );
    assert.equal(
        pageStaging.expectedPublicationFigureSourceNote('source-pdf-attested-source-page-only', 5, 3),
        '原论文 PDF 第 5 页，本文讨论 Figure 3（完整原页；图注未完整抽取，以原页为准）'
    );
    const attestedValid = {
        paperId: confPaperId,
        imageSha256: figImgSha,
        sourceNote: '原论文 PDF 第 5 页，本文讨论 Figure 3（完整原页；图注未完整抽取，以原页为准）',
        reviewTarget: {
            displayMode: 'source-pdf-attested-source-page-only',
            pdfPage: 5,
            targetPrintedFigureNumber: 3,
            originalPdfSha256: pdfSha,
            completeTargetCaption: null,
            captionExtractionStatus: 'unavailable'
        }
    };
    assert.equal(pageStaging.validatePublicationFigureContextEntry(attestedValid, confPaperId), true);
    const attestedMissingStatus = structuredClone(attestedValid);
    delete attestedMissingStatus.reviewTarget.captionExtractionStatus;
    assert.equal(pageStaging.validatePublicationFigureContextEntry(attestedMissingStatus, confPaperId), false,
        'source-pdf-attested-source-page-only MUST reject undefined captionExtractionStatus');
    const badNote = structuredClone(attestedValid);
    badNote.sourceNote = '来源图注：mismatched wording';
    assert.equal(pageStaging.validatePublicationFigureContextEntry(badNote, confPaperId), false,
        'mismatched sourceNote MUST be rejected');

    // Async staging produces byte-identical manifest & page
    const manifestAsync = await pageStaging.stageDirectPagesAsync({
        item, sourceDescriptor, publicationSource: null, artifact, analysis,
        directory: dirAsync,
        stagingInputSha256: sha('si'),
        stagingBindingSha256: sha('sb'),
        dependencies: { rendererImplementationSha256: () => renderSha, assertCompleteAnalysis: () => {}, renderDirectPage: fakeRender }
    });
    assert.equal(manifestAsync.manifestSha256, manifestSync.manifestSha256);

    // Negative: validateManifest rejects forbidden pixel fields in page.paper
    const poisoned = structuredClone(manifestSync);
    poisoned.pages[0].paper.rawBytes = 'forbidden';
    poisoned.pageSetSha256 = pageStaging.stableHash(poisoned.pages);
    const body = { ...poisoned }; delete body.manifestSha256;
    poisoned.manifestSha256 = pageStaging.stableHash(body);
    assert.throws(() => pageStaging.validateManifest({
        value: poisoned, item, sourceDescriptor, publicationSource: null, artifact, analysis,
        stagingInputSha256: sha('si'), stagingBindingSha256: sha('sb'), directory: dirSync,
        rendererImplementationSha256: renderSha, assertCompleteAnalysis: () => {}
    }), /图片字节字段/);

    // Verify metadata-v2 sidecar proof acceptance & tampering rejection
    const arxivItem = { paperId: 'arxiv:2609.00001', route: { kind: 'arxiv-fresh-fetch', arxivId: '2609.00001' } };
    const arxivSource = { sourceId: '2609.00001', generation: 1, sourceManifestSha256: sha('sm'), sourceSnapshotSha256: sha('ss'), textSha256: sha('st') };
    const abs = 'Valid v2 abstract text.';
    const batchSha = sha('batch-atom');
    const validV2Pub = {
        ...codec.recordHeader(pageStaging.PUBLICATION_SOURCE_CONTRACT, 'historical-direct-publication-source'),
        paperId: arxivItem.paperId,
        sourceSnapshotSha256: arxivSource.sourceSnapshotSha256,
        sourceTextSha256: arxivSource.textSha256,
        abstract: abs,
        abstractSha256: sha(abs),
        metadataSidecar: {
            contract: pageStaging.PUBLICATION_METADATA_V2_CONTRACT,
            version: 2,
            paperId: arxivItem.paperId,
            manifestSha256: sha('m2'),
            atomResponseSha256: batchSha,
            batchResponseSha256: batchSha,
            batchResponseBytes: 2048,
            entrySha256: sha('entry'),
            entryBytes: 300,
            entryByteStart: 100,
            entryByteEnd: 400,
            metadataRecordSha256: sha('mr'),
            abstractSha256: sha(abs),
            sourceName: 'https://export.arxiv.org/api/query?id_list=2609.00001,2609.00002&max_results=2',
            querySourceId: '2609.00001',
            sourceManifestSha256: arxivSource.sourceManifestSha256,
            sourceSnapshotSha256: arxivSource.sourceSnapshotSha256,
            sourceTextSha256: arxivSource.textSha256,
            sourceId: '2609.00001',
            entryVersion: 1,
            entryUpdatedAt: '2026-01-01T00:00:00.000Z',
            publishedAt: '2025-12-31T00:00:00.000Z',
            observedAt: '2026-01-03T00:00:00.000Z',
            sourceCapturedAt: '2026-01-02T00:00:00.000Z',
            sourceEarliestCapturedAt: '2026-01-02T00:00:00.000Z',
            sourceLatestCapturedAt: '2026-01-02T00:00:00.000Z',
            generation: 1
        }
    };
    assert.deepEqual(pageStaging.publicationSourceProof(arxivItem, arxivSource, validV2Pub), validV2Pub);
    for (const patch of [{ comment: ' ' }, { doi: 'x\r' }, { journalRef: 'a'.repeat(4001) },
        { venueBadge: 'paper\0' }, { abstract: ' ' + validV2Pub.abstract }]) {
        const changed = { ...structuredClone(validV2Pub), ...patch };
        if (patch.abstract) {
            changed.abstractSha256 = changed.metadataSidecar.abstractSha256 =
                require('node:crypto').createHash('sha256').update(changed.abstract).digest('hex');
        }
        assert.throws(() => pageStaging.publicationSourceProof(arxivItem, arxivSource, changed), /发布来源记录/);
    }
    const badV2Pub = structuredClone(validV2Pub);
    badV2Pub.metadataSidecar.entryByteEnd = 401;
    assert.throws(() => pageStaging.publicationSourceProof(arxivItem, arxivSource, badV2Pub), /元数据对应记录格式无效/);

    // Verify stat-validated renderer SHA cache works
    pageStaging.resetRendererImplementationShaCache();
    const sha1 = pageStaging.currentRendererImplementationSha256();
    const sha2 = pageStaging.currentRendererImplementationSha256();
    assert.equal(sha1, sha2);
    assert.match(sha1, /^[a-f0-9]{64}$/);

    // Verify real persistent Python render worker pool spawns once and reuses worker across requests
    await pageStaging.withRenderWorkerPool({ size: 1, timeoutMs: 30000 }, async pool => {
        const err1 = await pool.render({ directStaging: true, paper: {} }).then(() => null, e => e);
        assert.ok(err1 instanceof Error, 'invalid packet must reject cleanly');
        const err2 = await pool.render({ directStaging: true, paper: {} }).then(() => null, e => e);
        assert.ok(err2 instanceof Error, 'second request reuses same live persistent worker');
        const st = pool.stats();
        assert.equal(st.spawnedWorkers, 1, 'pool size=1 must reuse 1 persistent Python process');
        assert.equal(st.reusedCount, 1);
    });
});

test('render-worker: replaces two timed-out workers and drains the queue in order', { timeout: 20000 }, async t => {
    const stubDir = mkTmp(t, 'phase-e-worker-stub-');
    const timeoutStub = path.join(stubDir, 'timeout-stub.js');
    writeFile(timeoutStub, [
        "'use strict';",
        "const readline = require('node:readline');",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', line => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.cmd === 'shutdown') { process.stdout.write(JSON.stringify({ id: msg.id, ok: true, shutdown: true }) + '\\n'); process.exit(0); }",
        "  if (msg.packet?.hang) { process.stderr.write('received:' + msg.packet.tag); return; }",
        "  process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { markdown: 'OK:' + msg.packet.tag, assets: [] } }) + '\\n');",
        "});"
    ].join('\n'));
    await pageStaging.withRenderWorkerPool({
        size: 1,
        // The pool starts its deadline at dispatch, before the child runtime has booted.
        timeoutMs: 2000,
        pythonExecutable: process.execPath,
        scriptPath: timeoutStub
    }, async pool => {
        // Submit all three before awaiting any result. Observe every rejection even if the pool regresses.
        const tasks = [
            pool.render({ hang: true, tag: 't1' }),
            pool.render({ hang: true, tag: 't2' }),
            pool.render({ hang: false, tag: 't3' })
        ];
        const settled = [];
        const results = Promise.allSettled(tasks.map((task, i) => task.finally(() => settled.push(i + 1))));
        assert.equal(pool.stats().spawnedWorkers, 1, 'both later tasks must wait for the only slot');
        const [first, second, third] = await results;
        assert.deepEqual(settled, [1, 2, 3], 'queued tasks must settle in FIFO order');
        assert.equal(first.status, 'rejected');
        assert.match(first.reason.message, /超时 .*received:t1/);
        assert.equal(second.status, 'rejected');
        assert.match(second.reason.message, /超时 .*received:t2/);
        if (third.status === 'rejected') throw third.reason;
        const r3 = third.value;
        assert.equal(r3.markdown, 'OK:t3');
        assert.equal(pool.stats().spawnedWorkers, 3, 'each timed-out worker must be replaced cleanly');
    });
});

test('render-worker: rejects a broken stdin pipe without crashing Node', async t => {
    const stubDir = mkTmp(t, 'phase-e-epipe-stub-');
    const epipeStub = path.join(stubDir, 'epipe-stub.js');
    writeFile(epipeStub, "process.exit(1);\n");
    await pageStaging.withRenderWorkerPool({
        size: 1,
        timeoutMs: 2000,
        pythonExecutable: process.execPath,
        scriptPath: epipeStub
    }, async pool => {
        const bigBlob = 'x'.repeat(256 * 1024);
        await assert.rejects(pool.render({ blob: bigBlob }), /Worker|退出|stdin|EPIPE/i);
    });
});

// =========================================================================
// 7. Direct Aggregate: scoped-subset projection + cross-cohort PyMuPDF & tag batching
// =========================================================================
test('direct-aggregate: scoped-subset (--arxiv-only) projection records outOfScopeRetainedPages and batches PyMuPDF & tag_presentation across cohorts', t => {
    const root = mkTmp(t, 'phase-e-aggregate-');
    const blog = path.join(root, 'blog');
    const DATE = '2026-08-08';

    const pArxiv = {
        pageId: pageKey('content/posts/arxiv-1.md'),
        path: 'content/posts/arxiv-1.md',
        primaryUrl: 'https://example.test/arxiv-1/',
        contentSha256: writeFile(path.join(blog, 'content/posts/arxiv-1.md'), `---\ntitle: arXiv 2608.00001\ndate: ${DATE}\n---\n[arXiv](https://arxiv.org/abs/2608.00001)\n`),
        kind: 'paper',
        scope: { type: 'daily', key: DATE },
        cohortDate: DATE,
        identityHints: { status: 'single', candidates: [{ scheme: 'arxiv', value: '2608.00001', sources: ['body:arxiv-link'] }] }
    };
    const pDailySum = {
        pageId: pageKey(`content/posts/${DATE}.md`),
        path: `content/posts/${DATE}.md`,
        primaryUrl: `https://example.test/${DATE}/`,
        contentSha256: writeFile(path.join(blog, `content/posts/${DATE}.md`), `---\ntitle: Daily\ndate: ${DATE}\n---\nSummary\n`),
        kind: 'daily-summary',
        scope: { type: 'daily', key: DATE },
        cohortDate: DATE,
        identityHints: { status: 'none', candidates: [] }
    };
    const pOutOfScopeConf = {
        pageId: pageKey('content/posts/conference-acl-2026-paper1.md'),
        path: 'content/posts/conference-acl-2026-paper1.md',
        primaryUrl: 'https://example.test/conference-acl-2026-paper1/',
        contentSha256: writeFile(path.join(blog, 'content/posts/conference-acl-2026-paper1.md'), '---\ntitle: ACL\ndate: 2026-07-01\n---\nBody\n'),
        kind: 'paper',
        scope: { type: 'conference', key: 'acl-2026' },
        cohortDate: '2026-07-01',
        identityHints: { status: 'none', candidates: [] }
    };
    const pOutOfScopeConfSum = {
        pageId: pageKey('content/posts/conference-acl-2026.md'),
        path: 'content/posts/conference-acl-2026.md',
        primaryUrl: 'https://example.test/conference-acl-2026/',
        contentSha256: writeFile(path.join(blog, 'content/posts/conference-acl-2026.md'), '---\ntitle: ACL Summary\ndate: 2026-07-01\n---\nSummary\n'),
        kind: 'conference-summary',
        scope: { type: 'conference', key: 'acl-2026' },
        cohortDate: '2026-07-01',
        identityHints: { status: 'none', candidates: [] }
    };
    const pOutOfScopeUnknownIndex = {
        pageId: pageKey('content/posts/portal-overview.md'),
        path: 'content/posts/portal-overview.md',
        primaryUrl: 'https://example.test/portal-overview/',
        contentSha256: writeFile(path.join(blog, 'content/posts/portal-overview.md'), '---\ntitle: Portal\ndate: 2026-07-01\n---\nOverview\n'),
        kind: 'unknown-index',
        scope: { type: 'unknown', key: null },
        cohortDate: '2026-07-01',
        identityHints: { status: 'none', candidates: [] }
    };
    const pOutOfScopeConflict = {
        pageId: pageKey('content/posts/conflict-page.md'),
        path: 'content/posts/conflict-page.md',
        primaryUrl: 'https://example.test/conflict-page/',
        contentSha256: writeFile(path.join(blog, 'content/posts/conflict-page.md'), '---\ntitle: Conflict\ndate: 2026-07-01\n---\nConflict\n'),
        kind: 'unknown',
        scope: { type: 'conflict', key: null },
        cohortDate: '2026-07-01',
        identityHints: { status: 'none', candidates: [] }
    };

    const pages = [pArxiv, pDailySum, pOutOfScopeConf, pOutOfScopeConfSum, pOutOfScopeUnknownIndex, pOutOfScopeConflict];
    const inventory = { counts: {}, ledgerSha256: sha('scoped-inv'), pageSetSha256: planApi.stableHash(pages), pages };
    const arxivOnlyInventory = {
        counts: {},
        ledgerSha256: inventory.ledgerSha256,
        pageSetSha256: inventory.pageSetSha256,
        pages: [pArxiv, pDailySum]
    };
    const catalog = catalogApi.normalizeCatalog({
        ...codec.recordHeader(catalogApi.CONTRACT, 'historical-direct-local-input-catalog'),
        scope: catalogApi.SCOPE,
        scopeBinding: {
            inventoryPath: path.join(root, 'inv.json'),
            inventorySha256: sha('inv-file'),
            inventoryLedgerSha256: inventory.ledgerSha256,
            inventoryPageSetSha256: inventory.pageSetSha256,
            arxivPageCount: 1,
            singleArxivPageCount: 1,
            dailyPrimaryArxivBindingCount: 0,
            dailyIcmlPosterBindingCount: 0,
            dailyIcmlPosterRoutableBindingCount: 0,
            conferencePageCount: 0
        },
        inputs: [],
        summary: {
            arxivPapers: 1, arxivPages: 1, singleArxivPages: 1,
            dailyPrimaryArxivBindings: 0, dailyIcmlPosterBindings: 0, dailyIcmlPosterRoutableBindings: 0,
            conferencePapers: 0, canonicalRecords: 1, sourceRecords: 0, conferenceSourceSets: {}
        },
        dailyPrimaryArxivBindings: [], dailyPrimaryArxivBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterBindings: [], dailyIcmlPosterBindingSetSha256: catalogApi.stableHash([]),
        dailyIcmlPosterRoutableBindings: [], dailyIcmlPosterRoutableBindingSetSha256: catalogApi.stableHash([]),
        icmlPosterAuthoritySha256: null,
        entries: [{ paperId: 'arxiv:2608.00001', sources: [] }]
    });
    const catalogSha = sha(Buffer.from(JSON.stringify(catalog)));
    const conferenceProj = conferencePageMappingsApi.buildConferencePageMappings({
        catalog, catalogFileSha256: catalogSha, inventory: arxivOnlyInventory, blogRoot: blog
    });
    const plan = planApi.buildDirectRewritePlan({
        blogRoot: blog, catalog, catalogFileSha256: catalogSha, inventory: arxivOnlyInventory, conferencePageProjections: conferenceProj
    });

    // Full-scope v1 rejects unknown-index & leaves out-of-scope pages uncovered
    assert.throws(() => directAggregate.buildAggregateProjection({ plan, inventory }), /invalid/);

    // Scoped-subset (--arxiv-only) succeeds, covers in-scope pages, and explicitly records outOfScopeRetainedPages
    const scopedProj = directAggregate.buildAggregateProjection({ plan, inventory, scoped: true, arxivOnly: true });
    assert.equal(scopedProj.contract, directAggregate.SCOPED_PROJECTION_CONTRACT);
    assert.equal(scopedProj.projectionMode, 'scoped-subset');
    assert.equal(scopedProj.pageCoverage.publicationReady, true);
    assert.deepEqual(scopedProj.pageCoverage.uncoveredPageKeys, []);
    assert.equal(scopedProj.pageCoverage.inScopePageCount, 2);
    assert.equal(scopedProj.pageCoverage.outOfScopeRetainedPageCount, 4);
    assert.equal(scopedProj.outOfScopeRetainedPages.length, 4);
    assert.ok(scopedProj.outOfScopeRetainedPages.every(p => p.reason === directAggregate.OUT_OF_SCOPE_RETAINED_REASON));
    const unknownRetained = scopedProj.outOfScopeRetainedPages.find(p => p.pageKey === pOutOfScopeUnknownIndex.pageId);
    assert.deepEqual(unknownRetained.scope, { type: 'unknown', key: null });
    assert.deepEqual(directAggregate.normalizeAggregateProjection(scopedProj, plan), scopedProj);

    // Negative: daily/conference scope with null key MUST still fail closed in scoped mode
    const badDailyNullKey = structuredClone(scopedProj);
    const confRetained = badDailyNullKey.outOfScopeRetainedPages.find(p => p.pageKey === pOutOfScopeConf.pageId);
    confRetained.scope.key = null;
    badDailyNullKey.outOfScopeRetainedPageSetSha256 = directAggregate.stableHash(badDailyNullKey.outOfScopeRetainedPages);
    const bnBody = { ...badDailyNullKey }; delete bnBody.projectionSha256;
    badDailyNullKey.projectionSha256 = directAggregate.stableHash(bnBody);
    assert.throws(() => directAggregate.normalizeAggregateProjection(badDailyNullKey, plan), /out-of-scope retain-unchanged disposition is invalid/);

    // Review blocking #2 CLI: historical-direct-aggregate.js accepts --scoped and --arxiv-only and forwards them
    const cliParsed = directAggregateCli.parseArgs([
        'projection', '--dry-run', '--scoped', '--arxiv-only',
        '--plan-file', '/tmp/plan.json',
        '--inventory-file', '/tmp/inv.json',
        '--output-name', 'scoped-proj.json'
    ]);
    assert.equal(cliParsed.scoped, true);
    assert.equal(cliParsed.arxivOnly, true);
    assert.throws(() => directAggregateCli.parseArgs([
        'projection', '--dry-run', '--scoped', '--scoped',
        '--plan-file', '/tmp/plan.json', '--inventory-file', '/tmp/inv.json', '--output-name', 'x.json'
    ]), /Use /);
    const cliPlanFile = path.join(root, 'cli-plan.json');
    const cliInvFile = path.join(root, 'cli-inv.json');
    writeFile(cliPlanFile, `${JSON.stringify(plan, null, 2)}\n`);
    writeFile(cliInvFile, `${JSON.stringify(inventory, null, 2)}\n`);
    let capturedCall = null;
    const cliOut = directAggregateCli.main([
        'projection', '--dry-run', '--scoped', '--arxiv-only',
        '--plan-file', cliPlanFile,
        '--inventory-file', cliInvFile,
        '--output-name', 'scoped-cli.json'
    ], {
        api: {
            buildAggregateProjection: args => {
                capturedCall = args;
                return directAggregate.buildAggregateProjection(args);
            }
        }
    });
    assert.equal(capturedCall.scoped, true);
    assert.equal(capturedCall.arxivOnly, true);
    assert.equal(cliOut.projection.contract, directAggregate.SCOPED_PROJECTION_CONTRACT);

    // Negative: overlapping in-scope page smuggled into outOfScopeRetainedPages fails closed
    const badOverlap = structuredClone(scopedProj);
    badOverlap.outOfScopeRetainedPages.push({
        pageKey: pArxiv.pageId,
        path: pArxiv.path,
        primaryUrl: pArxiv.primaryUrl,
        previousContentSha256: pArxiv.contentSha256,
        kind: 'paper',
        scope: pArxiv.scope,
        publicationDisposition: 'retain-unchanged',
        reason: directAggregate.OUT_OF_SCOPE_RETAINED_REASON
    });
    badOverlap.outOfScopeRetainedPages.sort((a, b) => a.pageKey.localeCompare(b.pageKey));
    badOverlap.outOfScopeRetainedPageSetSha256 = directAggregate.stableHash(badOverlap.outOfScopeRetainedPages);
    const bBody = { ...badOverlap }; delete bBody.projectionSha256;
    badOverlap.projectionSha256 = directAggregate.stableHash(bBody);
    assert.throws(() => directAggregate.normalizeAggregateProjection(badOverlap, plan), /overlap/);

    // P1: batchTagPresentationsForMembers batches unique tag sets into 1 single call
    const tagBatchCalls = [];
    const batchedMap = directAggregate.batchTagPresentationsForMembers([
        { canonical: { labels: ['Transformer', '低资源', '语音识别'] } },
        { canonical: { labels: ['Transformer', '低资源', '语音识别'] } },
        { canonical: { labels: ['Transformer', '鲁棒性', '音乐源分离'] } }
    ], payload => {
        tagBatchCalls.push(payload.tagPresentationBatch.records.length);
        return { tagPresentations: payload.tagPresentationBatch.records.map((_, i) => `**研究分类** batch-${i}`) };
    });
    assert.deepEqual(tagBatchCalls, [2], 'identical label sets across cohorts must be deduplicated into ONE batched call');
    assert.equal(batchedMap.get('Transformer\0低资源\0语音识别'), '**研究分类** batch-0');
    assert.equal(batchedMap.get('Transformer\0鲁棒性\0音乐源分离'), '**研究分类** batch-1');

    // P1: PyMuPDF memoization in replayHistoricalReaderPdfSourceForStaging keyed by (pdfPath, pdfSha256)
    const pdfPath = path.join(root, 'paper.pdf');
    const pdfBytes = minimalPdf('memo-test');
    const pdfSha = writeFile(pdfPath, pdfBytes);
    const metaPath = path.join(root, 'meta.json');
    const metaSha = writeFile(metaPath, JSON.stringify({ papers: [{ arnumber: '100', title: 'Memo Title' }] }));
    const acq = {
        receipt: null,
        sourceKind: 'retained-local-no-network-receipt',
        versionRelation: null,
        sourceTitle: null,
        sourceAuthors: null,
        sourceDoi: null,
        provenanceStatement: 'PDF bytes predate the network receipt system and are retained local crawler input.',
        openreviewResponseBytes: null
    };
    const cid = 'conference:icassp:2026:icassp-arnumber:100';
    const metaBindSha = confLocal.stableHash({ paperId: cid, sourceSet: 'retained', metadataSnapshotSha256: metaSha, recordIndex: 0, posterBinding: null });
    const pdfBindSha = confLocal.stableHash({ paperId: cid, sourceSet: 'retained', availability: 'available', absolutePath: pdfPath, bytes: pdfBytes.length, sha256: pdfSha, acquisition: acq, metadataIdentityBindingSha256: metaBindSha });
    const srcBindSha = confLocal.stableHash({ paperId: cid, provenance: 'retained', sourceSet: 'retained', metadataIdentityBindingSha256: metaBindSha, pdfIdentityBindingSha256: pdfBindSha });
    const writerInput = {
        sourceSet: 'retained',
        provenance: 'retained',
        metadata: { absolutePath: metaPath, sha256: metaSha, recordIndex: 0, metadataIdentityBindingSha256: metaBindSha, posterBinding: null },
        pdf: { availability: 'available', absolutePath: pdfPath, bytes: pdfBytes.length, sha256: pdfSha, acquisition: acq, pdfIdentityBindingSha256: pdfBindSha },
        sourceBindingSha256: srcBindSha
    };
    const confItem = {
        paperId: cid,
        runId: '33333333-3333-4333-8333-333333333333',
        route: { kind: 'conference-local-pdf', writerInputs: [writerInput] }
    };
    const fakePlan = { planSha256: sha('fake-plan'), queue: [confItem] };
    let pymupdfCalls = 0;
    const visualAudit = { pages: [{ page: 1 }], figureCandidates: [], tableCandidates: [], formulaCandidates: [], embeddedImages: [] };
    const mockLayout = t.mock.method(pdfLayout, 'extractPdfLayoutFromPathSync', () => {
        pymupdfCalls += 1;
        return {
            pdfSha256: pdfSha,
            text: 'Conference PDF memoized full text '.repeat(20),
            visualAudit
        };
    });
    t.after(() => mockLayout.mock.restore());
    const layoutCache = new Map();
    const firstText = 'Conference PDF memoized full text '.repeat(20).trim();
    const structured = { version: 1, source: 'direct_conference_pdf_text', tables: [], formulas: [], figures: [], flattenedTextSha256: sha(firstText) };
    structured.payloadSha256 = sha(JSON.stringify(structured));
    const expectedDetails = {
        paperId: cid,
        source: 'conference_pdf_text',
        sourceId: cid,
        text: firstText,
        imageInfos: [],
        structuredArtifacts: structured,
        pdfVisualAudit: visualAudit,
        htmlAvailability: 'not_applicable',
        htmlAttempts: 0,
        warnings: []
    };
    const expectedDesc = {
        kind: 'conference-local-pdf',
        paperId: cid,
        sourceId: expectedDetails.sourceId,
        pdfSha256: pdfSha,
        textSha256: sha(firstText),
        structuredArtifactsSha256: structured.payloadSha256,
        sourceSnapshotSha256: runner.stableHash({
            paperId: expectedDetails.paperId,
            source: expectedDetails.source,
            sourceId: expectedDetails.sourceId,
            textSha256: sha(firstText),
            structuredArtifacts: expectedDetails.structuredArtifacts,
            pdfVisualAudit: expectedDetails.pdfVisualAudit
        })
    };
    const r1 = runner.replayHistoricalReaderPdfSourceForStaging({
        plan: fakePlan, item: confItem, sourceDescriptor: expectedDesc, executionRoot: root, freshArxivSourceRoot: root, pdfLayoutCache: layoutCache
    });
    const r2 = runner.replayHistoricalReaderPdfSourceForStaging({
        plan: fakePlan, item: confItem, sourceDescriptor: expectedDesc, executionRoot: root, freshArxivSourceRoot: root, pdfLayoutCache: layoutCache
    });
    assert.equal(r1.sourceDetails.text, r2.sourceDetails.text);
    assert.equal(pymupdfCalls, 1, 'PyMuPDF must execute ONCE for identical (pdfPath, pdfSha256) across cohorts');

    // Negative: modifying PDF bytes on disk MUST fail closed even with a warm pdfLayoutCache
    fs.writeFileSync(pdfPath, minimalPdf('mutated-bytes'), { mode: 0o600 });
    assert.throws(() => runner.replayHistoricalReaderPdfSourceForStaging({
        plan: fakePlan, item: confItem, sourceDescriptor: expectedDesc, executionRoot: root, freshArxivSourceRoot: root, pdfLayoutCache: layoutCache
    }), /PDF|changed|drifted|一致/i);
});

// =========================================================================
// 8. Workspace role: single cross-role warning across nested child processes
// =========================================================================
test('workspace-role: prints cross-role warning once across nested child processes via PD_WORKSPACE_ROLE_WARNED=1 while keeping security checks', t => {
    const ws = mkTmp(t, 'phase-e-ws-role-');
    workspaceRole.writeWorkspaceRole('daily', { root: ws });

    // Nested execution: parent calls requireWorkspaceRole('history', ws) -> sets PD_WORKSPACE_ROLE_WARNED=1 -> child calls requireWorkspaceRole('history', ws)
    const env = { ...process.env, PD_WORKSPACE_ALLOW_CROSS_ROLE: '1' };
    delete env.CODEX_SANDBOX;
    delete env[workspaceRole.CROSS_ROLE_WARNED_ENV];
    const script = [
        "const wr = require('./scripts/workspace-role.js');",
        "const { execFileSync } = require('node:child_process');",
        `const ws = ${JSON.stringify(ws)};`,
        "wr.requireWorkspaceRole('history', ws);",
        "wr.requireWorkspaceRole('history', ws);",
        "execFileSync(process.execPath, ['-e', `require('./scripts/workspace-role.js').requireWorkspaceRole('history', ${JSON.stringify(ws)})`], { stdio: 'inherit', env: process.env });"
    ].join('\n');
    const { spawnSync } = require('node:child_process');
    const res = spawnSync(process.execPath, ['-e', script], {
        cwd: path.resolve(__dirname, '..'),
        env,
        encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr);
    const stderr = res.stderr;
    const matches = stderr.match(/\[workspace-role\] 跨角色放行/g) || [];
    assert.equal(matches.length, 1, `Expected exactly 1 cross-role warning across parent+child, got ${matches.length}:\n${stderr}`);

    // Negative: reverse direction (history -> daily) STILL fails closed even when PD_WORKSPACE_ROLE_WARNED=1
    workspaceRole.writeWorkspaceRole('history', { root: ws, force: true });
    const prevAllow = process.env.PD_WORKSPACE_ALLOW_CROSS_ROLE;
    const prevWarned = process.env[workspaceRole.CROSS_ROLE_WARNED_ENV];
    process.env.PD_WORKSPACE_ALLOW_CROSS_ROLE = '1';
    process.env[workspaceRole.CROSS_ROLE_WARNED_ENV] = '1';
    try {
        assert.throws(
            () => workspaceRole.requireWorkspaceRole('daily', ws),
            /只允许 role=daily/
        );
    } finally {
        if (prevAllow === undefined) delete process.env.PD_WORKSPACE_ALLOW_CROSS_ROLE;
        else process.env.PD_WORKSPACE_ALLOW_CROSS_ROLE = prevAllow;
        if (prevWarned === undefined) delete process.env[workspaceRole.CROSS_ROLE_WARNED_ENV];
        else process.env[workspaceRole.CROSS_ROLE_WARNED_ENV] = prevWarned;
    }
});
