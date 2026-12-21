'use strict';
process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const parser = require('../scripts/lib/reader-author-parser');

const sha = value => crypto.createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
const PDF_SHA = 'a'.repeat(64);
const SOURCE_EVIDENCE = 'Alice Brown1, Bob White2\n1 University Alpha, Exampleland\n2 University Beta, Exampleland\nAbstract\nExample body.';
function evidence(overrides = {}) {
    const text = overrides.sourceEvidence ?? SOURCE_EVIDENCE;
    const sourceEvidenceSha256 = sha(text);
    return {
        contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V3,
        mode: 'markers',
        pdfSha256: PDF_SHA,
        sourceEvidence: text,
        sourceEvidenceSha256,
        sourceDomSha256: sha(`${PDF_SHA}:${sourceEvidenceSha256}`),
        authors: [
            { name: 'Alice Brown', affiliations: ['University Alpha, Exampleland'] },
            { name: 'Bob White', affiliations: ['University Beta, Exampleland'] }
        ],
        ...overrides
    };
}
function details(readerAuthors) {
    return { source: 'pdf', analysisSource: 'pdf', readerAuthors, text: `${SOURCE_EVIDENCE}\nmore source text` };
}
function paper(authors) { return { arxivId: '2612.99999v1', authors }; }

test('元数据含 \\maketitle 污染且封存 PDF 首页 v3 证据完整时采用 PDF 姓名与机构', () => {
    const input = paper(['Alice Brown', 'J. J. Morgado-Vega', 'Esteban \\maketitle']);
    const ev = evidence({
        sourceEvidence: 'Alice Brown1, J.J. Morgado-Vega1, Esteban Feuerstein2\n1 University Alpha, Exampleland\n2 University Beta, Exampleland\nAbstract\nExample body.',
        authors: [
            { name: 'Alice Brown', affiliations: ['University Alpha, Exampleland'] },
            { name: 'J.J. Morgado-Vega', affiliations: ['University Alpha, Exampleland'] },
            { name: 'Esteban Feuerstein', affiliations: ['University Beta, Exampleland'] }
        ]
    });
    assert.equal(parser.validatePdfPage1AuthorEvidence(ev), true);
    const result = parser.resolveApiReaderAuthors(input, details(ev));
    assert.deepEqual(result.authors, ev.authors);
    assert.equal(result.identity.authors[2].nameBinding.sourceKind, 'pdf_text');
    assert.equal(result.identity.authors[2].affiliationBindings[0].sourceKind, 'pdf_text');
    assert.match(result.identity.metadataSha256, /^[a-f0-9]{64}$/);
});

test('正常元数据与 PDF 姓名一致时行为不变', () => {
    const input = paper(['Alice Brown', 'Bob White']);
    const result = parser.resolveApiReaderAuthors(input, details(evidence()));
    assert.deepEqual(result.authors, evidence().authors);
});

test('PDF 首页证据不完整或姓名未出现在证据原文时仍回退旧策略，不采用污染元数据', t => {
    t.mock.method(console, 'warn', () => {});
    const input = paper(['Alice Brown', 'Bob \\maketitle']);
    const missingInEvidence = evidence({ sourceEvidence: 'Alice Brown1\n1 University Alpha, Exampleland\nAbstract\nExample body.' });
    const fallback = parser.resolveApiReaderAuthors(input, details(missingInEvidence));
    assert.ok(fallback.authors.some(author => author.name.includes('\\maketitle')));
    assert.ok(fallback.authors.every(author => author.affiliations.every(value => /^机构信息未/.test(value))));
    const badHash = evidence({ sourceEvidenceSha256: 'b'.repeat(64) });
    assert.equal(parser.validatePdfPage1AuthorEvidence(badHash), false);
    const badResult = parser.resolveApiReaderAuthors(input, details(badHash));
    assert.ok(badResult.authors.some(author => author.name.includes('\\maketitle')));
    const v2 = { ...evidence(), contract: parser.PDF_PAGE1_AUTHOR_CONTRACT_V2 };
    const noV3 = parser.resolveApiReaderAuthors(input, details(v2));
    assert.ok(noV3.authors.some(author => author.name.includes('\\maketitle')));
});
