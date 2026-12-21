// Inbox clear, inject mode, queue-front ordering and delivery-ledger counters.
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

const msg = (id, text) => ({ id, content: [{ type: 'text', text }] });

function jobWith(id, agent) {
  return { id, sessionId: 's-' + id, status: 'running', messageLog: [], messages: { delivered: 0, pending: 0, refused: 0 }, waiters: [], handle: { agent } };
}

test('clearInbox empties both queues and marks every pending message withdrawn', () => {
  const r = registry();
  let cleared = 0;
  const inbox = {
    nextStep: [msg('a', 'one')], nextTurn: [msg('b', 'two')],
    clear() { cleared += 1; this.nextStep = []; this.nextTurn = []; },
  };
  const job = jobWith('hub-c1', { inbox });
  r.jobs.set(job.id, job);
  const out = r.clearInbox('hub-c1');
  assert.equal(out.cleared, 2);
  assert.deepEqual(out.message_ids, ['a', 'b']);
  assert.equal(cleared, 1);
  assert.equal(job.messageLog.find((m) => m.id === 'a')?.status, 'withdrawn');
  assert.equal(job.messageLog.find((m) => m.id === 'b')?.status, 'withdrawn');
  assert.deepEqual(job.messages, { delivered: 0, pending: 0, refused: 2 });
});

test('clearInbox falls back to removing pending ids when the host has no clear()', () => {
  const r = registry();
  const removed = [];
  const inbox = {
    nextStep: [msg('a', 'one')], nextTurn: [msg('b', 'two')],
    remove(id) { removed.push(id); return id !== 'b'; },
  };
  const job = jobWith('hub-c2', { inbox });
  r.jobs.set(job.id, job);
  const out = r.clearInbox('hub-c2');
  assert.equal(out.cleared, 1);
  assert.deepEqual(removed, ['a', 'b']);
  assert.equal(job.messageLog.find((m) => m.id === 'a')?.status, 'withdrawn');
});

test('clearInbox refuses a host without an inbox or with no way to clear it', () => {
  const r = registry();
  r.jobs.set('hub-c3', jobWith('hub-c3', {}));
  assert.throws(() => r.clearInbox('hub-c3'), /no agent\.inbox/);
  r.jobs.set('hub-c4', jobWith('hub-c4', { inbox: { nextStep: [], nextTurn: [] } }));
  assert.throws(() => r.clearInbox('hub-c4'), /no inbox\.clear or inbox\.remove/);
  assert.throws(() => r.clearInbox('hub-nope'), /no such job/);
});

test('inject mode adds to next-step without waking and does not count a queued turn', async () => {
  const r = registry();
  const calls = [];
  const agent = {
    steer: (m) => calls.push(['steer', m]),
    inject: (m) => calls.push(['inject', m]),
    whenIdle: async () => {},
    status: 'running',
  };
  const job = jobWith('hub-i1', agent);
  r.jobs.set(job.id, job);
  const out = await r.message('hub-i1', 'background context', { mode: 'inject' });
  assert.equal(out.delivery, 'injected');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'inject');
  assert.equal(job.queuedTurns ?? 0, 0);
  assert.equal(job.messageLog[0].status, 'queued');
  assert.deepEqual(job.messages, { delivered: 0, pending: 1, refused: 0 });
});

test('inject mode falls back to a non-waking send and errors without either API', async () => {
  const r = registry();
  const calls = [];
  const job = jobWith('hub-i2', { send: (m, target, wakeup) => calls.push([target, wakeup]) });
  r.jobs.set(job.id, job);
  const out = await r.message('hub-i2', 'context', { mode: 'inject' });
  assert.equal(out.delivery, 'injected');
  assert.deepEqual(calls, [['next-step', false]]);
  const bare = jobWith('hub-i3', {});
  r.jobs.set(bare.id, bare);
  await assert.rejects(() => r.message('hub-i3', 'x', { mode: 'inject' }), /inject mode is unavailable/);
});

test('position=front prepends a steer to next-step and wakes an idle driver', async () => {
  const r = registry();
  const prepends = [];
  let wakes = 0;
  const agent = {
    steer: () => { throw new Error('steer must not be used for a front insert'); },
    status: 'idle',
    wakeDriver: () => { wakes += 1; },
    inbox: { prepend: (target, message) => prepends.push([target, message.id]) },
  };
  const job = jobWith('hub-f1', agent);
  r.jobs.set(job.id, job);
  const out = await r.message('hub-f1', 'first please', { position: 'front' });
  assert.equal(out.delivery, 'steered');
  assert.equal(out.position, 'front');
  assert.equal(prepends.length, 1);
  assert.equal(prepends[0][0], 'next-step');
  assert.equal(wakes, 1);
});

test('position=front prepends a queued turn and still counts a queued turn', async () => {
  const r = registry();
  const prepends = [];
  const agent = {
    steer: () => {},
    status: 'running',
    inbox: { prepend: (target, message) => prepends.push([target, message.id]) },
  };
  const job = jobWith('hub-f2', agent);
  r.jobs.set(job.id, job);
  const out = await r.message('hub-f2', 'do this next', { mode: 'queue', position: 'front' });
  assert.equal(out.delivery, 'queued');
  assert.equal(prepends[0][0], 'next-turn');
  assert.equal(job.queuedTurns, 1);
});

test('position=front is rejected for interrupt and when the host has no prepend', async () => {
  const r = registry();
  const job = jobWith('hub-f3', { steer: () => {}, cancel: () => {}, whenIdle: async () => {} });
  r.jobs.set(job.id, job);
  await assert.rejects(() => r.message('hub-f3', 'x', { mode: 'interrupt', position: 'front' }), /position="front" is not supported/);
  await assert.rejects(() => r.message('hub-f3', 'x', { position: 'front' }), /no inbox\.prepend/);
  await assert.rejects(() => r.message('hub-f3', 'x', { position: 'middle' }), /position must be front \| back/);
});

test('messageCounts derives delivered, pending and refused from ledger states', () => {
  const r = registry();
  const job = { id: 'hub-m1', messageLog: [] };
  r.noteMessage(job, { id: 'a' }, 'queued');
  r.noteMessage(job, { id: 'b' }, 'claimed');
  r.noteMessage(job, { id: 'c' }, 'delivered');
  r.noteMessage(job, { id: 'd' }, 'discarded');
  r.noteMessage(job, { id: 'e' }, 'withdrawn');
  assert.deepEqual(job.messages, { delivered: 1, pending: 2, refused: 2 });
  r.noteMessage(job, { id: 'a' }, 'delivered');
  assert.deepEqual(job.messages, { delivered: 2, pending: 1, refused: 2 });
});
