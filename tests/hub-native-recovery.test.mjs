import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

const home = mkdtempSync(join(tmpdir(), 'dsh-recovery-'));
process.env.USERPROFILE = process.env.HOME = home;
process.env.DSH_ADAPTER_LOCK_DIR = join(home, 'locks');
test.after(() => rmSync(home, { force: true, recursive: true }));

const { WorkerRegistry } = await import('../src/hub/index.mjs');
const { appendHistory, readHistoryRecord } = await import('../src/history.mjs');

const abort = { kind: 'aborted', reason: { kind: 'disposed' } };
const goal = { id: 'goal-1', revision: 3, phase: 'active' };
const source = { kind: 'goal', goalId: goal.id, revision: 3 };
const completed = { kind: 'completed' };

function fixture(t, name, reason = abort) {
  const id = 'hub-' + name;
  const sessionId = 'session-' + name;
  appendHistory({
    id, sessionId, cwd: home, status: 'failed', stopReason: 'aborted', turn: 81,
    task: 'original', failureKind: 'agent_error', error: 'flush on a closed handle',
    role: 'developer', continued_from: 'parent', idempotencyKey: name,
    toolCalls: 10, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
  });
  const events = [];
  let send;
  function emit(type, data) {
    const event = { type, data, seq: 21797 + events.length, time: Date.now() };
    events.push(event);
    send?.({ id: sessionId }, event);
  }
  emit('turn/end', { turn: 81, reason });
  emit('goal/change', { operation: 'resume', goal });
  function start(turn, src = source) {
    emit('turn/start', { turn });
    emit('step/start', { turn, step: 1 });
    emit('user/message', { source: src });
  }
  async function boot() {
    const ctx = {
      on(name, listener) {
        assert.equal(name, 'session/event');
        send = listener;
        return () => { send = undefined; };
      },
      agents: { get: key => key === sessionId ? { session: { readEvents: async from => events.filter(e => e.seq >= from) } } : undefined },
    };
    const hub = new WorkerRegistry(ctx, { publish() {} });
    t.after(() => hub.dispose());
    await hub.observeRecoveries();
    return hub;
  }
  return { id, boot, start, emit };
}

test('restores a disposed continuation once, holds its checkout across goal rounds and settles the original receipt', async t => {
  const { id, start, boot, emit } = fixture(t, 'replay');
  start(82);
  emit('tool/call', { name: 'write' });
  const first = await boot();
  const active = first.view(first.jobs.get(id));
  assert.equal(active.status, 'running');
  assert.equal(active.error, null);
  assert.equal(active.failure_kind, null);
  assert.equal(active.recovery.interrupted_turn, 81);
  assert.equal(active.turn, 82);
  assert.equal(active.holds_lock, true);
  assert.equal(active.toolCalls, 11);
  assert.equal(first.priorDispatch('replay', 'parent').id, id);
  assert.throws(() => first.register({ cwd: home, id: 'other' }, true), /already held/);
  await assert.rejects(first.continueJob(id, 'again'), /running/);
  await assert.rejects(first.cancel(id), /native recovery/);
  await first.dispose();
  const hub = await boot();
  const job = hub.jobs.get(id);
  assert.equal(job.toolCalls, 11);
  emit('turn/end', { turn: 82, reason: completed });
  await setImmediate();
  assert.equal(job.status, 'running');
  start(83);
  emit('tool/call', { name: 'read' });
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'verified' }] } });
  emit('goal/change', { operation: 'complete', goal: { ...goal, phase: 'complete', revision: 4 } });
  assert.equal(job.status, 'running');
  emit('turn/end', { turn: 83, reason: completed });
  assert.equal(job.status, 'done');
  assert.equal(hub.view(job).holds_lock, false);
  const saved = readHistoryRecord(id);
  assert.equal(saved.toolCalls, 12);
  assert.equal(saved.recovery.state, 'completed');
  assert.equal(saved.result, 'verified');
  assert.equal(saved.failure_kind, null);
  const lines = readFileSync(join(home, '.config/dsh-adapter/history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.filter(line => JSON.parse(line).id === id).length, 1);
});

test('a second disposal can recover without recounting the first recovery', async t => {
  const { id, start, emit, boot } = fixture(t, 'twice');
  start(82);
  emit('tool/call', { name: 'first' });
  emit('turn/end', { turn: 82, reason: abort });
  start(83, { kind: 'session-auto-resume' });
  emit('tool/call', { name: 'second' });
  const hub = await boot();
  const job = hub.jobs.get(id);
  assert.equal(job.recovery.interrupted_turn, 82);
  assert.equal(job.recovery.source, 'session-auto-resume');
  assert.equal(job.toolCalls, 12);
  emit('turn/end', { turn: 83, reason: completed });
  assert.equal(readHistoryRecord(id).status, 'done');
});

test('a goal blocked after turn completion is not reported as success', async t => {
  const { id, start, boot, emit } = fixture(t, 'blocked');
  const hub = await boot();
  start(82);
  emit('turn/end', { turn: 82, reason: completed });
  emit('goal/change', { operation: 'block', goal: { ...goal, phase: 'blocked', revision: 4 } });
  assert.equal(hub.jobs.get(id).status, 'failed');
  assert.match(hub.jobs.get(id).error, /blocked/);
});

for (const [name, src, reason] of [
  ['manual', { kind: 'user' }], ['wrong-goal', { ...source, goalId: 'other' }],
  ['wrong-revision', { ...source, revision: 1 }], ['cancelled', source, { kind: 'aborted', reason: { kind: 'user' } }],
]) {
  test('does not attach unrelated turns: ' + name, async t => {
    const { id, start, boot } = fixture(t, name, reason);
    start(82, src);
    const hub = await boot();
    start(83);
    assert.equal(hub.jobs.has(id), false);
    assert.equal(readHistoryRecord(id).status, 'failed');
  });
}
