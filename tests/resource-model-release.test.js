'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const probe = require('../scripts/lib/public-resource-probe');
const { publicationFacts } = require('../scripts/lib/resource-publication');
const { preflightPublication, publicationScore } = require('../scripts/lib/publication-score');

const first = 'https://huggingface.co/Lab/Small-ASR-CTC';
const second = 'https://huggingface.co/Lab/Small-ASR-RNNT';
const pair = `We name models as the Hugging Face repositories do.22\n 2\n ${first} and ${second}.`;
const intro = 'We train a compact recogniser. Both released models run locally.\n';
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const resource = originalUrl => ({ type:'third_party', origin:'paper_source', originalUrl, availability:'available' });
const observed = url => ({ url, ok:true, hasWeightFiles:true, platform:'huggingface', resourceKind:'model' });
function facts(sourceText, url = first, probes = [observed(url)]) {
    return publicationFacts(resource(url), probes, { sourceText, sourceSha256:hash(sourceText), paperId:'test-v1' });
}

test('发布声明与同组织成对模型链接分行时，两条旧第三方归属都须复核，不能自动授予作者身份', () => {
    for (const text of [intro + pair, intro + pair.replace('We name models as the Hugging Face repositories do.22',
        'Our two model repositories on Hugging Face.2'), 'The model weights and inference code are publicly released.\n' +
        ` Offline Model: ${first} \n Streaming Model: ${second}\n`]) {
        for (const url of [first,second]) {
            const fact = facts(text,url);
            assert.equal(fact.status, 'review');
            assert.equal(fact.attribution.owner, 'unresolved');
            assert.ok(fact.attribution.releaseEvidence.includes(url));
            assert.ok(text.includes(fact.attribution.releaseEvidence));
            assert.throws(() => preflightPublication({sourceTextSha256:hash(text), resources:[resource(url)]},
                text,[observed(url)]), {code:'PUBLICATION_EVIDENCE_REVIEW'});
        }
    }
});

test('探测和共同组织名不足以推定归属，排除无声明、第三方、异址及错类型', () => {
    for (const text of [pair, intro + pair.replace('We name models','We use baseline models'),
        intro + pair.replace('/Lab/Small-ASR-RNNT','/Other/Small-ASR-RNNT'),
        intro + pair.replace(second,first), intro + pair.replace(second,second + '/tree/main'),
        intro + 'References\n' + pair, 'We compare both released models from a third party.\n' + pair,
        'We use both released models.\n' + pair, 'We do not release either model.\n' + pair,
        'We benchmark the model weights that are publicly released.\nOffline Model: ' + first + '\nStreaming Model: ' + second,
         intro + pair.replace('22\n 2','22\n 3')]) {
        assert.equal(facts(text).status, 'third_party', text);
    }
    for (const probes of [[],[observed(second)],[{...observed(first),ok:false}],
        [{...observed(first),hasWeightFiles:false,hasCodeFiles:true}]]) {
        assert.equal(facts(intro+pair,first,probes).status,'third_party');
    }
});

test('NeMo 包按完整后缀识别。受控仓库即使有权重也不能认作已公开', async () => {
    async function inspect(gated, names) {
        return probe.probeHuggingFaceResourceMetadata(first, {
            validateUrlImpl: async url => new URL(url), detectProxyImpl: () => '',
            requestImpl: async () => Response.json({gated,siblings:names.map(rfilename=>({rfilename}))})
        });
    }
    const item = {...resource(first), origin:'validated_demo', type:'model'};
    for (const gated of [false,'manual','auto']) {
        const result = await inspect(gated,['saved/vad.NeMo','README.md']);
        assert.equal(result.hasWeightFiles,true);
        assert.deepEqual(result.weightExtensions,['.nemo']);
        assert.match(probe.formatArtifactProbeEvidenceBlock([result]), /检出\(\.nemo\)/);
        assert.equal(publicationFacts(item,[result]).status,gated ? 'restricted' : 'files-observed');
        if (gated) {
            const scored = publicationScore('方法研究', {sourceTextSha256:hash('x'),resources:[item]}, 'x', [result], null, () => true);
            assert.equal(scored.score, 0);
            assert.match(scored.reason, /受控访问/);
        }
    }
    const negative = await inspect(false,['README.nemo.md','model.nemo.txt','nemo','nemo/config.json']);
    assert.equal(negative.hasWeightFiles,false);
    assert.equal(publicationFacts(item,[negative]).status,'not-observed');
    assert.equal(publicationScore('方法研究', {sourceTextSha256:hash('x'),resources:[item]}, 'x', [negative], null, () => true).score, 0);
});
