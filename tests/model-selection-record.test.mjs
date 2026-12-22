// A hub worker records its resolved model selection in the Session log.
// DSH's model picker reads the session's modelSelection projection, and that
// projection learns a route only from a request/header event or a durable
// model/selection event; without the record a freshly spawned worker shows the
// model's default effort (off) instead of the effort it actually runs with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerRegistry } from '../src/hub/index.mjs';

test('a spawned worker records its resolved model selection as a durable session event', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = [];
  const listeners = new Map();
  const agent = {
    ctx: { on: (name, fn) => listeners.set(name, fn) },
    session: { id: 's-sel' },
    model: { select: (selection) => selected.push(selection) },
    whenIdle: async () => {},
    followup() {
      listeners.get('session/event')?.({}, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  };
  const agents = {
    async create({ setup }) { await setup(agent.ctx, agent); return { agent, dispose: async () => {} }; },
  };
  const ctx = { get: (name) => (name === 'agents' ? agents : undefined), agents, sessions: { flush: async () => {} } };
  const registry = new WorkerRegistry(ctx, { publish() {}, writer: 'test' });
  registry.publish = () => {};
  registry.getConfig = () => ({ project_mode: 'per-cwd', flash_provider: 'p', flash_model: 'm' });
  const job = await registry.spawn({ task: 'x', cwd: root, effort: 'high' });
  await job.promise;
  assert.equal(selected.length, 1);
  assert.deepEqual(selected[0], { provider: 'p', model: 'm', reasoningEffort: 'high' });
});

test('the selection record carries an explicit off effort', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = [];
  const listeners = new Map();
  const agent = {
    ctx: { on: (name, fn) => listeners.set(name, fn) },
    session: { id: 's-sel2' },
    model: { select: (selection) => selected.push(selection) },
    whenIdle: async () => {},
    followup() {
      listeners.get('session/event')?.({}, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  };
  const agents = {
    async create({ setup }) { await setup(agent.ctx, agent); return { agent, dispose: async () => {} }; },
  };
  const ctx = { get: (name) => (name === 'agents' ? agents : undefined), agents, sessions: { flush: async () => {} } };
  const registry = new WorkerRegistry(ctx, { publish() {}, writer: 'test' });
  registry.publish = () => {};
  registry.getConfig = () => ({ project_mode: 'per-cwd', flash_provider: 'p', flash_model: 'm' });
  // effort 'off' is an explicit selection id too and is recorded as such.
  const job = await registry.spawn({ task: 'x', cwd: root, effort: 'off' });
  await job.promise;
  assert.equal(selected.length, 1);
  assert.equal(selected[0].reasoningEffort, 'off');
});

test('the selection hooks follow the step modelSelection after the user changes effort in the session picker', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const handlers = new Map();
  const agent = {
    ctx: { on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); } },
    session: { id: 's-follow' },
    model: { select: () => {} },
    whenIdle: async () => {},
    followup() {
      handlers.get('session/event')?.[0]?.({}, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  };
  const agents = {
    async create({ setup }) { await setup(agent.ctx, agent); return { agent, dispose: async () => {} }; },
  };
  const ctx = { get: (name) => (name === 'agents' ? agents : undefined), agents, sessions: { flush: async () => {} } };
  const registry = new WorkerRegistry(ctx, { publish() {}, writer: 'test' });
  registry.publish = () => {};
  registry.getConfig = () => ({ project_mode: 'per-cwd', flash_provider: 'p', flash_model: 'm' });
  const job = await registry.spawn({ task: 'x', cwd: root, effort: 'high' });
  await job.promise;
  // The user selects a different effort in the DSH model picker: the step's
  // modelSelection carries it. The agent/request hook must echo that, not the
  // spawn-time effort, or DSH rejects the request.
  const assemble = handlers.get('system-prompt/assemble')[0];
  await assemble({ variables: {} }, { modelSelection: { provider: 'p', model: 'm', reasoningEffort: 'xhigh' } }, async () => ({ variables: {} }));
  const request = handlers.get('agent/request')[0];
  const proposed = await request({}, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'off', maxTokens: 10 }));
  assert.equal(proposed.reasoningEffort, 'xhigh');
  assert.equal(proposed.model, 'm');
});
