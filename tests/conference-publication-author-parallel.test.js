'use strict';
// The actual private FD, workers, joins and disk fences. Only the scientific
// replay functions are synthetic. Successful fixture output is not a proof.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const lib = path.join(root, 'scripts/lib');
const cli = path.join(lib, 'conference-publication-author-replay-cli.js');
const processId = '88888888-8888-4888-8888-888888888888';
const paperIds = ['a', 'b', 'c', 'd', 'e', 'f'];

function fixture(t, scenario) {
    const runtimeRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'conference-author-parallel-'));
    t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));
    const processDirectory = path.join(runtimeRoot, 'conference-processes', processId);
    fs.mkdirSync(processDirectory, { recursive: true });
    const state = { processId }, completion = { processId };
    const hashes = {};
    for (const [name, record] of [['state', state], ['completion-receipt', completion]]) {
        const bytes = JSON.stringify(record);
        fs.writeFileSync(path.join(processDirectory, name + '.json'), bytes, { mode: 0o600 });
        hashes[name === 'state' ? 'state' : 'completion'] = createHash('sha256').update(bytes).digest('hex');
    }
    if (scenario === 'stale-input') fs.appendFileSync(path.join(processDirectory, 'state.json'), '\n');
    const privateInput = path.join(runtimeRoot, 'input.json');
    fs.writeFileSync(privateInput, JSON.stringify({ runtimeRoot, state, completion, sourceFileSha256: hashes }), { mode: 0o600 });
    const preload = path.join(runtimeRoot, 'transport fixture.cjs');
    fs.writeFileSync(preload, `
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { isMainThread, threadId } = require('node:worker_threads');
const Module = require('node:module'), load = Module._load;
const lib = ${JSON.stringify(lib)}, root = ${JSON.stringify(runtimeRoot)}, scenario = ${JSON.stringify(scenario)};
const processDirectory = ${JSON.stringify(processDirectory)};
const waiting = new Int32Array(new SharedArrayBuffer(4));
function rendezvous(name) {
  const end = Date.now() + 5000;
  while (!fs.existsSync(path.join(root, name))) {
    if (Date.now() > end) throw new Error('Replay branches did not overlap');
    Atomics.wait(waiting, 0, 0, 5);
  }
}
function verifyReadOnlyThread() {
  assert.equal(isMainThread, false);
  assert.throws(() => require(path.join(lib, 'analysis-stop-control')).assertMayStartRequest(), { code: 'MODEL_REQUESTS_FORBIDDEN_FOR_REPLAY' });
  for (const attempt of [() => require('node:net').connect(1), () => require('node:tls').connect(1),
    () => require('node:http').get('http://127.0.0.1:1'), () => require('node:https').get('https://127.0.0.1:1'),
    () => require('node:http2').connect('https://127.0.0.1:1'), () => fetch('https://127.0.0.1:1')]) {
    assert.throws(attempt, /forbids network/);
  }
}
Module._load = function(request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (resolved === path.join(lib, 'conference-publication-author-source.js')) return {
    preparePublicationAuthorSources: () => ${JSON.stringify(paperIds)}.map(paperId => ({ paperId })),
    verifyPublicationAuthorSource: ({ paperId }) => {
      verifyReadOnlyThread();
      rendezvous('maintenance-started');
      if (paperId === 'a') fs.writeFileSync(path.join(root, 'author-started'), '');
      if (scenario === 'worker-failure' && paperId === 'a') throw new Error('actual author lane error');
      if (scenario === 'mismatched-output' && paperId === 'a') return { paperId: 'different' };
      return { paperId, threadId, synthetic: true };
    }
  };
  if (resolved === path.join(lib, 'conference-reader-review-maintenance.js')) return {
    assertNoPendingReaderReviewMaintenance: () => {
      verifyReadOnlyThread();
      fs.writeFileSync(path.join(root, 'maintenance-started'), '');
      rendezvous('author-started');
      if (scenario === 'maintenance-failure') throw new Error('actual maintenance lane error');
      if (scenario === 'completion-mutation') fs.appendFileSync(path.join(processDirectory, 'completion-receipt.json'), '\\n');
      if (scenario === 'registry-mutation') {
        fs.mkdirSync(path.join(processDirectory, 'review-reader-maintenance', 'inserted'), { recursive: true });
      }
      if (scenario === 'worker-failure') Atomics.wait(waiting, 0, 0, 150);
      fs.writeFileSync(path.join(root, 'maintenance-finished'), '');
      return true;
    }
  };
  return load.call(this, request, parent, isMain);
};
`, { mode: 0o600 });
    const descriptor = fs.openSync(privateInput, 'r');
    try {
        const result = spawnSync(process.execPath, ['--require', preload, cli, '3'], {
            cwd: root, env: { ...process.env, VERIFY_PROJECT_DISABLE_FILE_LOGS: '1' },
            stdio: ['ignore', 'pipe', 'pipe', descriptor], encoding: 'utf8', timeout: 12000
        });
        return { ...result, maintenanceFinished: fs.existsSync(path.join(runtimeRoot, 'maintenance-finished')) };
    } finally { fs.closeSync(descriptor); }
}

test('private author and maintenance replays overlap under network/model denial and reassemble the exact original order', t => {
    const result = fixture(t, 'success');
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const proof = JSON.parse(result.stdout);
    assert.equal(proof.verified, true);
    assert.deepEqual(proof.papers.map(row => row.paperId), paperIds);
    const expectedLanes = Math.min(paperIds.length, Math.min(8, Math.max(4, Math.floor(os.cpus().length / 2))));
    assert.equal(new Set(proof.papers.map(row => row.threadId)).size, expectedLanes);
    assert.ok(proof.papers.every(row => row.synthetic));
    for (const step of ['maintenance', 'authors', 'total']) assert.match(result.stderr, new RegExp(step + 'Ms=\\d+'));
});

for (const [scenario, expected] of [
    ['stale-input', /原字节与私有输入不一致/],
    ['completion-mutation', /原字节与私有输入不一致/],
    ['registry-mutation', /真实注册集合与进程不一致/],
    ['worker-failure', /actual author lane error/],
    ['maintenance-failure', /actual maintenance lane error/],
    ['mismatched-output', /未完整返回 a/]
]) {
    test(`private source replay refuses ${scenario} without reporting partial qualification`, t => {
        const result = fixture(t, scenario);
        assert.ifError(result.error);
        assert.equal(result.status, 1);
        assert.deepEqual(JSON.parse(result.stdout), { verified: false });
        assert.match(result.stderr, expected);
        if (scenario === 'worker-failure') assert.equal(result.maintenanceFinished, true);
    });
}
