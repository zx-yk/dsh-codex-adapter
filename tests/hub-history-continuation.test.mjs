// A job that only survives in history.jsonl (the hub restarted, or pruneSettled
// dropped its in-memory row) can still be continued: the record carries the
// workspace, route metadata and DSH session id, so the hub resumes that
// session cold instead of answering `no such job`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-history-continue-'));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

const { appendHistory, historyRecord } = await import('../src/history.mjs');
const { WorkerRegistry } = await import('../src/hub/index.mjs');

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch {} });

function resumeRegistry(resumeImpl, mode = 'workspace-write') {
  const sent = [];
  let restricted = false;
  const resumeCalls = [];
  const agents = {
    async resume(options) {
      resumeCalls.push(options);
      if (resumeImpl) return resumeImpl(options);
      const listeners = new Map();
      const agentCtx = {
        get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode }) } : undefined,
        tools: {
          restrict({ deny }) {
            assert.ok(deny.includes('cua_run_code'));
            restricted = deny.includes('write');
            return () => { restricted = false; };
          },
          getRegistration: name => name === 'write' && !restricted,
        },
        on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
      };
      const agent = {
        ctx: agentCtx,
        session: {
          id: options.resumeSessionId,
          append(type, data) { if (type === 'sandbox/mode') mode = data.mode; },
        },
        whenIdle: async () => {},
        followup() {
          sent.push({ mode, restricted });
          for (const fn of listeners.get('session/event') ?? []) {
            fn(null, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
          }
        },
      };
      await options.setup(agentCtx, agent);
      return { agent, dispose: async () => {} };
    },
  };
  const ctx = {
    get: (name) => (name === 'agents' ? agents : undefined),
    agents,
    sessions: { flush: async () => {} },
    logger: { info() {}, warn() {} },
  };
  const registry = new WorkerRegistry(ctx, { publish() {}, writer: 'test' });
  registry.publish = () => {};
  registry.getConfig = () => ({ project_mode: 'per-cwd', stall_timeout_seconds: 600, idle_release_seconds: 300 });
  return { registry, resumeCalls, sent };
}

const baseRecord = {
  id: 'hub-42-hist', sessionId: 'session-history-1', tier: 'flash', provider: 'p', model: 'm', effort: 'high',
  status: 'done', source: 'codex', cwd: 'C:/repo', task: 'first task', singleProject: false,
};

test('cold and warm continuations can switch roles within native permissions', async t => {
  const parent = { ...baseRecord, id: 'hub-cold-review', role: 'reviewer', cwd: HOME };
  appendHistory(parent);
  const { registry, resumeCalls, sent } = resumeRegistry();
  t.after(() => registry.dispose());
  const mounted = [];
  const presets = {
    presetForSession: () => 'chosen',
    resolve: async id => ({ id }),
    mount: async (ctx, id) => mounted.push(id),
  };
  registry.ctx.get = name => name === 'agentPresets' ? presets : undefined;
  let job = parent;
  for (const role of ['developer', 'reviewer', 'developer']) {
    job = await registry.continueJob(job.id, 'next', { role, manage_lock: true });
    await job.promise;
    assert.equal(job.status, 'done', job.error);
    assert.equal(job.sessionId, parent.sessionId);
  }
  assert.equal(resumeCalls.length, 1);
  assert.deepEqual(mounted, ['chosen']);
  assert.deepEqual(sent, [
    { mode: 'workspace-write', restricted: false },
    { mode: 'read-only', restricted: true },
    { mode: 'workspace-write', restricted: false },
  ]);
});

test('a cold reviewer with a durable read-only sandbox stays read-only', async t => {
  const parent = { ...baseRecord, id: 'hub-pinned-review', role: 'reviewer', cwd: HOME };
  appendHistory(parent);
  const { registry, sent } = resumeRegistry(undefined, 'read-only');
  t.after(() => registry.dispose());
  const job = await registry.continueJob(parent.id, 'change', { role: 'developer' });
  await job.promise;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /read-only/);
  assert.equal(registry.view(job).holds_lock, false);
  assert.deepEqual(sent, []);
});

test('a history-only job resumes its DSH session and creates a continuation', async () => {
  appendHistory({ ...baseRecord, id: 'hub-42-hist' });
  const { registry, resumeCalls } = resumeRegistry();
  assert.equal(registry.jobs.has('hub-42-hist'), false, 'the job is not in this process memory');
  const next = await registry.continueJob('hub-42-hist', 'next step', { timeout_seconds: 30 });
  assert.equal(next.continued_from, 'hub-42-hist');
  assert.equal(next.sessionId, 'session-history-1');
  assert.equal(next.cwd, 'C:/repo');
  assert.equal(next.provider, 'p');
  assert.equal(next.model, 'm');
  assert.equal(next.effort, 'high');
  assert.equal(next.timeoutSeconds, 30);
  await next.promise;
  assert.equal(next.status, 'done', next.error);
  assert.equal(resumeCalls.length, 1);
  assert.equal(resumeCalls[0].resumeSessionId, 'session-history-1');
  assert.equal(resumeCalls[0].agentOptions.provider, 'p');
  assert.equal(resumeCalls[0].agentOptions.model, 'm');
  assert.equal(resumeCalls[0].agentOptions.reasoningEffort, 'high');
});

test('a continuation key survives a restart and belongs only to its original parent', async () => {
  const parent = { ...baseRecord, id: 'hub-original', idempotencyKey: 'initial' };
  appendHistory(parent);
  const { registry, resumeCalls } = resumeRegistry();
  const key = { idempotency_key: 'follow-up' };
  const resume = () => registry.continueJob(parent.id, 'same instruction', key);
  const [first, retry] = await Promise.all([resume(), resume()]);
  assert.equal(retry, first);
  await first.promise;
  assert.equal(first.status, 'done');
  assert.equal(resumeCalls.length, 1);
  await assert.rejects(registry.continueJob('hub-other', 'next', key), { status: 409 });
  await assert.rejects(registry.spawn({ task: 'new', ...key }), { status: 409 });
  await assert.rejects(registry.continueJob(parent.id, 'next', { idempotency_key: 'initial' }), { status: 409 });
  await assert.rejects(registry.continueJob(parent.id, 'next', { idempotency_key: '   ' }), /idempotency_key/);
  // The fixture suppresses automatic publishing. Persist the real completed job.
  appendHistory(first);
  const cold = resumeRegistry();
  const archived = await cold.registry.continueJob(parent.id, 'same instruction', key);
  assert.equal(archived.id, first.id);
  assert.equal(archived.from_history, true);
  await assert.rejects(cold.registry.continueJob(first.id, 'next', key), { status: 409 });
  assert.equal(cold.resumeCalls.length, 0);
  const another = await cold.registry.continueJob(parent.id, 'same instruction', { idempotency_key: 'new-round' });
  await another.promise;
  assert.notEqual(another.id, first.id);
  assert.equal(cold.resumeCalls.length, 1);
});

test('a missing DSH session is reported as such, not as an unknown job', async () => {
  appendHistory({ ...baseRecord, id: 'hub-43-hist', sessionId: 'session-gone' });
  const { registry } = resumeRegistry(async () => {
    const err = new Error('session "session-gone" not found');
    err.name = 'SessionPersistenceNotFoundError';
    throw err;
  });
  const next = await registry.continueJob('hub-43-hist', 'next');
  await next.promise;
  assert.equal(next.status, 'failed');
  assert.match(next.error, /session-gone/);
  assert.match(next.error, /not found on this machine/i);
  assert.match(next.error, /history record alone/i);
});

test('an id that is neither live nor historical is still unknown', async () => {
  const { registry } = resumeRegistry();
  await assert.rejects(() => registry.continueJob('hub-never-existed', 'x'), /no such job: hub-never-existed/);
});

test('historyRecord persists the grouping choice and old records fall back to the current setting', async () => {
  assert.equal(historyRecord({ id: 'hub-44', task: 'x', singleProject: true }).singleProject, true);
  // A record written before this field existed predicts singleProject from config.
  const { singleProject, ...oldRecord } = baseRecord;
  appendHistory({ ...oldRecord, id: 'hub-45-hist' });
  const { registry } = resumeRegistry();
  const next = await registry.continueJob('hub-45-hist', 'next');
  assert.equal(next.singleProject, false, 'per-cwd config -> singleProject false');
  await next.promise;
});
