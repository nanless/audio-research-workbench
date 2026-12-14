'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const binding = require('../scripts/lib/reader-resource-binding');
const probe = require('../scripts/lib/public-resource-probe');
const { publicationFacts } = require('../scripts/lib/resource-publication');
const { preflightPublication, publicationScore } = require('../scripts/lib/publication-score');

const sha = text => crypto.createHash('sha256').update(String(text || '')).digest('hex');

test('第一方仓库归属修复与旧 third_party 检查点自动失效（覆盖 Batch 1 与 NeurIPS 2026 真实句式）', async () => {
    const positiveCases = [
        {
            name: '2611.27434 we reconstruct ... and release ... for SlideSpeech [16], along with the code footnote',
            source: 'No Audio, No Transcripts\n1 Introduction\n(d) We release a document-grounded benchmark: as no public corpus pairs audio, transcripts, and documents, we reconstruct the document side from transcripts under a coverage constraint and release aligned audio–transcript–document triples for SlideSpeech [16], along with the code.11\n 1\n https://github.com/idiap/llm-asr-document-only-adaptation\nII Related Work\nText-only adaptation of ASR.',
            url: 'https://github.com/idiap/llm-asr-document-only-adaptation',
            expected: ['code']
        },
        {
            name: '2611.28686 header Code — em-dash badge',
            source: 'PopMelodyGen: Symbolic Pop Melody Generation\nDepartment of AI Music\nCode — https://github.com/ld04080106/PopMelodyGen\nVideo — https://youtu.be/U_R1MEZFOjI\nIntroduction\nRecent advances in generative AI.',
            url: 'https://github.com/ld04080106/PopMelodyGen',
            expected: ['code']
        },
        {
            name: '2611.36734 Crossfeed mid-sentence LaTeXML footnote splice with single-newline document',
            source: 'Crossfeed: Self-Improving Unified Audio Models\nAbstract\nWe do not rely on external data.\n1 Introduction\nOur contributions are summarized as follows:\n• \nWe introduce a self-improving post-training framework,\u00a0Crossfeed22\n 2\n Our code is publicly available at\u00a0https://github.com/YuXiangLin1234/Crossfeed, that leverages the existing capabilities.',
            url: 'https://github.com/YuXiangLin1234/Crossfeed',
            expected: ['code']
        },
        {
            name: '2611.39339 paired Offline/Streaming HF model release',
            source: 'Typhoon ASR Edge\nAbstract\nThe model weights, Typhoon Keyword Boosting, and the Rust inference engine are publicly released.\n Offline Model: https://huggingface.co/typhoon-ai/typhoon-asr-edge \n Streaming Model: https://huggingface.co/typhoon-ai/typhoon-asr-edge-streaming\n1 Introduction',
            url: 'https://huggingface.co/typhoon-ai/typhoon-asr-edge',
            expected: ['model']
        },
        {
            name: '2612.00514 IFStruct is our instruction-following benchmark, released at ...',
            source: 'LFM3 Technical Report\n1 Introduction\nIFStruct is our structured-output instruction-following benchmark, released at https://huggingface.co/datasets/LiquidAI/ifstruct-v1.0. References are in Appendix J.',
            url: 'https://huggingface.co/datasets/LiquidAI/ifstruct-v1.0',
            expected: ['dataset']
        },
        {
            name: '2612.01164 LaTeXML footnote Data and code are available at: after unrelated scientific negation',
            source: 'Assamese Vowel Harmony\n1 Introduction\nThese results establish robust recoverability but do not provide positive evidence that the representations encode Assamese vowel harmony as a productive phonological process.11\n 1\n Data and code are available at: https://github.com/snehagitrep/Recoverability_NOT_rule_learning_EACL27.git.\n1.3 Interpretive Framework',
            url: 'https://github.com/snehagitrep/Recoverability_NOT_rule_learning_EACL27.git',
            expected: ['code', 'dataset']
        },
        {
            name: '2612.02114 paired HF model release with footnote',
            source: 'Tiny Malaysian STT\nBoth released models run locally.\nWe name models as the Hugging Face repositories do.11\n 1\n https://huggingface.co/Scicom-intl/Tiny-Malaysian-STT-CTC and https://huggingface.co/Scicom-intl/Tiny-Malaysian-STT-Transducer.',
            url: 'https://huggingface.co/Scicom-intl/Tiny-Malaysian-STT-Transducer',
            expected: ['model']
        },
        {
            name: '2612.02712 abstract-end Code: badge',
            source: 'Language Native Diffusion\nAbstract\nThroughout, native visual quality holds on ImageNet-1k. Code: https://github.com/sypsyp97/language-native.\nPreprint\n1 Introduction',
            url: 'https://github.com/sypsyp97/language-native',
            expected: ['code']
        },
        {
            name: '2612.03900 header thin-space Code: & Models: badges',
            source: 'DiffusionPOND\nAbstract\nSimple and scalable RL framework.\n\u2009Project Page: https://zhenglin-cheng.com/diffusion_pond\n\u2009Code: https://github.com/Tencent-TEXCH/DiffusionPOND\n\u2009Models: https://huggingface.co/Tencent-TEXCH/DiffusionPOND\n1 Introduction',
            url: 'https://huggingface.co/Tencent-TEXCH/DiffusionPOND',
            expected: ['model']
        },
        {
            name: '2612.04598 LaTeXML footnote Code: badge inside Introduction',
            source: 'Audio Agent Bench\n1 Introduction\nThe fixed-trace design enables reproducible per-turn dimension scoring across models.11\n 1\n Code: https://github.com/Design-Arena/audio-agent-bench. Data: https://huggingface.co/datasets/arcada-labs/audio-agent-bench-suite.',
            url: 'https://github.com/Design-Arena/audio-agent-bench',
            expected: ['code']
        },
        {
            name: '2612.11353 Roman numeral section heading + for the study on Zenodo',
            source: 'Speech Perception Study\n1 Introduction\nDoes expected cue-weighting obtain?\nIV METHODS\nThe perception data, analysis script, and stimuli for the study are available on Zenodo at https://zenodo.org/records/24716734.\nIV.1 Creation of stimuli',
            url: 'https://zenodo.org/records/24716734',
            expected: ['dataset']
        },
        {
            name: '2612.12166 AutoSQA-1k LaTeXML footnote The dataset can be found at ...',
            source: 'AutoSQA\n1 Introduction\nUsing the proposed framework, we introduce AutoSQA-1k22\n 2\n The dataset can be found at https://huggingface.co/datasets/Lorex-Labs/AutoSQA-1k., a 1,000-hour dataset.',
            url: 'https://huggingface.co/datasets/Lorex-Labs/AutoSQA-1k',
            expected: ['dataset']
        },
        {
            name: '2612.12696 abstract-end Submitted code:\\nURL',
            source: 'Face-Voice Association\nAbstract\nThe average equal error rate is 28.24% where only the\nno_gender tracks improve. Submitted code:\nhttps://github.com/Daniel-Tsai-9487/flag2027-face-voice.\nIndex Terms: face-voice association',
            url: 'https://github.com/Daniel-Tsai-9487/flag2027-face-voice',
            expected: ['code']
        },
        {
            name: '2612.14389 Xing-Audio-UniFE stale third_party checkpoint invalidated',
            source: 'Xing-Audio\n1 Introduction\nTo support reproducibility, we release the model weights, evaluation datasets, and experimental scripts77\n 7\n https://github.com/XingChen-AGI/Xing-Audio-UniFE.',
            url: 'https://github.com/XingChen-AGI/Xing-Audio-UniFE',
            expected: ['model', 'dataset']
        },
        {
            name: 'neurips2026-139338 NeurIPS checklist Justification: Our code ... and our data ...',
            source: 'FLARE\nNeurIPS Paper Checklist\nJustification: Our code is publicly released at https://github.com/YqjMartin/FLARE and our data at https://huggingface.co/datasets/YqjMartin/FLARE.',
            url: 'https://github.com/YqjMartin/FLARE',
            expected: ['code']
        },
        {
            name: 'neurips2026-139338 NeurIPS checklist second URL (our data at ...)',
            source: 'FLARE\nNeurIPS Paper Checklist\nJustification: Our code is publicly released at https://github.com/YqjMartin/FLARE and our data at https://huggingface.co/datasets/YqjMartin/FLARE.',
            url: 'https://huggingface.co/datasets/YqjMartin/FLARE',
            expected: ['dataset']
        }
    ];

    for (const tc of positiveCases) {
        const facets = binding.paperSourceResourceFacets(tc.source, tc.url);
        assert.deepEqual(facets, tc.expected, `${tc.name}: unexpected facets`);

        const quote = binding.paperSourceResourceQuote(tc.source, tc.url);
        assert.ok(quote.includes(tc.url), `${tc.name}: quote must contain URL`);

        // Stale third_party checkpoint MUST be detected as non-current so recovery rebuilds apiReaderResources
        const staleRecord = {
            type: 'third_party',
            origin: 'paper_source',
            originalUrl: tc.url,
            sourceQuote: quote,
            sourceQuoteSha256: sha(quote),
            availability: 'available'
        };
        assert.equal(
            binding.resourceClassificationIsCurrent(staleRecord, tc.source),
            false,
            `${tc.name}: stale third_party must trigger refresh`
        );

        // Cold replay binding must pass for every refreshed first-party facet
        for (const facet of facets) {
            const refreshed = { ...staleRecord, type: facet };
            assert.equal(
                binding.paperSourceQuoteBindsOriginalUrl(refreshed, tc.source),
                true,
                `${tc.name}: refreshed ${facet} must pass paperSourceQuoteBindsOriginalUrl`
            );
            assert.equal(
                binding.resourceClassificationIsCurrent(refreshed, tc.source),
                true,
                `${tc.name}: refreshed ${facet} must be current`
            );
        }
    }
});

test('严格负例：第三方基线/预训练模型/引用/撤回/正文徽章一律维持 third_party 且 0 分', () => {
    const negativeCases = [
        ['We compare against Whisper (https://github.com/openai/whisper).', 'https://github.com/openai/whisper'],
        ['We initialize our encoder from the pretrained model at https://huggingface.co/facebook/wav2vec2.', 'https://huggingface.co/facebook/wav2vec2'],
        ['Title\nAbstract\nAudioLDM2:\nCode — https://github.com/haoheliu/AudioLDM2\n1 Introduction', 'https://github.com/haoheliu/AudioLDM2'],
        ['Title\nAbstract\nWhisper Code: https://github.com/openai/whisper\n1 Introduction', 'https://github.com/openai/whisper'],
        ['Title\nAbstract\nOur code will be released upon acceptance.\nCode — https://github.com/org/future-proj\n1 Introduction', 'https://github.com/org/future-proj'],
        ['Title\n1 Introduction\nCode — https://github.com/openai/whisper', 'https://github.com/openai/whisper'],
        ['The code of Whisper [12] is publicly available at https://github.com/openai/whisper.', 'https://github.com/openai/whisper'],
        ['We release our wrapper for Whisper at https://github.com/openai/whisper [12].', 'https://github.com/openai/whisper'],
        ['NeurIPS Paper Checklist\nJustification: We use baseline code from https://github.com/openai/whisper.', 'https://github.com/openai/whisper'],
        ['NeurIPS Paper Checklist\nJustification: Our code will be released after acceptance at https://github.com/org/pending.', 'https://github.com/org/pending'],
        ['Title\nAbstract\nOther authors wrote:\nCode — https://github.com/other/repo\n1 Introduction', 'https://github.com/other/repo'],
        ['Title\nAbstract\nSubmitted code:\nhttps://github.com/org/repo (private)\n1 Introduction', 'https://github.com/org/repo']
    ];

    for (const [source, url] of negativeCases) {
        const facets = binding.paperSourceResourceFacets(source, url);
        assert.deepEqual(facets, ['third_party'], `MUST remain third_party: ${source}`);
        assert.equal(
            binding.resourceClassificationIsCurrent({ type: 'third_party', origin: 'paper_source', originalUrl: url }, source),
            true,
            `Genuine third_party must stay current: ${source}`
        );
    }

    // 2612.10640 genuine third-party access-gated training corpus with "not redistributed" MUST stay third_party & non-blocking
    const pikaiaSource = '• otoSpeech Turn 104h [23] is the access-gated research training release for TurnBench [3] (dataset: https://huggingface.co/datasets/otoearth/otoSpeech-full-duplex-turn-104h).\nAvailability and licensing.\nBoth training corpora—otoSpeech Turn 104h (dataset: https://huggingface.co/datasets/otoearth/otoSpeech-full-duplex-turn-104h)—are access-gated and are not redistributed.';
    const pikaiaRes = {
        type: 'third_party',
        origin: 'paper_source',
        originalUrl: 'https://huggingface.co/datasets/otoearth/otoSpeech-full-duplex-turn-104h',
        availability: 'available'
    };
    const pikaiaProbe = {
        platform: 'huggingface',
        resourceKind: 'dataset',
        canonicalUrl: pikaiaRes.originalUrl,
        ok: true,
        gated: true,
        hasDatasetFiles: true
    };
    const pikaiaFact = publicationFacts(pikaiaRes, [pikaiaProbe], {
        sourceText: pikaiaSource,
        sourceSha256: sha(pikaiaSource),
        paperId: 'arxiv:2612.10640'
    });
    assert.equal(pikaiaFact.status, 'third_party');
    const pikaiaScore = publicationScore('方法研究', { resources: [pikaiaRes], sourceTextSha256: sha(pikaiaSource) }, pikaiaSource, [pikaiaProbe], null, () => true);
    assert.equal(pikaiaScore.score, 0);

    // Stale third_party passed directly to preflightPublication WITHOUT refreshing apiReaderResources STILL fails closed!
    const staleCrossfeedSrc = 'Our code is publicly available at https://github.com/YuXiangLin1234/Crossfeed.';
    const staleCrossfeedRes = {
        type: 'third_party',
        origin: 'paper_source',
        originalUrl: 'https://github.com/YuXiangLin1234/Crossfeed',
        availability: 'available'
    };
    const crossfeedProbe = {
        platform: 'github',
        canonicalUrl: staleCrossfeedRes.originalUrl,
        ok: true,
        hasCodeFiles: true,
        fileListingStatus: 'complete',
        treeTruncated: false
    };
    assert.throws(
        () => preflightPublication(
            { resources: [staleCrossfeedRes], sourceTextSha256: sha(staleCrossfeedSrc) },
            staleCrossfeedSrc,
            [crossfeedProbe],
            'arxiv:2611.36734'
        ),
        { code: 'PUBLICATION_EVIDENCE_REVIEW' }
    );
});

test('受控仓库 (restricted) 与不支持文件级核验主机 (unverified-host) 诚实降级不卡死且 0 开源加分，可核验主机探测失败仍严格阻断', () => {
    const src = 'Our dataset is at https://huggingface.co/datasets/SCLBD/Mega-MMDF and code at https://yuxinokk.github.io/MIME.';
    const gatedDs = {
        type: 'dataset',
        origin: 'validated_demo',
        originalUrl: 'https://huggingface.co/datasets/SCLBD/Mega-MMDF',
        availability: 'available'
    };
    const gatedProbe = {
        platform: 'huggingface',
        resourceKind: 'dataset',
        canonicalUrl: gatedDs.originalUrl,
        ok: true,
        gated: true,
        hasDatasetFiles: true
    };
    const unverifiedCode = {
        type: 'code',
        origin: 'paper_source',
        originalUrl: 'https://yuxinokk.github.io/MIME',
        availability: 'available'
    };

    assert.equal(publicationFacts(gatedDs, [gatedProbe]).status, 'restricted');
    assert.equal(publicationFacts(unverifiedCode, []).status, 'unverified-host');

    const scoreBoth = publicationScore(
        '方法研究',
        { resources: [gatedDs, unverifiedCode], sourceTextSha256: sha(src) },
        src,
        [gatedProbe],
        null,
        () => true
    );
    assert.equal(scoreBoth.score, 0);
    assert.match(scoreBoth.reason, /受控访问/);

    // Redirect from short link to supported GitHub host MUST NOT degrade to unverified-host
    const redirectedToGh = {
        type: 'code',
        origin: 'paper_source',
        originalUrl: 'https://short.example/code',
        finalUrl: 'https://github.com/AudioLab/RealRepo',
        availability: 'available'
    };
    assert.equal(publicationFacts(redirectedToGh, []).status, 'unknown');
    assert.throws(
        () => preflightPublication({ resources: [redirectedToGh], sourceTextSha256: sha('x') }, 'x', []),
        { code: 'PUBLICATION_EVIDENCE_REVIEW' }
    );

    // JS <-> Python parity check across all status categories
    const parityCases = [
        [gatedDs, [gatedProbe], 'restricted'],
        [unverifiedCode, [], 'unverified-host'],
        [{ type: 'model', originalUrl: 'https://huggingface.co/collections/tencent/wemm-video', availability: 'available' }, [], 'unverified-host'],
        [{ type: 'model', originalUrl: 'https://modelscope.cn/models/HikariDawn/CodecOPSD-H3-Ref2VA', availability: 'available' }, [], 'unverified-host'],
        [{ type: 'code', originalUrl: 'https://anonymous.4open.science/r/vibrics-523B/', availability: 'available' }, [], 'unverified-host'],
        [redirectedToGh, [], 'unknown'],
        [{ type: 'dataset', originalUrl: 'https://huggingface.co/datasets/Org/Empty', availability: 'available' }, [{ platform: 'huggingface', resourceKind: 'dataset', canonicalUrl: 'https://huggingface.co/datasets/Org/Empty', ok: true, hasDatasetFiles: false }], 'not-observed']
    ];
    for (const [res, probes, expected] of parityCases) {
        assert.equal(publicationFacts(res, probes).status, expected);
    }
    const pyResult = JSON.parse(execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'scripts'))})
from resource_publication import artifact_status
cases = json.loads(sys.stdin.read())
out = [artifact_status(c["res"], {"artifactProbes": c["probes"]}) for c in cases]
print(json.dumps(out))
`], {
        input: JSON.stringify(parityCases.map(([res, probes]) => ({ res, probes }))),
        encoding: 'utf8'
    }));
    assert.deepEqual(pyResult, parityCases.map(([, , expected]) => expected));
});

test('HuggingFace >256KB 数据集元信息（<=4MB）、音视频数据集后缀与 GitHub monorepo 子目录探测修复', async () => {
    // 1. Large HF dataset JSON (>300KB, previously failed with "response body 0.3MB exceeds limit")
    const largeSiblings = Array.from({ length: 10000 }, (_, i) => ({ rfilename: `clips/sample_${String(i).padStart(5, '0')}.mp4` }));
    const largePayload = JSON.stringify({ gated: false, private: false, cardData: { license: 'cc-by-4.0' }, siblings: largeSiblings });
    assert.ok(Buffer.byteLength(largePayload) > 300 * 1024 && Buffer.byteLength(largePayload) < 4 * 1024 * 1024);

    let capturedMaxBytes = 0;
    const hfResult = await probe.probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/amaai-lab/MusicListenBench', {
        validateUrlImpl: async url => new URL(url),
        detectProxyImpl: () => '',
        requestImpl: async (_url, reqOpts) => {
            capturedMaxBytes = reqOpts.maxBytes;
            assert.ok(reqOpts.maxBytes >= Buffer.byteLength(largePayload), `maxBytes too small: ${reqOpts.maxBytes}`);
            return {
                status: 200,
                ok: true,
                headers: new Headers({ 'content-type': 'application/json' }),
                arrayBuffer: async () => Buffer.from(largePayload, 'utf8')
            };
        }
    });
    assert.equal(capturedMaxBytes, 4 * 1024 * 1024);
    assert.equal(hfResult.ok, true);
    assert.equal(hfResult.hasDatasetFiles, true);
    assert.equal(hfResult.spdxLicense, 'cc-by-4.0');

    // 2. Truncated GitHub monorepo subdirectory (e.g. QwenAudio/FunResearch/tree/main/S2ST-VoiceEval)
    const monoUrl = 'https://github.com/QwenAudio/FunResearch/tree/main/S2ST-VoiceEval';
    const parsedMono = probe.parseValidGitHubRepoUrl(monoUrl);
    assert.equal(parsedMono.canonicalUrl, 'https://github.com/QwenAudio/FunResearch');
    assert.equal(parsedMono.treeRef, 'main');
    assert.equal(parsedMono.subpath, 'S2ST-VoiceEval');

    const requestedUrls = [];
    const monoResult = await probe.probeGitHubRepositoryMetadata(monoUrl, {
        requestedTypes: ['model'],
        probeReadmeLinkedArtifacts: true,
        validateUrlImpl: async url => new URL(url),
        detectProxyImpl: () => '',
        requestImpl: async url => {
            requestedUrls.push(url);
            if (url === 'https://api.github.com/repos/QwenAudio/FunResearch') {
                return Response.json({ default_branch: 'main', size: 100000, private: false, archived: false, license: { spdx_id: 'Apache-2.0' } });
            }
            if (url.includes('/git/trees/main?recursive=1')) {
                return Response.json({ truncated: true, tree: [{ type: 'blob', path: 'other/run.py' }] });
            }
            if (url === 'https://api.github.com/repos/QwenAudio/FunResearch/contents/S2ST-VoiceEval?ref=main') {
                return Response.json([
                    { type: 'file', path: 'S2ST-VoiceEval/eval.py', name: 'eval.py' },
                    { type: 'file', path: 'S2ST-VoiceEval/README.md', name: 'README.md' }
                ]);
            }
            if (url.includes('/releases?per_page=5')) {
                return Response.json([]);
            }
            if (url === 'https://raw.githubusercontent.com/QwenAudio/FunResearch/main/S2ST-VoiceEval/README.md') {
                return new Response('# S2ST-VoiceEval\nDownload checkpoints from https://huggingface.co/QwenAudio/S2ST-VoiceEval', { status: 200 });
            }
            if (url === 'https://huggingface.co/api/models/QwenAudio/S2ST-VoiceEval') {
                return Response.json({ gated: false, private: false, siblings: [{ rfilename: 'model.safetensors' }] });
            }
            return new Response('not found', { status: 404 });
        }
    });
    assert.equal(monoResult.ok, true);
    assert.equal(monoResult.treeTruncated, false);
    assert.equal(monoResult.fileListingStatus, 'complete');
    assert.equal(monoResult.readmeLinkedChecked, true);
    assert.equal(monoResult.linkedArtifactProbes?.length, 1);
    assert.equal(monoResult.linkedArtifactProbes[0].hasWeightFiles, true);
    assert.ok(requestedUrls.includes('https://raw.githubusercontent.com/QwenAudio/FunResearch/main/S2ST-VoiceEval/README.md'));

    const modelFact = publicationFacts({ type: 'model', originalUrl: monoUrl, availability: 'available' }, [monoResult]);
    assert.equal(modelFact.status, 'files-observed');
    assert.equal(modelFact.observedVia, 'readme-linked-artifact');

    // 3. supplementMissingArtifactProbes MUST re-probe an existing truncated monorepo subpath probe
    let reprobed = false;
    const sup = await probe.supplementMissingArtifactProbes(
        [{ type: 'model', originalUrl: monoUrl, availability: 'available' }],
        [{ platform: 'github', canonicalUrl: 'https://github.com/QwenAudio/FunResearch', ok: true, hasCodeFiles: true, hasWeightFiles: false, treeTruncated: true, fileListingStatus: 'truncated', readmeLinkedChecked: true }],
        {
            probeRepositoryArtifactsDetailed: async () => {
                reprobed = true;
                return monoResult;
            }
        }
    );
    assert.equal(reprobed, true);
    assert.equal(sup.supplemented, true);
});
