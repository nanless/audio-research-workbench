'use strict';
const { compareResourceAttribution, classifyRepositoryHostFacets, hasNotReleasedContext, THIRD_PARTY_RESOURCE } = require('./reader-resource-binding');
const signals = {code:'hasCodeFiles',model:'hasWeightFiles',dataset:'hasDatasetFiles'};
const LIMITED_LISTING_STATUSES = new Set(['partial', 'truncated', 'rate_limited', 'failed', 'html_fallback']);

function normalizedProbeUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return '';
    return require('./public-resource-probe').normalizeArtifactProbeUrl(raw) || raw;
}

function linkedProbeMatchesFacet(lp, type) {
    if (!lp || typeof lp !== 'object') return false;
    if (lp.platform === 'huggingface') return lp.resourceKind === type;
    if (lp.platform === 'zenodo') return type === 'model' || type === 'dataset';
    return false;
}

// A release sentence can precede both URLs, outside either URL's local clause.
// Keep the continuous source span for review. Never infer ownership from the file list.
function pairedModelRelease(source, url, mention) {
    if (!/^https:\/\/huggingface\.co\/[^/]+\/[^/]+$/.test(url)
        || !classifyRepositoryHostFacets(url)?.includes('model')) return null;
    const start = Math.max(0, mention.start - 2400);
    const window = source.slice(start, mention.start + url.length + 400);
    const links = /https:\/\/huggingface\.co\/([\w.-]+)\/[\w.-]*[\w-](?=[ \t\r\n]|\.(?:\s|$)|$)/g;
    const candidates = [...window.matchAll(links)];
    const index = candidates.findIndex(m => start + m.index === mention.start && m[0] === url);
    if (index < 0) return null;
    for (const left of [index - 1, index]) {
        const a = candidates[left], b = candidates[left + 1];
        if (!a || !b || a[1] !== b[1] || a[0] === b[0]) continue;
        const other = left === index ? b : a;
        if (!classifyRepositoryHostFacets(other[0])?.includes('model')) continue;
        const join = window.slice(a.index + a[0].length, b.index);
        const lead = window.slice(0, a.index);
        // Require the complete release sentence. "We use both released models" cites a dependency.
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
        return quote;
    }
    return null;
}

// A repository tree is evidence about one address at one point in time.
// Never promote a citation or a repository's dependency to an author's artifact.
function publicationFacts(resource, probes = [], options = {}) {
    const rawUrls = new Set([resource.originalUrl, resource.finalUrl].filter(Boolean));
    const normUrls = new Set([...rawUrls].map(normalizedProbeUrl).filter(Boolean));
    const matches = probes.filter(p => p && [p.url, p.canonicalUrl, p.originalUrl].some(u => {
        if (!u) return false;
        if (rawUrls.has(u)) return true;
        const nk = normalizedProbeUrl(u);
        return Boolean(nk && normUrls.has(nk));
    }));
    const probe = matches.length === 1 && matches[0].ok === true ? matches[0] : null;
    const reachable = resource.availability === 'available';
    const files = Object.keys(signals).filter(k => probe?.[signals[k]] === true);
    const limited = !!probe && (probe.treeTruncated === true || LIMITED_LISTING_STATUSES.has(probe.fileListingStatus));
    const gated = probe?.gated === true || probe?.privateRepo === true;
    const placeholder = !!probe && !limited && probe.placeholderSuspected === true && files.length === 0;
    const owner = resource.type === 'third_party' ? 'third_party' : 'author';
    const attribution = options.sourceText && resource.origin === 'paper_source'
        ? compareResourceAttribution({ ...options, resource, probe }) : null;
    if (owner === 'third_party' && attribution?.review === 'ambiguous' && files.includes('model')
        && probe.platform === 'huggingface' && probe.resourceKind === 'model'
        && attribution.observed.includes('model') && attribution.mentions.length === 1 && !attribution.mentions[0].third) {
        const evidence = pairedModelRelease(options.sourceText, resource.originalUrl, attribution.mentions[0]);
        if (evidence) {
            attribution.releaseEvidence = evidence;
            attribution.review = 'paired-model-release';
        }
    }
    const disputed = attribution?.review === 'paired-model-release' || attribution?.review === 'attribution-change' ||
        attribution?.mentions.some(m => owner === 'author' && (m.deferred || m.third));
    let observedVia = null;
    let linkedUrl = null;
    let status;
    if (!reachable) {
        status = 'unavailable';
    } else if (disputed) {
        status = 'review';
    } else if (owner === 'third_party') {
        status = 'third_party';
    } else if (gated) {
        status = 'restricted';
    } else if (placeholder) {
        status = 'placeholder';
    } else if (resource.type === 'demo') {
        status = 'demo';
    } else if (files.includes(resource.type)) {
        status = 'files-observed';
    } else if (['model', 'dataset'].includes(resource.type)
        && probe?.platform === 'github' && probe.ok === true) {
        const linked = Array.isArray(probe.linkedArtifactProbes)
            ? probe.linkedArtifactProbes.filter(lp => lp && typeof lp === 'object')
            : [];
        const observedLinked = linked.find(lp => lp.ok === true
            && lp.gated !== true
            && lp.privateRepo !== true
            && lp[signals[resource.type]] === true);
        if (observedLinked) {
            status = 'files-observed';
            observedVia = 'readme-linked-artifact';
            linkedUrl = observedLinked.canonicalUrl || observedLinked.url || null;
        } else if (linked.some(lp => linkedProbeMatchesFacet(lp, resource.type)
            && (lp.gated === true || lp.privateRepo === true))) {
            status = 'restricted';
        } else if (linked.some(lp => lp.ok !== true)) {
            status = 'unknown';
        } else if (!limited && probe.hasCodeFiles === true && probe.readmeLinkedChecked === true) {
            status = 'not-observed';
        } else {
            status = 'unknown';
        }
    } else if (['code', 'model', 'dataset'].includes(resource.type)
        && probe && probe.ok === true && !limited
        && (probe.platform === 'huggingface' || probe.platform === 'zenodo'
            || (probe.platform === 'github' && resource.type === 'code'))) {
        status = 'not-observed';
    } else if (['code', 'model', 'dataset'].includes(resource.type)
        && !probe && matches.length === 0 && rawUrls.size > 0
        && ![...rawUrls].some(u => require('./public-resource-probe').isSupportedArtifactProbeUrl(u))) {
        status = 'unverified-host';
    } else {
        status = 'unknown';
    }
    return { url: resource.originalUrl, type: resource.type, owner, reachable, files,
        probeOk: !!probe, observedAt: probe?.checkedAt ?? options.observedAt ?? null,
        version: probe?.revision ?? null, license: probe?.spdxLicense || null,
        limited, gated, placeholder, status,
        ...(observedVia ? { observedVia, linkedUrl } : {}),
        attribution };
}
module.exports = { publicationFacts };
