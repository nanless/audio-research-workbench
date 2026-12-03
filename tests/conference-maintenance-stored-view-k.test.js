'use strict';
// K: adopted historical maintenance views are validated against their own
// stored proof/pixel bytes and original implementation pin, never re-derived
// with the current implementation.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const root=process.cwd();
const {stable}=require(path.join(root,'scripts/lib/conference-reader-review-maintenance-evidence.js'));
const api=require(path.join(root,'scripts/lib/conference-reader-review-maintenance.js'));
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function write(file,value,mode=0o600){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,JSON.stringify(value),{mode});return sha(fs.readFileSync(file));}
function setup(t){
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'stored-view-k-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const pixel=Buffer.from('pixel-bytes');
  const pixelPath=path.join(dir,'pixel.png');fs.writeFileSync(pixelPath,pixel,{mode:0o600});const pixelSha=sha(pixel);
  const proofBody={paperId:'paper',figureOrdinal:2,publicationPixelSha256:pixelSha,implementation:{moduleSha256:'a'.repeat(64)}};
  const proof={...proofBody,proofSha256:stable(proofBody)};
  const proofPath=path.join(dir,'proof.json');write(proofPath,proof);
  const derivationBody={status:'complete',implementation:proof.implementation,derivations:[{paperId:'paper',figureOrdinal:2,proofPath,proofSha256:proof.proofSha256,derivedSourcePath:pixelPath,sha256:pixelSha}]};
  const viewBody={processId:'p',conferenceId:'c',rawFiles:[],rawImageFiles:[],nodeDerivation:{...derivationBody,derivationSha256:stable(derivationBody)}};
  const view={...viewBody,viewSha256:stable(viewBody)};
  const generation={value:{conferenceId:'c',figurePublicationView:view},sha256:'g',filename:path.join(dir,'generation.json')};
  write(generation.filename,generation.value);
  return {dir,pixelPath,proofPath,generation,pixelSha};
}
test('adopted historical view passes by stored self-hashes and original pin',t=>{
  const f=setup(t);
  const ev=api.validateStoredMaintenancePublicationView({m:{processId:'p'}},f.generation);ev.assertUnchanged();
  assert.equal(ev.historicalImplementation.moduleSha256,'a'.repeat(64));
});
test('tampered stored proof is rejected',t=>{
  const f=setup(t);fs.writeFileSync(f.proofPath,JSON.stringify({paperId:'paper',figureOrdinal:2,publicationPixelSha256:f.pixelSha,proofSha256:'b'.repeat(64)}),{mode:0o600});
  assert.throws(()=>api.validateStoredMaintenancePublicationView({m:{processId:'p'}},f.generation),/proof identity|proofSha256|stored maintenance proof/);
});
test('missing stored proof is rejected',t=>{
  const f=setup(t);fs.unlinkSync(f.proofPath);
  assert.throws(()=>api.validateStoredMaintenancePublicationView({m:{processId:'p'}},f.generation),/ENOENT/);
});
