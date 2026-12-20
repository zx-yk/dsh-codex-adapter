// Mission task board: a lightweight, durable board of tasks that an orchestrator
// tracks across worker dispatches. Each task has a status, an optional owner,
// optional dependencies and linked worker job ids. It is deliberately smaller
// than the host's agent-team board so it works without team mode enabled and
// survives across MCP sessions (JSON file under ~/.config/dsh-adapter).
//
// The store is pure: callers pass `now` and every mutation persists atomically.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_MISSIONS = 50;
const MAX_TASKS = 200;
const STATUSES = new Set(['pending', 'in_progress', 'blocked', 'done', 'cancelled']);

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const newId = (prefix) => prefix + '-' + randomBytes(5).toString('hex');

function errorText(err) {
  if (err === null || err === undefined) return 'unknown error';
  return typeof err === 'string' ? err : String(err?.message ?? err);
}

export function createMissionStore({ file, now = () => new Date().toISOString(), maxMissions = MAX_MISSIONS, maxTasks = MAX_TASKS } = {}) {
  if (!file) throw new Error('createMissionStore needs a file path');
  let state = { version: 1, missions: [] };

  function load() {
    try {
      if (!existsSync(file)) return;
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && Array.isArray(raw.missions)) state = { version: 1, missions: raw.missions };
    } catch {
      state = { version: 1, missions: [] };
    }
  }

  function persist() {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    try { renameSync(tmp, file); } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
        try { writeFileSync(file, JSON.stringify(state, null, 2)); } finally { /* best effort */ }
        return;
      }
      throw err;
    }
  }

  load();

  function findMission(id) { return state.missions.find((m) => m.id === id); }

  return {
    listMissions() { return clone(state.missions); },
    getMission(id) { return clone(findMission(id) ?? null); },

    saveMission(input) {
      if (!input || typeof input !== 'object') throw new Error('mission must be an object');
      if (typeof input.title !== 'string' || input.title.trim() === '') throw new Error('mission title must be a non-empty string');
      const stamp = now();
      const existing = input.id ? findMission(input.id) : undefined;
      if (!existing && state.missions.length >= maxMissions) throw new Error(`mission limit reached (${maxMissions})`);
      const record = {
        id: existing?.id ?? newId('mission'),
        title: input.title.trim(),
        description: typeof input.description === 'string' ? input.description : '',
        createdAt: existing?.createdAt ?? stamp,
        updatedAt: stamp,
        tasks: existing?.tasks ?? [],
      };
      if (existing) state.missions[state.missions.indexOf(existing)] = record;
      else state.missions.push(record);
      persist();
      return clone(record);
    },

    removeMission(id) {
      const idx = state.missions.findIndex((m) => m.id === id);
      if (idx === -1) return false;
      state.missions.splice(idx, 1);
      persist();
      return true;
    },

    /** Add a task to a mission. */
    addTask(missionId, input) {
      const mission = findMission(missionId);
      if (!mission) throw new Error(`no such mission: ${missionId}`);
      if (!input || typeof input !== 'object') throw new Error('task must be an object');
      if (typeof input.subject !== 'string' || input.subject.trim() === '') throw new Error('task subject must be a non-empty string');
      if (mission.tasks.length >= maxTasks) throw new Error(`task limit reached (${maxTasks})`);
      const stamp = now();
      const task = {
        id: newId('task'),
        subject: input.subject.trim(),
        description: typeof input.description === 'string' ? input.description : '',
        status: 'pending',
        depends_on: Array.isArray(input.depends_on) ? [...new Set(input.depends_on)] : [],
        job_ids: [],
        notes: [],
        createdAt: stamp,
        updatedAt: stamp,
      };
      const known = new Set(mission.tasks.map((t) => t.id));
      for (const dep of task.depends_on) {
        if (!known.has(dep)) throw new Error(`unknown dependency: ${dep}`);
        if (dep === task.id) throw new Error('a task cannot depend on itself');
      }
      mission.tasks.push(task);
      mission.updatedAt = stamp;
      persist();
      return clone(task);
    },

    /** Update a task's status, subject, description or linked job ids. */
    updateTask(missionId, taskId, patch) {
      const mission = findMission(missionId);
      if (!mission) throw new Error(`no such mission: ${missionId}`);
      const task = mission.tasks.find((t) => t.id === taskId);
      if (!task) throw new Error(`no such task: ${taskId}`);
      if (!patch || typeof patch !== 'object') throw new Error('patch must be an object');
      if (patch.status !== undefined) {
        if (!STATUSES.has(patch.status)) throw new Error(`invalid status: ${patch.status}`);
        task.status = patch.status;
      }
      if (patch.subject !== undefined) {
        if (typeof patch.subject !== 'string' || patch.subject.trim() === '') throw new Error('task subject must be a non-empty string');
        task.subject = patch.subject.trim();
      }
      if (patch.description !== undefined) task.description = String(patch.description);
      if (patch.job_id !== undefined) {
        if (!task.job_ids.includes(patch.job_id)) task.job_ids.push(patch.job_id);
      }
      if (patch.note !== undefined) {
        task.notes.push({ at: now(), text: String(patch.note) });
        if (task.notes.length > 50) task.notes.splice(0, task.notes.length - 50);
      }
      task.updatedAt = now();
      mission.updatedAt = task.updatedAt;
      persist();
      return clone(task);
    },

    removeTask(missionId, taskId) {
      const mission = findMission(missionId);
      if (!mission) throw new Error(`no such mission: ${missionId}`);
      const idx = mission.tasks.findIndex((t) => t.id === taskId);
      if (idx === -1) return false;
      mission.tasks.splice(idx, 1);
      mission.updatedAt = now();
      persist();
      return true;
    },

    /** A mission's progress summary: counts by status and which tasks are ready. */
    summary(missionId) {
      const mission = findMission(missionId);
      if (!mission) return null;
      const byStatus = { pending: 0, in_progress: 0, blocked: 0, done: 0, cancelled: 0 };
      for (const t of mission.tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
      const doneIds = new Set(mission.tasks.filter((t) => t.status === 'done').map((t) => t.id));
      const ready = mission.tasks.filter((t) => t.status === 'pending' && (t.depends_on ?? []).every((d) => doneIds.has(d))).map((t) => t.id);
      return { mission_id: mission.id, total: mission.tasks.length, by_status: byStatus, ready };
    },
  };
}

export const MISSION_MAX = MAX_MISSIONS;
export const MISSION_TASK_MAX = MAX_TASKS;
