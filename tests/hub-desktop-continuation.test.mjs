import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'hub-desktop-'));
process.env.USERPROFILE = process.env.HOME = home;
const cwd = join(home, 'repo');
mkdirSync(cwd);
test.after(() => rmSync(home, { recursive: true, force: true }));

const { appendHistory, readHistoryRecord } = await import('../src/history.mjs');
const { WorkerRegistry } = await import('../src/hub/index.mjs');

// The desktop owns the writer and exposes only the Agent. Its session header
// names the grouping project, while tools operate in the recorded checkout.
function desktop(t, { race = false, role = 'reviewer' } = {}) {
  const parent = {
    id: 'hub-desktop-' + role, sessionId: 'session-desktop-' + role, status: 'done',
    cwd, singleProject: true, task: 'original', role, provider: 'p', model: 'm',
  };
  appendHistory(parent);
  const events = new EventEmitter();
  const calls = [], sent = [];
  let mode = 'danger-full-access', denied = [], turn = 70;
  const session = {
    id: parent.sessionId, header: { cwd: home },
    append(type, data) {
      if (type === 'sandbox/mode') mode = data.mode;
      events.emit('session/event', session, { type, data });
    },
  };
  const services = {
    workingDirectory: { get: s => s === session && cwd, set: () => calls.push('moved') },
    approval: { setPolicy: () => calls.push('approval') },
    sandboxPolicy: { resolve: ({ session: s }) => s === session && { mode } },
    tools: {
      getRegistration: name => name === 'apply_patch' && !denied.includes(name),
      restrict({ deny }) { denied = deny; return () => { denied = []; }; },
    },
  };
  const ctx = {
    ...services, get: name => ctx[name], sessions: { flush: async () => {} },
    on(name, listener) {
      events.on(name, listener);
      return () => events.off(name, listener);
    },
  };
  const agent = {
    id: session.id, ctx, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    model: { select: () => calls.push('model') }, dispose: () => calls.push('disposed'),
    whenIdle: async () => {},
    followup(message) {
      const text = message.content[0].text;
      sent.push({ text, mode, denied: [...denied] });
      session.append('turn/start', { turn: ++turn });
      session.append('step/start', { turn, step: 1 });
      session.append('user/message', message);
      session.append('assistant/message', { message: { content: [{ type: 'text', text: 'reply ' + text }] } });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
    },
  };
  ctx.agents = {
    get: id => !race && id === session.id ? agent : undefined,
    async resume() {
      calls.push('resume');
      race = false;
      throw Object.assign(new Error(`session "${session.id}" is already owned by an active write handle`),
        { name: 'SessionAlreadyOwnedError' });
    },
  };
  const hub = new WorkerRegistry(ctx, { publish() {}, writer: 'test' });
  hub.getConfig = () => ({ idle_release_seconds: 300 });
  t.after(() => hub.dispose());
  const run = (text, key) => hub.continueJob(parent.id, text, { idempotency_key: key, manage_lock: true });
  const released = () => {
    assert.equal(mode, 'danger-full-access');
    assert.deepEqual(denied, []);
    assert.deepEqual(events.eventNames(), []);
  };
  return { hub, parent, run, agent, sent, calls, released };
}

test('native disposal owns persistence, while genuine flush errors on open sessions propagate', async t => {
  const { hub, run, agent } = desktop(t, { role: 'developer' });
  let flushes = 0;
  hub.ctx.sessions.flush = async () => { flushes++; throw new Error('disk full'); };
  const followup = agent.followup;
  agent.followup = message => {
    agent.session.append('turn/start', { turn: 81 });
    agent.session.append('user/message', message);
    agent.session.append('turn/end', { turn: 81, reason: { kind: 'aborted', reason: { kind: 'disposed' } } });
  };
  const interrupted = await run('do once', 'disposed');
  await interrupted.promise;
  assert.equal(flushes, 0);
  assert.equal(interrupted.failureKind, 'session_disposed');
  assert.equal(readHistoryRecord(interrupted.id).recovery.interrupted_turn, 81);
  agent.followup = followup;
  const failed = await run('ordinary', 'open');
  await failed.promise;
  assert.equal(flushes, 1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'disk full');
});

test('an idle desktop-owned reviewer resumes twice from history and leaves the desktop untouched', async t => {
  const { hub, parent, run, sent, calls, released } = desktop(t);
  assert.equal(hub.jobs.has(parent.id), false);
  hub.ctx.sessions.flush = async session => {
    const pending = hub.sessionJobs.get(session.id);
    assert.equal(pending.status, 'running');
    assert.equal(hub.view(pending).holds_lock, true);
  };
  for (const text of ['first', 'second']) {
    const [job, retry] = await Promise.all([run(text, text), run(text, text)]);
    assert.equal(retry.id, job.id);
    await job.promise;
    assert.equal(job.status, 'done', job.error);
    assert.equal(job.sessionId, parent.sessionId);
    assert.equal(job.continued_from, parent.id);
    assert.equal(job.stopReason, 'completed');
    assert.equal(readHistoryRecord(job.id).result, 'reply ' + text);
    assert.equal(job.workspaceHeld, false);
    released();
  }
  assert.deepEqual(sent.map(s => s.text), ['first', 'second']);
  for (const s of sent) {
    assert.equal(s.mode, 'read-only');
    assert.ok(s.denied.includes('write') && s.denied.includes('apply_patch'));
  }
  assert.deepEqual(calls, []);
});

test('an explicitly authorized continuation uses the current tools and keeps the original review read-only', async t => {
  const { hub, parent, run, calls, sent, released } = desktop(t);
  const options = { role: 'developer', idempotency_key: 'write-once' };
  const write = await hub.continueJob(parent.id, 'apply the change', options);
  assert.equal(hub.view(write).holds_lock, true);
  assert.equal(write.sessionId, parent.sessionId);
  await write.promise;
  assert.equal(write.status, 'done', write.error);
  assert.equal(readHistoryRecord(write.id).role, 'developer');
  assert.equal(readHistoryRecord(parent.id).role, 'reviewer');
  assert.equal((await hub.continueJob(parent.id, 'retry', options)).id, write.id);
  const differentRole = () => hub.continueJob(parent.id, 'another instruction', { ...options, role: 'reviewer' });
  await assert.rejects(differentRole(), { status: 409 });
  const review = await hub.continueJob(write.id, 'check my work', { role: 'reviewer', manage_lock: true });
  await review.promise;
  const inherited = await run('original review');
  await inherited.promise;
  assert.deepEqual(sent.map(s => s.mode), ['danger-full-access', 'read-only', 'read-only']);
  assert.deepEqual(sent[0].denied, ['cua_run_code']);
  assert.ok(sent.every(s => s.denied.includes('cua_run_code')));
  assert.ok(sent.slice(1).every(s => s.denied.includes('apply_patch')));
  assert.deepEqual(calls, []);
  // The role is part of the receipt after eviction as well.
  hub.jobs.delete(write.id);
  hub.idempotency.clear();
  await assert.rejects(differentRole(), { status: 409 });
  assert.equal((await hub.continueJob(parent.id, 'retry', options)).id, write.id);
  released();
});

test('an agent-local Computer Use registration is blocked only during the adapter turn', async t => {
  const { agent, hub, parent, released } = desktop(t);
  let check;
  agent.ctx.tools.guard = fn => { check = fn; return () => { check = undefined; }; };
  const send = agent.followup;
  for (const role of ['developer', 'reviewer']) {
    agent.followup = message => {
      assert.match(check({ name: 'cua_run_code' }), /unavailable/);
      assert.equal(check({ name: 'read' }), undefined);
      assert.equal(!!check({ name: 'edit' }), role === 'reviewer');
      send(message);
    };
    const job = await hub.continueJob(parent.id, 'no desktop', { role, manage_lock: true });
    await job.promise;
    assert.equal(job.status, 'done', job.error);
    assert.equal(check, undefined);
    released();
  }
});

test('a developer request cannot grant writes, run beside a writer or bypass role validation', async t => {
  const { hub, parent, agent, calls, sent, released } = desktop(t);
  const run = role => hub.continueJob(parent.id, 'try writing', { role });
  for (const role of [null, 'root', '']) await assert.rejects(run(role), /role must be/);
  agent.session.append('sandbox/mode', { mode: 'read-only' });
  await assert.rejects(run('developer'), /read-only/);
  agent.session.append('sandbox/mode', { mode: 'workspace-write' });
  const restore = agent.ctx.tools.restrict({ deny: ['apply_patch'] });
  await assert.rejects(run('developer'), /write tools/);
  restore();
  assert.equal(hub.jobs.size, 0);
  hub.jobs.set('writer', { id: 'writer', cwd, status: 'running' });
  await assert.rejects(run('developer'), /held by running job writer/);
  hub.jobs.delete('writer');
  assert.deepEqual(calls, []);
  assert.deepEqual(sent, []);
  agent.session.append('sandbox/mode', { mode: 'danger-full-access' });
  released();
});

test('a read-only desktop that takes ownership during resume receives no developer message', async t => {
  const { hub, parent, agent, calls, sent } = desktop(t, { race: true });
  agent.session.append('sandbox/mode', { mode: 'read-only' });
  const job = await hub.continueJob(parent.id, 'do not write', { role: 'developer' });
  await job.promise;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /read-only/);
  assert.equal(hub.view(job).holds_lock, false);
  assert.deepEqual(calls, ['resume']);
  assert.deepEqual(sent, []);
});

test('a desktop writer published during resume is reused after SessionAlreadyOwnedError', async t => {
  const { run, calls, sent, released } = desktop(t, { race: true, role: 'developer' });
  const job = await run('raced');
  await job.promise;
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.result, 'reply raced');
  assert.deepEqual(calls, ['resume']);
  assert.deepEqual(sent, [{ text: 'raced', mode: 'danger-full-access', denied: ['cua_run_code'] }]);
  released();
});

test('a rejected desktop follow-up releases the reviewer restrictions and listeners', async t => {
  const { run, agent, calls, released } = desktop(t);
  agent.followup = () => { throw new Error('prompt rejected'); };
  const job = await run('rejected');
  await job.promise;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /prompt rejected/);
  assert.equal(job.workspaceHeld, false);
  assert.deepEqual(calls, []);
  released();
});

test('cancelling a borrowed turn leaves the desktop writer and its next prompt alone', async t => {
  const { hub, agent, run, calls, released } = desktop(t);
  const next = { id: 'from-ui', source: { kind: 'user' } };
  let idle;
  const waiting = new Promise(resolve => { idle = resolve; });
  agent.whenIdle = () => waiting;
  const queue = agent.inbox.nextTurn;
  agent.inbox.remove = id => {
    const i = queue.findIndex(m => m.id === id);
    return i < 0 ? undefined : queue.splice(i, 1)[0];
  };
  agent.inbox.prepend = (target, message) => {
    assert.equal(target, 'next-turn');
    queue.unshift(message);
  };
  agent.inbox.clear = () => { queue.length = 0; };
  agent.inbox.replace = () => assert.fail('must not edit a desktop message');
  agent.followup = message => {
    if (agent.status === 'running') return queue.push(message);
    agent.status = 'running';
    agent.session.append('user/message', message);
  };
  agent.cancel = (reason, options) => {
    if (!options.keepInbox) agent.inbox.nextTurn.length = 0;
    agent.session.append('turn/end', { turn: 71, reason: { kind: 'aborted' } });
    agent.status = 'idle';
    idle();
  };
  const job = await run('cancel this');
  const posted = await hub.message(job.id, 'from adapter', { mode: 'queue' });
  agent.followup(next);
  assert.deepEqual(hub.inbox(job.id).next_turn.map(m => m.id), [posted.message_id]);
  assert.equal(hub.withdraw(job.id, next.id).removed, false);
  assert.equal(hub.editInbox(job.id, next.id, 'other text').replaced, false);
  assert.deepEqual(hub.clearInbox(job.id).message_ids, [posted.message_id]);
  const front = await hub.message(job.id, 'remove on cancel', { mode: 'queue', position: 'front' });
  assert.deepEqual(queue.map(m => m.id), [front.message_id, next.id]);
  await hub.cancel(job.id);
  await job.promise;
  assert.equal(job.status, 'cancelled');
  assert.equal(hub.view(job).holds_lock, false);
  assert.deepEqual(agent.inbox.nextTurn, [next]);
  assert.deepEqual(calls, []);
  released();
});

test('clearing a queued adapter message releases the reviewer before the next desktop turn is idle', async t => {
  const { hub, agent, run, released } = desktop(t);
  const { session, inbox } = agent;
  let idle;
  const waiting = new Promise(resolve => { idle = resolve; });
  agent.whenIdle = () => waiting;
  agent.steer = () => assert.fail('must not redirect a desktop prompt');
  agent.cancel = () => assert.fail('must not cancel a turn with desktop input pending');
  inbox.remove = id => {
    const index = inbox.nextTurn.findIndex(m => m.id === id);
    return index >= 0 && inbox.nextTurn.splice(index, 1)[0];
  };
  agent.followup = message => {
    if (agent.status === 'running') return inbox.nextTurn.push(message);
    agent.status = 'running';
    session.append('turn/start', { turn: 71 });
    session.append('step/start', { turn: 71, step: 1 });
    session.append('user/message', message);
  };
  const job = await run('review this');
  try {
    const next = { id: 'desktop-next', source: { kind: 'user' } };
    const posted = await hub.message(job.id, 'withdraw this', { mode: 'queue' });
    agent.followup(next);
    assert.deepEqual(hub.clearInbox(job.id).message_ids, [posted.message_id]);
    for (const mode of ['queue', 'interrupt']) {
      const reply = await hub.message(job.id, 'must not cross the desktop prompt', { mode });
      assert.equal(reply.accepted, false);
      assert.equal(reply.delivery, 'desktop-pending');
    }
    assert.deepEqual(inbox.nextTurn, [next]);
    session.append('assistant/message', { message: { content: [{ type: 'text', text: 'review result' }] } });
    session.append('turn/end', { turn: 71, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 72 });
    session.append('step/start', { turn: 72, step: 1 });
    session.append('user/message', inbox.nextTurn.shift());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(job.status, 'done');
    assert.equal(job.result, 'review result');
    assert.equal(hub.view(job).holds_lock, false);
    released();
  } finally {
    session.append('turn/end', { turn: 72, reason: { kind: 'completed' } });
    agent.status = 'idle';
    idle();
    await job.promise;
  }
});

test('an interrupted reviewer settles on its corrected reply before the next desktop turn is idle', async t => {
  const { hub, agent, run, released } = desktop(t);
  const { session, inbox } = agent;
  let turn = 70, waiting, idle;
  agent.whenIdle = () => waiting;
  agent.followup = agent.steer = message => {
    waiting = new Promise(resolve => { idle = resolve; });
    agent.status = 'running';
    session.append('turn/start', { turn: ++turn });
    session.append('step/start', { turn, step: 1 });
    session.append('user/message', message);
  };
  agent.cancel = () => {
    session.append('turn/end', { turn, reason: { kind: 'aborted' } });
    agent.status = 'idle';
    idle();
  };
  const job = await run('original review');
  try {
    const reply = await hub.message(job.id, 'correct this', { mode: 'interrupt' });
    assert.equal(reply.accepted, true);
    assert.equal(turn, 72);
    inbox.nextTurn.push({ id: 'desktop-next', source: { kind: 'user' } });
    session.append('assistant/message', { message: { content: [{ type: 'text', text: 'corrected' }] } });
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: ++turn });
    session.append('step/start', { turn, step: 1 });
    session.append('user/message', inbox.nextTurn.shift());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(job.status, 'done');
    assert.equal(job.result, 'corrected');
    assert.equal(hub.view(job).holds_lock, false);
    released();
  } finally {
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
    agent.status = 'idle';
    idle();
    await job.promise;
  }
});

test('another process owns the writer and no local agent can accept the message', async t => {
  const { hub, run, calls, sent, released } = desktop(t);
  hub.ctx.agents.get = () => undefined;
  const job = await run('do not fork');
  await job.promise;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /held outside this Hub/);
  assert.deepEqual(calls, ['resume']);
  assert.deepEqual(sent, []);
  assert.equal(hub.view(job).holds_lock, false);
  released();
});

test('a desktop approval-policy notice is context, not a pending user instruction', async t => {
  const { run, agent, sent, released } = desktop(t);
  agent.inbox.nextStep.push({
    id: 'approval-notice', role: 'user', source: { kind: 'user-approval' },
    content: [{ type: 'text', text: 'The user changed the approval policy.' }],
  });
  const job = await run('with context');
  await job.promise;
  assert.equal(job.status, 'done', job.error);
  assert.deepEqual(sent.map(s => s.text), ['with context']);
  released();
});

test('a busy desktop, pending input or a different active checkout rejects continuation before dispatch', async t => {
  const { hub, run, agent, calls, sent, released } = desktop(t);
  const refused = () => assert.rejects(run('must not run'), { status: 409 });
  agent.status = 'running';
  await refused();
  agent.status = 'idle';
  for (const queue of [agent.inbox.nextTurn, agent.inbox.nextStep]) {
    queue.push({ id: 'desktop-pending', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'queued by desktop' }] });
    await refused();
    assert.equal(queue.pop().id, 'desktop-pending');
  }
  agent.ctx.workingDirectory.get = () => home;
  await refused();
  assert.equal(hub.jobs.size, 0);
  assert.deepEqual(sent, []);
  assert.deepEqual(calls, []);
  released();
});
