'use strict';

const crypto = require('node:crypto');
const protocols = require('./protocol-codec.js');
const path = require('node:path');
const tagCatalogApi = require('./tag-catalog.js');

const TAG_PROMPT_TEXT_CONTRACT = protocols.contract('paper-tag-prompt-text');
const LEGACY_TAG_PROMPT_TEXT_CONTRACT = protocols.historicalContract('paper-tag-prompt-text','legacy-active-concepts');
const TAG_SELECTION_CONTRACT = protocols.contract('paper-tag-selection');
const LEGACY_TAG_SELECTION_CONTRACT = protocols.historicalContract('paper-tag-selection','legacy-concept-selection');
const TAG_FLAT_COMPAT_CONTRACT = protocols.contract('paper-tag-flat-tags');
const LEGACY_TAG_FLAT_COMPAT_CONTRACT = protocols.historicalContract('paper-tag-flat-tags','legacy-preferred-labels');
const DEFAULT_REGISTRY_PATH = path.resolve(__dirname, '../../config/tag-catalog.json');

// 旧保存记录按其声明核验；当前写入只使用 TAG_SELECTION_CONTRACT。
function isCurrentTagPromptTextContract(value) {
    return protocols.isContract(value,'paper-tag-prompt-text','plain-chinese-active-concepts');
}

function isSupportedTagSelectionContract(value) {
    return protocols.isContract(value,'paper-tag-selection');
}

function sha256(value) {
    return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function preferredTag(concept) {
    return `#${concept.preferredLabel.zh}`;
}

function compactText(value) {
    return String(value || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// 按 Unicode 码点比较，结果与 Python 的 sorted() 一致。
// 不能直接用 < 比较：JS 比的是 UTF-16 码元，遇到 emoji 这类非 BMP 字符会排出
// 与码点不同的顺序（例如 U+1F600 会排到 U+FFFD 前面）。
const codePointCompare = (a, b) => {
    const left = Array.from(String(a), char => char.codePointAt(0));
    const right = Array.from(String(b), char => char.codePointAt(0));
    const shared = Math.min(left.length, right.length);
    for (let index = 0; index < shared; index += 1) {
        if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
    }
    return left.length === right.length ? 0 : (left.length < right.length ? -1 : 1);
};

// 新请求默认使用 v2；v1 仅用于按旧阶段记录的版本重建核验文本。
function buildTagPromptText(tagCatalog, promptTextContract = TAG_PROMPT_TEXT_CONTRACT) {
    if (!protocols.isContract(promptTextContract,'paper-tag-prompt-text')) {
        throw new Error('标签提示版本必须为 paper-tag-prompt-text-v2 或 paper-taxonomy-prompt-projection-v1。');
    }
    const facetsById = new Map(tagCatalog.facets.map((facet, index) => [facet.id, { ...facet, index }]));
    const activeConcepts = tagCatalog.concepts.filter(concept => concept.status === 'active')
        .sort((a, b) => facetsById.get(a.facet).index - facetsById.get(b.facet).index
            || codePointCompare(a.id, b.id));
    const lines = [
        `contract=${promptTextContract}`,
        `registry_version=${tagCatalogApi.tagCatalogIdentity(tagCatalog)}`,
        `registry_sha256=${tagCatalog.registrySha256}`,
        promptTextContract === LEGACY_TAG_PROMPT_TEXT_CONTRACT
            ? '只允许输出下列 active 概念的中文首选标签；ID 用于消歧，不得自造标签或输出同义词。'
            : '只能选择以下已启用概念的中文首选标签。ID 用于区分概念；不要创建新标签，也不要改用同义词。'
    ];
    let currentFacetId = null;
    for (const concept of activeConcepts) {
        if (concept.facet !== currentFacetId) {
            currentFacetId = concept.facet;
            lines.push(`[${currentFacetId}]`);
        }
        lines.push([
            concept.id,
            preferredTag(concept),
            compactText(concept.definition),
            compactText(concept.scopeNote)
        ].join('|'));
    }
    return `${lines.join('\n')}\n`;
}

function createTagRules(options = {}) {
    const tagCatalog = options.tagCatalog || (options.registryPath
        ? tagCatalogApi.loadTagCatalog(options.registryPath)
        : tagCatalogApi.loadTagCatalog());
    tagCatalogApi.registryData(tagCatalog);
    if (!/^[a-f0-9]{64}$/.test(String(tagCatalog.registrySha256 || ''))) {
        throw new Error('标签规则需要提供格式有效的词表文件 SHA。');
    }

    const activeConcepts = tagCatalog.concepts.filter(concept => concept.status === 'active');
    const byPreferredTag = new Map();
    for (const concept of activeConcepts) {
        const tag = preferredTag(concept);
        if (byPreferredTag.has(tag)) {
            throw new Error(`已启用概念的中文首选标签在词表中重复：${tag}`);
        }
        byPreferredTag.set(tag, concept);
    }
    const tagPromptText = buildTagPromptText(tagCatalog);
    const allowedTags = new Set(byPreferredTag.keys());
    const taskTags = new Set(activeConcepts.filter(concept => concept.facet === 'task').map(preferredTag));
    const methodTags = new Set(activeConcepts.filter(concept => concept.facet === 'method').map(preferredTag));

    function resolveCurrentTag(value, facet) {
        if (typeof value !== 'string') return null;
        const tag = value.trim();
        const concept = byPreferredTag.get(tag);
        if (!concept || (facet && concept.facet !== facet)) return null;
        return structuredClone(concept);
    }

    function resolveLegacyTag(value, facet) {
        if (facet === 'method' && String(value || '').trim().replace(/^#/, '') === '端到端') {
            const historicalMethod = activeConcepts.find(
                concept => concept.id === 'method.end-to-end-learning'
            );
            return historicalMethod ? structuredClone(historicalMethod) : null;
        }
        const matchingConcepts = tagCatalogApi.resolveLabelCandidates(tagCatalog, value, facet)
            .filter(concept => concept.status === 'active');
        return matchingConcepts.length === 1 ? matchingConcepts[0] : null;
    }

    function validateTagSelection(selection = {}) {
        const rawTags = Array.isArray(selection.tags) ? selection.tags : [];
        const errors = [];
        if (rawTags.length < 3 || rawTags.length > 5) errors.push('标签总数必须为 3–5 个。');
        const concepts = rawTags.map(tag => resolveCurrentTag(tag));
        rawTags.forEach((tag, index) => {
            if (!concepts[index]) errors.push(`标签不是词表中已启用概念的中文首选名称：${String(tag)}`);
        });
        const selectedConceptIds = concepts.filter(Boolean).map(concept => concept.id);
        if (new Set(selectedConceptIds).size !== selectedConceptIds.length) errors.push('标签列表包含重复概念。');

        const primaryTaskConcept = resolveCurrentTag(selection.primaryTaskTag, 'task');
        const primaryMethodConcept = resolveCurrentTag(selection.primaryMethodTag, 'method');
        if (!primaryTaskConcept) errors.push('主任务标签必须使用词表中已启用任务概念的中文首选名称。');
        if (!primaryMethodConcept) errors.push('主方法标签必须使用词表中已启用方法概念的中文首选名称。');
        if (primaryTaskConcept && !selectedConceptIds.includes(primaryTaskConcept.id)) errors.push('主任务标签必须出现在完整标签列表中。');
        if (primaryMethodConcept && !selectedConceptIds.includes(primaryMethodConcept.id)) errors.push('主方法标签必须出现在完整标签列表中。');
        if (primaryTaskConcept && selectedConceptIds.some(id => tagCatalogApi.ancestors(tagCatalog, id).includes(primaryTaskConcept.id))) {
            errors.push('主任务标签必须是所选任务中最具体的概念。');
        }
        if (selectedConceptIds.length && tagCatalogApi.pruneAncestors(tagCatalog, selectedConceptIds).length !== selectedConceptIds.length) {
            errors.push('标签不能同时包含上级概念及其下级概念。');
        }

        // 任务类标签须有 1–3 个，其中一个是主任务，次任务最多两个。
        // 标签总数的 3–5 个限制仍单独检查，不能代替任务类标签的数量要求。
        const taskConcepts = concepts.filter(concept => concept && concept.facet === 'task');
        if (taskConcepts.length < 1 || taskConcepts.length > 3) {
            const taskTagList = taskConcepts.map(preferredTag).join(' ');
            errors.push(`任务标签须有 1–3 个，其中主任务为 1 个，次任务不超过 2 个；`
                + `当前 ${taskConcepts.length} 个${taskTagList ? `: ${taskTagList}` : ''}`);
        }

        // 词表存在下级概念不证明本篇属于该任务。所选父子概念的硬检查在上方保留。
        const specificityWarning = null;

        return {
            valid: errors.length === 0,
            errors: [...new Set(errors)],
            registryVersion: tagCatalogApi.tagCatalogIdentity(tagCatalog),
            registrySha256: tagCatalog.registrySha256,
            primaryTaskId: primaryTaskConcept?.id || null,
            primaryMethodId: primaryMethodConcept?.id || null,
            conceptIds: errors.length ? [] : selectedConceptIds,
            specificityWarning
        };
    }

    function describeTagHierarchyConflicts(selection = {}) {
        const rawTags = Array.isArray(selection?.tags) ? selection.tags : [];
        const resolved = rawTags.map(tag => resolveCurrentTag(tag)).filter(Boolean);
        const byId = new Map(resolved.map(concept => [concept.id, concept]));
        const uniqueConcepts = [...byId.values()];
        const primaryTaskConcept = resolveCurrentTag(selection?.primaryTaskTag, 'task');
        const primaryMethodConcept = resolveCurrentTag(selection?.primaryMethodTag, 'method');

        const conflicts = [];
        for (const descendant of uniqueConcepts) {
            const ancestorIds = tagCatalogApi.ancestors(tagCatalog, descendant.id);
            for (const ancestorId of ancestorIds) {
                const ancestor = byId.get(ancestorId);
                if (!ancestor) continue;
                conflicts.push({
                    ancestorId: ancestor.id,
                    ancestorTag: preferredTag(ancestor),
                    descendantId: descendant.id,
                    descendantTag: preferredTag(descendant),
                    isPrimaryTaskAncestor: Boolean(primaryTaskConcept && primaryTaskConcept.id === ancestor.id),
                    isPrimaryMethodAncestor: Boolean(primaryMethodConcept && primaryMethodConcept.id === ancestor.id)
                });
            }
        }
        if (!conflicts.length) {
            return { conflicts: [], guidance: '' };
        }
        const details = conflicts.map(item => {
            const pair = `上级概念 ${item.ancestorId}（${item.ancestorTag}）与下级概念 ${item.descendantId}（${item.descendantTag}）冲突`;
            if (item.isPrimaryTaskAncestor) {
                return `${pair}，不能同时选入 conceptIds；如保留更具体的 ${item.descendantId}（${item.descendantTag}），须移除 ${item.ancestorId}（${item.ancestorTag}）并将 primaryTaskId 改为 ${item.descendantId}（父级展示路径由程序自动推导）；如仅保留上位任务，须移除 ${item.descendantId}（${item.descendantTag}）`;
            }
            if (item.isPrimaryMethodAncestor) {
                return `${pair}，不能同时选入 conceptIds；如保留更具体的 ${item.descendantId}（${item.descendantTag}），须移除 ${item.ancestorId}（${item.ancestorTag}）并将 primaryMethodId 改为 ${item.descendantId}；如仅保留上位方法，须移除 ${item.descendantId}（${item.descendantTag}）`;
            }
            return `${pair}，不能同时选入 conceptIds；请只保留二者之一（如适用更具体概念则移除 ${item.ancestorId}（${item.ancestorTag}））`;
        });
        const prunedCount = tagCatalogApi.pruneAncestors(tagCatalog, uniqueConcepts.map(concept => concept.id)).length;
        const countNote = prunedCount < 3
            ? '；移除冲突概念后若总数不足 3 个，须从原文有据的其他维度补足至 3–5 个'
            : '';
        return {
            conflicts,
            guidance: `${details.join('；')}${countNote}。`
        };
    }

    return Object.freeze({
        tagCatalog: tagCatalog,
        registryVersion: tagCatalogApi.tagCatalogIdentity(tagCatalog),
        registrySha256: tagCatalog.registrySha256,
        projection: tagPromptText,
        projectionSha256: sha256(tagPromptText),
        projectionContract: TAG_PROMPT_TEXT_CONTRACT,
        selectionContract: TAG_SELECTION_CONTRACT,
        flatCompatContract: TAG_FLAT_COMPAT_CONTRACT,
        allowedTags,
        taskTags,
        methodTags,
        resolveCurrentTag,
        resolveLegacyTag,
        validateTagSelection,
        describeTagHierarchyConflicts
    });
}

// Advisory source locators. Absence from this small vocabulary cannot invalidate
// a verified tag. In particular the title alone is never contribution evidence.
function tagEvidenceLocations(source, selection) {
    const checks = {
        'artifact.benchmark': /\b(?:we (?:introduce|propose|construct|develop|present|release)|our new)\b.{0,120}\bbenchmark\b/i,
        'artifact.dataset': /\bwe (?:introduce|collect|construct|build|release|curate)\b.{0,120}\b(?:dataset|corpus)\b/i,
        'setting.real-time': /(?:\b(?:latency|throughput|RTF|real.time factor)\b.{0,100}\d|\d[\d.]*\s*ms\b).{0,120}(?:CPU|GPU|RTX|A100|H100|Ryzen)|(?:CPU|GPU|RTX|Ryzen|A100|H100).{0,120}(?:\d[\d.]*\s*ms\b|RTF\s*[=:]?\s*\d)/i,
        'task.asr': /\b(?:we (?:train|develop|propose|fine.tune)|our)\b.{0,80}\b(?:ASR|speech recognition|recognizer)\b/i,
        'task.target-speaker': /\btarget (?:speaker|speech|voice)\b.{0,80}\b(?:extract|enrollment|reference|direction)\w*/i,
        'task.av-speech-separation': /\b(?:blind|visual|audio.visual)\b.{0,80}\b(?:speech|speaker) separation\b/i
    };
    const body = String(source).split('\n');
    const selected = new Set(selection.conceptIds);
    const findings = [];
    for (const [id, pattern] of Object.entries(checks)) {
        const lines = [];
        for (let i=1; i<body.length && lines.length<4; i++) {
            if (pattern.test(body[i]) && !/\b(?:future work|we plan|will be|we hope)\b/i.test(body[i])) lines.push(i+1);
        }
        if (selected.has(id) || lines.length) findings.push({ id, selected:selected.has(id), lines,
            review: selected.has(id) !== Boolean(lines.length) });
    }
    return { sourceSha256:sha256(source), findings };
}

let defaultTagRules;
function getDefaultTagRules() {
    if (!defaultTagRules) defaultTagRules = createTagRules();
    return defaultTagRules;
}

module.exports = {
    isCurrentTagPromptTextContract,
    TAG_PROMPT_TEXT_CONTRACT,
    LEGACY_TAG_PROMPT_TEXT_CONTRACT,
    TAG_SELECTION_CONTRACT,
    LEGACY_TAG_SELECTION_CONTRACT,
    TAG_FLAT_COMPAT_CONTRACT,
    LEGACY_TAG_FLAT_COMPAT_CONTRACT,
    DEFAULT_REGISTRY_PATH,
    buildTagPromptText,
    tagEvidenceLocations,
    isSupportedTagSelectionContract,
    createTagRules,
    getDefaultTagRules
};
