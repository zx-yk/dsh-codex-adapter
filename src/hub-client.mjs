// Client for the in-host workers-hub jobs API. When a DSH web instance with the
// dsh-adapter bundle is running, jobs run inside it (sessions visible in the
// Web UI); otherwise the MCP server falls back to standalone runtimes.

import { readGlobalConfig } from './install/install.mjs';
import { pluginEnv } from './plugin-env.mjs';
import { readHubToken } from './hub-token.mjs';
import { MCP_VERSION } from './runtime-version.mjs';

/**
 * Resolved per call: DSH picks a fresh port on every launch and the hub URL is
 * synced into the config afterwards, so a long-lived MCP process must not pin
 * the value it saw at startup (that made the desktop/CLI session report the
 * hub as unreachable after one DSH restart, then fall into standalone mode).
 */
function apiBase() {
  const base = (pluginEnv('ADAPTER_HUB') ?? readGlobalConfig().hub_url ?? '').replace(/\/+$/, '');
  return `${base}/_dsh/dsh-adapter`;
}

let lastProbe = { at: 0, ok: false };
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
function safeId(id) {
  const value = String(id ?? '');
  if (!JOB_ID.test(value)) throw new Error('invalid job id');
  return encodeURIComponent(value);
}

function probeCurrent(base) {
  return lastProbe.base === base && Date.now() - lastProbe.at < (lastProbe.ok ? 10_000 : 1_000);
}

export async function hubAvailable() {
  const base = apiBase();
  if (probeCurrent(base)) return lastProbe.ok;
  try {
    const token = readHubToken();
    const res = await fetch(`${base}/ping`, {
      signal: AbortSignal.timeout(800),
      headers: {
        'x-dsh-adapter-version': MCP_VERSION, 'x-dsh-adapter-pid': String(process.pid),
        ...(token ? { 'x-dsh-adapter-token': token } : {}),
      },
    });
    const body = await res.json();
    lastProbe = {
      base, at: Date.now(), ok: res.ok && body?.service === 'dsh-adapter-hub',
      managesCwdLocks: body?.manages_cwd_locks === true,
      managesWorktrees: body?.manages_worktrees === true,
      supportsContinueRole: body?.supports_continue_role === true,
    };
  } catch {
    lastProbe = { base, at: Date.now(), ok: false };
  }
  return lastProbe.ok;
}

// Only delegate locking to the same hub that advertised it during mode resolution.
export function hubManagesCwdLocks() {
  return lastProbe.ok && lastProbe.managesCwdLocks && probeCurrent(apiBase());
}

export function hubManagesWorktrees() {
  return lastProbe.managesWorktrees === true && hubManagesCwdLocks();
}

export function hubSupportsContinueRole() {
  return lastProbe.supportsContinueRole === true && probeCurrent(apiBase());
}

async function call(path, init) {
  const token = readHubToken();
  let res;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      ...init,
      ...(token ? { headers: { ...(init?.headers ?? {}), 'x-dsh-adapter-token': token } } : {}),
    });
  } catch (err) {
    // A socket reset may come AFTER the hub accepted a POST. Preserve the
    // transport error so dispatch recovery can distinguish it from refusal.
    lastProbe.at = 0;
    throw err;
  }
  if (res.status === 401) lastProbe.at = 0;
  const text = await res.text();
  let body;
  try { body = text === '' ? {} : JSON.parse(text); }
  catch {
    const e = new Error(`hub ${init?.method ?? 'GET'} ${path} → ${res.status} ${res.statusText}: ${text.slice(0, 200)}`);
    e.status = res.status;
    throw e;
  }
  if (!res.ok || body.ok === false) {
    const e = new Error(body.error ?? `hub request failed (${res.status})`);
    e.status = res.status;
    if (body.rejected_by) e.rejected_by = body.rejected_by;
    if (body.holder) e.holder = body.holder;
    throw e;
  }
  return body;
}

/**
 * One long-poll may never outlive the runtime's request timeouts. Node's
 * fetch (undici) aborts a request whose response headers have not arrived
 * within 300 s, and the hub sends nothing until the job settles — so a
 * `?wait=2700` poll dies at five minutes with a bare "fetch failed" while the
 * job keeps running server-side. Measured on 2026-08-19: dispatches of 2 s and
 * 4 m 03 s returned normally; 14 m, 22 m, 35 m and 41 m all failed that way.
 * Slicing the wait keeps every individual request short enough that no
 * runtime, proxy or load balancer can cut it.
 */
const MAX_POLL_SLICE_SECONDS = 60;

export const hub = {
  probe: (binding) => call('/worker-probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(binding) }).then(b => b.result),
  spawn: (spec) => call('/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  }).then((b) => b.job),
  list: ({ summary, activeOnly, key } = {}) => {
    const query = new URLSearchParams();
    if (summary) query.set('summary', '1');
    if (activeOnly) query.set('active_only', '1');
    if (key) query.set('idempotency_key', key);
    return call(query.size ? '/jobs?' + query : '/jobs').then((b) => b.jobs);
  },
  // The LLM routes the HOST has configured. Only the hub can answer this: the
  // MCP server is a separate process with no ctx.llm. Returns [] rather than
  // throwing when the hub is too old to serve the route, so a stale hub
  // degrades to "cannot enumerate" instead of breaking the config tool.
  providers: () => call('/providers').then((b) => ({
    providers: b.providers ?? [],
    bindings: b.bindings ?? null,
  })).catch(() => ({ providers: null, bindings: null, unavailable: true })),
  // `waitSeconds = 0` keeps the plain "read it now" semantics; anything longer
  // is served by repeated short waits until the job settles or the budget ends.
  get: async (id, waitSeconds = 0) => {
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const remaining = Math.ceil((deadline - Date.now()) / 1000);
      const slice = waitSeconds <= 0 ? 0 : Math.max(1, Math.min(MAX_POLL_SLICE_SECONDS, remaining));
      const body = await call(`/jobs/${safeId(id)}?wait=${slice}`);
      const job = body.job;
      // A foreign shard snapshot is immutable from this process; waiting again
      // would busy-loop until the whole budget expired.
      if (body.foreign || job.status !== 'running' || waitSeconds <= 0 || Date.now() >= deadline) return job;
    }
  },
  cancel: (id) => call(`/jobs/${safeId(id)}/cancel`, { method: 'POST' }).then((b) => b.job),
  log: (id) => call(`/jobs/${safeId(id)}/log`).then((b) => ({ job: b.job, log: b.log ?? [] })),
  message: (id, message, mode, clientMessageId, position) => call(`/jobs/${safeId(id)}/message`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      message,
      ...(mode === undefined ? {} : { mode }),
      ...(position === undefined ? {} : { position }),
      ...(clientMessageId === undefined ? {} : { client_message_id: clientMessageId }),
    }),
  }),
  // Compare one file from a job's latest workspace/changes summary. The hub
  // answers { available, diff } (or { available:false, reason }); never throws
  // for a job that simply produced no summary.
  diff: (id, index) => call(`/jobs/${safeId(id)}/diff?index=${Math.max(0, Number(index) || 0)}`),
  continue: (id, text, timeoutSeconds, options) => call(`/jobs/${safeId(id)}/continue`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, timeout_seconds: timeoutSeconds, ...options }),
  }).then((b) => b.job),
  // Pending inbox of a running worker, and withdraw/edit of a still-pending message.
  inbox: (id) => call(`/jobs/${safeId(id)}/inbox`),
  clearInbox: (id) => call(`/jobs/${safeId(id)}/inbox/clear`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  }),
  withdraw: (id, messageId) => call(`/jobs/${safeId(id)}/inbox/${encodeURIComponent(String(messageId))}/withdraw`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  }),
  editInbox: (id, messageId, text) => call(`/jobs/${safeId(id)}/inbox/${encodeURIComponent(String(messageId))}/edit`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  }),
  // Incremental live events: tool calls, results and assistant text. Served by
  // a short server-side long-poll so a caller can follow a job cheaply.
  events: (id, after = 0, waitSeconds = 0) => call(
    `/jobs/${safeId(id)}/events?after=${Math.max(0, Number(after) || 0)}&wait=${Math.max(0, Math.min(300, Number(waitSeconds) || 0))}`,
  ),
  // Workflow templates + durable runs.
  workflowTemplates: () => call('/workflows/templates').then((b) => b.templates),
  workflowSaveTemplate: (template) => call('/workflows/templates', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(template),
  }).then((b) => b.template),
  workflowGetTemplate: (id) => call(`/workflows/templates/${encodeURIComponent(String(id))}`).then((b) => b.template),
  workflowDeleteTemplate: (id) => call(`/workflows/templates/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  workflowPlan: (templateId, args) => call('/workflows/plan', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template_id: templateId, args: args ?? {} }),
  }).then((b) => b.plan),
  workflowRuns: () => call('/workflows/runs').then((b) => b.runs),
  workflowStart: (templateId, args, approved) => call('/workflows/runs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template_id: templateId, args: args ?? {}, approved: approved === true }),
  }).then((b) => b.run),
  workflowRun: (id) => call(`/workflows/runs/${encodeURIComponent(String(id))}`).then((b) => b.run),
  workflowApprove: (id) => call(`/workflows/runs/${encodeURIComponent(String(id))}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.run),
  workflowResume: (id) => call(`/workflows/runs/${encodeURIComponent(String(id))}/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.run),
  workflowCancel: (id) => call(`/workflows/runs/${encodeURIComponent(String(id))}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.run),
  // Git checkpoints.
  checkpoints: (cwd) => call('/checkpoints' + (cwd ? `?cwd=${encodeURIComponent(cwd)}` : '')).then((b) => b.checkpoints),
  checkpointCreate: (cwd, jobId) => call('/checkpoints', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, ...(jobId ? { job_id: jobId } : {}) }),
  }).then((b) => b.checkpoint),
  checkpointGet: (id) => call(`/checkpoints/${encodeURIComponent(String(id))}`).then((b) => b.checkpoint),
  checkpointRestore: (id, force) => call(`/checkpoints/${encodeURIComponent(String(id))}/restore`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: force === true }),
  }),
  checkpointRemove: (id) => call(`/checkpoints/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  checkpointCleanup: (maxAgeDays, max) => call('/checkpoints/cleanup', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ max_age_days: maxAgeDays, max }),
  }),
  // Periodic dispatch schedules.
  schedules: () => call('/schedules').then((b) => b.schedules),
  scheduleGet: (id) => call(`/schedules/${encodeURIComponent(String(id))}`).then((b) => b.schedule),
  scheduleSave: (input) => call('/schedules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }).then((b) => b.schedule),
  scheduleRemove: (id) => call(`/schedules/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  scheduleEnable: (id) => call(`/schedules/${encodeURIComponent(String(id))}/enable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.schedule),
  scheduleDisable: (id) => call(`/schedules/${encodeURIComponent(String(id))}/disable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.schedule),
  scheduleToggle: (id, enabled) => call(`/schedules/${encodeURIComponent(String(id))}/${enabled ? 'enable' : 'disable'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.schedule),
  scheduleTick: () => call('/schedules/tick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  // Mission task board.
  missionList: () => call('/missions').then((b) => b.missions),
  missionSave: (mission) => call('/missions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mission) }).then((b) => b.mission),
  missionGet: (id) => call(`/missions/${encodeURIComponent(String(id))}`).then((b) => ({ mission: b.mission, summary: b.summary })),
  missionDelete: (id) => call(`/missions/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  missionAddTask: (id, task) => call(`/missions/${encodeURIComponent(String(id))}/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(task) }).then((b) => b.task),
  missionUpdateTask: (id, taskId, patch) => call(`/missions/${encodeURIComponent(String(id))}/tasks/${encodeURIComponent(String(taskId))}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }).then((b) => b.task),
  missionSummary: (id) => call(`/missions/${encodeURIComponent(String(id))}/summary`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.summary),
  // Durable memory and skill notes.
  memoryList: (kind) => call('/memory' + (kind ? `?kind=${encodeURIComponent(kind)}` : '')).then((b) => b.entries),
  memorySearch: (q, kind) => call('/memory?q=' + encodeURIComponent(String(q)) + (kind ? `&kind=${encodeURIComponent(kind)}` : '')).then((b) => b.entries),
  memorySave: (entry) => call('/memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry) }).then((b) => b.entry),
  memoryGet: (id) => call(`/memory/${encodeURIComponent(String(id))}`).then((b) => b.entry),
  memoryRemove: (id) => call(`/memory/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  // Event hooks.
  hooksList: () => call('/hooks').then((b) => b.hooks),
  hookSave: (hook) => call('/hooks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(hook) }).then((b) => b.hook),
  hookGet: (id) => call(`/hooks/${encodeURIComponent(String(id))}`).then((b) => b.hook),
  hookRemove: (id) => call(`/hooks/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
  hookToggle: (id, enabled) => call(`/hooks/${encodeURIComponent(String(id))}/${enabled ? 'enable' : 'disable'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((b) => b.hook),
};
