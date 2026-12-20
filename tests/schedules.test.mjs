import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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