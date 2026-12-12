'use strict';
const { compareResourceAttribution } = require('./reader-resource-binding');
const signals = {code:'hasCodeFiles',model:'hasWeightFiles',dataset:'hasDatasetFiles'};

// A repository tree is evidence about one address at one point in time.
// Never promote a citation or a repository's dependency to an author's artifact.
function publicationFacts(resource, probes = [], options = {}) {
    const urls = new Set([resource.originalUrl, resource.finalUrl].filter(Boolean));
    const matches = probes.filter(p => p && [p.url,p.canonicalUrl,p.originalUrl].some(u => urls.has(u)));
    const probe = matches.length === 1 && matches[0].ok === true ? matches[0] : null;
    const reachable = resource.availability === 'available';
    const files = Object.keys(signals).filter(k => probe?.[signals[k]] === true);
    const limited = !!probe && (probe.treeTruncated === true || probe.fileListingStatus === 'partial');
    const gated = probe?.gated === true || probe?.privateRepo === true;
    const placeholder = !!probe && !limited && probe.placeholderSuspected === true && files.length === 0;
    const owner = resource.type === 'third_party' ? 'third_party' : 'author';
    const attribution = options.sourceText && resource.origin === 'paper_source'
        ? compareResourceAttribution({ ...options, resource, probe }) : null;
    const disputed = attribution?.review === 'attribution-change' ||
        attribution?.mentions.some(m => m.deferred || (m.third && owner === 'author'));
    const status = !reachable ? 'unavailable' : disputed ? 'review' : owner === 'third_party' ? 'third_party'
        : gated ? 'restricted' : placeholder ? 'placeholder' : resource.type === 'demo' ? 'demo'
        : files.includes(resource.type) ? 'files-observed' : 'unknown';
    return { url: resource.originalUrl, type: resource.type, owner, reachable, files,
        probeOk: !!probe, observedAt: probe?.checkedAt ?? options.observedAt ?? null,
        version: probe?.revision ?? null, license: probe?.spdxLicense || null,
        limited, gated, placeholder, status, attribution };
}
module.exports = { publicationFacts };
