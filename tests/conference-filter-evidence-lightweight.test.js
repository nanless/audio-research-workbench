'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const discovery = require('../scripts/lib/conference-discovery.js');
const evidence = require('../scripts/lib/conference-filter-evidence.js');
const evidenceCli = require('../scripts/conference-filter-evidence.js');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function buildRealisticPdf(title) {
    const lines = [
        title,
        'Abstract',
        'We present a lightweight neural audio codec and speech enhancement architecture',
        'evaluated on LibriSpeech and VoiceBank-DEMAND benchmarks with strong perceptual quality.',
        '1 Introduction',
        ...Array.from({ length: 120 }, (_, i) => `Body paragraph ${String(i).padStart(3, '0')} discusses acoustic modeling and neural audio coding ${'x'.repeat(30)}`)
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

function makeWorkspace(t, pdfBytes) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conf-evidence-textonly-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const catalogs = path.join(root, 'catalogs');
    const reports = path.join(root, 'reports');
    const runs = path.join(root, 'runs');
    for (const dir of [source, catalogs, reports]) fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(path.join(source, 'pdfs'), { mode: 0o700 });
    fs.writeFileSync(path.join(source, 'pdfs', 'paper-1.pdf'), pdfBytes, { mode: 0o600 });
    const metadataFile = path.join(source, 'metadata.json');
    fs.writeFileSync(metadataFile, `${JSON.stringify({
        conference: { id: 'fixture-2026', year: 2026 },
        papers: [{
            id: 'paper-1',
            title: 'Neural Audio Codec Study',
            authors: ['A. Author'],
            abstract: '',
            pdfFile: 'pdfs/paper-1.pdf',
            recordUrl: 'https://example.org/paper/1',
            pdfUrl: 'https://example.org/paper/1.pdf',
            doi: null,
            track: null
        }]
    })}\n`, { mode: 0o600 });
    const found = discovery.discoverConference({
        adapter: 'official-proceedings',
        conferenceId: 'fixture-2026',
        year: 2026,
        metadataFile,
        pdfRoot: source
    });
    const catalogFile = path.join(catalogs, 'fixture.json');
    const reportFile = path.join(reports, 'fixture-report.json');
    fs.writeFileSync(catalogFile, discovery.canonicalBytes(found.manifest), { mode: 0o600 });
    fs.writeFileSync(reportFile, discovery.canonicalBytes(found.report), { mode: 0o600 });
    return {
        root,
        source,
        runs,
        handle: discovery.loadDiscoveryHandle(catalogFile, reportFile)
    };
}

test('copyFileCow 优先使用 COPYFILE_FICLONE，仅在 EXDEV/ENOTSUP/EOPNOTSUPP/ENOSYS 时回退且绝不覆盖已存在目标', t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copy-cow-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const label = 'conference-filter-evidence';
    const fn = evidence.copyFileCow;
    const src = path.join(tmpDir, `${label}-src.pdf`);
    const dst = path.join(tmpDir, `${label}-dst.pdf`);
    const payload = Buffer.from(`%PDF-1.4\n${label}-cow-payload\n`);
    fs.writeFileSync(src, payload, { mode: 0o600 });

    const outcome = fn(src, dst);
    assert.ok(['ficlone', 'copy'].includes(outcome.mode));
    assert.deepEqual(fs.readFileSync(dst), payload);
    assert.equal(fs.lstatSync(dst).nlink, 1, `${label}: cloned PDF must preserve nlink === 1`);

    // Must refuse overwriting existing destination when exclusive (default)
    assert.throws(() => fn(src, dst), err => err.code === 'EEXIST');

    // Fallback on EXDEV / ENOTSUP / EOPNOTSUPP / ENOSYS
    for (const code of ['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
        const calls = [];
        const res = fn(src, dst, {
            fsModule: {
                constants: { COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2 },
                copyFileSync: (_s, _d, flags) => {
                    calls.push(flags);
                    if (flags & 2) {
                        const err = new Error(code);
                        err.code = code;
                        throw err;
                    }
                }
            }
        });
        assert.equal(res.mode, 'copy', `${label}: ${code} should fall back cleanly`);
        assert.deepEqual(calls, [3, 1]);
    }

    // Non-fallback error (e.g. EEXIST or EACCES) must NOT retry without FICLONE
    const nonFallbackCalls = [];
    assert.throws(() => fn(src, dst, {
        fsModule: {
            constants: { COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2 },
            copyFileSync: (_s, _d, flags) => {
                nonFallbackCalls.push(flags);
                const err = new Error('EEXIST');
                err.code = 'EEXIST';
                throw err;
            }
        }
    }), err => err.code === 'EEXIST');
    assert.deepEqual(nonFallbackCalls, [3]);
});

test('conference-filter-evidence 默认采用轻量 text-only 模式：跳过整页 visualAudit PNG，同时保留精确摘要切片、pdfSha256 与深度重放校验', t => {
    const pdfBytes = buildRealisticPdf('Neural Audio Codec Study');
    const site = makeWorkspace(t, pdfBytes);
    const runId = '12121212-1212-4121-8121-121212121212';

    const result = evidence.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        apply: true,
        limit: 1
    });
    assert.equal(result.status, 'complete');
    assert.equal(result.counts.ready, 1);

    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json'), 'utf8'));
    const itemRoot = path.join(site.runs, runId, 'items', state.members[0].itemName);
    const artifactsRaw = fs.readFileSync(path.join(itemRoot, 'artifacts.json'), 'utf8');
    const artifacts = JSON.parse(artifactsRaw);
    const extractionReceipt = JSON.parse(fs.readFileSync(path.join(itemRoot, 'extraction-receipt.json'), 'utf8'));
    const evidenceReceipt = JSON.parse(fs.readFileSync(path.join(itemRoot, 'evidence-receipt.json'), 'utf8'));

    assert.equal(artifacts.contract, evidence.TEXT_ONLY_ARTIFACT_CONTRACT);
    assert.equal(artifacts.mode, 'text-only');
    assert.equal(Object.hasOwn(artifacts, 'visualAudit'), false, 'text-only artifacts must omit visualAudit pngBase64');
    assert.equal(Object.hasOwn(artifacts, 'figures'), false, 'text-only artifacts must omit rendered figure PNGs');
    assert.ok(Buffer.byteLength(artifactsRaw) < 4096, `text-only artifacts.json should stay tiny (<4 KiB), got ${Buffer.byteLength(artifactsRaw)} bytes`);

    assert.equal(extractionReceipt.contract, evidence.TEXT_ONLY_RECEIPT_CONTRACT);
    assert.equal(extractionReceipt.mode, 'text-only');
    assert.equal(extractionReceipt.status, 'ready');
    assert.equal(extractionReceipt.source.pdf.sha256, sha256(pdfBytes));
    assert.equal(evidenceReceipt.discovery.pdfSha256, sha256(pdfBytes));
    assert.equal(evidenceReceipt.evidence.status, 'ready');
    assert.match(evidenceReceipt.evidence.text, /lightweight neural audio codec/);

    // Deep inspection replays PyMuPDF text extraction and passes
    const inspected = evidence.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    });
    assert.equal(inspected.status, 'complete');
    assert.equal(inspected.verified, 1);

    // Authenticated handle snapshot works identically for downstream conference:filter
    const handle = evidence.loadEvidenceHandle({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    });
    const memberSnap = evidence.evidenceHandleSnapshot(handle, state.members[0].paperId);
    assert.equal(memberSnap.receipt.evidence.status, 'ready');
    assert.equal(memberSnap.receipt.discovery.pdfSha256, sha256(pdfBytes));

    // Tampering with artifacts.json fails closed
    fs.appendFileSync(path.join(itemRoot, 'artifacts.json'), ' ');
    assert.throws(() => evidence.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    }), /tampered/);
});

test('conference-filter-evidence 保留历史 full 模式冷重放兼容，并支持 CLI --evidence-mode 参数校验', t => {
    const runId = '34343434-3434-4343-8343-343434343434';
    const base = ['--catalog', 'a.json', '--report', 'b.json', '--run', runId];
    assert.equal(evidenceCli.parseArgs(['apply', ...base]).evidenceMode, 'text-only');
    assert.equal(evidenceCli.parseArgs(['apply', ...base, '--evidence-mode', 'text-only']).evidenceMode, 'text-only');
    assert.equal(evidenceCli.parseArgs(['apply', ...base, '--evidence-mode', 'full']).evidenceMode, 'full');
    assert.throws(() => evidenceCli.parseArgs(['apply', ...base, '--evidence-mode', 'bogus']), /evidenceMode/);
    assert.throws(() => evidenceCli.parseArgs(['status', ...base, '--evidence-mode', 'text-only']), /只有 apply/);

    // Full mode still produces full historical visualAudit bundle and passes deep inspect cold-replay
    const pdfBytes = buildRealisticPdf('Historical Full Mode Replay Paper');
    const site = makeWorkspace(t, pdfBytes);
    const fullResult = evidence.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        apply: true,
        limit: 1,
        evidenceMode: 'full'
    });
    assert.equal(fullResult.status, 'complete');
    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json'), 'utf8'));
    const itemRoot = path.join(site.runs, runId, 'items', state.members[0].itemName);
    const fullArtifacts = JSON.parse(fs.readFileSync(path.join(itemRoot, 'artifacts.json'), 'utf8'));
    assert.equal(Object.hasOwn(fullArtifacts, 'visualAudit'), true, 'explicit full mode retains visualAudit');
    assert.equal(evidence.isTextOnlyExtractionBundle(itemRoot), false);

    // Cold-replay of the historical full bundle passes deep inspect cleanly
    const inspected = evidence.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    });
    assert.equal(inspected.status, 'complete');
    assert.equal(inspected.verified, 1);

    // Exact text.txt bytes from text-only mode and full mode must match bit-for-bit
    const textOnlyRunId = '56565656-5656-4565-8565-565656565656';
    evidence.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId: textOnlyRunId,
        discoveryHandle: site.handle,
        apply: true,
        limit: 1,
        evidenceMode: 'text-only'
    });
    const textOnlyState = JSON.parse(fs.readFileSync(path.join(site.runs, textOnlyRunId, 'state.json'), 'utf8'));
    const textOnlyItemRoot = path.join(site.runs, textOnlyRunId, 'items', textOnlyState.members[0].itemName);
    assert.deepEqual(
        fs.readFileSync(path.join(textOnlyItemRoot, 'text.txt')),
        fs.readFileSync(path.join(itemRoot, 'text.txt')),
        'text-only mode must produce bit-identical text.txt bytes to full extraction'
    );
    const fullReceipt = JSON.parse(fs.readFileSync(path.join(itemRoot, 'evidence-receipt.json'), 'utf8'));
    const textOnlyReceipt = JSON.parse(fs.readFileSync(path.join(textOnlyItemRoot, 'evidence-receipt.json'), 'utf8'));
    assert.deepEqual(textOnlyReceipt.evidence, fullReceipt.evidence,
        'text-only mode must locate the exact same abstract slice and SHA-256 as full extraction');
    const fullArtifactSize = fs.statSync(path.join(itemRoot, 'artifacts.json')).size;
    const textOnlyArtifactSize = fs.statSync(path.join(textOnlyItemRoot, 'artifacts.json')).size;
    assert.ok(textOnlyArtifactSize < fullArtifactSize / 10,
        `expected >10x smaller artifacts.json (text-only=${textOnlyArtifactSize}B vs full=${fullArtifactSize}B)`);
});

function buildShortBlockedPdf(title) {
    const lines = [title, 'Abstract', 'Too short.'];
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

function makeMultiPaperWorkspace(t, specs) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conf-evidence-p0-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source');
    const catalogs = path.join(root, 'catalogs');
    const reports = path.join(root, 'reports');
    const runs = path.join(root, 'runs');
    for (const dir of [source, catalogs, reports]) fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(path.join(source, 'pdfs'), { mode: 0o700 });
    const papers = specs.map((spec, idx) => {
        const pdfFile = `pdfs/paper-${idx + 1}.pdf`;
        fs.writeFileSync(path.join(source, pdfFile), spec.pdfBytes, { mode: 0o600 });
        return {
            id: spec.id,
            title: spec.title,
            authors: ['A. Author'],
            abstract: '',
            pdfFile,
            recordUrl: `https://example.org/paper/${idx + 1}`,
            pdfUrl: `https://example.org/paper/${idx + 1}.pdf`,
            doi: null,
            track: null
        };
    });
    const metadataFile = path.join(source, 'metadata.json');
    fs.writeFileSync(metadataFile, `${JSON.stringify({ conference: { id: 'fixture-2026', year: 2026 }, papers })}\n`, { mode: 0o600 });
    const found = discovery.discoverConference({
        adapter: 'official-proceedings',
        conferenceId: 'fixture-2026',
        year: 2026,
        metadataFile,
        pdfRoot: source
    });
    const catalogFile = path.join(catalogs, 'fixture.json');
    const reportFile = path.join(reports, 'fixture-report.json');
    fs.writeFileSync(catalogFile, discovery.canonicalBytes(found.manifest), { mode: 0o600 });
    fs.writeFileSync(reportFile, discovery.canonicalBytes(found.report), { mode: 0o600 });
    return { root, source, runs, handle: discovery.loadDiscoveryHandle(catalogFile, reportFile) };
}

test('loadTextOnlyExtraction 复用已验文件描述符消除 finishMember 重复读盘，且不暴露于可枚举字段', t => {
    const pdfBytes = buildRealisticPdf('Dedup Disk Read Paper');
    const site = makeWorkspace(t, pdfBytes);
    const runId = '78787878-7878-4787-8787-787878787878';

    const origOpenSync = fs.openSync;
    const readCounts = { pdf: 0, text: 0, artifacts: 0, request: 0, metadata: 0 };
    t.after(() => { fs.openSync = origOpenSync; });
    fs.openSync = (filePath, flags, mode) => {
        const str = String(filePath);
        if (str.includes(`${path.sep}items${path.sep}`) && (flags === fs.constants.O_RDONLY || (typeof flags === 'number' && (flags & fs.constants.O_WRONLY) === 0))) {
            const base = path.basename(str);
            if (base === 'paper.pdf') readCounts.pdf += 1;
            else if (base === 'text.txt') readCounts.text += 1;
            else if (base === 'artifacts.json') readCounts.artifacts += 1;
            else if (base === 'request.json') readCounts.request += 1;
            else if (base === 'metadata.json') readCounts.metadata += 1;
        }
        return origOpenSync(filePath, flags, mode);
    };

    const result = evidence.prepareEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        apply: true,
        limit: 1
    });
    assert.equal(result.status, 'complete');
    assert.equal(result.counts.ready, 1);
    // copyPdf reads staged paper.pdf once, loadTextOnlyExtraction reads once; finishMember must NOT re-read any of the 5 files
    assert.equal(readCounts.pdf, 2, `expected paper.pdf opened twice (copyPdf + loadTextOnlyExtraction), got ${readCounts.pdf}`);
    assert.equal(readCounts.text, 1, `expected text.txt opened once (loadTextOnlyExtraction only), got ${readCounts.text}`);
    assert.equal(readCounts.artifacts, 1, `expected artifacts.json opened once, got ${readCounts.artifacts}`);
    assert.equal(readCounts.request, 1, `expected request.json opened once, got ${readCounts.request}`);
    assert.equal(readCounts.metadata, 1, `expected metadata.json opened once, got ${readCounts.metadata}`);

    // Loaded extraction object keeps clean enumerable keys / JSON serialization
    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json'), 'utf8'));
    const itemRoot = path.join(site.runs, runId, 'items', state.members[0].itemName);
    const loaded = evidence.loadTextOnlyExtraction(itemRoot, { replay: false });
    assert.deepEqual(Object.keys(loaded).sort(), ['artifacts', 'paperId', 'pdf', 'receipt', 'sourceIdentity', 'status', 'text', 'verification']);
    const roundTripped = JSON.parse(JSON.stringify(loaded));
    assert.deepEqual(Object.keys(roundTripped).sort(), Object.keys(loaded).sort());
});

test('inspectEvidence({ deep: true }) 批量核验 ready 与 extraction-blocked 论文并复用持久 Python worker 缓存', async t => {
    const site = makeMultiPaperWorkspace(t, [
        { id: 'paper-1', title: 'Ready Paper One', pdfBytes: buildRealisticPdf('Ready Paper One') },
        { id: 'paper-2', title: 'Ready Paper Two', pdfBytes: buildRealisticPdf('Ready Paper Two') },
        { id: 'paper-3', title: 'Blocked Short Paper', pdfBytes: buildShortBlockedPdf('Blocked Short Paper') }
    ]);
    const runId = '90909090-9090-4909-8909-909090909090';

    // Concurrent extraction exercises persistent worker pool with startup-cached backend & implementationSha256 across multiple jobs
    const prepared = await evidence.prepareEvidenceConcurrent({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        apply: true,
        all: true,
        expectedTotal: 3,
        concurrency: 2
    });
    assert.equal(prepared.status, 'complete');
    assert.equal(prepared.counts.ready, 2);
    assert.equal(prepared.counts['extraction-blocked'], 1);

    // Load an isolated module instance that spies on child_process.spawnSync to verify batching
    const Module = require('node:module');
    const realCp = require('node:child_process');
    const filename = require.resolve('../scripts/lib/conference-filter-evidence.js');
    let spawnSyncCalls = 0;
    const isolated = new Module(filename, module);
    const originalRequire = isolated.require.bind(isolated);
    isolated.filename = filename;
    isolated.paths = Module._nodeModulePaths(path.dirname(filename));
    isolated.require = name => name === 'node:child_process' ? {
        ...realCp,
        spawnSync: (...args) => {
            spawnSyncCalls += 1;
            return realCp.spawnSync(...args);
        }
    } : originalRequire(name);
    isolated._compile(fs.readFileSync(filename, 'utf8'), filename);

    // Deep inspect over all 3 items (2 ready + 1 blocked) must spawn only ONE batched Python subprocess
    spawnSyncCalls = 0;
    const deepRes = isolated.exports.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    });
    assert.equal(deepRes.status, 'complete');
    assert.equal(deepRes.verified, 3);
    assert.equal(spawnSyncCalls, 1, `expected 1 batched Python verify subprocess for 3 items, got ${spawnSyncCalls}`);

    // Custom extractLoader path still invokes the injected loader per non-blocked item
    const customRoots = [];
    const customRes = isolated.exports.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true,
        extractLoader: root => { customRoots.push(root); }
    });
    assert.equal(customRes.verified, 3);
    assert.equal(customRoots.length, 2, 'custom extractLoader should be invoked for each non-blocked item');

    // Tampering text.txt still fails closed on deep inspect before batching
    const state = JSON.parse(fs.readFileSync(path.join(site.runs, runId, 'state.json'), 'utf8'));
    const readyMember = state.members.find(m => m.status === 'ready');
    const readyItemRoot = path.join(site.runs, runId, 'items', readyMember.itemName);
    fs.appendFileSync(path.join(readyItemRoot, 'text.txt'), 'tampered');
    spawnSyncCalls = 0;
    assert.throws(() => isolated.exports.inspectEvidence({
        evidenceRunsRoot: site.runs,
        runId,
        discoveryHandle: site.handle,
        deep: true
    }), /tampered/);
    assert.equal(spawnSyncCalls, 0, 'local tamper check should fail fast before spawning batched Python verify');
});
