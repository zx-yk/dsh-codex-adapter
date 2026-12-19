// Round 3: inbox inspection/withdraw/edit and persisted history query.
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
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 300 });
  return r;
}

function jobWithInbox(id, inbox) {
  return {
    id, sessionId: 's-' + id, status: 'running', messageLog: [],
    handle: { agent: { inbox } }, waiters: [],
  };
}

test('inbox lists next_step and next_turn with ledger status', () => {
  const r = registry();
  const msg = (id, text) => ({ id, content: [{ type: 'text', text }] });
  const job = jobWithInbox('hub-i1', {
    nextStep: [msg('m1', 'steer text')],
    nextTurn: [msg('m2', 'queued text')],
  });
  job.messageLog = [{ id: 'm1', status: 'queued' }, { id: 'm2', status: 'queued' }];
  r.jobs.set(job.id, job);
  const out = r.inbox('hub-i1');
  assert.equal(out.available, true);
  assert.equal(out.next_step[0].id, 'm1');
  assert.equal(out.next_step[0].text, 'steer text');
  assert.equal(out.next_turn[0].id, 'm2');
  assert.equal(out.next_step[0].status, 'queued');
});

test('inbox reports unavailable for a host without agent.inbox', () => {
  const r = registry();
  const job = { id: 'hub-i2', sessionId: 's-i2', status: 'running', handle: { agent: {} }, messageLog: [] };
  r.jobs.set(job.id, job);
  const out = r.inbox('hub-i2');
  assert.equal(out.available, false);
  assert.deepEqual(out.next_step, []);
  assert.deepEqual(out.next_turn, []);
});

test('withdraw removes a pending message and marks it withdrawn in the ledger', () => {
  const r = registry();
  let removedId = null;
  const job = jobWithInbox('hub-i3', { nextStep: [], nextTurn: [], remove(id) { removedId = id; return true; } });
  r.jobs.set(job.id, job);
  const out = r.withdraw('hub-i3', 'm-x');
  assert.equal(out.removed, true);
  assert.equal(removedId, 'm-x');
  assert.equal(job.messageLog.find((m) => m.id === 'm-x')?.status, 'withdrawn');
});

test('withdraw reports removed=false for an already-claimed message', () => {
  const r = registry();
  const job = jobWithInbox('hub-i4', { nextStep: [], nextTurn: [], remove() { return false; } });
  r.jobs.set(job.id, job);
  const out = r.withdraw('hub-i4', 'm-claimed');
  assert.equal(out.removed, false);
  assert.equal((job.messageLog ?? []).length, 0);
});

test('editInbox replaces the text of a pending message in place', () => {
  const r = registry();
  let replaced = null;
  const pending = { id: 'm-e', content: [{ type: 'text', text: 'old text' }], role: 'user' };
  const job = jobWithInbox('hub-i5', {
    nextStep: [pending], nextTurn: [],
    replace(id, next) { replaced = { id, next }; return true; },
  });
  r.jobs.set(job.id, job);
  const out = r.editInbox('hub-i5', 'm-e', 'new text');
  assert.equal(out.replaced, true);
  assert.equal(replaced.id, 'm-e');
  assert.equal(replaced.next.content[0].text, 'new text');
});

test('editInbox refuses a message that is no longer pending', () => {
  const r = registry();
  const job = jobWithInbox('hub-i6', { nextStep: [], nextTurn: [], replace() { return true; } });
  r.jobs.set(job.id, job);
  const out = r.editInbox('hub-i6', 'm-gone', 'new text');
  assert.equal(out.replaced, false);
  assert.match(out.note, /not pending/);
});

test('inbox/withdraw/edit reject an unknown job with a readable error', () => {
  const r = registry();
  assert.throws(() => r.inbox('hub-nope'), /no such job/);
  assert.throws(() => r.withdraw('hub-nope', 'm'), /no such job/);
  assert.throws(() => r.editInbox('hub-nope', 'm', 't'), /no such job/);
});
