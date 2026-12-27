// Extra hub routes for workflows, checkpoints, schedules, missions, memory
// and hooks. Kept in a separate module so the main hub file stays readable.
//
// DSH 0.3's webServer matches a prefix route by plain string prefix; a route
// registered with a trailing slash ("/schedules/") does NOT match
// "/schedules/<id>" there (an earlier revision did exactly that, so DELETE
// and item actions answered 405 on a live host). Every collection route below
// is therefore registered WITHOUT a trailing slash and parses its own suffix,
// mirroring the main hub's /jobs route.

import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { createWorkflowStore } from './workflows.mjs';
import { listWorktrees, worktreeCwd } from './worktree.mjs';
import { CwdLockError } from './cwd-lock.mjs';
import { readHistoryRecord } from './history.mjs';
import { createCheckpoint, restoreCheckpoint, listCheckpoints, getCheckpoint, removeCheckpoint, cleanupOldCheckpoints } from './checkpoints.mjs';
import { createScheduleStore } from './schedules.mjs';
import { createMissionStore } from './missions.mjs';
import { createMemoryStore } from './memory.mjs';
import { createHookStore } from './hooks.mjs';

const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');

/**
 * Build a workflow store wired to the hub's own spawn/wait/cancel so a
 * workflow step is an ordinary hub worker job (visible in the Web UI, under
 * the same cwd lock and budget rules).
 */
export function buildWorkflowStore(hub, { file, responseWaitMs } = {}) {
  return createWorkflowStore({
    file: file ?? join(CONFIG_DIR, 'workflows.json'),
    responseWaitMs,
    dispatch: async (spec, previous, onRegistered) => {
      const sourceCwd = spec.cwd ?? process.cwd();
      let worktree;
      if (spec.isolation === 'worktree' && previous) {
        // A moved checkout still owns its uncommitted edits. Never silently start over.
        const [, ...linked] = listWorktrees(sourceCwd);
        const matches = linked.filter(tree => tree.branch === previous.branch && existsSync(tree.path));
        if (matches.length !== 1) throw new Error(`cannot locate a unique workflow worktree for ${previous.branch}: ${previous.path}`);
        worktree = { ...previous, path: resolve(matches[0].path) };
      }
      const cwd = worktree ? worktreeCwd(worktree) : sourceCwd;
      return hub.spawn({
        idempotency_key: spec.idempotency_key,
        task: spec.task,
        tier: spec.tier ?? 'flash',
        effort: spec.effort ?? 'high',
        cwd, source: 'workflow', manage_lock: true, queue_if_busy: true,
        timeout_seconds: Number(spec.timeout_seconds) > 0 ? Number(spec.timeout_seconds) : 1800,
        ...(spec.preset === undefined ? {} : { preset: spec.preset }),
        ...(spec.provider === undefined ? {} : { provider: spec.provider }),
        ...(spec.model === undefined ? {} : { model: spec.model }),
        ...(spec.role === undefined ? {} : { role: spec.role }),
        ...(spec.budget === undefined ? {} : { budget: spec.budget }),
        ...(worktree ? { worktree } : { isolation: spec.isolation }),
        origin_chain: [{ source: 'workflow', backend: 'hub', cwd }],
        origin_depth: 1,
      }, onRegistered);
    },
    findJob: id => hub.jobs?.get(id) ?? readHistoryRecord(id),
    wait: async (jobId, timeoutSeconds) => {
      const seconds = Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 1800;
      return await hub.wait(jobId, seconds * 1000) ?? readHistoryRecord(jobId);
    },
    cancel: jobId => hub.cancel(jobId, { keepSession: false }),
  });
}

/**
 * Register the extra routes on a webServer and return a list of disposers.
 * The caller supplies the shared auth gate and JSON helpers so the exact same
 * loopback/token policy applies to every route.
 */
export function registerExtraRoutes({ webServer, ctx, hub, ROUTE_BASE, requestRejectionFor, sendJson, readBody, disposers, routeAuth, configDir = CONFIG_DIR, tickMs = 30_000 }) {
  if (typeof routeAuth !== 'function') throw new Error('registerExtraRoutes requires routeAuth');
  const workflowFile = join(configDir, 'workflows.json');
  const store = buildWorkflowStore(hub, { file: workflowFile, responseWaitMs: 1000 });
  const checkpointDir = join(configDir, 'checkpoints');
  const scheduleStore = createScheduleStore({
    file: join(configDir, 'schedules.json'),
    dispatch: async (spec, onRegistered) => hub.spawn({
      idempotency_key: spec.idempotency_key,
      task: spec.task,
      tier: spec.tier ?? 'flash',
      effort: spec.effort ?? 'high',
      cwd: spec.cwd ?? process.cwd(),
      source: 'schedule',
      manage_lock: true, queue_if_busy: false,
      timeout_seconds: 1800,
      ...(spec.role === undefined ? {} : { role: spec.role }),
      ...(spec.budget === undefined ? {} : { budget: spec.budget }),
      origin_chain: [{ source: 'schedule', backend: 'hub', cwd: spec.cwd ?? process.cwd() }],
      origin_depth: 1,
    }, onRegistered),
  });
  const missionStore = createMissionStore({ file: join(configDir, 'missions.json') });
  const memoryStore = createMemoryStore({ file: join(configDir, 'memory.json') });
  const hookStore = createHookStore({ file: join(configDir, 'hooks.json') });
  const gate = (req, res) => {
    const rejection = requestRejectionFor(ctx, req);
    if (rejection !== undefined) { sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' }); return true; }
    return false;
  };
  const route = (path, handler, kind = 'exact') => {
    disposers.push(webServer.register({
      kind, path: `${ROUTE_BASE}${path}`,
      // Browser-marked requests go through the host's full credential check
      // (auth: 'required'); the MCP child stays anonymous + installation token.
      auth: routeAuth,
      handler: async (req, res) => {
        if (gate(req, res)) return;
        try { await handler(req, res); }
        catch (err) { sendJson(res, 500, { ok: false, error: err?.message ?? String(err) }); }
      },
    }));
  };
  // Prefix route without a trailing slash. The handler receives the decoded
  // path segments after the registered prefix (empty array for the collection).
  const prefix = (path, handler) => {
    disposers.push(webServer.register({
      kind: 'prefix', path: `${ROUTE_BASE}${path}`,
      auth: routeAuth,
      handler: async (req, res) => {
        if (gate(req, res)) return;
        const url = new URL(req.url, 'http://localhost');
        const suffix = url.pathname.slice(`${ROUTE_BASE}${path}`.length);
        if (suffix !== '' && !suffix.startsWith('/')) return sendJson(res, 404, { ok: false, error: 'not found' });
        const parts = suffix.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
        try { await handler(req, res, parts, url); }
        catch (err) {
          if (err instanceof CwdLockError) return sendJson(res, 409, { ok: false, error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
          sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));
  };

  // ---- workflows -------------------------------------------------------
  prefix('/workflows/templates', async (req, res, parts) => {
    if (parts.length === 0) {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, templates: store.listTemplates() });
      if (req.method === 'POST') { const body = await readBody(req); return sendJson(res, 200, { ok: true, template: store.saveTemplate(body) }); }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length !== 1) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    if (req.method === 'GET') {
      const t = store.getTemplate(id);
      return t ? sendJson(res, 200, { ok: true, template: t }) : sendJson(res, 404, { ok: false, error: 'no such template' });
    }
    if (req.method === 'DELETE') {
      const deleted = store.deleteTemplate(id);
      return deleted ? sendJson(res, 200, { ok: true, deleted: true }) : sendJson(res, 404, { ok: false, error: 'no such template' });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or DELETE only' });
  });
  route('/workflows/plan', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, plan: store.planRun(body.template_id ?? body.templateId, body.args ?? {}) });
  });
  prefix('/workflows/runs', async (req, res, parts) => {
    if (parts.length === 0) {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, runs: store.listRuns() });
      if (req.method === 'POST') {
        const body = await readBody(req);
        const run = await store.startRun(body.template_id ?? body.templateId, { args: body.args ?? {}, approved: body.approved === true });
        return sendJson(res, 200, { ok: true, run });
      }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length > 2) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    const action = parts[1] ?? '';
    if (!action && req.method === 'GET') {
      const run = store.getRun(id);
      return run ? sendJson(res, 200, { ok: true, run }) : sendJson(res, 404, { ok: false, error: 'no such run' });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
    if (action === 'approve') { const run = await store.approveRun(id); return sendJson(res, 200, { ok: true, run }); }
    if (action === 'resume') { const run = await store.resumeRun(id); return sendJson(res, 200, { ok: true, run }); }
    if (action === 'cancel') { const run = await store.cancelRun(id); return sendJson(res, 200, { ok: true, run }); }
    return sendJson(res, 404, { ok: false, error: 'unknown workflow run action' });
  });

  // ---- checkpoints -----------------------------------------------------
  prefix('/checkpoints', async (req, res, parts, url) => {
    if (parts.length === 0) {
      if (req.method === 'GET') {
        const cwd = url.searchParams.get('cwd') || undefined;
        return sendJson(res, 200, { ok: true, checkpoints: listCheckpoints({ dir: checkpointDir, ...(cwd ? { cwd } : {}) }) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const record = createCheckpoint({ cwd: body.cwd ?? process.cwd(), ...(body.job_id ? { jobId: body.job_id } : {}), dir: checkpointDir });
        return sendJson(res, 200, { ok: true, checkpoint: record });
      }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length === 1 && parts[0] === 'cleanup' && req.method === 'POST') {
      const body = await readBody(req);
      const r = cleanupOldCheckpoints({ dir: checkpointDir, maxAgeDays: body.max_age_days, max: body.max });
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (parts.length > 2) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    const action = parts[1] ?? '';
    if (!action && req.method === 'GET') {
      const c = getCheckpoint(id, { dir: checkpointDir });
      return c ? sendJson(res, 200, { ok: true, checkpoint: c }) : sendJson(res, 404, { ok: false, error: 'no such checkpoint' });
    }
    if (!action && req.method === 'DELETE') {
      const r = removeCheckpoint(id, { dir: checkpointDir });
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && action === 'restore') {
      const body = await readBody(req);
      const r = restoreCheckpoint(id, { dir: checkpointDir, force: body.force === true });
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && action === 'cleanup') {
      const body = await readBody(req);
      const r = cleanupOldCheckpoints({ dir: checkpointDir, maxAgeDays: body.max_age_days, max: body.max });
      return sendJson(res, 200, { ok: true, ...r });
    }
    return sendJson(res, 404, { ok: false, error: 'unknown checkpoint action' });
  });

  // ---- schedules -------------------------------------------------------
  prefix('/schedules', async (req, res, parts) => {
    if (parts.length === 0) {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, schedules: scheduleStore.list() });
      if (req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, { ok: true, schedule: scheduleStore.save(body) });
      }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length === 1 && parts[0] === 'tick' && req.method === 'POST') {
      const dispatched = await scheduleStore.tick(Date.now());
      return sendJson(res, 200, { ok: true, dispatched });
    }
    if (parts.length > 2) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    const action = parts[1] ?? '';
    if (!action && req.method === 'GET') {
      const s = scheduleStore.get(id);
      return s ? sendJson(res, 200, { ok: true, schedule: s }) : sendJson(res, 404, { ok: false, error: 'no such schedule' });
    }
    if (!action && req.method === 'DELETE') {
      const removed = scheduleStore.remove(id);
      return removed ? sendJson(res, 200, { ok: true, removed: true }) : sendJson(res, 404, { ok: false, error: 'no such schedule' });
    }
    if (req.method === 'POST' && action === 'enable') {
      const s = scheduleStore.setEnabled(id, true);
      return s ? sendJson(res, 200, { ok: true, schedule: s }) : sendJson(res, 404, { ok: false, error: 'no such schedule' });
    }
    if (req.method === 'POST' && action === 'disable') {
      const s = scheduleStore.setEnabled(id, false);
      return s ? sendJson(res, 200, { ok: true, schedule: s }) : sendJson(res, 404, { ok: false, error: 'no such schedule' });
    }
    if (req.method === 'POST' && action === 'tick') {
      const dispatched = await scheduleStore.tick(Date.now());
      return sendJson(res, 200, { ok: true, dispatched });
    }
    return sendJson(res, 404, { ok: false, error: 'unknown schedule action' });
  });

  // The hub watchdog ticks every 30s; schedules piggyback on a light timer
  // so due schedules dispatch without a separate event loop in the store.
  const tickTimer = setInterval(() => {
    scheduleStore.tick(Date.now()).catch((err) => {
      ctx.logger?.warn?.(`dsh-adapter: schedule tick failed: ${err?.message ?? err}`);
    });
  }, tickMs);
  tickTimer.unref?.();
  disposers.push(() => clearInterval(tickTimer));

  // ---- missions --------------------------------------------------------
  prefix('/missions', async (req, res, parts) => {
    if (parts.length === 0) {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, missions: missionStore.listMissions() });
      if (req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, { ok: true, mission: missionStore.saveMission(body) });
      }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length > 3) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    const action = parts[1] ?? '';
    if (!action && req.method === 'GET') {
      const m = missionStore.getMission(id);
      return m ? sendJson(res, 200, { ok: true, mission: m, summary: missionStore.summary(id) }) : sendJson(res, 404, { ok: false, error: 'no such mission' });
    }
    if (!action && req.method === 'DELETE') {
      return missionStore.removeMission(id) ? sendJson(res, 200, { ok: true, removed: true }) : sendJson(res, 404, { ok: false, error: 'no such mission' });
    }
    // Update one task: POST /missions/<id>/tasks/<taskId>. Checked before the
    // add branch so the path with a task id never falls into addTask.
    if (req.method === 'POST' && action === 'tasks' && parts[2]) {
      const body = await readBody(req);
      const task = missionStore.updateTask(id, parts[2], body);
      return sendJson(res, 200, { ok: true, task });
    }
    if (req.method === 'POST' && action === 'tasks') {
      const body = await readBody(req);
      return sendJson(res, 200, { ok: true, task: missionStore.addTask(id, body) });
    }
    if (req.method === 'POST' && action === 'summary') {
      const s = missionStore.summary(id);
      return s ? sendJson(res, 200, { ok: true, summary: s }) : sendJson(res, 404, { ok: false, error: 'no such mission' });
    }
    return sendJson(res, 404, { ok: false, error: 'unknown mission action' });
  });

  // ---- memory and skills ------------------------------------------------
  prefix('/memory', async (req, res, parts, url) => {
    if (parts.length === 0) {
      if (req.method === 'GET') {
        const q = url.searchParams.get('q');
        const kind = url.searchParams.get('kind') || undefined;
        const entries = q ? memoryStore.search(q, { kind }) : memoryStore.list({ kind });
        return sendJson(res, 200, { ok: true, entries });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, { ok: true, entry: memoryStore.save(body) });
      }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length !== 1) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    if (req.method === 'GET') {
      const e = memoryStore.get(id);
      return e ? sendJson(res, 200, { ok: true, entry: e }) : sendJson(res, 404, { ok: false, error: 'no such entry' });
    }
    if (req.method === 'DELETE') {
      return memoryStore.remove(id) ? sendJson(res, 200, { ok: true, removed: true }) : sendJson(res, 404, { ok: false, error: 'no such entry' });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or DELETE only' });
  });

  // ---- hooks ------------------------------------------------------------
  prefix('/hooks', async (req, res, parts) => {
    if (parts.length === 0) {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, hooks: hookStore.list() });
      if (req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, { ok: true, hook: hookStore.save(body) });
      }
      return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
    }
    if (parts.length > 2) return sendJson(res, 404, { ok: false, error: 'not found' });
    const id = parts[0];
    const action = parts[1] ?? '';
    if (!action && req.method === 'GET') {
      const h = hookStore.get(id);
      return h ? sendJson(res, 200, { ok: true, hook: h }) : sendJson(res, 404, { ok: false, error: 'no such hook' });
    }
    if (!action && req.method === 'DELETE') {
      return hookStore.remove(id) ? sendJson(res, 200, { ok: true, removed: true }) : sendJson(res, 404, { ok: false, error: 'no such hook' });
    }
    if (req.method === 'POST' && action === 'enable') {
      const h = hookStore.setEnabled(id, true);
      return h ? sendJson(res, 200, { ok: true, hook: h }) : sendJson(res, 404, { ok: false, error: 'no such hook' });
    }
    if (req.method === 'POST' && action === 'disable') {
      const h = hookStore.setEnabled(id, false);
      return h ? sendJson(res, 200, { ok: true, hook: h }) : sendJson(res, 404, { ok: false, error: 'no such hook' });
    }
    return sendJson(res, 404, { ok: false, error: 'unknown hook action' });
  });

  // Fire matching hooks when a job settles. Best-effort: a failing hook must
  // never break the job lifecycle.
  const fireHooks = async (jobView) => {
    try {
      await hookStore.fire(jobView, async (spec) => hub.spawn({
        task: spec.task,
        tier: spec.tier ?? 'flash',
        effort: spec.effort ?? 'high',
        cwd: spec.cwd ?? process.cwd(),
        source: 'hook',
        manage_lock: true, queue_if_busy: false,
        timeout_seconds: 1800,
        ...(spec.role === undefined ? {} : { role: spec.role }),
        ...(spec.budget === undefined ? {} : { budget: spec.budget }),
        origin_chain: [{ source: 'hook', backend: 'hub', cwd: spec.cwd ?? process.cwd() }],
        origin_depth: 1,
      }));
    } catch { /* hooks are best-effort */ }
  };

  return { disposers, store, checkpointDir, scheduleStore, missionStore, memoryStore, hookStore, fireHooks };
}
