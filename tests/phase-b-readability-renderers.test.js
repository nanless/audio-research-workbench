'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    normalizeReaderProseFormatting,
    normalizeMarkdownEmphasisAndPunctuation
} = require('../scripts/lib/reader-prose-normalization.js');
const confPost = require('../scripts/lib/conference-postprocess.js');
const tagCatalogApi = require('../scripts/lib/tag-catalog.js');
const resourceBinding = require('../scripts/lib/reader-resource-binding.js');
const { validAnalysisPaper, validAnalysisText } = require('./valid-analysis-fixture.js');

const TAG_CATALOG_PATH = path.resolve(__dirname, '../config/tag-catalog.json');
const WEAK = { fullText: 'weak', tables: 'unavailable', formulas: 'unavailable', figures: 'unavailable' };
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

// ═══════════════════════════════════════════════════════
// Area 1: reader-prose-normalization.js
// ═══════════════════════════════════════════════════════

test('Area 1: opt-in strict prose normalization preserves openers, spaces bold closers, and keeps default legacy cold-replay intact', () => {
    const input = [
        '**扩散先验：** 模型在音频建模中引入 *轻量适配器* 与 ~~旧版基线~~，并保持 _关键假设_ 不变。',
        '这是**关键发现**：在 16kHz 下，**声学特征**与 *语义对齐*协同工作，**扩散先验**16kHz 指标提升。',
        '保留既有记号：GatherMOS-ZS*中的对照更严格，运行 bellplay~环境。'
    ].join('\n\n');
    const out = normalizeReaderProseFormatting(input, [], { strictMarkdownEmphasisAndPunct: true });
    assert.ok(out.includes('**扩散先验：**'), `must not insert space after **: ${out}`);
    assert.ok(!out.includes('** 扩散先验'), `must not break bold opener: ${out}`);
    assert.ok(out.includes('*轻量适配器*'), `must not break italic opener: ${out}`);
    assert.ok(!out.includes('* 轻量适配器'), `must not insert space inside italic: ${out}`);
    assert.ok(out.includes('~~旧版基线~~'), `must not break strikethrough: ${out}`);
    assert.ok(!out.includes('~~ 旧版基线'), `must not insert space inside strikethrough: ${out}`);
    assert.ok(out.includes('_关键假设_'), `must not break underscore emphasis: ${out}`);
    assert.ok(out.includes('**关键发现**：'), `must keep bold closing adjacent to CJK colon: ${out}`);
    // Blocker #2: bold/italic closers followed by Han/Latin/digits must receive a space for markdown_hugo_gate.
    assert.ok(out.includes('**声学特征** 与'), `must add space after bold closer before CJK: ${out}`);
    assert.ok(out.includes('*语义对齐* 协同工作'), `must add space after italic closer before CJK: ${out}`);
    assert.ok(out.includes('**扩散先验** 16 kHz'), `must add space after bold closer before digits: ${out}`);
    assert.ok(out.includes('GatherMOS-ZS* 中的对照更严格'), `preserve non-italic suffix asterisk spacing: ${out}`);
    assert.ok(out.includes('bellplay~ 环境'), `preserve ASCII-attached tilde spacing: ${out}`);

    // Default mode without opt-in preserves legacy cold-replay bytes.
    const legacy = normalizeReaderProseFormatting('**语义锚点1 × 声学证据1：** 内容');
    assert.equal(legacy, '** 语义锚点 1 × 声学证据 1：** 内容');
});

test('Area 1: strict punctuation cleanup strips stray full-width spaces while protecting code, URLs, math, tables, blockquotes, and verbatim lines', () => {
    const input = [
        '对比 SoundStream 、 EnCodec ， 以及 DAC 。 详情见 （ 原文表 1 ） 与 《 音频综述 》 、 【 附录 A 】 ； 参考 ： “ 统一框架 ” 。',
        '',
        '> （注） 引用块里的 SoundStream 、 EnCodec 保持原样。',
        '',
        '原文：SoundStream 、 EnCodec （ 逐字保留 ）',
        '口语转录：A 、 B ， C',
        '',
        '行内代码 `SoundStream 、 EnCodec` 与公式 \\( x 、 y \\) 及 \\[ a ， b \\] 以及链接 https://example.org/a/b 不被改写。',
        '',
        '```python',
        '# 代码块内的 SoundStream 、 EnCodec （ 保留 ）',
        'label = "A 、 B ， C"',
        '```',
        '',
        '| 模型 | 备注 |',
        '|---|---|',
        '| SoundStream | 与 EnCodec 、 DAC 对比 |'
    ].join('\n');
    for (const out of [
        normalizeReaderProseFormatting(input, [], { strictMarkdownEmphasisAndPunct: true }),
        normalizeMarkdownEmphasisAndPunctuation(input)
    ]) {
        assert.ok(out.includes('对比 SoundStream、EnCodec，以及 DAC。详情见（原文表 1）与《音频综述》、【附录 A】；参考：“统一框架”。'),
            `unexpected prose punctuation cleanup:\n${out}`);
        assert.ok(out.includes('> （注） 引用块里的 SoundStream 、 EnCodec 保持原样。'),
            `blockquote prefix and contents must stay untouched:\n${out}`);
        assert.ok(out.includes('原文：SoundStream 、 EnCodec （ 逐字保留 ）'),
            `verbatim 原文 line must stay untouched:\n${out}`);
        assert.ok(out.includes('口语转录：A 、 B ， C'),
            `verbatim 口语转录 line must stay untouched:\n${out}`);
        assert.ok(out.includes('`SoundStream 、 EnCodec`'), 'inline code must stay untouched');
        assert.ok(out.includes('\\( x 、 y \\)'), 'inline LaTeX math must stay untouched');
        assert.ok(out.includes('\\[ a ， b \\]'), 'display LaTeX math must stay untouched');
        assert.ok(out.includes('# 代码块内的 SoundStream 、 EnCodec （ 保留 ）'), 'fenced code block must stay untouched');
        assert.ok(out.includes('label = "A 、 B ， C"'), 'fenced code string must stay untouched');
        assert.ok(out.includes('| SoundStream | 与 EnCodec、DAC 对比 |'), 'table pipes kept valid while inner CJK punct cleaned');
    }
});

// ═══════════════════════════════════════════════════════
// Area 3: conference-postprocess.js
// ═══════════════════════════════════════════════════════

test('Area 3: md() preserves inline hyphens and decimal dots while escaping genuine Markdown syntax', () => {
    assert.equal(confPost.md('AU-Harness'), 'AU-Harness');
    assert.equal(confPost.md('1.67'), '1.67');
    assert.equal(confPost.md('Qwen2.5-Omni v1.0'), 'Qwen2.5-Omni v1.0');
    // Genuine Markdown syntax triggers remain escaped.
    assert.equal(confPost.md('A | B'), 'A \\| B');
    assert.equal(confPost.md('[link]'), '\\[link\\]');
    assert.equal(confPost.md('*bold* _em_ `code`'), '\\*bold\\* \\_em\\_ \\`code\\`');
    assert.equal(confPost.md('<tag> $10 #1'), '\\<tag\\> \\$10 \\#1');
    assert.equal(confPost.md('Title (2026)'), 'Title &#40;2026&#41;');
});

test('Area 3: withConferenceBlogBasePath prepends basePath idempotently and respects env override', () => {
    const prev = process.env.PAPER_DIGEST_BLOG_BASE_PATH;
    try {
        delete process.env.PAPER_DIGEST_BLOG_BASE_PATH;
        assert.equal(confPost.withConferenceBlogBasePath('/posts/foo/'), '/audio-research-portal/posts/foo/');
        assert.equal(
            confPost.withConferenceBlogBasePath('/audio-research-portal/posts/foo/'),
            '/audio-research-portal/posts/foo/'
        );
        assert.equal(confPost.withConferenceBlogBasePath('https://example.org/posts/foo/'), 'https://example.org/posts/foo/');

        process.env.PAPER_DIGEST_BLOG_BASE_PATH = '/custom-portal/';
        assert.equal(confPost.withConferenceBlogBasePath('/posts/foo/'), '/custom-portal/posts/foo/');

        process.env.PAPER_DIGEST_BLOG_BASE_PATH = '';
        assert.equal(confPost.withConferenceBlogBasePath('/posts/foo/'), '/posts/foo/');
    } finally {
        if (prev === undefined) delete process.env.PAPER_DIGEST_BLOG_BASE_PATH;
        else process.env.PAPER_DIGEST_BLOG_BASE_PATH = prev;
    }
});

test('Area 3: conference aggregate prepends basePath, formats scores with .toFixed(1), caps Top-10 directions, collapses verbose sections, and omits card scoringBlock', t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'phase-b-conf-agg-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const catalog = tagCatalogApi.loadTagCatalog(TAG_CATALOG_PATH);
    const activeTasks = catalog.concepts.filter(c => c.status === 'active' && c.facet === 'task').slice(0, 12);
    assert.equal(activeTasks.length, 12, 'tag catalog must have at least 12 active task concepts');

    const runs = new Map();
    const executionIds = [];
    for (let i = 0; i < 12; i += 1) {
        const idx = i + 1;
        const hex = String(idx).padStart(2, '0');
        const executionId = `00000000-0000-4000-8000-0000000000${hex}`;
        executionIds.push(executionId);
        const taskTag = `#${activeTasks[i].preferredLabel.zh}`;
        const paperId = `conference:icassp:2026:icassp-arnumber:${200 + idx}`;
        // Adjust dimension scores so parsed.score is exact integer 8 (8.0) for item 0 and 7 (7.0) for items 1..11.
        let analysis = validAnalysisText().replaceAll('#语音识别', taskTag);
        if (i === 0) {
            analysis = analysis
                .replace('6.9/10', '8/10')
                .replace('innovation: 1.5', 'innovation: 1.8')
                .replace('technical_rigor: 1.2', 'technical_rigor: 1.4')
                .replace('experimental_sufficiency: 1.1', 'experimental_sufficiency: 1.5')
                .replace('clarity: 0.8', 'clarity: 1.0')
                .replace('创新性：1.5/2', '创新性：1.8/2')
                .replace('技术严谨性：1.2/1.5', '技术严谨性：1.4/1.5')
                .replace('实验充分性：1.1/1.5', '实验充分性：1.5/1.5')
                .replace('清晰度：0.8/1', '清晰度：1.0/1');
        } else {
            analysis = analysis
                .replace('6.9/10', '7/10')
                .replace('innovation: 1.5', 'innovation: 1.6')
                .replace('创新性：1.5/2', '创新性：1.6/2');
        }
        const base = validAnalysisPaper(`2612.${String(10000 + idx).slice(-5)}`, {}, analysis);
        const sourceText = `Original conference PDF text ${idx}. In our evaluation on LibriSpeech, AU-Harness improves score by 1.67%.`;
        const sourceSha = sha256(sourceText);
        const artifactBody = { tables: [], formulas: [], figures: [], flattenedTextSha256: sourceSha };
        const structuredArtifacts = { ...artifactBody, payloadSha256: sha256(JSON.stringify(artifactBody)) };
        const parsed = require('../scripts/utils.js').parseAnalysis(analysis);
        const article = `### 核心方法\n\n会议解读正文 ${idx}。`;
        const articleSha = sha256(article);
        const plan = {
            version: 3,
            contract: 'beginner-researcher-v3',
            readerTitle: `AU-Harness 1.67 测评解读 ${idx}`,
            oneSentenceThesis: `会议论文一句话结论 ${idx}。`,
            figurePlacements: [],
            tableBindings: [],
            formulaBindings: [],
            sections: [{ kind: 'reproduction', heading: '核心方法' }],
            conceptBridges: [],
            sourceBindingsContract: 'api-reader-source-bindings-v4'
        };
        plan.sourceBindingsSha256 = confPost.stableHash({ tableBindings: [], formulaBindings: [] });
        const planSha = confPost.stableHash(plan);
        const authors = ['测试作者'];
        const metadataSha256 = confPost.stableHash(authors);
        const authorIdentity = {
            contract: 'api-reader-author-identity-v1',
            sourceDomSha256: '',
            sourceTextSha256: sourceSha,
            metadataSha256,
            authors: [{
                name: '测试作者',
                affiliations: ['机构信息未在会议 PDF 中可靠披露'],
                nameBinding: { sourceKind: 'paper_metadata', sourceValue: '测试作者', metadataSha256 },
                affiliationBindings: [{
                    sourceKind: 'explicit_unavailable',
                    sourceValue: '机构信息未在会议 PDF 中可靠披露',
                    sourceTextSha256: sourceSha
                }]
            }]
        };
        const readerAuthors = {
            authors: authorIdentity.authors.map(({ name, affiliations }) => ({ name, affiliations })),
            sourceDomSha256: sourceSha,
            identity: authorIdentity,
            identitySha256: confPost.stableHash(authorIdentity)
        };
        const resourceIdentity = {
            contract: 'api-reader-resource-identity-v1',
            sourceTextSha256: sourceSha,
            resources: []
        };
        const readerResources = { ...resourceIdentity, identitySha256: confPost.stableHash(resourceIdentity) };
        const paper = {
            ...base,
            id: paperId,
            conferencePaperId: paperId,
            title: `AU-Harness 1.67 Paper ${idx}`,
            authors,
            abstract: '摘要',
            source: 'conference',
            sourceSha256: sourceSha,
            conference: { id: 'icassp-2026', year: 2026 },
            externalId: { scheme: 'icassp-arnumber', value: String(200 + idx) },
            analysis,
            parsed,
            apiReaderArticle: article,
            apiReaderArticleSha256: articleSha,
            apiReaderPlan: plan,
            apiReaderPlanSha256: planSha,
            apiReaderFigures: [],
            apiReaderAuthors: readerAuthors,
            apiReaderResources: readerResources,
            conferencePublication: {
                contract: 'conference-official-publication-v1',
                recordUrl: `https://ieeexplore.ieee.org/document/${200 + idx}`,
                pdfUrl: `https://ieeexplore.ieee.org/stamp/stamp.jsp?arnumber=${200 + idx}`
            }
        };
        delete paper.arxivId;
        paper.analysisManifest.sourceAcquisition = {
            sourceSha256: sourceSha,
            structuredArtifactsSha256: structuredArtifacts.payloadSha256,
            analysisSource: 'conference_pdf_text',
            fullTextAvailable: true
        };
        Object.assign(paper.analysisManifest.contracts, {
            apiReaderArticle: 'beginner-researcher-v3',
            apiReaderSourceBindings: 'api-reader-source-bindings-v4',
            apiReaderAuthorIdentity: 'api-reader-author-identity-v1',
            apiReaderResourceIdentity: 'api-reader-resource-identity-v1'
        });
        Object.assign(paper.analysisManifest.stages.openSourceScan, {
            resourceEvidenceContract: 'api-reader-resource-identity-v1',
            resourceEvidenceSha256: readerResources.identitySha256
        });
        Object.assign(paper.analysisManifest.stages.scoringAudit, {
            status: 'complete',
            scoringContract: 'api-scoring-audit-v2',
            outputAnalysisSha256: sha256(analysis),
            stabilityWarning: false
        });
        paper.analysisManifest.stages.apiReaderArticle = {
            status: 'complete',
            model: 'fixture-model',
            protocol: 'openai_responses',
            articleSha256: articleSha,
            planSha256: planSha,
            figureCount: 0,
            figuresSha256: confPost.stableHash([]),
            readerAuthorsSha256: confPost.stableHash(readerAuthors),
            readerAuthorIdentityContractVersion: 'api-reader-author-identity-v1',
            readerAuthorIdentitySha256: readerAuthors.identitySha256,
            resourceIdentityContractVersion: 'api-reader-resource-identity-v1',
            resourceIdentitySha256: readerResources.identitySha256,
            resourceCount: 0,
            parserVersion: 'api-reader-parser-v3',
            assemblerVersion: 'api-reader-assembler-v3',
            tableContractVersion: 'api-reader-tables-v3',
            figureContractVersion: 'api-reader-figures-v3',
            qualityMetricsContractVersion: 'api-reader-quality-metrics-v2',
            qualityMetrics: {
                contract: 'api-reader-quality-metrics-v2',
                rawIssueCount: 0,
                waivedIssueCount: 0,
                blockingIssueCount: 0,
                warningCount: 0
            },
            sourceBindingsContractVersion: 'api-reader-source-bindings-v4',
            sourceBindingsSha256: plan.sourceBindingsSha256,
            sourceBindingsSourceTextSha256: sourceSha,
            tableBindingCount: 0,
            formulaBindingCount: 0,
            structuredArtifactsSha256: structuredArtifacts.payloadSha256
        };
        const analysisRecord = { status: 'complete', papers: [paper] };
        const analysisFileSha256 = sha256(JSON.stringify(analysisRecord));
        const receiptBody = {
            contract: 'conference-analysis-completion-receipt-v1',
            version: 1,
            executionId,
            paperId,
            sourceSnapshotSha256: 'b'.repeat(64),
            analysisSha256: analysisFileSha256,
            completedAt: '2026-09-07T00:00:00.000Z'
        };
        runs.set(executionId, {
            planKey: 'a',
            analysis: analysisRecord,
            analysisFileSha256,
            run: {
                status: 'complete',
                executionId,
                paperId,
                conference: { id: 'icassp-2026', year: 2026 },
                capabilities: WEAK,
                sourceSnapshotSha256: 'b'.repeat(64),
                analysisSha256: analysisFileSha256,
                completionReceipt: { ...receiptBody, receiptSha256: confPost.stableHash(receiptBody) }
            },
            source: { sourceDetails: { source: 'conference_pdf_text', text: sourceText, structuredArtifacts } }
        });
    }

    const paperIds = [...runs.values()].map(item => item.run.paperId).sort();
    const selectedMemberSetSha256 = confPost.stableHash(paperIds);
    const run = {
        conferenceId: 'icassp-2026',
        identitySha256: '1'.repeat(64),
        stateSha256: '2'.repeat(64),
        membershipSha256: '3'.repeat(64),
        filterPolicySha256: '4'.repeat(64),
        selectionReceiptSha256: '5'.repeat(64),
        selectedMemberSetSha256,
        members: paperIds.map(paperId => ({ paperId }))
    };
    const receipt = {
        receiptSha256: '6'.repeat(64),
        filter: {
            filterPolicySha256: run.filterPolicySha256,
            selectionReceiptSha256: run.selectionReceiptSha256,
            selectedMemberSetSha256
        }
    };
    const planAuthority = { snapshot: { run, receipt, receiptFileSha256: '7'.repeat(64), runFileSha256: '8'.repeat(64) } };
    const dependencies = {
        loadConferenceAnalysis: ({ executionId }) => structuredClone(runs.get(executionId)),
        planHandleAuthority: () => structuredClone(planAuthority),
        verifyPlanAuthority: () => true,
        isSuccessful: () => true,
        render: packet => ({
            markdown: `---\npaper_digest_paper_id: "${packet.paper_id}"\n---\n\n${packet.paper.parsed.summary}\n`,
            assets: []
        })
    };

    const stagingRoot = path.join(root, 'staging');
    const aggregateRoot = path.join(root, 'aggregate');
    const options = {
        analysisRoot: 'ignored',
        executionIds,
        tagCatalogPath: TAG_CATALOG_PATH,
        stagingRoot,
        aggregateRoot,
        planHandle: { key: 'a' },
        sourceRoot: path.join(root, 'source')
    };
    const prevBase = process.env.PAPER_DIGEST_BLOG_BASE_PATH;
    delete process.env.PAPER_DIGEST_BLOG_BASE_PATH;
    try {
        for (const executionId of executionIds) {
            const staged = confPost.stagePaper({ ...options, executionId, apply: true }, dependencies);
            assert.match(staged.manifest.primaryUrl, /^\/audio-research-portal\/posts\/conference-icassp-2026-/);
        }
        const agg = confPost.aggregateConference({ ...options, apply: true }, dependencies);
        const md = agg.manifest.markdown;

        // 1. primaryUrl includes site base path everywhere
        assert.ok(agg.manifest.members.every(m => m.url.startsWith('/audio-research-portal/posts/')));
        assert.ok(md.includes('](/audio-research-portal/posts/conference-icassp-2026-'));
        assert.ok(!md.includes('](/posts/conference-icassp-2026-'));

        // 2. md() no longer emits AU\-Harness or 1\.67
        assert.ok(md.includes('AU-Harness 1.67'), 'inline hyphen and dot should render unescaped');
        assert.ok(!md.includes('AU\\-Harness'), 'must not backslash-escape hyphen');
        assert.ok(!md.includes('1\\.67'), 'must not backslash-escape decimal dot');

        // 3. Consistent .toFixed(1) score formatting (7.0 分, 8.0/10, | 7.0 | in score column)
        assert.ok(md.includes('7.0 分'), 'reading tier/focus should format integer scores with .toFixed(1)');
        assert.ok(md.includes('总分 **8.0**/10'), 'spotlight should format score with .toFixed(1)');
        assert.ok(md.includes('| 7.0 | 前50% |'), 'ranking table score column should format score with .toFixed(1)');
        assert.ok(!md.includes('（7 分'), 'must not emit unformatted integer score');
        assert.ok(!md.includes('| 7 | 前50% |'), 'ranking table score column must not emit unformatted integer score');

        // 4. Top-10 cap on 热门方向 table + collapsible remainder, while manifest keeps all 12
        assert.equal(agg.manifest.primaryTaskCounts.length, 12);
        const hotSection = md.split('### 🏷️ 热门方向')[1].split('### 🏷️ 多级标签统计')[0];
        const hotTableRows = hotSection.split('\n').filter(line => line.startsWith('| [#'));
        assert.equal(hotTableRows.length, 10, '热门方向 table must be capped at Top 10');
        assert.ok(hotSection.includes('展开其余 2 个主任务方向'), 'remaining 2 directions tucked in collapsible details');

        // 5. Verbose 多级标签统计 & long 三档阅读分级 wrapped in <details>
        const hierarchySection = md.split('### 🏷️ 多级标签统计')[1].split('## 📊 论文评分排行榜')[0];
        assert.ok(hierarchySection.includes('<details>\n<summary>展开多级标签统计'));
        const tierSection = md.split('### 🎯 三档阅读分级')[1].split('### 🌟 会议精选焦点')[0];
        assert.ok(tierSection.includes('<details>\n<summary>展开完整三档阅读分级'));

        // 6. Redundant 评分说明 dropped from aggregate paper cards
        const paperList = md.split('## 📋 论文列表')[1];
        assert.ok(!paperList.includes('⚖️ **评分说明**'), 'aggregate cards must omit redundant lengthy 评分说明');
        assert.ok(paperList.includes('评分：'), 'aggregate cards keep compact scoreLine');
    } finally {
        if (prevBase === undefined) delete process.env.PAPER_DIGEST_BLOG_BASE_PATH;
        else process.env.PAPER_DIGEST_BLOG_BASE_PATH = prevBase;
    }
});

// ═══════════════════════════════════════════════════════
// Area 5: reader-resource-binding.js
// ═══════════════════════════════════════════════════════

test('Area 5: classifies official paper-identity & compound-subject repositories as code/model with standalone round-trip binding', () => {
    // Case 1: VoXtream3 compound-subject multi-URL sentence sharing trailing plural affirmative predicate
    const voxSource = [
        'VoXtream3: Efficient Streaming Multilingual TTS',
        'Alice Author, Bob Author',
        'Abstract',
        'The code',
        'https://github.com/herimor/voxtream and the model',
        'https://huggingface.co/herimor/voxtream3 are available.'
    ].join('\n');
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(voxSource, 'https://github.com/herimor/voxtream'),
        ['code']
    );
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(voxSource, 'https://huggingface.co/herimor/voxtream3'),
        ['model']
    );
    const voxCodeQuote = resourceBinding.paperSourceResourceQuote(voxSource, 'https://github.com/herimor/voxtream');
    assert.equal(
        resourceBinding.paperSourceQuoteBindsOriginalUrl({
            type: 'code',
            origin: 'paper_source',
            originalUrl: 'https://github.com/herimor/voxtream',
            sourceQuote: voxCodeQuote
        }),
        true
    );

    // Case 2: Omni2Vec \paperlinks header link matching title prefix
    const omniSource = [
        '\\paperlinksOmni2Vec (https://github.com/EIT-NLP/Omni2Vec)',
        'Omni2Vec: From Omni-Modal Language Models to Unified Embeddings',
        'Jane Doe, John Doe',
        'Abstract',
        'We introduce Omni2Vec for unified multimodal embeddings.'
    ].join('\n');
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(omniSource, 'https://github.com/EIT-NLP/Omni2Vec'),
        ['code']
    );
    const omniQuote = resourceBinding.paperSourceResourceQuote(omniSource, 'https://github.com/EIT-NLP/Omni2Vec');
    assert.equal(
        resourceBinding.paperSourceQuoteBindsOriginalUrl({
            type: 'code',
            origin: 'paper_source',
            originalUrl: 'https://github.com/EIT-NLP/Omni2Vec',
            sourceQuote: omniQuote
        }),
        true
    );
    assert.equal(
        resourceBinding.resourceClassificationIsCurrent(
            { type: 'third_party', origin: 'paper_source', originalUrl: 'https://github.com/EIT-NLP/Omni2Vec', sourceQuote: omniQuote },
            omniSource
        ),
        false
    );

    // Case 3: HumanOmni-Speaker standalone header URL before Abstract matching title prefix
    const humanOmniSource = [
        'HumanOmni-Speaker: Identifying Who said What',
        'and When',
        'Detao Bai1,2, Haoyuan Li1,2',
        '{detao.bdt,xihan.wxh}@alibaba-inc.com',
        'https://github.com/HumanMLLM/HumanOmni-Speaker',
        'Abstract. Recent multimodal large language models struggle with speaker attribution.'
    ].join('\n');
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(humanOmniSource, 'https://github.com/HumanMLLM/HumanOmni-Speaker'),
        ['code']
    );
    const humanOmniQuote = resourceBinding.paperSourceResourceQuote(humanOmniSource, 'https://github.com/HumanMLLM/HumanOmni-Speaker');
    assert.equal(
        resourceBinding.paperSourceQuoteBindsOriginalUrl({
            type: 'code',
            origin: 'paper_source',
            originalUrl: 'https://github.com/HumanMLLM/HumanOmni-Speaker',
            sourceQuote: humanOmniQuote
        }),
        true
    );

    // Case 4: Tri-PvP named paper-method release clauses (code, official implementation, We release, HF weights)
    const triPvpSource = [
        'Tri-PvP: Exposing Modality Bias in Audio-Visual Large Language Models',
        'Alice Smith, Bob Lee',
        'Abstract',
        'Unlike prior baseline systems such as Qwen2.5-Omni (Xu et al., 2025), we propose Tri-PvP.',
        'Tri-PvP code is publicly available at https://github.com/MiuLab/Tri-PvP.',
        'Tri-PvP weights are publicly available at https://huggingface.co/MiuLab/Tri-PvP.'
    ].join('\n');
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(triPvpSource, 'https://github.com/MiuLab/Tri-PvP'),
        ['code']
    );
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(triPvpSource, 'https://huggingface.co/MiuLab/Tri-PvP'),
        ['model']
    );
    const triCodeQuote = resourceBinding.paperSourceResourceQuote(triPvpSource, 'https://github.com/MiuLab/Tri-PvP');
    assert.equal(
        resourceBinding.paperSourceQuoteBindsOriginalUrl({
            type: 'code',
            origin: 'paper_source',
            originalUrl: 'https://github.com/MiuLab/Tri-PvP',
            sourceQuote: triCodeQuote
        }),
        true
    );

    const officialImplSource = [
        'Tri-PvP: Exposing Modality Bias in Audio-Visual Large Language Models',
        'Abstract',
        'The official implementation of Tri-PvP is available at https://github.com/MiuLab/Tri-PvP.'
    ].join('\n');
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(officialImplSource, 'https://github.com/MiuLab/Tri-PvP'),
        ['code']
    );

    const weReleaseSource = [
        'Tri-PvP: Exposing Modality Bias in Audio-Visual Large Language Models',
        'Abstract',
        'We release Tri-PvP at https://github.com/MiuLab/Tri-PvP.'
    ].join('\n');
    assert.deepEqual(
        resourceBinding.paperSourceResourceFacets(weReleaseSource, 'https://github.com/MiuLab/Tri-PvP'),
        ['code']
    );
});

test('Area 5 negative: third-party baselines, toolkits, citations, future promises, and retractions remain third_party', () => {
    const negatives = [
        [
            'Standalone Whisper baseline release sentence',
            'Whisper code is publicly available at https://github.com/openai/whisper.',
            'https://github.com/openai/whisper'
        ],
        [
            'Baseline Qwen2.5-Omni mentioned inside Tri-PvP paper',
            'Tri-PvP: Exposing Modality Bias in Audio-Visual Large Language Models\nAbstract\nWe evaluate Qwen2.5-Omni whose code is publicly available at https://github.com/QwenLM/Qwen2.5-Omni.',
            'https://github.com/QwenLM/Qwen2.5-Omni'
        ],
        [
            'Third-party SpeechBrain toolkit mentioned with official implementation wording',
            'Tri-PvP: Exposing Modality Bias in Audio-Visual Large Language Models\nAbstract\nThe official implementation of SpeechBrain is available at https://github.com/speechbrain/speechbrain.',
            'https://github.com/speechbrain/speechbrain'
        ],
        [
            'Paper titled Whisper-Adapter must NOT claim openai/whisper',
            'Whisper-Adapter: Adapting Frozen Encoders for Low-Resource Speech Recognition\nAlice Smith\nhttps://github.com/openai/whisper\nAbstract\nWe adapt Whisper.',
            'https://github.com/openai/whisper'
        ],
        [
            'Future release promise on paper own repo stays third_party',
            'Omni2Vec: From Omni-Modal Language Models to Unified Embeddings\nAbstract\nOmni2Vec code will be released upon acceptance at https://github.com/EIT-NLP/Omni2Vec.',
            'https://github.com/EIT-NLP/Omni2Vec'
        ],
        [
            'Header link retracted by following private statement stays third_party',
            '\\paperlinksOmni2Vec (https://github.com/EIT-NLP/Omni2Vec)\nOmni2Vec: From Omni-Modal Language Models to Unified Embeddings\nAbstract\nOur code is currently private and not publicly available.',
            'https://github.com/EIT-NLP/Omni2Vec'
        ],
        [
            'Third-party colon heading AudioLDM2 stays third_party',
            'AudioLDM2:\nGitHub: https://github.com/haoheliu/AudioLDM2',
            'https://github.com/haoheliu/AudioLDM2'
        ],
        [
            'Historical replay fixture OtherLib stays third_party',
            'We initialize the baseline with OtherLib: https://example.com/otherlib.',
            'https://example.com/otherlib'
        ],
        [
            'Compound sentence with third-party subject on URL 1 stays third_party',
            'Whisper code https://github.com/openai/whisper and our model https://huggingface.co/me/mine are available.',
            'https://github.com/openai/whisper'
        ],
        [
            'Compound sentence with future release promise stays third_party',
            'The code https://github.com/herimor/voxtream and the model https://huggingface.co/herimor/voxtream3 will be available soon.',
            'https://github.com/herimor/voxtream'
        ],
        [
            'Blocker #6: We introduce StyleTTS2 as a strong baseline in Section 2 stays third_party',
            'We introduce StyleTTS2 as a strong baseline in Section 2. StyleTTS2 code is publicly available at https://github.com/yl4579/StyleTTS2.',
            'https://github.com/yl4579/StyleTTS2'
        ],
        [
            'Blocker #6: Unknown method introduced as a strong baseline stays third_party structurally',
            'We introduce FooNetX as a strong baseline in Section 2. FooNetX code is publicly available at https://github.com/org/FooNetX.',
            'https://github.com/org/FooNetX'
        ],
        [
            'Blocker #6: We present LibriSpeech as our evaluation benchmark stays third_party',
            'In this paper, we present LibriSpeech as our evaluation benchmark. LibriSpeech dataset is publicly available at https://huggingface.co/datasets/openslr/librispeech.',
            'https://huggingface.co/datasets/openslr/librispeech'
        ],
        [
            'Blocker #6: Unknown corpus presented as evaluation benchmark stays third_party structurally',
            'In this paper, we present FooCorpus as our evaluation benchmark. FooCorpus dataset is publicly available at https://huggingface.co/datasets/org/FooCorpus.',
            'https://huggingface.co/datasets/org/FooCorpus'
        ],
        [
            'Blocker #6: Empirical analysis title on StyleTTS2 stays third_party',
            'StyleTTS2: An Empirical Analysis of Prosody Leakage\nAlice Smith\nhttps://github.com/yl4579/StyleTTS2\nAbstract\nWe analyze StyleTTS2.',
            'https://github.com/yl4579/StyleTTS2'
        ],
        [
            'Blocker #6: Empirical analysis title on unknown model FooNetX stays third_party structurally',
            'FooNetX: An Empirical Analysis of Streaming Latency\nAlice Smith\nhttps://github.com/org/FooNetX\nAbstract\nWe analyze FooNetX.',
            'https://github.com/org/FooNetX'
        ],
        [
            'Blocker #6: Evaluating Speech Recognition on AudioBench (AudioBench) stays third_party',
            'Evaluating Speech Recognition on AudioBench (AudioBench)\nAlice Smith\nhttps://github.com/org/AudioBench\nAbstract\nWe evaluate ASR models.',
            'https://github.com/org/AudioBench'
        ],
        [
            'Blocker #6: Evaluating Speech Recognition on unknown FooBench (FooBench) stays third_party structurally',
            'Evaluating Speech Recognition on FooBench (FooBench)\nAlice Smith\nhttps://github.com/org/FooBench\nAbstract\nWe evaluate ASR models.',
            'https://github.com/org/FooBench'
        ]
    ];

    for (const [label, src, url] of negatives) {
        assert.deepEqual(
            resourceBinding.paperSourceResourceFacets(src, url),
            ['third_party'],
            `expected third_party for: ${label}`
        );
    }
});
