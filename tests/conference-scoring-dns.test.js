'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const service = require('../scripts/lib/conference-scoring-dns');
const probe = require('../scripts/lib/public-resource-probe');
const url = 'https://huggingface.co/lab/name';
const api = 'https://huggingface.co/api/models/lab/name';
const name = 'huggingface.co.';
const A = '1.1.1.1', B = '8.8.8.8', C = '9.9.9.9', v6 = '2606:4700:4700::1111';
const earliest = Date.now() - 60000, start = earliest + 10000;
const active = t => {
    const providers = ['https://dns.google/resolve','https://cloudflare-dns.com/dns-query'];
    const responses = providers.flatMap((base,i) => [1,28].map(type => {
        const ips = type === 1 ? i ? [B,C] : [A,B] : [v6];
        const raw = JSON.stringify({ Status:0, CD:false, TC:false, Question:[{ name,type }],
            Answer:ips.map(data => ({ name,type,data,TTL:5 })) });
        return { url:base+'?name=huggingface.co&type='+(type===1?'A':'AAAA'), started:t, received:t+10, raw };
    }));
    return { responses, system:[C], pin:B, requests:[url,api].map((target,i) =>
        ({ url:target, at:t+50+i*20, address:B, status:200 })) };
};
const inspect = record => service.checkProof(record,url,earliest,Date.now());
function edit(record,i,fn) {
    const body = JSON.parse(record.responses[i].raw);
    fn(body);
    record.responses[i].raw = JSON.stringify(body);
}
function noIpv6(record, data = 'ns1.example.org. hostmaster.example.org. 1 60 10 120 1') {
    for (const i of [1,3]) edit(record,i,body => {
        delete body.Answer;
        body.Authority = [{name,type:6,TTL:30,data}];
    });
}
test('cold replay binds both historical request times, not the current address or an unshared A', () => {
    const x = active(start);
    inspect(x); noIpv6(x); inspect(x);
    x.requests[1].at = start+1000;
    assert.throws(()=>inspect(x));
});
for (const [condition, mutate] of [
    ['missing server', x=>x.responses.pop()],
    ['missing family', x=>x.responses[1]=x.responses[0]],
    ['extra provider', x=>x.responses.push(x.responses[1])],
    ['different endpoint', x=>x.responses[2].url+='&retry=1'],
    ['duplicate key', x=>x.responses[0].raw=x.responses[0].raw.replace('"Status":0','"Status":0,"Status":0')],
    ['wrong domain', x=>edit(x,1,y=>y.Question[0].name='evil.example')],
    ['alias', x=>edit(x,3,y=>y.Answer.push({name,type:5,TTL:1,data:'alias.example'}))],
    ['additional record', x=>edit(x,2,y=>y.Additional=[y.Answer[0]])],
    ['private unselected answer', x=>edit(x,0,y=>y.Answer[0].data='10.0.0.1')],
    ['reserved IPv6', x=>edit(x,1,y=>y.Answer[0].data='::1')],
    ['contradictory family', x=>edit(x,1,y=>y.Answer[0].data=A)],
    ['missing AAAA data', x=>edit(x,3,y=>delete y.Answer)],
    ['missing A data', x=>edit(x,0,y=>delete y.Answer)],
    ['incomplete SOA', x=>noIpv6(x,'ns.example. test.example. 1')],
    ['SOA with negative lifetime', x=>noIpv6(x,'ns.example. test.example. 1 0 0 0 -1')],
    ['zero SOA lifetime', x=>noIpv6(x,'ns.example. test.example. 1 1 1 1 0')],
    ['non-global system result', x=>x.system.push('127.0.0.1')],
    ['proxy fake address', x=>x.system.push('198.18.0.1')],
    ['no common A', x=>edit(x,2,y=>y.Answer.shift())],
    ['zero TTL', x=>edit(x,1,y=>y.Answer[0].TTL=0)],
    ['stale TTL', x=>x.requests[1].at=start+5000],
    ['invalid DNS status', x=>edit(x,0,y=>y.Status=2)],
    ['truncated DNS', x=>edit(x,3,y=>y.TC=true)],
    ['DNS check disabled', x=>edit(x,2,y=>y.CD=true)],
    ['one unapproved pin', x=>x.requests[1].address=A],
    ['alternate port', x=>x.requests[0].url=x.requests[0].url.replace('.co/', '.co:8443/')],
    ['different model path', x=>x.requests[1].url+='2'],
    ['redirect', x=>x.requests[0].status=302],
    ['wrong address', x=>x.pin=A],
    ['late observation', x=>x.requests[1].at=Date.now()+30000],
    ['before ready', x=>x.requests[0].at=start],
]) test('DNS rejects '+condition, () => {
    const x=active(start); mutate(x); assert.throws(()=>inspect(x));
});
test('reject noncanonical model target before network', async t => {
    t.mock.method(dns,'lookup',()=>assert.fail('unexpected lookup'));
    for (const target of [url+'/tree/main',url+'?x',url+'#x',api,url.replace('://','://name@'),
        url.replace('huggingface.co','www.huggingface.co'),url.replace('/lab/','/datasets/'),url.replace('https:', 'http:')]) {
        await assert.rejects(service.probeModel(target,earliest),/DNS/);
    }
    assert.equal(dns.lookup.mock.callCount(),0);
});
for(const [condition,code] of [
    ['non-public system answer', null],
    ['missing provider','ECONNRESET'],
    ['DoH certificate failure','ERR_TLS_CERT_ALTNAME_INVALID'],
    ['fake DNS service address',null],
    ['disabled proxy',null],
    ['one malformed response',null],
]) test('DNS collection preserves '+condition+' and stops before target dispatch', async t => {
    const failures=[];
    t.mock.method(dns,'lookup',async()=>[{address:condition==='non-public system answer'?'127.0.0.1':C}]);
    t.mock.method(probe,'verifyApiReaderResourceUrl',()=>assert.fail('unexpected model call'));
    t.mock.method(probe,'validatePublicHttpUrl',async href=>({href,validationMode:
        condition==='fake DNS service address'?'proxy_fake_ip':'global'}));
    const fixture=active(start);
    t.mock.method(probe,'requestPinnedPublicHttps',async (endpoint,options,dependencies)=>{
        const index=fixture.responses.findIndex(item=>item.url===endpoint);
        assert.ok(index>=0);
        await dependencies.validateUrlImpl(endpoint,{proxyEnabled:condition!=='disabled proxy'});
        if(index===3&&code)throw Object.assign(new Error('transport'),{code});
        return {status:200,arrayBuffer:async()=>Buffer.from(index===3&&condition==='one malformed response'
            ?'{':fixture.responses[index].raw)};
    });
    await assert.rejects(service.probeModel(url,earliest,record=>failures.push(record)));
    assert.equal(probe.verifyApiReaderResourceUrl.mock.callCount(),0);
    assert.equal(failures.length,1);
    assert.equal(failures[0].failed,true);
    assert.equal(failures[0].requests.length,0);
    assert.equal(failures[0].responses.length,condition==='non-public system answer'?0:4);
    if(code)assert.equal(failures[0].responses[3].code,code);
});
test('system DNS may recover and agree with both validated resolvers', async t => {
    const fixture=active(start), targets=[];
    for(const i of [0,2])edit(fixture,i,x=>x.Answer=x.Answer.filter(r=>r.data===B));
    t.mock.method(dns,'lookup',async host=>{
        assert.equal(host,'huggingface.co');
        return [{address:B,family:4}];
    });
    t.mock.method(probe,'requestPinnedPublicHttps',async (target,options,dependencies)=>{
        const answer=fixture.responses.find(r=>r.url===target);
        if(answer)return {status:200,arrayBuffer:async()=>Buffer.from(answer.raw)};
        const checked=await dependencies.validateUrlImpl(target,{proxyEnabled:true});
        assert.equal(checked.validatedAddress,B);
        targets.push(target);
        return {status:200,availability:'available'};
    });
    t.mock.method(probe,'verifyApiReaderResourceUrl',(target,opts)=>opts.requestImpl(target,{}));
    t.mock.method(probe,'probeHuggingFaceResourceMetadata',(target,opts)=>opts.requestImpl(api,{}));
    const {proof}=await service.probeModel(url,earliest);
    assert.deepEqual(targets,[url,api]);
    assert.deepEqual(proof.system,[proof.pin]);
    inspect(proof);
    for(const mutate of [
        x=>x.system.push('127.0.0.1'),
        x=>edit(x,0,y=>y.Answer[0].data=A),
        x=>edit(x,2,y=>y.Answer[0].TTL=0),
        x=>x.requests[0].status=301,
        x=>x.requests[1].address=A,
    ]) {
        const altered=structuredClone(proof);
        mutate(altered);
        assert.throws(()=>inspect(altered));
    }
});
