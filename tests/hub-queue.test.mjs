import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'adapter-queue-')));
process.env.HOME = process.env.USERPROFILE = home;
process.env.DSH_ADAPTER_LOCK_DIR = join(home, 'locks');
test.after(() => rmSync(home, { recursive: true, force: true }));
const { WorkerRegistry, diagnoseBindings } = await import('../src/hub/index.mjs');
const { acquireCwdLock, getCwdLocks, releaseCwdLockByJobId } = await import('../src/cwd-lock.mjs');
const { readHistoryRecord } = await import('../src/history.mjs');

function fixture(t) {
  const root = mkdtempSync(join(home, 'repo-'));
  const sub = join(root, 'src');
  mkdirSync(sub);
  const opened = [], writes = [], titles = [];
  const host = {
    sessionTitle: { rename: (_session, title) => titles.push(title) },
    loader: { await: () => delay(1) },
  };
  const gates = new Map();
  const hub = new WorkerRegistry({
    get: name => host[name],
    agents: {
      async create({ sessionId, meta }) {
        opened.push(meta.cwd);
        let turn;
        const agent = {
          session: { id: sessionId },
          whenIdle: () => turn,
          followup() {
            turn = new Promise(resolve => gates.set(sessionId, () => {
              hub.trackEvent(sessionId, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
              resolve();
            }));
          },
        };
        return { agent, dispose() { gates.get(sessionId)?.(); } };
      },
    },
    sessions: { flush() {} },
  }, { publish: jobs => writes.push(jobs) });
  hub.getConfig = () => ({ flash_provider: 'local', flash_model: 'test', queue_if_busy: true, project_mode: 'per-cwd' });
  t.after(() => hub.dispose());
  const start = (cwd = root, extra) => hub.spawn({ task: '检查订单\n执行细节', cwd, manage_lock: true, ...extra });
  const finish = async job => {
    await delay(0);
    gates.get(job.sessionId)();
    await job.promise;
  };
  return { root, sub, hub, opened, titles, writes, host, start, finish };
}

test('overlapping writers wait in order, siblings run, and waiting time is not execution time', async t => {
  const { hub, root, sub, start, finish, opened } = fixture(t);
  const a = await start(sub);
  const b = await start(root, { timeout_seconds: 15 });
  const c = await start(sub);
  const d = await start(root + '-other');
  assert.deepEqual(opened, [sub, d.cwd]);
  assert.equal(hub.view(b).waiting_for, a.id);
  assert.equal(hub.view(c).queue_position, 2);
  assert.equal(b.deadlineAt, null);
  b.lastEventAt = '2000-01-01T00:00:00Z';
  hub.sweepStalled();
  assert.equal(b.status, 'running');
  assert.equal(releaseCwdLockByJobId(a.id), false);
  assert.ok(getCwdLocks().some(x => x.holder.jobId === a.id));
  await finish(a);
  assert.equal(b.queued, false);
  assert.equal(Date.parse(b.deadlineAt) - Date.parse(b.startedAt), 15000);
  assert.equal(hub.view(c).waiting_for, b.id);
  assert.equal(hub.view(c).queue_position, 1);
  await finish(b);
  await finish(c);
  await finish(d);
  assert.deepEqual(opened, [sub, d.cwd, root, sub]);
  assert.deepEqual(getCwdLocks(), []);
});

test('both parent and child conflicts can be refused; a cancelled queue entry never opens a session', async t => {
  const { hub, root, sub, start, finish, opened } = fixture(t);
  for (const [first, next] of [[root, sub], [sub, root]]) {
    const active = await start(first);
    await assert.rejects(start(next, { queue_if_busy: false }), { status: 409, holder: active.id });
    const waiting = await start(next);
    await hub.cancel(waiting.id);
    await waiting.promise;
    assert.equal(waiting.status, 'cancelled');
    assert.equal(hub.waiting.size, 0);
    await finish(active);
  }
  assert.deepEqual(opened, [root, sub]);
});

test('a standalone process lock wakes the queue when released without any local job activity', async t => {
  const { root, sub, start, finish, opened } = fixture(t);
  const lock = acquireCwdLock({ cwd: root, backend: 'standalone', mode: 'standalone', jobId: 'external' });
  t.after(() => lock.release());
  const job = await start(sub);
  assert.equal(job.waitingFor, 'external');
  assert.deepEqual(opened, []);
  lock.release();
  for (let i = 0; job.queued && i < 30; i++) await delay(100);
  assert.equal(job.queued, false);
  await finish(job);
});

test('a failed lock retry wakes the failed job and lets the next workspace run', async t => {
  const { hub, root, sub, start, finish, opened } = fixture(t);
  const active = await start(root);
  const blocked = await start(sub);
  const sibling = await start(join(root, 'other'));
  const result = hub.wait(blocked.id, 5000);
  const claim = hub.claimWorkspace.bind(hub);
  t.mock.method(hub, 'claimWorkspace', job => {
    if (job === blocked) throw new Error('cannot remove stale lock');
    return claim(job);
  });
  await finish(active);
  await blocked.promise;
  assert.equal((await result).status, 'failed');
  assert.equal(blocked.failureKind, 'cwd_lock');
  assert.match(blocked.error, /cannot remove stale lock/);
  assert.equal(blocked.queued, false);
  assert.equal(blocked.waitingFor, undefined);
  assert.equal(blocked.wake, undefined);
  assert.equal(blocked.waiters.length, 0);
  assert.equal(hub.waiting.size, 0);
  assert.deepEqual(opened, [root, sibling.cwd]);
  await finish(sibling);
  assert.deepEqual(getCwdLocks(), []);
});

test('a cancelled warm agent yields to the next writer once native idle is confirmed', async t => {
  const { hub, start, finish } = fixture(t);
  const first = await start();
  const second = await start();
  first.handle.agent.cancel = () => { void finish(first); };
  await hub.cancel(first.id);
  await delay(0);
  assert.equal(first.status, 'cancelled');
  assert.equal(first.handle, null);
  assert.equal(second.queued, false);
  await finish(second);
  assert.deepEqual(getCwdLocks(), []);
});

test('diagnostics use only configured model catalogs, once per provider', async () => {
  const cfg = { flash_provider: 'local', flash_model: 'light', pro_provider: 'local', pro_model: 'large' };
  let count = 0;
  const llm = { listProviders: () => [{ id: 'local' }], listModels: () => { count++; return [{ id: 'light' }]; } };
  const { providers, bindings } = await diagnoseBindings(llm, cfg);
  assert.deepEqual(providers, ['local']);
  assert.equal(count, 1);
  assert.equal(bindings.flash.availability, 'available');
  assert.equal(bindings.pro.availability, 'missing');
  llm.listModels = () => { throw new Error('offline'); };
  assert.equal((await diagnoseBindings(llm, cfg)).bindings.flash.availability, 'unknown');
});

test('a steering message keeps its summary after delivery and in durable history', async t => {
  const { hub, start, finish } = fixture(t);
  const job = await start();
  job.handle.agent.steer = message => hub.trackEvent(job.sessionId, { type: 'user/message', data: message });
  await hub.message(job.id, '先检查库存\n补充细节', { mode: 'steer' });
  await finish(job);
  const [message] = readHistoryRecord(job.id).message_log;
  assert.equal(message.summary, '先检查库存');
  assert.equal(message.mode, 'steer');
  assert.equal(message.status, 'delivered');
});

test('identical simultaneous jobs and continuations are registered once and keep their session link', async t => {
  const { root, start, finish, hub, opened, titles } = fixture(t);
  const tasks = await Promise.all(Array.from({ length: 10 }, () => start(root, { idempotency_key: 'shared' })));
  assert.equal(new Set(tasks).size, 1);
  assert.equal(opened.length, 1);
  assert.deepEqual(titles, ['检查订单']);
  const job = tasks[0];
  await finish(job);
  const next = await hub.continueJob(job.id, '第二步', { manage_lock: true, idempotency_key: 'next' });
  assert.equal(await hub.continueJob(job.id, '第二步', { idempotency_key: 'next' }), next);
  await finish(next);
  assert.deepEqual(getCwdLocks(), []);
  assert.equal(next.sessionId, job.sessionId);
  assert.equal(readHistoryRecord(next.id).continued_from, job.id);
  assert.equal(readHistoryRecord(next.id).idempotency_key, 'next');
  assert.equal(readHistoryRecord(next.id).title, '第二步');
  assert.deepEqual(titles, ['检查订单']);
});

test('session project repair works after restart without running the task again', async t => {
  const { host, start, finish, hub, root, opened } = fixture(t);
  let failing = true;
  const attached = [];
  host.workspaceRegistry = { resolveByPath: async path => ({
    id: 'ws-1', path, title: 'Checkout',
    async attachSession(id) {
      if (failing) throw new Error('offline');
      attached.push(id);
    },
  }) };
  const job = await start();
  await finish(job);
  assert.equal(job.status, 'done');
  assert.equal(job.project.status, 'failed');
  assert.equal(readHistoryRecord(job.id).project.error, 'offline');
  hub.jobs.clear();
  failing = false;
  const result = await hub.retryProject(job.id);
  assert.equal(result.project.status, 'attached');
  assert.equal(readHistoryRecord(job.id).project.id, 'ws-1');
  assert.equal(readHistoryRecord(job.id).project.path, root);
  await hub.retryProject(job.id);
  assert.deepEqual(attached, [job.sessionId]);
  assert.equal(opened.length, 1);
});

test('event bursts share one progress write; the terminal snapshot is immediate and compact', async t => {
  const { hub, start, finish, writes } = fixture(t);
  const job = await start();
  const before = writes.length;
  for (let i = 0; i < 100; i++) hub.trackEvent(job.sessionId, { type: 'step/start', data: { step: i } });
  assert.equal(writes.length, before);
  assert.equal(hub.view(job).step, 99);
  await delay(200);
  assert.equal(writes.length, before + 1);
  assert.equal(writes.at(-1)[0].step, 99);
  await finish(job);
  assert.equal(writes.at(-1)[0].status, 'done');
  assert.equal(writes.at(-1)[0].events, undefined);
  assert.equal(hub.view(job).events.length, 12);
  assert.equal(hub.progressTimer, undefined);
});
