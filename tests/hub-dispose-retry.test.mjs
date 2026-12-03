// A rejected dispose() used to leave disposing=true forever with no retry:
// hubViewTerminal() never called the job terminal, so the cwd lock was never
// released and every later dispatch into that workspace was refused for the
// rest of the process lifetime. The watchdog now retries on later sweeps and
// gives up after a bounded number of attempts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';

const shard = { publish() {}, writer: 'test' };

function registryWith(job) {
  const registry = new WorkerRegistry({}, shard);
  registry.jobs.set(job.id, job);
  registry.sessionJobs.set(job.sessionId, job);
  registry.getConfig = () => ({});
  registry.publish = () => {};
  registry.scheduleIdleRelease = () => {};
  registry.pruneSettled = () => {};
  return registry;
}

function failedDisposing(dispose) {
  return {
    id: 'hub-d1', sessionId: 's-d1', status: 'failed', endedAt: new Date().toISOString(),
    disposing: true, handle: { dispose }, waiters: [], events: [], eventSeq: 0,
    tier: 'flash', tokens: { input: 0, output: 0, reasoning: 0 },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('a rejected dispose is retried on the next sweep', async () => {
  let calls = 0;
  const job = failedDisposing(async () => { calls += 1; throw new Error('runtime still alive'); });
  const registry = registryWith(job);

  registry.sweepStalled();
  await tick();
  assert.equal(calls, 1, 'first sweep attempts a dispose');
  assert.equal(job.disposing, true, 'a failed dispose keeps disposing=true');

  registry.sweepStalled();
  await tick();
  assert.equal(calls, 2, 'the next sweep retries');
  assert.equal(job.disposing, true);
});

test('after bounded retries the workspace is released instead of wedged', async () => {
  let calls = 0;
  const job = failedDisposing(async () => { calls += 1; throw new Error('always fails'); });
  const registry = registryWith(job);

  for (let i = 0; i < 3; i += 1) { registry.sweepStalled(); await tick(); }
  assert.equal(calls, 3, 'three attempts, then give up');
  assert.equal(job.disposing, false, 'the cwd lock must not be held forever');
  assert.equal(job.handle, null, 'the dead handle is dropped so the job can be pruned');
  assert.match(String(job._disposeError), /always fails/);
});

test('a successful retry clears disposing and records no error', async () => {
  let calls = 0;
  const job = failedDisposing(async () => { calls += 1; if (calls === 1) throw new Error('transient'); });
  const registry = registryWith(job);

  registry.sweepStalled();
  await tick();
  assert.equal(job.disposing, true);

  registry.sweepStalled();
  await tick();
  assert.equal(job.disposing, false, 'the second attempt succeeded');
  assert.equal(job.handle, null);
});
