// A hub spawn must not let two workers into one workspace. The guard used to
// run before two awaits (loader.await() and presets.resolve()), so two
// concurrent spawns for the same cwd both passed the check and both started
// writing the repo - the exact corruption the guardrail exists to prevent.
//
// The fix repeats the check synchronously immediately before the job is
// registered. This test drives that window directly: the fake loader/presets
// yield control between the early check and the registration.

import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';
import { canonicalCwd } from '../src/paths.mjs';

const shard = { publish() {}, writer: 'test' };
const CWD = 'C:/repo/concurrent';
// Jobs store the canonical form (backslashes on Windows), so comparisons must
// use it too - a raw 'C:/repo/x' never matches a Windows job cwd.
const KEY = canonicalCwd(CWD);

/** A context whose awaited services yield, widening the race window. */
function racyCtx({ createDelayMs = 0 } = {}) {
  const created = [];
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    created,
    get(name) {
      if (name === 'loader') return { await: () => tick() };
      if (name === 'agentPresets') return { resolve: async () => { await tick(); return { id: 'default' }; } };
      if (name === 'workspaceRegistry') return undefined;
      if (name === 'approval') return undefined;
      return undefined;
    },
    agents: {
      create: async () => {
        await new Promise((r) => setTimeout(r, createDelayMs));
        const handle = {
          agent: {
            whenIdle: async () => {},
            followup: () => {},
            session: {},
          },
          dispose: async () => {},
        };
        created.push(handle);
        return handle;
      },
    },
    sessions: { flush: async () => {} },
    logger: { info() {}, warn() {} },
  };
}

function registry(ctx) {
  const r = new WorkerRegistry(ctx, shard);
  // Pin the tier so spawn() does not probe providers.
  r.getConfig = () => ({ flash_provider: 'test-provider', flash_model: 'test-model', default_timeout_seconds: 1800 });
  return r;
}

test('two concurrent spawns for one cwd: exactly one is registered', async () => {
  const ctx = racyCtx();
  const r = registry(ctx);
  const results = await Promise.allSettled([
    r.spawn({ task: 'first writer', tier: 'flash', cwd: CWD, allow_concurrent_cwd: false }),
    r.spawn({ task: 'second writer', tier: 'flash', cwd: CWD, allow_concurrent_cwd: false }),
  ]);
  const ok = results.filter((x) => x.status === 'fulfilled');
  const failed = results.filter((x) => x.status === 'rejected');
  assert.equal(ok.length, 1, 'exactly one spawn may win the workspace');
  assert.equal(failed.length, 1, 'the loser must be refused, not queued');
  assert.match(String(failed[0].reason?.message ?? ''), /already held by running job/);
  // The stub agent idles immediately, so the winner may already have settled
  // to done/failed. What matters is that exactly ONE job was ever registered
  // for this cwd: a second registration is the corruption the guard prevents.
  const registered = [...r.jobs.values()].filter((j) => j.cwd === KEY);
  assert.equal(registered.length, 1, 'only one job may be registered for the cwd');
  assert.equal(r.sessionJobs.size, 1, 'only one session may be registered for the cwd');
});

test('allow_concurrent_cwd permits parallel spawns only for the read-only reviewer role', async () => {
  const ctx = racyCtx();
  const r = registry(ctx);
  const results = await Promise.allSettled([
    r.spawn({ task: 'read a', tier: 'flash', cwd: CWD, allow_concurrent_cwd: true, role: 'reviewer' }),
    r.spawn({ task: 'read b', tier: 'flash', cwd: CWD, allow_concurrent_cwd: true, role: 'reviewer' }),
  ]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 2);
});

test('allow_concurrent_cwd with the default developer role is refused', async () => {
  const ctx = racyCtx();
  const r = registry(ctx);
  await assert.rejects(
    () => r.spawn({ task: 'write a', tier: 'flash', cwd: CWD, allow_concurrent_cwd: true }),
    /allow_concurrent_cwd requires role=reviewer/,
  );
  assert.equal(r.jobs.size, 0);
});
