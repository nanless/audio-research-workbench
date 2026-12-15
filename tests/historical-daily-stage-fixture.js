'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const sha = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
const now = '2026-09-08T01:00:00.000Z';
const directPageStaging = require('../scripts/lib/historical-direct-page-staging.js');

// 两个发布用例共用脱敏来源和分析夹具。读取真实的隔离注册表、暂存页与汇总。
module.exports = function dailyStageFixture(t, root, blog) {
    const runner = require('../scripts/lib/historical-direct-rewrite-runner.js');
    const directControl = require('../scripts/lib/historical-direct-control.js');
    const engine = require('../scripts/analysis-engine.js');
    const { validAnalysisPaper, validLegacyApiAnalysisPaper } = require('./valid-analysis-fixture.js');

    const sourceRoot = path.join(root, 'sources');
    const executionRoot = path.join(root, 'executions');
    const stagingRoot = path.join(root, 'staging');
    const registryRoot = path.join(root, 'registries');
    const publicationMetadataRoot = path.join(root, 'pub-meta');
    const aggregateRoot = path.join(root, 'aggregates');
    const captured = new Map();
    const capture = async ({ arxivId, generation }) => {
        const text = `Title ${arxivId}\nAbstract\n${'Exact text. '.repeat(10)}\nKeywords: speech\n1 Introduction\nIn our evaluation on the LibriSpeech test set, our model reduces WER from 10.2% to 9.8% compared with the baseline.`;
        const pdfBytes = Buffer.from(`%PDF-1.4\n${arxivId}\n%%EOF\n`);
        const structuredArtifacts = { version: 1, tables: [], formulas: [], figures: [], flattenedTextSha256: sha(text) };
        structuredArtifacts.payloadSha256 = sha(JSON.stringify(structuredArtifacts));
        const rec = {
            arxivId, generation, sourceManifestSha256: sha(`m:${arxivId}`), text,
            runtimeDetails: { paperId: `arxiv:${arxivId}`, source: 'html', sourceId: arxivId, text, imageInfos: [],
                structuredArtifacts, htmlAvailability: 'available', htmlAttempts: 1, warnings: [] },
            manifest: { text: { responseSha256: sha(text), source: 'html', sourceId: arxivId }, pdf: { responseSha256: sha(pdfBytes) } }
        };
        captured.set(arxivId, rec);
        return rec;
    };
    const readPublicationMetadata = ({ arxivId, generation }) => {
        const s = captured.get(arxivId);
        const abstract = `Official abstract for ${arxivId}.`;
        const snapshot = runner.stableHash({ paperId: s.runtimeDetails.paperId, source: s.runtimeDetails.source,
            sourceId: s.runtimeDetails.sourceId, textSha256: sha(s.runtimeDetails.text), structuredArtifacts: s.runtimeDetails.structuredArtifacts });
        return {
            abstract, authors: ['Author One'], sourceManifestSha256: s.sourceManifestSha256,
            sourceSnapshotSha256: snapshot, sourceTextSha256: sha(s.runtimeDetails.text),
            proof: {
                contract: 'historical-arxiv-publication-metadata-v1', paperId: `arxiv:${arxivId}`,
                manifestSha256: sha('sm'), atomResponseSha256: sha('atom'), metadataRecordSha256: sha('meta'),
                abstractSha256: sha(abstract), entryVersion: 1, entryUpdatedAt: '2026-01-01T00:00:00.000Z',
                publishedAt: '2025-12-31T00:00:00.000Z', sourceCapturedAt: '2026-01-02T00:00:00.000Z',
                sourceEarliestCapturedAt: '2026-01-02T00:00:00.000Z', sourceLatestCapturedAt: '2026-01-02T00:00:00.000Z',
                observedAt: '2026-01-03T00:00:00.000Z', sourceId: arxivId, querySourceId: arxivId,
                sourceName: `https://export.arxiv.org/api/query?id_list=${arxivId}&max_results=1`,
                sourceManifestSha256: s.sourceManifestSha256, sourceSnapshotSha256: snapshot,
                sourceTextSha256: sha(s.runtimeDetails.text), generation
            }
        };
    };
    const freshArxiv = require('../scripts/lib/fresh-arxiv-rewrite-source.js');
    t.mock.method(freshArxiv, 'readFreshArxivRewriteSource', args => structuredClone(captured.get(args.arxivId)));
    t.mock.method(runner, 'replayHistoricalReaderPdfSourceForStaging', args => ({
        sourceDetails: captured.get(args.item.route.arxivId).runtimeDetails
    }));
    const rendererSha256 = directPageStaging.currentRendererImplementationSha256();
    t.mock.method(directPageStaging, 'currentRendererImplementationSha256', () => rendererSha256);

    const analysisCalls = [];
    async function stage(plan, paperIds) {
        directControl.loadOrCreateSourceStatus({ sourceRoot, plan, generation: 1, apply: true, now });
        for (const item of plan.queue) {
            directControl.updateSourceStatus({ sourceRoot, plan, generation: 1, event: { paperId: item.paperId, status: 'ready' }, now });
        }
        const runRes = await runner.runDirectRewrite({
            apply: true, plan, blogRoot: blog, registryRoot, executionRoot, stagingRoot,
            freshArxivSourceRoot: sourceRoot, publicationMetadataRoot,
            freshArxivFailureHandoffRoot: path.join(root, 'handoffs'), queue: 'arxiv', arxivGeneration: 1,
            paperIds
        }, {
            captureFreshArxivRewriteSource: capture,
            assertPublicationMetadataReady: () => {},
            readPublicationMetadata,
            rendererImplementationSha256: () => rendererSha256,
            renderDirectPage: packet => ({ markdown: `---\ndate: ${packet.cohortDate}\n---\n${packet.paper.apiReaderArticle}`, assets: [] }),
            analyze: async ({ item, sourceDescriptor, sourceDetails }) => {
                analysisCalls.push(item.paperId);
                const paper = validLegacyApiAnalysisPaper(item.route.arxivId);
                const cur = validAnalysisPaper(item.route.arxivId);
                paper.analysisManifest.stages.taxonomySeal = cur.analysisManifest.stages.taxonomySeal;
                paper.analysisManifest.stages.coreSummaryRepair = cur.analysisManifest.stages.coreSummaryRepair;
                paper.analysisManifest.contracts.taxonomy = cur.analysisManifest.contracts.taxonomy;
                paper.analysisManifest.contracts.coreSummary = cur.analysisManifest.contracts.coreSummary;
                for (const f of ['coreSummaryInputAnalysisSha256', 'inputCoreSummarySha256', 'outputCoreSummarySha256']) {
                    paper.analysisManifest.stages.scoringAudit[f] = cur.analysisManifest.stages.scoringAudit[f];
                }
                const prov = runner.buildDirectSourceRecord(item, sourceDescriptor);
                paper.directPaperId = item.paperId; paper.title = `Fresh ${item.paperId}`; paper.sourceSha256 = prov.sourceSha256;
                paper.freshRewriteProvenance = prov; paper.analysisManifest.freshRewriteProvenance = structuredClone(prov);
                paper.analysisManifest.sourceAcquisition = { analysisSource: sourceDetails.source, sourceId: sourceDetails.sourceId,
                    sourceTextChars: sourceDetails.text.length, usedTextChars: sourceDetails.text.length, fullTextChars: sourceDetails.text.length,
                    fullTextAvailable: true, truncated: false, sourceSha256: prov.sourceSha256, usedTextSha256: prov.sourceSha256,
                    structuredArtifactsSha256: prov.structuredArtifactsSha256, htmlAttempts: 1, warnings: [] };
                const ai = paper.apiReaderAuthors.identity;
                ai.sourceTextSha256 = prov.sourceSha256; ai.metadataSha256 = runner.stableHash(paper.authors);
                ai.authors[0].nameBinding.metadataSha256 = ai.metadataSha256;
                ai.authors[0].affiliationBindings[0].sourceTextSha256 = prov.sourceSha256;
                paper.apiReaderAuthors.sourceDomSha256 = prov.sourceSha256;
                paper.apiReaderAuthors.identitySha256 = runner.stableHash(ai);
                paper.apiReaderResources.sourceTextSha256 = prov.sourceSha256;
                paper.apiReaderResources.identitySha256 = runner.stableHash({ contract: paper.apiReaderResources.contract,
                    sourceTextSha256: prov.sourceSha256, resources: paper.apiReaderResources.resources });
                Object.assign(paper.analysisManifest.stages.apiReaderArticle, {
                    readerAuthorsSha256: runner.stableHash(paper.apiReaderAuthors),
                    readerAuthorIdentitySha256: paper.apiReaderAuthors.identitySha256,
                    resourceIdentitySha256: paper.apiReaderResources.identitySha256,
                    sourceBindingsSourceTextSha256: prov.sourceSha256,
                    structuredArtifactsSha256: prov.structuredArtifactsSha256
                });
                paper.analysisManifest.stages.openSourceScan.resourceEvidenceSha256 = paper.apiReaderResources.identitySha256;
                assert.equal(engine.isSuccessfulAnalysisRecord(paper), true);
                return paper;
            }
        });
        assert.equal(runRes.status, 'complete');
        return runRes;
    }
    return { stage, analysisCalls, readPublicationMetadata, rendererSha256,
        roots: { stagingRoot, executionRoot, aggregateRoot, freshArxivSourceRoot: sourceRoot, publicationMetadataRoot } };
};
