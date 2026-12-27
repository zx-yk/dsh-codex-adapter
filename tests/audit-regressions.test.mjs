import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';
import { compareVersions } from '../src/update-center.mjs';
import { hostCompatibility } from '../src/compat.mjs';
import { createNdjsonLineReader } from '../src/cli-workers.mjs';

test('a settled lease is never re-failed by the watchdog', () => {
  const registry = new WorkerRegistry({}, { publish() {} });
  registry.jobs.set('hub-done', {
    id: 'hub-done', sessionId: 's-done', status: 'done', result: 'ok', endedAt: new Date().toISOString(),
    lease: { seconds: 60, expiresAt: Date.now() - 5000 }, events: [], waiters: [],
  });
  registry.sweepStalled();
  assert.equal(registry.jobs.get('hub-done').status, 'done');
  assert.equal(registry.jobs.get('hub-done').failureKind, undefined);
});

test('semver prerelease numbers sort numerically', () => {
  assert.equal(compareVersions('0.2.2-rc.10', '0.2.2-rc.9'), 1);
  assert.equal(compareVersions('0.2.2-rc.9', '0.2.2-rc.10'), -1);
});

test('compat matrix labels older supported and newer untested correctly', () => {
  assert.equal(hostCompatibility('0.2.2-rc.1').status, 'supported');
  assert.equal(hostCompatibility('0.2.2-rc.10').status, 'supported');
  assert.equal(hostCompatibility('0.3.0-rc.2').status, 'supported');
  assert.equal(hostCompatibility('0.3.5').status, 'supported');
  assert.equal(hostCompatibility('0.4.0-rc.1').status, 'supported');
  assert.equal(hostCompatibility('0.5.0').status, 'untested');
});

test('NDJSON reader preserves multibyte UTF-8 split across chunks', () => {
  const lines = [];
  const reader = createNdjsonLineReader((line) => lines.push(line));
  const bytes = Buffer.from('{"x":"你好"}\n', 'utf8');
  const cut = bytes.indexOf(Buffer.from('你')) + 1;
  reader.feed(bytes.subarray(0, cut));
  reader.feed(bytes.subarray(cut));
  assert.deepEqual(lines, ['{"x":"你好"}']);
});

test('cancelling a settled warm job releases its idle handle', async () => {
  const registry = new WorkerRegistry({}, { publish() {} });
  let disposed = 0;
  const job = {
    id: 'hub-warm', sessionId: 's-warm', status: 'done', endedAt: new Date().toISOString(),
    handle: { dispose: async () => { disposed += 1; } }, events: [], waiters: [],
  };
  registry.jobs.set(job.id, job);
  await registry.cancel(job.id);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(disposed, 1);
  assert.equal(job.handle, null);
});
