// Cancelling with keepSession keeps the agent warm for dsh_worker_continue.
// That session can still write the workspace, so the job must NOT look settled
// to hubViewTerminal() — saying otherwise released the cwd lock and let a
// second writer into the same tree while the warm agent was still alive.
//
// The other half of the contract: the claim must be released. releaseIdle()
// clears it, and a continuation re-claims it (a warm handle resumes writing).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'adapter-board-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.DSH_ADAPTER_LOCK_DIR = join(home, 'locks');
test.after(() => rmSync(home, { recursive: true, force: true }));
const { WorkerRegistry } = await import('../src/hub/index.mjs');
const { hubViewTerminal } = await import('../src/cwd-lock.mjs');
const { activeJob } = await import('../src/status-shard.mjs');
const { readHistory, readHistoryRecord } = await import('../src/history.mjs');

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
  assert.equal(r.view(job).holds_lock, true);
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
  assert.equal(r.view(job).holds_lock, false);
  assert.equal(job.handle, null);
  assert.equal(hubViewTerminal(r.view(job)), true, 'with no handle and no claim the job is terminal');
});

test('shared readers and queued writers do not own a lock in the board summary', () => {
  const r = registry();
  const { job } = runningJob('hub-writer');
  const holds = fields => r.view({ ...job, ...fields }, false, true).holds_lock;
  assert.equal(holds({}), true);
  assert.equal(holds({ sharedReader: true }), false);
  assert.equal(holds({ queued: true }), false);
  assert.equal(holds({ status: 'needs_input', disposing: true }), true);
});

test('a managed lock follows the actual handoff and remains visible until release', async t => {
  const r = registry();
  t.after(() => r.dispose());
  const { job } = runningJob('hub-managed');
  Object.assign(job, { cwd: home, manageLock: true });
  job.handle.agent.followup = () => r.trackEvent(job.sessionId, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  r.register(job);
  await r.cancel(job.id);
  assert.equal(r.view(job).holds_lock, true);
  r.ctx.sessions.flush = () => {
    const next = r.sessionJobs.get(job.sessionId);
    assert.equal(next.status, 'running', 'the turn stays active until flush succeeds');
    assert.equal(r.view(next).holds_lock, true);
    assert.equal(r.view(job).holds_lock, false);
  };
  const next = await r.continueJob(job.id, 'continue');
  await next.promise;
  assert.equal(next.error, null);
  assert.equal(next.status, 'done');
  assert.equal(r.view(next).holds_lock, false);
});

test('only a completed continuation retires its direct parent from active jobs and preserves the original question', async t => {
  const r = registry();
  t.after(() => r.dispose());
  const ask = id => {
    const { job } = runningJob(id);
    Object.assign(job, { status: 'needs_input', questions: [{ question: 'Which label?' }], endedAt: new Date().toISOString(), handle: null });
    r.jobs.set(id, job);
    return job;
  };
  const first = ask('hub-question'), other = ask('hub-other');
  const failed = await r.continueJob(first.id, 'try to resume');
  await failed.promise;
  assert.equal(failed.status, 'failed');
  assert.equal(activeJob(first), true);
  r.ctx.agents = { async resume({ resumeSessionId }) {
    const { handle } = runningJob('resumed').job;
    handle.agent.followup = () => r.trackEvent(resumeSessionId, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    return handle;
  } };
  const done = await r.continueJob(first.id, 'blue', { manage_lock: true });
  await done.promise;
  assert.equal(done.status, 'done');
  assert.deepEqual([...r.jobs.values()].filter(activeJob).map(j => j.id), [other.id]);
  assert.equal(activeJob(r.view(first)), false);
  assert.equal(r.view(first).continued_by, done.id);
  assert.equal(readHistoryRecord(first.id).continued_by, done.id);
  const restarted = await import('../src/history.mjs?board-restart');
  assert.equal(restarted.readHistoryRecord(first.id).continued_by, done.id);
  assert.equal(activeJob(restarted.readHistoryRecord(other.id)), true);
  const [original] = readHistory({ sessionId: first.sessionId }).records;
  assert.equal(original.status, 'needs_input');
  assert.deepEqual(original.questions, first.questions);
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
