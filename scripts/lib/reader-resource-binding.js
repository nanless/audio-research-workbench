'use strict';

const crypto = require('node:crypto');

const SOURCE_URL_NORMALIZATION_CONTRACT = 'paper-source-repository-url-normalization-v1';
const SUPPORTED_REPOSITORY_HOSTS = new Set([
    'github.com', 'gitlab.com', 'huggingface.co', 'modelscope.cn'
]);
const sha256 = value => crypto.createHash('sha256').update(String(value || '')).digest('hex');

const RESOURCE_FACET_SPECS = Object.freeze([
    ['code', /\b(?:source[- ]code|codes?|codebase|implementation|software|repository|repo)\b|源代码|代码|实现|仓库/i],
    ['model', /\b(?:models?(?:\s+weights?)?(?![\s-]+(?:results?|predictions?|implementation|training|outputs?|evaluation|details?|architecture|design|performance|comparisons?|analys(?:is|es)|descriptions?|statistics?|ablations?|inference|behaviors?|behaviours?|metrics?|scores?|logs?|curves?|cards?|summar(?:y|ies)|overviews?|diagrams?|figures?|tables?|settings?|setups?|configurations?|hyperparameters?)\b)|weights?|checkpoints?)\b|模型(?:权重)?|权重|检查点/i],
    ['dataset', /\b(?:data(?![\s-]+(?:pre-?processing|processing|augmentation|loading|loaders?|preparation|cleaning|curation|formatting|extraction|splitting|sampling|collection|filtering|normalization|pipeline|scripts?|analysis|analyses|efficiency|efficient|generation|synthesis|privacy|driven|ablations?|protocols?)\b)|datasets?(?![\s-]+(?:details?|statistics?|descriptions?|overviews?|construction|collection|cards?|documentation|analys(?:is|es)|summar(?:y|ies)|pre-?processing|processing|scripts?|preparation|curation|formatting|filtering|results?|predictions?|outputs?|evaluation|metrics?|scores?|tables?|figures?)\b)|(?:corpus|corpora|benchmarks?)(?![\s-]+(?:preparation|scripts?|construction|pipeline|results?|evaluation|details?|statistics?|descriptions?|overviews?|analysis|analyses|metrics?|scores?|tables?|figures?|settings?|setups?|configs?|configurations?)\b))\b|数据集|数据|语料库|基准/i],
    ['demo', /\b(?:(?:audio\s+)?demos?|demonstration)\b|在线演示|项目演示/i],
    ['reproduction', /\b(?:artifacts?|reproducibility|reproduction(?:\s+materials?)?)\b|复现材料|工件/i]
]);
// 可达地址不等于作者已开放资源；明确否定、未来计划和第三方归属不得成为肯定依据。
const RESOURCE_NOT_RELEASED = /\b(?:not(?!\s+(?:only|just)\b)|never|no\s+longer|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|hasn[’']t|haven[’']t|didn[’']t|don[’']t|doesn[’']t|unable\s+to|closed[- ]source|unreleased|unavailable|to\s+be\s+released|coming\s+soon|under\s+(?:anonymous\s+)?review|pending\s+(?:approval|review|release)|tbd)\b|\b(?:will|would|plan(?:s|ned)?|intend(?:s)?|soon|forthcoming|upon\s+(?:acceptance|publication))\b|(?:尚未|还未|未曾|不会|不再|不公开|不开放|未公开|未开放|未开源|未发布|不可用|尚不|没有(?:公开|开放|开源|发布)|计划|将会|拟于|将在|将(?:公开|开放|开源|发布)|即将|待发表|待录用)/i;
const COMPARATIVE_CLOSED_SOURCE_CONTRAST_RE = /\b(?:unlike|than|against|versus|vs\.?|over|compared\s+(?:to|with)|contrast(?:ing)?\s+with)\s+(?:(?:existing|prior|commercial|proprietary|previous|other)\s+){0,2}(?:closed[- ]source|proprietary|private)\s+(?:models?|systems?|baselines?|methods?|tools?|apis?)\b/gi;
function stripComparativeClosedSourceContrast(value) {
    return String(value || '').replace(COMPARATIVE_CLOSED_SOURCE_CONTRAST_RE, ' ');
}
function hasNotReleasedContext(value) {
    return RESOURCE_NOT_RELEASED.test(stripComparativeClosedSourceContrast(value));
}
const THIRD_PARTY_RESOURCE = /\b(?:baselines?|third[- ]party|prior\s+work|previous\s+work|other\s+(?:authors?|researchers?|projects?)|from\s+an?\s+(?:publicly\s+|openly\s+)?(?:available|released|open[- ]source|pretrained|pre-trained)\b|we\s+(?:(?:also|directly|further|additionally|only|simply|mainly|primarily|first|instead)\s+){0,2}(?:use|used|utiliz(?:e|ed)|adopt(?:ed)?|reuse[d]?|build\s+on|base\s+our\s+[a-z-]+\s+on|download(?:ed|ing)?|load(?:ed|ing)?|compar(?:e[ds]?|ing)\s+(?:with|against)|(?:follow(?:ed|ing)?|employ(?:ed|ing)?|leverag(?:e[ds]?|ing)|obtain(?:ed|ing)?)\s+(?:the\s+(?:official|public(?:ly)?|open[- ]source(?:d)?|released|available|pre-?trained|existing|original|prior|baseline|third[- ]party)|an?\s+(?:official|public(?:ly)?|open[- ]source(?:d)?|released|available|pre-?trained|existing|original|prior|baseline|third[- ]party)|their\b|its\b|from\b)|implement(?:ed)?\s+[^.,;]{0,40}\s+(?:following|based\s+on)|initializ(?:e|ed)\s+[^.,;]{0,40}\s+from|(?:fine-?tun(?:e[ds]?|ing)|adapt(?:ed|ing)?)\s+(?!our\b|this\b)(?:(?:the|an?)\s+(?:(?:official|public(?:ly)?|open[- ]source(?:d)?|released|available|pre-?trained|existing|original|prior)\s+){1,3}|(?!the\b|an?\b|its\b|their\b)[a-z][a-z0-9._-]*(?:[’']s\s+|\s+(?:using|with|from|via)\s+))|evaluat(?:e[ds]?|ing)\s+(?:(?:(?:both|several|multiple|two|three|four|five|\d+)\s+)?(?:commercial\s+and\s+)?open[- ]source|(?!our\b|this\b|these\b|the\s+proposed\b)[^.,;]{1,50}\s+(?:using|with|via|from)\b)|run\s+its\s+public|partition(?:ed)?\s+[^.;]{0,120}\s+according\s+to)|our\s+(?:pipeline|system|method|framework|approach|architecture|model|implementation|baseline|setup|workflow|experiments?)\s+(?:uses?|utiliz(?:e[ds]?)|adopts?|reuses?|builds?\s+on|follows?|employs?|leverages?|loads?|relies\s+on|depends\s+on|incorporates?|integrates?)\s+(?:the|an?)\s+(?:official|public(?:ly)?|open[- ]source(?:d)?|released|available|pre-?trained|existing|original|prior)\b|(?:is|was|are|were)\s+implemented\s+(?:using|based\s+on)\s+(?:the\s+(?:official|public|open[- ]source|released)|an?\s+(?:public|open[- ]source|official|existing|prior))\b|(?:made\s+available|released)\s+by\s+the\s+authors\s+(?:is|are)\s+used)\b|(?:第三方|基线|已有工作|先前工作|其他作者|他人)/i;
const RESOURCE_AFFIRMATIVE = /\b(?:(?:available|released|published|open[- ]source(?:d)?)(?:\b|(?=(?:(\d{1,2})\1|\d{1,2})\b))|public\b)|\b(?:is|are)\s+(?:publicly\s+|openly\s+)?hosted\s+(?:at|on)\b|\b(?:can\s+be|is|are)\s+(?:publicly\s+|openly\s+)?(?:found|accessed|downloaded)\s+(?:at|on|via)\b|\b(?:we|authors?)\s+(?:(?:have|has)\s+)?(?:(?:publicly|openly|also|freely|hereby|jointly)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?)\b|\b(?:we|authors?)\b[^.;]{0,180}\band\s+(?:(?:publicly|openly|also|freely|hereby|jointly)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?)\b|\band\s+(?:(?:publicly|openly|also|freely|hereby|jointly)\s+){0,2}(?:release|provide|publish|share|open[- ]source)\s+our\b|(?:已|现已|公开|开源|发布|提供|可获取|可用)/i;
const GENERIC_FIRST_PARTY_RESOURCE = /\b(?:resources?|materials?)\s+(?:for|from)\s+(?:this|our|the)\s+(?:study|work|paper|project)\s+(?:are|is)\s+(?:publicly\s+)?available\b|\b(?:we|the\s+authors?)\s+(?:(?:have|has)\s+)?(?:release[ds]?|provide[ds]?)\s+(?:the\s+)?(?:resources?|materials?)\b/i;
const ATTACHED_FOOTNOTE_RESOURCE_LABEL = /\b\d{1,3}(?=(?:source[- ]code|codes?|codebase|implementation|software|repositor(?:y|ies)|repo|models?(?:\s+weights?)?|weights?|checkpoints?|data|datasets?|corpus|corpora|benchmarks?|demos?|demonstration|artifacts?|reproducibility|reproduction)\b)/gi;
const TRAILING_FOOTNOTE_RESOURCE_LABEL = /(?<=\b(?:source[- ]code|codes?|codebase|implementation|software|repositor(?:y|ies)|repo|models?|weights?|checkpoints?|data|datasets?|corpus|corpora|benchmarks?|demos?|demonstration|artifacts?|reproducibility|reproduction|materials?))(?:(\d{1,2})\1|\d{1,3})\b/g;
const TRAILING_FOOTNOTE_CAP_RESOURCE_LABEL = /(?<=\b(?:Source[- ]code|Codes?|Codebase|Implementation|Software|Repositor(?:y|ies)|Repo|Models?|Weights?|Checkpoints?|Data|Datasets?|Corpus|Corpora|Benchmarks?|Demos?|Demonstration|Artifacts?|Reproducibility|Reproduction|Materials?))(\d{1,2})\1\b(?=\s+\1\b)/g;

function foldRepositoryTokenLineBreaks(value) {
    const token = String(value || '').trim();
    if (!token || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(token)
        || /\r?\n[ \t]*\r?\n/u.test(token)) return null;
    const breaks = [...token.matchAll(/\r?\n[ \t]*/g)];
    if (breaks.length > 3) return null;
    for (const match of breaks) {
        const previous = token[match.index - 1] || '';
        const next = token[match.index + match[0].length] || '';
        // PDF 提取可能紧挨着 URL 分隔符换行。字母数字与字母数字直接相连，
        // 和把无关正文连起来无法区分，所以有意不支持这种恢复。
        if (!(previous === '/' || next === '/' || /[._~-]/.test(previous) || /[._~-]/.test(next))) {
            return null;
        }
    }
    const folded = token.replace(/\r?\n[ \t]*/g, '');
    return /\s/u.test(folded) ? null : folded;
}

function normalizePaperSourceRepositoryToken(value) {
    const token = foldRepositoryTokenLineBreaks(value);
    if (!token) return null;
    let parsed;
    try {
        parsed = new URL(/^https:\/\//i.test(token) ? token : `https://${token}`);
    } catch (_) {
        return null;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
        || parsed.hash || parsed.search || !SUPPORTED_REPOSITORY_HOSTS.has(parsed.hostname.toLowerCase())) {
        return null;
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length < 2 || segments.some(segment => !/^[A-Za-z0-9._~-]+$/.test(segment)
        || segment === '.' || segment === '..')) return null;
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.pathname = `/${segments.join('/')}`;
    return parsed.toString().replace(/\/$/, '');
}

// 只接受完整的作者试听声明；术语提及、引文和未知具名主体不授权演示身份。
function isAuthorAudioExamplesStatement(value) {
    return /^Audio examples are (?:publicly )?available at (?:https:\/\/[^\s"'<>`]+|\[RESOURCE_URL\])[.]?$/i.test(String(value || '').trim());
}

function localContextWindow(source, start, maxBackChars = 1500) {
    const before = source.slice(Math.max(0, start - maxBackChars), start);
    const paragraphs = before.split(/\n\s*\n/);
    return paragraphs.slice(-3).join('\n\n');
}

function hasUnclosedFenceBefore(source, start) {
    let fence = null;
    for (const line of source.slice(0, start).split('\n')) {
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        if (!marker) continue;
        if (!fence) fence = marker[0];
        else if (marker[0] === fence) fence = null;
    }
    return Boolean(fence);
}

function hasBlockingAttributionOrQuoteContext(source, start, end) {
    const local = localContextWindow(source, start);
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const currentLinePrefix = source.slice(Math.max(lineStart, start - 400), start);
    const immediatePrefix = source.slice(Math.max(0, start - 260), start);
    if (hasUnclosedFenceBefore(source, start)) return true;
    if (/^\s*['>]|^ {4}|<\/?(?:blockquote|pre|code)\b|<!--/im.test(local)) return true;
    if ((currentLinePrefix.match(/"/g) || []).length % 2 === 1) return true;
    if ((currentLinePrefix.match(/`/g) || []).length % 2 === 1) return true;
    const openCurly = (currentLinePrefix.match(/“/g) || []).length;
    const closeCurly = (currentLinePrefix.match(/”/g) || []).length;
    if (openCurly > closeCurly) return true;
    if (/^\s*['"“‘`]/.test(currentLinePrefix.trim()) && /['"”’`]\s*$/.test(source.slice(end, end + 4))) return true;
    if (/\b(?:quotes?|quoted|quotation|according\s+to|documentation|(?:external|third[- ]party|other|cited|their|official\s+baseline)\s+website|website\s+(?:description|statement|announcement|excerpt|states?|says?)|announcement|following\s+statement|following\s+two\s+paragraphs|cited\s+(?:article|abstract|paper|work))\b|\b(?:states?|stated|says?|said|writes?|wrote|reported|mentioned|noted|claimed)\b[^.\n]{0,120}(?:following|statement|declaration|excerpt|:)|引用|第三方|术语|以下声明|其他作者|另一篇工作/i.test(local)) {
        return true;
    }
    if (/\bet\s+al\b|\b(?:the|other)\s+authors?\b/i.test(immediatePrefix)) {
        return true;
    }
    return false;
}

const RETRACTION_OPTIONAL_ADJ = '(?:(?:full|complete|trained|pre-?trained|training|evaluation|eval|inference|reproduction|official|public|raw|annotated)\\s+){0,2}';
const RETRACTION_RESOURCE_NOUN = '(?:source[- ])?(?:codes?|codebase|implementation|models?\\s+weights?|models?|weights?|checkpoints?|benchmark\\s+datasets?|datasets?|benchmarks?|corpus|corpora|annotations?|audio\\s+samples?|scripts?|repository|repo|demos?|project\\s+page|homepage|spaces?|github|gitlab|hugging\\s*face(?:\\s+(?:spaces?|datasets?))?|modelscope(?:\\s+(?:datasets?|studios?))?|resources?|materials?|artifacts?)';
const EXTERNAL_OWNERSHIP_RE = /\b(?:belongs?\s+to|(?:owned|maintained|provided|developed|released|published|created)\s+by|hosted\s+by(?!\s+(?:GitHub|GitLab|Hugging\s*Face|ModelScope|Zenodo)\b))\s+(?!(?:us|our(?:\s+(?:team|group|lab|laboratory|authors?|organization|institution|university))?|the\s+authors?(?!\s+of\b)|ourselves)\b)/i;
const RETRACTION_MAKE_AVAILABLE_CLAUSE = `(?:made|make)\\s+(?:(?:(?:our|this|the|these|it|them)\\b|${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b)[^.!?\\n]{0,60}\\s+)?(?:publicly\\s+|openly\\s+)?available`;
const RETRACTION_RESTRICTED_PREDICATE = 'restricted(?!\\s+to\\s+(?:non[- ]?commercial|research|academic|educational|personal|evaluation|scientific|\\d|monophonic|single|clean|short|english|speech|audio|fixed|causal|offline|synthetic|in-domain)\\b)';
const INLINE_UNAVAILABLE_TAG_RE = /\b(?:(?:currently|still|strictly|presently)\s+)?(?:private|withheld|internal\s+only|unreleased|unavailable|closed[- ]source|proprietary|confidential|pending(?:\s+(?:approval|review|release))?|tbd|to\s+be\s+released|under\s+(?:anonymous\s+)?review|placeholder|coming\s+soon)\b/i;
function hasInlineUnavailableTag(value) {
    return INLINE_UNAVAILABLE_TAG_RE.test(stripComparativeClosedSourceContrast(value));
}
const INLINE_VERBLESS_NEG_RE = new RegExp(`^(?:(?:and|but|yet|however|though|although|while|whereas|currently|still|strictly|presently|unfortunately|also)[,:]?\\s+)*(?:(?:not|no\\s+longer)\\s+(?:(?:yet|currently|still)\\s+)*(?:public(?:ly)?|openly|available|released|open[- ]sourced|shared|accessible|made\\s+(?:publicly\\s+|openly\\s+)?available)|unreleased|unavailable|closed[- ]source|proprietary|confidential|internal\\s+only|placeholder|${RETRACTION_RESTRICTED_PREDICATE})\\b`, 'i');
const SHARED_BADGE_LEAD_RE = /^(?:[•·*$-]\s*)?(?:source[- ]code|codebase|code|models?|weights?|checkpoints?|datasets?|benchmarks?|demos?|project\s+page|homepage|github|gitlab|hugging\s*face(?:\s+(?:spaces?|datasets?))?|modelscope(?:\s+(?:datasets?|studios?))?|repository|repo|resources?|artifacts?)\s*[:(]/i;
function hasBadgeUnavailableOrVerblessNeg(badgeClause) {
    const raw = String(badgeClause || '').trim();
    if (!raw) return false;
    if (hasInlineUnavailableTag(raw)) return true;
    const strippedLead = raw.replace(SHARED_BADGE_LEAD_RE, '').trim();
    const leadEndedWithParen = /\(\s*$/.test(raw.slice(0, raw.length - strippedLead.length));
    let body = strippedLead.replace(/[.!?。]+$/, '').trim();
    if (leadEndedWithParen && body.endsWith(')')) {
        body = body.slice(0, -1).trim();
    } else if (body.startsWith('(') && body.endsWith(')')) {
        body = body.slice(1, -1).trim();
    }
    return Boolean(body) && (hasInlineUnavailableTag(body) || INLINE_VERBLESS_NEG_RE.test(body));
}
const INLINE_BADGE_HEADER_SPLIT_RE = /(?=\s+(?:source[- ]code|codebase|code|models?|weights?|checkpoints?|datasets?|benchmarks?|demos?|project\s+page|homepage|github|gitlab|hugging\s*face(?:\s+(?:spaces?|datasets?))?|modelscope(?:\s+(?:datasets?|studios?))?|repository|repo|resources?|artifacts?)\s*[:(])/i;
function splitBadgeBarSegments(line) {
    return String(line || '')
        .split(/(?:\$?[|·•]+\$?|(?:^|\s+)\/(?=\s+))/)
        .flatMap(seg => seg.split(INLINE_BADGE_HEADER_SPLIT_RE))
        .map(seg => seg.replace(/^\$+/, '').replace(/\$+$/, '').trim())
        .filter(Boolean);
}
const RETRACTION_FACET_PATTERNS = {
    code: /\b(?:source[- ]code|codes?|codebase|implementation|scripts?|repository|repo|github|gitlab)\b/i,
    model: /\b(?:models?|weights?|checkpoints?|repository|repo|hugging\s*face(?!\s+(?:datasets?|spaces?)\b)|modelscope(?!\s+(?:datasets?|studios?)\b))\b/i,
    dataset: /\b(?:datasets?|benchmarks?|corpus|corpora|annotations?|repository|repo|hugging\s*face\s+datasets?|modelscope\s+datasets?)\b/i,
    demo: /\b(?:demos?|project\s+page|homepage|audio\s+samples?|spaces?|hugging\s*face\s+spaces?|modelscope\s+studios?)\b/i,
    reproduction: /\b(?:reproduction|reproducibility|source[- ]code|codes?|codebase|scripts?|artifacts?|materials?|resources?|repository|repo|github|gitlab)\b/i
};
function demoPlatformForToken(token) {
    const normalized = normalizePaperSourceRepositoryToken(token) || String(token || '');
    if (/huggingface\.co\/spaces\//i.test(normalized)) return 'huggingface';
    if (/modelscope\.cn\/studios\//i.test(normalized)) return 'modelscope';
    return '';
}
function advanceEndPastUrlSuffix(source, end) {
    const str = String(source || '');
    let pos = end;
    if (pos < str.length && (str[pos] === '?' || str[pos] === '#'
        || (str[pos] === '/' && (str[pos + 1] === '?' || str[pos + 1] === '#')))) {
        const m = /^\/?[?#][^\s<>"'\]})>,;]*/.exec(str.slice(pos));
        if (m) {
            const cleaned = m[0].replace(/[),.;:!?，。；：！？、）》】」』]+$/u, '');
            pos += cleaned.length;
        }
    }
    return pos;
}

function isHostedDemoPlatformMismatch(text, expectedFacets, demoPlatform, { repoHostDemo = false } = {}) {
    if (!Array.isArray(expectedFacets) || !expectedFacets.includes('demo')) return false;
    if (/\b(?:project\s+page|homepage|audio\s+samples?|demos?)\b/i.test(text)) return false;
    if (repoHostDemo && /\b(?:repository|repo|github|gitlab)\b/i.test(text)) return false;
    const isHfSpace = /\bhugging\s*face\s+spaces?\b/i.test(text);
    const isMsStudio = /\bmodelscope\s+studios?\b/i.test(text);
    if (!isHfSpace && !isMsStudio) return false;
    const withoutPlatformClause = String(text || '')
        .replace(
            /(?:^|\b(?:and|&)\s+|[,;|·•]\s*)(?:(?:our|the|this)\s+)?(?:hugging\s*face\s+spaces?|modelscope\s+studios?)\b(?:(?!\s+(?:and|but|yet|though|although|while|whereas|&)\s+(?:also\s+)?(?:it|they|this|that|our|the|we|is|are|remains?|stays?|will|would|may|might|plan(?:s|ned)?|intend(?:s|ed)?|unable|unfortunately|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|has(?:n[’']t)?|have(?:n[’']t)?|did(?:n[’']t)?|do(?:n[’']t|es(?:n[’']t)?)?|not|no\s+longer|currently|still|strictly|presently|private|withheld|unreleased|unavailable|closed[- ]source|proprietary|confidential|placeholder|restricted|internal|coming\s+soon|pending|tbd|to\s+be\s+released|under\s+(?:anonymous\s+)?review)\b)[^.,;/|·•])*/gi,
            ''
        )
        .replace(/^[/,;:|·•\s]+/, '')
        .trim();
    if (withoutPlatformClause && (hasInlineUnavailableTag(withoutPlatformClause)
        || INLINE_VERBLESS_NEG_RE.test(withoutPlatformClause)
        || hasExplicitResourceRetractionPredicate(withoutPlatformClause))) {
        return false;
    }
    return !((isHfSpace && demoPlatform === 'huggingface') || (isMsStudio && demoPlatform === 'modelscope'));
}
function retractionMatchesFacet(facet, text, { repoHostDemo = false } = {}) {
    if (RETRACTION_FACET_PATTERNS[facet]?.test(text)) return true;
    if (facet === 'demo' && repoHostDemo && /\b(?:repository|repo|github|gitlab)\b/i.test(text)) return true;
    return false;
}

function hasExplicitResourceRetractionPredicate(rawSentence) {
    const sentence = stripComparativeClosedSourceContrast(rawSentence);
    return new RegExp(`\\b(?:is|are|remains?|stay[s]?)\\s+(?:(?:currently|still|yet|strictly|presently)\\s+)*(?:(?:not|no\\s+longer)\\s+(?:(?:yet|currently|still)\\s+)*(?:public(?:ly)?|available|released|open[- ]sourced|shared|accessible|maintained|made\\s+(?:publicly\\s+|openly\\s+)?available)|private|closed[- ]source|proprietary|unreleased|unavailable|confidential|${RETRACTION_RESTRICTED_PREDICATE}|withheld|internal\\s+only|(?:a\\s+)?placeholder|under\\s+(?:anonymous\\s+)?review|pending(?:\\s+(?:approval|review|release))?|to\\s+be\\s+released)\\b`, 'i').test(sentence)
        || /\b(?:isn[’']t|aren[’']t)\s+(?:(?:currently|still|yet)\s+)*(?:public(?:ly)?|available|released|open[- ]sourced|shared|accessible|made\s+(?:publicly\s+|openly\s+)?available)\b/i.test(sentence)
        || new RegExp(`\\b(?:(?:has|have)\\s+not|hasn[’']t|haven[’']t|did\\s+not|didn[’']t)\\s+(?:(?:yet|currently|still)\\s+)*(?:been\\s+)?(?:publicly\\s+|openly\\s+)?(?:release[d]?|publish(?:ed)?|provide[d]?|share[d]?|open[- ]source[d]?|${RETRACTION_MAKE_AVAILABLE_CLAUSE})\\b`, 'i').test(sentence)
        || new RegExp(`\\b(?:cannot|can[’']t|won[’']t|will\\s+not|do\\s+not|don[’']t|does\\s+not|doesn[’']t|are\\s+unable\\s+to|is\\s+unable\\s+to|unable\\s+to)\\s+(?:(?:yet|currently|still)\\s+)*(?:be\\s+(?:(?:yet|currently|still)\\s+)*(?:public(?:ly)?\\s+|openly\\s+)?(?:available|accessible|accessed|release[d]?|publish(?:ed)?|provide[d]?|share[d]?|open[- ]source[d]?|made\\s+(?:publicly\\s+|openly\\s+)?available)|(?:publicly\\s+|openly\\s+)?(?:release[d]?|publish(?:ed)?|provide[d]?|share[d]?|open[- ]source[d]?|${RETRACTION_MAKE_AVAILABLE_CLAUSE}))\\b`, 'i').test(sentence)
        || new RegExp(`\\b(?:will|would|may|might|plan(?:s|ned)?\\s+to|intend(?:s|ed)?\\s+to)\\s+(?:(?:soon|later|eventually)\\s+)*(?:be\\s+(?:(?:soon|later|eventually)\\s+)*(?:public(?:ly)?\\s+|openly\\s+)?(?:available|accessible|release[d]?|publish(?:ed)?|open[- ]source[d]?|made\\s+(?:publicly\\s+|openly\\s+)?available)|(?:publicly\\s+|openly\\s+)?(?:release[d]?|publish(?:ed)?|open[- ]source[d]?|${RETRACTION_MAKE_AVAILABLE_CLAUSE}))\\b`, 'i').test(sentence)
        || /\b(?:coming\s+soon|to\s+be\s+released|tbd|under\s+(?:anonymous\s+)?review|upon\s+(?:acceptance|publication))\b/i.test(sentence);
}

function isResourceBadgeOrTagLine(line) {
    return /^(?:[•·*|$-]\s*)?[A-Za-z0-9\s|·•$-]{0,40}(?::|\()[^\n]*https?:\/\//i.test(line)
        || (/https?:\/\//i.test(line) && !/[.!?。]$/.test(line))
        || /^(?:\[[^\]\n]{1,40}\](?:\s*[|·•/]?\s*)?)+$/.test(line)
        || (!/[.!?。]$/.test(line) && /^(?:[•·*-]\s*)?(?:arXiv|Paper|PDF|Source[- ]code|Codebase|Code|Demo|Project(?:\s+page)?|Homepage|GitHub|GitLab|Hugging\s*Face(?:\s+Space)?|ModelScope|Weights?|Checkpoints?|Models?|Datasets?|License|DOI|Repository|Repo)\s*[:(]/i.test(line));
}

function isUnpunctuatedResourceHeadingLine(line) {
    return !/[.!?。]$/.test(line) && (
        /^(?:(?:\d+(?:\.\d+)*|[IVX]+)\.?\s+)?(?:Abstract|Introduction|Related\s+Work|Background|Method(?:ology|s)?|Approach|Experiments?|Evaluation|Results?|Discussion|Conclusion(?:s)?|Limitations?|Ethics(?:\s+Statement)?|Broader\s+Impact|Reproducibility(?:\s+Statement)?|Appendix|References)\s*$/i.test(line)
        || /^(?:\d+(?:\.\d+)*\.?|[IVX]+\.?|[IVX]+-[A-Z]\.?|[A-Z](?:\.\d+)+)\s+[A-Z][A-Za-z0-9\s,&:/-]{1,70}$/.test(line)
        || /^Appendix\s+[A-Z0-9]+(?:\s*[:.-]\s*[A-Za-z0-9\s,&:/-]{1,60})?$/i.test(line)
        || /^(?:(?:Code|Data|Model|Artifact|Resource|Open[- ]Source)(?:\s+(?:and|&|\/)\s+(?:Code|Data|Model|Artifact|Resource|Open[- ]Source))*\s+(?:Availability|Release|Statement)|Availability\s+of\s+(?:Code|Data|Model|Artifact|Resource)[A-Za-z0-9\s,&/-]{0,40})$/i.test(line)
    );
}

const PRIOR_WORK_CONTEXT_SOURCE = '(?:\\b(?:most|many|existing|prior|previous|current|traditional|conventional|commercial|other|real[- ]world)\\s+(?:[a-z-]+\\s+){0,2}(?:models?|systems?|methods?|baselines?|datasets?|corpora|annotations?|benchmarks?|tools?|implementations?|codes?|weights?|apis?|services?)\\b|\\b(?:baselines?|prior\\s+work|previous\\s+work|existing\\s+work)\\b)';
const PRIOR_WORK_CONTEXT_RE = new RegExp(PRIOR_WORK_CONTEXT_SOURCE, 'i');
const PRIOR_WORK_BROAD_MAIN_RE = PRIOR_WORK_CONTEXT_RE;
const MAIN_CLAUSE_RETRACTION_VERB_LA = '(?!(?<!\\b(?:and|or)(?:\\s+(?:still|currently|often|also|yet|frequently|typically|generally|mostly|usually))?)\\s+(?:is|are|remains?|stays?|will|would|may|might|plan(?:s|ned)?|intend(?:s|ed)?|cannot|can[’\']t|won[’\']t|isn[’\']t|aren[’\']t|has(?:\\s+not|n[’\']t)?|have(?:\\s+not|n[’\']t)?|did(?:\\s+not|n[’\']t)?|do(?:\\s+not|n[’\']t|es(?:\\s+not|n[’\']t)?)?)\\s+(?:(?:currently|still|yet|strictly|presently|soon|later|eventually|not|no\\s+longer|be|been|public(?:ly)?|openly|unable|to)\\b|private|closed[- ]source|proprietary|unreleased|unavailable|confidential|withheld|internal\\s+only|(?:a\\s+)?placeholder|under\\s+(?:anonymous\\s+)?review|coming\\s+soon|pending|restricted|tbd|to\\s+be\\s+released|release[d]?|publish(?:ed)?|open[- ]source[d]?|make))';
const PRIOR_WORK_PREP_MOD_CORE = `\\b(?:(?:distilled|derived)\\s+from|(?:trained|built)\\s+(?:on|upon)|(?:of|for|on|using|from|against|with))\\s+(?:(?:evaluating|comparing(?:\\s+against)?|benchmarking|testing|training|running)\\s+)?${PRIOR_WORK_CONTEXT_SOURCE}`;
const PRIOR_WORK_PREP_MOD_RE = new RegExp(`${PRIOR_WORK_PREP_MOD_CORE}(?!,?\\s*(?:that|which)\\b)`, 'gi');
const PRIOR_WORK_PREP_MOD_WITH_REL_RE = new RegExp(
    `${PRIOR_WORK_PREP_MOD_CORE}(?:,\\s*(?:that|which)\\b[^,.;]{1,120},?|\\s+(?:that|which)\\b(?:\\s+(?:is|are|was|were|remains?|stays?|has|have|did|do(?:es)?|can|cannot|will|fail(?:s|ed)?|lack(?:s|ed)?))?(?:${MAIN_CLAUSE_RETRACTION_VERB_LA}[^,.;]){1,120})?`,
    'gi'
);
const SUBORDINATE_BECAUSE_RE = /(?<=\S\s+)(?:because|since|to\s+address\s+(?:the\s+)?(?:limitation|gap|issue|problem)\s+that)\b.*$/i;
const SUBORDINATE_REL_PRIOR_WORK_RE = new RegExp(
    `(?<=\\S\\s+)(?:where|that|which)\\s+(?:${PRIOR_WORK_CONTEXT_SOURCE}|\\bthey\\b)(?:\\s+(?:is|are|was|were|remains?|stays?|has|have|did|do(?:es)?|can|cannot|will|fail(?:s|ed)?|lack(?:s|ed)?))?(?:${MAIN_CLAUSE_RETRACTION_VERB_LA}[^,.;]){0,120}`,
    'gi'
);

function extractActiveRetractionClauses(clause) {
    const str = String(clause || '');
    const becauseMatch = SUBORDINATE_BECAUSE_RE.exec(str);
    if (becauseMatch) {
        const cleanedMain = str.slice(0, becauseMatch.index).replace(SUBORDINATE_REL_PRIOR_WORK_RE, ' ').replace(/\s+/g, ' ').trim();
        const subClause = becauseMatch[0];
        const results = cleanedMain ? [cleanedMain] : [];
        if (/^(?:because|since)\b/i.test(subClause)) {
            const body = subClause.replace(/^(?:because|since)\s+/i, '');
            const ownSubStartRe = new RegExp(
                `^(?:(?:(?:our|this\\s+(?:paper|work)(?:['’]s)?|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b`
                    + `|we\\b[^.;]{0,80}\\b(?:(?:our|this\\s+(?:paper|work)(?:['’]s)?|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b)`,
                'i'
            );
            const hasPredicateWordRe = /\b(?:is|are|was|were|remains?|stays?|has|have|had|will|would|may|might|can|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|did|do(?:es)?|released|available|unavailable|private|withheld|pending|restricted|proprietary|closed[- ]source|unreleased|under\s+(?:anonymous\s+)?review|coming\s+soon|tbd)\b/i;
            // Only split on bare `and|but` when the left side already carries a verb/predicate, keeping compound subjects like "our code and weights" intact.
            const subParts = [];
            let prev = 0;
            for (const m of body.matchAll(/\s*,\s*(?:and|but)\s+|\s+(?:and|but)\s+/gi)) {
                const left = body.slice(prev, m.index).trim();
                if (m[0].trimStart().startsWith(',') || hasPredicateWordRe.test(left)) {
                    if (left) subParts.push(left);
                    prev = m.index + m[0].length;
                }
            }
            const lastPart = body.slice(prev).trim();
            if (lastPart) subParts.push(lastPart);
            for (const part of subParts) {
                if (PRIOR_WORK_CONTEXT_RE.test(part.replace(PRIOR_WORK_PREP_MOD_WITH_REL_RE, ' '))) continue;
                if (!hasExplicitResourceRetractionPredicate(part)) continue;
                if (ownSubStartRe.test(part)) {
                    results.push(part);
                } else if (/^(?:it|they|we\b[^.;]{0,50}\b(?:it|them))\b/i.test(part) && cleanedMain
                    && !PRIOR_WORK_BROAD_MAIN_RE.test(cleanedMain)
                    && !/^We\s+(?:build|propose|present|introduce|develop|design|train|create|construct|formulate)\b/i.test(cleanedMain)
                    && !(/\b(?:outperforms?|surpass(?:es)?|beats?|exceeds?|address(?:es)?|overcomes?|mitigates?|solves?|improves?\s+on)\b/i.test(cleanedMain) && /^they\b/i.test(part))
                    && (new RegExp(`\\b(?:our|this\\s+(?:paper|work)(?:['’]s)?)\\s+${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b|\\bplaceholder\\b`, 'i').test(cleanedMain))
                    && (!/^they\b/i.test(part) || /\b(?:weights|checkpoints|models|datasets|benchmarks|codes|scripts|artifacts|resources|materials|demos|samples|and)\b/i.test(cleanedMain))) {
                    results.push(`${cleanedMain} (${part})`);
                }
            }
        }
        return results;
    }
    const cleaned = str.replace(SUBORDINATE_REL_PRIOR_WORK_RE, ' ').replace(/\s+/g, ' ').trim();
    return cleaned ? [cleaned] : [];
}

function isPriorWorkOnlyRetractionClause(mainClause, leadTransition, { allowAnaphoricFirstParty = false } = {}) {
    if (!PRIOR_WORK_CONTEXT_RE.test(mainClause)) return false;
    const anaphoricAlt = allowAnaphoricFirstParty ? '|(?:which|it|they)\\b' : '';
    const ownExplicitFirstPersonSubjectRe = new RegExp(
        `^${leadTransition}(?:(?:our|this\\s+(?:paper|work)(?:['’]s)?)\\s+${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b|We\\b[^.]{0,120}\\b(?:our|this\\s+(?:paper|work)(?:['’]s)?)\\s+${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b${anaphoricAlt})`,
        'i'
    );
    if (!ownExplicitFirstPersonSubjectRe.test(mainClause)) return true;
    const strippedPrepMod = mainClause.replace(PRIOR_WORK_PREP_MOD_RE, ' ');
    if (!PRIOR_WORK_CONTEXT_RE.test(strippedPrepMod)) return false;
    const strippedWithRel = mainClause.replace(PRIOR_WORK_PREP_MOD_WITH_REL_RE, ' ');
    if (!PRIOR_WORK_CONTEXT_RE.test(strippedWithRel) && hasExplicitResourceRetractionPredicate(strippedWithRel)) {
        return false;
    }
    return true;
}

function splitLeadingSubordinateClauseTagged(rawSentence) {
    const s = String(rawSentence || '').trim();
    const leadSub = /^(?:(?:(?:However|Unfortunately|Currently|At\s+present|In\s+practice|Also|Furthermore|Moreover|Additionally|Notably),?\s+|Note(?:\s+that\s+|\s*:\s*)))?(?:Since|Because|Although|Though|While|Whereas)\b/i.exec(s);
    if (!leadSub) return [{ text: s, isSubordinateLead: false }];
    const subPredRe = /\b(?:is|are|was|were|remains?|stays?|has|have|had|can|could|may|might|will|would|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|hasn[’']t|haven[’']t|did|do|does|don[’']t|doesn[’']t|didn[’']t|contains?|includes?|uses?|provides?|releases?|released|publishes?|published|shares?|shared|undergo(?:es|ing)?|awaits?|awaiting|under\s+(?:anonymous\s+)?review|private|public|available|unavailable|unreleased|withheld|pending|restricted)\b/i;
    const mainLeadRe = new RegExp(
        `^(?:(?:only|here|currently|presently|still|unfortunately|at\\s+present|for\\s+now|in\\s+practice),?\\s+)*(?:our|the|this|these|we|it|they|${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN})\\b`,
        'i'
    );
    const bodyStart = leadSub.index + leadSub[0].length;
    const commaRe = /,\s+/g;
    commaRe.lastIndex = bodyStart;
    let m;
    while ((m = commaRe.exec(s)) !== null) {
        const subBody = s.slice(bodyStart, m.index);
        const mainPart = s.slice(m.index + m[0].length).trim();
        if (subPredRe.test(subBody) && mainLeadRe.test(mainPart)) {
            const left = s.slice(0, m.index).trim();
            const out = [];
            if (left) out.push({ text: left, isSubordinateLead: true });
            if (mainPart) out.push({ text: mainPart, isSubordinateLead: false });
            return out.length ? out : [{ text: s, isSubordinateLead: false }];
        }
    }
    return [{ text: s, isSubordinateLead: false }];
}

function splitLeadingSubordinateClause(rawSentence) {
    return splitLeadingSubordinateClauseTagged(rawSentence).map(item => item.text);
}

function splitCoordinatedRetractionClauses(rawSentence) {
    const s = String(rawSentence || '').trim();
    if (!s) return [];
    const coordSplitRe = new RegExp(
        `[;；]\\s*|,\\s*(and|but)\\s+(?=(?:(?:only|here|currently|presently|still|unfortunately|for\\s+now)\\s+)?(?:our|the|this|these|we|${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN})\\b)|,\\s*(?=(?:while|whereas|though|although)\\s+(?:(?:only|here|currently|presently|still|unfortunately|for\\s+now)\\s+)?(?:our|the|this|these|we|${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN})\\b)`,
        'gi'
    );
    const leftPredRe = /\b(?:is|are|was|were|remains?|stays?|has|have|had|can|could|may|might|will|would|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|hasn[’']t|haven[’']t|did|do|does|don[’']t|doesn[’']t|didn[’']t|release[ds]?|available|unavailable|private|withheld|pending|restricted|open[- ]source[ds]?|publish(?:es|ed)?|provide[ds]?|share[ds]?|host(?:s|ed)?|contains?|includes?|under\s+(?:anonymous\s+)?review)\b/i;
    const parts = [];
    let prev = 0;
    for (const m of s.matchAll(coordSplitRe)) {
        const conj = String(m[1] || '').toLowerCase();
        const left = s.slice(prev, m.index).trim();
        // Do not split Oxford-comma subject lists ("dataset, models, and benchmarks are ...") before any verb.
        if (conj === 'and' && !leftPredRe.test(left)) continue;
        if (left) parts.push(left);
        prev = m.index + m[0].length;
    }
    const tail = s.slice(prev).trim();
    if (tail) parts.push(tail);
    return parts.length ? parts : [s];
}

function hasFollowingResourceRetraction(source, rawEnd, expectedFacets = null, options = {}) {
    const end = advanceEndPastUrlSuffix(source, rawEnd);
    const repoHostDemo = Boolean(options?.repoHostDemo);
    const demoPlatform = String(options?.demoPlatform || '');
    const startOffset = source[end] === '.' ? end + 1 : end;
    const paragraphEnd = source.indexOf('\n\n', startOffset);
    const nextParagraphStart = paragraphEnd < 0 ? -1
        : paragraphEnd + source.slice(paragraphEnd).match(/^\s*/)[0].length;
    const nextParagraphEnd = nextParagraphStart < 0 ? -1 : source.indexOf('\n\n', nextParagraphStart);
    const followingEnd = nextParagraphStart >= 0
        ? (nextParagraphEnd < 0 ? source.length : nextParagraphEnd)
        : (paragraphEnd < 0 ? source.length : paragraphEnd);
    const following = source.slice(end, Math.min(followingEnd, end + 600)).replace(/\r\n/g, '\n');
    const rawLines = following.split('\n');
    if (rawLines.length > 0) {
        // Strip a single trailing '/' that belongs to the normalized URL itself before stripping closing punctuation,
        // preserving separator slashes like ") / GitHub (placeholder)" for firstLineBarrier.
        rawLines[0] = rawLines[0].replace(/^\/(?=$|[)\]}.,;: \t])/, '').replace(/^[)\]}.,;: \t]+/, '');
        // If line 0 starts with benign parenthetical(s) followed by a badge separator (e.g. "(v1.0) | Code: private"),
        // strip the benign parenthetical so firstLineBarrier/splitBadgeBarSegments still see the badge bar.
        const strippedLeadingParen = rawLines[0].replace(/^(?:\([^)\n]{1,80}\)\s*)+/, '');
        if (strippedLeadingParen !== rawLines[0] && (/^[/|·•$]/.test(strippedLeadingParen) || SHARED_BADGE_LEAD_RE.test(strippedLeadingParen))) {
            rawLines[0] = strippedLeadingParen;
        }
    }
    const isStandaloneUrlLine = line => /^https?:\/\/\S+\.?$/i.test(line);
    const blocks = [];
    let currentLines = [];
    const flushCurrent = () => {
        if (currentLines.length > 0) {
            blocks.push(currentLines.join(' '));
            currentLines = [];
        }
    };
    for (let idx = 0; idx < rawLines.length; idx += 1) {
        const trimmed = rawLines[idx].trim();
        if (!trimmed) {
            flushCurrent();
            continue;
        }
        const firstLineBarrier = idx === 0 && (
            /^[/|·•$]/.test(trimmed)
            || /^\([^)\n]{1,80}\)$/.test(trimmed)
            || /^(?:\[[^\]\n]{1,40}\](?:\s*[|·•/]?\s*)?)+$/.test(trimmed)
            || /^[-–—,]?\s*[A-Za-z0-9\s]{1,24}:/.test(trimmed)
            || /https?:\/\//i.test(trimmed)
        );
        if (firstLineBarrier || isStandaloneUrlLine(trimmed) || isResourceBadgeOrTagLine(trimmed) || isUnpunctuatedResourceHeadingLine(trimmed)) {
            flushCurrent();
            if (firstLineBarrier || isResourceBadgeOrTagLine(trimmed)) {
                for (const seg of splitBadgeBarSegments(trimmed)) {
                    if (!/https?:\/\//i.test(seg)) blocks.push(seg);
                }
            } else {
                blocks.push(trimmed);
            }
            continue;
        }
        currentLines.push(trimmed);
    }
    flushCurrent();
    const sentences = blocks.flatMap(block => block.split(/(?<=[.!?])\s+/))
        .flatMap(splitLeadingSubordinateClause)
        .flatMap(splitCoordinatedRetractionClauses)
        .flatMap(splitLeadingSubordinateClause);
    return sentences.some(rawSentence => {
        const sentence = rawSentence.replace(/\s+/g, ' ').trim();
        if (!sentence) return false;
        const isBadge = SHARED_BADGE_LEAD_RE.test(sentence);
        const leadTransition = '(?:(?:(?:However|Note(?:\\s+that)?|Unfortunately|Currently|At\\s+present|For\\s+now|In\\s+practice|Only|Here|Although|Though|While|Whereas|Since|Because)[:,]?|Due\\s+to\\s+[^,.\\n]{1,60},)\\s+)*';
        const ownResource = isBadge
            || new RegExp(`^${leadTransition}(?:(?:our|this|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b`, 'i').test(sentence)
            || new RegExp(`^${leadTransition}We\\b[^.]{0,120}\\b(?:(?:our|this|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b`, 'i').test(sentence);
        if (!ownResource) return false;
        const activeClauses = isBadge ? [sentence] : extractActiveRetractionClauses(sentence);
        return activeClauses.some(mainClause => {
            if (!mainClause || (!isBadge && isPriorWorkOnlyRetractionClause(mainClause, leadTransition))) return false;
            if (Array.isArray(expectedFacets) && expectedFacets.length > 0) {
                if (isHostedDemoPlatformMismatch(mainClause, expectedFacets, demoPlatform, { repoHostDemo })) return false;
                const matchesExpected = expectedFacets.some(facet => retractionMatchesFacet(facet, mainClause, { repoHostDemo }));
                const matchesOther = Object.keys(RETRACTION_FACET_PATTERNS)
                    .some(facet => !expectedFacets.includes(facet) && retractionMatchesFacet(facet, mainClause, { repoHostDemo }));
                if (!matchesExpected && matchesOther) return false;
            }
            const externalOwnership = EXTERNAL_OWNERSHIP_RE.test(mainClause);
            if (externalOwnership) return true;
            return hasExplicitResourceRetractionPredicate(mainClause)
                || (isBadge && hasBadgeUnavailableOrVerblessNeg(mainClause));
        });
    });
}

function hasPrecedingResourceRetractionOrDeferral(source, limitPos, expectedFacets = null, options = {}) {
    if (limitPos <= 0) return false;
    const repoHostDemo = Boolean(options?.repoHostDemo);
    const demoPlatform = String(options?.demoPlatform || '');
    const precedingBlock = source.slice(Math.max(0, limitPos - 320), limitPos).replace(/\r\n/g, '\n').split('\n\n').at(-1) || '';
    if (!precedingBlock.trim()) return false;
    const isStandaloneUrlLine = line => /^https?:\/\/\S+\.?$/i.test(line);
    // Join wrapped prose lines into blocks; split badge bars on | · • / and inline headers and keep every non-URL badge segment.
    const blocks = [];
    let current = [];
    const flush = () => {
        if (current.length) {
            blocks.push(current.join(' '));
            current = [];
        }
    };
    for (const rawLine of precedingBlock.split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed || isStandaloneUrlLine(trimmed) || isUnpunctuatedResourceHeadingLine(trimmed)) {
            flush();
            continue;
        }
        if (isResourceBadgeOrTagLine(trimmed)) {
            flush();
            for (const seg of splitBadgeBarSegments(trimmed)) {
                if (!/https?:\/\//i.test(seg)) blocks.push(seg);
            }
            continue;
        }
        current.push(trimmed);
    }
    flush();
    const clauses = blocks.flatMap(block => block.split(/(?<=[.!?。])\s+/))
        .flatMap(splitLeadingSubordinateClause)
        .flatMap(splitCoordinatedRetractionClauses)
        .flatMap(splitLeadingSubordinateClause);
    const leadTransition = '(?:(?:(?:However|Note(?:\\s+that)?|Unfortunately|Currently|At\\s+present|For\\s+now|In\\s+practice|Only|Here|Although|Though|While|Whereas|Since|Because)[:,]?|Due\\s+to\\s+[^,.\\n]{1,60},)\\s+)*';
    const ownResourceLeadRe = new RegExp(`^${leadTransition}(?:(?:our|this|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b`, 'i');
    const weResourceLeadRe = new RegExp(`^${leadTransition}We\\b[^.]{0,120}\\b(?:(?:our|this|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN}\\b`, 'i');
    return clauses.some(raw => {
        const clause = raw.replace(/\s+/g, ' ').trim();
        if (!clause) return false;
        const isBadge = SHARED_BADGE_LEAD_RE.test(clause);
        const isOwnOrBadge = isBadge || ownResourceLeadRe.test(clause) || weResourceLeadRe.test(clause);
        if (!isOwnOrBadge) return false;
        const activeClauses = isBadge ? [clause] : extractActiveRetractionClauses(clause);
        return activeClauses.some(mainClause => {
            if (!mainClause || (!isBadge && isPriorWorkOnlyRetractionClause(mainClause, leadTransition))) return false;
            if (Array.isArray(expectedFacets) && expectedFacets.length > 0) {
                if (isHostedDemoPlatformMismatch(mainClause, expectedFacets, demoPlatform, { repoHostDemo })) return false;
                const matchesExpected = expectedFacets.some(facet => retractionMatchesFacet(facet, mainClause, { repoHostDemo }));
                const matchesOther = Object.keys(RETRACTION_FACET_PATTERNS)
                    .some(facet => !expectedFacets.includes(facet) && retractionMatchesFacet(facet, mainClause, { repoHostDemo }));
                if (!matchesExpected && matchesOther) return false;
            }
            return hasExplicitResourceRetractionPredicate(mainClause)
                || (isBadge && hasBadgeUnavailableOrVerblessNeg(mainClause));
        });
    });
}

const RESERVED_HF_PREFIXES = new Set([
    'spaces', 'datasets', 'collections', 'papers', 'docs', 'blog', 'tasks', 'models',
    'organizations', 'join', 'login', 'signup', 'pricing', 'enterprise', 'settings',
    'inference-endpoints', 'chat', 'learn', 'course', 'posts', 'evaluate', 'api',
    'new', 'hub', 'support', 'terms-of-service', 'privacy'
]);

function classifyRepositoryHostFacets(url) {
    if (typeof url !== 'string' || /[\s\u0000-\u001f\u007f?#\\%]/.test(url)) return null;
    const schemeMatch = /^https:\/\/([^/]+)(\/.*)?$/i.exec(url);
    if (!schemeMatch) return null;
    const rawPath = schemeMatch[2] || '';
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPath) || /\/\//.test(rawPath)) return null;
    let parsed;
    try { parsed = new URL(url); } catch (_) { return null; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port
        || parsed.search || parsed.hash) return null;
    if (schemeMatch[1].toLowerCase() !== parsed.hostname.toLowerCase()) return null;
    if (parsed.pathname.replace(/\/$/, '') !== rawPath.replace(/\/$/, '')) return null;
    const host = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.some(seg => !/^[A-Za-z0-9._~-]+$/.test(seg) || seg === '.' || seg === '..' || seg.endsWith('.'))) return null;
    const first = (segments[0] || '').toLowerCase();
    if (host === 'github.com' || host === 'gitlab.com') return segments.length >= 2 ? ['code'] : null;
    if (host === 'huggingface.co') {
        if (first === 'spaces') return segments.length >= 3 ? ['demo'] : null;
        if (first === 'datasets') return segments.length >= 3 ? ['dataset'] : null;
        if (first === 'collections') return segments.length >= 3 ? ['model'] : null;
        if (RESERVED_HF_PREFIXES.has(first)) return null;
        return segments.length >= 2 ? ['model'] : null;
    }
    if (host === 'modelscope.cn') {
        if (first === 'studios') return segments.length >= 3 ? ['demo'] : null;
        if (first === 'datasets') return segments.length >= 3 ? ['dataset'] : null;
        if (first === 'models') return segments.length >= 3 ? ['model'] : null;
        return null;
    }
    return null;
}

// 紧随作者第一人称公开发布句之后的独立 URL 块（例如 WeMM-Video：
// "We publicly release the WeMM-Video family along with our evaluation and reproduction pipeline...\nhttps://...\nhttps://..."）
function standaloneReleaseBlockMatch(source, token, start) {
    const url = normalizePaperSourceRepositoryToken(token);
    if (!url || /\r?\n/.test(token)) return null;
    const hostFacets = classifyRepositoryHostFacets(url);
    if (!hostFacets) return null;
    const end = start + token.length;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const lineEndRaw = source.indexOf('\n', end);
    const lineEnd = lineEndRaw < 0 ? source.length : lineEndRaw;
    if (source.slice(lineStart, start).trim() !== '' || !/^\/?\.?\s*$/.test(source.slice(end, lineEnd))) {
        return null;
    }
    // 向上跳过至多 3 条连续独立 HTTPS URL 行，不得跨越空行
    let cursor = lineStart;
    let skippedUrls = 0;
    while (cursor > 0 && skippedUrls < 3) {
        const prevEnd = cursor - 1;
        const prevStart = source.lastIndexOf('\n', prevEnd - 1) + 1;
        const prevLine = source.slice(prevStart, prevEnd).trim();
        if (!prevLine) return null;
        if (/^https:\/\/[^\s<>"]+\.?$/i.test(prevLine)) {
            skippedUrls += 1;
            cursor = prevStart;
            continue;
        }
        break;
    }
    if (cursor <= 0) return null;
    const prevLineEnd = cursor - 1;
    const immediatePrevStart = source.lastIndexOf('\n', prevLineEnd - 1) + 1;
    const immediatePrevLine = source.slice(immediatePrevStart, prevLineEnd).trim();
    // 紧邻独立 URL 块上方不得是孤立脚注编号行（如 "1"），且须以句末标点收尾
    if (!immediatePrevLine || /^\d{1,3}$/.test(immediatePrevLine) || !/[.!?。:：]$/.test(immediatePrevLine)) {
        return null;
    }
    const prevBlockStart = Math.max(0, prevLineEnd - 800);
    const prevChunk = source.slice(prevBlockStart, prevLineEnd);
    const blankSep = prevChunk.lastIndexOf('\n\n');
    const scanChunk = blankSep >= 0 ? prevChunk.slice(blankSep + 2) : prevChunk;
    const scanOffset = blankSep >= 0 ? prevBlockStart + blankSep + 2 : prevBlockStart;
    // 取紧贴 URL 块之前的最后一个完整句
    const trimmedScan = scanChunk.replace(/\s+$/, '');
    if (!trimmedScan) return null;
    const bodyWithoutFinalDot = trimmedScan.replace(/[.!?。]\s*$/, '');
    const lastBoundary = Math.max(
        bodyWithoutFinalDot.lastIndexOf('. '),
        bodyWithoutFinalDot.lastIndexOf('.\n'),
        bodyWithoutFinalDot.lastIndexOf('! '),
        bodyWithoutFinalDot.lastIndexOf('? '),
        bodyWithoutFinalDot.lastIndexOf('。')
    );
    const relSentenceStart = lastBoundary < 0 ? 0 : lastBoundary + (bodyWithoutFinalDot[lastBoundary] === '。' ? 1 : 2);
    const sentenceStart = scanOffset + relSentenceStart;
    const sentence = source.slice(sentenceStart, prevLineEnd).trim();
    if (!sentence || sentence.length > 600) return null;
    if (hasNotReleasedContext(sentence) || THIRD_PARTY_RESOURCE.test(sentence)
        || /\b(?:their|external|another)\b/i.test(sentence)
        || /\b(?:from|by)\s+[A-Z][A-Za-z0-9_-]+\b/.test(sentence)) return null;
    if (hasBlockingAttributionOrQuoteContext(source, sentenceStart, end)) return null;
    const firstPersonRelease = /^(?:(?:Furthermore|Additionally|Moreover|Specifically|Finally|In\s+addition),?\s+)?(?:To\s+[^,.]{1,80},\s+)?(?:Unlike\s+[^,.]{1,80},\s+)?(?:We|This\s+(?:paper|work))\s+(?:publicly\s+|openly\s+)?(?:release[ds]?|open[- ]source[ds]?|provide[ds]?|share[ds]?|publish(?:ed)?|make[s]?\s+(?:publicly\s+)?available)\b/i.test(sentence)
        || /^Our\s+(?:source[- ]code|codes?|codebase|models?|weights?|checkpoints?|datasets?|benchmarks?|evaluation|reproduction|pipeline|family)\b[^.\n]{0,160}\b(?:is|are)\s+(?:publicly\s+|openly\s+)?(?:available|released|open[- ]sourced)\b/i.test(sentence);
    if (!firstPersonRelease) return null;
    // 确认发布句实际覆盖该主机对应的资源形态，避免无关链接借用或错配类型
    const mentionsCode = /\b(?:codes?|codebase|source[- ]code|implementation|repo(?:sitory)?|pipeline|reproduction|evaluation|scripts?|toolkit|framework)\b/i.test(sentence);
    const mentionsModel = /\b(?:models?|weights?|checkpoints?|family|pretrained|backbone)\b/i.test(sentence);
    const mentionsDataset = /\b(?:datasets?|corpus|corpora|benchmarks?|annotations?|data\s+release)\b/i.test(sentence);
    const mentionsDemo = /\b(?:demos?|demo\s+page|audio\s+samples?|space|interactive\s+demo|showcase)\b/i.test(sentence);
    const parsedHost = new URL(url).hostname.toLowerCase();
    let matchedFacets = [];
    if (parsedHost === 'github.com' || parsedHost === 'gitlab.com') {
        if (mentionsCode) matchedFacets.push('code');
        if (mentionsDataset && !mentionsCode) matchedFacets.push('dataset');
    } else if (hostFacets.includes('demo')) {
        if (mentionsDemo || mentionsModel) matchedFacets.push('demo');
    } else if (hostFacets.includes('dataset')) {
        if (mentionsDataset) matchedFacets.push('dataset');
    } else if (hostFacets.includes('model')) {
        if (mentionsModel) matchedFacets.push('model');
    }
    if (!matchedFacets.length) return null;
    const blockRetractionOpts = {
        demoPlatform: demoPlatformForToken(url),
        repoHostDemo: Boolean(classifyRepositoryHostFacets(url)?.includes('code'))
    };
    if (hasFollowingResourceRetraction(source, end, matchedFacets, blockRetractionOpts)
        || matchedFacets.some(facet => hasInlineTailRetraction(source, end, facet, blockRetractionOpts))) return null;
    const quote = source.slice(sentenceStart, end);
    return { quote, facets: matchedFacets };
}

function isInHeaderOrAbstractRegion(source, start) {
    const introMatch = /(?:^|\n)[ \t]*(?:(?:1|I)\.?\s+Introduction\b|Introduction[ \t]*(?:\r?\n|$)|(?:2|II)\.?\s+Related\s+Work\b)/i.exec(source);
    if (introMatch) return start <= introMatch.index;
    if (source.length > 4000) return start <= 3500;
    return true;
}

function isBlockedByPrecedingColonHeading(source, lineStart, prefixBeforeLabel, explicitFirstPartyPrefix = false) {
    if (lineStart <= 1 || explicitFirstPartyPrefix) return false;
    const startsWithBadgeLabel = /^(?:[•·*-]\s*)?(?:Project\s+page|Homepage|Demo\s+page|Online\s+Demo|GitHub|GitLab|Hugging\s*Face(?:\s+Space)?|ModelScope|Source[- ]code|Codebase|Code|Models?|Datasets?|Demo|Paper|arXiv|Weights?|Checkpoints?|Repository|Repo|Space)\s*(?::|\()/i.test(prefixBeforeLabel)
        || /https?:\/\//i.test(prefixBeforeLabel);
    const looksLikeProseSentence = prefixBeforeLabel.split(/\s+/).length >= 4 && /\b[a-z]{3,}\b/.test(prefixBeforeLabel);
    if (prefixBeforeLabel && !startsWithBadgeLabel && /[.!?。]\s*$/.test(prefixBeforeLabel) && looksLikeProseSentence) {
        return false;
    }
    const isStackedBadgeOrUrlLine = trimmed => (
        /^(?:[•·*-]\s*)?(?:Project\s+page|Homepage|Demo\s+page|Online\s+Demo|GitHub|GitLab|Hugging\s*Face(?:\s+Space)?|ModelScope|Source[- ]code|Codebase|Code|Models?|Datasets?|Demo|Paper|arXiv|Weights?|Checkpoints?|Repository|Repo|Space)\s*(?::|\()/i.test(trimmed)
        || /^https?:\/\/\S+\.?$/i.test(trimmed)
        || (/https?:\/\//i.test(trimmed) && !/[.!?。]$/.test(trimmed))
    );
    const prevLines = source.slice(0, lineStart - 1).split('\n');
    let idx = prevLines.length - 1;
    let skipped = 0;
    let consecutiveBlanks = 0;
    while (idx >= 0 && skipped < 6) {
        const trimmed = prevLines[idx].trim();
        if (!trimmed) {
            consecutiveBlanks += 1;
            if (consecutiveBlanks > 1) return false;
            idx -= 1;
            continue;
        }
        if (isStackedBadgeOrUrlLine(trimmed) && !/:\s*$/.test(trimmed)) {
            consecutiveBlanks = 0;
            skipped += 1;
            idx -= 1;
            continue;
        }
        return /:\s*$/.test(trimmed)
            && !/^(?:abstract|we|our|this\s+(?:paper|work))\b/i.test(trimmed);
    }
    return false;
}

// PDF 文本抽取会把项目符号保留为页眉前的装饰字符（例如 U+0080、§、·、•）。
// 只移除标签前独占的装饰前缀；带有机构/基线/第三方文字的引导不得借装饰符混入。
const LEADING_DECORATIVE_BADGE_PREFIX_RE = /^[\s\u0080-\u009f§·•]+/u;
function badgePrefixBeforeLabel(rawPrefix) {
    return String(rawPrefix || '').trim().replace(LEADING_DECORATIVE_BADGE_PREFIX_RE, '');
}

// 作者页眉/摘要末尾的简洁官方资源标签（如 "Project page: https://..."、"Project Page (https://...)"、
// "GitHub (https://github.com/...)"、"Hugging Face (https://huggingface.co/...)"）
function conciseAuthorResourceBadgeMatch(source, token, start) {
    if (!token || /\r?\n/.test(token)) return null;
    const end = advanceEndPastUrlSuffix(source, start + token.length);
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const beforeOnLine = source.slice(lineStart, start);
    if (hasBlockingAttributionOrQuoteContext(source, start, end)) return null;
    const lineEndRaw = source.indexOf('\n', end);
    const lineEnd = lineEndRaw < 0 ? source.length : lineEndRaw;
    const hasScopedBadgeBlocker = exactLabelStart => {
        const prefixOnLine = source.slice(lineStart, exactLabelStart);
        let lastSlashSep = -1;
        for (const sm of prefixOnLine.matchAll(/(?:^|\s)\/(?=\s|$)/g)) {
            lastSlashSep = sm.index + sm[0].length - 1;
        }
        const lastSentenceStop = Math.max(
            prefixOnLine.lastIndexOf('.'),
            prefixOnLine.lastIndexOf('!'),
            prefixOnLine.lastIndexOf('?'),
            prefixOnLine.lastIndexOf('。'),
            prefixOnLine.lastIndexOf(';'),
            prefixOnLine.lastIndexOf('；'),
            prefixOnLine.lastIndexOf('|'),
            prefixOnLine.lastIndexOf('·'),
            prefixOnLine.lastIndexOf('•'),
            lastSlashSep
        );
        const badgeClauseStart = lastSentenceStop >= 0 ? lineStart + lastSentenceStop + 1 : lineStart;
        const rawTail = source.slice(end, Math.min(lineEnd, end + 80));
        const tailStopMatch = /[|·•]|(?:\s+)\/(?=\s+)|https?:\/\/|(?:\s+)(?:GitHub|GitLab|Hugging\s*Face(?:\s+(?:Spaces?|Datasets?))?|ModelScope(?:\s+(?:Datasets?|Studios?|Models?))?|Source[- ]code|Codebase|Code|(?:Online\s+)?Demos?(?:\s+Page)?|Project\s+Page|Homepage|Paper|arXiv|PDF|Datasets?|Models?|Weights?|Checkpoints?|Repositor(?:y|ies)|Repo|Spaces?)\s*[:(]/i.exec(rawTail);
        const badgeTail = tailStopMatch ? rawTail.slice(0, tailStopMatch.index) : rawTail;
        const badgeClause = source.slice(badgeClauseStart, end) + badgeTail;
        return hasNotReleasedContext(badgeClause) || THIRD_PARTY_RESOURCE.test(badgeClause)
            || hasInlineUnavailableTag(badgeTail)
            || INLINE_CITATION_RE.test(badgeClause)
            || /\bet\s+al\b/i.test(badgeClause);
    };
    const inHeaderRegion = isInHeaderOrAbstractRegion(source, start);
    const normalizedRepoUrl = normalizePaperSourceRepositoryToken(token);
    const repoHostDemo = Boolean(normalizedRepoUrl && classifyRepositoryHostFacets(normalizedRepoUrl)?.includes('code'));
    const demoPlatform = demoPlatformForToken(token);
    // 1. Project page / Homepage / Demo page 标签
    const demoBadge = /(?:^|[.!?|$\s§\u0080-\u009f])(Project\s+[Pp]age|Homepage|Demo\s+[Pp]age|Online\s+Demo)\s*(?::\s*|\(\s*)$/i.exec(beforeOnLine);
    if (demoBadge) {
        if (hasFollowingResourceRetraction(source, end, ['demo'], { repoHostDemo, demoPlatform })
            || hasInlineTailRetraction(source, end, 'demo', { repoHostDemo, demoPlatform })) return null;
        const exactLabelStart = lineStart + beforeOnLine.lastIndexOf(demoBadge[1]);
        if (hasScopedBadgeBlocker(exactLabelStart)) return null;
        const prefixBeforeLabel = badgePrefixBeforeLabel(source.slice(lineStart, exactLabelStart));
        const explicitFirstPartyPrefix = /(?:^|\s)(?:our|this\s+(?:paper|work)(?:'s|’s)?)$/i.test(prefixBeforeLabel);
        if (!inHeaderRegion && !explicitFirstPartyPrefix) return null;
        // 排除第三方命名主体引导（如 "ExternalLib Project Page:"、"Baseline project page:"）
        if (prefixBeforeLabel && !/(?:[.!?|$·•]\s*$|(?:^|\s)\/\s*$)/.test(prefixBeforeLabel)
            && !explicitFirstPartyPrefix
            && !(inHeaderRegion && /(?:^|\s)the$/i.test(prefixBeforeLabel))) {
            return null;
        }
        // 若上一非空行以冒号结尾且不像摘要/第一人称句（如 "AudioLDM2:\nProject page: https://..."），整条徽章栏均拒绝
        if (isBlockedByPrecedingColonHeading(source, lineStart, prefixBeforeLabel, explicitFirstPartyPrefix)) {
            return null;
        }
        const endWithSlash = (beforeOnLine.trimEnd().endsWith('(') && source[end] === '/' && source[end + 1] === ')') ? end + 1 : end;
        const closeParen = beforeOnLine.trimEnd().endsWith('(') && source[endWithSlash] === ')' ? 1 : 0;
        const quote = source.slice(exactLabelStart, endWithSlash + closeParen);
        if (hasPrecedingResourceRetractionOrDeferral(source, exactLabelStart, ['demo'], { repoHostDemo, demoPlatform })) return null;
        return { quote, facets: ['demo'] };
    }
    // 2. 文档页眉/摘要区的 GitHub / GitLab / Hugging Face / ModelScope 徽章
    const repoBadge = /(?:^|[|$\s·•§\u0080-\u009f])(GitHub|GitLab|Hugging\s*Face|ModelScope)\s*(?::\s*|\(\s*)$/i.exec(beforeOnLine);
    if (repoBadge) {
        const url = normalizePaperSourceRepositoryToken(token);
        if (!url) return null;
        const hostFacets = classifyRepositoryHostFacets(url);
        if (!hostFacets) return null;
        if (hasFollowingResourceRetraction(source, end, hostFacets, { demoPlatform })
            || hostFacets.some(facet => hasInlineTailRetraction(source, end, facet, { demoPlatform }))) return null;
        const parsed = new URL(url);
        const labelLower = repoBadge[1].toLowerCase().replace(/\s+/g, '');
        if ((labelLower === 'github' && parsed.hostname !== 'github.com')
            || (labelLower === 'gitlab' && parsed.hostname !== 'gitlab.com')
            || (labelLower === 'huggingface' && parsed.hostname !== 'huggingface.co')
            || (labelLower === 'modelscope' && parsed.hostname !== 'modelscope.cn')) {
            return null;
        }
        // 仅允许在文档开头/页眉/摘要区（1 Introduction 之前），禁止正文实验/相关工作误认第三方链接
        if (!inHeaderRegion) return null;
        const exactLabelStart = lineStart + beforeOnLine.lastIndexOf(repoBadge[1]);
        if (hasScopedBadgeBlocker(exactLabelStart)) return null;
        const prefixBeforeLabel = badgePrefixBeforeLabel(source.slice(lineStart, exactLabelStart));
        if (prefixBeforeLabel && !/(?:[.!?|$·•]\s*$|(?:^|\s)\/\s*$)/.test(prefixBeforeLabel)
            && !/https?:\/\/[^)\s]+\)\s*(?:\$?\|\$?|[·•,/])?\s*$/.test(prefixBeforeLabel)) {
            return null;
        }
        // 若上一非空行以冒号结尾且不像摘要/第一人称句（如 "AudioLDM2:\nGitHub: https://..."），整条徽章栏均拒绝
        if (isBlockedByPrecedingColonHeading(source, lineStart, prefixBeforeLabel, false)) {
            return null;
        }
        if (hasPrecedingResourceRetractionOrDeferral(source, exactLabelStart, hostFacets, { demoPlatform })) return null;
        const endWithSlash = (beforeOnLine.trimEnd().endsWith('(') && source[end] === '/' && source[end + 1] === ')') ? end + 1 : end;
        const closeParen = beforeOnLine.trimEnd().endsWith('(') && source[endWithSlash] === ')' ? 1 : 0;
        const quote = source.slice(exactLabelStart, endWithSlash + closeParen);
        return { quote, facets: hostFacets };
    }
    // 3. 文档页眉/摘要区的 Code / Models / Datasets / Submitted code 徽章（含 `Code — URL`、`Code: URL`、`Models: URL`、`Submitted code:\nURL`），
    //    以及紧邻 LaTeXML 脚注标记后的 `Code: URL` / `Data: URL` 声明。
    const facetBadgeOnLine = /(?:^|[.!?|$\s·•§\u0080-\u009f])(Submitted\s+code|Source[- ]code|Codebase|Code|Models?|Weights?|Checkpoints?|Datasets?|Data)\s*(?:[:：]\s*|[—–]\s*|\s+-\s+|\(\s*)$/i.exec(beforeOnLine);
    const submittedCodePrevLine = !facetBadgeOnLine && beforeOnLine.trim() === '' && lineStart > 1
        ? /(?:^|\n|[.!?]\s+)(Submitted\s+code\s*[:：])[ \t]*\r?$/i.exec(source.slice(Math.max(0, lineStart - 160), lineStart - 1))
        : null;
    const facetBadgeMatch = facetBadgeOnLine || submittedCodePrevLine;
    if (facetBadgeMatch) {
        const url = normalizePaperSourceRepositoryToken(token);
        if (!url) return null;
        const hostFacets = classifyRepositoryHostFacets(url);
        if (!hostFacets) return null;
        const rawLabel = facetBadgeMatch[1].trim();
        const labelFacet = /^(?:submitted\s+code|source[- ]code|codebase|code)\b/i.test(rawLabel) ? 'code'
            : /^(?:models?|weights?|checkpoints?)\b/i.test(rawLabel) ? 'model'
            : 'dataset';
        const hostCompatible = (labelFacet === 'code' && hostFacets.includes('code'))
            || (labelFacet === 'model' && (hostFacets.includes('model') || hostFacets.includes('code')))
            || (labelFacet === 'dataset' && (hostFacets.includes('dataset') || hostFacets.includes('code')));
        if (!hostCompatible) return null;
        const badgeFacets = [labelFacet];
        if (hasFollowingResourceRetraction(source, end, badgeFacets, { demoPlatform })
            || badgeFacets.some(facet => hasInlineTailRetraction(source, end, facet, { demoPlatform }))) return null;
        let exactLabelStart;
        let labelLineStart;
        let prefixBeforeLabel;
        if (facetBadgeOnLine) {
            exactLabelStart = lineStart + beforeOnLine.lastIndexOf(facetBadgeOnLine[1]);
            labelLineStart = lineStart;
            prefixBeforeLabel = badgePrefixBeforeLabel(source.slice(lineStart, exactLabelStart));
        } else {
            const prevSliceStart = Math.max(0, lineStart - 160);
            exactLabelStart = prevSliceStart + submittedCodePrevLine.index + submittedCodePrevLine[0].indexOf(submittedCodePrevLine[1]);
            labelLineStart = source.lastIndexOf('\n', exactLabelStart - 1) + 1;
            prefixBeforeLabel = source.slice(labelLineStart, exactLabelStart).trim();
        }
        const footnotePrefixMatch = !inHeaderRegion && facetBadgeOnLine && !prefixBeforeLabel
            ? /\.\d{1,3}[ \t]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*$/.exec(source.slice(Math.max(0, exactLabelStart - 32), exactLabelStart))
            : null;
        if (!inHeaderRegion && !footnotePrefixMatch) return null;
        if (footnotePrefixMatch) {
            const footnoteAnchor = exactLabelStart - footnotePrefixMatch[0].length;
            const prevLineBreak = source.lastIndexOf('\n', Math.max(0, footnoteAnchor - 1));
            const localIntro = source.slice(Math.max(0, prevLineBreak + 1, footnoteAnchor - 240), footnoteAnchor);
            if (/\b(?:quotes?|quoted|states|stated|says?|said|writes?|wrote|reported|according\s+to|following|as\s+follows|other\s+authors?|et\s+al|documentation|announcement|this\s+sentence|excerpt|third[- ]party|baseline)\b|(?:引用|以下声明|其他作者|另一篇工作)/i.test(localIntro)
                || hasExplicitResourceRetractionPredicate(localIntro)) {
                return null;
            }
        }
        if (hasScopedBadgeBlocker(exactLabelStart)) return null;
        const explicitFirstPartyPrefix = /(?:^|\s)(?:our|this\s+(?:paper|work)(?:'s|’s)?)$/i.test(prefixBeforeLabel);
        if (prefixBeforeLabel && !/(?:[.!?|$·•]\s*$|(?:^|\s)\/\s*$)/.test(prefixBeforeLabel)
            && !explicitFirstPartyPrefix
            && !/https?:\/\/[^)\s]+\)?\s*(?:\$?\|\$?|[·•,/])?\s*$/.test(prefixBeforeLabel)) {
            return null;
        }
        if (isBlockedByPrecedingColonHeading(source, labelLineStart, prefixBeforeLabel, explicitFirstPartyPrefix)) {
            return null;
        }
        if (hasPrecedingResourceRetractionOrDeferral(source, exactLabelStart, badgeFacets, { demoPlatform })) return null;
        const endWithSlash = (beforeOnLine.trimEnd().endsWith('(') && source[end] === '/' && source[end + 1] === ')') ? end + 1 : end;
        const closeParen = beforeOnLine.trimEnd().endsWith('(') && source[endWithSlash] === ')' ? 1 : 0;
        const quote = source.slice(exactLabelStart, endWithSlash + closeParen);
        return { quote, facets: badgeFacets };
    }
    return null;
}

function hasInlineTailRetraction(source, rawEnd, facet, { repoHostDemo = false, demoPlatform = '' } = {}) {
    const end = advanceEndPastUrlSuffix(source, rawEnd);
    const rawChunk = source.slice(end, Math.min(source.length, end + 260)).replace(/\r\n/g, '\n');
    const paraStop = rawChunk.indexOf('\n\n');
    const rawLines = (paraStop >= 0 ? rawChunk.slice(0, paraStop) : rawChunk).split('\n');
    const keptLines = [];
    for (let li = 0; li < rawLines.length; li++) {
        const line = rawLines[li];
        const trimmed = line.trim();
        if (li > 0) {
            if (!trimmed || /^https?:\/\/\S+\.?$/i.test(trimmed)
                || isResourceBadgeOrTagLine(trimmed) || isUnpunctuatedResourceHeadingLine(trimmed)) {
                break;
            }
        }
        keptLines.push(li === 0 ? line : trimmed);
    }
    const rawImmediateTail = keptLines.join(' ')
        .replace(/^\/(?=$|[)\]}.,;: \t>])/, '')
        .replace(/^[)\]>}]+/, '');
    let restTail = rawImmediateTail.trim();
    const inlineCandidates = [];
    const stripInlineParens = str => {
        let cur = str.trimStart();
        while (cur.startsWith('(')) {
            const pm = /^\(([^)\n]{1,120})\)/.exec(cur);
            if (!pm) break;
            if (pm[1].trim()) inlineCandidates.push(pm[1].trim());
            cur = cur.slice(pm[0].length).trimStart();
        }
        return cur;
    };
    restTail = stripInlineParens(restTail);
    const singleModPat = '(?:under\\s+(?:(?:the\\s+|an?\\s+)?(?:MIT|Apache|BSD|GPL|LGPL|AGPL|MPL|ISC|EPL|Unlicense|CC(?:[- ]?BY(?:[- ]?(?:NC|ND|SA))*|0)?)(?:\\s+licen[cs]e)?(?:[- ]?(?:[23]-clause|v?\\d+(?:\\.\\d+)*|zero))?(?:\\s+licen[cs]e)?|(?:the\\s+|an?\\s+)(?:(?!\\b(?:and|but|while|whereas|yet|though|although|review|embargo|construction|preparation|development)\\b)[A-Za-z0-9._\\s-]){1,36}\\s+licen[cs]e)|for\\s+(?:(?:non[- ]?commercial|research|academic|educational|personal)\\s+){1,3}(?:use|purposes?)(?:\\s+only)?)\\b\\s*';
    const afterModRaw = stripInlineParens(restTail.replace(new RegExp(`^(?:${singleModPat})+`, 'i'), ''));
    const tailStop = /(?<!\b(?:e\.g|i\.e|vs|secs?|figs?|tabs?|apps?|eqs?|nos?))\.(?!\d|[a-z])|[!?。]|https?:\/\/|[|·•]/i.exec(afterModRaw);
    const immediateTail = (tailStop ? afterModRaw.slice(0, tailStop.index) : afterModRaw).trim();
    const inlineConjunctionClauseRe = new RegExp(
        `^(?:and|but|yet|while|whereas|though|although)\\s+(`
            + `(?:(?:(?:it|they|this|that|we|(?:(?:our|this|the)\\s+)?${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN})\\s+)?`
            + `(?:(?:currently|still|yet|strictly|presently|unfortunately|also)\\s+)*`
            + `(?:is|are|remains?|stays?|will|would|may|might|has|have|did|do|don[’']t|does|doesn[’']t|plan(?:s|ned)?|intend(?:s|ed)?|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|hasn[’']t|haven[’']t|didn[’']t)\\b.+)`
            + `|(?:(?:currently|still|yet|strictly|presently|unfortunately|also)\\s+)*(?:private|withheld|internal\\s+only|unreleased|unavailable|placeholder|${RETRACTION_RESTRICTED_PREDICATE}|coming\\s+soon|pending(?:\\s+(?:approval|review|release))?|tbd|under\\s+(?:anonymous\\s+)?review|to\\s+be\\s+released|closed[- ]source|proprietary|confidential|(?:not|no\\s+longer)\\s+(?:(?:yet|currently|still)\\s+)*(?:public(?:ly)?|openly|available|released|open[- ]sourced|shared|accessible|made\\s+(?:publicly\\s+|openly\\s+)?available))\\b.*`
        + `)$`,
        'i'
    );
    if (immediateTail) {
        const clauseMatch = /^[,;；]\s*(.+)$/.exec(immediateTail) || inlineConjunctionClauseRe.exec(immediateTail);
        if (clauseMatch && clauseMatch[1].trim()) inlineCandidates.push(clauseMatch[1].trim());
    }
    const inlineLeadTransition = '(?:(?:and|however|note(?:\\s+that)?|unfortunately|currently|at\\s+present|for\\s+now|in\\s+practice|only|here|although|though|while|whereas|since|because|but|yet|also)[,:]?\\s+)*';
    const strongSubClauseSplitRe = /\s*,\s*(?:and|but|yet)\s+|\s*,\s*(?=(?:while|whereas|though|although)\b)|\s+(?=(?:while|whereas|though|although)\b)/i;
    const explicitSubjectCoordSplitRe = new RegExp(
        `\\s+(?:and|but|yet)\\s+(?=(?:our|the|this|these|we|which|most|many|existing|prior|previous|current|traditional|conventional|commercial|other|baselines?|${RETRACTION_OPTIONAL_ADJ}${RETRACTION_RESOURCE_NOUN})\\b)`,
        'i'
    );
    const sameSubjectCoordPredSplitRe = /\s+(?:and|but|yet)\s+(?=(?:is|are|was|were|remains?|stays?|hosts?|provides?|will|would|may|might|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|has(?:n[’']t)?|have(?:n[’']t)?|also|currently|still|strictly|presently|unfortunately|not|no\s+longer|private|withheld|internal\s+only|unreleased|unavailable|placeholder|restricted|closed[- ]source|proprietary|confidential|(?:owned|maintained|provided|developed|released|published|created|hosted)\s+by|belongs?\s+to)\b)/i;
    const anaphoricOrVerblessTargetRe = new RegExp(
        `^${inlineLeadTransition}(?:(?:which|it|they)\\b|(?:(?:currently|still|yet|strictly|presently|unfortunately|also)\\s+)*(?:is|are|remains?|stays?|will|would|may|might|cannot|can[’']t|won[’']t|isn[’']t|aren[’']t|has(?:n[’']t)?|have(?:n[’']t)?|did(?:n[’']t)?|do(?:n[’']t|es(?:n[’']t)?)?|not|no\\s+longer|private|withheld|internal\\s+only|unreleased|unavailable|placeholder|${RETRACTION_RESTRICTED_PREDICATE}|coming\\s+soon|pending|tbd|under\\s+(?:anonymous\\s+)?review|to\\s+be\\s+released|closed[- ]source|proprietary|confidential|belongs?\\s+to|(?:owned|maintained|provided|developed|released|published|created|hosted)\\s+by)\\b)`,
        'i'
    );
    const nonResourcePaperSubjRe = /^(?:(?:while|whereas|though|although|since|because|but|yet|and)\s+)?(?:our|this|the)\s+(?:paper|manuscript|work|submission|preprint|article|draft)\b/i;
    const hasNonMatchingExplicitSubject = segText => {
        if (nonResourcePaperSubjRe.test(segText)) return true;
        if (isPriorWorkOnlyRetractionClause(segText, inlineLeadTransition, { allowAnaphoricFirstParty: true })) return true;
        if (isHostedDemoPlatformMismatch(segText, [facet], demoPlatform, { repoHostDemo })) return true;
        const cleaned = segText.replace(PRIOR_WORK_PREP_MOD_WITH_REL_RE, ' ');
        const matchesExp = retractionMatchesFacet(facet, cleaned, { repoHostDemo });
        const matchesOth = Object.keys(RETRACTION_FACET_PATTERNS)
            .some(otherFacet => otherFacet !== facet && retractionMatchesFacet(otherFacet, cleaned, { repoHostDemo }));
        return !matchesExp && matchesOth;
    };
    return inlineCandidates.some(rawGroup => (
        rawGroup.split(/\s*[;；]\s*/).filter(Boolean).some(semiGroup => {
            const subClauses = semiGroup
                .split(strongSubClauseSplitRe)
                .flatMap(seg => seg.split(explicitSubjectCoordSplitRe))
                .flatMap(seg => (hasNonMatchingExplicitSubject(seg) ? [seg] : seg.split(sameSubjectCoordPredSplitRe)))
                .flatMap(seg => splitLeadingSubordinateClauseTagged(seg))
                .filter(item => item.text);
            let prevClauseOtherSubject = false;
            return subClauses.some(({ text: rawCandidate, isSubordinateLead }) => {
                const activeClauses = extractActiveRetractionClauses(rawCandidate);
                let clauseHadOtherSubject = false;
                let clauseHadNonResourcePaperSubj = false;
                let clauseHadOtherResourceSubject = false;
                let clauseHadExpectedSubject = false;
                const hit = activeClauses.some(candidateTail => {
                    if (!candidateTail) return false;
                    if (nonResourcePaperSubjRe.test(candidateTail)) {
                        clauseHadOtherSubject = true;
                        clauseHadNonResourcePaperSubj = true;
                        return false;
                    }
                    if (isPriorWorkOnlyRetractionClause(candidateTail, inlineLeadTransition, { allowAnaphoricFirstParty: true })) {
                        clauseHadOtherSubject = true;
                        clauseHadOtherResourceSubject = true;
                        return false;
                    }
                    if (isHostedDemoPlatformMismatch(candidateTail, [facet], demoPlatform, { repoHostDemo })) {
                        clauseHadOtherSubject = true;
                        clauseHadOtherResourceSubject = true;
                        return false;
                    }
                    const facetText = candidateTail.replace(PRIOR_WORK_PREP_MOD_WITH_REL_RE, ' ');
                    const matchesExpected = retractionMatchesFacet(facet, facetText, { repoHostDemo });
                    const matchesOther = Object.keys(RETRACTION_FACET_PATTERNS)
                        .some(otherFacet => otherFacet !== facet && retractionMatchesFacet(otherFacet, facetText, { repoHostDemo }));
                    if (!matchesExpected && matchesOther) {
                        clauseHadOtherSubject = true;
                        clauseHadOtherResourceSubject = true;
                    } else if (matchesExpected) {
                        clauseHadExpectedSubject = true;
                    }
                    if (!(EXTERNAL_OWNERSHIP_RE.test(candidateTail)
                        || hasInlineUnavailableTag(candidateTail)
                        || INLINE_VERBLESS_NEG_RE.test(candidateTail)
                        || hasExplicitResourceRetractionPredicate(candidateTail))) {
                        return false;
                    }
                    if (anaphoricOrVerblessTargetRe.test(candidateTail)) {
                        if (prevClauseOtherSubject) {
                            return false;
                        }
                        return true;
                    }
                    return !(!matchesExpected && matchesOther);
                });
                if (!(isSubordinateLead && clauseHadNonResourcePaperSubj && !clauseHadOtherResourceSubject)) {
                    if (clauseHadOtherSubject && !clauseHadExpectedSubject) prevClauseOtherSubject = true;
                    else if (clauseHadExpectedSubject) prevClauseOtherSubject = false;
                }
                return hit;
            });
        })
    ));
}

// 明确的第一方试听/视频/演示声明（含 LaTeXML 脚注 "For <Model>11\n 1\n Audio samples can be found at <url>"、
// "Full videos ... on the project page at <url>"、"illustrated in the accompanying demo video11\n 1\n <url>"）
function authorFirstPartyDemoQuote(source, token, start) {
    if (!token || /\r?\n/.test(token)) return '';
    const end = advanceEndPastUrlSuffix(source, start + token.length);
    if (hasBlockingAttributionOrQuoteContext(source, start, end)) return '';
    const normalizedRepoUrl = normalizePaperSourceRepositoryToken(token);
    const repoHostDemo = Boolean(normalizedRepoUrl && classifyRepositoryHostFacets(normalizedRepoUrl)?.includes('code'));
    const demoPlatform = demoPlatformForToken(token);
    if (hasFollowingResourceRetraction(source, end, ['demo'], { repoHostDemo, demoPlatform })
        || hasInlineTailRetraction(source, end, 'demo', { repoHostDemo, demoPlatform })) return '';
    const trailingDot = source[end] === '.' ? 1 : 0;
    const before = source.slice(Math.max(0, start - 320), start);
    const hasCitationOrThirdParty = text => /\bet\s+al\b|\bother\s+authors?\b/i.test(text) || INLINE_CITATION_RE.test(text);
    const rawAfter = source.slice(end, Math.min(source.length, end + 80));
    const afterLineStop = rawAfter.search(/\r?\n|https?:\/\/|[|·•]/);
    const afterClause = afterLineStop >= 0 ? rawAfter.slice(0, afterLineStop) : rawAfter;
    const afterSentStop = afterClause.search(/(?<!\b(?:e\.g|i\.e|vs|al|figs?|tabs?|secs?|apps?))\.(?!\d|[a-z])|[!?。]/i);
    const postUrlTail = afterSentStop >= 0 ? afterClause.slice(0, afterSentStop + 1) : afterClause;
    if (hasCitationOrThirdParty(postUrlTail)) return '';
    // 1. LaTeXML 脚注内明确试听声明（例如 "For UMelCodec11\n 1\n Audio samples can be found at <url>."）
    const footnoteAudio = /(?:^|\n)([^\n.!?]{0,80}\d{1,3}[ \t]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*(?:(?:Our|The)\s+)?(?:audio|speech|music|sound|video|demo)\s+(?:samples?|examples?|demos?)\s+(?:are|can\s+be)\s+(?:publicly\s+)?(?:available|found|accessed|heard|listened\s+to|viewed)\s+(?:at|on)\s+)$/i.exec(before);
    if (footnoteAudio) {
        const quoteStart = start - footnoteAudio[1].length;
        const quote = source.slice(quoteStart, end + trailingDot);
        if (!RESOURCE_NOT_RELEASED.test(quote) && !THIRD_PARTY_RESOURCE.test(quote) && !hasCitationOrThirdParty(quote)) return quote;
    }
    // 1b. LaTeXML 脚注内 "illustrated in the accompanying demo video11\n 1\n <url>"
    const footnoteAccompanying = /(?:^|\n|[.!?]\s+)([^\n.!?]{0,160}\b(?:illustrated|shown|demonstrated|presented|available)\s+(?:in|on|at)\s+(?:the|our)\s+accompanying\s+(?:demo\s+(?:video|page|website)|project\s+page|supplementary\s+(?:demo|video))\d{1,3}[ \t]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*)$/i.exec(before);
    if (footnoteAccompanying) {
        const quoteStart = start - footnoteAccompanying[1].length;
        const quote = source.slice(quoteStart, end + trailingDot);
        if (!RESOURCE_NOT_RELEASED.test(quote) && !THIRD_PARTY_RESOURCE.test(quote) && !hasCitationOrThirdParty(quote)) return quote;
    }
    // 2. 句内明确 "Full videos ... are on the/our project page at <url>." 或 "samples ... on the/our project page at <url>."
    const sentenceStartOffset = Math.max(
        before.lastIndexOf('. '), before.lastIndexOf('.\n'), before.lastIndexOf('.\r\n'), before.lastIndexOf('\n')
    );
    const relStart = sentenceStartOffset < 0 ? 0
        : before[sentenceStartOffset] === '\n' ? sentenceStartOffset + 1
            : before.startsWith('.\r\n', sentenceStartOffset) ? sentenceStartOffset + 3
                : sentenceStartOffset + 2;
    const sentencePrefix = before.slice(relStart);
    const fullSentence = source.slice(start - before.length + relStart, end + trailingDot);
    if (!RESOURCE_NOT_RELEASED.test(fullSentence) && !THIRD_PARTY_RESOURCE.test(fullSentence)
        && !hasCitationOrThirdParty(fullSentence)) {
        if (/(?:full\s+videos?|(?:audio|speech|music|video|listening|demo)\s+(?:samples?|examples?|clips?|demos?))\b(?:[^.\n]|\.\d){0,140}\b(?:are|can\s+be)\s+(?:(?:publicly\s+)?(?:available|found|viewed|heard)\s+)?on\s+(?:our|the)\s+project\s+page\s+at\s+$/i.test(sentencePrefix)) {
            return fullSentence;
        }
        if (/\b(?:illustrated|shown|demonstrated|presented|available)\s+(?:in|on|at)\s+(?:the|our)\s+accompanying\s+(?:demo\s+(?:video|page|website)|project\s+page|supplementary\s+(?:demo|video))\s+(?:at\s+)?$/i.test(sentencePrefix)) {
            return fullSentence;
        }
    }
    return '';
}

function authorAudioExamplesContext(source, token, start) {
    const paragraphStart = source.lastIndexOf('\n\n', start - 1);
    const lower = paragraphStart < 0 ? 0 : paragraphStart + 2;
    const previous = source.slice(0, lower).trimEnd().split(/\n\s*\n/).at(-1) || '';
    const context = localContextWindow(source, start) + source.slice(start, start + token.length);
    // TXT 可能没有空行。保留局部 3 段完整引入文字，不能由最后一句覆盖否定或未来承诺，也不被远处的 Related Work 误伤。
    if (hasUnclosedFenceBefore(source, start)
        || RESOURCE_NOT_RELEASED.test(context)
        || /["“”‘’`]|^\s*['>]|^ {4}|<\/?(?:blockquote|pre|code)\b/im.test(context)
        || /\b(?:quotes?|quoted|quotation|states|stated|says?|said|writes?|wrote|reported|according\s+to|following|as\s+follows|authors?|et\s+al|documentation|announcement|this\s+sentence|excerpt|mentioned|noted|claimed|describes?|description|website|contains|definition|terminology|phrase|means|for\s+example)\b|引用|第三方|术语/i.test(context)) return false;
    // 有引入文字时必须由最近的完整句明确介绍本研究；未知项目的说明保持中性。
    const statementStart = source.lastIndexOf('Audio examples', start);
    const introduction = source.slice(lower, statementStart).trim();
    const previousIntroduction = previous.trim();
    const preceding = introduction || previousIntroduction;
    if (preceding) {
        const nearest = preceding.split(/[.!?]\s+/).at(-1).replace(/\s+/g, ' ').trim();
        if (!/^(?:(?:Furthermore|Additionally|Moreover|Specifically|Therefore),?\s+)?We\s+(?:propose|present|formulate|design|estimate|introduce|develop)\b/i.test(nearest)) return false;
        if (/\b(?:projects?|resources?)\b/i.test(nearest)
            || THIRD_PARTY_RESOURCE.test(nearest)
            || /\b(?:another|external|other|third[- ]party)\s+(?:projects?|systems?|works?|authors?|resources?)\b|\b(?:from|by)\s+[A-Z][A-Za-z0-9_-]+\b/.test(nearest)) return false;
    }
    const sentence = repositoryClassificationQuote(source, start, start + token.length);
    return isAuthorAudioExamplesStatement(sentence);
}

const THIRD_PARTY_POST_FACET_WHITELIST = '(?:Git[Hh]ub\\.com|Git[Ll]ab\\.com|Hugging[Ff]ace\\.co|Model[Ss]cope\\.cn|Git[Hh]ub(?:\\.?\\d{1,3})?|Git[Ll]ab(?:\\.?\\d{1,3})?|Hugging\\s*[Ff]ace(?:\\.?\\d{1,3})?|Model[Ss]cope(?:\\.?\\d{1,3})?|CC-BY(?:-(?:NC|ND|SA|4\\.0|3\\.0|2\\.0|\\d+(?:\\.\\d+)?))*|CC0|Apache-2\\.0|BSD-[23]-Clause|GPL-v?[23](?:\\.0)?|LGPL-v?[23](?:\\.0)?|AGPL-v?[23](?:\\.0)?|MPL-2(?:\\.0)?|Text-to-Speech|Speech-to-Text|Speech-to-Speech|Text-to-Audio|Audio-to-Text|Audio-Visual|Speech-Language|Audio-Language|Audio-Text|MIT|Apache|BSD|GPL|LGPL|AGPL|MPL|CC|Python|PyTorch|TensorFlow|JAX|ONNX|CUDA|CPU|GPU|API|CLI|SDK|FP16|BF16|INT8|ASR|TTS|LLM|VLM|MLLM|Section|Appendix|Table|Figure|Fig|Tab|Sec|Availability|Release|Statement|Overview|Details|Summary|English|Chinese|Japanese|Korean|French|German|Spanish|Arabic|Mandarin|Multilingual|(?:Audio|Speech|Music|Video|Text|Image|Voice|Sound)(?!\\s+(?!Models?|Data|Datasets?|Corpus|Corpora|Benchmarks?|Demos?|Samples?|Code|Codes|Recognition|Synthesis|Processing|Enhancement|Separation|Generation|Understanding|Language|Token)[A-Z])|Docker|Linux|Ubuntu|Windows|macOS|Conda|Pip|Google\\s*Colab|Colab|Zenodo|Kaggle|OpenReview|ArXiv|arXiv|BibTeX|JSON|YAML|CSV|WAV|MP3|FLAC)';
const THIRD_PARTY_COORD_NOUN_WHITELIST = `(?:${THIRD_PARTY_POST_FACET_WHITELIST.slice(3, -1)}|Code|Codes|Model|Models|Weight|Weights|Checkpoint|Checkpoints|Data|Dataset|Datasets|Corpus|Corpora|Benchmark|Benchmarks|Demo|Demos|Script|Scripts|Implementation|Software|Repo|Repository|Repositories|Artifact|Artifacts|Material|Materials|Toolkit|Toolkits|Evaluation|Training|Inference|Pretrained|Pre-trained|Official|Source|Project|Website|Page|Samples|Examples|Clips|Annotations|Labels|Prompts|Recipes|Configs|Configurations|Instructions|Documentation|Appendices|Supplementary)`;
const WHITELIST_END_BOUNDARY = '(?:\\d{1,3})?(?![A-Za-z0-9_-]|\\.[A-Za-z])';
const VENUE_YEAR_EXCLUSION_LA = '(?!(?:Interspeech|INTERSPEECH|ICASSP|NeurIPS|NEURIPS|NIPS|ICML|ICLR|CVPR|ICCV|ECCV|ACL|EMNLP|NAACL|AAAI|IJCAI|DCASE|ISMIR|WASPAA|ASRU|SLT|EUSIPCO|SIGGRAPH|CHI|ACM|IEEE|arXiv|ArXiv|ARXIV|Preprint|PREPRINT|Camera[- ]Ready|CAMERA[- ]READY|Released|Updated|Published|Accessed|Retrieved|Version|Copyright)\\b)';
const NUMERIC_CITATION_LIST_PAT = '\\d+(?:\\s*[-–]\\s*\\d+)?(?:\\s*,\\s*\\d+(?:\\s*[-–]\\s*\\d+)?)*';
const INLINE_CITATION_RE = new RegExp(`\\[${NUMERIC_CITATION_LIST_PAT}\\]|\\[${VENUE_YEAR_EXCLUSION_LA}[A-Z][A-Za-z-]+\\s*(?:[Ee]t\\s+[Aa]l\\.?|&|[Aa]nd)?[^\\]\\n]{0,28}\\b(?:19|20)\\d{2}[a-z]?\\]|\\(${VENUE_YEAR_EXCLUSION_LA}[A-Z][A-Za-z-]+\\s*(?:[Ee]t\\s+[Aa]l\\.?|&|[Aa]nd)?[^)\\n]{0,20}\\b(?:19|20)\\d{2}[a-z]?\\)`);
const TRAILING_URL_CITATION_RE = new RegExp(`\\[RESOURCE_URL\\]\\s*\\)?,?(?:\\s+[Uu]nder\\s+(?:(?:[Tt]he\\s+|[Aa]n?\\s+)?(?:MIT|Apache|BSD|GPL|LGPL|AGPL|MPL|ISC|EPL|Unlicense|CC(?:[- ]?BY(?:[- ]?(?:NC|ND|SA))*|0)?)(?:\\s+[Ll]icen[cs]e)?(?:[- ]?(?:[23]-clause|[Vv]?\\d+(?:\\.\\d+)*|zero))?(?:\\s+[Ll]icen[cs]e)?|(?:[Tt]he\\s+|[Aa]n?\\s+)[A-Za-z0-9._\\s-]{1,36}\\s+[Ll]icen[cs]e))?\\s*,?\\s*(?:\\[${NUMERIC_CITATION_LIST_PAT}\\]|\\[${VENUE_YEAR_EXCLUSION_LA}[A-Z][A-Za-z-]+\\s*(?:[Ee]t\\s+[Aa]l\\.?|&|[Aa]nd)?[^\\]\\n]{0,28}\\b(?:19|20)\\d{2}[a-z]?\\]|\\(${VENUE_YEAR_EXCLUSION_LA}[A-Z][A-Za-z-]+\\s*(?:[Ee]t\\s+[Aa]l\\.?|&|[Aa]nd)?[^)\\n]{0,20}\\b(?:19|20)\\d{2}[a-z]?\\))`);
const POST_FACET_PREP_PROPER_RE = new RegExp(`\\b(?:of|from|by|for|in|on|with|through|via)\\s+(?:(?:the|an?)\\s+)?(?:(?!and\\b|or\\b)[a-z-]+\\s+){0,3}(?!${THIRD_PARTY_POST_FACET_WHITELIST}${WHITELIST_END_BOUNDARY})[A-Z][A-Za-z0-9._-]*\\b`);
const POST_FACET_APPOSITIVE_PROPER_RE = new RegExp(`^(?:\\s+|\\s*\\()(?!${THIRD_PARTY_POST_FACET_WHITELIST}${WHITELIST_END_BOUNDARY})[A-Z][A-Za-z0-9._-]{1,}\\b`);
const COORD_THIRD_PARTY_PROPER_RE = new RegExp(`\\band\\s+(?:(?:the|an?)\\s+)?(?:[a-z-]+\\s+){0,2}(?!${THIRD_PARTY_COORD_NOUN_WHITELIST}${WHITELIST_END_BOUNDARY})(?![A-Z]{2,5}\\s+(?:analys(?:is|es)|experiments?|decoding|preprocessing|processing|classification|detection|recognition|estimation|modeling|prediction|tasks?|studies?)\\b)[A-Z][A-Za-z0-9._-]{1,}\\b(?!\\s+(?:source[- ]code|codes?|codebase|implementation|software|repositor(?:y|ies)|repo|models?|weights?|checkpoints?|data|datasets?|corpus|corpora|benchmarks?|demos?|demonstration|artifacts?|reproducibility|reproduction|scripts?|toolkits?)\\b)`);
const POST_URL_BY_FROM_PROPER_RE = new RegExp(`\\b(?:by|from|through|via)\\s+(?:(?:the|an?)\\s+)?(?:(?!and\\b|or\\b)[a-z-]+\\s+){0,3}(?!${THIRD_PARTY_POST_FACET_WHITELIST}${WHITELIST_END_BOUNDARY})[A-Z][A-Za-z0-9._-]*\\b`);

function hasThirdPartyPostFacetOrCitation(subject, firstFacetEnd, explicitAuthor, subjectBeforeVerb = null) {
    if (INLINE_CITATION_RE.test(subject)) {
        return true;
    }
    if (!explicitAuthor && Number.isFinite(firstFacetEnd)) {
        const afterFacet = subject.slice(firstFacetEnd);
        if (POST_FACET_PREP_PROPER_RE.test(afterFacet)) {
            return true;
        }
        if (POST_FACET_APPOSITIVE_PROPER_RE.test(afterFacet)) {
            return true;
        }
        const preVerbAfterFacet = subjectBeforeVerb !== null
            ? subjectBeforeVerb.slice(firstFacetEnd)
            : afterFacet;
        if (COORD_THIRD_PARTY_PROPER_RE.test(preVerbAfterFacet)) {
            return true;
        }
    }
    return false;
}

function isCleanElidedLocativeClause(clauseText) {
    const text = String(clauseText || '').replace(/\s+/g, ' ').trim();
    if (!text || hasNotReleasedContext(text) || THIRD_PARTY_RESOURCE.test(text)
        || hasInlineUnavailableTag(text) || hasExplicitResourceRetractionPredicate(text)
        || /\bet\s+al\b/i.test(text)) {
        return false;
    }
    const locMatch = /^(.*?)\s+(?:(?:is|are)\s+)?(?:at|on|in|via)\s+[(\[]?(?:https?:\/\/\S+|\[RESOURCE_URL\](?:\/?[?#][^\s<>"'\]})>,;]*)?)[\/)\].,;:!?]*(?:\s+(?:under\s+(?:(?:the\s+|an?\s+)?(?:MIT|Apache|BSD|GPL|LGPL|AGPL|MPL|ISC|EPL|Unlicense|CC(?:[- ]?BY(?:[- ]?(?:NC|ND|SA))*|0)?)(?:\s+licen[cs]e)?(?:[- ]?(?:[23]-clause|v?\d+(?:\.\d+)*|zero))?(?:\s+licen[cs]e)?|(?:the\s+|an?\s+)[A-Za-z0-9.\s-]{1,40}\s+licen[cs]e)|\((?:MIT|Apache|BSD|GPL|LGPL|CC[- ]?BY|MPL)[^)\n]{0,30}\)))?[.,;:!?]*$/i.exec(text)
        || /^(.*?(?:source[- ]code|codes?|codebase|implementation|software|repositor(?:y|ies)|repo|models?|weights?|checkpoints?|data|datasets?|corpus|corpora|benchmarks?|demos?|demonstration|artifacts?|reproducibility|reproduction|materials?))(\d{1,2})\2\s+\2\s+[(\[]?(?:https?:\/\/\S+|\[RESOURCE_URL\](?:\/?[?#][^\s<>"'\]})>,;]*)?)[\/)\].,;:!?]*$/i.exec(text);
    if (!locMatch) return false;
    const subject = locMatch[1]
        .replace(ATTACHED_FOOTNOTE_RESOURCE_LABEL, '')
        .replace(TRAILING_FOOTNOTE_RESOURCE_LABEL, '')
        .replace(TRAILING_FOOTNOTE_CAP_RESOURCE_LABEL, '')
        .trim();
    if (!subject) return false;
    const facetHits = RESOURCE_FACET_SPECS.map(([, pattern]) => pattern.exec(subject)).filter(Boolean);
    if (!facetHits.length) return false;
    const firstFacetHit = facetHits.reduce((best, cur) => (cur.index < best.index ? cur : best));
    const firstFacetIdx = firstFacetHit.index;
    const firstFacetEnd = firstFacetHit.index + firstFacetHit[0].length;
    const prefix = subject.slice(0, firstFacetIdx);
    const unknownSubject = prefix.replace(/\b(?:our|the|this|these|all|both|we|authors?|work|paper|project|pre-?trained|trained|pruned|distilled|quantized|fine-?tuned|compressed|full|complete|official|accompanying|associated|corresponding|source|audio|speech|music|video|evaluation|training|inference|online)\b/gi, '')
        .replace(/(?:本文|本研究|我们|作者|的)|[\s:：,，]/gu, '');
    const explicitAuthor = /^(?:our\b|we\b|the\s+authors?\b|本文|本研究|我们|作者)/i.test(prefix.trim());
    if (hasThirdPartyPostFacetOrCitation(subject, firstFacetEnd, explicitAuthor)) return false;
    return !unknownSubject || explicitAuthor;
}

function classifySingleClauseFirstPartyFacets(rawClause) {
    const quote = String(rawClause || '')
        // 先还原 PDF 行末连字符断词（如 Ex-\ntraction -> Extraction、avail-\nable -> available），避免拆词触发未知主体误判。
        .replace(/([A-Za-z]{2,})-\r?\n[ \t]*([a-z]{2,})/g, '$1$2')
        .replace(/\bavail-\s*able\b/gi, 'available')
        .replace(/\s+/g, ' ').trim()
        // 剥离行首编号小节标题（如 "6 Open Access Statement Our ..."）、NeurIPS Checklist 前缀（"Justification: Our ..."）与行首脚注编号（如 "1All accompanying code..." / "1 1All ..."）。
        .replace(/^\d+(?:\.\d+)*\s+(?:Open\s+Access|Data\s+Availability|Code\s+Availability|Reproducibility|Availability|Artifact)(?:\s+Statement)?\s+(?=(?:Our|We|The\s+authors?|All|Code|Data|Dataset|This)\b)/i, '')
        .replace(/^Justification\s*[:：]\s+(?=(?:Our|We|The\s+authors?|All|Code|Data|Dataset|Models?|Weights?|This)\b)/i, '')
        .replace(/^(?:\d{1,2}\s+){1,2}(?=[A-Z])/, '')
        .replace(/^\d{1,2}(?=(?:All|Our|The|We|Code|Data|Dataset|Benchmark|Model|Source|Accompanying|Full|Project)\b)/, '')
        .replace(ATTACHED_FOOTNOTE_RESOURCE_LABEL, '')
        .replace(TRAILING_FOOTNOTE_RESOURCE_LABEL, '')
        .replace(TRAILING_FOOTNOTE_CAP_RESOURCE_LABEL, '');
    if (!quote || hasNotReleasedContext(quote) || THIRD_PARTY_RESOURCE.test(quote)
        || hasInlineUnavailableTag(quote) || hasExplicitResourceRetractionPredicate(quote)
        || /\bet\s+al\b/i.test(quote)
        || !RESOURCE_AFFIRMATIVE.test(quote)
        || /\b(?:quotes?|quoted)\b.*\b(?:following|statement|declaration)\b|(?:引用以下声明)/i.test(quote)) return ['third_party'];
    // Strip URL query/fragment tails (e.g. "#code-and-data") before facet matching so URL slugs never mint extra facets.
    const facetSource = quote.replace(/(?:https?:\/\/[^\s<>"'\]})>,;]+|\[RESOURCE_URL\](?:\/?[?#][^\s<>"'\]})>,;]*)?)/gi, '[RESOURCE_URL]');
    const facetMatches = RESOURCE_FACET_SPECS.map(([type, pattern]) => ({ type, match: pattern.exec(facetSource) }))
        .filter(item => item.match);
    const firstFacetHit = facetMatches.length
        ? facetMatches.reduce((best, cur) => (cur.match.index < best.match.index ? cur : best)).match
        : null;
    const firstFacet = firstFacetHit ? firstFacetHit.index : Infinity;
    const firstFacetEnd = firstFacetHit ? (firstFacetHit.index + firstFacetHit[0].length) : Infinity;
    const prefix = Number.isFinite(firstFacet) ? facetSource.slice(0, firstFacet) : '';
    const urlIdxEarly = facetSource.indexOf('[RESOURCE_URL]');
    const clauseThroughUrlEarly = urlIdxEarly >= 0
        ? facetSource.slice(0, urlIdxEarly + '[RESOURCE_URL]'.length)
        : facetSource;
    // 明确命名的外部项目不能只因“code available”被归为作者资源。
    // 无归属前缀的“Code is available”保留；无法确认的命名主体按其他链接处理。
    const unknownSubject = prefix.replace(/\b(?:our|the|this|these|all|both|an?|and|we|authors?|have|has|work|paper|project|release|released|releases|provide|provided|provides|publish|published|publishes|share|shared|shares|open[- ]source(?:d)?|publicly|openly|also|freely|hereby|jointly|make|made|pre-?trained|trained|pruned|distilled|quantized|fine-?tun(?:e[ds]?|ing)|compressed|full|complete|official|accompanying|associated|corresponding|source|audio|speech|music|video|evaluation|training|inference|online|extraction|analysis|prompting|benchmark(?:ing)?|preprocessing|postprocessing|reproduction|reproducibility|experiment(?:al)?|implementation|scripts?|anonymized|clinician[- ]labell?ed|relevant)\b/gi, '')
        .replace(/(?:本文|本研究|我们|作者|现已|已|公开|提供|的)|[\s:：,，]/gu, '');
    const prefixTrimmed = prefix.trim();
    const hasThirdPartyPossessive = /\b(?:their|his|her|its)\b/i.test(prefixTrimmed)
        || /\b(?:on|at|in|from|via)\s+their\b|\b(?:another|other)\s+(?:projects?|authors?|works?|repositor(?:y|ies))\b/i.test(facetSource);
    const hasPrefixConsumptionVerb = /(?<![A-Za-z-])\b(?:uses?|used|using|utiliz(?:e[ds]?|ing)|adopt(?:s|ed|ing)?|reus(?:e[ds]?|ing)|builds?\s+on|download(?:s|ed|ing)?|obtain(?:s|ed|ing)?|load(?:s|ed|ing)?|evaluat(?:e[ds]?|ing)|compar(?:e[ds]?|ing)|follow(?:s|ed|ing)?|employ(?:s|ed|ing)?|leverag(?:e[ds]?|ing))\b/i.test(prefixTrimmed);
    const prefixHasProperNoun = /\b[A-Z][A-Za-z0-9._-]*\b/.test(prefixTrimmed.replace(/^(?:the|all|both|these|this)\b/i, '').trim());
    const explicitForThisStudy = !prefixHasProperNoun
        && /\bfor\s+(?:the|this|our)\s+(?:study|paper|work)\b/i.test(clauseThroughUrlEarly);
    const explicitAuthor = !hasThirdPartyPossessive && !hasPrefixConsumptionVerb && (
        /^(?:our\b|the\s+authors?[’']?\b|本文|本研究|我们|作者)/i.test(prefixTrimmed)
        || /^(?:we|the\s+authors?)\s+(?:(?:have|has)\s+)?(?:(?:also|hereby|publicly|openly|freely|jointly)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?|make|made)\b/i.test(prefixTrimmed)
        || /^(?:we|the\s+authors?)\b[^.;]{0,180}\band\s+(?:(?:also|hereby|publicly|openly|freely|jointly)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?)\b/i.test(prefixTrimmed)
        || /^(?:we|the\s+authors?)\b[^,.;]{0,80}\bour$/i.test(prefixTrimmed)
        || /^[A-Z][A-Za-z0-9._+-]*(?:\s+[A-Z0-9][A-Za-z0-9._+-]*){0,2}\s+(?:is|are)\s+our\b/.test(prefixTrimmed)
        || explicitForThisStudy
    );
    if (hasThirdPartyPossessive) return ['third_party'];
    if (unknownSubject && !explicitAuthor) return ['third_party'];
    if (Number.isFinite(firstFacetEnd)) {
        const urlIdx = urlIdxEarly;
        const clauseThroughUrl = clauseThroughUrlEarly;
        const postUrlTail = urlIdx >= 0
            ? facetSource.slice(urlIdx + '[RESOURCE_URL]'.length)
            : '';
        if (TRAILING_URL_CITATION_RE.test(facetSource)) {
            return ['third_party'];
        }
        const strippedTargetCorpusCitation = explicitAuthor
            && /^(?:we|the\s+authors?)\b[^.;]{0,180}\b(?:release[ds]?|open[- ]source[ds]?|publish(?:ed|es)?|provide[ds]?)\b/i.test(prefixTrimmed)
            ? facetSource.slice(0, firstFacet).replace(/\bfor\s+(?:the\s+)?[A-Z][A-Za-z0-9._-]*\s+\[\d+(?:\s*[-–,]\s*\d+)*\]/g, 'for [CORPUS]')
                + facetSource.slice(firstFacet)
            : facetSource;
        if (INLINE_CITATION_RE.test(strippedTargetCorpusCitation)) {
            return ['third_party'];
        }
        if (!explicitAuthor && postUrlTail && POST_URL_BY_FROM_PROPER_RE.test(postUrlTail)) {
            return ['third_party'];
        }
        const predOrUrlMatch = /\b(?:is|are|was|were|will|can|has|have|provide[sd]?|release[sd]?|publish(?:ed)?|share[sd]?|open[- ]source[sd]?|make[sd]?|made|hosted|available|accessible|found)\b|\[RESOURCE_URL\]/i.exec(facetSource.slice(firstFacetEnd));
        const subjectBeforeVerb = predOrUrlMatch
            ? facetSource.slice(0, firstFacetEnd + predOrUrlMatch.index)
            : facetSource;
        const clauseForPostFacetCheck = strippedTargetCorpusCitation !== facetSource
            ? strippedTargetCorpusCitation.slice(0, strippedTargetCorpusCitation.indexOf('[RESOURCE_URL]') + '[RESOURCE_URL]'.length)
            : clauseThroughUrl;
        if (hasThirdPartyPostFacetOrCitation(clauseForPostFacetCheck, firstFacetEnd, explicitAuthor, subjectBeforeVerb)) return ['third_party'];
    }
    const facets = facetMatches.map(item => item.type);
    if (facets.length) return facets;
    return GENERIC_FIRST_PARTY_RESOURCE.test(quote) ? ['reproduction'] : ['third_party'];
}

function isValidFirstPartyLeadClause(leadClause) {
    const text = String(leadClause || '').replace(/\s+/g, ' ').trim();
    if (!text || /\b(?:but|while|whereas|however|although|though|yet)\b|[;；]|但是|然而|但|而/i.test(text)
        || hasNotReleasedContext(text) || THIRD_PARTY_RESOURCE.test(text)
        || hasInlineUnavailableTag(text) || hasExplicitResourceRetractionPredicate(text)
        || /\bet\s+al\b/i.test(text)) {
        return false;
    }
    const urlTokenRe = /(?:https?:\/\/\S+|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/\S+)/gi;
    const urlMatches = [...text.matchAll(urlTokenRe)];
    if (urlMatches.length === 0) {
        const facets = classifySingleClauseFirstPartyFacets(text);
        return facets.some(facet => facet !== 'third_party');
    }
    const purePrepOnlyRe = /^(?:(?:at|on|in|via|from)(?:\s+(?:GitHub|GitLab|Hugging\s*Face|ModelScope))?(?:\s+at)?(?:\s+(?:(\d{1,2})\1\s+\1|\d{1,2}))?|(?:(\d{1,2})\2\s+\2))?$/i;
    const cleanPostUrlTailRe = /^[.,;:!?)\s]*(?:under\s+(?:(?:the\s+|an?\s+)?(?:MIT|Apache|BSD|GPL|LGPL|AGPL|MPL|ISC|EPL|Unlicense|CC(?:[- ]?BY(?:[- ]?(?:NC|ND|SA))*|0)?)(?:\s+licen[cs]e)?(?:[- ]?(?:[23]-clause|v?\d+(?:\.\d+)*|zero))?(?:\s+licen[cs]e)?|(?:the\s+|an?\s+)[A-Za-z0-9._\s-]{1,40}\s+licen[cs]e)|\((?:MIT|Apache|BSD|GPL|LGPL|CC[- ]?BY|MPL)[^)\n]{0,30}\)|for\s+(?:non[- ]?commercial|research|academic)\s+use)?[.,;:!?]*$/i;
    const hasPredicateIn = chunk => RESOURCE_AFFIRMATIVE.test(chunk) || /\b(?:is|are|was|were)\s+(?:at|on|in|hosted|available|released)\b/i.test(chunk);
    const hasValidCompoundMultiUrlSubjects = chunk => {
        const chunkUrlRe = /(?:https?:\/\/\S+|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/\S+)/gi;
        const chunkUrlMatches = [...String(chunk || '').matchAll(chunkUrlRe)];
        if (chunkUrlMatches.length < 2) return true;
        // Compound subject with >=2 URLs before a single end-predicate (e.g. "Our code at URL1 and AudioLDM2 at URL2 are publicly available"):
        // verify every subsequent URL's local subject before the URL is either empty/prepositional or a clean first-party resource facet.
        for (let uIdx = 1; uIdx < chunkUrlMatches.length; uIdx += 1) {
            const prevUrlEnd = chunkUrlMatches[uIdx - 1].index + chunkUrlMatches[uIdx - 1][0].length;
            const between = chunk.slice(prevUrlEnd, chunkUrlMatches[uIdx].index).trim();
            const subjectRaw = between
                .replace(/^(?:,\s*(?:and\s+)?|and\s+)/i, '')
                .replace(/\s+(?:at|on|in|via|from)(?:\s+(?:GitHub|GitLab|Hugging\s*Face|ModelScope))?$/i, '')
                .replace(ATTACHED_FOOTNOTE_RESOURCE_LABEL, '')
                .replace(TRAILING_FOOTNOTE_RESOURCE_LABEL, '')
                .replace(TRAILING_FOOTNOTE_CAP_RESOURCE_LABEL, '')
                .replace(/\b\d{1,3}\b/g, '')
                .replace(/\s+/g, ' ').trim();
            if (!subjectRaw || purePrepOnlyRe.test(subjectRaw)) continue;
            const facetHits = RESOURCE_FACET_SPECS.map(([, pattern]) => pattern.exec(subjectRaw)).filter(Boolean);
            if (!facetHits.length) return false;
            const firstFacetHit = facetHits.reduce((best, cur) => (cur.index < best.index ? cur : best));
            const firstFacetIdx = firstFacetHit.index;
            const firstFacetEnd = firstFacetHit.index + firstFacetHit[0].length;
            const prefix = subjectRaw.slice(0, firstFacetIdx);
            const unknownSubj = prefix.replace(/\b(?:our|the|this|these|all|both|we|authors?|work|paper|project|pre-?trained|trained|full|complete|official|accompanying|associated|corresponding|source|audio|speech|music|video|evaluation|training|inference|online)\b/gi, '')
                .replace(/(?:本文|本研究|我们|作者|的)|[\s:：,，\d]/gu, '');
            const explicitAuthor = /^(?:our\b|we\b|the\s+authors?\b|本文|本研究|我们|作者)/i.test(prefix.trim());
            if ((unknownSubj && !explicitAuthor) || hasThirdPartyPostFacetOrCitation(subjectRaw, firstFacetEnd, explicitAuthor)) {
                return false;
            }
        }
        return true;
    };
    const parts = [];
    let prevEnd = 0;
    for (const sm of text.matchAll(/(?:\s*,\s*(?:and\s+)?|\s+and\s+)/gi)) {
        const chunk = text.slice(prevEnd, sm.index).trim();
        urlTokenRe.lastIndex = 0;
        const hasUrlInChunk = urlTokenRe.test(chunk);
        const afterSplit = text.slice(sm.index + sm[0].length);
        urlTokenRe.lastIndex = 0;
        const hasUrlLater = urlTokenRe.test(afterSplit);
        const hasPredicate = hasPredicateIn(chunk);
        const hasPredicateLater = hasPredicateIn(afterSplit);
        if ((hasUrlInChunk && (parts.length > 0 || hasPredicate))
            || (!hasUrlInChunk && hasPredicate && (hasUrlLater || hasPredicateLater))) {
            parts.push(chunk);
            prevEnd = sm.index + sm[0].length;
        }
    }
    const tail = text.slice(prevEnd).trim();
    if (tail) parts.push(tail);
    if (parts.length <= 1) {
        if (!hasValidCompoundMultiUrlSubjects(text)) return false;
        const facets = classifySingleClauseFirstPartyFacets(text);
        return facets.some(facet => facet !== 'third_party');
    }
    if (!hasValidCompoundMultiUrlSubjects(parts[0])
        || !classifySingleClauseFirstPartyFacets(parts[0]).some(facet => facet !== 'third_party')) {
        return false;
    }
    const singleUrlRe = /(?:https?:\/\/\S+|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/\S+)/i;
    for (let i = 1; i < parts.length; i += 1) {
        const part = parts[i];
        if (!hasValidCompoundMultiUrlSubjects(part)) return false;
        const firstUrl = singleUrlRe.exec(part);
        if (!firstUrl) {
            if (hasNotReleasedContext(part) || THIRD_PARTY_RESOURCE.test(part)
                || hasInlineUnavailableTag(part) || hasExplicitResourceRetractionPredicate(part)) {
                return false;
            }
            if (cleanPostUrlTailRe.test(part)) continue;
            if (!classifySingleClauseFirstPartyFacets(part).some(facet => facet !== 'third_party')) {
                return false;
            }
            continue;
        }
        const beforeUrl = part.slice(0, firstUrl.index).trim();
        const afterUrl = part.slice(firstUrl.index + firstUrl[0].length).trim();
        if (purePrepOnlyRe.test(beforeUrl)) {
            if (afterUrl && !cleanPostUrlTailRe.test(afterUrl)) return false;
            continue;
        }
        const normalizedPart = `${part.slice(0, firstUrl.index)}[RESOURCE_URL]${part.slice(firstUrl.index + firstUrl[0].length)}`;
        const isCleanElided = !RESOURCE_AFFIRMATIVE.test(part) && isCleanElidedLocativeClause(normalizedPart);
        const isFirstParty = classifySingleClauseFirstPartyFacets(part).some(facet => facet !== 'third_party');
        if (!isCleanElided && !isFirstParty) return false;
    }
    return true;
}

const SHARED_TRAILING_PLURAL_AFFIRMATIVE_RE = /^[)\]}.,\s]*(?:are|were|have\s+been|can\s+be)\s+(?:(?:both|all|now|hereby|jointly|also)\s+)?(?:(?:publicly|openly|freely)\s+)?(?:available|accessible|released|published|open[- ]sourced|hosted|provided|shared)\b/i;

const PAPER_IDENTITY_STOPWORDS = new Set([
    'abstract', 'introduction', 'related', 'work', 'background', 'method', 'methods', 'methodology',
    'approach', 'model', 'models', 'system', 'systems', 'framework', 'frameworks', 'architecture',
    'experiment', 'experiments', 'evaluation', 'results', 'discussion', 'conclusion', 'conclusions',
    'appendix', 'references', 'acknowledgment', 'acknowledgments', 'acknowledgement', 'acknowledgements',
    'keywords', 'index', 'terms', 'table', 'figure', 'section', 'paper', 'study', 'article', 'preprint',
    'note', 'warning', 'summary', 'overview', 'details', 'title', 'author', 'authors', 'arxiv',
    'code', 'codebase', 'implementation', 'software', 'repository', 'repo', 'github', 'gitlab',
    'huggingface', 'modelscope', 'dataset', 'datasets', 'corpus', 'corpora', 'benchmark', 'benchmarks',
    'demo', 'demos', 'project', 'page', 'homepage', 'website', 'link', 'links', 'url', 'urls',
    'official', 'public', 'open', 'source', 'opensource', 'release', 'availability', 'reproducibility',
    'audio', 'speech', 'music', 'sound', 'voice', 'video', 'text', 'image', 'vision', 'language',
    'multimodal', 'omnimodal', 'acoustic', 'neural', 'deep', 'learning', 'towards', 'toward',
    'unified', 'efficient', 'fast', 'large', 'small', 'scalable', 'robust', 'streaming', 'realtime',
    'zeroshot', 'fewshot', 'endtoend', 'transformer', 'diffusion', 'codec', 'vocoder', 'encoder',
    'decoder', 'tokenizer', 'embedding', 'embeddings', 'representation', 'representations',
    'synthesis', 'recognition', 'generation', 'enhancement', 'separation', 'detection', 'classification',
    'understanding', 'alignment', 'adaptation', 'foundation', 'pretrained', 'baseline', 'baselines',
    'toolkit', 'toolkits', 'library', 'package', 'pipeline', 'module', 'algorithm', 'analysis',
    'training', 'inference', 'decoding', 'encoding', 'captioning', 'diarization', 'transcription',
    'translation', 'conversion', 'cloning', 'editing', 'retrieval', 'watermarking', 'localization'
]);

const KNOWN_EXTERNAL_TOOLKIT_SLUGS = new Set([
    'whisper', 'whisperx', 'fasterwhisper', 'whispercpp',
    'qwen', 'qwenaudio', 'qwen2audio', 'qwen25omni', 'qwenomni',
    'audioldm', 'audioldm2', 'speechbrain', 'espnet', 'fairseq', 'torchaudio', 'kaldi', 'nemo',
    'encodec', 'soundstream', 'descriptaudiocodec', 'dac', 'speechtokenizer', 'mimi',
    'hubert', 'wavlm', 'wav2vec', 'wav2vec2', 'xlsr', 'mms', 'clap', 'beats', 'ast',
    'bigvgan', 'hifigan', 'vocos', 'demucs', 'htdemucs', 'pyannote', 'pyannoteaudio',
    'musicgen', 'audiogen', 'audiocraft', 'bark', 'valle', 'cosyvoice', 'f5tts', 'matchatts',
    'styletts', 'styletts2', 'librispeech', 'libritts', 'vctk', 'ljspeech', 'commonvoice',
    'audiocaps', 'clotho', 'audioset', 'esc50', 'musdb', 'musdb18', 'voxceleb', 'voxceleb1',
    'voxceleb2', 'iemocap', 'timit', 'audiobench', 'mmeb',
    'fishspeech', 'chattts', 'parlertts', 'seamless', 'seamlessm4t', 'moshi', 'minicpm',
    'llama', 'llama2', 'llama3', 'mistral', 'deepseek', 'gemma', 'bert', 'roberta', 't5', 'clip', 'siglip',
    'pytorch', 'tensorflow', 'transformers', 'diffusers', 'accelerate', 'deepspeed', 'vllm',
    'ffmpeg', 'librosa', 'sox', 'scipy', 'numpy', 'gradio', 'streamlit'
]);

const PAPER_IDENTITY_CONSUMPTION_VERB_RE = /\b(?:uses?|used|using|utiliz(?:e[ds]?|ing)|adopt(?:s|ed|ing)?|reus(?:e[ds]?|ing)|builds?\s+on|built\s+on|based\s+on|adapted\s+from|trained\s+on|initializ(?:e[ds]?|ing)|download(?:s|ed|ing)?|obtain(?:s|ed|ing)?|load(?:s|ed|ing)?|evaluat(?:e[ds]?|ing)|compar(?:e[ds]?|ing)|follow(?:s|ed|ing)?|employ(?:s|ed|ing)?|leverag(?:e[ds]?|ing))\b/i;

function canonicalIdentitySlug(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function escapeRegExpLiteral(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDistinctivePaperIdentityName(rawName) {
    const name = String(rawName || '').trim();
    if (!name || name.length < 3 || name.length > 42) return false;
    if (!/^[A-Za-z]/.test(name)) return false;
    if (/https?:\/\//i.test(name) || /[@/\\]/.test(name)) return false;
    const words = name.split(/\s+/).filter(Boolean);
    if (words.length < 1 || words.length > 3) return false;
    if (words.some(word => !/^[A-Za-z][A-Za-z0-9._+-]*$/.test(word))) return false;
    const slug = canonicalIdentitySlug(name);
    if (slug.length < 4 || PAPER_IDENTITY_STOPWORDS.has(slug)) return false;
    if (words.length === 1 && /^[a-z]+$/.test(name) && name.length < 6) return false;
    if (words.every(word => PAPER_IDENTITY_STOPWORDS.has(canonicalIdentitySlug(word)))) return false;
    if (/^(?:icassp|interspeech|neurips|nips|icml|iclr|cvpr|iccv|eccv|acl|emnlp|naacl|aaai|ijcai|dcase|ismir|waspaa|asru|slt|eusipco|acmmm|icmr|icme|ieee|acm)(?:20\d{2})?$/i.test(slug)) {
        return false;
    }
    return true;
}

function extractRepoNameFromUrl(url) {
    try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        const segs = parsed.pathname.split('/').filter(Boolean);
        if (host === 'github.com' || host === 'gitlab.com') {
            return segs.length >= 2 ? segs[1].replace(/\.git$/i, '') : '';
        }
        if (host === 'huggingface.co') {
            if (segs[0] === 'datasets' || segs[0] === 'spaces') {
                return segs.length >= 3 ? segs[2] : '';
            }
            return segs.length >= 2 ? segs[1] : '';
        }
        if (host === 'modelscope.cn') {
            if (segs[0] === 'models' || segs[0] === 'datasets' || segs[0] === 'studios') {
                return segs.length >= 3 ? segs[2] : '';
            }
            return segs.length >= 2 ? segs[1] : '';
        }
    } catch {
        return '';
    }
    return '';
}

function repoMatchesPaperIdentity(url, identityName) {
    const repoName = extractRepoNameFromUrl(url);
    if (!repoName) return false;
    const idSlug = canonicalIdentitySlug(identityName);
    const rawRepoSlug = canonicalIdentitySlug(repoName);
    if (idSlug.length < 4 || rawRepoSlug.length < 4) return false;
    if (PAPER_IDENTITY_STOPWORDS.has(rawRepoSlug) || KNOWN_EXTERNAL_TOOLKIT_SLUGS.has(rawRepoSlug)) {
        return false;
    }
    if (rawRepoSlug === idSlug) return true;
    const strippedRepo = repoName.replace(/(?:[-_.](?:code|codebase|official|repo|repository|pytorch|torch|jax|release|model|models|weights?|ckpt|checkpoints?|dataset|datasets|data|bench|benchmark|eval|demo|project|github|io|public|open|source|v\d+(?:\.\d+)*))+$/i, '');
    const strippedRepoSlug = canonicalIdentitySlug(strippedRepo);
    if (strippedRepoSlug.length >= 4 && !PAPER_IDENTITY_STOPWORDS.has(strippedRepoSlug)
        && !KNOWN_EXTERNAL_TOOLKIT_SLUGS.has(strippedRepoSlug)
        && strippedRepoSlug === idSlug) {
        return true;
    }
    const idBaseStem = idSlug.replace(/v?\d+(?:\.\d+)*$/, '');
    if (idBaseStem.length >= 6 && idBaseStem !== idSlug
        && !PAPER_IDENTITY_STOPWORDS.has(idBaseStem)
        && !KNOWN_EXTERNAL_TOOLKIT_SLUGS.has(idBaseStem)
        && (rawRepoSlug === idBaseStem || strippedRepoSlug === idBaseStem)) {
        return true;
    }
    return false;
}

const NON_AUTHORSHIP_TITLE_SUBTITLE_RE = /\b(?:empirical\s+(?:analysis|study|evaluation|investigation)|(?:a\s+)?(?:comprehensive\s+)?(?:evaluation|benchmarking|benchmark\s+study|analysis|study|survey|review|audit|reassessment|reproduction|replication|revisiting|probing|dissecting|understanding|investigating|exploring|comparing|comparison)\s+(?:of|on|for|into|across)|evaluat(?:ing|ion)\b[^\n]{0,80}\bon\b|revisiting\b|a\s+(?:critical\s+)?(?:survey|review|overview|study|analysis|benchmark\s+of)|how\s+(?:well|does|do)\b|when\s+does\b|why\s+does\b|what\s+makes\b|does\s+[A-Z])/i;
const NON_AUTHORSHIP_TITLE_LEAD_RE = /^(?:Evaluating|Benchmarking|Analyzing|Analysing|Probing|Auditing|Revisiting|Comparing|Studying|Exploring|Investigating|Understanding|Survey|A\s+Survey|Review|A\s+Review|Empirical\s+(?:Analysis|Study|Evaluation)|On\s+the)\b/i;
const HEADER_AUTHOR_OR_AFFILIATION_RE = /(?:@|\b(?:University|Institute|Department|Laboratory|Lab|College|School\s+of|Affiliation|Corresponding\s+author|Equal\s+contribution|Google|Microsoft|Meta|Amazon|Alibaba|Tencent|ByteDance|NVIDIA|Apple)\b|^[A-Z][A-Za-z.'’-]+\s+[A-Z][A-Za-z.'’-]+(?:\d|[*†‡§])?\s*,\s*[A-Z][A-Za-z.'’-]+\s+[A-Z][A-Za-z.'’-]+)/;

function extractHeaderTitleIdentities(source) {
    const text = String(source || '');
    if (!text) return [];
    const headerStopMatch = /\r?\n[ \t]*(?:Abstract\b|ABSTRACT\b|1\.?[ \t]+Introduction\b|I\.?[ \t]+INTRODUCTION\b|References\b|REFERENCES\b)/.exec(text);
    const headerLimit = Math.min(text.length, 1600, headerStopMatch ? headerStopMatch.index : 1600);
    const header = text.slice(0, headerLimit);
    if (/^\s*(?:>|<!--|```|~~~)/.test(header)
        || /^\s*(?:other\s+authors?\s+wrote|quoted\s+from|baseline|prior\s+work|cited\s+(?:paper|work))\b/i.test(header)) {
        return [];
    }
    const identities = [];
    const seen = new Set();
    let offset = 0;
    let skippedMetaLines = 0;
    let titleLinesSeen = 0;
    const lines = header.split('\n');
    for (const rawLine of lines) {
        const lineStart = offset;
        const lineEnd = lineStart + rawLine.length;
        offset = lineEnd + 1;
        const trimmed = rawLine.trim();
        if (!trimmed) {
            if (titleLinesSeen > 0) break;
            continue;
        }
        if (/^(?:\\paperlinks|https?:\/\/|arXiv:|preprint|published\s+as|accepted\s+at|proceedings\s+of|copyright|©|>|<!--)/i.test(trimmed)) {
            if (titleLinesSeen > 0) break;
            skippedMetaLines += 1;
            if (skippedMetaLines > 3) break;
            continue;
        }
        if (/https?:\/\//i.test(trimmed) || HEADER_AUTHOR_OR_AFFILIATION_RE.test(trimmed)) {
            break;
        }
        titleLinesSeen += 1;
        if (titleLinesSeen > 3) break;
        if (THIRD_PARTY_RESOURCE.test(trimmed) || hasNotReleasedContext(trimmed)
            || INLINE_CITATION_RE.test(trimmed) || /\bet\s+al\b/i.test(trimmed)) {
            continue;
        }
        const colonMatch = /^([A-Za-z][A-Za-z0-9._+-]{1,36}(?:[ \t]+[A-Za-z][A-Za-z0-9._+-]{1,20}){0,2})(?:\s*:\s*|\s+[—–-]\s+)([A-Z][^\n]{10,})$/.exec(trimmed);
        if (colonMatch) {
            const candidateName = colonMatch[1].trim();
            const subtitle = colonMatch[2].trim();
            const subtitleWords = subtitle.split(/\s+/).filter(Boolean);
            if (subtitleWords.length >= 3
                && !NON_AUTHORSHIP_TITLE_SUBTITLE_RE.test(subtitle)
                && !NON_AUTHORSHIP_TITLE_SUBTITLE_RE.test(trimmed)
                && !isGenericResourceColonHeading(candidateName)
                && isDistinctivePaperIdentityName(candidateName)) {
                const slug = canonicalIdentitySlug(candidateName);
                if (!seen.has(slug)) {
                    seen.add(slug);
                    identities.push({ name: candidateName, anchorStart: lineStart, anchorEnd: lineEnd, kind: 'title_prefix' });
                }
            }
        }
        const parenMatch = /^([^\n]{14,180})\(([A-Za-z][A-Za-z0-9._+-]{2,32})\)\s*$/.exec(trimmed);
        if (parenMatch) {
            const beforeParen = parenMatch[1].trim();
            const candidateName = parenMatch[2].trim();
            const prevWord = beforeParen.split(/\s+/).at(-1) || '';
            const repeatsPrevWord = canonicalIdentitySlug(prevWord) === canonicalIdentitySlug(candidateName);
            const evaluatedOnTarget = /\bon\s+[A-Za-z0-9._+-]+\s*$/i.test(beforeParen);
            if (!repeatsPrevWord && !evaluatedOnTarget
                && !NON_AUTHORSHIP_TITLE_LEAD_RE.test(trimmed)
                && !NON_AUTHORSHIP_TITLE_SUBTITLE_RE.test(trimmed)
                && isDistinctivePaperIdentityName(candidateName)) {
                const slug = canonicalIdentitySlug(candidateName);
                if (!seen.has(slug)) {
                    seen.add(slug);
                    identities.push({ name: candidateName, anchorStart: lineStart, anchorEnd: lineEnd, kind: 'title_acronym' });
                }
            }
        }
    }
    return identities;
}

const TRAILING_THIRD_PARTY_ROLE_RE = /\b(?:as\s+(?:a|an|the|our)\s+(?:[a-z0-9-]+\s+){0,3}(?:baseline|benchmark|evaluation\s+(?:benchmark|dataset|corpus|set|suite|metric|model|system)|test\s+(?:set|benchmark|dataset)|reference\s+(?:model|system|baseline)|comparison\s+(?:model|system|baseline)|backbone|encoder|decoder|frontend|teacher|extractor|evaluator|judge|pre-?trained\s+model|existing\s+(?:model|system|method|framework|toolkit|benchmark|dataset)|prior\s+(?:model|system|method|work))|(?:for|as)\s+(?:comparison|benchmarking|evaluation|baseline|reference|ablation|background)|in\s+(?:Section|Sec\.?)\s+\d|from\s+(?:prior|previous|earlier)\s+work|originally\s+(?:proposed|introduced|developed|released)|(?:proposed|introduced|developed|released)\s+by\s+[A-Z][A-Za-z-]+)\b/i;

function extractFirstPersonCreationIdentities(source, maxOffset) {
    const text = String(source || '');
    const refsMatch = /(?:^|\n)[ \t]*(?:References|REFERENCES)[ \t]*(?:\r?\n|$)/.exec(text);
    const upper = Math.min(text.length, maxOffset, refsMatch ? refsMatch.index : text.length);
    const windowText = text.slice(0, upper);
    const creationRe = /(?:^|[.!?。]\s+|\r?\n)(?:In\s+this\s+(?:paper|work|study),?\s+)?([Ww]e\s+(?:(?:hereby|first|further|also|publicly|openly|freely)\s+)?(?:propose|present|introduce|develop|design|build|create|construct|release|open[- ]source)\s+(?:(?:a|an|the)\s+)?(?:(?:new|novel|unified|efficient|streaming|real[- ]time|lightweight|end[- ]to[- ]end|multimodal|omni[- ]modal|audio[- ]visual|zero[- ]shot|open[- ]source|public|first)\s+){0,4}(?:(?:framework|model|system|method|approach|architecture|benchmark|dataset|toolkit|library|pipeline|codec|vocoder|tokenizer)\s+(?:called|named)\s+)?([A-Z][A-Za-z0-9._+-]{2,36}))(?=(?:\s*[,.:;(]|\s+(?:at|on|in|for|that|which|to|as|is|are|and)\b|$))/g;
    const identities = [];
    for (const match of windowText.matchAll(creationRe)) {
        const phrase = match[1];
        const candidateName = match[2];
        const anchorStart = match.index + match[0].indexOf(phrase);
        const anchorEnd = anchorStart + phrase.length;
        if (!isDistinctivePaperIdentityName(candidateName)) continue;
        if (hasUnclosedFenceBefore(text, anchorStart)) continue;
        const lineStart = text.lastIndexOf('\n', anchorStart - 1) + 1;
        if (/^\s*>/.test(text.slice(lineStart, anchorStart))) continue;
        // 检查完整所在句（而不仅是短前缀 phrase），拒绝把 “We introduce X as a strong baseline in Section 2”
        // 或 “we present Y as our evaluation benchmark” 误认为作者自研方法。
        const beforeSlice = text.slice(Math.max(0, anchorStart - 240), anchorStart);
        const prevStopRel = Math.max(
            beforeSlice.lastIndexOf('. '),
            beforeSlice.lastIndexOf('.\n'),
            beforeSlice.lastIndexOf('! '),
            beforeSlice.lastIndexOf('? '),
            beforeSlice.lastIndexOf('。'),
            beforeSlice.lastIndexOf('\n\n')
        );
        const sentenceStart = prevStopRel < 0
            ? Math.max(0, anchorStart - 240)
            : Math.max(0, anchorStart - 240) + prevStopRel + (beforeSlice[prevStopRel] === '。' ? 1 : 2);
        const afterSlice = text.slice(anchorEnd, Math.min(text.length, anchorEnd + 320));
        const nextStopMatch = /(?:\.(?=\s|$)|[!?。]|\r?\n\s*\r?\n)/.exec(afterSlice);
        const sentenceEnd = anchorEnd + (nextStopMatch ? nextStopMatch.index + nextStopMatch[0].length : afterSlice.length);
        const fullSentence = text.slice(sentenceStart, sentenceEnd);
        const afterNameInSentence = text.slice(anchorEnd, sentenceEnd);
        const immediateTail = text.slice(anchorEnd, Math.min(text.length, anchorEnd + 48));
        if (/^\s*(?:\[\d+|\([A-Z][A-Za-z-]+\s+(?:et\s+al\.?|&|and)?[^)\n]{0,20}(?:19|20)\d{2})/.test(immediateTail)) {
            continue;
        }
        if (THIRD_PARTY_RESOURCE.test(fullSentence) || hasNotReleasedContext(fullSentence)
            || INLINE_CITATION_RE.test(fullSentence) || /\bet\s+al\b/i.test(fullSentence)
            || EXTERNAL_OWNERSHIP_RE.test(fullSentence)
            || TRAILING_THIRD_PARTY_ROLE_RE.test(afterNameInSentence)) {
            continue;
        }
        identities.push({ name: candidateName, anchorStart, anchorEnd, kind: 'first_person_creation' });
    }
    return identities;
}

// 文档页眉区与论文主标题名称匹配的官方仓库链接（如 `\paperlinksOmni2Vec (https://github.com/EIT-NLP/Omni2Vec)`、
// `HumanOmni-Speaker: ...\nAuthors...\nhttps://github.com/HumanMLLM/HumanOmni-Speaker`）。
function paperHeaderIdentityRepositoryMatch(source, token, start) {
    if (!token || /\r?\n/.test(token)) return null;
    const url = normalizePaperSourceRepositoryToken(token);
    if (!url) return null;
    const hostFacets = classifyRepositoryHostFacets(url);
    if (!hostFacets) return null;
    if (!isInHeaderOrAbstractRegion(source, start)) return null;
    // 页眉链接只允许出现在文档开头 1600 字符内、Abstract 正文之前，且不在正文段落内部。
    if (start > 1600) return null;
    if (/(?:^|\r?\n)[ \t]*(?:Abstract|ABSTRACT)(?:\s*[.:—–-]|\s*\r?\n)/.test(source.slice(0, start))) {
        return null;
    }
    const end = advanceEndPastUrlSuffix(source, start + token.length);
    if (hasBlockingAttributionOrQuoteContext(source, start, end)) return null;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const lineEndRaw = source.indexOf('\n', end);
    const lineEnd = lineEndRaw < 0 ? source.length : lineEndRaw;
    const beforeOnLine = source.slice(lineStart, start);
    const afterOnLine = source.slice(end, lineEnd);
    const headerPrefixMatch = /^\s*(?:[-*•·|]\s*)?(?:(?:\\paperlinks\s*)?([A-Za-z][A-Za-z0-9._+-]{2,36})\s*(?:[:(]\s*)?|(?:Official\s+)?(?:Code|Source[- ]code|Codebase|Implementation|Models?|Weights?|Datasets?|Project|Repositor(?:y|ies)|Repo|Links?|URL|Website|GitHub|GitLab|Hugging\s*Face|ModelScope)\s*(?:[:(]\s*)?)?$/i.exec(beforeOnLine);
    if (!headerPrefixMatch) return null;
    if (!/^\s*[)\]}.,;]*(?:\s*(?:[|·•]|\/(?=\s))\s*.*)?$/.test(afterOnLine)) return null;
    if (THIRD_PARTY_RESOURCE.test(beforeOnLine) || hasNotReleasedContext(beforeOnLine)
        || INLINE_CITATION_RE.test(beforeOnLine) || /\bet\s+al\b/i.test(beforeOnLine)
        || EXTERNAL_OWNERSHIP_RE.test(beforeOnLine) || PAPER_IDENTITY_CONSUMPTION_VERB_RE.test(beforeOnLine)) {
        return null;
    }
    if (THIRD_PARTY_RESOURCE.test(afterOnLine) || hasNotReleasedContext(afterOnLine)
        || hasInlineUnavailableTag(afterOnLine) || INLINE_CITATION_RE.test(afterOnLine)
        || /\bet\s+al\b/i.test(afterOnLine) || EXTERNAL_OWNERSHIP_RE.test(afterOnLine)) {
        return null;
    }
    if (isBlockedByPrecedingColonHeading(source, lineStart, beforeOnLine.trim(), false)) return null;
    const identities = extractHeaderTitleIdentities(source);
    const matched = identities.find(identity => repoMatchesPaperIdentity(url, identity.name));
    if (!matched) return null;
    const explicitLabel = headerPrefixMatch[1] ? headerPrefixMatch[1].trim() : '';
    if (explicitLabel && !isGenericResourceColonHeading(explicitLabel)
        && canonicalIdentitySlug(explicitLabel) !== canonicalIdentitySlug(matched.name)
        && !repoMatchesPaperIdentity(url, explicitLabel)) {
        return null;
    }
    const demoPlatform = demoPlatformForToken(token);
    if (hasFollowingResourceRetraction(source, end, hostFacets, { demoPlatform })
        || hostFacets.some(facet => hasInlineTailRetraction(source, end, facet, { demoPlatform }))
        || hasPrecedingResourceRetractionOrDeferral(source, Math.min(matched.anchorStart, lineStart), hostFacets, { demoPlatform })) {
        return null;
    }
    const closeParen = beforeOnLine.trimEnd().endsWith('(') && source[end] === ')' ? 1 : 0;
    const quoteStart = Math.min(matched.anchorStart, lineStart);
    const quoteEnd = Math.max(matched.anchorEnd, end + closeParen);
    if (quoteEnd - quoteStart > 1800) return null;
    const quote = source.slice(quoteStart, quoteEnd).trim();
    if (!quote || hasNotReleasedContext(quote) || hasInlineUnavailableTag(quote)) return null;
    return { quote, facets: hostFacets };
}

function hasSentenceBlockingQuoteOrFenceContext(source, start, end) {
    if (hasUnclosedFenceBefore(source, start)) return true;
    const localBefore = source.slice(Math.max(0, start - 600), start);
    if (localBefore.lastIndexOf('<!--') > localBefore.lastIndexOf('-->')) return true;
    const curLineStart = source.lastIndexOf('\n', start - 1) + 1;
    const curParaBreak = source.lastIndexOf('\n\n', start - 1);
    const curParaStart = curParaBreak >= 0 ? curParaBreak + 2 : 0;
    if (/^\s*['>]|^ {4}|<\/?(?:blockquote|pre|code)\b/im.test(source.slice(curParaStart, start))) return true;
    const currentLinePrefix = source.slice(Math.max(curLineStart, start - 400), start);
    if ((currentLinePrefix.match(/"/g) || []).length % 2 === 1) return true;
    if ((currentLinePrefix.match(/`/g) || []).length % 2 === 1) return true;
    if ((currentLinePrefix.match(/“/g) || []).length > (currentLinePrefix.match(/”/g) || []).length) return true;
    if (/^\s*['"“‘`]/.test(currentLinePrefix.trim()) && /['"”’`]\s*$/.test(source.slice(end, end + 4))) return true;
    const prevLineEnd = curLineStart > 0 ? curLineStart - 1 : -1;
    const prevLineStart = prevLineEnd >= 0 ? source.lastIndexOf('\n', prevLineEnd - 1) + 1 : -1;
    const prevLine = prevLineEnd >= 0 ? source.slice(prevLineStart, prevLineEnd).trim() : '';
    const prevPara = curParaBreak >= 0
        ? (source.slice(Math.max(0, curParaBreak - 600), curParaBreak).trim().split(/\n\s*\n/).at(-1)?.trim() || '')
        : '';
    const quoteIntroRe = /\b(?:quotes?|quoted|quotation|following(?:\s+(?:statement|declaration|excerpt|two\s+paragraphs|text))?|(?:other|cited|another)\s+authors?|(?:documentation|website)\s+contains\s+this\s+sentence|definition\s+contains\s+the\s+statement|(?:provides?|provided|offers?|contains?|describes?)\s+(?:this\s+example|resources|another\s+author|other\s+authors?)|(?:states?|stated|says?|said|writes?|wrote|claims?|claimed|reported|noted)\b[^.\n]{0,120}(?:following|statement|declaration|excerpt|:))\b|引用|以下声明|其他作者/i;
    if (prevPara && /:\s*$/.test(prevPara) && quoteIntroRe.test(prevPara)) return true;
    if (prevLine && (/:$/.test(prevLine) || /\b(?:documentation|website)\s+contains\s+this\s+sentence\b|\b(?:offers?|provides?)\s+resources\.?$/i.test(prevLine))
        && quoteIntroRe.test(prevLine)) {
        return true;
    }
    return false;
}

// 论文用自身方法名发布仓库（如 `Tri-PvP code is publicly available at ...`、`We release Tri-PvP at ...`、
// `The official implementation of HumanOmni-Speaker is available at ...`、`Omni2Vec weights are publicly available at ...`）。
// 仅在普通句级分类已将其降为 third_party 时作为精确补全启用，且严格要求仓库名与论文自证标题/首人称命名一致，
// 并返回包含自证锚点与发布句的连续逐字子串以保证独立引文回放 100% 成立。
function paperIdentityReleaseClauseMatch(source, token, start) {
    if (!token || /\r?\n/.test(token)) return null;
    const url = normalizePaperSourceRepositoryToken(token);
    if (!url) return null;
    const hostFacets = classifyRepositoryHostFacets(url);
    if (!hostFacets) return null;
    if (/^References[ \t]*\r?$/m.test(source.slice(0, start))) return null;
    const end = advanceEndPastUrlSuffix(source, start + token.length);
    if (hasSentenceBlockingQuoteOrFenceContext(source, start, end)) return null;
    const rawClause = repositoryClassificationQuote(source, start, end);
    if (!rawClause || !RESOURCE_AFFIRMATIVE.test(rawClause)) return null;
    if (hasNotReleasedContext(rawClause) || THIRD_PARTY_RESOURCE.test(rawClause)
        || hasInlineUnavailableTag(rawClause) || hasExplicitResourceRetractionPredicate(rawClause)
        || INLINE_CITATION_RE.test(rawClause) || TRAILING_URL_CITATION_RE.test(rawClause)
        || /\bet\s+al\b/i.test(rawClause) || EXTERNAL_OWNERSHIP_RE.test(rawClause)) {
        return null;
    }
    const clauseWithPlaceholder = replaceBoundedTokenInQuote(rawClause, token, '[RESOURCE_URL]');
    // 若普通规则本身已能归类为第一方资源，保持原有简洁引文与分类逻辑不介入。
    if (classifyPaperSourceResourceFacets(clauseWithPlaceholder).some(facet => facet !== 'third_party')) {
        return null;
    }
    const placeholderIdx = clauseWithPlaceholder.indexOf('[RESOURCE_URL]');
    const beforePlaceholder = placeholderIdx >= 0 ? clauseWithPlaceholder.slice(0, placeholderIdx) : clauseWithPlaceholder;
    if (/\b(?:their|his|her|its)\b/i.test(beforePlaceholder)
        || PAPER_IDENTITY_CONSUMPTION_VERB_RE.test(beforePlaceholder)) {
        return null;
    }
    // 定位 rawClause 在 source 中包含 [start, end] 的精确字节偏移。
    let clauseStart = -1;
    let searchFrom = Math.max(0, start - rawClause.length - 8);
    while (searchFrom <= start) {
        const hit = source.indexOf(rawClause, searchFrom);
        if (hit < 0 || hit > start) break;
        if (hit <= start && hit + rawClause.length >= end) {
            clauseStart = hit;
            break;
        }
        searchFrom = hit + 1;
    }
    if (clauseStart < 0) return null;
    const clauseEnd = clauseStart + rawClause.length;
    const candidates = [
        ...extractFirstPersonCreationIdentities(source, clauseEnd),
        ...extractHeaderTitleIdentities(source)
    ].filter(identity => repoMatchesPaperIdentity(url, identity.name));
    if (!candidates.length) return null;
    candidates.sort((left, right) => {
        const leftSpan = Math.max(left.anchorEnd, clauseEnd) - Math.min(left.anchorStart, clauseStart);
        const rightSpan = Math.max(right.anchorEnd, clauseEnd) - Math.min(right.anchorStart, clauseStart);
        return leftSpan - rightSpan;
    });
    const matched = candidates[0];
    const quoteStart = Math.min(matched.anchorStart, clauseStart);
    const quoteEnd = Math.max(matched.anchorEnd, clauseEnd);
    if (quoteEnd - quoteStart > 2400) return null;
    const escapedName = escapeRegExpLiteral(matched.name);
    const nameRe = new RegExp(`(?<![A-Za-z0-9_-])${escapedName}(?![A-Za-z0-9_-])`, 'i');
    // 若 rawClause 因缺少句号跨越了文档开头的 Abstract 标题行，分类探测只看 Abstract 之后的实际发布句，
    // 防止页眉标题与作者姓名混入主语探测或把跨链接子句的另一个资源类型泄漏到当前 URL。
    const abstractHeaderBreak = /(?:^|\r?\n)[ \t]*(?:Abstract|ABSTRACT)(?:\s*[.:—–-]|\s*\r?\n)/.exec(beforePlaceholder);
    const effectiveClauseWithPlaceholder = abstractHeaderBreak
        ? clauseWithPlaceholder.slice(abstractHeaderBreak.index + abstractHeaderBreak[0].length).trimStart()
        : clauseWithPlaceholder;
    const explicitFirstPersonClause = /^(?:our\b|we\b|the\s+authors?\b|本文|本研究|我们|作者)/i.test(effectiveClauseWithPlaceholder.trim());
    if (!nameRe.test(effectiveClauseWithPlaceholder) && !explicitFirstPersonClause && !abstractHeaderBreak) return null;
    const probeClause = effectiveClauseWithPlaceholder
        .replace(new RegExp(`\\b(?:of|for)\\s+(?:the\\s+)?${escapedName}(?:[’']s)?(?![A-Za-z0-9_-])`, 'gi'), '')
        .replace(new RegExp(`(?<![A-Za-z0-9_-])${escapedName}(?:[’']s)?(?![A-Za-z0-9_-])`, 'gi'), 'our')
        .replace(/\s+/g, ' ').trim();
    const probeFacets = classifyPaperSourceResourceFacets(probeClause);
    let facets = probeFacets.filter(facet => facet !== 'third_party');
    if (!facets.length) {
        // 如 `We release Tri-PvP at [RESOURCE_URL]` 或 `Tri-PvP is publicly available at [RESOURCE_URL]`：
        // 未写出 code/weights 等显式资源名词，确认无其他未知命名主体后按仓库主机推断精确类型。
        const strippedSelf = effectiveClauseWithPlaceholder
            .replace(/\[RESOURCE_URL\](?:\/?[?#][^\s<>"'\]})>,;]*)?/g, ' ')
            .replace(new RegExp(`(?<![A-Za-z0-9_-])${escapedName}(?:[’']s)?(?![A-Za-z0-9_-])`, 'gi'), ' ')
            .replace(/\b(?:our|the|this|these|all|both|an?|and|we|authors?|have|has|is|are|was|were|can|be|been|work|paper|project|release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?|publicly|openly|freely|hereby|jointly|also|now|make[sd]?|made|available|accessible|hosted|found|at|on|in|via|under|for|with|official|full|complete|pre-?trained|trained|mit|apache|bsd|gpl|lgpl|agpl|mpl|cc[- ]?by|licen[cs]e|github|gitlab|hugging\s*face|modelscope)\b/gi, ' ')
            .replace(/[\s:：,，.。;；()\[\]{}'"“”\-–—/]+/gu, '');
        if (strippedSelf) return null;
        facets = hostFacets;
    }
    const demoPlatform = demoPlatformForToken(token);
    if (hasFollowingResourceRetraction(source, end, facets, { demoPlatform })
        || facets.some(facet => hasInlineTailRetraction(source, end, facet, { demoPlatform }))
        || hasPrecedingResourceRetractionOrDeferral(source, clauseStart, facets, { demoPlatform })) {
        return null;
    }
    const quote = source.slice(quoteStart, quoteEnd).trim();
    if (!quote) return null;
    return { quote, facets };
}

function classifyPaperSourceResourceFacets(sourceQuote) {
    if (isAuthorAudioExamplesStatement(sourceQuote)) return ['demo'];
    const quote = String(sourceQuote || '').replace(/\bavail-\s*able\b/gi, 'available')
        .replace(/\s+/g, ' ').trim()
        .replace(ATTACHED_FOOTNOTE_RESOURCE_LABEL, '');
    // Elided-verb or multi-URL coordinated clause carried alongside an earlier URL clause:
    // find the LAST `, and` / `,` / `and` split whose left contains an earlier URL and whose right
    // contains `[RESOURCE_URL]` (with no other URL) and a non-prepositional subject before `[RESOURCE_URL]`.
    // Never fall through to full-sentence classification when an independent URL2 clause is detected,
    // so URL1 facets and retracted/third-party lead clauses can never leak onto URL2.
    const urlTokenRe = /(?:https?:|github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)/i;
    const fullUrlTokenRe = /(?:https?:\/\/[^\s<>"'\]})>,;]+|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/[^\s<>"'\]})>,;]+)/gi;
    const purePrepBeforePlaceholderRe = /^(?:(?:at|on|in|via|from)(?:\s+(?:GitHub|GitLab|Hugging\s*Face|ModelScope))?(?:\s+at)?(?:\s+(?:(\d{1,2})\1\s+\1|\d{1,2}))?|(?:(\d{1,2})\2\s+\2))$/i;
    if (quote.includes('[RESOURCE_URL]') && urlTokenRe.test(quote)) {
        const placeholderIdx = quote.indexOf('[RESOURCE_URL]');
        let lastPriorUrlEnd = -1;
        for (const um of quote.matchAll(fullUrlTokenRe)) {
            if (um.index < placeholderIdx) {
                lastPriorUrlEnd = um.index + um[0].length;
            }
        }
        const splitRe = /(?:\s*,\s*(?:and\s+)?|\s+and\s+)/gi;
        const candidateSplits = [];
        for (const sm of quote.matchAll(splitRe)) {
            if (sm.index >= placeholderIdx) break;
            if (lastPriorUrlEnd >= 0 && sm.index < lastPriorUrlEnd) continue;
            const left = quote.slice(0, sm.index).trim();
            const right = quote.slice(sm.index + sm[0].length).trim();
            if (!left || !right) continue;
            if (!urlTokenRe.test(left)) continue;
            if (!right.includes('[RESOURCE_URL]') || urlTokenRe.test(right)) continue;
            const beforePlaceholder = right.slice(0, right.indexOf('[RESOURCE_URL]')).trim();
            if (!beforePlaceholder || purePrepBeforePlaceholderRe.test(beforePlaceholder)) continue;
            candidateSplits.push({ left, right, afterUrlGap: lastPriorUrlEnd >= 0 ? quote.slice(lastPriorUrlEnd, sm.index).trim() : '' });
        }
        if (candidateSplits.length) {
            // Take the FIRST split after the last prior URL (preserving compound URL2 subjects like
            // "the model files and audio samples at [RESOURCE_URL]"). Only advance past an internal "and"
            // inside URL1's own trailing modifier (e.g. "at URL1 for training and evaluation, and ...").
            const chosen = candidateSplits.find((sp, idx) => {
                if (idx === candidateSplits.length - 1) return true;
                if (!sp.afterUrlGap || /^[.,;:!?)\]]*$/.test(sp.afterUrlGap)) return true;
                if (RESOURCE_AFFIRMATIVE.test(sp.right)) return true;
                return isValidFirstPartyLeadClause(sp.left) && isCleanElidedLocativeClause(sp.right);
            }) || candidateSplits[0];
            const { left: leadClause, right: url2Clause } = chosen;
            const url2HasFiniteVerb = /\b(?:is|are|was|were|has|have|can|we\s+(?:(?:also|publicly|openly|freely|hereby|jointly)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?))\b/i.test(url2Clause);
            if (RESOURCE_AFFIRMATIVE.test(url2Clause) && url2HasFiniteVerb) {
                return classifySingleClauseFirstPartyFacets(url2Clause);
            }
            if (isValidFirstPartyLeadClause(leadClause) && isCleanElidedLocativeClause(url2Clause)) {
                const url2FacetSource = url2Clause
                    .replace(/\[RESOURCE_URL\](?:\/?[?#][^\s<>"'\]})>,;]*)?/g, '[RESOURCE_URL]')
                    .replace(TRAILING_FOOTNOTE_RESOURCE_LABEL, '')
                    .replace(TRAILING_FOOTNOTE_CAP_RESOURCE_LABEL, '');
                const url2Facets = RESOURCE_FACET_SPECS.filter(([, pattern]) => pattern.test(url2FacetSource)).map(([type]) => type);
                if (url2Facets.length) return url2Facets;
            }
            return ['third_party'];
        }
        if (lastPriorUrlEnd < 0) {
            const placeholderEnd = placeholderIdx + '[RESOURCE_URL]'.length;
            const afterPlaceholder = quote.slice(placeholderEnd);
            let lastLaterUrlEnd = -1;
            for (const um of afterPlaceholder.matchAll(fullUrlTokenRe)) {
                lastLaterUrlEnd = placeholderEnd + um.index + um[0].length;
            }
            if (lastLaterUrlEnd >= 0) {
                const coordSplitRe = /(?:\s*,\s*(?:and\s+)?|\s+and\s+)/gi;
                coordSplitRe.lastIndex = placeholderEnd;
                const firstSplitAfter = coordSplitRe.exec(quote);
                if (firstSplitAfter && firstSplitAfter.index < lastLaterUrlEnd) {
                    const left = quote.slice(0, firstSplitAfter.index).trim();
                    const right = quote.slice(firstSplitAfter.index + firstSplitAfter[0].length).trim();
                    const trailingPred = quote.slice(lastLaterUrlEnd);
                    const leftHasFiniteVerb = /\b(?:is|are|was|were|has|have|can|we\s+(?:(?:also|publicly|openly|freely|hereby|jointly)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?))\b/i.test(left);
                    if (left && right && urlTokenRe.test(right)
                        && !leftHasFiniteVerb && !RESOURCE_AFFIRMATIVE.test(left)
                        && SHARED_TRAILING_PLURAL_AFFIRMATIVE_RE.test(trailingPred)
                        && !hasNotReleasedContext(quote) && !THIRD_PARTY_RESOURCE.test(quote)
                        && !hasInlineUnavailableTag(left) && !hasExplicitResourceRetractionPredicate(trailingPred)
                        && !INLINE_CITATION_RE.test(left) && !TRAILING_URL_CITATION_RE.test(left)
                        && !/\bet\s+al\b/i.test(quote)) {
                        const cleanPred = trailingPred.replace(/^[)\]}.,\s]+/, '');
                        return classifySingleClauseFirstPartyFacets(`${left} ${cleanPred}`);
                    }
                }
            }
        }
    }
    return classifySingleClauseFirstPartyFacets(quote);
}

function repositorySourceQuote(sourceText, start, end, maxChars = 1200) {
    const source = String(sourceText || '');
    const paragraphStart = source.lastIndexOf('\n\n', start - 1);
    const paragraphEnd = source.indexOf('\n\n', end);
    let lower = paragraphStart < 0 ? 0 : paragraphStart + 2;
    let upper = paragraphEnd < 0 ? source.length : paragraphEnd;
    lower = Math.max(lower, start - Math.floor(maxChars / 2));
    upper = Math.min(upper, end + Math.floor(maxChars / 2));
    return source.slice(lower, upper).trim();
}

function repositoryClassificationQuote(sourceText, start, end) {
    const source = String(sourceText || '');
    const before = source.slice(Math.max(0, start - 600), start);
    const after = source.slice(end, Math.min(source.length, end + 600));
    const previousBoundaries = [before.lastIndexOf('. '), before.lastIndexOf('.\n'), before.lastIndexOf('。'),
        before.lastIndexOf('！'), before.lastIndexOf('？'), before.lastIndexOf(';'),
        before.lastIndexOf('；'), before.lastIndexOf('\n\n')];
    // Unpunctuated standalone section/appendix headings (e.g. "Data Availability\n", "Appendix A Implementation Details\n")
    // separate preceding headings from the actual release sentence so heading words never leak into subject/facet matching.
    // Deliberately excludes bare "Abstract" because footnoteBoundary handles document-top Abstract with verified author lines.
    const beforeSectionHeadingRe = /(?:^|\n)[ \t]*(?:(?!(?:19|20)\d{2}\b)\d{1,2}(?:\.\d+)*\.?[ \t]+[A-Z][^\n.:;!?]{1,90}|(?:I|II|III|IV|V|VI|VII|VIII|IX|X)\.?[ \t]+(?:Abstract|Introduction|Related\s+Work|Background|Method(?:ology|s)?|Approach|Experiments?|Evaluation|Results?|Discussion|Conclusion(?:s)?|Limitations?|Ethics(?:\s+Statement)?|Data\s+Availability|Code\s+Availability|Availability|Appendix|References|ABSTRACT|INTRODUCTION|RELATED\s+WORK|BACKGROUND|METHOD(?:OLOGY|S)?|APPROACH|EXPERIMENTS?|EVALUATION|RESULTS?|DISCUSSION|CONCLUSION(?:S)?|LIMITATIONS?|APPENDIX|REFERENCES)\b[^\n.:;!?]{0,60}|(?:Appendix|APPENDIX)[ \t]+[A-Z0-9]+(?:\.\d+)*\.?(?:[ \t]+[^\n.:;!?]{1,90})?|[A-Z]\.\d+(?:\.\d+)*\.?[ \t]+[A-Z][^\n.:;!?]{1,90}|(?:NeurIPS\s+Paper\s+Checklist|Paper\s+Checklist|Answer\s*[:：]\s*\[[^\]]+\]|Introduction|INTRODUCTION|Related\s+Work|RELATED\s+WORK|Background|BACKGROUND|Method(?:ology|s)?|METHOD(?:OLOGY|S)?|Experiments?|EXPERIMENTS?|Evaluation|EVALUATION|Results?|RESULTS?|Discussion|DISCUSSION|Conclusion(?:s)?|CONCLUSION(?:S)?|Acknowledgment(?:s)?|ACKNOWLEDGMENT(?:S)?|Acknowledgements?|ACKNOWLEDGEMENTS?|Limitations?|LIMITATIONS?|Ethics(?:\s+Statement)?|ETHICS(?:\s+STATEMENT)?|Broader\s+Impact|BROADER\s+IMPACT|Impact\s+Statement|IMPACT\s+STATEMENT|Reproducibility(?:\s+Statement)?|REPRODUCIBILITY(?:\s+STATEMENT)?|(?:Code|Data|Dataset|Model|Artifact|Resource|Software)(?:\s+(?:and|&|\/)\s+(?:Code|Data|Dataset|Model|Artifact|Resource|Software))*\s+Availability(?:\s+Statement)?|Availability(?:\s+Statement)?|Implementation\s+Details|Experimental\s+Setup|References|REFERENCES|Appendix|APPENDIX))[ \t]*\r?\n(?=[ \t]*(?![a-z])\S)/g;
    for (const hm of before.matchAll(beforeSectionHeadingRe)) {
        previousBoundaries.push(hm.index + hm[0].length - 1);
    }
    // HTML 脚注可形成“句号+引用号、换行脚注号、资源声明”。只隔开明确的
    // 独立声明，不删除来源字节，也不把前文引述的声明改认成本篇作者资源。
    const footnoteBoundary = /\.\d{1,3}[ \t]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*(?=(?:source\s+code|code|(?:audio\s+)?demos?)\b[^\n]*\b(?:is|are)\s+(?:publicly\s+)?available\s+at\b)/giu;
    for (const match of before.matchAll(footnoteBoundary)) {
        const absoluteBoundary = start - before.length + match.index;
        const paragraphStart = source.lastIndexOf('\n\n', absoluteBoundary);
        const abstractCandidate = source.lastIndexOf('\nAbstract\n', absoluteBoundary);
        const metadataLines = abstractCandidate < 0 ? [] : source.slice(0, abstractCandidate).trim().split(/\r?\n/);
        // 只识别文档开头的标题与逐行作者姓名；任意正文中的 Abstract 不授权截断。
        const authorLines = metadataLines.slice(1).map(line => line.split(/\\sthanks|Corresponding author/i)[0].trim());
        const hasAuthorMetadata = metadataLines.length >= 2 && metadataLines.length <= 20
            && authorLines.every(line => /^[A-Z][A-Za-z.'’–-]*(?:\s+[A-Z][A-Za-z.'’–-]*){1,5}$/.test(line));
        const preAbstract = abstractCandidate < 0 ? '' : source.slice(0, abstractCandidate);
        const abstractStart = hasAuthorMetadata && !RESOURCE_NOT_RELEASED.test(preAbstract)
            && !THIRD_PARTY_RESOURCE.test(metadataLines[0] || '')
            && !/\b(?:quotes?|quoted|states|stated|says?|said|writes?|wrote|reported|according\s+to|following|as\s+follows|authors?|et\s+al|documentation|announcement|this\s+sentence|excerpt|mentioned|noted|claimed|describes?|provides?|contains)\b|引用|以下声明|其他作者|另一篇工作/i.test(metadataLines[0] || '')
            ? abstractCandidate : -1;
        const introductionStart = Math.max(paragraphStart < 0 ? 0 : paragraphStart + 2,
            abstractStart < 0 ? 0 : abstractStart + '\nAbstract\n'.length);
        const introduction = source.slice(introductionStart, absoluteBoundary);
        const sentenceStart = Math.max(-1, ...previousBoundaries.filter(index => index < match.index)) + 1;
        const conclusionStart = Math.max(start - before.length + sentenceStart, introductionStart);
        const conclusion = source.slice(conclusionStart, absoluteBoundary).trim();
        // 额外句界只适用于紧邻的结果/分析结论。未知前文仍保持原分类窗口，
        // 而不是按一张不完整的引述动词表猜测归属。
        if (RESOURCE_NOT_RELEASED.test(introduction)
            || /\b(?:quotes?|quoted|states|stated|says?|said|writes?|wrote|reported|according\s+to|following|as\s+follows|authors?|et\s+al|documentation|announcement|this\s+sentence)\b|(?:引用|以下声明|其他作者|另一篇工作)/i.test(introduction)) {
            return source.slice(introductionStart, end).trim();
        }
        if (!/^(?:(?:these|our|the|further)\s+)?(?:experimental\s+)?(?:results?|analysis|evaluations?|experiments?)\b[^.!?]*\b(?:shows?|demonstrates?|indicates?|suggests?|confirms?|reveals?)\b/i.test(conclusion)) continue;
        previousBoundaries.push(match.index + match[0].length - 1);
    }
    // Mid-sentence LaTeXML footnote splice: `<word>NN\n N\n The source code is available at ...`
    // (e.g. `au11\n 1\n The source code is available at ...`, `interpretable11\n 1\n Code is available at ...`,
    // `Crossfeed22\n 2\n Our code is publicly available at ...`, `AutoSQA-1k22\n 2\n The dataset can be found at ...`).
    const midSentenceLatexMlFootnoteBoundary = /[A-Za-z.)](\d{1,2})\1[ \t]*\r?\n[ \t]*\1[ \t]*\r?\n[ \t]*(?=(?:(?:The|Our)\s+(?:[Ss]ource[- ]code|[Cc]odes?|[Cc]odebase|[Ii]mplementation|[Mm]odels?(?:\s+weights?)?|[Ww]eights?|[Cc]heckpoints?|[Dd]ata|[Dd]atasets?|[Bb]enchmarks?|(?:[Aa]udio\s+)?[Dd]emos?|[Pp]roject\s+page|[Aa]rtifacts?|[Rr]eproduction)|(?:Source[- ]code|Codes?|Codebase|Implementation|Models?(?:\s+weights?)?|Weights?|Checkpoints?|Data|Datasets?|Benchmarks?|(?:Audio\s+)?Demos?|Project\s+page|Artifacts?|Reproduction))\b[^\n]*\b(?:(?:is|are)\s+(?:publicly\s+|openly\s+)?(?:available|released|hosted|provided)|can\s+be\s+(?:publicly\s+|openly\s+)?(?:found|accessed|downloaded))\s+(?:at|on)\b|We\s+(?:have\s+)?(?:(?:also|publicly|openly|freely)\s+)?(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?)\b)/gu;
    for (const match of before.matchAll(midSentenceLatexMlFootnoteBoundary)) {
        const absoluteBoundary = start - before.length + match.index;
        const paragraphStart = source.lastIndexOf('\n\n', absoluteBoundary);
        const fullParaStart = paragraphStart < 0 ? 0 : paragraphStart + 2;
        const fullParaText = source.slice(fullParaStart, absoluteBoundary);
        const prevLineBreak = source.lastIndexOf('\n', Math.max(0, absoluteBoundary - 1));
        const localIntroText = source.slice(Math.max(fullParaStart, prevLineBreak + 1, absoluteBoundary - 260), absoluteBoundary);
        const paraSentences = fullParaText.split(/(?<=[.!?。])\s+|\r?\n+/);
        const hasParaResourceRetraction = paraSentences.some(sent => {
            const s = sent.trim();
            if (!s) return false;
            const mentionsOwnResource = /\b(?:our|the|this)\s+(?:source[- ]code|codes?|codebase|implementation|models?|weights?|checkpoints?|datasets?|benchmarks?|repositor(?:y|ies)|repo|resources?|artifacts?|demos?)\b|\b(?:we|authors?)\b[^.!?\n]{0,60}\b(?:release[ds]?|open[- ]source(?:d)?|publish(?:ed)?)\b/i.test(s);
            return mentionsOwnResource && (RESOURCE_NOT_RELEASED.test(s) || hasExplicitResourceRetractionPredicate(s));
        });
        const hasParaQuoteAttribution = /\b(?:quotes?|quoted|quotation|following\s+(?:statement|declaration|excerpt|abstract|announcement|resource)|(?:states?|stated|says?|said|writes?|wrote|noted|mentioned|reported)\s+the\s+following|(?:quotes?|quoted|states?|stated|says?|said|writes?|wrote|describes?)\s+[^.\n]{0,40}\bas\s+follows\b|(?:other|previous|prior|baseline)\s+authors?|documentation\s+contains|contains\s+this\s+sentence|this\s+(?:resource\s+)?(?:statement|declaration|paragraph|excerpt)|provides?\s+the\s+following|provided\s+this\s+paragraph|wrote\s+that|claimed\s+this)\b|(?:引用|以下声明|其他作者|另一篇工作)/i.test(fullParaText);
        const localMentionsResource = RESOURCE_FACET_SPECS.some(([, re]) => re.test(localIntroText))
            || /\b(?:release[ds]?|open[- ]source(?:d)?|public(?:ly)?|available|weights?|checkpoints?)\b/i.test(localIntroText);
        if (hasParaResourceRetraction || hasParaQuoteAttribution
            || (localMentionsResource && (RESOURCE_NOT_RELEASED.test(localIntroText) || hasExplicitResourceRetractionPredicate(localIntroText)))
            || /\b(?:quotes?|quoted|states|stated|says?|said|writes?|wrote|reported|according\s+to|following|as\s+follows|other\s+authors?|et\s+al|documentation|announcement|this\s+sentence|excerpt|mentioned|noted|claimed|describes?|contains|provides?\s+(?:this\s+example|resources|another\s+author|other\s+authors?))\b|(?:引用|以下声明|其他作者|另一篇工作)/i.test(localIntroText)) {
            continue;
        }
        previousBoundaries.push(match.index + match[0].length - 1);
    }
    const afterSectionOrCaptionBreak = /(?:\n(?:(?!(?:19|20)\d{2}\b)\d{1,2}(?:\.\d+)*\.?\s+[A-Z]|(?:I|II|III|IV|V|VI|VII|VIII|IX|X)\.?[ \t]+(?:Introduction|Related\s+Work|Background|Method(?:ology|s)?|Approach|Experiments?|Evaluation|Results?|Discussion|Conclusion(?:s)?|References|Appendix|INTRODUCTION|RELATED\s+WORK|BACKGROUND|METHOD(?:OLOGY|S)?|EXPERIMENTS?|EVALUATION|RESULTS?|DISCUSSION|CONCLUSION(?:S)?|REFERENCES|APPENDIX)\b|[A-Z]\.\d+\s+[A-Z]|(?:Abstract|ABSTRACT|Introduction|INTRODUCTION|Related\s+Work|RELATED\s+WORK|Background|BACKGROUND|Method(?:ology|s)?|METHOD(?:OLOGY|S)?|Experiments?|EXPERIMENTS?|Evaluation|EVALUATION|Results?|RESULTS?|Conclusion(?:s)?|CONCLUSION(?:S)?|References|REFERENCES|Appendix|APPENDIX|Index\s+Terms|INDEX\s+TERMS|Keywords|KEYWORDS)\b|(?:Figure|Fig\.?|Table|Tab\.?|FIGURE|TABLE)\s+\d+\s*[:.]|\d{1,3}\n(?:Figure|Fig\.?|Table|Tab\.?|\d{1,2}\s+[A-Z]|Introduction|Abstract))|\s+(?:Index\s+Terms|INDEX\s+TERMS|Keywords|KEYWORDS)\s*[—–:-])/.exec(after);
    const nextBoundaries = [after.indexOf('. '), after.indexOf('.\n'), after.indexOf('。'), after.indexOf('！'),
        after.indexOf('？'), after.indexOf(';'), after.indexOf('；'), after.indexOf('\n\n'),
        afterSectionOrCaptionBreak ? afterSectionOrCaptionBreak.index : -1]
        .filter(index => index >= 0);
    const lower = start - before.length + Math.max(-1, ...previousBoundaries) + 1;
    const upper = end + (nextBoundaries.length ? Math.min(...nextBoundaries) : after.length);
    const sentence = source.slice(lower, upper);
    const relativeStart = start - lower;
    const relativeEnd = end - lower;
    // and 只有带新主语或连接两个不同链接子句时才切分；Data and code 这类同一声明仍作为一组。
    const urlLikeRe = /(?:https?:|github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)/i;
    const purePrepBeforeUrl2Re = /^(?:(?:at|on|in|via|from)(?:\s+(?:GitHub|GitLab|Hugging\s*Face|ModelScope))?(?:\s+at)?(?:\s+(?:(\d{1,2})\1\s+\1|\d{1,2}))?|(?:(\d{1,2})\2\s+\2))$/i;
    const boundary = /[,;；]|\b(?:but|while|whereas|however|although|though|yet|and)\b|(?:但是|然而|但|而)/giu;
    let clauseStart = 0;
    let leadStart = 0;
    let clauseEnd = sentence.length;
    let lastAndSplitBeforeTarget = null;
    let stoppedAtCoordAfterTarget = false;
    const namedClauseRe = /^\s*(?:(?:and|but)\s+)?(?!(?:GitHub|GitLab|Hugging\s*Face|ModelScope)\b)[A-Z][A-Za-z0-9._-]*(?:['’]s)?(?:\s+[A-Za-z0-9._-]+(?:['’]s)?){0,2}(?:\s*\([^()\n]{1,24}\))?\s+(?:is|are|was|were|can|has|have|provides?|releases?|hosts?|offers?|open[- ]sources?)\b/;
    const hasLeftPredicate = seg => RESOURCE_AFFIRMATIVE.test(seg) || /\b(?:is|are|was|were)\b/i.test(seg);
    const hasClauseVerbRe = /\b(?:is|are|was|were|has|have|had|can|could|will|would|may|might|should|release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?|make[sd]?|made|hosts?|offers?|train(?:s|ed)?|evaluat(?:e[ds]?)|us(?:e[ds]?)|propos(?:e[ds]?)|present(?:s|ed)?|introduc(?:e[ds]?)|show[ns]?|achiev(?:e[ds]?)|outperform(?:s|ed)?|build[s]?|built|develop(?:s|ed)?|collect(?:s|ed)?|curat(?:e[ds]?)|design(?:s|ed)?|conduct(?:s|ed)?|perform(?:s|ed)?|adopt(?:s|ed)?|employ(?:s|ed)?|leverag(?:e[ds]?)|compar(?:e[ds]?)|obtain(?:s|ed)?|download(?:s|ed)?|follow(?:s|ed)?|fine-?tun(?:e[ds]?)|adapt(?:s|ed)?)\b/i;
    const hasRightFinitePredRe = /\b(?:is|are|was|were|has|have|can|will|release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]sources|make[sd]?|made|hosts?|offers?)\b|\b(?:we|authors?)\s+(?:(?:also|publicly|openly|freely|hereby)\s+){0,2}open[- ]source(?:d)?\b/i;
    const introLeadPhraseRe = /^\s*(?:in|to|for|with|upon|after|before|following|using|through|by|as|since|because|although|while|whereas|given|motivated|inspired|building|unlike|compared\s+(?:to|with)|contrast(?:ing)?\s+with|despite|instead\s+of|beyond|besides|furthermore|moreover|additionally|specifically|finally|notably|importantly)\b/i;
    const postUrlCitation = new RegExp(`^\\/?\\s*\\)?,?(?:\\s+[Uu]nder\\s+[A-Za-z0-9._\\s-]{1,36})?\\s*,?\\s*(?:\\(${VENUE_YEAR_EXCLUSION_LA}[A-Z][A-Za-z-]+\\s*(?:[Ee]t\\s+[Aa]l\\.?|&|[Aa]nd)?[^()\\n]{0,20}\\b(?:19|20)\\d{2}[a-z]?\\)|\\[${NUMERIC_CITATION_LIST_PAT}\\]|\\[${VENUE_YEAR_EXCLUSION_LA}[A-Z][A-Za-z-]+\\s*(?:[Ee]t\\s+[Aa]l\\.?|&|[Aa]nd)?[^\\]\\n]{0,28}\\b(?:19|20)\\d{2}[a-z]?\\])`).exec(sentence.slice(relativeEnd));
    const postUrlCitationEnd = postUrlCitation ? relativeEnd + postUrlCitation[0].length : relativeEnd;
    for (const match of sentence.matchAll(boundary)) {
        if (/^and$/i.test(match[0])) {
            const afterAnd = sentence.slice(match.index + match[0].length);
            const leftBeforeAnd = sentence.slice(clauseStart, match.index);
            const leftFromLead = sentence.slice(leadStart, match.index);
            const isPostCommaConj = lastAndSplitBeforeTarget !== null && !leftBeforeAnd.trim();
            const urlCheckLeft = isPostCommaConj ? leftFromLead : leftBeforeAnd;
            const hasPriorUrl = urlLikeRe.test(urlCheckLeft);
            const nextUrlMatch = urlLikeRe.exec(afterAnd);
            const rightBeforeUrl = nextUrlMatch ? afterAnd.slice(0, nextUrlMatch.index).trim() : '';
            const startsWithPronounSubject = /^\s+(?:our|we|the|their|its)\b/i.test(afterAnd);
            const hasNewSubject = startsWithPronounSubject && (
                hasPriorUrl
                || (hasClauseVerbRe.test(leftFromLead) && hasRightFinitePredRe.test(rightBeforeUrl || afterAnd))
            );
            const separatesIndependentUrlClause = hasPriorUrl
                && Boolean(nextUrlMatch)
                && Boolean(rightBeforeUrl)
                && !purePrepBeforeUrl2Re.test(rightBeforeUrl);
            const startsNamedClause = hasLeftPredicate(leftFromLead) && namedClauseRe.test(afterAnd);
            if (!hasNewSubject && !separatesIndependentUrlClause && !startsNamedClause) continue;
            if (match.index + match[0].length <= relativeStart && hasPriorUrl) {
                lastAndSplitBeforeTarget = match.index;
            }
        }
        // URL 前的逗号可能只是“code, dataset, and weights”或“at URL1, URL2, and URL3”枚举，不能丢掉前面的资源。
        // 前面已有另一链接且逗号后带有独立新主语（而非空/纯 and/纯介词），或后面明确开始独立主语时，才把它当作声明边界。
        if (match[0] === ',' && match.index < relativeStart) {
            const afterComma = sentence.slice(match.index + 1);
            const leftBeforeComma = sentence.slice(leadStart, match.index);
            const hasPriorUrl = urlLikeRe.test(leftBeforeComma);
            if (hasPriorUrl) {
                const nextUrlMatch = urlLikeRe.exec(afterComma);
                const rightBeforeUrl = nextUrlMatch ? afterComma.slice(0, nextUrlMatch.index).trim() : '';
                const rightWithoutAnd = rightBeforeUrl.replace(/^and\b\s*/i, '').trim();
                const isBareUrlListItem = Boolean(nextUrlMatch)
                    && (!rightWithoutAnd || purePrepBeforeUrl2Re.test(rightWithoutAnd));
                if (isBareUrlListItem) continue;
            } else {
                const nextUrlMatch = urlLikeRe.exec(afterComma);
                const rightBeforeUrl = nextUrlMatch ? afterComma.slice(0, nextUrlMatch.index).trim() : '';
                const startsWeClause = /^\s*(?:(?:and|but)\s+)?we\b/i.test(afterComma)
                    && hasRightFinitePredRe.test(rightBeforeUrl || afterComma);
                const startsIndependentNewSubj = /^\s*(?:(?:and|but)\s+)?(?:our|the|their|its)\b/i.test(afterComma)
                    && (hasClauseVerbRe.test(leftBeforeComma) || (clauseStart === leadStart && introLeadPhraseRe.test(leftBeforeComma)))
                    && hasRightFinitePredRe.test(rightBeforeUrl || afterComma);
                if (!startsWeClause && !startsIndependentNewSubj
                    && !(hasLeftPredicate(leftBeforeComma) && namedClauseRe.test(afterComma))) {
                    continue;
                }
            }
        }
        if (match.index + match[0].length <= relativeStart) {
            if (match[0] === ',' && urlLikeRe.test(sentence.slice(leadStart, match.index))) {
                lastAndSplitBeforeTarget = match.index;
            } else if (match[0] === ',' && clauseStart === leadStart && introLeadPhraseRe.test(sentence.slice(leadStart, match.index))) {
                leadStart = match.index + match[0].length;
                lastAndSplitBeforeTarget = null;
            } else if (!/^and$/i.test(match[0]) && match[0] !== ',') {
                leadStart = match.index + match[0].length;
                lastAndSplitBeforeTarget = null;
            }
            clauseStart = match.index + match[0].length;
        } else if (match.index >= relativeEnd) {
            if (match.index < postUrlCitationEnd) continue;
            stoppedAtCoordAfterTarget = /^and$/i.test(match[0]) || match[0] === ',';
            clauseEnd = match.index;
            break;
        }
    }
    const splitClause = sentence.slice(clauseStart, clauseEnd).trim();
    const splitClauseHasFiniteVerb = /\b(?:is|are|was|were|has|have|can|we\s+(?:(?:also|publicly|openly|freely|hereby)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?))\b/i.test(splitClause);
    if (lastAndSplitBeforeTarget !== null && (!RESOURCE_AFFIRMATIVE.test(splitClause) || !splitClauseHasFiniteVerb)) {
        const targetUrl = sentence.slice(relativeStart, relativeEnd);
        const leadPart = sentence.slice(leadStart, lastAndSplitBeforeTarget).replace(/,\s*$/, '').trim();
        const relInSplit = relativeStart - clauseStart;
        const url2Normalized = relInSplit >= 0 && relInSplit + targetUrl.length <= sentence.length - clauseStart
            ? (sentence.slice(clauseStart, relativeStart) + '[RESOURCE_URL]' + sentence.slice(relativeEnd, clauseEnd)).trim()
            : splitClause.split(targetUrl).join('[RESOURCE_URL]');
        if (isValidFirstPartyLeadClause(leadPart) && isCleanElidedLocativeClause(url2Normalized)) {
            return sentence.slice(leadStart, clauseEnd).trim();
        }
        // Elided URL2 clause without its own finite verb that falsely trips RESOURCE_AFFIRMATIVE via adjectival
        // "released"/"public" (e.g. "They release ... and the publicly released model at URL2") must keep the
        // non-first-party lead context so third-party attribution is preserved.
        if (!isValidFirstPartyLeadClause(leadPart) && !splitClauseHasFiniteVerb && RESOURCE_AFFIRMATIVE.test(splitClause)) {
            return sentence.slice(leadStart, clauseEnd).trim();
        }
    }
    if (stoppedAtCoordAfterTarget && !splitClauseHasFiniteVerb && !RESOURCE_AFFIRMATIVE.test(splitClause)) {
        const restAfterClause = sentence.slice(clauseEnd);
        const fullUrlScanRe = /(?:https?:\/\/[^\s<>"'\]})>,;]+|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/[^\s<>"'\]})>,;]+)/gi;
        let lastAfterUrlEnd = -1;
        for (const um of restAfterClause.matchAll(fullUrlScanRe)) {
            lastAfterUrlEnd = um.index + um[0].length;
        }
        if (lastAfterUrlEnd >= 0) {
            const trailingPred = restAfterClause.slice(lastAfterUrlEnd);
            const fullCoordinated = sentence.slice(clauseStart).trim();
            if (SHARED_TRAILING_PLURAL_AFFIRMATIVE_RE.test(trailingPred)
                && !hasNotReleasedContext(fullCoordinated)
                && !THIRD_PARTY_RESOURCE.test(fullCoordinated)
                && !hasExplicitResourceRetractionPredicate(trailingPred)) {
                return fullCoordinated;
            }
        }
    }
    return splitClause;
}

// 仅恢复同一作者软件声明内被脚注分开的仓库及明确开源句。
function presentedLibraryRepositoryQuote(source, token, start) {
    const url = normalizePaperSourceRepositoryToken(token);
    if (!url || /\r?\n/.test(token)) return '';
    const parsed = new URL(url);
    if (parsed.hostname !== 'github.com' || parsed.pathname.split('/').filter(Boolean).length !== 2) return '';
    const name = parsed.pathname.split('/').filter(Boolean)[1];
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) return '';
    const lower = source.lastIndexOf('We present ', start);
    if (lower < 0 || (lower > 0 && source[lower - 1] !== '\n')) return '';
    const prefix = source.slice(lower, start);
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`^We present ${escapedName}(?:\\d{1,3})?\\s*(?:\\d{1,3}\\s*)?$`).test(prefix)
        || /\n\s*\n/.test(prefix)) return '';
    const endOfLine = source.indexOf('\n', start + token.length);
    const quote = source.slice(lower, endOfLine < 0 ? source.length : endOfLine);
    const after = quote.slice(prefix.length + token.length);
    if (!/^:\s*given\b/i.test(after) || quote.length > 1600
        || RESOURCE_NOT_RELEASED.test(quote) || THIRD_PARTY_RESOURCE.test(quote)
        || (quote.match(/https?:\/\//gi) || []).length !== 1
        || /\b(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\b/gi.test(after)
        || !/^:\s*given a score–performance alignment, it places independently generated components onto this shared axis and merges them into a single, self-contained visualization\.\s+(?:Each is handled as an independent layer that can be added, combined, or removed, making such composites straightforward to build and adapt\.\s+)?The library is open-source\b/.test(after)) return '';
    return quote;
}

// 作者直接说明提供代码、给出自己的仓库时，保留跨脚注的完整声明。
// 用途里的 dataset collection 不等于作者同时开放数据集。
function authorProvidedCodeRepositoryQuote(source, token, start) {
    const url = normalizePaperSourceRepositoryToken(token);
    if (!url || /\r?\n/.test(token)) return '';
    const parsed = new URL(url);
    if (parsed.hostname !== 'github.com' || parsed.pathname.split('/').filter(Boolean).length !== 2) return '';
    const prefix = source.slice(0, start);
    const introductions = [
        ...prefix.matchAll(/(?:^|\n)(We provide (?:the|our) (?:source )?codes? for )/g),
        ...prefix.matchAll(/(?:^|[.!?]\s+|\n)(Public release of our evaluation code\.\d{1,3}[ \t\u00a0]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*Code and results:[ \t]*)/g),
        ...prefix.matchAll(/(?:^|[.!?]\s+|\n)(We share our (?:source )?code(?: and invite others to [A-Za-z][A-Za-z -]{0,80})?\.\d{1,3}[ \t\u00a0]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*)/g)
    ].sort((left, right) => left.index - right.index);
    const last = introductions.at(-1);
    if (!last) return '';
    const lower = last.index + last[0].length - last[1].length;
    const standaloneAuthorCodeRelease = /^(?:Public release of our evaluation code\.|We share our (?:source )?code\b)/.test(last[1]);
    const beforeUrl = source.slice(lower, start);
    const end = start + token.length;
    const after = source.slice(end);
    if (beforeUrl.length > 1600 || /\n\s*\n/.test(beforeUrl)
        || (standaloneAuthorCodeRelease ? beforeUrl !== last[1]
            : !/on our GitHub[ \t\u00a0]*(?:\d{1,3}[ \t\u00a0]*\r?\n[ \t]*\d{1,3}[ \t]*\r?\n[ \t]*)?$/.test(beforeUrl))
        || !/^(?:\.)?(?:[ \t]*\r?\n|[ \t]*$)/.test(after)) return '';
    const context = source.slice(0, end);
    // 一篇论文早先定义技术术语，并不是在引用当前代码声明；显式引述仍核整段来源。
    const terminologyContext = standaloneAuthorCodeRelease
        ? source.slice(Math.max(0, lower - 240), end) : context;
    const paragraphEnd = source.indexOf('\n\n', end);
    const nextParagraphStart = paragraphEnd < 0 ? -1
        : paragraphEnd + source.slice(paragraphEnd).match(/^\s*/)[0].length;
    const nextParagraphEnd = nextParagraphStart < 0 ? -1 : source.indexOf('\n\n', nextParagraphStart);
    const followingEnd = standaloneAuthorCodeRelease && nextParagraphStart >= 0
        ? (nextParagraphEnd < 0 ? source.length : nextParagraphEnd)
        : (paragraphEnd < 0 ? source.length : paragraphEnd);
    const following = source.slice(end + (after.startsWith('.') ? 1 : 0), followingEnd);
    // 代码发布声明同时核对紧邻后段的撤销，方法效果的否定不属于资源状态。
    const retractsCode = following.split(/[.!?]\s+/).some(rawSentence => {
        const sentence = rawSentence.replace(/\s+/g, ' ').trim();
        const ownCode = /^(?:our|this|the)\s+(?:source\s+)?(?:codes?|repository|repo)\b/i.test(sentence.trim())
            || /^We\b[^.]{0,120}\b(?:our|this|the)\s+(?:source\s+)?(?:codes?|repository|repo)\b/i.test(sentence.trim());
        const releaseStatus = /\b(?:release[ds]?|publish(?:ed)?|provide[ds]?|share[ds]?|available|public(?:ly)?|private|unreleased)\b|open[- ]source/i.test(sentence);
        const unclearOwnState = /^(?:our|this|the)\s+(?:source\s+)?(?:codes?|repository|repo)\s+(?:is|are|remains?|has|have|will|would|cannot|can't)\b/i.test(sentence.trim())
            && !RESOURCE_AFFIRMATIVE.test(sentence);
        const externalOwnership = standaloneAuthorCodeRelease
            && EXTERNAL_OWNERSHIP_RE.test(sentence);
        return ownCode && (externalOwnership || unclearOwnState || (releaseStatus && (RESOURCE_NOT_RELEASED.test(sentence)
            || /\b(?:cannot|can't|unable\s+to|private|unreleased)\b/i.test(sentence))));
    });
    if (retractsCode || (standaloneAuthorCodeRelease
        && /\b(?:cited|quoted)\s+(?:article|abstract|paper|work)\b/i.test(context))
        || /:\s*$/.test(source.slice(0, lower))
        || RESOURCE_NOT_RELEASED.test(beforeUrl)
        || /\b(?:our|the authors[’']?)\s+(?:codes?|resources?|repository|repo)\b[^.\n]{0,120}\b(?:not|never|will|would|plan|intend)\b/i.test(context)
        || /\b(?:quotes?|quoted|quotation|according\s+to|documentation|website|announcement)\b|\b(?:states?|stated|says?|said|writes?|wrote|reported|mentioned|noted|claimed)\b[^.\n]{0,120}(?:following|statement|declaration|excerpt|:)|引用|第三方|术语/i.test(context)
        || /\b(?:definition|terminology)\b/i.test(terminologyContext)
        || /^\s*['>]|^ {4}|<\/?(?:blockquote|pre|code)\b|<!--|-->/im.test(context)
        || (prefix.match(/\"|“|”/g) || []).length % 2 === 1
        || (prefix.match(/```|~~~/g) || []).length % 2 === 1
        || /\b(?:provides?|provided|offers?|contains?|describes?)\b[^.\n]{0,120}\b(?:examples?|statements?|declarations?|excerpts?|resources?|codes?|repositories|another\s+author|other\s+authors?)\b/i.test(prefix.slice(0, lower))
        || THIRD_PARTY_RESOURCE.test(beforeUrl)
        || /\b(?:external|another|other)\b|\b(?:from|by)\s+\S+/i.test(beforeUrl)
        || /https?:\/\//i.test(beforeUrl)) return '';
    const purpose = beforeUrl.slice(last[1].length).replace(/on our GitHub[\s\S]*$/, '');
    if (!standaloneAuthorCodeRelease && !/^[a-z0-9 ,\u2013\u2014\-]+$/.test(purpose.trim())) return '';
    return source.slice(lower, end + (after.startsWith('.') ? 1 : 0));
}

function isUrlContinuationAt(source, idx) {
    const ch = source[idx];
    if (!ch) return false;
    if (/[A-Za-z0-9_~%+-]/.test(ch)) return true;
    if (ch === '.') return Boolean(source[idx + 1] && /[A-Za-z0-9_~%+-]/.test(source[idx + 1]));
    if (ch === '/') {
        const next = source[idx + 1];
        return Boolean(next && (/[A-Za-z0-9_~%+-]/.test(next)
            || (next === '.' && source[idx + 2] && /[A-Za-z0-9._~%+-]/.test(source[idx + 2]))));
    }
    return false;
}

function findTokenWithUrlBoundary(source, token, searchFrom = 0) {
    if (!source || !token) return -1;
    const isUrlLeadContChar = ch => Boolean(ch && /[A-Za-z0-9._~%+-/]/.test(ch));
    let pos = searchFrom;
    while (pos < source.length) {
        const idx = source.indexOf(token, pos);
        if (idx < 0) break;
        const beforeCh = idx > 0 ? source[idx - 1] : '';
        const afterBlocked = isUrlContinuationAt(source, idx + token.length);
        const beforeBlocked = !/^https?:\/\//i.test(token) && isUrlLeadContChar(beforeCh);
        if (!afterBlocked && !beforeBlocked) return idx;
        pos = idx + 1;
    }
    return -1;
}

function replaceBoundedTokenInQuote(quote, token, replacement) {
    if (!quote || !token) return String(quote || '');
    const idx = findTokenWithUrlBoundary(quote, token);
    if (idx < 0) return quote;
    return quote.slice(0, idx) + replacement + quote.slice(idx + token.length);
}

// A PDF abstract can attach numbered notes directly to the two nouns, then
// wrap each of the author's repository URLs after a slash. Bind the declared
// resource to its own number and preserve the entire literal release block.
function numberedCodeDatasetReleaseCandidates(sourceText) {
    const source = String(sourceText || '');
    const opening = source.slice(0, 6000);
    const release = /(?:^|[.!?][ \t\r\n]+)(The[ \t\r\n]+code([1-9]\d{0,2})[ \t]+and[ \t]+dataset([1-9]\d{0,2})[ \t]+are publicly available under[ \t\r\n]+the MIT license\.)\r?\n/gu;
    const matches = [...opening.matchAll(release)];
    if (matches.length !== 1) return [];
    const [claim] = matches;
    const [, declaration, codeNumber, datasetNumber] = claim;
    const start = claim.index + claim[0].indexOf(declaration);
    if (codeNumber === datasetNumber || hasUnclosedFenceBefore(source, start)) return [];
    const preceding = source.slice(Math.max(0, start - 360), start);
    if (preceding.lastIndexOf('<!--') > preceding.lastIndexOf('-->') || /^\s*>/m.test(preceding)
        || /\b(?:quoted|quotation|other authors|third[- ]party|prior work)\b/i.test(preceding)) return [];
    const notes = /^([1-9]\d{0,2})[ \t]*(https:\/\/github\.com\/[A-Za-z0-9._-]+\/\r?\n[ \t]*[A-Za-z0-9._-]+)\r?\n([1-9]\d{0,2})[ \t]*(https:\/\/huggingface\.co\/datasets\/[A-Za-z0-9._-]+\/\r?\n[ \t]*[A-Za-z0-9._-]+)(?=\r?\n|$)/u
        .exec(opening.slice(claim.index + claim[0].length));
    if (!notes || notes[1] !== codeNumber || notes[3] !== datasetNumber) return [];
    const code = normalizePaperSourceRepositoryToken(notes[2]);
    const dataset = normalizePaperSourceRepositoryToken(notes[4]);
    if (!code || !dataset || new URL(code).pathname !== new URL(dataset).pathname.slice('/datasets'.length)) return [];
    const line = opening.slice(start, claim.index + claim[0].length + notes[0].length);
    return [{type:'code', url:code, sourceToken:notes[2], line},
        {type:'dataset', url:dataset, sourceToken:notes[4], line}];
}

// LaTeXML flattens the publisher's three-column Availability table to one line per cell.
function authorAvailabilityTableMatch(source, token, quoteOnly = false) {
    if (!token || !/^https:\/\//.test(token) || !classifyRepositoryHostFacets(token)) return null;
    const heading = /^Availability[ \t]*\r?\n/gm;
    const matches = [];
    for (const match of source.matchAll(heading)) {
        const start = match.index;
        if (quoteOnly ? start !== 0 : hasBlockingAttributionOrQuoteContext(source, start, start)) continue;
        const tail = source.slice(start + match[0].length, start + 1800);
        const lead = /^All released ([A-Za-z][A-Za-z0-9._-]{1,59}) (weights|models|checkpoints), ([^\n:]{4,350}) are publicly (?:accessible|available)(?: as of [A-Z][a-z]+ \d{1,2}, \d{4})?:\r?\nArtifact\r?\nLicense\r?\nPublic URL and scope\r?\n/.exec(tail);
        if (!lead || hasNotReleasedContext(lead[0]) || THIRD_PARTY_RESOURCE.test(lead[0])) continue;
        const project = lead[1];
        if (!/\binference code\b/i.test(lead[3]) || !/\bdetector weights\b/i.test(lead[3])
            || !/\baudit\b/i.test(lead[3])) continue;
        if (!quoteOnly) {
            const header = source.slice(0, Math.min(start, 2500));
            if (/^References[ \t]*\r?$/m.test(source.slice(0, start))
                || findTokenWithUrlBoundary(header, token) < 0) continue;
            const workName = project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (!new RegExp(`^${workName}[ \\t]*$`, 'm').test(header)
                || !new RegExp(`(?:^|\\n)${workName} is an? [^\\n]{0,260}\\b(?:released|open[- ]sourced)\\b`, 'm').test(header)) continue;
        }
        const rows = /^([^\n\r]{1,100})\r?\n([A-Za-z0-9.+-]{2,30})\r?\n(https:\/\/[^\s(]+)(?:[ \t]+\([^\n\r]{1,240}\))?(?=\r?\n|$)\r?\n?/;
        const entries = [];
        let cursor = lead[0].length;
        for (let index = 0; index < 8; index++) {
            const row = rows.exec(tail.slice(cursor));
            if (!row) break;
            const [, name, license, url] = row;
            if (hasNotReleasedContext(name) || THIRD_PARTY_RESOURCE.test(name) || EXTERNAL_OWNERSHIP_RE.test(name)) break;
            const hostFacet = classifyRepositoryHostFacets(url)?.[0];
            let facet = null;
            if (/^(?:Apache-2\.0|MIT|BSD-[23]-Clause|CC-BY-4\.0)$/i.test(license)) {
                if (hostFacet === 'model' && (name.toLowerCase().startsWith(`${project.toLowerCase()} weights`)
                    || /\b(?:contamination|synthetic[- ]speech) detector\b/i.test(name))) facet = 'model';
                if (hostFacet === 'code' && name.toLowerCase() === `${project.toLowerCase()} inference stack`) facet = 'code';
                if (hostFacet === 'dataset' && /\b(?:audit|dataset)\b/i.test(name)) facet = 'dataset';
            }
            entries.push({ url, facet });
            cursor += row[0].length;
        }
        const tokenRows = entries.filter(entry => entry.url === token);
        if (tokenRows.length !== 1 || !tokenRows[0].facet
            || !['model', 'code', 'dataset'].every(facet => entries.some(entry => entry.facet === facet))) continue;
        const end = start + match[0].length + cursor;
        if (!quoteOnly && (hasFollowingResourceRetraction(source, end, [tokenRows[0].facet])
            || /^(?:\s*\n)?(?:The (?:above|listed) (?:links|resources)|These (?:links|resources|repositories))[^\n]{0,180}\b(?:third[- ]party|unreleased|unavailable|not (?:ours|public|released))\b/im.test(source.slice(end, end + 350)))) continue;
        matches.push({ quote: source.slice(start, end).trimEnd(), facets: [tokenRows[0].facet] });
    }
    return matches.length === 1 ? matches[0] : null;
}

// 成对同组织 Hugging Face 模型发布句（如 "The model weights ... are publicly released.\n Offline Model: <hf1>\n Streaming Model: <hf2>"
// 或 "Both released models ... We name models as the Hugging Face repositories do.11\n 1\n <hf1> and <hf2>"）。
// 仅保留包含完整发布句与两条同组织模型链接的连续原文子串，不从共同组织名或文件列表推断归属。
function pairedModelReleaseMatch(source, token, pos) {
    if (!token || /\r?\n/.test(token)) return null;
    const url = normalizePaperSourceRepositoryToken(token);
    if (!url || !/^https:\/\/huggingface\.co\/[^/]+\/[^/]+$/.test(url)
        || !classifyRepositoryHostFacets(url)?.includes('model')) return null;
    if (/^References[ \t]*\r?$/m.test(source.slice(0, pos))) return null;
    const end = advanceEndPastUrlSuffix(source, pos + token.length);
    if (hasBlockingAttributionOrQuoteContext(source, pos, end)) return null;
    const start = Math.max(0, pos - 2400);
    const window = source.slice(start, pos + token.length + 400);
    const links = /https:\/\/huggingface\.co\/([\w.-]+)\/[\w.-]*[\w-](?=[ \t\r\n]|\.(?:\s|$)|$)/g;
    const candidates = [...window.matchAll(links)];
    const index = candidates.findIndex(m => start + m.index === pos && m[0] === token);
    if (index < 0) return null;
    for (const left of [index - 1, index]) {
        const a = candidates[left], b = candidates[left + 1];
        if (!a || !b || a[1] !== b[1] || a[0] === b[0]) continue;
        const other = left === index ? b : a;
        if (!classifyRepositoryHostFacets(other[0])?.includes('model')) continue;
        const join = window.slice(a.index + a[0].length, b.index);
        const lead = window.slice(0, a.index);
        const labels = /(?:^|(?<=[.!?\n])\s*)(?:the |our )?model weights\b[^.!?\n]{0,180}\bare (?:publicly )?released\.\s*(offline|streaming) model:\s*$/i.exec(lead);
        const nextLabel = /^\s*(offline|streaming) model:\s*$/i.exec(join);
        const footnote = /\b(?:we|our) [^.!?\n]{0,120}\bmodels?\b[^.!?\n]{0,120}\.(\d{1,3})\1?\s+\1\s+$/i.exec(lead);
        let release;
        if (labels && nextLabel && labels[1].toLowerCase() !== nextLabel[1].toLowerCase()) release = labels;
        if (footnote && /\bhugging\s*face\b/i.test(footnote[0]) && /\brepositories\b/i.test(footnote[0])
            && /^\s+and\s+$/i.test(join)) {
            release = /(?:^|(?<=[.!?\n])\s*)(?:both|the two) released models\b/i.exec(lead);
        }
        if (!release || (release.index === 0 && start > 0)) continue;
        const quote = window.slice(release.index, b.index + b[0].length).trimStart();
        if (hasNotReleasedContext(quote) || THIRD_PARTY_RESOURCE.test(quote)
            || /\b(?:references|bibliography|third party|their|provided by)\b/i.test(quote)) continue;
        if (hasFollowingResourceRetraction(source, end, ['model'])
            || hasInlineTailRetraction(source, end, 'model')) continue;
        return { quote, facets: ['model'] };
    }
    return null;
}

function paperSourceResourceQuote(sourceText, sourceToken) {
    const source = String(sourceText || '');
    const token = String(sourceToken || '');
    const start = token ? findTokenWithUrlBoundary(source, token) : -1;
    if (start < 0) return '';
    return authorAvailabilityTableMatch(source, token)?.quote
        || numberedCodeDatasetReleaseCandidates(source).find(candidate => candidate.sourceToken === token)?.line
        || authorProvidedCodeRepositoryQuote(source, token, start)
        || presentedLibraryRepositoryQuote(source, token, start)
        || standaloneReleaseBlockMatch(source, token, start)?.quote
        || pairedModelReleaseMatch(source, token, start)?.quote
        || conciseAuthorResourceBadgeMatch(source, token, start)?.quote
        || authorFirstPartyDemoQuote(source, token, start)
        || paperHeaderIdentityRepositoryMatch(source, token, start)?.quote
        || paperIdentityReleaseClauseMatch(source, token, start)?.quote
        || repositoryClassificationQuote(source, start, advanceEndPastUrlSuffix(source, start + token.length));
}

function resourceClassificationIsCurrent(resource, sourceText) {
    if (resource && Object.hasOwn(resource, 'dailyPdfColumnRelease')) {
        return require('./daily-column-release').checkResource(resource, sourceText);
    }
    if (resource && Object.hasOwn(resource, 'authenticatedPdfFootnoteEvidence')) {
        return require('./reader-authenticated-pdf-footnote-evidence').assertEvidence(resource, sourceText);
    }
    if (resource?.origin === 'validated_demo') {
        const expectedFacets = classifyRepositoryHostFacets(resource.originalUrl);
        return Boolean(expectedFacets && expectedFacets.includes(resource.type));
    }
    if (resource?.origin !== 'paper_source') return true;
    const token = resource.sourceUrlToken || resource.originalUrl;
    const source = String(sourceText || '');
    const start = token ? findTokenWithUrlBoundary(source, token) : -1;
    if (start < 0) return true;
    if (resource.type === 'third_party') {
        const currentFacets = paperSourceResourceFacets(source, token);
        return currentFacets.length === 1 && currentFacets[0] === 'third_party';
    }
    return paperSourceResourceFacets(source, token).includes(resource.type);
}

function paperSourceResourceFacets(sourceText, sourceToken) {
    const source = String(sourceText || '');
    const token = String(sourceToken || '');
    const start = token ? findTokenWithUrlBoundary(source, token) : -1;
    const availability = authorAvailabilityTableMatch(source, token);
    if (availability) return availability.facets;
    const numbered = numberedCodeDatasetReleaseCandidates(source).find(candidate => candidate.sourceToken === token);
    if (numbered) return [numbered.type];
    if (start >= 0 && authorAudioExamplesContext(source, token, start)) return ['demo'];
    if (start >= 0 && (authorProvidedCodeRepositoryQuote(source, token, start)
        || presentedLibraryRepositoryQuote(source, token, start))) return ['code'];
    if (start >= 0) {
        const releaseBlock = standaloneReleaseBlockMatch(source, token, start);
        if (releaseBlock) return releaseBlock.facets;
        const pairedModel = pairedModelReleaseMatch(source, token, start);
        if (pairedModel) return pairedModel.facets;
        const badge = conciseAuthorResourceBadgeMatch(source, token, start);
        if (badge) return badge.facets;
        if (authorFirstPartyDemoQuote(source, token, start)) return ['demo'];
        const headerIdentity = paperHeaderIdentityRepositoryMatch(source, token, start);
        if (headerIdentity) return headerIdentity.facets;
        const releaseIdentity = paperIdentityReleaseClauseMatch(source, token, start);
        if (releaseIdentity) return releaseIdentity.facets;
    }
    const normalizedRepoUrlForQuote = normalizePaperSourceRepositoryToken(token);
    const repoHostDemoForQuote = Boolean(normalizedRepoUrlForQuote && classifyRepositoryHostFacets(normalizedRepoUrlForQuote)?.includes('code'));
    const demoPlatformForQuote = demoPlatformForToken(token);
    const rawQuote = replaceBoundedTokenInQuote(paperSourceResourceQuote(sourceText, sourceToken), token, '[RESOURCE_URL]');
    const quote = rawQuote.replace(/(\[RESOURCE_URL\]\/?(?:[?#][^\s<>"'\]})>,;]*)?)\s*\(([^()\n]{1,120})\)/g, (full, urlRef, inner) => (
        /^\s*(?:(?:our|the|this)\s+)?(?:hugging\s*face\s+spaces?|modelscope\s+studios?)\b/i.test(inner)
        && isHostedDemoPlatformMismatch(inner, ['demo'], demoPlatformForQuote, { repoHostDemo: repoHostDemoForQuote })
            ? urlRef
            : full
    ));
    if (isAuthorAudioExamplesStatement(quote)) return ['third_party'];
    const facets = classifyPaperSourceResourceFacets(quote);
    if (start >= 0 && facets.some(facet => facet !== 'third_party')) {
        const end = advanceEndPastUrlSuffix(source, start + token.length);
        // Reject explicit quotation/third-party attribution intros, blockquotes, HTML comments, and code fences.
        if (hasUnclosedFenceBefore(source, start)) return ['third_party'];
        const localBefore = source.slice(Math.max(0, start - 600), start);
        const lastCommentOpen = localBefore.lastIndexOf('<!--');
        const lastCommentClose = localBefore.lastIndexOf('-->');
        if (lastCommentOpen > lastCommentClose) return ['third_party'];
        const curLineStart = source.lastIndexOf('\n', start - 1) + 1;
        const curParaBreak = source.lastIndexOf('\n\n', start - 1);
        const curParaStart = curParaBreak >= 0 ? curParaBreak + 2 : 0;
        if (/^\s*>/m.test(source.slice(curParaStart, start))) return ['third_party'];
        const prevLineEnd = curLineStart > 0 ? curLineStart - 1 : -1;
        const prevLineStart = prevLineEnd >= 0 ? source.lastIndexOf('\n', prevLineEnd - 1) + 1 : -1;
        const prevLine = prevLineEnd >= 0 ? source.slice(prevLineStart, prevLineEnd).trim() : '';
        const prevPara = curParaBreak >= 0
            ? (source.slice(Math.max(0, curParaBreak - 600), curParaBreak).trim().split(/\n\s*\n/).at(-1)?.trim() || '')
            : '';
        const quoteIntroRe = /\b(?:quotes?|quoted|quotation|following(?:\s+(?:statement|declaration|excerpt|two\s+paragraphs|text))?|(?:other|cited|another)\s+authors?|(?:documentation|website)\s+contains\s+this\s+sentence|definition\s+contains\s+the\s+statement|(?:provides?|provided|offers?|contains?|describes?)\s+(?:this\s+example|resources|another\s+author|other\s+authors?)|(?:states?|stated|says?|said|writes?|wrote|claims?|claimed|reported|noted)\b[^.\n]{0,120}(?:following|statement|declaration|excerpt|:))\b|引用|以下声明|其他作者/i;
        if (prevPara && /:\s*$/.test(prevPara) && quoteIntroRe.test(prevPara)) {
            return ['third_party'];
        }
        if (prevLine && (/:$/.test(prevLine) || /\b(?:documentation|website)\s+contains\s+this\s+sentence\b|\b(?:offers?|provides?)\s+resources\.?$/i.test(prevLine))
            && quoteIntroRe.test(prevLine)) {
            return ['third_party'];
        }
        // If this occurrence matched the exact authorProvidedCodeRepositoryQuote shape (which was already rejected above),
        // never let the generic fallback resurrect a rejected quote/retraction/dual-URL case.
        const beforeInPara = source.slice(curParaStart, start);
        if (/(?:^|\n)We provide (?:the|our) (?:source )?codes? for [^\n]{0,240}\bon our GitHub\b(?:[ \t\u00a0]*\d{1,3}[ \t\u00a0]*\r?\n[ \t\u00a0]*\d{1,3}[ \t\u00a0]*\r?\n[ \t\u00a0]*)?[^\n]{0,160}$/i.test(beforeInPara)
            || /(?:^|\n)We share our (?:source )?code(?: and invite others to [A-Za-z][A-Za-z -]{0,80})?\.\d{1,3}[ \t\u00a0]*\r?\n[ \t\u00a0]*\d{0,3}[ \t\u00a0]*\r?\n?[ \t\u00a0]*[^\n]{0,160}$/i.test(beforeInPara)) {
            return ['third_party'];
        }
        const repoHostDemo = repoHostDemoForQuote;
        const demoPlatform = demoPlatformForQuote;
        const remaining = facets.filter(facet => facet === 'third_party'
            || (!hasFollowingResourceRetraction(source, end, [facet], { repoHostDemo, demoPlatform })
                && !hasInlineTailRetraction(source, end, facet, { repoHostDemo, demoPlatform })));
        return remaining.length ? remaining : ['third_party'];
    }
    return facets;
}

/**
 * 从已核验的论文文本里提取仓库引用。单个 URL 可能有意给出多个
 * 带类型的引用（例如代码 + 数据集）。断行恢复只限同一段落内的
 * URL 分隔符；保留原文中断行的地址文本，供后续结合原文引文重新核对
 * 恢复后的 HTTPS URL。
 */
function extractPaperSourceRepositoryCandidates(sourceText) {
    const source = String(sourceText || '');
    const host = '(?:github\\.com|gitlab\\.com|huggingface\\.co|modelscope\\.cn)';
    const softBreak = '(?:\\r?\\n[ \\t]*)?';
    const segment = '[A-Za-z0-9._~-]+';
    const separator = `${softBreak}\\/${softBreak}`;
    const pattern = new RegExp(
        `(?<![A-Za-z0-9._~@/-])(?:https:${softBreak}\\/${softBreak}\\/${softBreak})?(?:www\\.)?${host}`
            + `${separator}${segment}${separator}${segment}(?:${separator}${segment})*`
            + '(?![A-Za-z0-9._~/%?:#@-])',
        'giu'
    );
    const candidates = [];
    for (const match of source.matchAll(pattern)) {
        const prefix = source.slice(Math.max(0, match.index - 96), match.index);
        if (/@[ \t]*\r?\n[ \t]*$/u.test(prefix)) continue;
        const sourceToken = match[0].replace(/[),.;:!?，。；：！？、）》】》」』]+$/u, '');
        const url = normalizePaperSourceRepositoryToken(sourceToken);
        if (!url) continue;
        const sourceQuote = repositorySourceQuote(
            source, match.index, match.index + sourceToken.length
        );
        const facets = paperSourceResourceFacets(source, sourceToken);
        if (/\r?\n/u.test(sourceToken) && facets.length === 1 && facets[0] === 'third_party') {
            continue;
        }
        for (const type of facets) {
            candidates.push({ type, url, sourceToken, line: sourceQuote });
        }
    }
    // 原仓库提取拒绝紧邻冒号；只为已通过完整作者软件声明的原字节恢复。
    for (const match of source.matchAll(/https:\/\/github\.com\/[A-Za-z0-9._~-]+\/[A-Za-z0-9_-]+(?=:\s*given\b)/g)) {
        const line = presentedLibraryRepositoryQuote(source, match[0], match.index);
        if (line) candidates.push({ type: 'code', url: match[0], sourceToken: match[0], line });
    }
    return [...new Map(candidates.map(candidate => [
        `${candidate.type}:${candidate.url}:${candidate.sourceToken}`, candidate
    ])).values()];
}

function normalizedSourceUrlBinding(sourceToken, originalUrl) {
    const normalized = normalizePaperSourceRepositoryToken(sourceToken);
    if (!normalized || normalized !== originalUrl || sourceToken === originalUrl) return {};
    return {
        sourceUrlBindingContract: SOURCE_URL_NORMALIZATION_CONTRACT,
        sourceUrlToken: sourceToken,
        sourceUrlTokenSha256: sha256(sourceToken)
    };
}

function paperSourceQuoteBindsOriginalUrlBinding(resource) {
    if (resource && Object.hasOwn(resource, 'dailyPdfColumnRelease')) {
        return require('./daily-column-release').checkResource(resource);
    }
    if (resource && Object.hasOwn(resource, 'authenticatedPdfFootnoteEvidence')) {
        return require('./reader-authenticated-pdf-footnote-evidence').assertEvidence(resource);
    }
    const quote = String(resource?.sourceQuote || '');
    const originalUrl = String(resource?.originalUrl || '');
    if (!originalUrl) return false;
    if (findTokenWithUrlBoundary(quote, originalUrl) >= 0) return true;
    if (resource?.type === 'third_party' && originalUrl.endsWith('/') && quote.includes(originalUrl)) {
        return true;
    }
    const token = String(resource?.sourceUrlToken || '');
    return resource?.sourceUrlBindingContract === SOURCE_URL_NORMALIZATION_CONTRACT
        && resource?.sourceUrlTokenSha256 === sha256(token)
        && findTokenWithUrlBoundary(quote, token) >= 0
        && normalizePaperSourceRepositoryToken(token) === originalUrl;
}

function paperSourceQuoteBindsOriginalUrl(resource, sourceText) {
    if (resource && Object.hasOwn(resource, 'dailyPdfColumnRelease')) {
        return require('./daily-column-release').checkResource(resource, sourceText);
    }
    if (resource && Object.hasOwn(resource, 'authenticatedPdfFootnoteEvidence')) {
        return require('./reader-authenticated-pdf-footnote-evidence').assertEvidence(resource);
    }
    if (!paperSourceQuoteBindsOriginalUrlBinding(resource)) return false;
    if (!resource.type || resource.type === 'third_party') return true;
    const token = resource.sourceUrlToken || resource.originalUrl;
    const availability = authorAvailabilityTableMatch(resource.sourceQuote, token, true);
    if (availability?.facets.includes(resource.type)) {
        const current = sourceText === undefined ? availability : authorAvailabilityTableMatch(sourceText, token);
        return current?.quote === availability.quote && current.facets.includes(resource.type);
    }
    return paperSourceResourceFacets(resource.sourceQuote, token).includes(resource.type);
}

function legacyConferenceResourceIdentity(paper) {
    const contracts = paper?.analysisManifest?.contracts;
    const stage = paper?.analysisManifest?.stages?.apiReaderArticle;
    return paper?.source === 'conference' && paper.conferencePaperId === paper.id
        && /^conference:[a-z0-9-]+:\d{4}:[^\s]+$/u.test(String(paper.id || ''))
        && !Object.hasOwn(paper?.apiReaderResources || {}, 'schemaFingerprint')
        && require('./reader-identity-format').payloadBinding(paper, 'resources')
        && contracts.readerResourceClaims === undefined
        && stage?.readerResourceClaimsContractVersion === undefined
        && stage?.readerResourceClaimsProtocol === undefined;
}

const GENERIC_RESOURCE_COLON_HEADING_RE = /^(?:abstract|we|our|this\s+(?:paper|work)|links?|urls?|websites?|pages?|official|release|paper|preprint|arxiv|resources?|artifacts?|materials?|availability|open[- ]source(?:\s+(?:links?|resources?|code|models?|datasets?))?|project\s+links?|supplementary(?:\s+materials?)?|(?:code|data|dataset|model|artifact|resource)(?:\s+(?:and|&|\/)\s+(?:code|data|dataset|model|artifact|resource))*\s+(?:availability|release|statement|links?)|source[- ]code|codebase|code|models?|weights?|checkpoints?|datasets?|benchmarks?|demos?|project\s+page|homepage|github|gitlab|hugging\s*face(?:\s+(?:spaces?|datasets?))?|modelscope(?:\s+(?:datasets?|studios?|models?))?|repositor(?:y|ies)|repo|note|see|here|below|available\s+at|hosted\s+at|found\s+at)\b/i;

function isGenericResourceColonHeading(rawSegment) {
    const trimmed = String(rawSegment || '').trim();
    if (!trimmed) return false;
    const strippedOfficial = trimmed.replace(/^Official\s+(?=[A-Z])/i, '').trim();
    if (strippedOfficial && strippedOfficial !== trimmed) {
        return GENERIC_RESOURCE_COLON_HEADING_RE.test(strippedOfficial);
    }
    return GENERIC_RESOURCE_COLON_HEADING_RE.test(trimmed);
}

const GENERIC_LOWERCASE_BADGE_WORDS = new Set([
    'our', 'the', 'this', 'these', 'that', 'see', 'here', 'below', 'above', 'link', 'links',
    'code', 'codebase', 'model', 'models', 'weight', 'weights', 'checkpoint', 'checkpoints',
    'dataset', 'datasets', 'benchmark', 'benchmarks', 'demo', 'demos', 'paper', 'project',
    'page', 'homepage', 'website', 'official', 'public', 'open', 'source', 'available',
    'hosted', 'found', 'at', 'on', 'in', 'via', 'and', 'or', 'for', 'with', 'from', 'by',
    'to', 'is', 'are', 'be', 'find', 'check', 'visit', 'view', 'get', 'download', 'try',
    'run', 'use', 'also', 'more', 'full', 'all', 'both', 'new', 'its', 'their', 'my', 'your',
    'we', 'authors', 'work', 'study', 'repository', 'repo', 'artifacts', 'resources', 'materials'
]);

function isNamedThirdPartyLabel(rawSegment, { beforeBadge = false } = {}) {
    let seg = String(rawSegment || '')
        .replace(/^[-*•·$]\s*/, '')
        .replace(/[:(\s]+$/, '')
        .replace(/\s*\([^()\n]{1,32}\)\s*$/g, '')
        .trim();
    if (!seg || /,/.test(seg) || isGenericResourceColonHeading(seg)) return false;
    if (beforeBadge) {
        seg = seg
            .replace(/\s+(?:on|at|via|for|in|of|from)$/i, '')
            .replace(/\s+(?:official|public|open[- ]source)$/i, '')
            .trim();
    }
    const strippedOfficial = seg.replace(/^(?:(?:the|official|public|open[- ]source)\s+)+(?=[A-Za-z])/i, '').trim();
    if (strippedOfficial && strippedOfficial !== seg) seg = strippedOfficial;
    if (!seg || isGenericResourceColonHeading(seg)) return false;
    const words = seg.split(/\s+/).filter(Boolean);
    if (words.length < 1 || words.length > 3) return false;
    if (beforeBadge && words.length === 1 && /^[a-z][a-z0-9._-]{2,}$/.test(words[0])) {
        return !GENERIC_LOWERCASE_BADGE_WORDS.has(words[0]);
    }
    if (!/^[A-Z]/.test(words[0])) return false;
    return words.every(w => /^[A-Z][A-Za-z0-9._-]*(?:['’]s)?$|^v?\d+(?:\.\d+)*$/.test(w));
}

function hasThirdPartyPrecedingColonHeading(source, start) {
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const beforeOnLine = source.slice(lineStart, start);
    const badgeLabelMatch = /(?:^|[|$\s·•.:;!?])(GitHub|GitLab|Hugging\s*Face(?:\s+(?:Spaces?|Datasets?))?|ModelScope(?:\s+(?:Datasets?|Studios?|Models?))?|Project\s+page|Homepage|(?:Online\s+)?Demo(?:\s+page)?|Source[- ]code|Codebase|Code|Models?|Weights?|Checkpoints?|Datasets?|Benchmarks?|Repositor(?:y|ies)|Repo)\s*(?::\s*|\(\s*)$/i.exec(beforeOnLine);
    let prefixBeforeLabel = '';
    let explicitFirstPartyPrefix = false;
    if (badgeLabelMatch) {
        const exactLabelStart = lineStart + beforeOnLine.lastIndexOf(badgeLabelMatch[1]);
        prefixBeforeLabel = source.slice(lineStart, exactLabelStart).trim();
        explicitFirstPartyPrefix = /(?:^|\s)(?:our|this\s+(?:paper|work)(?:'s|’s)?)$/i.test(prefixBeforeLabel);
        if (explicitFirstPartyPrefix) return false;
        if (/:\s*$/.test(prefixBeforeLabel)) {
            const labelSeg = prefixBeforeLabel.split(/(?:[.!?|·•;]\s*)/).at(-1).trim().replace(/^[-*•·$]\s*/, '');
            if (labelSeg && !isGenericResourceColonHeading(labelSeg)) return true;
        } else if (prefixBeforeLabel
            && !/(?:[.!?|$·•;]\s*$|(?:^|\s)\/\s*$)/.test(prefixBeforeLabel)
            && !/https?:\/\/[^)\s]+\)\s*(?:\$?\|\$?|[·•,/])?\s*$/.test(prefixBeforeLabel)) {
            const labelSeg = prefixBeforeLabel.split(/(?:[.!?|·•;]\s*)/).at(-1).trim();
            if (isNamedThirdPartyLabel(labelSeg, { beforeBadge: true })) return true;
        }
    } else if (/:\s*$/.test(beforeOnLine.trim())) {
        const labelSeg = beforeOnLine.trim().split(/(?:[.!?|·•;]\s*)/).at(-1).trim();
        if (isNamedThirdPartyLabel(labelSeg)) return true;
        if (!isGenericResourceColonHeading(labelSeg.replace(/^[-*•·$]\s*/, ''))) return false;
    } else if (/\(\s*$/.test(beforeOnLine.trim())) {
        const labelSeg = beforeOnLine.trim().replace(/\(\s*$/, '').split(/(?:[.!?|·•;]\s*)/).at(-1).trim();
        if (isNamedThirdPartyLabel(labelSeg)) return true;
        return false;
    } else if (beforeOnLine.trim() !== '' && !/^[-*•·$]\s*$/.test(beforeOnLine.trim())) {
        return false;
    }
    if (lineStart <= 1) return false;
    const startsWithBadgeLabel = /^(?:[•·*-]\s*)?(?:Project\s+page|Homepage|Demo\s+page|Online\s+Demo|GitHub|GitLab|Hugging\s*Face(?:\s+Space)?|ModelScope|Source[- ]code|Codebase|Code|Models?|Datasets?|Demo|Paper|arXiv|Weights?|Checkpoints?|Repository|Repo|Space|URL|Link)\s*(?::|\()/i.test(prefixBeforeLabel)
        || /https?:\/\//i.test(prefixBeforeLabel);
    const looksLikeProseSentence = prefixBeforeLabel.split(/\s+/).length >= 4 && /\b[a-z]{3,}\b/.test(prefixBeforeLabel);
    if (prefixBeforeLabel && !startsWithBadgeLabel && /[.!?。]\s*$/.test(prefixBeforeLabel) && looksLikeProseSentence) {
        return false;
    }
    const isStackedBadgeOrUrlLine = trimmed => (
        /^(?:[•·*-]\s*)?(?:Project\s+page|Homepage|Demo\s+page|Online\s+Demo|GitHub|GitLab|Hugging\s*Face(?:\s+Space)?|ModelScope|Source[- ]code|Codebase|Code|Models?|Datasets?|Demo|Paper|arXiv|Weights?|Checkpoints?|Repository|Repo|Space|URL|Link)\s*(?::|\()/i.test(trimmed)
        || /^(?:[-*•·$]\s*)?https?:\/\/\S+\.?$/i.test(trimmed)
        || (/https?:\/\//i.test(trimmed) && !/[.!?。]$/.test(trimmed))
    );
    const prevLines = source.slice(0, lineStart - 1).split('\n');
    let idx = prevLines.length - 1;
    let skipped = 0;
    let consecutiveBlanks = 0;
    while (idx >= 0 && skipped < 6) {
        const trimmed = prevLines[idx].trim();
        if (!trimmed) {
            consecutiveBlanks += 1;
            if (consecutiveBlanks > 1) return false;
            idx -= 1;
            continue;
        }
        if (isStackedBadgeOrUrlLine(trimmed) && !/:\s*$/.test(trimmed)) {
            consecutiveBlanks = 0;
            skipped += 1;
            idx -= 1;
            continue;
        }
        const strippedTrimmed = trimmed.replace(/^[-*•·$]\s*/, '');
        if (!/:\s*$/.test(strippedTrimmed) || isGenericResourceColonHeading(strippedTrimmed)) return false;
        // Skip first-person prose sentences ending in ":" (e.g. "To facilitate reproducibility, we provide:")
        if (/\b(?:we|our|this\s+(?:paper|work))\b/i.test(strippedTrimmed)) return false;
        return true;
    }
    return false;
}

function hasExplicitThirdPartySourceAttribution(source, start, end) {
    const effectiveEnd = advanceEndPastUrlSuffix(source, end);
    const token = String(source || '').slice(start, end);
    if (token && (paperHeaderIdentityRepositoryMatch(source, token, start)
        || paperIdentityReleaseClauseMatch(source, token, start))) {
        return false;
    }
    if (hasBlockingAttributionOrQuoteContext(source, start, effectiveEnd)) return true;
    if (hasThirdPartyPrecedingColonHeading(source, start)) return true;
    const rawQuote = repositoryClassificationQuote(source, start, effectiveEnd);
    if (!rawQuote) return false;
    const checkClauseForThirdParty = clauseText => {
        const cleaned = String(clauseText || '').replace(/\bavail-\s*able\b/gi, 'available')
            .replace(/\s+/g, ' ').trim()
            .replace(ATTACHED_FOOTNOTE_RESOURCE_LABEL, '')
            .replace(TRAILING_FOOTNOTE_RESOURCE_LABEL, '')
            .replace(TRAILING_FOOTNOTE_CAP_RESOURCE_LABEL, '');
        if (!cleaned) return false;
        if (THIRD_PARTY_RESOURCE.test(cleaned) || /\bet\s+al\b/i.test(cleaned)) return true;
        const facetSource = cleaned.replace(/(?:https?:\/\/[^\s<>"'\]})>,;]+|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/[^\s<>"'\]})>,;]+|\[RESOURCE_URL\](?:\/?[?#][^\s<>"'\]})>,;]*)?)/gi, '[RESOURCE_URL]');
        if (INLINE_CITATION_RE.test(facetSource) || TRAILING_URL_CITATION_RE.test(facetSource)) return true;
        const urlIdx = facetSource.indexOf('[RESOURCE_URL]');
        const clauseThroughUrl = urlIdx >= 0 ? facetSource.slice(0, urlIdx + '[RESOURCE_URL]'.length) : facetSource;
        const postUrlTail = urlIdx >= 0 ? facetSource.slice(urlIdx + '[RESOURCE_URL]'.length) : '';
        const explicitAuthorOverall = /^(?:our\b|we\b|the\s+authors?\b|本文|本研究|我们|作者)/i.test(facetSource.trim());
        if (!explicitAuthorOverall && postUrlTail && POST_URL_BY_FROM_PROPER_RE.test(postUrlTail)) {
            return true;
        }
        const facetMatches = RESOURCE_FACET_SPECS.map(([type, pattern]) => ({ type, match: pattern.exec(facetSource) }))
            .filter(item => item.match);
        if (facetMatches.length) {
            const firstHit = facetMatches.reduce((best, cur) => (cur.match.index < best.match.index ? cur : best)).match;
            const prefix = facetSource.slice(0, firstHit.index);
            const explicitAuthor = /^(?:our\b|we\b|the\s+authors?\b|本文|本研究|我们|作者)/i.test(prefix.trim());
            if (!explicitAuthor) {
                const unknownPrefix = prefix
                    .replace(/\b(?:our|the|this|these|all|both|an?|we|authors?|work|paper|project|release|released|provide|provided|provides|publicly|openly|public|open[- ]source(?:d)?|available|hosted|published|shared|make|made|pre-?trained|trained|pruned|distilled|quantized|fine-?tuned|compressed|full|complete|official|accompanying|associated|corresponding|source|audio|speech|music|video|evaluation|training|inference|online|real-?time)\b/gi, '')
                    .replace(/(?:本文|本研究|我们|作者|现已|已|公开|提供|的)|[\s:：,，\d]/gu, '');
                if (unknownPrefix) return true;
            }
            const predOrUrlMatch = /\b(?:is|are|was|were|will|can|has|have|provide[sd]?|release[sd]?|publish(?:ed)?|share[sd]?|open[- ]source[sd]?|make[sd]?|made|hosted|available|accessible|found)\b|\[RESOURCE_URL\]/i.exec(facetSource.slice(firstHit.index + firstHit[0].length));
            const subjectBeforeVerb = predOrUrlMatch
                ? facetSource.slice(0, firstHit.index + firstHit[0].length + predOrUrlMatch.index)
                : facetSource;
            if (hasThirdPartyPostFacetOrCitation(clauseThroughUrl, firstHit.index + firstHit[0].length, explicitAuthor, subjectBeforeVerb)) {
                return true;
            }
        } else {
            const predMatch = /\b(?:(?:is|are|was|were|has\s+been|have\s+been|can\s+be|may\s+be)\s+(?:(?:publicly|openly|freely)\s+)?(?:available|accessible|found|released|published|hosted|provided|open[- ]sourced)|(?:releases?|released|provides?|provided|publishes?|published|hosts?|hosted|open[- ]sources?|open[- ]sourced|shares?|shared))\b/i.exec(clauseThroughUrl);
            if (predMatch) {
                const subj = clauseThroughUrl.slice(0, predMatch.index).trim();
                const explicitAuthorSubj = /^(?:our\b|we\b|the\s+authors?\b|this\s+(?:paper|work|project|study|system|framework|method|tool|library)\b|the\s+(?:paper|work|project|study|system|framework|method|tool|library)\b|本文|本研究|我们|作者)/i.test(subj);
                if (subj && !explicitAuthorSubj) {
                    if (/\b(?:they|their|them)\b/i.test(subj)) return true;
                    const strippedSubj = subj.replace(/^(?:(?:the|this|these|an?|all|both|official|public(?:ly)?|open[- ]source(?:d)?|original|pre-?trained)\s+)+/i, '').trim();
                    if (/^[A-Z][A-Za-z0-9._-]*/.test(strippedSubj)
                        && !/^(?:Paper|Work|Project|Study|System|Framework|Method|Tool|Library|Resources?|Materials?|Links?|Page|Website|Homepage|Availability|Abstract|Introduction|Note|See|Here)\b/i.test(strippedSubj)) {
                        return true;
                    }
                }
            }
        }
        return false;
    };
    if (checkClauseForThirdParty(rawQuote)) return true;
    // If rawQuote is an elided continuation clause (no finite release verb or no affirmative,
    // e.g. "public model at URL2" or "the model at URL2" after "They release URL1 and ..."),
    // inspect the sentence lead preceding this clause for third-party attribution.
    const rawHasFiniteVerb = /\b(?:is|are|was|were|has|have|can|we\s+(?:(?:also|publicly|openly|freely|hereby)\s+){0,2}(?:release[ds]?|provide[ds]?|publish(?:ed|es)?|share[ds]?|open[- ]source[ds]?))\b/i.test(rawQuote);
    if (!RESOURCE_AFFIRMATIVE.test(rawQuote) || !rawHasFiniteVerb) {
        const sentStart = Math.max(
            0,
            source.lastIndexOf('\n\n', start - 1) + 2,
            source.lastIndexOf('. ', start - 1) + 2,
            source.lastIndexOf('.\n', start - 1) + 2
        );
        const leadWindow = source.slice(sentStart, start).trim();
        if (leadWindow
            && /(?:https?:\/\/|(?:github\.com|gitlab\.com|huggingface\.co|modelscope\.cn)\/)/i.test(leadWindow)
            && checkClauseForThirdParty(leadWindow)) {
            return true;
        }
    }
    return false;
}

function inferContextFacetsForRetraction(source, start, fallbackFacet, end = start) {
    const str = String(source || '');
    const beforeLines = str.slice(Math.max(0, start - 360), start).replace(/\r\n/g, '\n').split('\n');
    while (beforeLines.length && (!beforeLines.at(-1).trim() || /^https?:\/\/\S+\.?$/i.test(beforeLines.at(-1).trim()))) {
        beforeLines.pop();
    }
    const before = beforeLines.join('\n').replace(/[.!?:：\s]+$/, '');
    const sentBreakRe = /(?:(?<!\b(?:e\.g|i\.e|vs|etc|al|figs?|tabs?|secs?|eqs?|nos?))\.\s+|\n\n)/i;
    const localLead = before.split(sentBreakRe).at(-1) || '';
    const afterSameSentence = str.slice(end, Math.min(str.length, end + 160))
        .split(/(?:(?<!\b(?:e\.g|i\.e|vs|etc|al|figs?|tabs?|secs?|eqs?|nos?))\.\s+|\n\n|\n(?=[A-Z]))/i)[0] || '';
    const combinedContext = `${localLead} ${afterSameSentence}`;
    const inferred = [];
    for (const facet of ['code', 'model', 'dataset', 'demo']) {
        if (RETRACTION_FACET_PATTERNS[facet].test(combinedContext)) {
            inferred.push(facet);
        }
    }
    if (fallbackFacet && !inferred.includes(fallbackFacet)) {
        inferred.push(fallbackFacet);
    }
    return inferred.length ? inferred : (fallbackFacet ? [fallbackFacet] : []);
}

// A generic "we use/adopt/evaluate …" clause can own a numbered footnote that
// repeats the paper's own repository URL (especially when PDF extraction moves
// the footnote next to an unrelated sentence). It is not a third-party claim
// by itself. Strong third-party markers below are never resolved by this rule.
const STRONG_THIRD_PARTY_ATTRIBUTION = /\b(?:third[- ]party|baselines?|provided by|prior work|their (?:code|model)|unchanged .{0,40}weights)\b|第三方|基线/i;
const WEAK_GENERIC_THIRD_PARTY_ATTRIBUTION = /\bwe (?:use|adopt|evaluate)\b/i;

// Offline comparison only. Neither a title match nor a probe grants authorship.
// Keep every mention: the same address can describe a dependency and a release.
function compareResourceAttribution({ paperId, sourceText, sourceSha256, resource, probe }) {
    if (!paperId || !sourceText || sha256(sourceText) !== sourceSha256) throw new Error('资源复核缺少同版来源');
    const url = resource.originalUrl;
    const token = resource.sourceUrlToken || url;
    if (!url || !token || typeof token !== 'string' ||
        (token !== url && normalizePaperSourceRepositoryToken(token) !== url)) throw new Error('候选地址与原文标记不符');
    const matching = probe?.url === url || probe?.canonicalUrl === url;
    const observed = matching && probe.ok === true ? ['Code','Dataset','Weight']
        .filter(k => probe['has' + k + 'Files'] === true)
        .map(k => ({ Code:'code', Dataset:'dataset', Weight:'model' })[k]) : [];
    const mentions = [];
    const weakThirdPartyOnly = [];
    for (let pos = 0; pos < sourceText.length;) {
        const start = findTokenWithUrlBoundary(sourceText, token, pos);
        if (start < 0) break;
        pos = start + token.length;
        const line = sourceText.slice(0, start).split('\n').length;
        const lead = sourceText.slice(Math.max(0, start - 400), start);
        const clause = lead.split(/(?:[.!?。；;](?:\d{1,3})?\s+(?:\d{1,3}\s+)?|\n\n|https?:\/\/\S+\s+)/u).at(-1).trim();
        const footnote = clause.match(/(?:^|\n)\s*(\d{1,3})\s*(?:\n|$)/u)?.[1] || null;
        const tail = sourceText.slice(pos, pos + 180).split(/[。；;]|\.\s|\n/)[0];
        const context = clause + ' ' + tail;
        const deferred = hasNotReleasedContext(context) || hasFollowingResourceRetraction(sourceText, pos);
        const strongThirdParty = STRONG_THIRD_PARTY_ATTRIBUTION.test(context);
        const third = strongThirdParty || WEAK_GENERIC_THIRD_PARTY_ATTRIBUTION.test(context);
        weakThirdPartyOnly.push(!strongThirdParty && third);
        const legacyWarning = hasExplicitThirdPartySourceAttribution(sourceText, start, pos);
        const roles = RESOURCE_FACET_SPECS.filter(([, re]) => re.test(clause)).map(([role]) => role);
        const explicit = /\b(?:our|we (?:introduce|publish|release|provide)|for (?:the|this) study|submitted code)\b|本文|我们/i.test(clause)
            && (RESOURCE_AFFIRMATIVE.test(clause) || /\bsubmitted code\s*[:：]?\s*$/i.test(clause));
        const badge = line <= 30 && /(?:^|\n)[\s\u0080-\u009f§·•]*(?:code|dataset|weights|models?|代码|数据集)\s*[:：—-]\s*$/i.test(clause);
        const owner = third && !explicit && !badge ? 'third_party'
            : !third && !deferred && roles.length && (explicit || badge) ? 'author' : 'unresolved';
        mentions.push({ line, start, footnote, quote: sourceText.slice(start - clause.length - (lead.length - lead.trimEnd().length), pos + tail.length),
            roles, owner, deferred, third, explicit, badge, legacyWarning });
    }
    // A numbered footnote repeating the same first-party URL inherits an earlier
    // explicit/badge author attribution only when: it has no resource facet of
    // its own, its sole third-party signal is the generic verb above, and the
    // paper already explicitly labelled this exact URL as its own resource.
    // Strong references (baseline/third-party/prior work) and unanchored or
    // mixed-owner cases keep their original third_party/unresolved verdict.
    const authorAnchor = resource.type !== 'third_party' && resource.origin !== 'third_party'
        ? mentions.findIndex(m => m.owner === 'author' && (m.explicit || m.badge)
            && m.roles.includes(resource.type))
        : -1;
    if (authorAnchor >= 0) mentions.forEach((m, i) => {
        if (i > authorAnchor && m.owner === 'third_party' && m.footnote !== null
            && m.roles.length === 0 && weakThirdPartyOnly[i]) {
            m.owner = 'author';
            m.third = false;
        }
    });
    const owners = new Set(mentions.map(m => m.owner));
    const owner = owners.size === 1 ? mentions[0].owner : 'unresolved';
    const roles = [...new Set(mentions.flatMap(m => m.roles))].sort();
    return { paperId, sourceSha256, url, token, pdfPage: resource.authenticatedPdfFootnoteEvidence?.pageNumber ?? null, prior: resource.type, owner, roles, observed, mentions,
        review: !mentions.length ? 'missing-source-token' : owner === 'unresolved' ? 'ambiguous'
            : owner === 'author' && resource.type === 'third_party' ? 'attribution-change'
            : owner === 'third_party' && resource.type !== 'third_party' ? 'attribution-change' : 'check-facets',
        // Even unchanged ownership is not sufficient authorization for replay.
        rejectThirdPartyReplay: owner !== 'third_party' || resource.type !== 'third_party' };
}

module.exports = {
    compareResourceAttribution,
    SOURCE_URL_NORMALIZATION_CONTRACT,
    RESOURCE_NOT_RELEASED,
    THIRD_PARTY_RESOURCE,
    RESERVED_HF_PREFIXES,
    stripComparativeClosedSourceContrast,
    demoPlatformForToken,
    hasNotReleasedContext,
    hasFollowingResourceRetraction,
    hasInlineTailRetraction,
    hasPrecedingResourceRetractionOrDeferral,
    hasExplicitThirdPartySourceAttribution,
    inferContextFacetsForRetraction,
    classifyRepositoryHostFacets,
    numberedCodeDatasetReleaseCandidates,
    normalizePaperSourceRepositoryToken,
    classifySingleClauseFirstPartyFacets,
    classifyPaperSourceResourceFacets,
    paperSourceResourceFacets, resourceClassificationIsCurrent,
    paperSourceResourceQuote,
    extractPaperSourceRepositoryCandidates,
    normalizedSourceUrlBinding,
    paperSourceQuoteBindsOriginalUrl, paperSourceQuoteBindsOriginalUrlBinding,
    legacyConferenceResourceIdentity
};
