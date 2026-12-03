'use strict';
// Regression: a later maintenance batch may continue an older batch's adopted
// paper through a registered recovery window. The window revision is a real
// descendant of the same completed parent and must be accepted after its
// declaration/member/registration bytes are verified, not rejected as an
// "ordinary descendant revision".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const root = process.cwd();
const codec = require(path.join(root, 'scripts/lib/protocol-codec'));
const { stable, sha } = require(path.join(root, 'scripts/lib/conference-reader-review-maintenance-evidence'));
const { assertRegisteredWindowRevision } = require(path.join(root, 'scripts/lib/conference-reader-review-maintenance'));

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  return { sha256: sha(fs.readFileSync(file)), value };
}

function makeCase() {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'window-lineage-'));
  const processId = crypto.randomUUID();
  const batchId = crypto.randomUUID();
  const windowId = crypto.randomUUID();
  const paperId = 'conference:synthetic:2026:conference-paper-id:paper-1';
  const parentExecutionId = crypto.randomUUID();
  const failedExecutionId = crypto.randomUUID();
  const windowExecutionId = crypto.randomUUID();
  const analysisRoot = path.join(base, 'analysis');
  const processDirectory = path.join(base, 'processes', processId);
  const failedRevision = write(path.join(analysisRoot, failedExecutionId, 'reader-revision.json'),
    { contract: 'synthetic-reader-revision', executionId: failedExecutionId, parentExecutionId });
  const windowDir = path.join(processDirectory, 'review-reader-maintenance', batchId, 'windows', windowId);
  const windowHeader = codec.recordHeader('conference-reader-review-maintenance-window',
    'conference-reader-review-maintenance-window');
  const windowBody = {
    ...windowHeader,
    processId,
    batchId,
    windowId,
    baseManifestSha256: 'b'.repeat(64),
    members: [{
      paperId,
      expectedExecutionId: windowExecutionId,
      failedExecutionId,
      failedAnalysisFileSha256: 'a'.repeat(64),
      failedRunFileSha256: 'r'.repeat(64),
      failedSourceFileSha256: 's'.repeat(64),
      failedRevisionFileSha256: failedRevision.sha256,
    }],
  };
  const windowManifest = { ...windowBody, manifestSha256: stable(windowBody) };
  const windowFile = write(path.join(windowDir, 'manifest.json'), windowManifest);
  const registrationHeader = codec.recordHeader('conference-reader-review-maintenance-window-registration',
    'conference-reader-review-maintenance-window-registration');
  write(path.join(windowDir, 'registration.json'), {
    ...registrationHeader,
    processId,
    batchId,
    windowId,
    manifestSha256: windowManifest.manifestSha256,
    manifestFileSha256: windowFile.sha256,
  });
  const memberHeader = codec.recordHeader('conference-reader-review-maintenance-member',
    'conference-reader-review-maintenance-member');
  const revision = {
    readerReviewMaintenance: {
      ...memberHeader,
      processId,
      batchId,
      manifestSha256: windowBody.baseManifestSha256,
      manifestFileSha256: 'm'.repeat(64),
      window: { windowId, manifestSha256: windowManifest.manifestSha256, manifestFileSha256: windowFile.sha256 },
    },
    grantId: windowId,
    grantSha256: windowManifest.manifestSha256,
    executionId: windowExecutionId,
    paperId,
    parentExecutionId,
    failedExecutionId,
    failedAnalysisFileSha256: 'a'.repeat(64),
    failedRunFileSha256: 'r'.repeat(64),
    failedSourceFileSha256: 's'.repeat(64),
    failedRevisionFileSha256: failedRevision.sha256,
  };
  const batch = { processDirectory, analysisRoot, m: { processId } };
  return { base, windowDir, windowFile, revision, batch };
}

test('registered recovery-window revision is accepted after exact declaration/member/registration checks', t => {
  const c = makeCase();
  t.after(() => fs.rmSync(c.base, { recursive: true, force: true }));
  assert.doesNotThrow(() => assertRegisteredWindowRevision(c.batch, c.revision));
});

test('tampered window declaration/member/registration is rejected', t => {
  {
    const c = makeCase();
    t.after(() => fs.rmSync(c.base, { recursive: true, force: true }));
    c.revision.grantSha256 = '0'.repeat(64);
    assert.throws(() => assertRegisteredWindowRevision(c.batch, c.revision), /window revision locator/);
  }
  {
    const c = makeCase();
    t.after(() => fs.rmSync(c.base, { recursive: true, force: true }));
    const window = JSON.parse(fs.readFileSync(path.join(c.windowDir, 'manifest.json'), 'utf8'));
    window.members[0].expectedExecutionId = crypto.randomUUID();
    const body = { ...window }; delete body.manifestSha256;
    window.manifestSha256 = stable(body);
    write(path.join(c.windowDir, 'manifest.json'), window);
    assert.throws(() => assertRegisteredWindowRevision(c.batch, c.revision), /window revision declaration/);
  }
  {
    const c = makeCase();
    t.after(() => fs.rmSync(c.base, { recursive: true, force: true }));
    fs.unlinkSync(path.join(c.windowDir, 'registration.json'));
    assert.throws(() => assertRegisteredWindowRevision(c.batch, c.revision), /ENOENT/);
  }
});
