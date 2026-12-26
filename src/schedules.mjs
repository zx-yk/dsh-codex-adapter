// Durable periodic dispatch schedules for worker jobs.
//
// A schedule is a small record (cron-like interval or one-shot) that the hub
// evaluates on its watchdog tick. When due it dispatches a worker job through
// the same WorkerRegistry.spawn path as a manual dispatch, so budgets, locks
// and history apply unchanged. Persisted as JSON so schedules survive restarts.
//
// The module is pure (no timers): the caller passes `now` and a `dispatch`
// function, which keeps it unit-testable and avoids a second event loop.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_SCHEDULES = 100;
const MIN_INTERVAL_SECONDS = 60;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function errorText(err) {
  if (err === null || err === undefined) return 'unknown error';
  return typeof err === 'string' ? err : String(err?.message ?? err);
}

function newId() {
  return 'sched-' + randomBytes(5).toString('hex');
}

function validInterval(seconds) {
  return Number.isFinite(Number(seconds)) && Number(seconds) >= MIN_INTERVAL_SECONDS;
}

export function createScheduleStore({ file, now = () => new Date().toISOString(), dispatch, maxSchedules = MAX_SCHEDULES } = {}) {
  if (!file) throw new Error('createScheduleStore needs a file path');
  let state = { version: 1, schedules: [] };

  function load() {
    try {
      if (!existsSync(file)) return;
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && Array.isArray(raw.schedules)) state = { version: 1, schedules: raw.schedules };
    } catch {
      state = { version: 1, schedules: [] };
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

  // tick() awaits dispatch(), so two tick() calls could otherwise both see
  // the same schedule due and dispatch it twice (the 30s timer can overlap a
  // slow dispatch, and the HTTP/tool tick routes can be called concurrently).
  // Serialize ticks like the Host schedule's management FIFO.
  let tickQueue = Promise.resolve();

  function validate(schedule) {
    if (!schedule || typeof schedule !== 'object') throw new Error('schedule must be an object');
    if (typeof schedule.name !== 'string' || schedule.name.trim() === '') throw new Error('schedule name must be a non-empty string');
    if (typeof schedule.task !== 'string' || schedule.task.trim() === '') throw new Error('schedule task must be a non-empty string');
    const kind = schedule.kind ?? 'interval';
    if (kind !== 'interval' && kind !== 'once') throw new Error("schedule kind must be 'interval' or 'once'");
    if (kind === 'interval' && !validInterval(schedule.interval_seconds)) {
      throw new Error(`interval_seconds must be >= ${MIN_INTERVAL_SECONDS}`);
    }
    if (kind === 'once') {
      const at = Date.parse(schedule.at ?? '');
      if (!Number.isFinite(at)) throw new Error('once schedule needs a valid ISO `at` timestamp');
    }
    return kind;
  }

  return {
    list() { return clone(state.schedules); },

    get(id) { return clone(state.schedules.find((s) => s.id === id) ?? null); },

    save(input) {
      if (!input || typeof input !== 'object') validate(input);
      const existing = input.id ? state.schedules.find((s) => s.id === input.id) : undefined;
      // Update is a patch: omitted fields keep their stored values (in
      // particular cwd/tier/effort/role/budget must not silently fall back to
      // defaults when only the timing or name changes). Explicit null clears.
      const source = existing ? { ...existing } : {};
      for (const [key, value] of Object.entries(input)) {
        if (value !== undefined) source[key] = value;
      }
      const kind = validate(source);
      const stamp = now();
      const at = kind === 'once' ? new Date(source.at).toISOString() : null;
      const intervalSeconds = kind === 'interval' ? Number(source.interval_seconds) : null;
      const timingChanged = Boolean(existing) && (
        existing.kind !== kind ||
        (kind === 'once'
          ? existing.at !== at
          : Number(existing.interval_seconds) !== intervalSeconds)
      );
      // A successful run of a one-shot clears nextRunAt and disables it; a
      // timing change (interval -> once, or a moved `at`) arms a genuinely
      // new trigger, so reset the run counter kept as history and let the
      // nextRunAt gate pass. lastRunAt/lastJobId/lastStatus stay as history;
      // non-timing updates keep runs/nextRunAt untouched.
      const rearmOnce = timingChanged && kind === 'once';
      let nextRunAt;
      if (!existing) {
        nextRunAt = kind === 'once' ? at : null;
      } else if (!timingChanged) {
        nextRunAt = existing.nextRunAt ?? null;
      } else if (kind === 'once') {
        nextRunAt = at;
      } else if (existing.lastRunAt) {
        const lastRun = Date.parse(existing.lastRunAt);
        nextRunAt = Number.isFinite(lastRun)
          ? new Date(lastRun + intervalSeconds * 1000).toISOString()
          : null;
      } else {
        nextRunAt = null;
      }
      const record = {
        id: existing?.id ?? newId(),
        name: String(source.name).trim(),
        task: String(source.task),
        kind,
        ...(kind === 'interval' ? { interval_seconds: intervalSeconds } : { at }),
        cwd: source.cwd ?? null,
        tier: source.tier ?? 'flash',
        effort: source.effort ?? null,
        role: source.role ?? null,
        budget: source.budget ?? null,
        enabled: source.enabled === undefined ? true : source.enabled === true,
        createdAt: existing?.createdAt ?? stamp,
        updatedAt: stamp,
        nextRunAt,
        lastRunAt: existing?.lastRunAt ?? null,
        lastJobId: existing?.lastJobId ?? null,
        lastStatus: existing?.lastStatus ?? null,
        runs: rearmOnce ? 0 : (existing?.runs ?? 0),
        ...(!timingChanged && existing?.pending ? { pending: existing.pending } : {}),
      };
      if (!existing && state.schedules.length >= maxSchedules) {
        throw new Error(`schedule limit reached (${maxSchedules})`);
      }
      if (existing) {
        // Mutate in place, dropping fields the new kind no longer has. A tick
        // that is awaiting dispatch() holds this same object; replacing it
        // would lose the run it records when the await returns.
        for (const key of Object.keys(existing)) if (!(key in record)) delete existing[key];
        Object.assign(existing, record);
      } else {
        state.schedules.push(record);
      }
      persist();
      return clone(record);
    },

    remove(id) {
      const idx = state.schedules.findIndex((s) => s.id === id);
      if (idx === -1) return false;
      state.schedules.splice(idx, 1);
      persist();
      return true;
    },

    setEnabled(id, enabled) {
      const s = state.schedules.find((x) => x.id === id);
      if (!s) return null;
      s.enabled = enabled === true;
      s.updatedAt = now();
      persist();
      return clone(s);
    },

    /** Run every schedule that is due at `atMs`. Returns dispatched records. */
    tick(atMs = Date.now()) {
      const run = tickQueue.then(() => tickNow(atMs));
      tickQueue = run.then(() => undefined, () => undefined);
      return run;
    },
  };

  /** One serialized tick pass. */
  async function tickNow(atMs) {
      if (typeof dispatch !== 'function') throw new Error('schedule tick needs a dispatch function');
      const dispatched = [];
      for (const s of [...state.schedules]) {
        if (!state.schedules.includes(s)) continue;
        if (!s.enabled) continue;
        if (s.kind === 'once') {
          if (!s.at) continue;
          if (Date.parse(s.at) > atMs) continue;
          // nextRunAt is the durable armed/spent flag for a one-shot: save()
          // sets it to `at` when arming (and a successful run clears it).
          // Do not use runs: a failed dispatch keeps the one-shot retryable.
          if (!s.nextRunAt) continue;
        } else {
          const due = s.nextRunAt ? Date.parse(s.nextRunAt) : (s.lastRunAt ? Date.parse(s.lastRunAt) + s.interval_seconds * 1000 : atMs);
          if (Number.isFinite(due) && due > atMs) continue;
        }
        const firedKind = s.kind;
        const firedTiming = firedKind === 'once' ? s.at : Number(s.interval_seconds);
        // Persist the occurrence before dispatch. A recorded job already
        // consumed this trigger, even if the hub stopped before updating runs.
        const pending = s.pending ??= { key: 'schedule-' + randomBytes(16).toString('hex') };
        const stamp = pending.stamp ?? now();
        let status = 'dispatched';
        let jobId = pending.jobId ?? null;
        if (!jobId) {
          persist();
          try {
            const job = await dispatch({
              idempotency_key: pending.key,
              task: s.task,
              cwd: s.cwd ?? undefined,
              tier: s.tier,
              effort: s.effort ?? undefined,
              role: s.role ?? undefined,
              budget: s.budget ?? undefined,
              source: 'schedule',
              scheduleId: s.id,
            }, registered => {
              pending.jobId = registered.id;
              pending.stamp = stamp;
              persist();
              jobId = registered.id;
            });
            jobId ??= job?.id ?? null;
            if (!jobId) throw new Error('dispatch returned no job id');
          } catch (err) {
            if (!jobId) status = 'failed: ' + errorText(err);
          }
        }
        if (!state.schedules.includes(s)) continue;
        // An unacknowledged one-shot retries the same trigger, not a new one.
        if (jobId || firedKind === 'interval') delete s.pending;
        else if (s.pending) s.pending = { key: pending.key };
        s.lastRunAt = stamp;
        s.lastJobId = jobId;
        s.lastStatus = status;
        s.runs = (s.runs ?? 0) + 1;
        const timingUnchanged = s.kind === firedKind && (
          s.kind === 'once' ? s.at === firedTiming : Number(s.interval_seconds) === firedTiming
        );
        if (timingUnchanged) {
          if (status === 'dispatched') {
            if (s.kind === 'once') {
              s.enabled = false;
              s.nextRunAt = null;
            } else {
              const base = Date.parse(stamp);
              s.nextRunAt = new Date((Number.isFinite(base) ? base : atMs) + s.interval_seconds * 1000).toISOString();
            }
          } else if (s.kind === 'interval') {
            const base = Date.parse(stamp);
            s.nextRunAt = new Date((Number.isFinite(base) ? base : atMs) + s.interval_seconds * 1000).toISOString();
          } else if (!s.nextRunAt) {
            // A failed one-shot delivery must stay armed and due so a later
            // tick can retry it (the Host schedule also retains failed tasks).
            s.nextRunAt = s.at ?? null;
          }
        }
        persist();
        dispatched.push(clone(s));
      }
      return dispatched;
  }
}

export const SCHEDULE_MIN_INTERVAL_SECONDS = MIN_INTERVAL_SECONDS;
export const SCHEDULE_MAX = MAX_SCHEDULES;
