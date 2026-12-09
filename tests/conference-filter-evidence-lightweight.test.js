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
