import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHookStore, HOOK_MAX } from '../src/hooks.mjs';

function makeStore(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-'));
  const file = join(dir, 'hooks.json');
  const store = createHookStore({ file, ...overrides });
  return { store, file, dir };
}

test('hook save validates and persists', () => {
  const { store, file, dir } = makeStore();
  const h = store.save({ name: 'review after done', event: 'job.done', task: 'review {{job_id}}' });
  assert.match(h.id, /^hook-/);
  assert.equal(h.enabled, true);
  const again = createHookStore({ file });
  assert.equal(again.list().length, 1);
  assert.throws(() => store.save({ name: 'x', task: 'y', event: 'nope' }), /event must be/);
  assert.throws(() => store.save({ name: '', task: 'y' }), /name must be/);
  assert.throws(() => store.save({ name: 'x', task: '' }), /task must be/);
  assert.throws(() => store.save({ name: 'x', task: 'y', match: { status: 'running' } }), /match.status/);
  assert.throws(() => store.save({ name: 'x', task: 'y', match: { tier: 'ultra' } }), /match.tier/);
  rmSync(dir, { recursive: true, force: true });
});

test('matching filters by event, status, tier, source and role', () => {
  const { store, dir } = makeStore();
  store.save({ name: 'all-settled', event: 'job.settled', task: 't1' });
  store.save({ name: 'failed-only', event: 'job.failed', task: 't2' });
  store.save({ name: 'pro-only', event: 'job.settled', task: 't3', match: { tier: 'pro' } });
  store.save({ name: 'dev-only', event: 'job.settled', task: 't4', match: { role: 'developer' } });
  const done = store.matching({ id: 'j1', status: 'done', tier: 'flash', role: 'developer', source: 'api' });
  assert.deepEqual(done.map((h) => h.name).sort(), ['all-settled', 'dev-only']);
  const failed = store.matching({ id: 'j2', status: 'failed', tier: 'pro', role: 'reviewer', source: 'api' });
  assert.deepEqual(failed.map((h) => h.name).sort(), ['all-settled', 'failed-only', 'pro-only']);
  const running = store.matching({ id: 'j3', status: 'running', tier: 'flash' });
  assert.equal(running.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('fire dispatches matching hooks and records the outcome', async () => {
  const { store, dir } = makeStore();
  store.save({ name: 'ok', event: 'job.done', task: 'follow up' });
  store.save({ name: 'disabled', event: 'job.done', task: 'never', enabled: false });
  const calls = [];
  const fired = await store.fire({ id: 'j1', status: 'done', cwd: '/repo', tier: 'flash', role: 'developer', source: 'api' }, async (spec) => { calls.push(spec); return { id: 'job-9' }; });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task, 'follow up');
  assert.equal(calls[0].source, 'hook');
  assert.equal(calls[0].triggeredBy, 'j1');
  assert.equal(fired[0].job_id, 'job-9');
  assert.equal(store.list()[0].runs, 1);
  assert.equal(store.list()[0].lastJobId, 'job-9');
  rmSync(dir, { recursive: true, force: true });
});

test('a follow-up never starts a new round, and counters survive reload', async (t) => {
  const { store, file, dir } = makeStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  store.save({ name: 'all', task: 'summarize' });
  store.save({ name: 'review', event: 'job.done', role: 'reviewer', task: 'review' });
  store.save({ name: 'elsewhere', match: { source: 'schedule' }, task: 'check' });
  const calls = [];
  const dispatch = spec => {
    calls.push(spec);
    return { id: 'job-' + calls.length };
  };
  await store.fire({ id: 'seed', status: 'done', source: 'codex' }, dispatch);
  assert.equal(calls.length, 2);
  for (const spec of calls.slice()) {
    assert.deepEqual(await store.fire({ ...spec, status: 'done' }, dispatch), []);
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(createHookStore({ file }).list().map(h => [h.runs, h.lastJobId]),
    [[1, 'job-1'], [1, 'job-2'], [0, null]]);
});

test('fire records a dispatch failure without throwing', async () => {
  const { store, dir } = makeStore();
  store.save({ name: 'boom', event: 'job.failed', task: 't' });
  const fired = await store.fire({ id: 'j2', status: 'failed', tier: 'flash', source: 'api' }, async () => { throw new Error('hub down'); });
  assert.match(fired[0].status, /^failed: hub down/);
  assert.equal(store.list()[0].runs, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('remove, setEnabled and cap', () => {
  const { store, dir } = makeStore({ maxHooks: 2 });
  const a = store.save({ name: 'a', task: 't' });
  store.save({ name: 'b', task: 't' });
  assert.throws(() => store.save({ name: 'c', task: 't' }), /limit/);
  assert.equal(store.setEnabled(a.id, false).enabled, false);
  assert.equal(store.setEnabled('nope', true), null);
  assert.equal(store.remove(a.id), true);
  assert.equal(store.remove('nope'), false);
  assert.equal(HOOK_MAX > 0, true);
  rmSync(dir, { recursive: true, force: true });
});
