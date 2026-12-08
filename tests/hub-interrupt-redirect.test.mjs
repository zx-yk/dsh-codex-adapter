// An interrupt is a REDIRECTION, not a settlement.
//
// Two host-contract rules decide the order inside message({mode:'interrupt'}):
//   - cancel() "clear[s] queued and steering work" unless keepInbox, and
//     steer() warns "cancellation ... may discard pending steering";
//   - waking input submitted AFTER an active cancellation "is queued for the
//     next turn and runs when the aborted activity converges to idle".
// So: cancel first (keepInbox), converge, then steer.
//
// The job must also NOT be filed as done by the abort: run() has to wait for
// the corrected turn. The first version used a boolean that message()'s finally
// cleared before run() ever observed it, so the corrected turn was never
// awaited and the job settled as done with the wrong result.

import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';

const shard = { publish() {}, writer: 'test' };

function registry() {
  const ctx = {
    get: (name) => (name === 'loader' ? { await: async () => {} } : undefined),
    sessions: { flush: async () => {} },
    logger: { info() {}, warn() {} },
  };
  const r = new WorkerRegistry(ctx, shard);
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 0 });
  return r;
}

function runningJob(id, calls) {
  const agent = {
    steer: (m) => calls.push(['steer', m?.content?.[0]?.text ?? '']),
    cancel: (cause, opts) => calls.push(['cancel', cause?.kind, opts?.keepInbox === true]),
    whenIdle: async () => { calls.push(['whenIdle']); },
    session: {},
  };
  return {
    id, sessionId: 'session-' + id, status: 'running', cwd: '/repo/' + id, mode: 'hub',
    messages: { delivered: 0, pending: 0, refused: 0 }, waiters: [],
    handle: { agent, dispose: async () => {} },
  };
}

test('interrupt cancels FIRST, converges, then steers the correction', async () => {
  const r = registry();
  const calls = [];
  const job = runningJob('hub-i1', calls);
  r.jobs.set(job.id, job);

  const out = await r.message(job.id, 'stop, do X instead', { mode: 'interrupt' });

  assert.equal(out.delivery, 'interrupted');
  const cancelAt = calls.findIndex((c) => c[0] === 'cancel');
  const idleAt = calls.findIndex((c) => c[0] === 'whenIdle');
  const steerAt = calls.findIndex((c) => c[0] === 'steer');
  assert.ok(cancelAt !== -1, 'interrupt must cancel the active turn');
  assert.equal(calls[cancelAt][2], true, 'cancel must pass keepInbox so the queued correction survives');
  assert.ok(idleAt > cancelAt, 'the driver must converge to idle between cancel and steer');
  assert.ok(steerAt > idleAt, 'the correction is submitted AFTER the cancellation converges');
  assert.match(calls[steerAt][1], /do X instead/);
});

test('an interrupt bumps a counter the run loop can observe', async () => {
  const r = registry();
  const calls = [];
  const job = runningJob('hub-i2', calls);
  r.jobs.set(job.id, job);
  assert.equal(job.interruptSeq ?? 0, 0);
  await r.message(job.id, 'redirect', { mode: 'interrupt' });
  assert.equal(job.interruptSeq, 1, 'the interrupt must be recorded for the run loop');
  assert.equal(job.interruptSeen ?? 0, 0, 'nothing has consumed it yet');
});

test('a settled job keeps the correction text for dsh_worker_continue', async () => {
  const r = registry();
  const calls = [];
  const job = runningJob('hub-i3', calls);
  r.jobs.set(job.id, job);
  // Simulate a real stop landing while the interrupt converges.
  const agent = job.handle.agent;
  agent.whenIdle = async () => { job.status = 'cancelled'; calls.push(['whenIdle']); };
  const out = await r.message(job.id, 'do this later', { mode: 'interrupt' });
  assert.equal(out.delivery, 'interrupted-settled');
  assert.equal(job.interruptedText, 'do this later');
  assert.equal(calls.filter((c) => c[0] === 'steer').length, 0, 'no steer into a settled job');
});
