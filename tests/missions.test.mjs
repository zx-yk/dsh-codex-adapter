import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMissionStore, MISSION_MAX, MISSION_TASK_MAX } from '../src/missions.mjs';

function store(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mission-'));
  const file = join(dir, 'missions.json');
  return { s: createMissionStore({ file, ...overrides }), dir, file };
}

test('save mission validates and persists across reload', () => {
  const { s, file, dir } = store();
  const m = s.saveMission({ title: 'ship 0.2.20', description: 'finish the plan' });
  assert.match(m.id, /^mission-/);
  assert.equal(s.listMissions().length, 1);
  const again = createMissionStore({ file });
  assert.equal(again.listMissions()[0].title, 'ship 0.2.20');
  assert.throws(() => s.saveMission({ title: '' }), /title/);
  rmSync(dir, { recursive: true, force: true });
});

test('tasks track status, dependencies and linked jobs', () => {
  const { s, dir } = store();
  const m = s.saveMission({ title: 'm' });
  const a = s.addTask(m.id, { subject: 'first' });
  const b = s.addTask(m.id, { subject: 'second', depends_on: [a.id] });
  assert.equal(s.summary(m.id).ready.length, 1);
  assert.deepEqual(s.summary(m.id).ready, [a.id]);
  s.updateTask(m.id, a.id, { status: 'done', job_id: 'job-1', note: 'done via hub' });
  const after = s.summary(m.id);
  assert.deepEqual(after.ready, [b.id]);
  assert.equal(after.by_status.done, 1);
  assert.equal(s.getMission(m.id).tasks[0].job_ids[0], 'job-1');
  assert.throws(() => s.addTask(m.id, { subject: 'bad', depends_on: ['nope'] }), /unknown dependency/);
  assert.throws(() => s.updateTask(m.id, b.id, { status: 'weird' }), /invalid status/);
  rmSync(dir, { recursive: true, force: true });
});

test('remove mission/task and caps', () => {
  const { s, dir } = store({ maxMissions: 1, maxTasks: 1 });
  const m = s.saveMission({ title: 'm' });
  assert.throws(() => s.saveMission({ title: 'm2' }), /limit/);
  const t = s.addTask(m.id, { subject: 'only' });
  assert.throws(() => s.addTask(m.id, { subject: 'overflow' }), /limit/);
  assert.equal(s.removeTask(m.id, t.id), true);
  assert.equal(s.removeTask(m.id, 'nope'), false);
  assert.equal(s.removeMission(m.id), true);
  assert.equal(s.getMission(m.id), null);
  assert.equal(MISSION_MAX > 0 && MISSION_TASK_MAX > 0, true);
  rmSync(dir, { recursive: true, force: true });
});