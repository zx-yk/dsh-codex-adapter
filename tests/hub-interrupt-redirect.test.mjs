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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'adapter-interrupt-'));
process.env.HOME = process.env.USERPROFILE = home;
test.after(() => rmSync(home, { recursive: true, force: true }));
const { WorkerRegistry } = await import('../src/hub/index.mjs');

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

test('concurrent interrupts with one id cancel and steer once, even if steering fails', async () => {
  for (const fail of [false, true]) {
    const r = registry();
    const calls = [];
    const job = runningJob('hub-retry', calls);
    r.jobs.set(job.id, job);
    if (fail) job.handle.agent.steer = () => { calls.push(['steer']); throw new Error('inbox closed'); };
    const send = () => r.message(job.id, 'one correction', { mode: 'interrupt', client_message_id: 'one' });
    const attempts = [send(), send(), send()];
    if (fail) {
      await Promise.all(attempts.map(p => assert.rejects(p, /inbox closed/)));
    } else {
      const results = await Promise.all(attempts);
      assert.deepEqual(results.map(x => x.delivery), ['interrupted', 'duplicate', 'duplicate']);
      assert.equal((await send()).duplicate, true);
    }
    assert.equal(calls.filter(([kind]) => kind === 'cancel').length, 1);
    assert.equal(calls.filter(([kind]) => kind === 'steer').length, 1);
    assert.equal(job.pendingInterrupts.size, 0);
    assert.equal(job.messageLog.length, 1);
    assert.equal(job.messageLog[0].status, fail ? 'discarded' : 'queued');
  }
});

test('cancel during an interrupt tells both callers to resend the undelivered correction', async () => {
  const r = registry();
  const calls = [];
  const job = runningJob('hub-i3', calls);
  r.jobs.set(job.id, job);
  const send = () => r.message(job.id, 'do this later', { mode: 'interrupt', client_message_id: 'late' });
  const [first, retry] = await Promise.all([send(), send(), r.cancel(job.id)]);
  for (const out of [first, retry]) {
    assert.equal(out.accepted, false);
    assert.equal(out.delivery, 'interrupted-settled');
    assert.match(out.note, /resend.*dsh_worker_continue/);
  }
  assert.equal(retry.duplicate, true);
  assert.equal(job.messageLog[0].status, 'discarded');
  assert.equal(job.messages.refused, 1);
  assert.equal(calls.filter((c) => c[0] === 'steer').length, 0, 'no steer into a settled job');
});

test('awaitRedirects keeps waiting for the replacement turn after an interrupt', async () => {
  // Regression test that FAILS on the pre-barrier code: the real host race is
  // not 'awaitRedirects returns before steer lands' — message() bumps
  // interruptSeq and awaits whenIdle() before steering, so a naive test that
  // blocks whenIdle() passes either way. The actual bug is that the old
  // awaitRedirects consumed interruptSeq while the aborted turn converged,
  // then returned with the corrected turn still running (job filed as failed
  // with stopReason 'aborted'). Model the driver honestly:
  //   - the active turn is a promise; whenIdle() follows whatever turn is
  //     current when it is observed (host: 'whenIdle follows replacement
  //     work started before the observed driver retires');
  //   - cancel() aborts the active turn (its whenIdle resolves);
  //   - steer() starts a NEW turn that stays active until resolveTurn().
  const r = registry();
  const calls = [];
  const job = runningJob('hub-i4', calls);
  r.jobs.set(job.id, job);
  let resolveDriver;
  let activity = new Promise((res) => { resolveDriver = res; });
  let resolveTurn;
  const agent = job.handle.agent;
  agent.whenIdle = async () => {
    let a;
    do { a = activity; await a; } while (a !== activity);
  };
  agent.cancel = () => { calls.push(['cancel']); resolveDriver(); };
  agent.steer = (m) => {
    calls.push(['steer', m?.content?.[0]?.text ?? '']);
    activity = new Promise((res) => { resolveTurn = res; });
  };
  let settled = false;
  const loop = (async () => {
    await agent.whenIdle();
    await r.awaitRedirects(job, job.handle);
    settled = true;
  })();
  await Promise.resolve();
  await r.message(job.id, 'do X instead', { mode: 'interrupt' });
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(settled, false, 'awaitRedirects must still await the redirected turn');
  resolveTurn();
  await loop;
  assert.equal(settled, true, 'awaitRedirects returns once the replacement turn finishes');
});
