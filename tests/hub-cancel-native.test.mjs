// The three complaints this fixes, pinned as behaviour:
//   1. same-project sessions must not both write one tree (cwd overlap)
//   2. stop/interject must keep the SESSION alive (native agent.cancel, not dispose)
//   3. a cancelled blocking wait must detach, not hang and not kill the worker

import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';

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
  // 0 would mean "dispose as soon as idle", which legitimately drops the
  // handle; these tests are about the converging path keeping it warm.
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 300 });
  return r;
}

/** A running job with a fake native agent that records cancel/steer calls. */
function runningJob(id, calls) {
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

test('cancel uses the native agent.cancel and keeps the session for continue', async () => {
  const r = registry();
  const calls = [];
  const { job, disposedCount } = runningJob('hub-1', calls);
  r.jobs.set(job.id, job);
  const out = await r.cancel(job.id);
  assert.equal(out.status, 'cancelled');
  assert.deepEqual(calls.filter((c) => c[0] === 'cancel'), [['cancel', 'user', false]], 'native cancel({kind:user}) is used');
  assert.equal(disposedCount(), 0, 'a converging driver must NOT be disposed (that would kill the session)');
  assert.ok(job.handle, 'the handle stays warm so continueJob can reuse the same agent');
});

test('idle_release_seconds: 0 still disposes on idle (explicit config wins)', async () => {
  const r = registry();
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 0 });
  const calls = [];
  const { job, disposedCount } = runningJob('hub-0', calls);
  r.jobs.set(job.id, job);
  await r.cancel(job.id);
  assert.equal(disposedCount(), 1, 'a zero idle window is a deliberate immediate release');
});

test('interrupt cancels first, then steers after convergence (host-documented order)', async () => {
  const r = registry();
  const calls = [];
  const { job } = runningJob('hub-2', calls);
  r.jobs.set(job.id, job);
  const out = await r.message(job.id, 'stop, do X instead', { mode: 'interrupt' });
  assert.equal(out.delivery, 'interrupted');
  const cancelAt = calls.findIndex((c) => c[0] === 'cancel');
  const steerAt = calls.findIndex((c) => c[0] === 'steer');
  const idleAt = calls.findIndex((c) => c[0] === 'whenIdle');
  // The host contract decides the order:
  //   - cancel() clears queued/steering work unless keepInbox, and steer()
  //     warns that cancellation "may discard pending steering";
  //   - input submitted AFTER an active cancellation is queued and runs when
  //     the aborted activity converges to idle.
  // So: cancel (keepInbox) -> converge -> steer. Steering before the cancel
  // put the correction inside the window the host is allowed to clear.
  assert.ok(cancelAt !== -1, 'interrupt must cancel the active turn');
  assert.equal(calls[cancelAt][2], true, 'cancel must pass keepInbox so queued work survives');
  assert.ok(idleAt > cancelAt, 'the driver must converge before the correction is queued');
  assert.ok(steerAt > cancelAt, 'the steer is issued AFTER the cancel');
  assert.ok(steerAt > idleAt, 'the steer is issued AFTER convergence');
  assert.match(calls[steerAt][1], /do X instead/);
});

test('default message mode steers without cancelling', async () => {
  const r = registry();
  const calls = [];
  const { job } = runningJob('hub-3', calls);
  r.jobs.set(job.id, job);
  const out = await r.message(job.id, 'focus on tests');
  assert.equal(out.delivery, 'steered');
  assert.equal(calls.filter((c) => c[0] === 'cancel').length, 0, 'steer mode must not abort the turn');
  assert.equal(calls.filter((c) => c[0] === 'steer').length, 1);
});

test('a host without agent.cancel still steers instead of failing', async () => {
  const r = registry();
  const calls = [];
  const { job } = runningJob('hub-4', calls);
  delete job.handle.agent.cancel;
  r.jobs.set(job.id, job);
  const out = await r.message(job.id, 'keep going', { mode: 'interrupt' });
  assert.equal(out.delivery, 'interrupted');
  assert.equal(calls.filter((c) => c[0] === 'steer').length, 1, 'the text still reaches the worker');
});

test('cancel falls back to disposal when the driver never converges', async () => {
  const r = registry();
  const calls = [];
  const { job, disposedCount } = runningJob('hub-5', calls);
  job.handle.agent.whenIdle = () => new Promise(() => {}); // never settles
  r.jobs.set(job.id, job);
  const started = Date.now();
  const out = await r.cancel(job.id);
  assert.equal(out.status, 'cancelled');
  assert.equal(disposedCount(), 1, 'a stuck driver is disposed so the workspace cannot wedge');
  assert.ok(Date.now() - started >= 9000, 'the bounded idle window was actually waited out');
});
