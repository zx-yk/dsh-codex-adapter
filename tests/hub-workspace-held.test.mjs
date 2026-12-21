// Cancelling with keepSession keeps the agent warm for dsh_worker_continue.
// That session can still write the workspace, so the job must NOT look settled
// to hubViewTerminal() — saying otherwise released the cwd lock and let a
// second writer into the same tree while the warm agent was still alive.
//
// The other half of the contract: the claim must be released. releaseIdle()
// clears it, and a continuation re-claims it (a warm handle resumes writing).

import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';
import { hubViewTerminal } from '../src/cwd-lock.mjs';

const shard = { publish() {}, writer: 'test' };

function registry() {
  const ctx = {
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      if (name === 'agentPresets') return undefined;
      return undefined;
    },
    sessions: { flush: async () => {} },
    logger: { info() {}, warn() {} },
  };
  const r = new WorkerRegistry(ctx, shard);
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 300 });
  return r;
}

function runningJob(id, calls = []) {
  const agent = {
    steer: (m) => calls.push(['steer', m?.content?.[0]?.text ?? '']),
    cancel: (cause, opts) => calls.push(['cancel', cause?.kind, opts?.keepInbox === true]),
    whenIdle: async () => { calls.push(['whenIdle']); },
    session: {},
  };
  let disposed = 0;
  return {
    job: {
      id, sessionId: 'session-' + id, status: 'running', cwd: '/repo/' + id, mode: 'hub',
      messages: { delivered: 0, pending: 0, refused: 0 }, waiters: [],
      handle: { agent, dispose: async () => { disposed += 1; } },
    },
    disposedCount: () => disposed,
  };
}

test('a warm-session cancel keeps the workspace claimed (lock not released)', async () => {
  const r = registry();
  const { job } = runningJob('hub-held');
  r.jobs.set(job.id, job);
  await r.cancel(job.id);
  assert.equal(job.status, 'cancelled');
  assert.equal(job.workspaceHeld, true, 'the warm handle still owns the workspace');
  assert.equal(hubViewTerminal(r.view(job)), false, 'a claimed workspace is never terminal, so the lock survives');
});

test('releasing the warm handle drops the claim so the lock can be freed', async () => {
  const r = registry();
  const { job } = runningJob('hub-held-2');
  r.jobs.set(job.id, job);
  await r.cancel(job.id);
  assert.equal(job.workspaceHeld, true);
  r.releaseIdle(job);
  assert.equal(job.workspaceHeld, false, 'releaseIdle must drop the claim');
  assert.equal(job.handle, null);
  assert.equal(hubViewTerminal(r.view(job)), true, 'with no handle and no claim the job is terminal');
});

test('a continuation re-claims the workspace it is about to write', async () => {
  const r = registry();
  const { job } = runningJob('hub-held-3');
  r.jobs.set(job.id, job);
  await r.cancel(job.id);
  r.jobs.set(job.id, job);
  // Drive startContinuation without a real host: the claim is set before the
  // first await that touches the runtime.
  const previous = job;
  previous.status = 'cancelled';
  const promise = r.startContinuation(previous, 'next step', 30);
  const created = [...r.jobs.values()].find((j) => j.continued_from === previous.id);
  assert.ok(created, 'continuation job is registered synchronously');
  assert.equal(created.workspaceHeld, true, 'the continuation owns the workspace while it runs');
  // Let the run settle; the stub host has no agents service, so it fails fast.
  await promise.catch(() => {});
});

test('cancellation keeps the lock while waiting for native idle and cannot be raced', async () => {
  const r = registry();
  const { job, disposedCount } = runningJob('hub-stopping');
  r.jobs.set(job.id, job);
  let idle;
  job.handle.agent.whenIdle = () => new Promise(resolve => { idle = resolve; });
  const pending = r.cancel(job.id);
  assert.equal(hubViewTerminal(r.view(job)), false);
  await r.cancel(job.id);
  assert.equal(disposedCount(), 0);
  await assert.rejects(r.continueJob(job.id, 'next'), /still stopping/);
  idle();
  await pending;
  assert.equal(job.workspaceHeld, true);
  r.releaseIdle(job);
});

test('a cancelled warm job transfers its claim to the continuation', async () => {
  const r = registry();
  const { job } = runningJob('hub-warm');
  r.jobs.set(job.id, job);
  job.handle.agent.followup = () => r.trackEvent(job.sessionId, {
    type: 'turn/end', data: { reason: { kind: 'completed' } },
  });
  await r.cancel(job.id);
  const next = await r.continueJob(job.id, 'next step');
  await next.promise;
  assert.equal(next.status, 'done');
  assert.equal(job.handle, null);
  assert.equal(hubViewTerminal(r.view(job)), true);
  assert.equal(next.workspaceHeld, true);
  r.releaseIdle(next);
  assert.equal(hubViewTerminal(r.view(next)), true);
});

test('a failed cold resume cannot retain a workspace without a handle', async () => {
  const r = registry();
  const { job } = runningJob('hub-cold');
  r.jobs.set(job.id, job);
  job.status = 'done';
  r.releaseIdle(job);
  const next = await r.continueJob(job.id, 'next step');
  await next.promise;
  assert.equal(next.status, 'failed');
  assert.match(next.error, /cold continuation/);
  assert.equal(hubViewTerminal(r.view(next)), true);
});
