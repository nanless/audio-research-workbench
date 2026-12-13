'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ledger = require('../../scripts/lib/conference-source-ledger');
const sha = ledger.sha256;

// 单元测试只替换已认证台账的查找位置。预期摘要由原始测试输入确定，不读待验文件，也不构造 receipt。
function ledgerFixture(t, directory) {
    const members = new Map();
    const root = path.join(directory, 'generation-' + sha('isolated generation'));
    let serial = 0;
    const authority = require('../../scripts/lib/historical-conference-ledger');
    t.mock.method(authority, 'loadAuthority', (actual, conference) => {
        assert.equal(actual, root);
        assert.equal(conference, 'emnlp-2026');
        return ledger.loadLedgerHandle(path.join(directory, 'ledger-' + serial + '.json'));
    });
    function bundle(num, title, overrides = {}) {
        const value = '2026.findings-emnlp.' + num;
        const identity = { type: 'conference-paper-id', value };
        const name = 'emnlp-2026-2026/conference-paper-id--' + value;
        const target = path.join(root, name);
        const url = 'https://aclanthology.org/' + value;
        const metadata = { title, year: 2026, conferenceId: 'emnlp-2026', id: value,
            recordUrl: url + '/', pdfUrl: url + '.pdf', doi: '10.18653/v1/' + value, identity, ...overrides };
        const files = { metadata: JSON.stringify(metadata), pdf: '%PDF-1.4\n' + num + '\n%%EOF\n',
            text: title, artifacts: '{}' };
        const at = '2026-12-01T00:00:00.000Z';
        const member = { identity, availability: {}, status: { state: 'verified', updatedAt: at,
            reason: 'fixture', evidence: [] } };
        for (const [kind, bytes] of Object.entries(files)) {
            const relative = name + '/' + ({ metadata: 'metadata.json', pdf: 'pdf.pdf',
                text: 'text.txt', artifacts: 'artifacts.json' })[kind];
            member[kind + 'File'] = relative;
            member[kind + 'Sha256'] = sha(bytes);
            member.availability[kind] = 'present';
            member.status.evidence.push({ kind, sha256: sha(bytes) });
        }
        const derived = { extractor: 'fixture', version: '1', inputSha256: member.pdfSha256 };
        member.provenance = { metadata: { kind: 'official-metadata', locator: url + '/', retrievedAt: at },
            pdf: { kind: 'official-pdf', locator: url + '.pdf', retrievedAt: at }, text: derived, artifacts: derived };
        members.set(value, member);
        const original = ledger.createLedger({ id: 'emnlp-2026', year: 2026 }, [...members.values()]);
        ledger.writeLedger(path.join(directory, 'ledger-' + (++serial) + '.json'), original);
        fs.mkdirSync(target, { recursive: true });
        for (const [kind, bytes] of Object.entries(files)) fs.writeFileSync(path.join(root, member[kind + 'File']), bytes);
        return target;
    }
    return { root, bundle };
}
module.exports = { ledgerFixture };
