'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const child = require('node:child_process');
const { Module, createRequire, wrap } = require('node:module');

const root = path.resolve(__dirname, '..');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
        : value;
const stable = value => sha(JSON.stringify(canonical(value)));

function loadCropInternals() {
    const filename = path.join(root, 'scripts/lib/conference-publication-figure-crop.js');
    const mod = { exports: {} };
    const fn = vm.runInThisContext(wrap(
        fs.readFileSync(filename, 'utf8')
        + '\nmodule.exports._perfTest = { compatibleReplayImplementation, regular, hash, BEFORE_REPLAY_PERF_MODULE_SHA, BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA, BEFORE_COMPLETE_PAGE_MODULE_SHA };'
    ), { filename });
    fn(mod.exports, createRequire(filename), mod, filename, path.dirname(filename));
    return mod.exports._perfTest;
}

function loadEvidenceInternals() {
    const filename = path.join(root, 'scripts/lib/conference-reader-publication-evidence.js');
    const sandbox = {
        require: createRequire(filename),
        __filename: filename,
        __dirname: path.dirname(filename),
        Buffer, TextDecoder, structuredClone,
        module: { exports: {} }
    };
    vm.runInNewContext(
        fs.readFileSync(filename, 'utf8')
        + '\nmodule.exports._perfTest = { projectAttestedRawFigure, sourceReference };',
        sandbox,
        { filename }
    );
    return sandbox.module.exports._perfTest;
}

test('compatibleReplayImplementation accepts 0c5bbc39 and b63fbb87 historical hashes and rejects forged/geometry drift', () => {
    const crop = loadCropInternals();
    const implFiles = [
        ['moduleSha256', 'scripts/lib/conference-publication-figure-crop.js'],
        ['cliSha256', 'scripts/lib/conference-publication-figure-crop-replay-cli.js'],
        ['geometrySha256', 'scripts/conference_publication_figure_crop.py'],
        ['sharedPageGeometrySha256', 'scripts/reader_pdf_page_geometry.py'],
        ['canonicalPdfReplaySha256', 'scripts/lib/conference-reader-publication-evidence.js'],
        ['retainedSourceReplaySha256', 'scripts/lib/conference-retained-source-replay.js']
    ];
    const live = Object.fromEntries(implFiles.map(([k, rel]) => [k, crop.regular(path.join(root, rel)).sha256]));
    const liveWithComplete = { ...live, completePageCliSha256: crop.regular(path.join(root, 'scripts/conference_publication_original_page.py')).sha256 };

    const saved0c5 = {
        ...live,
        moduleSha256: crop.BEFORE_REPLAY_PERF_MODULE_SHA,
        canonicalPdfReplaySha256: crop.BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA
    };
    assert.deepEqual(crop.compatibleReplayImplementation(saved0c5, live, true), saved0c5);
    assert.deepEqual(crop.compatibleReplayImplementation(saved0c5, live, false), saved0c5);

    const saved0c5Complete = {
        ...liveWithComplete,
        moduleSha256: crop.BEFORE_REPLAY_PERF_MODULE_SHA,
        canonicalPdfReplaySha256: crop.BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA
    };
    assert.deepEqual(crop.compatibleReplayImplementation(saved0c5Complete, liveWithComplete, true), saved0c5Complete);

    const savedB63 = {
        ...live,
        moduleSha256: crop.BEFORE_COMPLETE_PAGE_MODULE_SHA,
        canonicalPdfReplaySha256: crop.BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA
    };
    assert.deepEqual(crop.compatibleReplayImplementation(savedB63, live, false), savedB63);

    // Forged moduleSha256, forged canonicalPdfReplaySha256, or changed geometrySha256 must NOT match saved
    const forgedModule = { ...saved0c5, moduleSha256: 'f'.repeat(64) };
    assert.deepEqual(crop.compatibleReplayImplementation(forgedModule, live, true), live);
    const forgedEvidence = { ...saved0c5, canonicalPdfReplaySha256: 'e'.repeat(64) };
    assert.deepEqual(crop.compatibleReplayImplementation(forgedEvidence, live, true), live);
    const forgedGeom = { ...saved0c5, geometrySha256: 'd'.repeat(64) };
    assert.deepEqual(crop.compatibleReplayImplementation(forgedGeom, live, true), live);

    // Verify against real eccv-2026 and emnlp-2026 generation.json files when present (read-only)
    const realGenerations = [
        'data/runtime/conference-publications/eccv-2026/378b0c7f-4b4d-4ca4-b899-2997447a3a46/generation.json',
        'data/runtime/conference-publications/emnlp-2026/0f73e9bf-e462-4d33-b4c6-248967be8f4f/generation.json',
        'data/runtime/conference-publications/emnlp-2026/0f73e9bf-e462-4d33-b4c6-248967be8f4f/generation.superseded-193fa24dda8e.json'
    ];
    for (const rel of realGenerations) {
        const full = path.join(root, rel);
        if (!fs.existsSync(full)) continue;
        const g = JSON.parse(fs.readFileSync(full, 'utf8'));
        const nd = g.figurePublicationView?.nodeDerivation;
        assert.ok(nd?.implementation, `missing implementation in ${rel}`);
        const liveTarget = nd.implementation.completePageCliSha256 ? liveWithComplete : live;
        const cumulative = Boolean(nd.parentGenerationViewSha256);
        assert.deepEqual(
            crop.compatibleReplayImplementation(nd.implementation, liveTarget, cumulative),
            nd.implementation,
            `real generation ${rel} must cold-replay compatibly`
        );
    }
});

test('projectAttestedRawFigure caches parsed payload per rawScope across figures and catches raw byte tamper', () => {
    const ev = loadEvidenceInternals();
    const figures = [1, 2, 3, 4].map(n => ({
        ordinal: n,
        sourceRef: `pdf:figure:${n}:page:${n}`,
        page: n,
        caption: `Figure ${n}: test caption ${n}.`,
        asset: { sha256: sha(`asset-${n}`) },
        blob: 'x'.repeat(2048)
    }));
    const payload = { version: 1, figures };
    const artifact = { ...payload, payloadSha256: sha(JSON.stringify(payload)) };
    const raw = Buffer.from(JSON.stringify(artifact));
    const effective = [];
    const readerFigures = [];
    for (const f of figures) {
        const dom = stable({ kind: 'pdf-figure', sourceRef: f.sourceRef, caption: f.caption, assetSha256: f.asset.sha256 });
        const url = `conference-pdf-figure://conference%3Atest/${f.ordinal}`;
        effective.push({ ordinal: f.ordinal, label: `Figure ${f.ordinal}`, caption: f.caption, sourceDomSha256: dom,
            images: [{ url, asset: { sha256: f.asset.sha256 } }] });
        readerFigures.push({ ordinal: f.ordinal, label: `Figure ${f.ordinal}`, caption: f.caption, sourceDomSha256: dom, url });
    }
    const rawScope = {
        raw,
        artifactsFileSha256: sha(raw),
        artifactsPayloadSha256: artifact.payloadSha256,
        figures: effective,
        readerFigures
    };
    const source = {
        paperId: 'conference:test',
        sourceIdentity: { executionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        pdfSha256: 'c'.repeat(64)
    };
    for (const n of [1, 2, 3, 4]) {
        const res = ev.projectAttestedRawFigure(rawScope, source, n, readerFigures);
        assert.equal(res.eligible, true);
        assert.equal(res.ordinal, n);
        assert.equal(res.page, n);
        assert.equal(res.figureNumber, n);
    }
    // Mutating a single byte inside raw Buffer in place must fail immediately despite cache
    rawScope.raw[10] ^= 1;
    assert.throws(() => ev.projectAttestedRawFigure(rawScope, source, 1, readerFigures), /SHA 改变/);
});

test('sourceReference caches filename lookup and re-verifies physical bytes on hit', t => {
    const ev = loadEvidenceInternals();
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'source-ref-cache-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const body = Buffer.from('{"catalog":true}\n');
    const wanted = sha(body);
    fs.writeFileSync(path.join(dir, 'test-2026-catalog.json'), body, { mode: 0o600 });
    let jsonReads = 0, safeReads = 0;
    const deps = {
        ledger: {
            readRegularJson(file) {
                jsonReads++;
                const bytes = fs.readFileSync(file);
                return { value: JSON.parse(bytes), sha256: sha(bytes) };
            }
        },
        discovery: {
            MAX_PDF_BYTES: 1024 * 1024,
            safeAbsoluteFile(file) {
                safeReads++;
                return { bytes: fs.readFileSync(file) };
            }
        }
    };
    assert.equal(ev.sourceReference(dir, wanted, 'test-2026', deps), 'test-2026-catalog.json');
    assert.equal(jsonReads, 1);
    assert.equal(ev.sourceReference(dir, wanted, 'test-2026', deps), 'test-2026-catalog.json');
    assert.equal(jsonReads, 1);
    assert.equal(safeReads, 1);
    // Tampering with file bytes must invalidate cache and fail
    fs.writeFileSync(path.join(dir, 'test-2026-catalog.json'), Buffer.from('{"catalog":false}\n'), { mode: 0o600 });
    assert.throws(() => ev.sourceReference(dir, wanted, 'test-2026', deps), /缺少原发现文件/);
});

test('indirect multi-hop descendant chain caches pins, coalesces inside cold scope, and rejects same-size tamper at exit', t => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'indirect-chain-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const codec = require('../scripts/lib/protocol-codec');
    const exec1 = '11111111-1111-4111-8111-111111111111';
    const exec2 = '22222222-2222-4222-8222-222222222222';
    const paperId = 'conference:test:2026:conference-paper-id:p1';
    const d1 = path.join(dir, exec1), d2 = path.join(dir, exec2);
    fs.mkdirSync(d1); fs.mkdirSync(d2);
    const write = (file, obj) => {
        const bytes = Buffer.from(JSON.stringify(obj));
        fs.writeFileSync(file, bytes, { mode: 0o600 });
        return sha(bytes);
    };
    const snapSha = 'a'.repeat(64);
    const a1 = write(path.join(d1, 'analysis.json'), { status: 'complete', id: 1 });
    const r1 = write(path.join(d1, 'run.json'), { executionId: exec1, status: 'complete', sourceSnapshotSha256: snapSha });
    const s1 = write(path.join(d1, 'source.json'), { source: 'same' });
    const a2 = write(path.join(d2, 'analysis.json'), { status: 'complete', id: 2 });
    const r2 = write(path.join(d2, 'run.json'), { executionId: exec2, status: 'complete', sourceSnapshotSha256: snapSha });
    const s2 = write(path.join(d2, 'source.json'), { source: 'same' });
    const revBody = {
        ...codec.recordHeader('conference-reader-source-revision', 'conference-reader-source-revision'),
        executionId: exec2, paperId, sourceSnapshotSha256: snapSha,
        parentExecutionId: exec1, parentAnalysisFileSha256: a1, parentRunFileSha256: r1
    };
    const rev = { ...revBody, revisionSha256: stable(revBody) };
    write(path.join(d2, 'reader-revision.json'), rev);

    let fullLoads = 0;
    const records = {
        [exec1]: { directory: d1, run: { executionId: exec1, status: 'complete', sourceSnapshotSha256: snapSha },
            analysis: { status: 'complete' }, analysisFileSha256: a1, runFileSha256: r1, sourceFileSha256: s1 },
        [exec2]: { directory: d2, run: { executionId: exec2, status: 'complete', sourceSnapshotSha256: snapSha },
            analysis: { status: 'complete' }, analysisFileSha256: a2, runFileSha256: r2, sourceFileSha256: s2 }
    };
    const formal = path.join(root, 'scripts/lib/conference-reader-review-maintenance.js');
    const mod = new Module(formal, module);
    mod.filename = formal;
    mod.paths = Module._nodeModulePaths(path.dirname(formal));
    const native = mod.require.bind(mod);
    mod.require = name => name === './conference-analysis-adapter'
        ? {
            readJsonRecord(f) { const b = fs.readFileSync(f); return { value: JSON.parse(b), sha256: sha(b) }; },
            loadConferenceAnalysis({ executionId }) { fullLoads++; return structuredClone(records[executionId]); },
            readerRevisionExecutionId: () => exec2
        }
        : native(name);
    mod._compile(
        fs.readFileSync(formal, 'utf8')
        + '\nmodule.exports.__test = { isCurrentOrVerifiedDescendant, withMaintenanceSynchronousColdRead };',
        formal
    );
    const { isCurrentOrVerifiedDescendant, withMaintenanceSynchronousColdRead } = mod.exports.__test;
    const batch = { analysisRoot: dir, processDirectory: dir, m: { processId: '33333333-3333-4333-8333-333333333333' } };
    const adopted = { executionId: exec1, analysisFileSha256: a1, runFileSha256: r1, sourceFileSha256: s1 };
    const item = { paperId, analysisRunId: exec2, analysisProof: { analysisSha256: a2 } };

    // First call traverses full chain (2 full loads); subsequent calls hit pin cache (0 additional full loads)
    withMaintenanceSynchronousColdRead(() => {
        assert.equal(isCurrentOrVerifiedDescendant(batch, item, adopted), true);
        assert.equal(isCurrentOrVerifiedDescendant(batch, item, adopted), true);
        assert.equal(isCurrentOrVerifiedDescendant(batch, item, adopted), true);
    }, 'indirect-scope');
    assert.equal(fullLoads, 2);

    // Same-size mutation with restored mtime on intermediate reader-revision.json must fail at exit fence!
    const revFile = path.join(d2, 'reader-revision.json');
    const origBytes = fs.readFileSync(revFile);
    const st = fs.statSync(revFile);
    assert.throws(() => withMaintenanceSynchronousColdRead(() => {
        assert.equal(isCurrentOrVerifiedDescendant(batch, item, adopted), true);
        const mutated = Buffer.from(origBytes);
        mutated[mutated.length - 3] ^= 1;
        fs.writeFileSync(revFile, mutated, { mode: 0o600 });
        fs.utimesSync(revFile, st.atime, st.mtime);
        assert.equal(isCurrentOrVerifiedDescendant(batch, item, adopted), true);
    }, 'indirect-tamper'), /indirect descendant chain bytes changed/);
    fs.writeFileSync(revFile, origBytes, { mode: 0o600 });
    assert.equal(fullLoads, 2);
});

test('verifiedParentSeed skips recursive loadConferenceReaderRevision for non-window revisions and rejects corrupt revisions', t => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'parent-seed-peek-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const codec = require('../scripts/lib/protocol-codec');
    const execId = '44444444-4444-4444-8444-444444444444';
    const parentDir = path.join(dir, execId);
    fs.mkdirSync(parentDir);
    const paperId = 'conference:test:2026:conference-paper-id:peek1';
    const revBody = {
        ...codec.recordHeader('conference-reader-source-revision', 'conference-reader-source-revision'),
        executionId: execId, paperId, mode: 'reader-only'
    };
    const revPath = path.join(parentDir, 'reader-revision.json');
    fs.writeFileSync(revPath, JSON.stringify({ ...revBody, revisionSha256: stable(revBody) }), { mode: 0o600 });

    let revisionLoads = 0;
    const formal = path.join(root, 'scripts/lib/conference-reader-review-maintenance.js');
    const mod = new Module(formal, module);
    mod.filename = formal;
    mod.paths = Module._nodeModulePaths(path.dirname(formal));
    const native = mod.require.bind(mod);
    mod.require = name => {
        if (name === './conference-analysis-adapter') {
            return {
                readJsonRecord(f) { const b = fs.readFileSync(f); return { value: JSON.parse(b), sha256: sha(b) }; },
                loadConferenceReaderRevision() { revisionLoads++; return { recoveryWindow: null }; }
            };
        }
        if (name === './conference-reader-publication-evidence') {
            return { replayCanonicalReaderPdfSource: () => Object.freeze({ synthetic: true }) };
        }
        if (name === './conference-analysis-context') {
            return { withConferenceAnalysisSource: (_scope, fn) => fn() };
        }
        if (name === '../analysis-engine') return { hasValidIntegratedApiReaderRecords: () => true };
        if (name === '../deep-analyzer') return { prepareApiReaderRevisionSeed: () => ({ seed: 'ok' }) };
        return native(name);
    };
    mod._compile(fs.readFileSync(formal, 'utf8') + '\nmodule.exports.__test = { verifiedParentSeed };', formal);
    const parent = {
        directory: parentDir,
        run: { executionId: execId, paperId },
        analysis: { papers: [{ id: paperId }] },
        source: { sourceDetails: { text: 'source text' } },
        analysisFileSha256: 'a'.repeat(64), runFileSha256: 'b'.repeat(64), sourceFileSha256: 'c'.repeat(64)
    };
    const preVerifiedPdf = Object.freeze({ preVerified: true });
    assert.deepEqual(mod.exports.__test.verifiedParentSeed(parent, 'feedback', preVerifiedPdf), { seed: 'ok' });
    assert.equal(revisionLoads, 0, 'non-window reader-revision must not recursively loadConferenceReaderRevision');

    // Tampered self-hash on non-window revision must still be rejected
    fs.writeFileSync(revPath, JSON.stringify({ ...revBody, revisionSha256: '0'.repeat(64) }), { mode: 0o600 });
    assert.throws(() => mod.exports.__test.verifiedParentSeed(parent, 'feedback', preVerifiedPdf), /revisionSha256 mismatch/);
});

test('conference_publication_figure_crop_batch.py rejects unsafe workDir and malformed requests', t => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'crop-batch-guard-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.chmodSync(dir, 0o700);
    const linked = path.join(dir, 'sym');
    fs.symlinkSync(dir, linked);
    const inputPath = path.join(dir, 'bad-input.json');
    fs.writeFileSync(inputPath, JSON.stringify({ workDir: linked, maxWorkers: 2, tasks: [] }), { mode: 0o600 });
    const fd = fs.openSync(inputPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const res = child.spawnSync('bash', [
            path.join(root, 'scripts/python-runtime.sh'),
            path.join(root, 'scripts/conference_publication_figure_crop_batch.py'),
            '3'
        ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8', timeout: 30000 });
        assert.notEqual(res.status, 0);
        assert.match(res.stderr, /batch_workdir_unsafe/);
    } finally {
        fs.closeSync(fd);
    }
});

test('publish-conference.py closing fence uses pinned-SHA fast path when unchanged and catches mid-review source/state/maintenance tamper', t => {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pub-closing-fence-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const pyScript = `
import json, os, sys, subprocess
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(${JSON.stringify(root)}) / 'scripts'))
import importlib.util
spec = importlib.util.spec_from_file_location('publish_conference', str(Path(${JSON.stringify(root)}) / 'scripts/publish-conference.py'))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)

tmp = Path(${JSON.stringify(tmp)})
runtime = tmp / 'runtime'
proc_root = runtime / 'conference-processes'
pub_root = runtime / 'conference-publications'
exec_root = runtime / 'conference-analysis-executions'
cid = 'test-2026'
pid = '11111111-1111-4111-8111-111111111111'
bid = '22222222-2222-4222-8222-222222222222'
eid = '33333333-3333-4333-8333-333333333333'

for d in (proc_root / pid / 'review-reader-maintenance' / bid, pub_root / cid / pid, exec_root / eid):
    d.mkdir(parents=True, exist_ok=True)

staged_md = tmp / 'staged.md'
staged_md.write_text('---\\ntitle: "Test"\\ndate: 2026-12-09\\ndraft: false\\n---\\n\\nHello.\\n', encoding='utf-8')
page_sha = M.sha_bytes(staged_md.read_bytes())

(exec_root / eid / 'analysis.json').write_text('{"a":1}\\n', encoding='utf-8')
(exec_root / eid / 'run.json').write_text('{"r":1}\\n', encoding='utf-8')
(exec_root / eid / 'source.json').write_text('{"s":1}\\n', encoding='utf-8')
(proc_root / pid / 'state.json').write_text(json.dumps({
    'processId': pid, 'status': 'complete', 'items': {'paper1': {'analysisRunId': eid}}
}), encoding='utf-8')
(proc_root / pid / 'completion-receipt.json').write_text('{"receipt":1}\\n', encoding='utf-8')
(proc_root / pid / 'review-reader-maintenance' / bid / 'manifest.json').write_text('{"m":1}\\n', encoding='utf-8')

gen = {
    'contract': 'conference-blog-generation-v1', 'version': 2,
    'conferenceId': cid, 'processId': pid,
    'baseHead': 'a' * 40, 'remoteMainBefore': 'a' * 40, 'remoteIdentitySha256': '1' * 64,
    'imageBaseHead': 'b' * 40, 'imageRemoteMainBefore': 'b' * 40, 'imageRemoteIdentitySha256': '2' * 64,
    'completionReceiptSha256': '3' * 64,
    'files': [{'kind': 'paper', 'paperId': 'paper1', 'path': 'content/posts/p1.md',
               'sourcePath': str(staged_md), 'sourceSha256': page_sha, 'size': len(staged_md.read_bytes())}],
    'imageFiles': []
}
gen['generationSha256'] = M.stable(gen)
(pub_root / cid / pid / 'generation.json').write_bytes(M.json_bytes(gen))

repo = tmp / 'blog'
(repo / 'content/posts').mkdir(parents=True)
(repo / 'content/posts/p1.md').write_bytes(staged_md.read_bytes())

calls = []
def fake_validate(c, p, r, i, **kwargs):
    calls.append(kwargs.get('verify_author_sources', True))
    return (gen, {'head': 'a' * 40}, {'head': 'b' * 40})

content_review = {'status': 'passed', 'protocol': 'p', 'pages': [{'path': 'content/posts/p1.md', 'sha256': page_sha, 'passed': True}]}

with mock.patch.object(M, 'RUNTIME', runtime), \\
     mock.patch.object(M, 'PROCESS_ROOT', proc_root), \\
     mock.patch.object(M, 'PUBLICATION_ROOT', pub_root), \\
     mock.patch.object(M, 'validate_generation', side_effect=fake_validate), \\
     mock.patch.object(M, 'require_content_review_runtime'), \\
     mock.patch.object(M, 'load_publish_to_blog', return_value=object()), \\
     mock.patch.object(M, 'content_review_protocol', return_value='p'), \\
     mock.patch.object(M, 'run_hugo', return_value={'status': 'passed'}), \\
     mock.patch.object(M, 'review_pages', return_value=content_review):
    M._review_generation_locked(cid, pid, repo, repo, allow_committed=False)
assert calls == [True, False], f'expected [True, False] verify_author_sources, got {calls}'

# Now mutate maintenance manifest mid-review -> must reject BEFORE writing review.json!
(pub_root / cid / pid / 'review.json').unlink()
def mutate_maint(*args, **kwargs):
    (proc_root / pid / 'review-reader-maintenance' / bid / 'manifest.json').write_text('{"m":2}\\n', encoding='utf-8')
    return content_review

with mock.patch.object(M, 'RUNTIME', runtime), \\
     mock.patch.object(M, 'PROCESS_ROOT', proc_root), \\
     mock.patch.object(M, 'PUBLICATION_ROOT', pub_root), \\
     mock.patch.object(M, 'validate_generation', side_effect=fake_validate), \\
     mock.patch.object(M, 'require_content_review_runtime'), \\
     mock.patch.object(M, 'load_publish_to_blog', return_value=object()), \\
     mock.patch.object(M, 'content_review_protocol', return_value='p'), \\
     mock.patch.object(M, 'run_hugo', return_value={'status': 'passed'}), \\
     mock.patch.object(M, 'review_pages', side_effect=mutate_maint):
    try:
        M._review_generation_locked(cid, pid, repo, repo, allow_committed=False)
        raise AssertionError('expected ConferencePublicationError on mid-review maintenance tamper')
    except M.ConferencePublicationError as exc:
        assert '在审查期间改变' in str(exc), str(exc)
assert not (pub_root / cid / pid / 'review.json').exists()
print('CLOSING_FENCE_OK')
`;
    const res = child.spawnSync('bash', [path.join(root, 'scripts/python-runtime.sh'), '-c', pyScript], {
        cwd: root, encoding: 'utf8', timeout: 30000
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /CLOSING_FENCE_OK/);
});
