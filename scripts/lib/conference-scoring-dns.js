'use strict';

// 仅为会议评分前已确认连接失败的原始模型地址核验两方 DNS 应答与固定公网地址。
const dns = require('node:dns').promises;
const net = require('node:net');
const { isDeepStrictEqual: same } = require('node:util');
const { assertNoDuplicateJsonKeys } = require('./strict-json');
const { selectValidatedPublicIp } = require('./public-network-policy');
const HOST = 'huggingface.co';
const QUERIES = ['https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query'].flatMap(base =>
    ['A', 'AAAA'].map(type => ({ url: base + '?name=' + HOST + '&type=' + type, type: type === 'A' ? 1 : 28 })));
const MAX = 32768;
function need(condition) {
    if (!condition) throw new Error('会议模型同址重探未取得完整且一致的公网 DNS 证据');
}
function keys(data, names) {
    need(data && typeof data === 'object' && same(Object.keys(data).sort(), names.slice().sort()));
}
function ticket(value) {
    need(Number.isSafeInteger(value) && value > 0 && value <= Date.now());
    return value;
}
function sameHost(name) {
    return typeof name === 'string' && [HOST, HOST + '.'].includes(name.toLowerCase());
}
function modelEndpoints(url) {
    const parsed = require('./public-resource-probe').parseValidHuggingFaceResourceUrl(url);
    need(parsed?.kind === 'model' && parsed.canonicalUrl === url && new URL(url).hostname === HOST);
    return [url, parsed.apiUrl];
}
function publicSet(values) {
    need(Array.isArray(values) && values.length > 0 && values.length <= 64);
    // Reject even proxy fake addresses, including when all answers are alike.
    return selectValidatedPublicIp(values, { proxyEnabled: false }).addresses;
}
function negativeTtl(r) {
    need(typeof r.data === 'string' && r.data.length < 1024);
    const fields = r.data.trim().split(/\s+/);
    need(fields.length === 7);
    for (const domain of fields.slice(0, 2)) {
        need(domain.length <= 254 && domain.endsWith('.') && domain.slice(0,-1).split('.')
            .every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)));
    }
    need(fields.slice(2).every(item => /^(?:0|[1-9]\d{0,9})$/.test(item) && Number(item) <= 4294967295));
    need(Number(fields[6]) > 0);
    return Math.min(r.TTL, Number(fields[6]));
}
function inspectAnswers(records, earliest) {
    need(Array.isArray(records) && records.length === QUERIES.length);
    let expires = Infinity;
    const groups = records.map((record, i) => {
        const query = QUERIES[i];
        keys(record, ['url','started','received','raw']);
        need(record.url === query.url && ticket(record.started) >= earliest &&
            ticket(record.received) >= record.started && typeof record.raw === 'string' &&
            Buffer.byteLength(record.raw) <= MAX);
        assertNoDuplicateJsonKeys(record.raw);
        const data = JSON.parse(record.raw);
        need(data.Status === 0 && data.TC === false && data.CD === false &&
            Array.isArray(data.Question) && data.Question.length === 1 &&
            sameHost(data.Question[0].name) && data.Question[0].type === query.type);
        // A positive AAAA response or a direct authoritative NODATA answer.
        // Reject aliases; do not follow DNS CNAME/DNAME chains or use glue.
        for (const k of ['Additional','Authority']) {
            if (!Object.hasOwn(data, k)) continue;
            need(Array.isArray(data[k]) && data[k].every(r => k === 'Authority'
                && r.type === 6 && sameHost(r.name)));
        }
        const rows = Object.hasOwn(data,'Answer') ? data.Answer : [];
        need(Array.isArray(rows) && rows.length <= 64);
        if (rows.length) need(!data.Authority?.length);
        const addresses = [];
        if (!rows.length) need(query.type === 28 && data.Authority?.length === 1);
        for (const r of rows.length ? rows : data.Authority) {
            need(sameHost(r.name) && Number.isSafeInteger(r.TTL) && r.TTL >= 1 && r.TTL <= 2147483647);
            expires = Math.min(expires, record.started + 1000 * (rows.length ? r.TTL : negativeTtl(r)));
            if (rows.length) {
                need(r.type === query.type && net.isIP(r.data) === (query.type === 1 ? 4 : 6));
                addresses.push(r.data);
            }
        }
        return addresses.length ? publicSet(addresses).sort() : [];
    });
    // CDN answers may be ordered or balanced differently. Verify every
    // answer, but only pin an IPv4 address explicitly returned by both.
    const addresses = groups[0].filter(ip => groups[2].includes(ip));
    need(addresses.length > 0);
    const ready = Math.max(...records.map(r => r.received));
    need(ready < expires);
    return { addresses, ready, expires };
}
function checkProof(proof, url, earliest, finish) {
    ticket(earliest); ticket(finish);
    const endpoints = modelEndpoints(url);
    keys(proof, ['responses','system','pin','requests']);
    const { addresses, ready, expires } = inspectAnswers(proof.responses, earliest);
    const system = publicSet(proof.system);
    need(proof.pin === addresses[0] && !system.includes(proof.pin));
    need(Array.isArray(proof.requests) && proof.requests.length === endpoints.length);
    let last = ready;
    for (const [i,row] of proof.requests.entries()) {
        keys(row, ['url','at','address','status']);
        need(row.url === endpoints[i] && row.address === proof.pin && row.status === 200 &&
            ticket(row.at) >= last && row.at <= finish && row.at < expires);
        last = row.at;
    }
}
async function probeModel(url, earliest, recordEvidence) {
    const session = { started:Date.now(), url, responses:[], requests:[] };
    try {
        return await collectModel(url, earliest, session);
    } catch (err) {
        if (recordEvidence) recordEvidence({ ...session, ended:Date.now(), failed:true,
            code: /^[A-Z0-9_]{1,64}$/.test(err.code || '') ? err.code : 'UNVERIFIED_DNS_OR_TRANSPORT' });
        throw err;
    }
}
async function collectModel(url, earliest, session) {
    const endpoints = modelEndpoints(url);
    const probe = require('./public-resource-probe');
    const system = publicSet((await dns.lookup(HOST, { all:true, verbatim:false })).map(r => r.address));
    session.system = system;
    const results = await Promise.allSettled(QUERIES.map(async q => {
        const started = Date.now();
        const response = await probe.requestPinnedPublicHttps(q.url, {
            headers:{ Accept:'application/dns-json' }, method:'GET', timeoutMs:10000, maxBytes:MAX
        }, { validateUrlImpl: async (raw, options) => {
            need(raw === q.url && options?.proxyEnabled === true);
            const parsed = await probe.validatePublicHttpUrl(raw, { proxyEnabled:true });
            need(parsed.href === q.url && parsed.validationMode === 'global');
            return parsed;
        } });
        need(response.status === 200);
        const raw = new TextDecoder('utf-8', { fatal:true }).decode(await response.arrayBuffer());
        return { url:q.url, started, received:Date.now(), raw };
    }));
    session.responses = results.map((r,i) => r.status === 'fulfilled' ? r.value :
        { url:QUERIES[i].url, failed:true, code:/^[A-Z0-9_]{1,64}$/.test(r.reason?.code || '') ? r.reason.code : 'FAILED' });
    const failure = results.find(r => r.status === 'rejected');
    if (failure) throw failure.reason;
    const responses = session.responses;
    const { addresses, ready, expires } = inspectAnswers(responses, earliest);
    const pin = addresses[0];
    need(!system.includes(pin));
    session.pin = pin;
    const requests = session.requests;
    const proof = { responses, system, pin, requests };
    const validateUrlImpl = async (target, options) => {
        need(options?.proxyEnabled === true && target === endpoints[requests.length] && Date.now() < expires);
        const validated = await probe.validatePublicHttpUrl(target, {
            proxyEnabled:true, lookupImpl:async name => {
                need(name === HOST);
                // All system and resolver addresses must remain globally routable.
                return addresses.concat(system).map(address => ({ address, family:net.isIP(address) }));
            }
        });
        need(validated.validationMode === 'global' && validated.validatedAddress === pin &&
            validated.validatedHostname === HOST && validated.href === target &&
            Date.now() >= ready && Date.now() < expires);
        return validated;
    };
    const requestImpl = async (target, options) => {
        need(target === endpoints[requests.length] && (options.method ?? 'GET') === 'GET');
        const at = Date.now();
        const result = await probe.requestPinnedPublicHttps(target, options, { validateUrlImpl });
        requests.push({ url:target, at, address:pin, status:result.status });
        return result;
    };
    const opts = { validateUrlImpl, requestImpl, maxTransientRetries:0 };
    const urlResult = await probe.verifyApiReaderResourceUrl(url, opts);
    const listing = urlResult.status === 200 && urlResult.availability === 'available'
        ? await probe.probeHuggingFaceResourceMetadata(url, opts) : null;
    return { proof, urlResult, listing };
}
module.exports = { probeModel, checkProof };
