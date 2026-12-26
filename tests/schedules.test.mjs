import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduleStore, SCHEDULE_MIN_INTERVAL_SECONDS, SCHEDULE_MAX } from '../src/schedules.mjs';

function store(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sched-'));
  const file = join(dir, 'schedules.json');
  const dispatched = [];
  const s = createScheduleStore({
    file,
    dispatch: async (spec) => { dispatched.push(spec); return { id: 'job-' + (dispatched.length) }; },
    ...overrides,
  });
  return { s, file, dispatched, dir };
}

test('save validates and persists a schedule that reloads', () => {
  const { s, file, dir } = store();
  const rec = s.save({ name: 'nightly', task: 'run tests', kind: 'interval', interval_seconds: 300 });
  assert.match(rec.id, /^sched-/);
  assert.equal(rec.enabled, true);
  assert.equal(s.list().length, 1);
  const again = createScheduleStore({ file });
  assert.equal(again.list()[0].name, 'nightly');
  rmSync(dir, { recursive: true, force: true });
});

test('save rejects invalid schedules', () => {
  const { s, dir } = store();
  assert.throws(() => s.save({}), /name/);
  assert.throws(() => s.save({ name: 'x', task: '' }), /task/);
  assert.throws(() => s.save({ name: 'x', task: 't', kind: 'interval', interval_seconds: SCHEDULE_MIN_INTERVAL_SECONDS - 1 }), /interval_seconds/);
  assert.throws(() => s.save({ name: 'x', task: 't', kind: 'once', at: 'nope' }), /at/);
  rmSync(dir, { recursive: true, force: true });
});

test('interval schedule ticks only when due and advances nextRunAt', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const { s, dispatched, dir } = store({ now: () => new Date(t0).toISOString() });
  s.save({ name: 'every', task: 'work', kind: 'interval', interval_seconds: 60 });
  const first = await s.tick(t0);
  assert.equal(first.length, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].source, 'schedule');
  const early = await s.tick(t0 + 30_000);
  assert.equal(early.length, 0);
  const second = await s.tick(t0 + 60_000);
  assert.equal(second.length, 1);
  assert.equal(second[0].runs, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('once schedule fires once and disables itself', async () => {
  const { s, dispatched, dir } = store();
  s.save({ name: 'one', task: 'once', kind: 'once', at: '2026-01-01T00:00:00Z' });
  const t = Date.parse('2026-01-01T00:00:01Z');
  const first = await s.tick(t);
  assert.equal(first.length, 1);
  assert.equal(first[0].enabled, false);
  const second = await s.tick(t + 1000);
  assert.equal(second.length, 0);
  assert.equal(dispatched.length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('restart mid-batch keeps earlier one-shots spent and recovers the interrupted registration', async t => {
  const at = '2026-01-01T00:00:00Z';
  const calls = [];
  const { s, file, dir } = store({
    dispatch: async (spec, register) => {
      calls.push(spec);
      const job = { id: 'job-' + spec.task };
      if (spec.task === 'B') copyFileSync(file, before);
      register(job);
      if (spec.task === 'B') copyFileSync(file, after);
      return job;
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = join(dir, 'before.json'), after = join(dir, 'after.json');
  for (const task of ['A', 'B']) s.save({ name: task, task, kind: 'once', at });
  await s.tick(Date.parse(at));
  assert.ok(calls[1].idempotency_key);
  assert.notEqual(calls[0].idempotency_key, calls[1].idempotency_key);

  for (const snapshot of [before, after]) {
    const replayed = [];
    const reloaded = createScheduleStore({ file: snapshot, dispatch: async spec => {
      replayed.push([spec.task, spec.idempotency_key]);
      return { id: 'job-B' };
    } });
    await reloaded.tick(Date.parse(at));
    assert.deepEqual(replayed, snapshot === before ? [['B', calls[1].idempotency_key]] : []);
    assert.deepEqual(reloaded.list().map(x => [x.lastJobId, x.runs, x.enabled]), [
      ['job-A', 1, false], ['job-B', 1, false],
    ]);
    assert.equal((await reloaded.tick(Date.parse(at))).length, 0);
  }
});

test('disabled schedules do not tick; setEnabled toggles', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const { s, dir } = store({ now: () => new Date(t0).toISOString() });
  const rec = s.save({ name: 'off', task: 'work', kind: 'interval', interval_seconds: 60, enabled: false });
  assert.equal((await s.tick(t0)).length, 0);
  s.setEnabled(rec.id, true);
  assert.equal((await s.tick(t0 + 60_000)).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('dispatch failure is recorded without losing the schedule', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const { s, dir } = store({ now: () => new Date(t0).toISOString(), dispatch: async () => { throw new Error('boom'); } });
  s.save({ name: 'fail', task: 'work', kind: 'interval', interval_seconds: 60 });
  const out = await s.tick(t0);
  assert.equal(out.length, 1);
  assert.match(out[0].lastStatus, /^failed: boom/);
  assert.equal(s.list()[0].runs, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('remove and the schedule cap', () => {
  const { s, dir } = store({ maxSchedules: 2 });
  const a = s.save({ name: 'a', task: 't', kind: 'interval', interval_seconds: 60 });
  s.save({ name: 'b', task: 't', kind: 'interval', interval_seconds: 60 });
  assert.throws(() => s.save({ name: 'c', task: 't', kind: 'interval', interval_seconds: 60 }), /limit/);
  assert.equal(s.remove(a.id), true);
  assert.equal(s.remove('nope'), false);
  assert.equal(s.list().length, 1);
  assert.equal(SCHEDULE_MAX > 0, true);
  rmSync(dir, { recursive: true, force: true });
});

test('updating non-timing fields preserves nextRunAt, lastRunAt and runs', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const { s, dir } = store({ now: () => new Date(t0).toISOString() });
  s.save({ name: 'keep', task: 'work', kind: 'interval', interval_seconds: 60 });
  const [ran] = await s.tick(t0);
  assert.equal(ran.lastRunAt, '2026-01-01T00:00:00.000Z');
  assert.equal(ran.nextRunAt, '2026-01-01T00:01:00.000Z');
  assert.equal(ran.runs, 1);
  const updated = s.save({ ...ran, name: 'renamed', task: 'changed', cwd: '/work', tier: 'pro', effort: 'high' });
  assert.equal(updated.name, 'renamed');
  assert.equal(updated.task, 'changed');
  assert.equal(updated.cwd, '/work');
  assert.equal(updated.tier, 'pro');
  assert.equal(updated.effort, 'high');
  assert.equal(updated.nextRunAt, ran.nextRunAt);
  assert.equal(updated.lastRunAt, ran.lastRunAt);
  assert.equal(updated.runs, 1);
  assert.equal((await s.tick(t0 + 30_000)).length, 0);
  assert.equal((await s.tick(t0 + 60_000)).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('once to interval without lastRunAt clears stale nextRunAt and ticks immediately', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const { s, dispatched, dir } = store({ now: () => '2026-01-01T00:00:00.000Z' });
  const saved = s.save({ name: 'once', task: 'x', kind: 'once', at: '2030-01-01T00:00:00.000Z' });
  assert.equal(saved.nextRunAt, '2030-01-01T00:00:00.000Z');
  const updated = s.save({ ...saved, kind: 'interval', interval_seconds: 60 });
  assert.equal(updated.kind, 'interval');
  assert.equal(updated.interval_seconds, 60);
  assert.equal(updated.at, undefined);
  assert.equal(updated.nextRunAt, null);
  const out = await s.tick(t0);
  assert.equal(out.length, 1);
  assert.equal(dispatched.length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('changing interval_seconds after a run recomputes nextRunAt from lastRunAt', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  let clock = t0;
  const { s, dir } = store({ now: () => new Date(clock).toISOString() });
  s.save({ name: 'every', task: 'work', kind: 'interval', interval_seconds: 60 });
  const [ran] = await s.tick(t0);
  assert.equal(ran.lastRunAt, '2026-01-01T00:00:00.000Z');
  clock = t0 + 30_000;
  const updated = s.save({ ...ran, interval_seconds: 120 });
  assert.equal(updated.interval_seconds, 120);
  assert.equal(updated.nextRunAt, new Date(t0 + 120_000).toISOString());
  assert.equal(updated.lastRunAt, ran.lastRunAt);
  assert.equal(updated.runs, 1);
  assert.equal((await s.tick(t0 + 90_000)).length, 0);
  assert.equal((await s.tick(t0 + 120_000)).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('changing a once schedule at updates nextRunAt', async () => {
  const { s, dispatched, dir } = store();
  const saved = s.save({ name: 'one', task: 'once', kind: 'once', at: '2030-01-01T00:00:00.000Z' });
  const updated = s.save({ ...saved, at: '2030-02-01T00:00:00.000Z' });
  assert.equal(updated.at, '2030-02-01T00:00:00.000Z');
  assert.equal(updated.nextRunAt, '2030-02-01T00:00:00.000Z');
  assert.equal((await s.tick(Date.parse('2030-01-01T00:00:00.000Z'))).length, 0);
  assert.equal((await s.tick(Date.parse('2030-02-01T00:00:00.000Z'))).length, 1);
  assert.equal(dispatched.length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('an already-run interval switched to once fires at the new at', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const { s, dispatched, dir } = store({ now: () => new Date(t0).toISOString() });
  s.save({ name: 'every', task: 'work', kind: 'interval', interval_seconds: 60 });
  const [ran] = await s.tick(t0);
  assert.equal(ran.runs, 1);
  assert.equal(dispatched.length, 1);
  const at = '2026-02-01T00:00:00.000Z';
  const atMs = Date.parse(at);
  const updated = s.save({ ...ran, kind: 'once', at, enabled: true });
  assert.equal(updated.kind, 'once');
  assert.equal(updated.at, at);
  assert.equal(updated.enabled, true);
  assert.equal(updated.nextRunAt, at);
  assert.equal(updated.runs, 0);
  assert.equal(updated.lastRunAt, ran.lastRunAt);
  assert.equal((await s.tick(atMs - 1)).length, 0);
  assert.equal(dispatched.length, 1);
  const out = await s.tick(atMs);
  assert.equal(out.length, 1);
  assert.equal(dispatched.length, 2);
  assert.equal(out[0].enabled, false);
  assert.equal((await s.tick(atMs + 1000)).length, 0);
  assert.equal(dispatched.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('an already-run once schedule fires again after moving at and re-enabling it', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  let clock = t0;
  const { s, dispatched, dir } = store({ now: () => new Date(clock).toISOString() });
  const firstAt = '2026-01-01T00:00:00.000Z';
  s.save({ name: 'one', task: 'once job', kind: 'once', at: firstAt, enabled: true });
  const [first] = await s.tick(t0);
  assert.equal(first.runs, 1);
  assert.equal(first.enabled, false);
  assert.equal(dispatched.length, 1);
  const renamed = s.save({ ...first, name: 'renamed' });
  assert.equal(renamed.runs, 1);
  assert.equal(renamed.nextRunAt, null);
  assert.equal(renamed.enabled, false);
  const secondAt = '2026-02-01T00:00:00.000Z';
  const secondMs = Date.parse(secondAt);
  const updated = s.save({ ...renamed, at: secondAt, enabled: true });
  assert.equal(updated.at, secondAt);
  assert.equal(updated.enabled, true);
  assert.equal(updated.nextRunAt, secondAt);
  assert.equal(updated.runs, 0);
  assert.equal(updated.lastRunAt, first.lastRunAt);
  assert.equal(updated.lastJobId, first.lastJobId);
  assert.equal((await s.tick(secondMs - 1)).length, 0);
  assert.equal(dispatched.length, 1);
  clock = secondMs;
  const out = await s.tick(secondMs);
  assert.equal(out.length, 1);
  assert.equal(dispatched.length, 2);
  assert.equal(out[0].enabled, false);
  assert.equal(out[0].lastRunAt, secondAt);
  assert.equal((await s.tick(secondMs + 1000)).length, 0);
  assert.equal(dispatched.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('overlapping ticks dispatch a due schedule only once', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const { s, dir } = store({
    now: () => new Date(t0).toISOString(),
    dispatch: async () => { calls += 1; await gate; return { id: 'job-' + calls }; },
  });
  s.save({ name: 'once', task: 'work', kind: 'once', at: '2026-01-01T00:00:00.000Z' });
  const first = s.tick(t0);
  const second = s.tick(t0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.length, 1);
  assert.equal(b.length, 0);
  assert.equal(s.list()[0].runs, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('a save during an in-flight tick keeps the recorded run', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  let calls = 0;
  const { s, dir } = store({
    now: () => new Date(t0).toISOString(),
    dispatch: async () => { calls += 1; await gate; return { id: 'job-' + calls }; },
  });
  const saved = s.save({ name: 'every', task: 'work', kind: 'interval', interval_seconds: 60 });
  const pending = s.tick(t0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const renamed = s.save({ id: saved.id, name: 'renamed', task: 'work', kind: 'interval', interval_seconds: 60 });
  assert.equal(renamed.name, 'renamed');
  release();
  const [out] = await Promise.all([pending]);
  assert.equal(out.length, 1);
  const rec = s.get(saved.id);
  assert.equal(rec.name, 'renamed');
  assert.equal(rec.runs, 1);
  assert.equal(rec.lastRunAt, new Date(t0).toISOString());
  assert.equal(rec.nextRunAt, new Date(t0 + 60_000).toISOString());
  rmSync(dir, { recursive: true, force: true });
});

test('a failed one-shot dispatch stays armed and retries on the next tick', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  let attempts = 0;
  const { s, dir } = store({
    now: () => new Date(t0).toISOString(),
    dispatch: async () => { attempts += 1; if (attempts === 1) throw new Error('boom'); return { id: 'job-' + attempts }; },
  });
  const saved = s.save({ name: 'once', task: 'work', kind: 'once', at: new Date(t0).toISOString() });
  const first = await s.tick(t0);
  assert.equal(first.length, 1);
  assert.match(first[0].lastStatus, /^failed: boom/);
  let rec = s.get(saved.id);
  assert.equal(rec.enabled, true);
  assert.equal(rec.runs, 1);
  assert.equal(rec.nextRunAt, new Date(t0).toISOString());
  const second = await s.tick(t0 + 1000);
  assert.equal(second.length, 1);
  assert.equal(second[0].lastStatus, 'dispatched');
  assert.equal(attempts, 2);
  rec = s.get(saved.id);
  assert.equal(rec.enabled, false);
  assert.equal(rec.nextRunAt, null);
  assert.equal(rec.runs, 2);
  assert.equal((await s.tick(t0 + 2000)).length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('an unacknowledged one-shot keeps its key until registration, even across reload', async t => {
  const keys = [];
  const dispatch = async (spec, register) => {
    keys.push(spec.idempotency_key);
    if (keys.length === 1) return null;
    register({ id: 'accepted' });
    throw new Error('response lost after registration');
  };
  const { s, file, dir } = store({ dispatch });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  s.save({ task: 'work', name: 'once', kind: 'once', at: '2026-01-01T00:00:00Z' });
  const [first] = await s.tick(Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(first.enabled, true);
  const reloaded = createScheduleStore({ file, dispatch });
  const [saved] = await reloaded.tick(Date.parse('2026-01-01T00:00:01Z'));
  assert.equal(keys[0], keys[1]);
  assert.equal(saved.lastJobId, 'accepted');
  assert.equal(saved.enabled, false);
  assert.equal(saved.pending, undefined);
});

test('updating without enabled preserves a disabled schedule', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const { s, dir } = store({ now: () => new Date(t0).toISOString() });
  const created = s.save({ name: 'off', task: 'work', kind: 'interval', interval_seconds: 60 });
  s.setEnabled(created.id, false);
  const updated = s.save({ id: created.id, name: 'still off', task: 'work', kind: 'interval', interval_seconds: 60 });
  assert.equal(updated.enabled, false);
  assert.equal((await s.tick(t0 + 60_000)).length, 0);
  const enabled = s.save({ id: created.id, name: 'on', task: 'work', kind: 'interval', interval_seconds: 60, enabled: true });
  assert.equal(enabled.enabled, true);
  assert.equal((await s.tick(t0 + 120_000)).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('updating a spent once without timing or enabled keeps it disabled', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const { s, dir } = store({ now: () => new Date(t0).toISOString() });
  const at = new Date(t0).toISOString();
  const saved = s.save({ name: 'one', task: 'once', kind: 'once', at });
  assert.equal((await s.tick(t0)).length, 1);
  const updated = s.save({ id: saved.id, name: 'renamed' });
  assert.equal(updated.enabled, false);
  assert.equal(updated.at, at);
  assert.equal(updated.runs, 1);
  assert.equal(updated.nextRunAt, null);
  assert.equal((await s.tick(t0 + 1000)).length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('an update that omits optional fields preserves the stored configuration', async () => {
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const { s, dir } = store({ now: () => new Date(t0).toISOString() });
  const created = s.save({
    name: 'full', task: 'work', kind: 'interval', interval_seconds: 60,
    cwd: '/work', tier: 'pro', effort: 'high', role: 'reviewer', budget: { tokens: 1000 }, enabled: true,
  });
  const [ran] = await s.tick(t0);
  const updated = s.save({ id: created.id, name: 'renamed' });
  assert.equal(updated.name, 'renamed');
  assert.equal(updated.task, 'work');
  assert.equal(updated.kind, 'interval');
  assert.equal(updated.interval_seconds, 60);
  assert.equal(updated.cwd, '/work');
  assert.equal(updated.tier, 'pro');
  assert.equal(updated.effort, 'high');
  assert.equal(updated.role, 'reviewer');
  assert.deepEqual(updated.budget, { tokens: 1000 });
  assert.equal(updated.enabled, true);
  assert.equal(updated.runs, ran.runs);
  assert.equal(updated.nextRunAt, ran.nextRunAt);
  assert.equal(updated.lastRunAt, ran.lastRunAt);
  const cleared = s.save({ id: created.id, cwd: null, effort: null, role: null, budget: null });
  assert.equal(cleared.cwd, null);
  assert.equal(cleared.effort, null);
  assert.equal(cleared.role, null);
  assert.equal(cleared.budget, null);
  rmSync(dir, { recursive: true, force: true });
});
