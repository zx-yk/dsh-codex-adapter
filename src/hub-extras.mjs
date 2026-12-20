// Extra hub routes for workflows and checkpoints. Kept in a separate module
// so the main hub file stays readable and these features can be tested in
// isolation.

import { join } from 'node:path';
import { homedir } from 'node:os';
import { createWorkflowStore } from './workflows.mjs';
import { createCheckpoint, restoreCheckpoint, listCheckpoints, getCheckpoint, removeCheckpoint, cleanupOldCheckpoints } from './checkpoints.mjs';
import { createScheduleStore } from './schedules.mjs';
import { createMissionStore } from './missions.mjs';
import { createMemoryStore } from './memory.mjs';
import { createHookStore } from './hooks.mjs';

const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');

/**
 * Build a workflow store wired to the hub's own spawn/get/cancel so a
 * workflow step is an ordinary hub worker job (visible in the Web UI, under
 * the same cwd lock and budget rules).
 */
export function buildWorkflowStore(hub, { file } = {}) {
  return createWorkflowStore({
    file: file ?? join(CONFIG_DIR, 'workflows.json'),
    dispatch: async (spec) => {
      const job = await hub.spawn({
        task: spec.task,
        tier: spec.tier ?? 'flash',
        effort: spec.effort ?? 'high',
        cwd: spec.cwd ?? process.cwd(),
        source: 'workflow',
        timeout_seconds: Number(spec.timeout_seconds) > 0 ? Number(spec.timeout_seconds) : 1800,
        ...(spec.preset === undefined ? {} : { preset: spec.preset }),
        ...(spec.provider === undefined ? {} : { provider: spec.provider }),
        ...(spec.model === undefined ? {} : { model: spec.model }),
        ...(spec.role === undefined ? {} : { role: spec.role }),
        ...(spec.isolation === undefined ? {} : { isolation: spec.isolation }),
        ...(spec.budget === undefined ? {} : { budget: spec.budget }),
        ...(spec.worktree === undefined ? {} : { worktree: spec.worktree }),
        origin_chain: [{ source: 'workflow', backend: 'hub', cwd: spec.cwd ?? process.cwd() }],
        origin_depth: 1,
      });
      return job;
    },
    wait: async (jobId, timeoutSeconds) => {
      const seconds = Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 1800;
      return hub.get(jobId, seconds);
    },
    cancel: async (jobId) => { await hub.cancel(jobId).catch(() => {}); },
  });
}

/**
 * Register the workflow + checkpoint routes on a webServer. Returns a list of
 * disposers. The caller supplies the shared auth gate and JSON helpers so the
 * exact same loopback/token policy applies to every route.
 */
export function registerExtraRoutes({ webServer, ctx, hub, ROUTE_BASE, requestRejectionFor, sendJson, readBody, disposers, configDir = CONFIG_DIR, tickMs = 30_000 }) {
  const workflowFile = join(configDir, 'workflows.json');
  const store = buildWorkflowStore(hub, { file: workflowFile });
  const checkpointDir = join(configDir, 'checkpoints');
  const scheduleStore = createScheduleStore({
    file: join(configDir, 'schedules.json'),
    dispatch: async (spec) => hub.spawn({
      task: spec.task,
      tier: spec.tier ?? 'flash',
      effort: spec.effort ?? 'high',
      cwd: spec.cwd ?? process.cwd(),
      source: 'schedule',
      timeout_seconds: 1800,
      ...(spec.role === undefined ? {} : { role: spec.role }),
      ...(spec.budget === undefined ? {} : { budget: spec.budget }),
      origin_chain: [{ source: 'schedule', backend: 'hub', cwd: spec.cwd ?? process.cwd() }],
      origin_depth: 1,
    }),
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
      // Handler performs the loopback + installation-token check itself.
      auth: 'anonymous',
      handler: async (req, res) => {
        if (gate(req, res)) return;
        try { await handler(req, res); }
        catch (err) { sendJson(res, 500, { ok: false, error: err?.message ?? String(err) }); }
      },
    }));
  };

  // ---- workflows -------------------------------------------------------
  route('/workflows/templates', async (req, res) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, templates: store.listTemplates() });
    if (req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { ok: true, template: store.saveTemplate(body) });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
  });
  route('/workflows/templates/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const id = decodeURIComponent(url.pathname.slice(`${ROUTE_BASE}/workflows/templates/`.length));
    if (!id) return sendJson(res, 400, { ok: false, error: 'template id required' });
    if (req.method === 'GET') {
      const t = store.getTemplate(id);
      return t ? sendJson(res, 200, { ok: true, template: t }) : sendJson(res, 404, { ok: false, error: 'no such template' });
    }
    if (req.method === 'DELETE') {
      const deleted = store.deleteTemplate(id);
      return deleted ? sendJson(res, 200, { ok: true, deleted: true }) : sendJson(res, 404, { ok: false, error: 'no such template' });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or DELETE only' });
  }, 'prefix');
  route('/workflows/plan', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, plan: store.planRun(body.template_id ?? body.templateId, body.args ?? {}) });
  });
  route('/workflows/runs', async (req, res) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, runs: store.listRuns() });
    if (req.method === 'POST') {
      const body = await readBody(req);
      const run = await store.startRun(body.template_id ?? body.templateId, { args: body.args ?? {}, approved: body.approved === true });
      return sendJson(res, 200, { ok: true, run });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
  });
  route('/workflows/runs/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rest = url.pathname.slice(`${ROUTE_BASE}/workflows/runs/`.length).split('/').filter(Boolean);
    const id = decodeURIComponent(rest[0] ?? '');
    const action = rest[1] ?? '';
    if (!id) return sendJson(res, 400, { ok: false, error: 'run id required' });
    if (!action && req.method === 'GET') {
      const run = store.getRun(id);
      return run ? sendJson(res, 200, { ok: true, run }) : sendJson(res, 404, { ok: false, error: 'no such run' });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
    if (action === 'approve') {
      const run = await store.approveRun(id);
      return sendJson(res, 200, { ok: true, run });
    }
    if (action === 'resume') {
      const run = await store.resumeRun(id);
      return sendJson(res, 200, { ok: true, run });
    }
    if (action === 'cancel') {
      const run = await store.cancelRun(id);
      return sendJson(res, 200, { ok: true, run });
    }
    return sendJson(res, 404, { ok: false, error: 'unknown workflow run action' });
  }, 'prefix');

  // ---- checkpoints -----------------------------------------------------
  route('/checkpoints', async (req, res) => {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://localhost');
      const cwd = url.searchParams.get('cwd') || undefined;
      return sendJson(res, 200, { ok: true, checkpoints: listCheckpoints({ dir: checkpointDir, ...(cwd ? { cwd } : {}) }) });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const record = createCheckpoint({ cwd: body.cwd ?? process.cwd(), ...(body.job_id ? { jobId: body.job_id } : {}), dir: checkpointDir });
      return sendJson(res, 200, { ok: true, checkpoint: record });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
  });
  route('/checkpoints/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rest = url.pathname.slice(`${ROUTE_BASE}/checkpoints/`.length).split('/').filter(Boolean);
    const id = decodeURIComponent(rest[0] ?? '');
    const action = rest[1] ?? '';
    if (!id) return sendJson(res, 400, { ok: false, error: 'checkpoint id required' });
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
  }, 'prefix');


  // ---- schedules -------------------------------------------------------
  route('/schedules', async (req, res) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, schedules: scheduleStore.list() });
    if (req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { ok: true, schedule: scheduleStore.save(body) });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
  });
  route('/schedules/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rest = url.pathname.slice(`${ROUTE_BASE}/schedules/`.length).split('/').filter(Boolean);
    const id = decodeURIComponent(rest[0] ?? '');
    const action = rest[1] ?? '';
    if (!id) return sendJson(res, 400, { ok: false, error: 'schedule id required' });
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
  }, 'prefix');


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
  route('/missions', async (req, res) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, missions: missionStore.listMissions() });
    if (req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { ok: true, mission: missionStore.saveMission(body) });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
  });
  route('/missions/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rest = url.pathname.slice(`${ROUTE_BASE}/missions/`.length).split('/').filter(Boolean);
    const id = decodeURIComponent(rest[0] ?? '');
    const action = rest[1] ?? '';
    if (!id) return sendJson(res, 400, { ok: false, error: 'mission id required' });
    if (!action && req.method === 'GET') {
      const m = missionStore.getMission(id);
      return m ? sendJson(res, 200, { ok: true, mission: m, summary: missionStore.summary(id) }) : sendJson(res, 404, { ok: false, error: 'no such mission' });
    }
    if (!action && req.method === 'DELETE') {
      return missionStore.removeMission(id) ? sendJson(res, 200, { ok: true, removed: true }) : sendJson(res, 404, { ok: false, error: 'no such mission' });
    }
    // Update one task: POST /missions/<id>/tasks/<taskId>. Checked before the
    // add branch so the path with a task id never falls into addTask.
    if (req.method === 'POST' && action === 'tasks' && rest[2]) {
      const body = await readBody(req);
      const task = missionStore.updateTask(id, decodeURIComponent(rest[2]), body);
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
  }, 'prefix');


  // ---- memory and skills ------------------------------------------------
  route('/memory', async (req, res) => {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://localhost');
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
  });
  route('/memory/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const id = decodeURIComponent(url.pathname.slice(`${ROUTE_BASE}/memory/`.length).replace(/\/$/, ''));
    if (!id) return sendJson(res, 400, { ok: false, error: 'memory id required' });
    if (req.method === 'GET') {
      const e = memoryStore.get(id);
      return e ? sendJson(res, 200, { ok: true, entry: e }) : sendJson(res, 404, { ok: false, error: 'no such entry' });
    }
    if (req.method === 'DELETE') {
      return memoryStore.remove(id) ? sendJson(res, 200, { ok: true, removed: true }) : sendJson(res, 404, { ok: false, error: 'no such entry' });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or DELETE only' });
  }, 'prefix');

  // ---- hooks ------------------------------------------------------------
  route('/hooks', async (req, res) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, hooks: hookStore.list() });
    if (req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { ok: true, hook: hookStore.save(body) });
    }
    return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
  });
  route('/hooks/', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rest = url.pathname.slice(`${ROUTE_BASE}/hooks/`.length).split('/').filter(Boolean);
    const id = decodeURIComponent(rest[0] ?? '');
    const action = rest[1] ?? '';
    if (!id) return sendJson(res, 400, { ok: false, error: 'hook id required' });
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
  }, 'prefix');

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