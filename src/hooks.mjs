// Event hooks for worker jobs.
//
// A hook reacts to a terminal job event by dispatching another worker job (for
// example: when a developer job finishes, run a reviewer on the same cwd).
// Hooks are stored as JSON under ~/.config/dsh-adapter/hooks.json and are
// evaluated by the hub right after a job settles. Dispatch is best-effort and
// never throws back into the job lifecycle.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_HOOKS = 100;
const EVENTS = new Set(['job.settled', 'job.done', 'job.failed', 'job.cancelled']);

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const newId = () => 'hook-' + randomBytes(5).toString('hex');

function errorText(err) {
  if (err === null || err === undefined) return 'unknown error';
  return typeof err === 'string' ? err : String(err?.message ?? err);
}

export function createHookStore({ file, now = () => new Date().toISOString(), maxHooks = MAX_HOOKS } = {}) {
  if (!file) throw new Error('createHookStore needs a file path');
  let state = { version: 1, hooks: [] };

  function load() {
    try {
      if (!existsSync(file)) return;
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && Array.isArray(raw.hooks)) state = { version: 1, hooks: raw.hooks };
    } catch {
      state = { version: 1, hooks: [] };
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

  function validate(input) {
    if (!input || typeof input !== 'object') throw new Error('hook must be an object');
    const event = input.event ?? 'job.settled';
    if (!EVENTS.has(event)) throw new Error('event must be one of job.settled, job.done, job.failed, job.cancelled');
    if (typeof input.name !== 'string' || input.name.trim() === '') throw new Error('hook name must be a non-empty string');
    if (typeof input.task !== 'string' || input.task.trim() === '') throw new Error('hook task must be a non-empty string');
    const match = input.match ?? {};
    if (match && typeof match !== 'object') throw new Error('match must be an object');
    if (match.status !== undefined && !['done', 'failed', 'cancelled', 'needs_input'].includes(match.status)) {
      throw new Error('match.status must be a terminal status');
    }
    if (match.tier !== undefined && !['flash', 'pro'].includes(match.tier)) throw new Error('match.tier must be flash or pro');
    return event;
  }

  return {
    list() { return clone(state.hooks); },

    get(id) { return clone(state.hooks.find((h) => h.id === id) ?? null); },

    save(input) {
      const event = validate(input);
      const existing = input.id ? state.hooks.find((h) => h.id === input.id) : undefined;
      const stamp = now();
      const hook = {
        id: existing?.id ?? newId(),
        name: input.name.trim(),
        event,
        match: input.match ?? {},
        task: input.task,
        cwd: input.cwd ?? null,
        tier: input.tier ?? 'flash',
        effort: input.effort ?? null,
        role: input.role ?? null,
        budget: input.budget ?? null,
        enabled: input.enabled !== false,
        createdAt: existing?.createdAt ?? stamp,
        updatedAt: stamp,
        runs: existing?.runs ?? 0,
        lastRunAt: existing?.lastRunAt ?? null,
        lastJobId: existing?.lastJobId ?? null,
        lastStatus: existing?.lastStatus ?? null,
      };
      if (!existing && state.hooks.length >= maxHooks) throw new Error(`hook limit reached (${maxHooks})`);
      if (existing) state.hooks[state.hooks.indexOf(existing)] = hook;
      else state.hooks.push(hook);
      persist();
      return clone(hook);
    },

    remove(id) {
      const idx = state.hooks.findIndex((h) => h.id === id);
      if (idx === -1) return false;
      state.hooks.splice(idx, 1);
      persist();
      return true;
    },

    setEnabled(id, enabled) {
      const h = state.hooks.find((x) => x.id === id);
      if (!h) return null;
      h.enabled = enabled === true;
      h.updatedAt = now();
      persist();
      return clone(h);
    },

    /** Hooks whose event + match apply to a settled job view. */
    matching(job) {
      if (!job || typeof job !== 'object') return [];
      const status = job.status;
      const event = status === 'done' ? 'job.done' : status === 'failed' ? 'job.failed' : status === 'cancelled' ? 'job.cancelled' : null;
      return state.hooks.filter((h) => {
        if (!h.enabled) return false;
        if (h.event === 'job.settled') {
          if (!['done', 'failed', 'cancelled', 'needs_input'].includes(status)) return false;
        } else if (h.event !== event) {
          return false;
        }
        const m = h.match ?? {};
        if (m.status !== undefined && m.status !== status) return false;
        if (m.tier !== undefined && m.tier !== job.tier) return false;
        if (m.source !== undefined && m.source !== job.source) return false;
        if (m.role !== undefined && (job.role ?? 'developer') !== m.role) return false;
        return true;
      }).map(clone);
    },

    /** Fire matching hooks for a settled job via `dispatch`; never throws. */
    async fire(job, dispatch) {
      if (typeof dispatch !== 'function') return [];
      const fired = [];
      for (const hook of state.hooks.filter((h) => this.matching(job).some((m) => m.id === h.id))) {
        const stamp = now();
        let status = 'dispatched';
        let jobId = null;
        try {
          const result = await dispatch({
            task: hook.task,
            cwd: hook.cwd ?? job.cwd ?? undefined,
            tier: hook.tier,
            effort: hook.effort ?? undefined,
            role: hook.role ?? undefined,
            budget: hook.budget ?? undefined,
            source: 'hook',
            hookId: hook.id,
            triggeredBy: job.id,
          });
          jobId = result?.id ?? null;
        } catch (err) {
          status = 'failed: ' + errorText(err);
        }
        hook.lastRunAt = stamp;
        hook.lastJobId = jobId;
        hook.lastStatus = status;
        hook.runs = (hook.runs ?? 0) + 1;
        fired.push({ hook_id: hook.id, job_id: jobId, status });
      }
      if (fired.length > 0) persist();
      return fired;
    },
  };
}

export const HOOK_MAX = MAX_HOOKS;
