'use strict';
// Regression tests for the recovery path after a controlled operator core
// summary correction is adopted. Each helper is loaded from the real production
// module (only extra exports are appended to a private compiled copy).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function loadInternal(relative, names) {
    const filename = path.join(root, relative);
    const code = fs.readFileSync(filename, 'utf8') + '\nmodule.exports.__test = { ' + names.join(', ') + ' };\n';
    const m = new Module(filename, module);
    m.filename = filename;
    m.paths = Module._nodeModulePaths(path.dirname(filename));
    m._compile(code, filename);
    return m.exports.__test;
}

test('保留完成凭证投影：core child 沿父执行/previousBindings 投影；错误父/子CAS或非法采纳拒绝', () => {
    const retained = loadInternal('scripts/lib/conference-retained-source-replay.js', ['completionItemProjections']);
    const childId = crypto.randomUUID(), parentId = crypto.randomUUID();
    const paperId = 'conference:eusipco:2026:conference-paper-id:0000001';
    const childSha = 'a'.repeat(64), parentSha = 'b'.repeat(64);
    const sourceProof = { pdfSha256: '1'.repeat(64), textSha256: '2'.repeat(64) };
    const fixtures = {
        [childId]: { analysisFileSha256: childSha, analysis: { status: 'complete', papers: [] },
            run: { executionId: childId, paperId, status: 'complete',
                completionReceipt: { receiptSha256: 'c'.repeat(64) }, sourceSnapshotSha256: 'd'.repeat(64) } },
        [parentId]: { analysisFileSha256: parentSha, analysis: { status: 'complete', papers: [] },
            run: { executionId: parentId, paperId, status: 'complete',
                completionReceipt: { receiptSha256: 'e'.repeat(64) }, sourceSnapshotSha256: 'f'.repeat(64) } }
    };
    const deps = { adapter: { loadConferenceAnalysis: ({ executionId }) => fixtures[executionId] },
        files: { conferenceAnalysisDir: '/unused' } };
    const makeItem = () => ({ paperId, analysisRunId: childId, sourceProof, analysisProof: { analysisSha256: childSha },
        coreSummaryCorrectionAdoption: { newApiRequests: 0, previousExecutionId: parentId,
            parentAnalysisFileSha256: parentSha, manifestSha256: '9'.repeat(64), previousBindings: {} } });
    const projected = retained.completionItemProjections(makeItem(), deps);
    assert.equal(projected.length, 2);
    assert.equal(projected[0].analysisRunId, childId);
    assert.equal(projected[0].analysisProof.analysisSha256, childSha);
    assert.deepEqual(projected[1], { paperId, analysisRunId: parentId, sourceProof,
        analysisProof: { analysisSha256: parentSha, completionReceiptSha256: 'e'.repeat(64),
            sourceSnapshotSha256: 'f'.repeat(64) } });
    // Negative: current child no longer matches its recorded analysis SHA.
    const wrongChild = makeItem(); wrongChild.analysisProof.analysisSha256 = '0'.repeat(64);
    assert.throws(() => retained.completionItemProjections(wrongChild, deps), /受控核心修正子执行与当前成员分析凭证不一致/);
    // Negative: archived parent is not a complete member with the recorded SHA.
    const wrongParent = makeItem(); wrongParent.coreSummaryCorrectionAdoption.parentAnalysisFileSha256 = '0'.repeat(64);
    assert.throws(() => retained.completionItemProjections(wrongParent, deps), /受控核心修正原父执行完成凭证不闭合/);
    // Negative: malformed adoption cannot borrow a core projection.
    const badAdoption = makeItem(); delete badAdoption.coreSummaryCorrectionAdoption.manifestSha256;
    assert.throws(() => retained.completionItemProjections(badAdoption, deps), /受控核心修正采纳记录不合法/);
});

test('保留抽取重放：core child 仅在 native 计划且三类字节SHA同旧证明时接受同字节提升计划凭证', () => {
    const extractionPath = require.resolve('../scripts/lib/conference-extraction-receipt');
    const realExtraction = require('../scripts/lib/conference-extraction-receipt');
    const savedCache = require.cache[extractionPath];
    const paperId = 'conference:eusipco:2026:conference-paper-id:0000002';
    const snapshot = {
        verification: { requestSha256: '1'.repeat(64), receiptSha256: '2'.repeat(64), verificationSha256: '3'.repeat(64) },
        receipt: { receiptSha256: '4'.repeat(64) }, text: { sha256: '5'.repeat(64) },
        artifacts: { sha256: '6'.repeat(64) }, pdf: { sha256: '7'.repeat(64) }, metadata: { sha256: '8'.repeat(64) }
    };
    const receiptBody = { paperId, sourceIdentity: 'identity-1', extractor: { name: 'legacy-stub' } };
    const receipt = { ...receiptBody, receiptSha256: 'f'.repeat(64) };
    const loaded = { value: receipt, sha256: 'e'.repeat(64) };
    // The receipt body hash must equal its declared receiptSha256 for the stub path.
    delete receipt.receiptSha256;
    receipt.receiptSha256 = require('../scripts/lib/conference-process').stableHash(receiptBody);
    let retained;
    try {
        require.cache[extractionPath] = { id: extractionPath, filename: extractionPath, loaded: true,
            exports: { ...realExtraction, loadExtractionHandle: () => ({}),
                extractionHandleSnapshot: () => snapshot } };
        retained = loadInternal('scripts/lib/conference-retained-source-replay.js', ['verifyRetainedExtraction']);
    } finally {
        if (savedCache) require.cache[extractionPath] = savedCache;
        else delete require.cache[extractionPath];
    }
    const bound = { paperId, sourceIdentity: 'identity-1', extractionReceiptName: 'fixture.json',
        extractionReceiptFileSha256: loaded.sha256, extractionReceiptSha256: receipt.receiptSha256,
        extractionVerificationSha256: snapshot.verification.verificationSha256,
        metadataSha256: snapshot.metadata.sha256, pdfSha256: snapshot.pdf.sha256,
        textSha256: snapshot.text.sha256, artifactsSha256: snapshot.artifacts.sha256 };
    const nativeProof = { requestSha256: snapshot.verification.requestSha256, receiptSha256: snapshot.receipt.receiptSha256,
        verificationSha256: snapshot.verification.verificationSha256, textSha256: snapshot.text.sha256,
        artifactsSha256: snapshot.artifacts.sha256, pdfSha256: snapshot.pdf.sha256 };
    const oldPromotedProof = { ...nativeProof, requestSha256: 'a'.repeat(64),
        receiptSha256: 'b'.repeat(64), verificationSha256: 'c'.repeat(64) };
    const deps = { files: { conferenceStagingSourceDir: path.join(os.tmpdir(), 'unused-core-source') },
        ledger: { readRegularJson: () => loaded } };
    const item = { paperId, sourceIdentity: 'identity-1', sourceProof: oldPromotedProof,
        coreSummaryCorrectionAdoption: { manifestSha256: '9'.repeat(64) } };
    // Positive: core child bound to native plan, same PDF/text/artifacts bytes as old proof.
    assert.doesNotThrow(() => retained.verifyRetainedExtraction(item, bound, deps, { allowCorePromotedPlan: true }));
    // Negative: ordinary (non-core) item cannot use this allowance.
    const ordinary = { paperId, sourceIdentity: 'identity-1', sourceProof: oldPromotedProof };
    assert.throws(() => retained.verifyRetainedExtraction(ordinary, bound, deps, { allowCorePromotedPlan: true }),
        /原会议抽取文件与原成员、暂存凭证的逐项 SHA 不一致/);
    // Negative: any PDF/text/artifacts byte SHA differs from the archived proof.
    for (const key of ['pdfSha256', 'textSha256', 'artifactsSha256']) {
        const tampered = { ...item, sourceProof: { ...oldPromotedProof, [key]: '0'.repeat(64) } };
        assert.throws(() => retained.verifyRetainedExtraction(tampered, bound, deps, { allowCorePromotedPlan: true }),
            /原会议抽取文件与原成员、暂存凭证的逐项 SHA 不一致/);
    }
    // Negative: child binding is not the current native plan receipt.
    assert.throws(() => retained.verifyRetainedExtraction(item, bound, deps, { allowCorePromotedPlan: false }),
        /原会议抽取文件与原成员、暂存凭证的逐项 SHA 不一致/);
    // Negative: native verification/metadata no longer match the bound extraction.
    const badBound = { ...bound, extractionVerificationSha256: '0'.repeat(64) };
    assert.throws(() => retained.verifyRetainedExtraction(item, badBound, deps, { allowCorePromotedPlan: true }),
        /原会议抽取文件与原成员、暂存凭证的逐项 SHA 不一致/);
    const badMeta = { ...bound, metadataSha256: '0'.repeat(64) };
    assert.throws(() => retained.verifyRetainedExtraction(item, badMeta, deps, { allowCorePromotedPlan: true }),
        /原会议抽取文件与原成员、暂存凭证的逐项 SHA 不一致/);
});

test('Reader维护后代校验：带来源证明的core child为已验证后代；无core标记/篡改来源或清单拒绝', () => {
    const maintenance = loadInternal('scripts/lib/conference-reader-review-maintenance.js', ['isCurrentOrVerifiedDescendant']);
    // Resolve macOS /var -> /private/var: production privateFile checks reject
    // any symlink component in the sealed manifest path.
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'core-descendant-')));
    const adapterPath = require.resolve('../scripts/lib/conference-analysis-adapter');
    const savedCache = require.cache[adapterPath];
    try {
        fs.chmodSync(tmp, 0o700);
        const manifestFile = path.join(tmp, 'manifest.json');
        fs.writeFileSync(manifestFile, Buffer.from('{"contract":"fixture"}\n'), { mode: 0o600 });
        const manifestSha = sha(fs.readFileSync(manifestFile));
        const childId = crypto.randomUUID(), parentId = crypto.randomUUID();
        const paperId = 'conference:eusipco:2026:conference-paper-id:0000003';
        const childSha = 'a'.repeat(64), parentSha = 'b'.repeat(64);
        const childPaper = { id: paperId, source: 'conference', analysisManifest: { stages: { coreSummaryRepair: {
            status: 'complete', executionKind: 'operator', model: 'operator-local', protocol: 'local_operator',
            newApiRequests: 0, conferenceCoreSummaryCorrection: { executionId: childId, parentExecutionId: parentId,
                parentAnalysisFileSha256: parentSha, manifestSha256: manifestSha,
                beforeSummarySha256: 'c'.repeat(64), afterSummarySha256: 'd'.repeat(64) } } } } };
        const fixtures = {
            [childId]: { directory: path.join(tmp, 'child'), analysisFileSha256: childSha,
                runFileSha256: '8'.repeat(64), sourceFileSha256: '9'.repeat(64),
                run: { executionId: childId, paperId, status: 'complete' }, analysis: { status: 'complete', papers: [childPaper] } },
            [parentId]: { directory: path.join(tmp, 'parent'), analysisFileSha256: parentSha,
                runFileSha256: 'e'.repeat(64), sourceFileSha256: 'f'.repeat(64),
                run: { executionId: parentId, paperId, status: 'complete' }, analysis: { status: 'complete', papers: [] } }
        };
        require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true,
            exports: { loadConferenceAnalysis: ({ executionId }) => fixtures[executionId] } };
        const adopted = { executionId: parentId, analysisFileSha256: parentSha,
            runFileSha256: 'e'.repeat(64), sourceFileSha256: 'f'.repeat(64) };
        const batch = { analysisRoot: '/unused' };
        const makeItem = () => ({ paperId, analysisRunId: childId, analysisProof: { analysisSha256: childSha },
            coreSummaryCorrectionAdoption: { newApiRequests: 0, previousExecutionId: parentId,
                parentAnalysisFileSha256: parentSha, manifestSha256: manifestSha, previousItemSha256: '1'.repeat(64),
                previousStateSha256: '2'.repeat(64), manifestFile, beforeSummarySha256: 'c'.repeat(64),
                afterSummarySha256: 'd'.repeat(64), previousBindings: {} } });
        assert.equal(maintenance.isCurrentOrVerifiedDescendant(batch, makeItem(), adopted), true);
        // Negative: an unmarked child executing outside the adopted Reader lineage is not accepted.
        const ordinary = makeItem(); delete ordinary.coreSummaryCorrectionAdoption;
        assert.equal(maintenance.isCurrentOrVerifiedDescendant(batch, ordinary, adopted), false);
        // Negative: provenance no longer names the exact recorded manifest.
        const badProof = makeItem(); badProof.coreSummaryCorrectionAdoption.manifestSha256 = '0'.repeat(64);
        assert.throws(() => maintenance.isCurrentOrVerifiedDescendant(batch, badProof, adopted),
            /core summary operator descendant provenance/);
        // Negative: the stored correction manifest bytes changed after adoption.
        fs.writeFileSync(manifestFile, Buffer.from('{"contract":"tampered"}\n'), { mode: 0o600 });
        assert.throws(() => maintenance.isCurrentOrVerifiedDescendant(batch, makeItem(), adopted),
            /core summary operator manifest changed/);
    } finally {
        if (savedCache) require.cache[adapterPath] = savedCache; else delete require.cache[adapterPath];
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Reader维护后代校验：core child之上叠两层Reader维护子稿仍逐层剥Reader边再验core来源', () => {
    const maintenance = loadInternal('scripts/lib/conference-reader-review-maintenance.js', ['isCurrentOrVerifiedDescendant']);
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'core-descendant-nested-')));
    const adapterPath = require.resolve('../scripts/lib/conference-analysis-adapter');
    const savedCache = require.cache[adapterPath];
    try {
        fs.chmodSync(tmp, 0o700);
        const manifestFile = path.join(tmp, 'manifest.json');
        fs.writeFileSync(manifestFile, Buffer.from('{"contract":"fixture"}\n'), { mode: 0o600 });
        const manifestSha = sha(fs.readFileSync(manifestFile));
        const newReaderId = crypto.randomUUID(), midReaderId = crypto.randomUUID();
        const coreChildId = crypto.randomUUID(), priorId = crypto.randomUUID();
        const paperId = 'conference:eusipco:2026:conference-paper-id:0000271';
        const shaOf = c => c.repeat(64);
        const newSha = shaOf('a'), midSha = shaOf('b'), coreSha = shaOf('c'), priorSha = shaOf('d');
        const dirOf = id => path.join(tmp, id);
        for (const id of [newReaderId, midReaderId, coreChildId, priorId]) fs.mkdirSync(dirOf(id), { mode: 0o700 });
        const revNew = { contract: 'conference-reader-source-revision', executionId: newReaderId,
            parentExecutionId: midReaderId, parentAnalysisFileSha256: midSha };
        const revMid = { contract: 'conference-reader-source-revision', executionId: midReaderId,
            parentExecutionId: coreChildId, parentAnalysisFileSha256: coreSha };
        fs.writeFileSync(path.join(dirOf(midReaderId), 'reader-revision.json'), JSON.stringify(revMid), { mode: 0o600 });
        const corePaper = { id: paperId, analysisManifest: { stages: { coreSummaryRepair: {
            status: 'complete', executionKind: 'operator', model: 'operator-local', protocol: 'local_operator',
            newApiRequests: 0, conferenceCoreSummaryCorrection: { executionId: coreChildId,
                parentExecutionId: priorId, parentAnalysisFileSha256: priorSha, manifestSha256: manifestSha,
                beforeSummarySha256: shaOf('e'), afterSummarySha256: shaOf('f') } } } } };
        const fixtures = {
            [coreChildId]: { directory: dirOf(coreChildId), analysisFileSha256: coreSha,
                runFileSha256: shaOf('1'), sourceFileSha256: shaOf('2'),
                run: { executionId: coreChildId, paperId, status: 'complete' },
                analysis: { status: 'complete', papers: [corePaper] } },
            [priorId]: { directory: dirOf(priorId), analysisFileSha256: priorSha,
                runFileSha256: shaOf('3'), sourceFileSha256: shaOf('4'),
                run: { executionId: priorId, paperId, status: 'complete' },
                analysis: { status: 'complete', papers: [] } }
        };
        const readerIdentity = ({ executionId }) => executionId === newReaderId
            ? { revision: revNew, parent: fixtures[midReaderId], run: { status: 'complete' },
                analysis: { status: 'complete' }, analysisFileSha256: newSha }
            : { revision: revMid, parent: fixtures[coreChildId], run: { status: 'complete' },
                analysis: { status: 'complete' }, analysisFileSha256: midSha };
        fixtures[midReaderId] = { directory: dirOf(midReaderId), analysisFileSha256: midSha,
            runFileSha256: shaOf('5'), sourceFileSha256: shaOf('6'),
            run: { executionId: midReaderId, paperId, status: 'complete' },
            analysis: { status: 'complete', papers: [] } };
        fixtures[newReaderId] = { directory: dirOf(newReaderId), analysisFileSha256: newSha,
            runFileSha256: shaOf('7'), sourceFileSha256: shaOf('8'),
            run: { executionId: newReaderId, paperId, status: 'complete' },
            analysis: { status: 'complete', papers: [] } };
        require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true,
            exports: { loadConferenceAnalysis: ({ executionId }) => fixtures[executionId],
                loadConferenceReaderRevisionIdentity: readerIdentity,
                readJsonRecord: filename => { const bytes = fs.readFileSync(filename);
                    return { value: JSON.parse(bytes.toString()), sha256: sha(bytes) }; } } };
        const adopted = { executionId: priorId, analysisFileSha256: priorSha,
            runFileSha256: shaOf('3'), sourceFileSha256: shaOf('4') };
        const makeItem = () => ({ paperId, analysisRunId: newReaderId,
            analysisProof: { analysisSha256: newSha }, readerRevision: revNew,
            textMaintenanceAdoption: { previousExecutionId: midReaderId },
            coreSummaryCorrectionAdoption: { newApiRequests: 0, previousExecutionId: priorId,
                parentAnalysisFileSha256: priorSha, manifestSha256: manifestSha,
                previousItemSha256: shaOf('9'), previousStateSha256: shaOf('0'),
                manifestFile, beforeSummarySha256: shaOf('e'), afterSummarySha256: shaOf('f'),
                previousBindings: {} } });
        assert.equal(maintenance.isCurrentOrVerifiedDescendant({ analysisRoot: '/unused' }, makeItem(), adopted), true);
        // Negative: self-declared inherited core provenance must still name the real operator child.
        const badCore = makeItem();
        badCore.analysisRunId = midReaderId;
        badCore.analysisProof = { analysisSha256: midSha };
        badCore.readerRevision = revMid;
        fs.writeFileSync(path.join(dirOf(coreChildId), 'reader-revision.json'), JSON.stringify(revMid), { mode: 0o600 });
        assert.throws(() => maintenance.isCurrentOrVerifiedDescendant({ analysisRoot: '/unused' }, badCore, adopted),
            /latest maintenance child revision\/analysis CAS/);
    } finally {
        if (savedCache) require.cache[adapterPath] = savedCache; else delete require.cache[adapterPath];
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
