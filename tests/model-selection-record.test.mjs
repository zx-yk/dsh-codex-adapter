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
