'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.PD_FILTER_MAX_TOKENS = '1000';

const Config = require('../scripts/config.js');
Config.FILTER_CONFIG.maxTokens = 1000;
Config.FILTER_CONFIG.conferenceMaxTokens = 1000;

const processApi = require('../scripts/lib/conference-process.js');
const receiptApi = require('../scripts/lib/conference-extraction-receipt.js');
const discoveryApi = require('../scripts/lib/conference-discovery.js');
const evidenceApi = require('../scripts/lib/conference-filter-evidence.js');
const filterApi = require('../scripts/lib/conference-filter.js');
const ledgerApi = require('../scripts/lib/conference-source-ledger.js');
const maintenanceApi = require('../scripts/lib/conference-reader-review-maintenance.js');
const paperIdentity = require('../scripts/lib/paper-identity.js');
const codec = require('../scripts/lib/protocol-codec.js');
const utils = require('../scripts/utils.js');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function buildRealisticPdf(title, tag = 'p1') {
    const lines = [
        title,
        'Abstract',
        `We present a lightweight neural audio codec and speech enhancement architecture (${tag})`,
        'evaluated on LibriSpeech and VoiceBank-DEMAND benchmarks with strong perceptual quality.',
        '1 Introduction',
        ...Array.from({ length: 120 }, (_, i) => `Body paragraph ${String(i).padStart(3, '0')} (${tag}) discusses acoustic modeling and neural audio coding ${'x'.repeat(30)}`)
    ];
    const commands = lines.map(line => `(${line.replace(/([\\()])/g, '\\$1')}) Tj T*`).join(' ');
    const stream = Buffer.from(`BT /F1 8 Tf 30 770 Td 6 TL ${commands} ET`, 'ascii');
    const objects = new Map([
        [1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii')],
        [2, Buffer.from('<< /Type /Pages /Kids [4 0 R] /Count 1 >>', 'ascii')],
        [3, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'ascii')],
        [4, Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>', 'ascii')],
        [5, Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, 'ascii'), stream, Buffer.from('\nendstream', 'ascii')])]
    ]);
    const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'binary')];
    const offsets = [0];
    let length = chunks[0].length;
    for (const [id, body] of objects) {
        offsets[id] = length;
        const obj = Buffer.concat([Buffer.from(`${id} 0 obj\n`, 'ascii'), body, Buffer.from('\nendobj\n', 'ascii')]);
        chunks.push(obj);
        length += obj.length;
    }
    const xref = length;
    const trailer = ['xref', `0 ${objects.size + 1}`, '0000000000 65535 f ',
        ...offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n `),
        'trailer', `<< /Size ${objects.size + 1} /Root 1 0 R >>`, 'startxref', String(xref), '%%EOF', ''].join('\n');
    chunks.push(Buffer.from(trailer, 'ascii'));
    return Buffer.concat(chunks);
}

function makeEvidenceWorkspace(t, paperCount = 4) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phase-c2-evidence-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const catalogs = path.join(root, 'catalogs');
    const reports = path.join(root, 'reports');
    const runs = path.join(root, 'runs');
    for (const dir of [source, catalogs, reports]) fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(path.join(source, 'pdfs'), { mode: 0o700 });

    const papers = [];
    for (let i = 1; i <= paperCount; i += 1) {
        const pdfBytes = buildRealisticPdf(`Neural Audio Codec Study ${i}`, `p${i}`);
        const pdfFile = `pdfs/paper-${i}.pdf`;
        fs.writeFileSync(path.join(source, pdfFile), pdfBytes, { mode: 0o600 });
        papers.push({
            id: `paper-${i}`,
            title: `Neural Audio Codec Study ${i}`,
            authors: [`Author ${i}`],
            abstract: '',
            pdfFile,
            recordUrl: `https://example.org/paper/${i}`,
            pdfUrl: `https://example.org/paper/${i}.pdf`,
            doi: null,
            track: null
        });
    }
    const metadataFile = path.join(source, 'metadata.json');
    fs.writeFileSync(metadataFile, `${JSON.stringify({
        conference: { id: 'fixture-2026', year: 2026 },
        papers
    })}\n`, { mode: 0o600 });

    const found = discoveryApi.discoverConference({
        adapter: 'official-proceedings',
        conferenceId: 'fixture-2026',
        year: 2026,
        metadataFile,
        pdfRoot: source
    });
    const catalogFile = path.join(catalogs, 'fixture.json');
    const reportFile = path.join(reports, 'fixture-report.json');
    fs.writeFileSync(catalogFile, discoveryApi.canonicalBytes(found.manifest), { mode: 0o600 });
    fs.writeFileSync(reportFile, discoveryApi.canonicalBytes(found.report), { mode: 0o600 });
    return {
        root,
        runs,
        handle: discoveryApi.loadDiscoveryHandle(catalogFile, reportFile)
    };
}

// =========================================================================
// 1. Extraction Receipt Enhanced Dependency Parity
// =========================================================================
test('EXTRACTOR_ENHANCED_DEPENDENCY_FILES 在 JS 与 Python 间对称包含 figure_crop_quality_gate.py', () => {
    assert.ok(receiptApi.EXTRACTOR_ENHANCED_DEPENDENCY_FILES.includes('figure_crop_quality_gate.py'));
    assert.equal(receiptApi.EXTRACTOR_ENHANCED_DEPENDENCY_FILES.length, 5);
    assert.match(receiptApi.EXTRACTOR_ENHANCED_DEPENDENCY_SHA256S['figure_crop_quality_gate.py'], /^[a-f0-9]{64}$/);
});

// =========================================================================
// 2. conference-process.js: Parallel sealSourcesParallel & concurrency bounds
// =========================================================================
test('conference-process resolveExtractConcurrency 默认 4 并严格校验 1..8 边界', () => {
    assert.equal(processApi.DEFAULT_EXTRACT_CONCURRENCY, 4);
    assert.equal(processApi.MAX_EXTRACT_CONCURRENCY, 8);
    assert.equal(processApi.resolveExtractConcurrency(undefined, {}), 4);
    assert.equal(processApi.resolveExtractConcurrency(undefined, { PD_CONFERENCE_EXTRACT_CONCURRENCY: '6' }), 6);
    assert.equal(processApi.resolveExtractConcurrency(2, { PD_CONFERENCE_EXTRACT_CONCURRENCY: '8' }), 2);
    assert.throws(() => processApi.resolveExtractConcurrency(0, {}), /1\.\.8/);
    assert.throws(() => processApi.resolveExtractConcurrency(9, {}), /1\.\.8/);
    assert.throws(() => processApi.resolveExtractConcurrency(undefined, { PD_CONFERENCE_EXTRACT_CONCURRENCY: '0' }), /1\.\.8/);
    assert.throws(() => processApi.resolveExtractConcurrency(undefined, { PD_CONFERENCE_EXTRACT_CONCURRENCY: '9' }), /1\.\.8/);
    assert.throws(() => processApi.resolveExtractConcurrency(undefined, { PD_CONFERENCE_EXTRACT_CONCURRENCY: 'abc' }), /整数/);
});

test('conference-process sealSourcesParallel 按有界并发执行、保持成员确定性顺序并隔离单篇异常', async () => {
    const members = Array.from({ length: 6 }, (_, i) => ({
        paperId: `conference:icassp:2026:icassp-arnumber:${100 + i}`,
        sourceIdentity: `icassp-arnumber:${100 + i}`
    }));
    const delays = [60, 15, 50, 10, 45, 5];
    let active = 0;
    let peak = 0;

    const results = await processApi.sealSourcesParallel(
        { members },
        {
            sealOneSource: async (_ctx, member) => {
                const idx = members.indexOf(member);
                active += 1;
                peak = Math.max(peak, active);
                await new Promise(resolve => setTimeout(resolve, delays[idx]));
                active -= 1;
                return {
                    paperId: member.paperId,
                    sourceIdentity: member.sourceIdentity,
                    receiptName: `r-${idx}.json`,
                    proof: { receiptSha256: sha256(member.paperId) }
                };
            }
        },
        '2026-12-09T00:00:00.000Z',
        { concurrency: 4 }
    );

    assert.equal(peak, 4, `expected bounded peak concurrency of 4, got ${peak}`);
    assert.deepEqual(results.map(r => r.paperId), members.map(m => m.paperId), 'must preserve exact member order despite out-of-order completion');

    // Error propagation stops further dispatch and throws cleanly
    let startedAfterFailure = 0;
    await assert.rejects(
        () => processApi.sealSourcesParallel(
            { members },
            {
                sealOneSource: async (_ctx, member) => {
                    const idx = members.indexOf(member);
                    await new Promise(resolve => setTimeout(resolve, idx === 1 ? 5 : 30));
                    if (idx === 1) throw new Error('synthetic extract failure on paper 1');
                    if (idx >= 4) startedAfterFailure += 1;
                    return { paperId: member.paperId, sourceIdentity: member.sourceIdentity, receiptName: `r-${idx}.json`, proof: {} };
                }
            },
            '2026-12-09T00:00:00.000Z',
            { concurrency: 2 }
        ),
        /synthetic extract failure on paper 1/
    );
    assert.equal(startedAfterFailure, 0, 'workers must not dispatch new items after a member error');
});

// =========================================================================
// 3. conference-filter-evidence.js: Persistent & Batched Python Worker Pool
// =========================================================================
test('conference-filter-evidence 持久化 Python worker pool 复用进程且保持 text-only/full 精确校验与错误隔离', async t => {
    const site = makeEvidenceWorkspace(t, 4);
    const runId = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

    // Concurrent prepareEvidenceConcurrent (4 papers, concurrency=2 -> persistent Python pool!)
    const res = await evidenceApi.prepareEvidenceConcurrent({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        apply: true,
        all: true,
        expectedTotal: 4,
        concurrency: 2,
        evidenceMode: 'text-only'
    });
    assert.equal(res.status, 'complete');
    assert.equal(res.counts.ready, 4);
    assert.equal(res.processed, 4);

    // Deep inspect verifies all 4 items replay cleanly
    const inspected = evidenceApi.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    });
    assert.equal(inspected.status, 'complete');
    assert.equal(inspected.verified, 4);

    // Direct worker pool test: 4 verify jobs across pool size=2 spawns <= 2 workers total,
    // and an error on a bad itemRoot does NOT poison subsequent valid jobs on the same worker!
    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json'), 'utf8'));
    const itemRoots = state.members.map(m => path.join(site.runs, runId, 'items', m.itemName));
    const pool = evidenceApi.createEvidencePythonWorkerPool({ size: 2 });
    t.after(() => pool.close());

    // Trigger an isolated error on a non-existent directory
    await assert.rejects(
        () => pool.runJob({ itemRoot: path.join(site.root, 'does-not-exist'), mode: 'verify', evidenceMode: 'text-only' }),
        /pinned worker extractor failed/
    );
    // All 4 valid jobs still succeed on the SAME persistent workers!
    const verified = await Promise.all(itemRoots.map(r => pool.verifyItem(r)));
    assert.equal(verified.length, 4);
    assert.ok(verified.every(v => v.status === 'ready'));
    const stats = pool.stats();
    assert.ok(stats.spawns <= 2, `persistent pool should spawn <= 2 workers for 5 jobs, spawned ${stats.spawns}`);
    assert.equal(stats.jobsCompleted, 4);
    assert.equal(stats.jobsFailed, 1);

    // Synchronous prepareEvidence with 3 papers uses single batched Python call and passes deep inspect
    const syncSite = makeEvidenceWorkspace(t, 3);
    const syncRunId = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    const syncRes = evidenceApi.prepareEvidence({
        evidenceRunsRoot: syncSite.runs,
        runId: syncRunId,
        discoveryHandle: syncSite.handle,
        apply: true,
        all: true,
        expectedTotal: 3,
        evidenceMode: 'full'
    });
    assert.equal(syncRes.status, 'complete');
    assert.equal(syncRes.counts.ready, 3);
    const syncInspected = evidenceApi.inspectEvidence({
        evidenceRunsRoot: syncSite.runs,
        runId: syncRunId,
        discoveryHandle: syncSite.handle,
        deep: true
    });
    assert.equal(syncInspected.verified, 3);
});

test('conference-filter-evidence 持久化 worker 支持单任务超时终止并释放资源', async t => {
    const fakeSpawn = () => {
        const EventEmitter = require('node:events');
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stderr = new EventEmitter();
        child.stderr.setEncoding = () => {};
        child.stdin = { write: () => {}, end: () => {}, destroy: () => {} };
        child.killed = false;
        child.kill = () => {
            child.killed = true;
            setImmediate(() => child.emit('close', null, 'SIGKILL'));
        };
        return child;
    };
    const pool = evidenceApi.createEvidencePythonWorkerPool({ size: 1, timeoutMs: 40, spawnFn: fakeSpawn });
    t.after(() => pool.close());
    await assert.rejects(
        () => pool.runJob({ itemRoot: '/tmp/never-responds', mode: 'verify', evidenceMode: 'text-only' }),
        err => err.code === 'CONFERENCE_FILTER_EVIDENCE_TIMEOUT'
    );
});

test('conference-filter-evidence worker 遇到非法 NDJSON、ID 错配或 stdin EPIPE 崩溃时不死锁 waitQueue 且不抛出未捕获错误', async t => {
    const EventEmitter = require('node:events');

    function makeMockChild(onWrite) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stderr = new EventEmitter();
        child.stderr.setEncoding = () => {};
        child.stdin = new EventEmitter();
        child.stdin.write = line => onWrite(child, JSON.parse(line.trim()));
        child.stdin.end = () => setImmediate(() => child.emit('close', 0, null));
        child.stdin.destroy = () => {};
        child.kill = () => setImmediate(() => child.emit('close', null, 'SIGKILL'));
        return child;
    }

    // (a) Invalid NDJSON on job 1 must reject job 1 AND drain queued job 2 on respawned worker
    let spawnCountA = 0;
    const poolA = evidenceApi.createEvidencePythonWorkerPool({
        size: 1,
        timeoutMs: 2000,
        spawnFn: () => {
            spawnCountA += 1;
            const gen = spawnCountA;
            return makeMockChild((child, req) => {
                setImmediate(() => {
                    if (gen === 1) {
                        child.stdout.emit('data', '<<<not-valid-json>>>\n');
                    } else {
                        child.stdout.emit('data', `${JSON.stringify({ id: req.id, ok: true, result: { gen, itemRoot: req.itemRoot } })}\n`);
                    }
                });
            });
        }
    });
    t.after(() => poolA.close());
    const [resA1, resA2] = await Promise.allSettled([
        poolA.runJob({ itemRoot: '/tmp/job-1', mode: 'verify', evidenceMode: 'text-only' }),
        poolA.runJob({ itemRoot: '/tmp/job-2', mode: 'verify', evidenceMode: 'text-only' })
    ]);
    assert.equal(resA1.status, 'rejected');
    assert.match(resA1.reason.message, /invalid NDJSON/);
    assert.equal(resA2.status, 'fulfilled');
    assert.deepEqual(resA2.value, { gen: 2, itemRoot: '/tmp/job-2' });
    assert.equal(spawnCountA, 2);

    // (b) Response ID mismatch on job 1 must reject job 1 AND drain queued job 2 on respawned worker
    let spawnCountB = 0;
    const poolB = evidenceApi.createEvidencePythonWorkerPool({
        size: 1,
        timeoutMs: 2000,
        spawnFn: () => {
            spawnCountB += 1;
            const gen = spawnCountB;
            return makeMockChild((child, req) => {
                setImmediate(() => {
                    if (gen === 1) {
                        child.stdout.emit('data', `${JSON.stringify({ id: req.id + 999, ok: true, result: {} })}\n`);
                    } else {
                        child.stdout.emit('data', `${JSON.stringify({ id: req.id, ok: true, result: { recoveredAfterMismatch: true } })}\n`);
                    }
                });
            });
        }
    });
    t.after(() => poolB.close());
    const [resB1, resB2] = await Promise.allSettled([
        poolB.runJob({ itemRoot: '/tmp/mismatch-1', mode: 'verify', evidenceMode: 'text-only' }),
        poolB.runJob({ itemRoot: '/tmp/mismatch-2', mode: 'verify', evidenceMode: 'text-only' })
    ]);
    assert.equal(resB1.status, 'rejected');
    assert.match(resB1.reason.message, /response ID mismatch/);
    assert.equal(resB2.status, 'fulfilled');
    assert.deepEqual(resB2.value, { recoveredAfterMismatch: true });
    assert.equal(spawnCountB, 2);

    // (c) Sudden worker death emitting async EPIPE on child.stdin during write must NOT crash process,
    // must reject ONLY the active job, and must drain queued jobs cleanly on respawned worker
    let spawnCountC = 0;
    const poolC = evidenceApi.createEvidencePythonWorkerPool({
        size: 1,
        timeoutMs: 2000,
        spawnFn: () => {
            spawnCountC += 1;
            const gen = spawnCountC;
            return makeMockChild((child, req) => {
                if (gen === 1) {
                    process.nextTick(() => {
                        child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
                    });
                } else {
                    setImmediate(() => {
                        child.stdout.emit('data', `${JSON.stringify({ id: req.id, ok: true, result: { recoveredAfterEpipe: req.itemRoot } })}\n`);
                    });
                }
            });
        }
    });
    t.after(() => poolC.close());
    const [resC1, resC2] = await Promise.allSettled([
        poolC.runJob({ itemRoot: '/tmp/epipe-1', mode: 'verify', evidenceMode: 'text-only' }),
        poolC.runJob({ itemRoot: '/tmp/epipe-2', mode: 'verify', evidenceMode: 'text-only' })
    ]);
    assert.equal(resC1.status, 'rejected');
    assert.match(resC1.reason.message, /EPIPE/);
    assert.equal(resC2.status, 'fulfilled');
    assert.deepEqual(resC2.value, { recoveredAfterEpipe: '/tmp/epipe-2' });
    assert.equal(spawnCountC, 2);
});

// =========================================================================
// 4. conference-filter.js: Concurrent LLM Workers + Serialized State Commits
// =========================================================================
async function makeFilterFixture(t, paperCount, handler) {
    const calls = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            calls.push(body);
            try {
                const reply = await handler(body, calls.length);
                res.writeHead(reply.statusCode || 200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(reply.body));
            } finally {
                inFlight -= 1;
            }
        });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
    const model = 'fixture-filter-model';

    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'phase-c2-filter-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dirs = Object.fromEntries(['catalogs', 'reports', 'evidence', 'specs', 'filters']
        .map(name => [name, path.join(root, name)]));
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { mode: 0o700 });

    const metadata = Array.from({ length: paperCount }, (_, i) => ({
        arnumber: String(100 + i),
        title: `Speech enhancement and audio modeling paper ${i + 1}`
    }));
    const metadataBytes = Buffer.from(JSON.stringify(metadata));
    const metadataFile = path.join(root, 'metadata.json');
    fs.writeFileSync(metadataFile, metadataBytes, { mode: 0o600 });

    const pdfCatalog = metadata.map(rec => {
        const filename = `${rec.title}.pdf`;
        const bytes = Buffer.from(`%PDF-1.4\n${rec.arnumber}\n`);
        fs.writeFileSync(path.join(root, filename), bytes, { mode: 0o600 });
        return { path: filename, sha256: sha256(bytes), size: bytes.length };
    }).sort((a, b) => a.path.localeCompare(b.path));
    const pdfByTitle = new Map(pdfCatalog.map(item => [path.basename(item.path, '.pdf'), item]));

    const manifest = {
        ...codec.recordHeader(discoveryApi.CONTRACT, 'conference-discovery'),
        adapter: 'icassp',
        conference: { id: 'icassp-2026', year: 2026 },
        metadataSnapshot: { file: metadataFile, sha256: sha256(metadataBytes), size: metadataBytes.length },
        pdfRoot: root,
        pdfCatalogSha256: ledgerApi.stableHash(pdfCatalog),
        pdfCatalog,
        members: metadata.map((rec, metadataIndex) => ({
            identity: { type: 'icassp-arnumber', value: rec.arnumber },
            metadataIndex,
            title: rec.title,
            numericAlias: null,
            match: { kind: 'exact', candidates: [pdfByTitle.get(rec.title)] }
        })),
        memberSetSha256: ''
    };
    manifest.memberSetSha256 = ledgerApi.memberSetSha256(manifest.members);
    const report = discoveryApi.buildReport(manifest);
    fs.writeFileSync(path.join(dirs.catalogs, 'catalog.json'), discoveryApi.canonicalBytes(manifest), { mode: 0o600 });
    fs.writeFileSync(path.join(dirs.reports, 'report.json'), discoveryApi.canonicalBytes(report), { mode: 0o600 });
    const discoveryHandle = discoveryApi.loadDiscoveryHandle(
        path.join(dirs.catalogs, 'catalog.json'),
        path.join(dirs.reports, 'report.json')
    );

    const evidenceRunId = '55555555-5555-4555-8555-555555555555';
    evidenceApi.prepareEvidence({
        evidenceRunsRoot: dirs.evidence,
        runId: evidenceRunId,
        discoveryHandle,
        apply: true,
        limit: metadata.length,
        extract: (itemRoot, { request }) => {
            const text = Buffer.from('Abstract\nThis audio speech enhancement paper provides reproducible experimental evidence for filtering benchmarks.\nIntroduction\nBody.');
            const artifacts = Buffer.from(`${JSON.stringify({ pages: [{ page: 1, textStart: 0, textEnd: text.length }] }, null, 2)}\n`);
            const receipt = Buffer.from('{"fixture":true}\n');
            fs.writeFileSync(path.join(itemRoot, 'text.txt'), text);
            fs.writeFileSync(path.join(itemRoot, 'artifacts.json'), artifacts);
            fs.writeFileSync(path.join(itemRoot, 'extraction-receipt.json'), receipt);
            return {
                paperId: request.paperId,
                sourceIdentity: request.sourceIdentity,
                pdf: { sha256: request.source.pdf.sha256 },
                text: { file: 'text.txt', sha256: sha256(text) },
                artifacts: { file: 'artifacts.json', sha256: sha256(artifacts) },
                receipt: { file: 'extraction-receipt.json', fileSha256: sha256(receipt), receiptSha256: 'a'.repeat(64) },
                verification: { verificationSha256: 'b'.repeat(64) }
            };
        }
    });
    const evidenceHandle = evidenceApi.loadEvidenceHandle({ evidenceRunsRoot: dirs.evidence, runId: evidenceRunId, discoveryHandle });
    const tagCatalogPath = path.join(root, 'tag-catalog.json');
    fs.writeFileSync(tagCatalogPath, '{"version":"fixture"}\n', { mode: 0o600 });
    const spec = filterApi.buildProductionSpec({
        endpoint,
        model,
        tagCatalogSha256: sha256(fs.readFileSync(tagCatalogPath)),
        discoveryHandle,
        evidenceHandle
    });
    const filterId = '11111111-1111-4111-8111-111111111111';
    filterApi.prepareFilter({
        filterRoot: dirs.filters,
        discoveryHandle,
        evidenceHandle,
        spec,
        filterId,
        now: '2026-12-09T00:00:00.000Z'
    });

    const apiType = utils.detectApiType(endpoint, model);
    const llm = {
        endpoint,
        model,
        apiType,
        apiUrl: utils.buildApiUrl(apiType, endpoint),
        apiKeys: ['fixture-key'],
        headers: utils.buildHeaders(apiType, 'fixture-key', ''),
        accountPoolStateFile: path.join(root, 'account-pool.json'),
        timeoutMs: 15000,
        maxTokens: 1000,
        maxResponseBytes: 1024 * 1024,
        temperature: 0
    };

    return {
        dirs,
        filterId,
        spec,
        discoveryHandle,
        evidenceHandle,
        llm,
        calls,
        getPeakInFlight: () => peakInFlight
    };
}

test('conference-filter resolveFilterConcurrency 默认 4 且校验 1..8 边界', () => {
    assert.equal(filterApi.DEFAULT_FILTER_CONCURRENCY, 4);
    assert.equal(filterApi.MAX_FILTER_CONCURRENCY, 8);
    assert.equal(filterApi.resolveFilterConcurrency(undefined, {}), 4);
    assert.equal(filterApi.resolveFilterConcurrency(undefined, { PD_CONFERENCE_FILTER_CONCURRENCY: '6' }), 6);
    assert.equal(filterApi.resolveFilterConcurrency(3, { PD_CONFERENCE_FILTER_CONCURRENCY: '8' }), 3);
    assert.throws(() => filterApi.resolveFilterConcurrency(0, {}), /1\.\.8/);
    assert.throws(() => filterApi.resolveFilterConcurrency(9, {}), /1\.\.8/);
    assert.throws(() => filterApi.resolveFilterConcurrency(undefined, { PD_CONFERENCE_FILTER_CONCURRENCY: 'bad' }), /整数/);
});

test('conference-filter 并发 LLM worker 真正重叠执行并严格串行提交状态哈希链，完整重放零竞争', async t => {
    const f = await makeFilterFixture(t, 6, async (_body, callNum) => {
        // Variable latency forces out-of-order LLM completion while commits stay strictly serialized!
        const delayMs = callNum === 1 ? 5 : (70 - (callNum % 4) * 15);
        await new Promise(resolve => setTimeout(resolve, delayMs));
        return {
            statusCode: 200,
            body: {
                choices: [{ message: { content: JSON.stringify({ decision: callNum % 2 === 0 ? 'excluded' : 'included', reason: `Decision ${callNum}.` }) }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
            }
        };
    });

    const result = await filterApi.advanceProductionLlmDecisions({
        filterRoot: f.dirs.filters,
        filterId: f.filterId,
        discoveryHandle: f.discoveryHandle,
        evidenceHandle: f.evidenceHandle,
        spec: f.spec,
        owner: 'parallel.worker',
        llm: f.llm,
        limit: 6,
        concurrency: 4
    });

    assert.equal(result.processed.length, 6);
    assert.equal(f.calls.length, 6);
    assert.equal(f.getPeakInFlight(), 4, `expected 4 concurrent in-flight LLM workers, got ${f.getPeakInFlight()}`);

    // Full cryptographic state + artifact + intent + transport receipt replay MUST pass!
    const replayed = filterApi.readFilter({ filterRoot: f.dirs.filters, filterId: f.filterId });
    assert.equal(replayed.completion.status, 'complete');
    assert.equal(replayed.attempts.length, 6);
    for (let i = 0; i < replayed.attempts.length; i += 1) {
        const attempt = replayed.attempts[i];
        assert.equal(attempt.priorStateSha256, attempt.patch.expectedStateSha256);
        if (i > 0) {
            assert.equal(attempt.priorStateSha256, replayed.attempts[i - 1].nextStateSha256);
        }
    }
    const selHandle = filterApi.loadSelectionHandle(f.dirs.filters, f.filterId, f.discoveryHandle);
    assert.ok(filterApi.selectionHandleSnapshot(selHandle).included.length > 0);
});

test('conference-filter 并发执行中途遇 401 运行级故障停止新派发、保存全部在途证据，且支持多条未完成 intent 续跑恢复', async t => {
    const f = await makeFilterFixture(t, 6, async (_body, callNum) => {
        await new Promise(resolve => setTimeout(resolve, callNum === 1 ? 5 : 25));
        if (callNum === 2) {
            return { statusCode: 401, body: { error: { message: 'invalid key during fanout' } } };
        }
        return {
            statusCode: 200,
            body: {
                choices: [{ message: { content: JSON.stringify({ decision: 'included', reason: `Ok ${callNum}.` }) }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            }
        };
    });

    await assert.rejects(
        () => filterApi.advanceProductionLlmDecisions({
            filterRoot: f.dirs.filters,
            filterId: f.filterId,
            discoveryHandle: f.discoveryHandle,
            evidenceHandle: f.evidenceHandle,
            spec: f.spec,
            owner: 'parallel.auth.fail',
            llm: f.llm,
            limit: 6,
            concurrency: 3
        }),
        err => err.scope === 'run' && err.code === 'LLM_ACCOUNT_AUTH_ERROR'
    );

    // Probe (1) + concurrent wave (3) = 4 calls max; remaining 2 papers stay pending!
    assert.ok(f.calls.length <= 4, `should stop dispatching after 401; got ${f.calls.length} calls`);
    const partial = filterApi.readFilter({ filterRoot: f.dirs.filters, filterId: f.filterId });
    assert.ok(partial.completion.pending >= 2, `expected >= 2 pending papers, got ${partial.completion.pending}`);
    assert.equal(partial.completion.failed, 1);

    // Multi-incomplete-intent recovery: simulate 2 in-flight intents whose receipts exist on disk before state commit
    const f2 = await makeFilterFixture(t, 4, async (_body, callNum) => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return {
            statusCode: 200,
            body: {
                choices: [{ message: { content: JSON.stringify({ decision: 'included', reason: `Recovered ${callNum}.` }) }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            }
        };
    });
    const origRename = fs.renameSync;
    let renameCount = 0;
    const stateFile2 = path.join(f2.dirs.filters, f2.filterId, 'state.json');
    fs.renameSync = function (src, dst) {
        if (dst === stateFile2 && ++renameCount === 2) {
            throw Object.assign(new Error('simulated crash mid-concurrent-commit'), { code: 'EIO' });
        }
        return origRename.call(this, src, dst);
    };
    try {
        await assert.rejects(
            () => filterApi.advanceProductionLlmDecisions({
                filterRoot: f2.dirs.filters,
                filterId: f2.filterId,
                discoveryHandle: f2.discoveryHandle,
                evidenceHandle: f2.evidenceHandle,
                spec: f2.spec,
                owner: 'crash.sim',
                llm: f2.llm,
                limit: 4,
                concurrency: 3
            }),
            /simulated crash mid-concurrent-commit/
        );
    } finally {
        fs.renameSync = origRename;
    }
    const callsBeforeResume = f2.calls.length;
    assert.equal(callsBeforeResume, 4, 'all 4 calls already went out before commit crash');

    // Resume MUST recover all uncommitted intents from saved receipts with ZERO extra LLM calls!
    const resumed = await filterApi.advanceProductionLlmDecisions({
        filterRoot: f2.dirs.filters,
        filterId: f2.filterId,
        discoveryHandle: f2.discoveryHandle,
        evidenceHandle: f2.evidenceHandle,
        spec: f2.spec,
        owner: 'crash.resume',
        llm: f2.llm,
        limit: 4,
        concurrency: 3
    });
    assert.equal(f2.calls.length, callsBeforeResume, 'resuming multiple incomplete intents must NOT double-spend');
    assert.ok(resumed.processed.length >= 2 && resumed.processed.every(p => p.recovered === true));
    const final2 = filterApi.readFilter({ filterRoot: f2.dirs.filters, filterId: f2.filterId });
    assert.equal(final2.completion.status, 'complete');
    assert.equal(final2.attempts.length, 4);
});

test('conference-filter 并发崩溃恢复：后创建的 Worker 2 先落盘 decision 再崩溃时优先恢复该 intent 且零重复付费', async t => {
    // Worker 1 (paper 1, createdAt T1) takes 90ms; Worker 2 (paper 2, createdAt T2) finishes in 5ms,
    // writes decisions/llm-opB.json bound to S0, and crashes right before state.json rename!
    const f = await makeFilterFixture(t, 2, async body => {
        const promptText = String(body?.messages?.[0]?.content || '');
        const isPaper1 = promptText.includes('paper 1');
        await new Promise(resolve => setTimeout(resolve, isPaper1 ? 90 : 5));
        return {
            statusCode: 200,
            body: {
                choices: [{
                    message: {
                        content: JSON.stringify({
                            decision: isPaper1 ? 'included' : 'excluded',
                            reason: isPaper1 ? 'Paper 1 matched.' : 'Paper 2 out of scope.'
                        })
                    },
                    finish_reason: 'stop'
                }],
                usage: { prompt_tokens: 14, completion_tokens: 7, total_tokens: 21 }
            }
        };
    });

    const filterDir = path.join(f.dirs.filters, f.filterId);
    const stateFile = path.join(filterDir, 'state.json');
    const origRename = fs.renameSync;
    let stateRenames = 0;
    fs.renameSync = function (src, dst) {
        if (dst === stateFile && ++stateRenames === 1) {
            throw Object.assign(new Error('simulated crash after worker-2 wrote decision'), { code: 'EIO' });
        }
        return origRename.call(this, src, dst);
    };
    try {
        await assert.rejects(
            () => filterApi.advanceProductionLlmDecisions({
                filterRoot: f.dirs.filters,
                filterId: f.filterId,
                discoveryHandle: f.discoveryHandle,
                evidenceHandle: f.evidenceHandle,
                spec: f.spec,
                owner: 'ooo.crash.sim',
                llm: f.llm,
                limit: 2,
                concurrency: 2,
                probeFirst: false
            }),
            /simulated crash after worker-2 wrote decision/
        );
    } finally {
        fs.renameSync = origRename;
    }

    // Verify exact interleaving pre-restart: 2 intents exist, state.attempts is still 0,
    // and ONLY Worker 2 (paper 2, icassp-arnumber:101) has a pre-written decision file!
    assert.equal(f.calls.length, 2, 'both workers already completed HTTP calls');
    const preState = filterApi.readFilter({ filterRoot: f.dirs.filters, filterId: f.filterId });
    assert.equal(preState.attempts.length, 0);
    const intentFiles = fs.readdirSync(path.join(filterDir, 'llm-intents')).sort();
    const decisionFiles = fs.readdirSync(path.join(filterDir, 'decisions')).sort();
    assert.equal(intentFiles.length, 2);
    assert.equal(decisionFiles.length, 1);
    const preDecision = JSON.parse(fs.readFileSync(path.join(filterDir, 'decisions', decisionFiles[0]), 'utf8'));
    assert.match(preDecision.paperId, /:101$/, 'Worker 2 (paper 2) must be the one with the pre-written decision');

    // Resume MUST recover Worker 2's pre-written decision FIRST (S0 -> S1), then Worker 1 (S1 -> S2), with ZERO extra LLM calls!
    const resumed = await filterApi.advanceProductionLlmDecisions({
        filterRoot: f.dirs.filters,
        filterId: f.filterId,
        discoveryHandle: f.discoveryHandle,
        evidenceHandle: f.evidenceHandle,
        spec: f.spec,
        owner: 'ooo.crash.resume',
        llm: f.llm,
        limit: 2,
        concurrency: 2,
        probeFirst: false
    });
    assert.equal(f.calls.length, 2, 'zero double-spend during out-of-order crash recovery');
    assert.equal(resumed.processed.length, 2);
    assert.match(resumed.processed[0].paperId, /:101$/, 'pre-written decision intent (Worker 2) must recover FIRST');
    assert.match(resumed.processed[1].paperId, /:100$/, 'earlier intent without decision (Worker 1) must recover SECOND');
    assert.ok(resumed.processed.every(p => p.recovered === true));

    const replayed = filterApi.readFilter({ filterRoot: f.dirs.filters, filterId: f.filterId });
    assert.equal(replayed.completion.status, 'complete');
    assert.equal(replayed.attempts.length, 2);
    assert.equal(replayed.decisions[resumed.processed[0].paperId].status, 'excluded');
    assert.equal(replayed.decisions[resumed.processed[1].paperId].status, 'included');

    // Fail-closed: >1 incomplete intents with pre-written decision files MUST reject before touching state
    const fBad = await makeFilterFixture(t, 2, async () => ({
        statusCode: 200,
        body: {
            choices: [{ message: { content: JSON.stringify({ decision: 'included', reason: 'Ok.' }) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        }
    }));
    const badDir = path.join(fBad.dirs.filters, fBad.filterId);
    const badStateFile = path.join(badDir, 'state.json');
    let badRenames = 0;
    fs.renameSync = function (src, dst) {
        if (dst === badStateFile && ++badRenames === 1) {
            throw Object.assign(new Error('crash-for-dual-decision-test'), { code: 'EIO' });
        }
        return origRename.call(this, src, dst);
    };
    try {
        await assert.rejects(
            () => filterApi.advanceProductionLlmDecisions({
                filterRoot: fBad.dirs.filters,
                filterId: fBad.filterId,
                discoveryHandle: fBad.discoveryHandle,
                evidenceHandle: fBad.evidenceHandle,
                spec: fBad.spec,
                owner: 'dual.sim',
                llm: fBad.llm,
                limit: 2,
                concurrency: 2,
                probeFirst: false
            }),
            /crash-for-dual-decision-test/
        );
    } finally {
        fs.renameSync = origRename;
    }
    const existingDecs = fs.readdirSync(path.join(badDir, 'decisions'));
    const allIntents = fs.readdirSync(path.join(badDir, 'llm-intents'));
    const missingDecName = allIntents.find(name => !existingDecs.includes(name));
    fs.copyFileSync(
        path.join(badDir, 'decisions', existingDecs[0]),
        path.join(badDir, 'decisions', missingDecName)
    );
    await assert.rejects(
        () => filterApi.advanceProductionLlmDecisions({
            filterRoot: fBad.dirs.filters,
            filterId: fBad.filterId,
            discoveryHandle: fBad.discoveryHandle,
            evidenceHandle: fBad.evidenceHandle,
            spec: fBad.spec,
            owner: 'dual.resume',
            llm: fBad.llm,
            limit: 2,
            concurrency: 2,
            probeFirst: false
        }),
        /存在多个已写入 decision/
    );
});

// =========================================================================
// 5. conference-reader-review-maintenance.js: Batched purePublicationPageTransformBatch
// =========================================================================
test('conference-reader-review-maintenance purePublicationPageTransformBatch 单次 Python 进程完成多页变换且逐字节一致', t => {
    const scriptsDir = path.resolve(__dirname, '../scripts');
    const baseImg = 'https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main';
    const oldPathA = 'icassp-2026/aaaaaaaaaaaa/figure-1.png';
    const newPathA = 'icassp-2026/bbbbbbbbbbbb/figure-1.png';
    const oldPathB = 'icassp-2026/cccccccccccc/figure-1.png';
    const newPathB = 'icassp-2026/dddddddddddd/figure-1.png';
    const urlA = `${baseImg}/${oldPathA}`;
    const urlB = `${baseImg}/${oldPathB}`;
    const paperA = 'conference:icassp:2026:icassp-arnumber:101';
    const paperB = 'conference:icassp:2026:icassp-arnumber:102';

    const rawA = Buffer.from(`---\ntitle: "Paper A"\n---\n# Paper A\n\n![Figure 1: Arch A](${urlA})\n\nBody A.\n`, 'utf8');
    const rawB = Buffer.from(`---\ntitle: "Paper B"\n---\n# Paper B\n\n![Figure 1: Arch B](${urlB})\n\nBody B.\n`, 'utf8');
    const rawAgg = Buffer.from(`---\ntitle: "Aggregate"\n---\n# Aggregate\n\n![A](${urlA})\n\n![B](${urlB})\n`, 'utf8');

    const derivationBody = {
        ...codec.recordHeader('conference-publication-figure-crops', 'conference-publication-figure-crops'),
        purpose: 'publication-display-only',
        conferenceId: 'icassp-2026',
        processId: '11111111-1111-4111-8111-111111111111',
        status: 'complete',
        derivations: [
            {
                paperId: paperA,
                figureOrdinal: 1,
                originalImagePath: oldPathA,
                newImagePath: newPathA,
                originalUrl: urlA,
                newUrl: `${baseImg}/${newPathA}`,
                sha256: sha256('img-a'),
                proofSha256: sha256('proof-a'),
                sourceNote: '原论文 PDF 第 1 页，本文讨论 Figure 1（完整原页）'
            },
            {
                paperId: paperB,
                figureOrdinal: 1,
                originalImagePath: oldPathB,
                newImagePath: newPathB,
                originalUrl: urlB,
                newUrl: `${baseImg}/${newPathB}`,
                sha256: sha256('img-b'),
                proofSha256: sha256('proof-b'),
                sourceNote: '原论文 PDF 第 2 页，本文讨论 Figure 1（完整原页）'
            }
        ]
    };
    const stable = value => {
        const sort = v => Array.isArray(v) ? v.map(sort) : (v && typeof v === 'object'
            ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v);
        return sha256(Buffer.from(JSON.stringify(sort(value)), 'utf8'));
    };
    const outcome = { ...derivationBody, derivationSha256: stable(derivationBody) };
    const view = codec.recordHeader('conference-publication-figure-view', 'conference-publication-figure-view');

    const items = [
        { raw: rawA, record: { kind: 'paper', paperId: paperA, path: 'content/posts/paper-a.md' } },
        { raw: rawB, record: { kind: 'paper', paperId: paperB, path: 'content/posts/paper-b.md' } },
        { raw: rawAgg, record: { kind: 'aggregate', paperId: null, path: 'content/posts/agg.md' } }
    ];

    // Individual calls (baseline)
    const singleOutputs = items.map(item => maintenanceApi.purePublicationPageTransform(item.raw, item.record, outcome, view));

    // Batched call: count child_process.spawnSync invocations -> MUST be exactly 1!
    const cp = require('node:child_process');
    const origSpawnSync = cp.spawnSync;
    let spawnCount = 0;
    cp.spawnSync = function (...args) {
        spawnCount += 1;
        return origSpawnSync.apply(this, args);
    };
    let batchMap;
    try {
        batchMap = maintenanceApi.purePublicationPageTransformBatch(items, outcome, view);
    } finally {
        cp.spawnSync = origSpawnSync;
    }

    assert.equal(spawnCount, 1, `expected 1 batched Python invocation for 3 pages, got ${spawnCount}`);
    assert.equal(batchMap.size, 3);
    for (let i = 0; i < items.length; i += 1) {
        const batchedBytes = batchMap.get(items[i].record.path);
        assert.ok(Buffer.isBuffer(batchedBytes));
        assert.deepEqual(batchedBytes, singleOutputs[i], `batched output must be byte-identical for ${items[i].record.path}`);
        assert.notEqual(sha256(batchedBytes), sha256(items[i].raw));
    }

    // Error isolation: invalid paperId in one item fails closed cleanly
    const badItems = [
        items[0],
        { raw: rawB, record: { kind: 'paper', paperId: 'invalid-paper-id', path: 'content/posts/bad.md' } }
    ];
    assert.throws(
        () => maintenanceApi.purePublicationPageTransformBatch(badItems, outcome, view),
        /fixed pure publication transform failed/
    );
    assert.ok(fs.existsSync(path.join(scriptsDir, 'conference_publication_figure_view_replay.py')));
});
