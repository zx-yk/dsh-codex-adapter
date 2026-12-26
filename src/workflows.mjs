// Durable workflow templates for worker dispatch.
//
// A template is a small step DAG; a run is the journal of executing it. Both
// live in one JSON file (atomic temp+rename) so a run survives a restart and
// can be resumed after a failed step without re-running finished work.
// Execution is sequential in topological order: a workflow is a durable
// recipe, and one step at a time keeps the journal unambiguous and avoids
// surprising parallel writers.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_TEMPLATES = 100;
const MAX_RUNS = 200;
// Worker jobs report "done" for success; tolerate a few common aliases from
// custom dispatchers, treat everything else as a failed step.
const JOB_OK = new Set(['done', 'completed', 'succeeded', 'success', 'ok']);
const TERMINAL_RUN = new Set(['done', 'failed', 'cancelled']);

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function errorText(err) {
  if (err === null || err === undefined) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || err.name || 'error';
  try { return JSON.stringify(err); } catch { return String(err); }
}

function renameWithRetry(from, to) {
  // Windows can transiently refuse a rename with EPERM/EBUSY while a scanner
  // or concurrent reader holds the destination open (same workaround as history.mjs).
  const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (err) {
      if (!RETRYABLE.has(err?.code) || attempt >= 8) throw err;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1)); } catch {}
    }
  }
}

function argValue(args, key) {
  if (!args || typeof args !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(args, key)) return args[key];
  let cur = args;
  for (const part of key.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Replace {{arg}} (or dotted {{a.b}}) placeholders. Unknown names stay literal so a typo is visible in the journal. */
function renderArgs(text, args) {
  if (typeof text !== 'string' || !text.includes('{{')) return text;
  return text.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (whole, key) => {
    const value = argValue(args, key);
    if (value === undefined || value === null) return whole;
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}

/** Kahn's algorithm; among ready steps the earliest-declared one goes first so plans are deterministic. */
function topoOrder(steps) {
  const index = new Map(steps.map((step, i) => [step.id, i]));
  const indegree = new Map(steps.map((step) => [step.id, step.depends_on?.length ?? 0]));
  const children = new Map(steps.map((step) => [step.id, []]));
  for (const step of steps) for (const dep of step.depends_on ?? []) children.get(dep)?.push(step.id);
  const ready = steps.filter((step) => indegree.get(step.id) === 0).map((step) => step.id);
  const order = [];
  while (ready.length > 0) {
    ready.sort((a, b) => index.get(a) - index.get(b));
    const id = ready.shift();
    order.push(id);
    for (const child of children.get(id)) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) ready.push(child);
    }
  }
  if (order.length !== steps.length) {
    const stuck = steps.filter((step) => !order.includes(step.id)).map((step) => step.id);
    throw new Error(`workflow dependency cycle detected among steps: ${stuck.join(', ')}`);
  }
  return order;
}

function normalizeDeps(raw, stepId) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`workflow step "${stepId}" depends_on must be an array of step ids`);
  const deps = [];
  for (const dep of raw) {
    if (typeof dep !== 'string' || dep.trim() === '') throw new Error(`workflow step "${stepId}" has an invalid depends_on entry`);
    if (!deps.includes(dep)) deps.push(dep);
  }
  return deps;
}

function normalizeTemplate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('workflow template must be an object');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new Error('workflow template needs a non-empty name');
  if (!Array.isArray(input.steps) || input.steps.length === 0) throw new Error('workflow template needs at least one step');
  const seen = new Set();
  const steps = [];
  for (const raw of input.steps) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('workflow step must be an object');
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) throw new Error('workflow step needs a non-empty id');
    if (seen.has(id)) throw new Error(`workflow step ids must be unique: duplicate "${id}"`);
    if (typeof raw.task !== 'string' || raw.task.trim() === '') throw new Error(`workflow step "${id}" needs a non-empty task`);
    seen.add(id);
    steps.push({ ...raw, id, depends_on: normalizeDeps(raw.depends_on, id) });
  }
  for (const step of steps) {
    for (const dep of step.depends_on) {
      if (!seen.has(dep)) throw new Error(`workflow step "${step.id}" depends on unknown step "${dep}"`);
    }
  }
  topoOrder(steps); // throws on cycles
  return { name, steps };
}

export function createWorkflowStore({ file, now = () => new Date().toISOString(), dispatch, wait, cancel, findJob, responseWaitMs } = {}) {
  const state = { templates: [], runs: [], snapshots: {} };
  // Runs whose executeRun() is currently awaited -> cancellation flag and job id.
  const activeRuns = new Map();

  const stamp = () => { const value = now(); return value instanceof Date ? value.toISOString() : String(value); };
  const findTemplate = (id) => state.templates.find((t) => t.id === id) ?? null;
  const findRun = (id) => state.runs.find((r) => r.id === id) ?? null;

  function load() {
    if (!file || !existsSync(file)) return;
    try {
      const raw = readFileSync(file, 'utf8').trim();
      if (!raw) return;
      const data = JSON.parse(raw);
      if (Array.isArray(data?.templates)) state.templates = data.templates.filter((t) => t && typeof t === 'object' && typeof t.id === 'string');
      if (Array.isArray(data?.runs)) state.runs = data.runs.filter((r) => r && typeof r === 'object' && typeof r.id === 'string');
      // A journal cannot restore an in-process waiter. Resume will reattach by job id.
      for (const run of state.runs) if (run.status === 'running') run.status = 'interrupted';
      if (data?.snapshots && typeof data.snapshots === 'object' && !Array.isArray(data.snapshots)) state.snapshots = data.snapshots;
    } catch {
      // A corrupt file must not brick the store: start empty; the next save replaces it.
      state.templates = []; state.runs = []; state.snapshots = {};
    }
  }

  function prune() {
    if (state.runs.length > MAX_RUNS) {
      const overflow = state.runs.length - MAX_RUNS;
      // Only terminal runs are ever dropped: unfinished work is not garbage.
      const terminal = state.runs
        .filter((run) => TERMINAL_RUN.has(run.status))
        .sort((a, b) => String(a.endedAt ?? a.createdAt ?? '').localeCompare(String(b.endedAt ?? b.createdAt ?? '')));
      const drop = new Set(terminal.slice(0, Math.min(overflow, terminal.length)).map((run) => run.id));
      if (drop.size > 0) {
        state.runs = state.runs.filter((run) => !drop.has(run.id));
        for (const id of drop) delete state.snapshots[id];
      }
    }
    if (state.templates.length > MAX_TEMPLATES) {
      const inUse = new Set(state.runs.filter((run) => run.status === 'running').map((run) => run.templateId));
      const candidates = state.templates
        .filter((t) => !inUse.has(t.id))
        .sort((a, b) => String(a.updatedAt ?? a.createdAt ?? '').localeCompare(String(b.updatedAt ?? b.createdAt ?? '')));
      const drop = new Set(candidates.slice(0, state.templates.length - MAX_TEMPLATES).map((t) => t.id));
      if (drop.size > 0) state.templates = state.templates.filter((t) => !drop.has(t.id));
    }
  }

  function persist() {
    prune();
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      // Snapshots live beside runs (not inside them) so the documented run shape stays clean.
      writeFileSync(temp, JSON.stringify({ version: 1, templates: state.templates, runs: state.runs, snapshots: state.snapshots }, null, 2));
      renameWithRetry(temp, file);
    } catch (err) {
      try { rmSync(temp, { force: true }); } catch {}
      throw err;
    }
  }

  function freshId(prefix, existing) {
    for (let i = 0; i < 32; i++) {
      const id = `${prefix}-${randomBytes(5).toString('hex')}`;
      if (!existing.some((item) => item.id === id)) return id;
    }
    return `${prefix}-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`;
  }

  function ensureExecutors() {
    if (typeof dispatch !== 'function' || typeof wait !== 'function' || typeof cancel !== 'function') {
      throw new Error('workflow execution needs dispatch, wait and cancel functions passed to createWorkflowStore');
    }
  }

  async function cancelQuietly(jobId) {
    if (jobId === undefined || jobId === null || typeof cancel !== 'function') return;
    try { await cancel(jobId); } catch { /* best effort: the run is already recorded as cancelled */ }
  }

  function saveTemplate(template) {
    const { name, steps } = normalizeTemplate(template);
    const wantedId = typeof template.id === 'string' && template.id.trim() !== '' ? template.id.trim() : null;
    const index = wantedId ? state.templates.findIndex((t) => t.id === wantedId) : -1;
    const existing = index >= 0 ? state.templates[index] : null;
    const stored = {
      ...template,
      id: existing ? existing.id : (wantedId ?? freshId('wf', state.templates)),
      name,
      description: typeof template.description === 'string' ? template.description : '',
      steps,
      require_approval: template.require_approval === true,
      createdAt: existing?.createdAt ?? (typeof template.createdAt === 'string' ? template.createdAt : stamp()),
      updatedAt: stamp(),
    };
    if (index >= 0) state.templates[index] = stored; else state.templates.push(stored);
    persist();
    return clone(stored);
  }

  function listTemplates() { return clone(state.templates); }
  function getTemplate(id) { const template = findTemplate(id); return template ? clone(template) : null; }

  function deleteTemplate(id) {
    const index = state.templates.findIndex((t) => t.id === id);
    if (index < 0) return false;
    if (state.runs.some((run) => run.templateId === id && run.status === 'running')) {
      throw new Error(`cannot delete workflow template "${id}" while a run of it is running`);
    }
    state.templates.splice(index, 1);
    persist();
    return true;
  }

  function planRun(templateId, args = {}) {
    const template = findTemplate(templateId);
    if (!template) throw new Error(`workflow template not found: ${templateId}`);
    const order = topoOrder(template.steps);
    const byId = new Map(template.steps.map((step) => [step.id, step]));
    const steps = order.map((id) => {
      const step = byId.get(id);
      const resolved = { ...clone(step), task: renderArgs(step.task, args), depends_on: [...(step.depends_on ?? [])] };
      if (step.cwd !== undefined) resolved.cwd = renderArgs(step.cwd, args);
      return resolved;
    });
    return { template: clone(template), order, steps };
  }

  function recordJob(step, job) {
    if (!job?.id) throw new Error('dispatch returned no job id');
    const previous = step.worktree;
    step.jobId = job.id;
    if (job.worktree) step.worktree = job.worktree;
    try { persist(); }
    catch (err) {
      // Registration aborts if the journal cannot be written.
      delete step.jobId;
      step.worktree = previous;
      throw err;
    }
  }

  function dispatchStep(run, step, def) {
    // A restart before registration replays the same attempt with the same key.
    if (step.status !== 'running') {
      step.status = 'running';
      step.attempts += 1;
      step.startedAt = stamp();
      step.dispatchKey ??= 'workflow-' + randomBytes(16).toString('hex');
      persist();
    }
    return dispatch({
      ...def,
      idempotency_key: step.dispatchKey,
      task: renderArgs(def.task, run.args),
      ...(def.cwd !== undefined ? { cwd: renderArgs(def.cwd, run.args) } : {}),
      runId: run.id,
      stepId: step.id,
      templateId: run.templateId,
    }, step.worktree, job => recordJob(step, job));
  }

  // HTTP callers can follow a long run by id while its executor continues in the hub.
  async function launch(run) {
    const completion = executeRun(run);
    if (!responseWaitMs) return completion;
    let timer;
    try {
      return await Promise.race([completion, new Promise(resolve => {
        timer = setTimeout(() => resolve(clone(run)), responseWaitMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async function executeRun(run) {
    ensureExecutors();
    const active = { cancelled: false, jobId: null };
    activeRuns.set(run.id, active);
    const template = state.snapshots[run.id] ?? findTemplate(run.templateId);
    if (!template) {
      activeRuns.delete(run.id);
      throw new Error(`workflow template for run ${run.id} no longer exists`);
    }
    const defs = new Map(template.steps.map((step) => [step.id, step]));
    const stepsById = new Map(run.steps.map((step) => [step.id, step]));
    const order = topoOrder(template.steps);
    try {
      for (const id of order) {
        const step = stepsById.get(id);
        const def = defs.get(id);
        if (!step || !def || step.status === 'done') continue;

        if (active.cancelled) {
          if (step.status === 'pending' || step.status === 'running') { step.status = 'skipped'; step.endedAt = stamp(); }
          continue;
        }
        const blocker = (def.depends_on ?? []).find((dep) => stepsById.get(dep)?.status !== 'done');
        if (blocker) {
          step.status = 'skipped';
          step.error = `dependency "${blocker}" did not complete`;
          step.endedAt = stamp();
          persist();
          continue;
        }

        if (step.status !== 'running' || (!step.jobId && step.dispatchKey)) {
          try {
            const job = await dispatchStep(run, step, def);
            // New jobs are journaled before the agent starts. A deduplicated
            // result or a custom dispatcher may only return the existing job.
            if (!step.jobId) recordJob(step, job);
          } catch (err) {
            if (active.cancelled) break;
            // A lost response after registration still has a worker to wait for.
            if (!step.jobId) {
              step.status = 'failed';
              step.error = errorText(err);
              step.endedAt = stamp();
              persist();
              continue;
            }
          }
          if (active.cancelled) {
            // A cancellation during dispatch could not see the new id yet.
            await cancelQuietly(step.jobId);
            break;
          }
        }

        active.jobId = step.jobId;
        let view;
        try {
          if (!step.jobId) throw new Error('dispatch was interrupted before its job id was recorded');
          // A long-poll timeout (including time spent in the queue) is not a worker failure.
          do {
            view = await wait(step.jobId, def.timeout_seconds);
          } while (!active.cancelled && view?.status === 'running');
          if (!view?.status) throw new Error(`no worker or history record found for ${step.jobId}`);
        } catch (err) {
          if (active.cancelled) break;
          // Leave this step attached. A later resume must not dispatch a duplicate.
          run.status = 'interrupted';
          step.error = errorText(err);
          persist();
          return clone(run);
        }
        active.jobId = null;
        // cancelRun already marked this step skipped and the run cancelled; do not overwrite it.
        if (active.cancelled) break;

        const status = String(view.status).toLowerCase();
        step.jobStatus = status;
        if (view?.result !== undefined) step.result = view.result;
        else if (view?.output !== undefined) step.result = view.output;
        step.endedAt = stamp();
        if (JOB_OK.has(status)) {
          step.status = 'done';
          delete step.error;
        } else {
          step.status = 'failed';
          step.error = view?.error !== undefined && view?.error !== null && view?.error !== ''
            ? errorText(view.error)
            : `job ${step.jobId} ended with status ${status}`;
        }
        persist();
      }

      if (active.cancelled || run.status === 'cancelled') {
        for (const step of run.steps) {
          if (step.status === 'pending' || step.status === 'running') { step.status = 'skipped'; step.endedAt = step.endedAt ?? stamp(); }
        }
        run.status = 'cancelled';
        run.endedAt = run.endedAt ?? stamp();
      } else {
        for (const step of run.steps) {
          if (step.status === 'pending' || step.status === 'running') {
            step.status = 'skipped';
            step.error = step.error ?? 'not executed';
            step.endedAt = step.endedAt ?? stamp();
          }
        }
        run.status = run.steps.length > 0 && run.steps.every((step) => step.status === 'done') ? 'done' : 'failed';
        run.endedAt = stamp();
      }
      persist();
      return clone(run);
    } finally {
      activeRuns.delete(run.id);
    }
  }

  async function startRun(templateId, { args, approved } = {}) {
    const template = findTemplate(templateId);
    if (!template) throw new Error(`workflow template not found: ${templateId}`);
    const awaiting = template.require_approval === true && approved !== true;
    // Fail before persisting a run the store has no way to execute.
    if (!awaiting) ensureExecutors();
    const createdAt = stamp();
    const run = {
      id: freshId('run', state.runs),
      templateId: template.id,
      name: template.name,
      status: awaiting ? 'awaiting_approval' : 'running',
      createdAt,
      ...(awaiting ? {} : { startedAt: createdAt }),
      args: args === undefined || args === null ? {} : clone(args),
      steps: template.steps.map((step) => ({ id: step.id, status: 'pending', attempts: 0 })),
    };
    state.runs.push(run);
    state.snapshots[run.id] = clone(template);
    persist();
    if (awaiting) return clone(run);
    return launch(run);
  }

  async function approveRun(runId) {
    const run = findRun(runId);
    if (!run) throw new Error(`workflow run not found: ${runId}`);
    if (run.status !== 'awaiting_approval') throw new Error(`workflow run ${runId} is not awaiting approval (status: ${run.status})`);
    ensureExecutors();
    run.status = 'running';
    run.startedAt = stamp();
    delete run.endedAt;
    persist();
    return launch(run);
  }

  async function resumeRun(runId) {
    const run = findRun(runId);
    if (!run) throw new Error(`workflow run not found: ${runId}`);
    if (activeRuns.has(runId)) throw new Error(`workflow run ${runId} is still running`);
    if (run.status === 'awaiting_approval') throw new Error(`workflow run ${runId} is awaiting approval; call approveRun first`);
    if (run.status === 'done') return clone(run);
    ensureExecutors();
    for (const step of run.steps) {
      if (step.status === 'done') continue;
      if (step.jobId && findJob) {
        // Older journals could say "failed" solely because the wait call failed.
        const status = findJob(step.jobId)?.status ?? step.jobStatus;
        if (!['failed', 'cancelled', 'needs_input'].includes(status)) {
          step.status = 'running';
          delete step.error; delete step.endedAt;
          continue;
        }
      } else if (step.status === 'running') continue;
      step.status = 'pending';
      if (step.jobId) delete step.dispatchKey;
      delete step.jobId; delete step.jobStatus; delete step.startedAt; delete step.endedAt; delete step.result; delete step.error;
    }
    run.status = 'running';
    run.startedAt = run.startedAt ?? stamp();
    delete run.endedAt;
    persist();
    return launch(run);
  }

  async function cancelRun(runId) {
    const run = findRun(runId);
    if (!run) throw new Error(`workflow run not found: ${runId}`);
    if (run.status === 'cancelled') return clone(run);
    if (run.status === 'done' || run.status === 'failed') throw new Error(`workflow run ${runId} is already ${run.status} and cannot be cancelled`);
    const active = activeRuns.get(runId);
    if (active) active.cancelled = true;
    let jobId = active?.jobId ?? null;
    for (const step of run.steps) {
      if (step.status === 'running') {
        if (jobId === null && step.jobId !== undefined) jobId = step.jobId;
        step.status = 'skipped';
        step.error = step.error ?? 'cancelled';
        step.endedAt = step.endedAt ?? stamp();
      } else if (step.status === 'pending') {
        step.status = 'skipped';
        step.endedAt = step.endedAt ?? stamp();
      }
    }
    run.status = 'cancelled';
    run.endedAt = stamp();
    // Record the cancellation first so the executor cannot overwrite it while cancel() runs.
    persist();
    if (jobId !== null && jobId !== undefined) await cancelQuietly(jobId);
    return clone(run);
  }

  function getRun(id) { const run = findRun(id); return run ? clone(run) : null; }
  function listRuns() { return clone(state.runs); }

  load();
  return {
    saveTemplate, listTemplates, getTemplate, deleteTemplate, planRun,
    startRun, approveRun, resumeRun, cancelRun, getRun, listRuns,
  };
}
