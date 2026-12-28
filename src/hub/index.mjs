// DSH host plugin: workers-hub.
// Runs DeepSeek workers as first-class in-host agent sessions (visible in the
// Web UI session list), exposes a loopback jobs API for the CC/Codex MCP shim,
// and serves the one-click installer endpoints for the settings page.

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { installedVersion, fetchUpdateStatus } from '../update-center.mjs';
import { homedir } from 'node:os';
import { isAbsoluteCwd, canonicalCwd } from '../paths.mjs';
import { acquireCwdLock, CwdLockError, cwdOverlaps, hubViewTerminal, normalizeCwd } from '../cwd-lock.mjs';
import { activeJob, createShardWriter, readMergedStatus } from '../status-shard.mjs';
import { createWorktree, discardWorktree, worktreeCwd } from '../worktree.mjs';
import { procAlive, killWorkerProcess, parsePid, ProcKillRefused } from '../proc-kill.mjs';
import { installWorkerQuestionHandoff } from '../worker-question.mjs';
import { appendHistory, archivedJob, backfillHistory, readHistory, readHistoryByKey, readHistoryIds, readHistoryRecord, updateSessionProject } from '../history.mjs';
import { observeRecoveries, markInterrupted, wasDisposed } from './recovery.mjs';
import { DEFAULT_STALL_SECONDS, jobProblem, budgetProblem, quietSeconds } from '../job-watchdog.mjs';
import { prepareSandboxTemp } from '../sandbox-temp.mjs';
import { createWorkflowStore } from '../workflows.mjs';
import { createCheckpoint, restoreCheckpoint, listCheckpoints, getCheckpoint, removeCheckpoint, cleanupOldCheckpoints } from '../checkpoints.mjs';
import { registerExtraRoutes } from '../hub-extras.mjs';

// DSH can reload this entry while keeping unchanged dependencies cached.
const HUB_VERSION = installedVersion();

/** One readable line per session event, kept in a small per-job ring so a
 *  caller can follow tool calls and commands without reading the transcript. */
function eventRecord(event, seq) {
  const at = new Date(event?.time ?? Date.now()).toISOString();
  const clip = (v, n) => (typeof v === 'string' && v.length > n ? v.slice(0, n) + '…' : v);
  const textBlocks = (message) => (Array.isArray(message?.content) ? message.content : [])
    .filter((c) => c?.type === 'text').map((c) => c.text).join('');
  const safeJson = (value) => { try { return JSON.stringify(value ?? ''); } catch { return String(value); } };
  const data = event?.data ?? {};
  switch (event?.type) {
    case 'step/start':
      return { seq, at, kind: 'step', turn: data.turn ?? null, step: data.step ?? null };
    case 'tool/call':
      return { seq, at, kind: 'tool', tool: data.name ?? 'tool', detail: clip(safeJson(data.input ?? data.arguments ?? ''), 300) };
    case 'tool/result': {
      const text = textBlocks(data.message).replace(/\s+/g, ' ');
      const detail = text || (typeof data.error === 'object' ? data.error?.name ?? '' : data.error) || '';
      return { seq, at, kind: 'tool-result', tool: data.name ?? null, ok: data.ok ?? null, detail: clip(String(detail), 400) };
    }
    case 'approval/asked':
      return { seq, at, kind: 'approval', tool: data.tool ?? data.request?.tool ?? null, detail: clip(String(data.reason ?? data.request?.reason ?? 'approval requested'), 300) };
    case 'approval/decided':
      return { seq, at, kind: 'approval-result', detail: clip(String(data.outcome ?? data.decision ?? ''), 120) };
    case 'assistant/message': {
      const text = textBlocks(data.message);
      return { seq, at, kind: 'text', text: clip(text, 500) };
    }
    case 'turn/end':
      return { seq, at, kind: 'turn-end', reason: data.reason?.kind ?? null };
    default:
      return { seq, at, kind: event?.type ?? 'event' };
  }
}

const HISTORY_TERMINAL = new Set(['done', 'failed', 'cancelled', 'needs_input']);
import { probeProvider } from '../provider-probe.mjs';

// No @deepseek-ai imports here on purpose: this plugin is loaded into the
// profile realm, and importing our own package copies would create duplicate
// module realms (symbol identity mismatches in the tool runtime). Everything
// below is either plain data or inlined logic that only touches ctx APIs.

/** Inlined from @deepseek-ai/dsh-agent model-selection.ts (same semantics). */
function installModelSelection(agentCtx, selection) {
  // The per-step modelSelection handed to system-prompt/assemble is the
  // authority: DSH fixes it during step preparation and rejects an
  // agent/request result that proposes a different provider/model/effort
  // ("... proposed reasoning effort X after step preparation fixed Y; use
  // agent.model.select() before step preparation"). The spawn-time snapshot
  // is only the initial value: once a person picks another model or effort in
  // the session's DSH model picker (a model/selection event), the step
  // selection changes and these handlers must follow it or the next turn
  // fails that invariant.
  agentCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const stepSelection = context?.modelSelection;
    if (stepSelection !== undefined) selection.current = stepSelection;
    const selected = stepSelection ?? selection.current;
    const assembled = await next();
    selection.assembled = selected;
    if (selected === undefined) return assembled;
    return { ...assembled, variables: { ...assembled.variables, provider: selected.provider, model: selected.model } };
  });
  agentCtx.on('agent/request', async (_payload, next) => {
    const resolved = await next();
    const selected = selection.assembled;
    if (selected === undefined) return resolved;
    const { reasoningEffort: _inherited, ...rest } = resolved;
    return {
      ...rest, provider: selected.provider, model: selected.model,
      ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
    };
  });
}

/**
 * Record the initial model selection as a durable `model/selection` session
 * event. DSH's own model picker reads the session's modelSelection projection,
 * and that projection only learns the route from the first request/header;
 * without this record an opened worker session can show the model's default
 * effort (`off`) before or independent of that header. agentOptions alone
 * never writes the event. Best-effort: older hosts without AgentModel.select
 * are left untouched.
 */
function recordModelSelection(agent, selection) {
  try { agent?.model?.select?.(selection); } catch { /* host has no durable selection record */ }
}

/** Inlined shape of createUserMessage (role + fresh id, frozen). */
function userMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

/**
 * The rejection a worker's ask_user_question receives. Shaped like the host's
 * UserQuestionError (name + code) so the seam restores it as one and the
 * model sees the message, the same way the host answers a question from a
 * child agent that has no human either (DELEGATED_CALLER).
 */
export function unattendedQuestion() {
  const error = new Error(
    'no one is attending this dsh-adapter worker session, so a question cannot be answered and must not be waited on. '
    + 'Stop and put the unresolved question in your final message so the orchestrator can obtain the required answer or approval. '
    + 'An unanswered question grants no permission; never select an option automatically.',
  );
  error.name = 'UserQuestionError';
  error.code = 'UNATTENDED_WORKER';
  return error;
}

export const name = 'dsh-adapter';
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'tools', 'llm', 'attachments'];

// Optional: the host's durable locale preference seeds server-side strings
// before the panel is ever opened. Absent preference means "browser decides".
function seedLangFromHost(ctx) {
  try {
    const settings = ctx.get?.('settings');
    const pref = localePreferenceFromSettings(settings);
    if (pref) setLang(pref);
  } catch { /* settings service absent or shaped differently — keep the default */ }
}

import { localePreferenceFromSettings, setLang } from '../i18n.mjs';

const ROUTE_BASE = '/_dsh/dsh-adapter';
// Tier -> {provider, model}. The defaults live in tier-binding.mjs; the
// caller may override per dispatch, and the hub's own config is the fallback
// when it does not (the same shape the preset lookup below uses).
import { describeBindings, resolveTierBinding, TIERS } from '../tier-binding.mjs';
import { GLOBAL_CONFIG_DEFAULTS, projectSetting, readGlobalConfig, writeGlobalConfig } from '../install/install.mjs';
import { readCapsCache, writeCapsCache, capsFor, resolveProviderEndpoint, fetchUpstreamCaps } from '../model-caps.mjs';
const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');

// DSH groups sessions by their immutable header cwd. The host's working
// directory service moves the tool root, write boundary and file discovery
// together without changing that header. Never run a task in the grouping dir
// when the requested checkout is missing (including after an idle release).
async function setTaskDirectory(agentCtx, agent, cwd) {
  const service = agentCtx.get('workingDirectory');
  if (!service?.set) throw new Error('Single-project mode requires DSH workingDirectory.set. Update DSH or select per-cwd.');
  const actual = await service.set(agent, cwd);
  if (normalizeCwd(actual) !== normalizeCwd(cwd)) {
    throw new Error(`DSH selected working directory ${actual} instead of ${cwd}`);
  }
}

/** True when a cold resume failed because DSH has no stored session for that id. */
function isMissingSessionError(err) {
  if (!err) return false;
  if (err.name === 'SessionPersistenceNotFoundError') return true;
  return /session\b.*\bnot found|no such session/i.test(String(err.message ?? err));
}

// Opening a conversation in DSH keeps its writer alive even between turns.
// Only the desktop can move that writer or release its session.
function desktopAgentFor(ctx, { sessionId, cwd }) {
  const agent = ctx.agents?.get?.(sessionId);
  if (!agent) return;
  const conflict = reason => Object.assign(new Error(`DSH session ${sessionId} ${reason}; no message sent`), { status: 409 });
  if (agent.session.header?.origin === 'subagent') throw conflict('belongs to a DSH subagent');
  // Settings notices in nextStep are context, not pending user prompts.
  if (agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.some(m => m.source.kind === 'user')) {
    throw conflict('is busy or has pending input in the desktop');
  }
  const actual = agent.ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd;
  if (!actual || normalizeCwd(actual) !== normalizeCwd(cwd)) {
    throw conflict(`is open in ${actual ?? 'an unknown directory'} instead of ${cwd}`);
  }
  return agent;
}

const REVIEWER_TOOLS = { deny: ['write', 'edit', 'apply_patch', 'str_replace_editor'] };

function workerRole(role = 'developer') {
  if (role !== 'developer' && role !== 'reviewer') throw new Error('role must be developer | reviewer');
  return role;
}

// A continuation can use rights already granted in DSH. It cannot lift a
// read-only sandbox or restore tools hidden by the host.
function requireWritableSession(agent) {
  const { ctx, session } = agent;
  const mode = ctx.get('sandboxPolicy')?.resolve({ session }).mode;
  const writable = mode === 'workspace-write' || mode === 'danger-full-access';
  if (!writable || !REVIEWER_TOOLS.deny.some(name => ctx.tools?.getRegistration?.(name, agent))) {
    throw Object.assign(new Error('DSH session is read-only or has no write tools. No message sent. Use a separate authorized developer job.'), { status: 409 });
  }
}

// A background continuation must not fall back to controlling the user's desktop.
// Scope the tool mask to our turn so manual prompts keep their own settings.
function restrictContinuation({ ctx, session }, job, off) {
  const { role } = job;
  const deny = ['cua_run_code'];
  if (role === 'reviewer') deny.push(...REVIEWER_TOOLS.deny);
  if (ctx?.tools?.restrict) off.push(ctx.tools.restrict({ deny }));
  // restrict() filters inherited tools. DSH may register Computer Use on
  // the agent itself, where only an execution guard can block it.
  if (ctx?.tools?.guard) off.push(ctx.tools.guard(({ name }) =>
    deny.includes(name) ? `${name} is unavailable during this background ${role} turn` : undefined));
  if (role !== 'reviewer') return;
  const policy = ctx.get('sandboxPolicy');
  const mode = policy?.resolve({ session }).mode;
  if (!mode || !ctx.tools?.restrict) throw new Error('cannot enforce read-only review on this session');
  if (mode !== 'read-only') {
    session.append('sandbox/mode', { mode: 'read-only' });
    off.push(() => {
      if (!job.recovery && policy.resolve({ session }).mode === 'read-only') session.append('sandbox/mode', { mode });
    });
  }
}
const sentByAdapter = message => message.source?.kind === 'dsh-adapter-orchestrator';

// A borrowed inbox also contains desktop input and host notifications. Expose
// only our messages and deliberately omit clear(), which empties both queues.
function workerInbox(job) {
  const inbox = job.handle?.agent?.inbox;
  if (!job.handle?.borrowed) return inbox;
  const nextStep = inbox.nextStep.filter(sentByAdapter);
  const nextTurn = inbox.nextTurn.filter(sentByAdapter);
  const owns = id => nextStep.some(m => m.id === id) || nextTurn.some(m => m.id === id);
  return {
    nextStep, nextTurn,
    remove: id => owns(id) && inbox.remove(id),
    replace: (id, message) => owns(id) && inbox.replace(id, message),
  };
}

// A hub process can run for weeks. Keep completed jobs long enough for the
// UI/result calls to read them, then drop them: each job retains its event
// ring, final text and (until settle) the runtime handle, so an unbounded map
// is a slow memory leak in exactly the long-lived process that must stay up.
const SETTLED_JOB_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SETTLED_JOBS = 500;
// An auto-bound route is a cache entry, not a permanent fact: a local model can
// be unloaded or a provider removed while the host keeps running.
const AUTO_ROUTE_TTL_MS = 5 * 60 * 1000;

// ---------- job registry ----------

/** Bounded task preview with a visible truncation marker (PATTERN-AUDIT D3:
// a silently truncated task reads like the whole brief in status views). */
export function clipTask(task, cap = 300) {
  const text = String(task ?? '');
  return text.length > cap ? text.slice(0, cap) + '…' : text;
}

/**
 * Hub-side tier policy clamp. Runs again at spawn time so a policy changed in
 * DSH Settings also applies to an already-running MCP session: when the
 * requested tier is overridden, the caller's provider/model/preset belonged
 * to the other tier and are dropped so the clamped tier uses its own route.
 */
export function applyHubTierPolicy({ tier, provider, model, preset, tierPolicy }) {
  const requestedTier = tier;
  if (tierPolicy === 'flash-only') tier = 'flash';
  else if (tierPolicy === 'pro-only') tier = 'pro';
  const clampedByPolicy = tier !== requestedTier;
  if (clampedByPolicy) {
    provider = undefined;
    model = undefined;
    preset = undefined;
  }
  return { tier, provider, model, preset, clampedByPolicy };
}

function jobTiming(timeoutSeconds) {
  const now = Date.now();
  const startedAt = new Date(now).toISOString();
  return { startedAt, lastEventAt: startedAt, timeoutSeconds, deadlineAt: new Date(now + timeoutSeconds * 1000).toISOString() };
}

export function taskTitle(task) {
  const line = task.trim().split(/\r?\n/, 1)[0].replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  const chars = [...line];
  return chars.length > 48 ? chars.slice(0, 47).join('') + '…' : line;
}

// Read the host catalog only. No inference request or token charge is needed.
export async function diagnoseBindings(llm, cfg) {
  const providers = [...(llm?.listProviders?.() ?? [])].map(p => p.id);
  const bindings = describeBindings(cfg);
  const catalogs = new Map();
  for (const binding of Object.values(bindings)) {
    const { provider, model } = binding;
    if (!catalogs.has(provider) && providers.includes(provider)) {
      let models;
      try { models = (await llm.listModels(provider)).map(m => m.id); } catch { /* catalog unavailable */ }
      catalogs.set(provider, models);
    }
    const models = catalogs.get(provider);
    binding.availability = !providers.includes(provider) && providers.length ? 'missing'
      : !models?.length ? 'unknown' : models.includes(model) ? 'available' : 'missing';
  }
  return { providers, bindings };
}

export class WorkerRegistry {
  constructor(ctx, shard = createShardWriter('hub')) {
    this.ctx = ctx;
    this.jobs = new Map();
    this.sessionJobs = new Map();
    this.nextId = 1;
    this.shard = shard;
    // Dispatch idempotency keys -> job id. Bounded: an MCP client retrying a
    // timed-out dispatch must get the SAME job instead of starting a second
    // writer in the same workspace.
    this.idempotency = new Map();
    this.starting = new Map();
    this.waiting = new Set();
    this.creatingProjects = new Map();
  }

  normalizeBudget(budget) {
    const b = budget && typeof budget === 'object' ? budget : {};
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
    const usd = Number.isFinite(Number(b.usd)) && Number(b.usd) > 0 ? Number(b.usd) : 0;
    const out = { tokens: num(b.tokens), tool_calls: num(b.tool_calls), max_steps: num(b.max_steps), ...(usd > 0 ? { usd } : {}) };
    return out.tokens || out.tool_calls || out.max_steps || out.usd ? out : undefined;
  }

  /** Remember one message in the per-job delivery ledger (bounded). */
  noteMessage(job, message, status, mode) {
    if (!message || typeof message.id !== 'string') return;
    job.messageLog ??= [];
    const entry = job.messageLog.find((m) => m.id === message.id);
    if (entry) { entry.status = status; entry.updatedAt = new Date().toISOString(); }
    else job.messageLog.push({
      id: message.id, status, at: new Date().toISOString(),
      ...(mode && { mode, summary: taskTitle(message.content[0].text) }),
    });
    if (job.messageLog.length > 50) job.messageLog.splice(0, job.messageLog.length - 50);
    job.messages = this.messageCounts(job);
  }

  /**
   * Delivery-ledger summary: delivered = model-visible; pending = queued or
   * claimed but not yet delivered; refused = discarded or withdrawn.
   */
  messageCounts(job) {
    const counts = { delivered: 0, pending: 0, refused: 0 };
    for (const entry of job.messageLog ?? []) {
      if (entry.status === 'delivered') counts.delivered += 1;
      else if (entry.status === 'discarded' || entry.status === 'withdrawn') counts.refused += 1;
      else if (entry.status === 'queued' || entry.status === 'claimed') counts.pending += 1;
    }
    return counts;
  }

  /** Stop a job the moment it crosses a budget cap (no 30s watchdog wait). */
  enforceBudget(job) {
    if (!job || job.status !== 'running') return;
    const problem = budgetProblem(job, this.getConfig?.().cost_prices);
    if (!problem) return;
    job.status = 'failed';
    job.failureKind = problem.kind;
    job.error = problem.reason;
    job.endedAt = new Date().toISOString();
    job.disposing = true;
    this.publish();
    this.disposeJob(job);
    for (const w of job.waiters.splice(0)) w();
  }

  /**
   * Enforce the read-only reviewer role with the HOST's own mechanisms rather
   * than a prompt request:
   *   - a durable 'sandbox/mode' event pins this session to read-only, which
   *     the sandbox policy resolves for every confined file/process call;
   *   - a tool restriction removes the write tools from the model's tool list.
   * Both are per-agent, so other workers in the same host are unaffected.
   */
  applyReviewerPolicy(agentCtx, agent) {
    try {
      if (agent?.session?.append) agent.session.append('sandbox/mode', { mode: 'read-only' });
    } catch (err) {
      this.ctx.logger?.warn?.(`dsh-adapter: reviewer sandbox mode not applied: ${err?.message ?? err}`);
    }
    try {
      if (typeof agentCtx?.tools?.restrict === 'function') {
        agentCtx.tools.restrict(REVIEWER_TOOLS);
      }
    } catch (err) {
      this.ctx.logger?.warn?.(`dsh-adapter: reviewer tool restriction not applied: ${err?.message ?? err}`);
    }
  }

  /**
   * Record the real lifecycle of every orchestrator message: inserted into the
   * DSH inbox, claimed by a step, and finally visible in the model transcript.
   * Without this ledger dsh_worker_message could only report "steer() did not
   * throw", which is not evidence the model ever received it.
   */
  attachMessageTracking(agentCtx, job) {
    // Resolve the live owner: a warm continuation reuses the same session but
    // replaces the job object in sessionJobs, so capturing `job` here would
    // record the continuation's deliveries on the previous (settled) job.
    const current = () => this.sessionJobs.get(job.sessionId) ?? job;
    const mark = (message, status) => {
      const target = current();
      // Only messages this adapter sent carry a ledger entry. Host-internal
      // user messages (the initial task, injected context) must not appear as
      // orchestrator deliveries.
      if (!(target.messageLog ?? []).some((m) => m.id === message?.id)) return;
      this.noteMessage(target, message, status);
      this.publish();
    };
    const off = [];
    for (const [event, status] of [['inserted', 'queued'], ['claimed', 'claimed'], ['discarded', 'discarded']]) {
      try { off.push(agentCtx.on(`agent/inbox/${event}`, ({ message }) => mark(message, status))); } catch { /* older host */ }
    }
    return off;
  }

  /**
   * Wait for redirected work (an interrupt correction or a queued next-turn
   * message) instead of filing the job as settled. The counters, not booleans,
   * decide when to stop waiting: message() runs concurrently with the awaits
   * below, so a boolean cleared in message()'s finally could be cleared before
   * this loop ever observed it.
   */
  async awaitRedirects(job, handle) {
    for (;;) {
      if (job.status !== 'running') return;
      const pendingInterrupts = (job.interruptSeq ?? 0) - (job.interruptSeen ?? 0);
      const pendingQueued = (job.queuedTurns ?? 0) - (job.queuedTurnsSeen ?? 0);
      const barriers = job.redirectBarriers ?? [];
      if (pendingInterrupts <= 0 && pendingQueued <= 0 && barriers.length === 0) return;
      if (pendingInterrupts > 0) job.interruptSeen = job.interruptSeq;
      if (pendingQueued > 0) job.queuedTurnsSeen = job.queuedTurns;
      // An interrupt bumps its counter BEFORE cancel() converges and steer()
      // submits the correction. Without this barrier the run loop observed the
      // counter while the driver was still idle after the abort, called
      // whenIdle() (which resolved immediately), and filed the aborted turn as
      // the job's final outcome — even though the corrected turn was about to
      // start. Wait until the correction has actually been submitted.
      if (barriers.length > 0) {
        job.redirectBarriers = [];
        await Promise.all(barriers);
        if (job.status !== 'running') return;
      }
      // After an interrupt the corrected turn can also have a desktop
      // prompt behind it. Stop at our own turn boundary in that case.
      await (handle.borrowed ? handle.waitForTurn() : handle.agent.whenIdle());
    }
  }

  view(job, withResult = false, summary = false) {
    if (job.from_history) {
      const { result, ...record } = job;
      return { ...record, ...(withResult && { result }), duplicate: true };
    }
    const v = {
      id: job.id, sessionId: job.sessionId, tier: job.tier, model: job.model, provider: job.provider,
      effort: job.effort, status: job.status, source: job.source, task: clipTask(job.task),
      title: job.title, project: job.project, stopReason: job.stopReason, error: job.error,
      ...(job.recovery && { recovery: job.recovery }),
      queued: !!job.queued, queuedAt: job.queuedAt, queue_position: job.queuePosition, waiting_for: job.waitingFor,
      cwd: job.cwd, turn: job.turn, step: job.step, currentTool: job.currentTool,
      toolCalls: job.toolCalls, tokens: job.tokens, mode: 'hub',
      startedAt: job.startedAt, endedAt: job.endedAt,
      lastEventAt: job.lastEventAt ?? null, timeoutSeconds: job.timeoutSeconds ?? null,
      deadlineAt: job.deadlineAt ?? null, staleSeconds: quietSeconds(job),
      eventSeq: job.eventSeq ?? 0, ...(summary ? {} : { events: (job.events ?? []).slice(-12) }),
      disposing: job.disposing === true,
      // A cancelled job that keeps its agent warm still owns the workspace:
      // continueJob() can resume that very agent and write again. Reporting it
      // as terminal released the cwd lock while a live session still held the
      // tree (measured: hubViewTerminal() === true with the handle warm).
      workspaceHeld: job.workspaceHeld === true,
      holds_lock: job.manageLock ? !!job.releaseLock : !job.sharedReader && !job.queued && !hubViewTerminal(job),
      continued_from: job.continued_from ?? null,
      ...(job.continued_by && { continued_by: job.continued_by }),
      failure_kind: job.failureKind ?? null,
      messages: job.messages ?? { delivered: 0, pending: 0, refused: 0 },
      message_log: (job.messageLog ?? []).slice(-20),
      changed_files: job.changedFiles ?? null,
      changes_seq: job.changesSeq ?? null,
      budget: job.budget ?? null,
      role: job.role ?? 'developer',
      ...(job.worktree === undefined ? {} : { worktree: job.worktree }),
      idempotency_key: job.idempotencyKey ?? null,
      lease_expires_at: job.lease === undefined ? null : new Date(job.lease.expiresAt).toISOString(),
      ...(job.questions === undefined ? {} : { questions: job.questions }),
    };
    if (withResult) {
      v.result = job.result;
      v.reasonDetail = job.reasonDetail;
    }
    return v;
  }

  publishProgress() {
    if (this.progressTimer || this.closed) return;
    this.progressTimer = setTimeout(() => this.publish(), 150);
    this.progressTimer.unref?.();
  }

  publish() {
    clearTimeout(this.progressTimer);
    this.progressTimer = undefined;
    if (this.closed) return;
    const jobs = [...this.jobs.values()];
    this.shard.publish(jobs.map((j) => this.view(j, false, j.status !== 'running')));
    // Persist each terminal job exactly once; the live board forgets on restart.
    this.recorded ??= readHistoryIds();
    this.hookFired ??= new Set();
    for (const job of jobs) {
      if (!HISTORY_TERMINAL.has(job.status) || !job.endedAt || this.recorded.has(job.id)) continue;
      try { appendHistory(job); this.recorded.add(job.id); } catch { /* history is best-effort */ }
      // Event hooks: fire once per settled job, best-effort, never blocking.
      if (!this.hookFired.has(job.id) && typeof this.onSettled === 'function') {
        this.hookFired.add(job.id);
        try { Promise.resolve(this.onSettled(this.view(job, true))).catch(() => {}); } catch { /* best effort */ }
      }
    }
  }

  /**
   * Ask the host what reasoning efforts this exact model accepts. DSH resolves
   * model metadata through the adapter (the same call that rejects an
   * unsupported effort before any provider I/O), so this is the authoritative
   * dictionary - no provider-specific guessing. Returns {effort} for the value
   * to dispatch with, or null when the adapter offers no reasoning metadata.
   */
  /** The provider's own catalog, cached on disk; undefined when unreachable. */
  async upstreamCaps(provider) {
    const cfg = this.getConfig?.() ?? {};
    const ttl = Number(cfg.caps_ttl_seconds) || undefined;
    this.capsCache ??= readCapsCache();
    const cached = capsFor(this.capsCache, provider, ttl);
    if (cached) return cached;
    const endpoint = resolveProviderEndpoint(provider, (cfg.upstream_caps ?? {})[provider]);
    if (!endpoint) return undefined;
    const entry = await fetchUpstreamCaps(provider, endpoint, { ttlSeconds: ttl });
    this.capsCache = writeCapsCache(provider, entry);
    return entry;
  }

  /**
   * Which effort to dispatch with, using the upstream catalog when it answers
   * and the host's local metadata as the fallback. Both describe the same model,
   * so only the intersection is safe: the upstream may have dropped a level the
   * profile still declares (the pro-model thrash this plugin kept hitting).
   *   { effort }  dispatch this effort (undefined = no reasoning option)
   *   { skip: true } the two sources disagree; do not bind this model
   *   null        no local reasoning metadata at all; let the probe decide
   */
  async effortForModel(llm, binding, desired) {
    if (typeof llm.resolveModelInfo !== 'function') return null;
    let info;
    try { info = await llm.resolveModelInfo(binding.provider, binding.model); }
    catch { return null; }
    const reasoning = info?.reasoning;
    if (!reasoning) return { effort: undefined, supported: [] };
    const local = (reasoning.efforts ?? []).map((e) => e.id).filter((id) => typeof id === 'string');
    if (local.length === 0) return null;

    let upstream;
    try {
      const caps = await this.upstreamCaps(binding.provider);
      const entry = caps?.models?.[binding.model];
      if (entry && Array.isArray(entry.efforts)) upstream = entry.efforts;
    } catch { /* catalog optional */ }

    const allowed = upstream ? local.filter((id) => upstream.includes(id)) : local;
    const source = upstream ? 'upstream' : 'local';
    if (allowed.length === 0) return { skip: true, supported: [], source };
    const pick = (wanted) => {
      if (wanted === undefined) return reasoning.defaultEffort && allowed.includes(reasoning.defaultEffort) ? reasoning.defaultEffort : allowed[0];
      if (allowed.includes(wanted)) return wanted;
      // Fall back to the CLOSEST supported effort, not to the most expensive
      // one: effort:'off' must never silently become 'high'.
      const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
      const target = order.indexOf(wanted);
      if (target < 0) return allowed[0];
      return [...allowed].sort((a, b) => {
        const da = Math.abs((order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - target);
        const db = Math.abs((order.indexOf(b) < 0 ? 99 : order.indexOf(b)) - target);
        return da - db;
      })[0] ?? allowed[0];
    };
    return { effort: pick(desired), supported: allowed, source };
  }

  /** One bounded capability probe; the route counts as usable when it streams. */
  async probeRoute(llm, binding, effort) {
    try {
      const result = await probeProvider(llm, { ...binding, ...(effort ? { reasoningEffort: effort } : {}) }, { timeoutMs: 12000 });
      // Streaming prose is not enough for a coding worker: require the
      // probe's tool-call nonce, otherwise auto-binding would cache a route
      // that cannot edit anything.
      return result.status === 'verified';
    } catch { return false; }
  }

  /**
   * Resolve a tier that the user has not pinned. The shipped default route
   * (deepseek-official) fails on installs without DEEPSEEK_API_KEY, and a
   * provider that exists may still have no channel for the requested model —
   * the pro tier hits exactly that. Probe the configured providers, take the
   * first route that streams, and persist it so later dispatches skip the
   * search. Pinned bindings never reach this path.
   */
  async resolveUsableTier(tier, bound, effort) {
    this.autoTier ??= {};
    const cacheKey = tier + ':' + effort + ':' + bound.provider + ':' + bound.model;
    const cached = this.autoTier[cacheKey];
    if (cached && Date.now() - (cached.at ?? 0) < AUTO_ROUTE_TTL_MS) return cached;
    const llm = this.ctx?.get?.('llm') ?? this.ctx?.llm;
    if (!llm) return cached ?? { binding: bound, effort };
    if (cached && await this.probeRoute(llm, cached.binding, cached.effort)) {
      cached.at = Date.now();
      return cached;
    }
    if (cached) delete this.autoTier[cacheKey];
    if (await this.probeRoute(llm, bound, effort)) { this.autoTier[cacheKey] = { binding: bound, effort, at: Date.now() }; return this.autoTier[cacheKey]; }
    const builtin = new Set(['deepseek-official', 'deepseek-account']);
    let ids = [];
    try {
      ids = llm.listProviders().map((p) => p.id).filter((id) => id !== bound.provider);
    } catch { return { binding: bound, effort }; }
    ids.sort((a, b) => Number(builtin.has(a)) - Number(builtin.has(b)));
    const candidates = [];
    for (const id of ids) {
      let models = [];
      try { models = await llm.listModels(id); } catch { continue; }
      for (const m of models.slice(0, 3)) candidates.push({ provider: id, model: m.id });
      if (candidates.length >= 5) break;
    }
    for (const candidate of candidates) {
      const known = await this.effortForModel(llm, candidate, effort);
      let attemptEffort;
      if (known?.skip) continue;
      if (known) {
        // The host already answered which efforts this model accepts; the
        // probe below only proves the route streams.
        attemptEffort = known.supported.length === 0 ? undefined : known.effort;
        if (!(await this.probeRoute(llm, candidate, attemptEffort))) continue;
      } else {
        // No reasoning metadata from the adapter: probe the wanted effort, then
        // 'off', which is the cheapest compatible setting.
        attemptEffort = undefined;
        for (const candidateEffort of effort && effort !== 'off' ? [effort, 'off'] : [effort ?? undefined]) {
          if (await this.probeRoute(llm, candidate, candidateEffort)) { attemptEffort = candidateEffort; break; }
        }
        if (attemptEffort === undefined && !(await this.probeRoute(llm, candidate, undefined))) continue;
      }
      const chosen = { binding: candidate, effort: attemptEffort, at: Date.now() };
      this.autoTier[cacheKey] = chosen;
      try {
        writeGlobalConfig({
          [`${tier}_provider`]: candidate.provider,
          [`${tier}_model`]: candidate.model,
          [`${tier}_auto`]: true,
        });
      } catch { /* read-only home: keep the in-memory choice */ }
      this.ctx?.logger?.info?.(`dsh-adapter: ${tier} auto-bound to ${candidate.provider}/${candidate.model} @ ${attemptEffort ?? '(none)'} [${known?.source ?? 'probe'}]`);
      return chosen;
    }
    this.ctx?.logger?.warn?.(`dsh-adapter: no usable ${tier} route; keeping ${bound.provider}/${bound.model}`);
    return { binding: bound, effort };
  }

  // Registration, lock acquisition and placing a job in the queue are
  // synchronous. All routes, including workflows, go through this one gate.
  claimWorkspace(job) {
    if (job.sharedReader) return;
    let holder;
    let position = 1;
    for (const other of this.jobs.values()) {
      if (other === job) break; // only an earlier request can block this one
      if (other.id === job.continued_from || other.sharedReader || hubViewTerminal(other)) continue;
      if (!cwdOverlaps(other.lockPath ?? other.cwd, job.lockPath)) continue;
      if (other.native) return { id: other.id, native: true };
      holder ??= other.id;
      if (other.queued) position++;
    }
    if (holder) return { id: holder, position };
    if (job.manageLock) {
      try {
        job.releaseLock = acquireCwdLock({
          cwd: job.cwd, jobId: job.id, startedAt: job.startedAt, backend: 'hub',
          mode: 'hub-host', continueFrom: job.continued_from,
        }).release;
      } catch (err) {
        if (!(err instanceof CwdLockError)) throw err;
        return { id: err.holder.jobId ?? '(starting)', position, external: true };
      }
    }
  }

  register(job, queueIfBusy = false, onRegistered) {
    job.lockPath = normalizeCwd(job.cwd);
    const blocker = this.claimWorkspace(job);
    if (blocker && !job.native) {
      if (!queueIfBusy || blocker.native) {
        throw Object.assign(new Error(`workspace ${job.cwd} is already held by running job ${blocker.id}`), { status: 409, holder: blocker.id });
      }
      job.queued = true;
      job.queuedAt = job.startedAt;
      job.deadlineAt = null;
      job.waitingFor = blocker.id;
      job.queuePosition = blocker.position;
    }
    // Journal the accepted job before the agent can perform any work.
    onRegistered?.(job);
    if (job.queued) this.waiting.add(job);
    this.jobs.set(job.id, job);
    this.sessionJobs.set(job.sessionId, job);
    if (job.idempotencyKey) this.idempotency.set(job.idempotencyKey, job.id);
  }

  workspaceChanged(job) {
    if (job.releaseLock && hubViewTerminal(job)) {
      job.releaseLock();
      job.releaseLock = undefined;
    }
    this.drainQueue();
    this.publish();
  }

  drainQueue() {
    for (const job of this.waiting) {
      if (job.status === 'running') {
        let blocker;
        try { blocker = this.claimWorkspace(job); }
        catch (err) {
          // A failed lock retry ends this job through its normal wake/finally
          // path. Other queued workspaces can still make progress.
          job.status = 'failed';
          job.failureKind = 'cwd_lock';
          job.error = err.message;
        }
        if (blocker) {
          job.waitingFor = blocker.id;
          job.queuePosition = blocker.position;
          // A cancelled, already idle session can be resumed cold. Don't hold
          // its successor until the warm-session timer expires.
          const owner = this.jobs.get(blocker.id);
          if (owner?.status === 'cancelled' && owner._idleTimer) queueMicrotask(() => this.releaseIdle(owner));
          // A standalone worker in another process cannot signal this Hub.
          if (blocker.external && !this.queueTimer) {
            this.queueTimer = setTimeout(() => {
              this.queueTimer = undefined;
              const pending = this.waiting.size;
              this.drainQueue();
              if (this.waiting.size !== pending) this.publish();
            }, 1000);
            this.queueTimer.unref?.();
          }
          continue;
        }
        if (job.status === 'running') Object.assign(job, jobTiming(job.timeoutSeconds));
      }
      this.waiting.delete(job);
      job.queued = false;
      job.waitingFor = job.queuePosition = undefined;
      job.wake();
      delete job.wake;
    }
  }

  async attachProject(job) {
    const registry = this.ctx.get('workspaceRegistry');
    const { path, title } = job.project;
    try {
      if (!registry) throw new Error('DSH workspace registry is unavailable');
      // Different checkouts can be the first two jobs of the same project.
      let opening = this.creatingProjects.get(path);
      if (!opening) {
        opening = (async () => (await registry.resolveByPath(path)) ?? registry.create(path, title))()
          .finally(() => this.creatingProjects.delete(path));
        this.creatingProjects.set(path, opening);
      }
      const ws = await opening;
      await ws.attachSession(job.sessionId);
      job.project = { status: 'attached', id: ws.id, title: ws.title || title || basename(path), path: ws.path || path };
    } catch (err) {
      job.project = { status: 'failed', title: title || basename(path), path, error: err.message ?? String(err) };
      this.ctx.logger?.warn?.(`dsh-adapter: workspace attach failed for ${path}: ${job.project.error}`);
    }
  }

  async retryProject(id) {
    const job = this.jobs.get(id) ?? readHistoryRecord(id);
    if (!job) return;
    if (!job.sessionId || !job.project?.path) throw Object.assign(new Error('No recorded session project'), { status: 400 });
    if (job.project.status === 'failed') {
      await this.attachProject(job);
      for (const peer of this.jobs.values()) {
        if (peer.sessionId === job.sessionId) peer.project = job.project;
      }
      updateSessionProject(job.sessionId, job.project);
      this.publish();
    }
    return job;
  }

  // The live and saved indexes share one key space. A continuation is a
  // retry only for the same parent. Only ordinary dispatches use starting.
  priorDispatch(key, previousId = null, role) {
    if (key === undefined) return;
    if (typeof key !== 'string' || key.trim() === '' || key.length > 200) throw new Error('idempotency_key must be a non-empty string up to 200 chars');
    const job = this.jobs.get(this.idempotency.get(key)) ?? archivedJob(readHistoryByKey(key));
    if ((job && ((job.continued_from ?? null) !== previousId || (role !== undefined && (job.role ?? 'developer') !== role)))
      || (previousId && this.starting.has(key))) {
      throw Object.assign(new Error('idempotency_key belongs to another dispatch'), { status: 409 });
    }
    return job;
  }

  async spawn(payload, onRegistered) {
    const key = payload.idempotency_key;
    if (key === undefined) return this.startJob(payload, onRegistered);
    const prior = this.priorDispatch(key);
    if (prior) return prior;
    if (this.starting.has(key)) return this.starting.get(key);
    const start = this.startJob(payload, onRegistered);
    this.starting.set(key, start);
    try { return await start; } finally { this.starting.delete(key); }
  }

  async startJob({ manage_lock: manageLock = false, queue_if_busy: queueIfBusy, task, tier = 'flash', effort = 'high', cwd, source = 'api', provider, model, preset, timeout_seconds, lease_seconds, allow_concurrent_cwd: allowConcurrentCwd = false, budget, idempotency_key: idempotencyKey, role: roleRaw, worktree, isolation }, onRegistered) {
    if (typeof task !== 'string' || task.trim() === '') {
      throw new Error('task must be a non-empty string');
    }
    if (!TIERS.includes(tier)) throw new Error(`unknown tier "${tier}"`);
    if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error(`unknown effort "${effort}"`);
    // Accept POSIX, Windows drive (D:\x, C:/x) and UNC (\\srv\share) roots.
    if (!isAbsoluteCwd(cwd)) throw new Error('cwd must be an absolute path');
    if (timeout_seconds !== undefined) {
      const n = Number(timeout_seconds);
      if (!Number.isFinite(n) || n <= 0) throw new Error('timeout_seconds must be a positive number');
    }
    if (lease_seconds !== undefined) {
      if (!Number.isInteger(lease_seconds) || lease_seconds < 60 || lease_seconds > 3600) throw new Error('lease_seconds must be an integer from 60 to 3600');
    }
    const normalizedBudget = this.normalizeBudget(budget);
    // Worker role: 'developer' (default, full tools) or 'reviewer' (read-only).
    // A reviewer runs under the host's own read-only sandbox plus a tool mask,
    // so "read-only fan-out" is enforced instead of merely suggested.
    const role = workerRole(roleRaw);
    // allow_concurrent_cwd is documented as read-only fan-out, but nothing
    // enforced it: a developer with allow_concurrent_cwd: true was admitted
    // alongside a writer and could corrupt the same tree. Fail closed unless
    // the caller actually asked for the read-only reviewer role.
    if (allowConcurrentCwd && role !== 'reviewer') {
      throw new Error('allow_concurrent_cwd requires role=reviewer (concurrent writers corrupt one workspace); pass role: "reviewer" or drop allow_concurrent_cwd');
    }
    // An explicit {provider, model} from the caller wins (the MCP process owns
    // session-level overrides, exactly as it does for presets); otherwise the
    // hub's own stored config decides, and failing that the tier default.
    const tierConfig = this.getConfig?.() ?? {};
    // Enforce the hub's live tier policy: even an MCP session that still asks
    // for the other tier is clamped here, dropping the caller's route/preset
    // so the clamped tier uses its own configured provider/model/preset.
    ({ tier, provider, model, preset } = applyHubTierPolicy({
      tier, provider, model, preset, tierPolicy: tierConfig.tier_policy,
    }));
    const explicitArgs = [provider, model].some((v) => typeof v === 'string' && v.trim() !== '');
    const configPinned = [tierConfig[`${tier}_provider`], tierConfig[`${tier}_model`]]
      .some((v) => typeof v === 'string' && v.trim() !== '') && tierConfig[`${tier}_auto`] !== true;
    const pinned = explicitArgs || configPinned;
    let bound = resolveTierBinding(tier, tierConfig);
    let dispatchEffort = effort;
    // An unpinned tier gets a route that actually works for this effort; an
    // auto-bound one is re-checked because the model catalog can change.
    if (!pinned) {
      const usable = await this.resolveUsableTier(tier, bound, effort);
      bound = usable.binding;
      // `undefined` is a real answer here: a model whose local metadata
      // declares no reasoning must be dispatched WITHOUT an effort, or DSH
      // rejects the call. Only a missing key falls back to the requested one.
      dispatchEffort = Object.prototype.hasOwnProperty.call(usable, 'effort') ? usable.effort : effort;
    }
    const resolvedProvider = typeof provider === 'string' && provider.trim() !== '' ? provider.trim() : bound.provider;
    const resolvedModel = typeof model === 'string' && model.trim() !== '' ? model.trim() : bound.model;
    if (pinned) {
      const llm = this.ctx?.get?.('llm') ?? this.ctx?.llm;
      if (llm && typeof llm.resolveModelInfo === 'function') {
        const known = await this.effortForModel(llm, { provider: resolvedProvider, model: resolvedModel }, dispatchEffort);
        if (known && !known.skip) {
          dispatchEffort = known.supported.length === 0 ? undefined : known.effort;
        }
      }
    }
    await this.ctx.get('loader')?.await();
    const selection = { provider: resolvedProvider, model: resolvedModel, reasoningEffort: dispatchEffort };
    const presets = this.ctx.get('agentPresets');
    const cfg = this.getConfig?.() ?? {};
    const wanted = preset ?? (tier === 'flash' ? cfg.preset_flash : cfg.preset_pro);
    const presetId = presets === undefined
      ? undefined
      : (await presets.resolve(!wanted || wanted === 'default' ? undefined : wanted)).id;

    // Only the winning request reaches this point. Retried workflows and
    // escalations pass an existing worktree, which remains theirs to keep.
    const createCheckout = isolation === 'worktree' && !worktree;
    if (createCheckout) {
      try { worktree = await createWorktree({ cwd }); }
      catch (err) { throw Object.assign(err, { rejected_by: 'isolation' }); }
      cwd = worktreeCwd(worktree);
    }
    const cwdPath = canonicalCwd(cwd);
    const id = `hub-${this.nextId++}-${process.pid.toString(36)}-${Date.now().toString(36)}`;
    const sessionId = `session-${randomUUID()}`;
    const timeoutSec = Number(timeout_seconds) > 0
      ? Number(timeout_seconds)
      : (Number(this.getConfig?.().default_timeout_seconds) || 1800);
    const job = {
      title: taskTitle(task), manageLock, sharedReader: allowConcurrentCwd,
      id, sessionId, tier, model: resolvedModel, provider: resolvedProvider, effort: dispatchEffort, task, source, cwd: cwdPath, mode: 'hub',
      status: 'running', turn: 0, step: 0, currentTool: null, toolCalls: 0,
      tokens: { input: 0, output: 0, reasoning: 0 },
      ...jobTiming(timeoutSec), endedAt: null,
      result: null, error: null, stopReason: null, handle: null, waiters: [],
      lastText: '', texts: [], events: [], eventSeq: 0, disposing: false,
      continued_from: null, messages: { delivered: 0, pending: 0, refused: 0 }, messageLog: [],
      ...(role === 'reviewer' ? { role } : {}),
      ...(worktree && typeof worktree === 'object' ? { worktree } : {}),
      ...(normalizedBudget === undefined ? {} : { budget: normalizedBudget }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(lease_seconds === undefined ? {} : { lease: { seconds: lease_seconds, expiresAt: Date.now() + lease_seconds * 1000 } }),
    };
    try {
      this.register(job, queueIfBusy ?? (manageLock && cfg.queue_if_busy === true), onRegistered);
    } catch (err) {
      job.releaseLock?.();
      if (createCheckout) discardWorktree(worktree);
      throw err;
    }

    const onEvent = (session, event) => this.trackEvent(sessionId, event);

    const run = async () => {
      if (job.queued) {
        await new Promise((resolve) => { job.wake = resolve; });
        if (job.status !== 'running') return;
      }
      const registry = this.ctx.get('workspaceRegistry');
      const mode = projectSetting('project_mode', cfg.project_mode ?? GLOBAL_CONFIG_DEFAULTS.project_mode);
      job.singleProject = !!registry && mode === 'single';
      let projectPath = cwdPath;
      let projectName;
      if (job.singleProject) {
        projectPath = projectSetting('project_path', cfg.project_path ?? '') || join(CONFIG_DIR, 'projects', 'codex-tasks');
        projectName = projectSetting('project_name', cfg.project_name ?? '');
        await mkdir(projectPath, { recursive: true });
        if (job.status !== 'running') return;
      }
      const handle = await this.ctx.agents.create({
        sessionId,
        meta: { cwd: projectPath, ...(presetId === undefined ? {} : { agentPreset: presetId }) },
        agentOptions: {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        },
        setup: async (agentCtx, agent) => {
          if (job.singleProject) await setTaskDirectory(agentCtx, agent, cwdPath);
          installModelSelection(agentCtx, { current: selection, assembled: undefined });
          recordModelSelection(agent, selection);
          if (presets !== undefined) await presets.mount(agentCtx, presetId);
          if (role === 'reviewer') this.applyReviewerPolicy(agentCtx, agent);
          // Nobody attends a worker session, so a question would wait forever
          // (#13). Claim this agent's requests ahead of the Web answerer.
          installWorkerQuestionHandoff(agentCtx, job, target => this.workspaceChanged(target), () => this.sessionJobs.get(sessionId) ?? job);
          agentCtx.on('session/event', onEvent);
          this.attachMessageTracking(agentCtx, job);
          agentCtx.on('agent/error', (payload) => {
            const target = this.sessionJobs.get(sessionId) ?? job;
            const err = payload?.error;
            if (target.status !== 'needs_input') target.error = err?.message ?? String(err);
          });
        },
      });
      job.handle = handle;
      if (job.status !== 'running') {
        try { await handle.dispose(); } catch {}
        job.disposing = false;
        return;
      }
      // Nobody attends a worker session, so an interactive approval would sit
      // until the job timeout (or forever before the watchdog existed).
      // 'never' makes the tool call fail closed immediately with a clear
      // message the model can react to.
      try {
        const approval = this.ctx.get?.('approval') ?? this.ctx.approval;
        approval?.setPolicy?.(handle.agent, 'never');
      } catch { /* older hosts: leave the default policy */ }
      if (job.status === 'needs_input') { await handle.dispose(); job.handle = null; return; }
      try { this.ctx.get('sessionTitle')?.rename(handle.agent.session, job.title); }
      catch (err) { this.ctx.logger?.warn?.(`dsh-adapter: session title: ${err.message}`); }
      if (registry) {
        job.project = { status: 'pending', title: projectName || basename(projectPath), path: projectPath };
        await this.attachProject(job);
      }
      await handle.agent.whenIdle();
      if (job.status !== 'running') return;
      handle.agent.followup(userMessage(task));
      await handle.agent.whenIdle();
      // An interrupt is a redirection, not a settlement: the active turn was
      // aborted and a correction was queued. Wait for the corrected work
      // instead of filing the abort as this job's final outcome.
      //
      // The counter, not a boolean, decides when to stop waiting. A boolean
      // cleared in message()'s finally could be cleared before this loop ever
      // observed it (message() runs concurrently with the awaits below), so the
      // corrected turn was never awaited and the job was filed as done. Every
      // interrupt increments the counter and every observation consumes one;
      // the loop keeps waiting until no unobserved interrupt remains.
      await this.awaitRedirects(job, handle);
      await this.finishTurn(job, handle.agent.session);
      // Keep the agent warm for dsh_worker_continue; scheduleIdleRelease()
      // disposes it after the configured idle window.
    };

    job.promise = run()
      .catch(async (err) => {
        if (job.status === 'running') job.status = 'failed';
        job.failureKind = job.failureKind ?? 'agent_error';
        job.error = job.error ?? (err?.message ?? String(err));
        // A throw after agents.create (e.g. sessions.flush) must still
        // unregister the agent; the normal path disposes explicitly, but the
        // catch path used to only null the reference.
        const handle = job.handle;
        job.handle = null;
        if (handle) { try { await handle.dispose(); } catch {} }
      })
      .finally(() => {
        job.endedAt = new Date().toISOString();
        job.currentTool = null;
        delete job.lease;
        this.scheduleIdleRelease(job);
        this.workspaceChanged(job);
        for (const w of job.waiters.splice(0)) w();
      });

    this.workspaceChanged(job);
    this.startWatchdog();
    return job;
  }

  async observeRecoveries() {
    this.recoveries = await observeRecoveries(this);
  }

  async finishTurn(job, session) {
    if (job.status !== 'running' || this.closed) return;
    // The host closes and persists a disposed session itself. For an open
    // session, wait for persistence before exposing a successful result.
    await this.ctx.sessions.flush(session);
    if (job.status !== 'running' || this.closed) return;
    job.result = job.lastText ?? '';
    job.status = job.stopReason === 'completed' ? 'done' : 'failed';
    if (job.status === 'failed') {
      job.failureKind ??= job.stopReason === 'aborted' ? 'cancelled' : 'turn_failed';
      job.error ||= `turn ended: ${job.stopReason ?? 'unknown'}`;
    }
  }

  /** Fold a session event into whichever job currently owns that session. */
  trackEvent(sessionId, event) {
    const job = this.sessionJobs.get(sessionId);
    if (!job || job.status !== 'running') return;
    const entry = eventRecord(event, ++job.eventSeq);
    job.lastEventAt = entry.at;
    job.events.push(entry);
    if (job.events.length > 200) job.events.splice(0, job.events.length - 200);
    switch (event.type) {
      case 'turn/start':
        job.turn = event.data.turn;
        job.turnSeq = event.seq;
        break;
      case 'step/start':
        job.turn = event.data?.turn ?? job.turn;
        job.step = event.data?.step ?? job.step;
        break;
      case 'tool/call': job.currentTool = event.data?.name ?? null; job.toolCalls += 1; break;
      case 'tool/result': job.currentTool = null; break;
      case 'assistant/message': {
        const u = event.data?.usage;
        if (u) {
          job.tokens.input += u.inputTokens ?? 0;
          job.tokens.output += u.outputTokens ?? 0;
          job.tokens.reasoning += u.reasoningTokens ?? 0;
        }
        const text = (event.data?.message?.content ?? [])
          .filter((c) => c?.type === 'text').map((c) => c.text).join('');
        if (text) { job.lastText = text; job.texts.push(text); if (job.texts.length > 20) job.texts.shift(); }
        break;
      }
      case 'turn/end':
        job.stopReason = event.data?.reason?.kind ?? null;
        job.reasonDetail = event.data?.reason;
        if (!job.native && wasDisposed(event)) markInterrupted(this, job, event);
        break;
      case 'workspace/changes': {
        // DSH emits the event synchronously inside append(), then indexes
        // the summary under the returned sequence. Keep the original job.
        const seq = Number.isFinite(event.seq) ? event.seq : job.eventSeq;
        queueMicrotask(() => {
          try {
            const summary = this.ctx.get?.('workspaceChanges')?.summary?.(sessionId, seq);
            if (summary) { job.changedFiles = summary; job.changesSeq = seq; }
          } catch { /* optional host service */ }
        });
        break;
      }
      case 'user/message': {
        // The strongest delivery evidence: the message became model-visible.
        // Guarded to ledger entries so the initial task and host-injected
        // context are not misreported as orchestrator deliveries.
        if (event.data?.id && (job.messageLog ?? []).some((m) => m.id === event.data.id)) {
          this.noteMessage(job, event.data, 'delivered');
        }
        break;
      }
    }
    if (!job.native) this.enforceBudget(job);
    if (job.status === 'running') this.publishProgress();
  }

  /** Keep one settled job's live agent for a warm continue, then release it. */
  scheduleIdleRelease(job) {
    // Cancellation owns the handle until the native driver has gone idle or
    // disposal finishes. The run promise can settle before either happens.
    if (job._cancelling || job.disposing) return;
    if (!job.handle) { job.workspaceHeld = false; return; }
    if (job._idleTimer) return;
    const raw = Number(this.getConfig?.().idle_release_seconds);
    const seconds = Number.isFinite(raw) ? Math.max(0, Math.min(3600, raw)) : 300;
    if (seconds === 0) { this.releaseIdle(job); return; }
    job._idleTimer = setTimeout(() => this.releaseIdle(job), seconds * 1000);
    job._idleTimer.unref?.();
  }

  releaseIdle(job) {
    if (job._idleTimer) { clearTimeout(job._idleTimer); job._idleTimer = undefined; }
    const handle = job.handle;
    const held = job.workspaceHeld;
    job.handle = null;
    // Releasing the handle ends any warm-session claim on the workspace.
    job.workspaceHeld = false;
    if (handle) { try { Promise.resolve(handle.dispose()).catch(() => {}); } catch {} }
    if (held) this.workspaceChanged(job);
  }

  /**
   * Send text to a running worker.
   *
   * Two delivery modes, both native DSH agent APIs:
   *   - 'steer' (default): agent.steer() queues the text for the nearest STEP
   *     boundary. The model sees it without losing the work it already did.
   *   - 'interrupt': agent.cancel({kind:'user'}, {keepInbox:true}) aborts the
   *     active turn now, then agent.steer() queues the text so the driver
   *     picks it up on the next step. Use it when the worker is going the
   *     wrong way and waiting for a step boundary wastes minutes.
   *
   * The old implementation only had steer, so a caller that needed to stop a
   * wrong-direction run had no way to reach it: dsh_worker_cancel disposed the
   * runtime outright, which killed the session and made dsh_worker_continue
   * impossible. Interrupt keeps the session alive for a follow-up.
   */
  async message(id, text, { mode = 'steer', client_message_id: clientMessageId, position = 'back' } = {}) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    if (job.status !== 'running') throw new Error(`worker is ${job.status}; use dsh_worker_continue for completed work`);
    if (!['steer', 'interrupt', 'queue', 'inject'].includes(mode)) throw new Error('mode must be steer | interrupt | queue | inject');
    if (position !== 'back' && position !== 'front') throw new Error('position must be front | back');
    if (mode === 'interrupt' && position === 'front') throw new Error('position="front" is not supported with mode="interrupt"');
    const agent = job.handle?.agent;
    if (!agent) throw new Error('this worker does not support live messages');
    if ((mode === 'steer' || mode === 'interrupt') && typeof agent.steer !== 'function') throw new Error('this worker does not support live messages');
    if (clientMessageId !== undefined) {
      if (typeof clientMessageId !== 'string' || clientMessageId.trim() === '' || clientMessageId.length > 200) throw new Error('client_message_id must be a non-empty string up to 200 chars');
      const pending = job.pendingInterrupts?.get(clientMessageId);
      if (pending) {
        const { outcome, error } = await pending;
        if (error) throw error;
        if (!outcome.accepted) return { ...outcome, duplicate: true };
      }
      if (pending || job.messageLog?.some((m) => m.id === clientMessageId)) {
        return { accepted: true, job_id: id, message_id: clientMessageId, delivery: 'duplicate', duplicate: true };
      }
    }
    const message = Object.freeze({ ...userMessage(String(text)), ...(clientMessageId === undefined ? {} : { id: clientMessageId }), source: { kind: 'dsh-adapter-orchestrator' } });
    const inbox = agent.inbox;
    const atFront = position === 'front';
    // Never extend a borrowed turn across an earlier desktop prompt. Its
    // reply and permissions belong to the desktop, not to this worker.
    if (!atFront && (mode === 'queue' || mode === 'interrupt') && job.handle.desktopPending?.()) {
      return { accepted: false, job_id: id, message_id: message.id, delivery: 'desktop-pending',
        note: 'A desktop message is already queued. Continue after the desktop finishes.' };
    }
    // prepend() writes the queue directly and does not wake an idle driver, so
    // a waking mode (steer/queue) at the front wakes explicitly when needed.
    const wakeIfIdle = () => {
      try { if (agent.status === 'idle' && typeof agent.wakeDriver === 'function') agent.wakeDriver(false); } catch { /* best effort */ }
    };
    if (mode === 'queue') {
      // Queue a separate next-turn message: unlike steer it does not join the
      // current step, and unlike interrupt it does not cancel active work.
      // Record BEFORE the call: agent.followup() emits agent/inbox/inserted
      // synchronously, and the tracking handler only accepts messages already
      // in the ledger.
      this.noteMessage(job, message, 'queued', mode);
      if (atFront) {
        if (typeof inbox?.prepend !== 'function') { this.noteMessage(job, message, 'discarded'); this.publish(); throw new Error('this host has no inbox.prepend; position="front" is unavailable'); }
        inbox.prepend('next-turn', message);
        wakeIfIdle();
      } else if (typeof agent.followup === 'function') agent.followup(message);
      else if (typeof agent.send === 'function') agent.send(message, 'next-turn', true);
      else { this.noteMessage(job, message, 'discarded'); this.publish(); throw new Error('this host has no agent.followup/agent.send; queue mode is unavailable'); }
      job.queuedTurns = (job.queuedTurns ?? 0) + 1;
      this.publish();
      return { accepted: true, job_id: id, message_id: message.id, delivery: 'queued', ...(atFront ? { position: 'front' } : {}) };
    }
    if (mode === 'inject') {
      // Non-waking insert for the next step boundary: hand context to a
      // running worker without starting a new turn if it is idle.
      this.noteMessage(job, message, 'queued', mode);
      try {
        if (atFront) {
          if (typeof inbox?.prepend !== 'function') throw new Error('this host has no inbox.prepend; position="front" is unavailable');
          inbox.prepend('next-step', message);
        } else if (typeof agent.inject === 'function') agent.inject(message);
        else if (typeof agent.send === 'function') agent.send(message, 'next-step', false);
        else throw new Error('this host has no agent.inject/agent.send; inject mode is unavailable');
      } catch (err) { this.noteMessage(job, message, 'discarded'); this.publish(); throw err; }
      this.publish();
      return { accepted: true, job_id: id, message_id: message.id, delivery: 'injected', ...(atFront ? { position: 'front' } : {}) };
    }
    const delivery = mode === 'interrupt' ? 'interrupted' : 'steered';
    if (mode === 'interrupt') {
      // Cancel FIRST, steer AFTER — the order the host's Agent contract
      // guarantees. Two documented rules decide it:
      //   - cancel() "clear[s] queued and steering work" unless keepInbox, and
      //     steer() warns that "cancellation ... may discard pending steering";
      //   - waking input submitted AFTER an active cancellation "is queued for
      //     the next turn and runs when the aborted activity converges to idle".
      // The earlier steer-then-cancel version put the correction in the inbox
      // inside the exact window the first rule lets the host clear, so an
      // interrupt could report success while dropping the correction.
      job.interruptSeq = (job.interruptSeq ?? 0) + 1;
      // Registered BEFORE cancel(): run()'s awaitRedirects must not conclude
      // while this interrupt is still converging (see awaitRedirects). The
      // release lives in finally so an unexpected throw (for example from
      // noteMessage) cannot leave the run loop awaiting a barrier that never
      // resolves.
      let releaseBarrier;
      const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
      job.redirectBarriers ??= [];
      job.redirectBarriers.push(barrier);
      // Reserve the id before cancel() or whenIdle(). Concurrent retries
      // share the outcome even before the message reaches the inbox ledger.
      if (clientMessageId !== undefined) (job.pendingInterrupts ??= new Map()).set(clientMessageId, barrier);
      let outcome, error;
      try {
        if (typeof agent.cancel === 'function') {
          try { agent.cancel({ kind: 'user' }, { keepInbox: true }); } catch { /* older host: steer only */ }
        }
        // Converge before steering: a wake submitted mid-cancellation is queued,
        // while steering an idle driver starts the corrected turn cleanly.
        try {
          let timer;
          const timeout = new Promise((r) => { timer = setTimeout(r, 10_000); timer.unref?.(); });
          await Promise.race([agent.whenIdle(), timeout]).finally(() => clearTimeout(timer));
        } catch { /* ignore */ }
        if (job.status !== 'running') {
          this.noteMessage(job, message, 'discarded', mode);
          this.publish();
          outcome = {
            accepted: false, job_id: id, message_id: message.id, delivery: 'interrupted-settled',
            note: 'The job stopped before the correction was delivered. To apply it, resend the correction explicitly in dsh_worker_continue.',
          };
        } else {
          this.noteMessage(job, message, 'queued', mode);
          agent.steer(message);
          this.publish();
          outcome = { accepted: true, job_id: id, message_id: message.id, delivery };
        }
      } catch (err) {
        error = err;
        this.noteMessage(job, message, 'discarded', mode);
        this.publish();
        throw err;
      } finally {
        job.pendingInterrupts?.delete(clientMessageId);
        releaseBarrier({ outcome, error });
      }
      return outcome;
    }
    this.noteMessage(job, message, 'queued', mode);
    if (atFront) {
      if (typeof inbox?.prepend !== 'function') { this.noteMessage(job, message, 'discarded'); this.publish(); throw new Error('this host has no inbox.prepend; position="front" is unavailable'); }
      try { inbox.prepend('next-step', message); wakeIfIdle(); }
      catch (err) { this.noteMessage(job, message, 'discarded'); this.publish(); throw err; }
    } else {
      try { agent.steer(message); }
      catch (err) { this.noteMessage(job, message, 'discarded'); this.publish(); throw err; }
    }
    this.publish();
    return { accepted: true, job_id: id, message_id: message.id, delivery, ...(atFront ? { position: 'front' } : {}) };
  }

  /**
   * Inspect a running worker's pending inbox: messages queued for the next
   * step (steer) or next turn (queue). These are the messages the model has
   * not seen yet, so a caller can review, edit or withdraw them.
   */
  inbox(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    const inbox = workerInbox(job);
    const view = (list) => (Array.isArray(list) ? list : []).map((m) => ({
      id: m?.id ?? null,
      text: (Array.isArray(m?.content) ? m.content : []).filter((c) => c?.type === 'text').map((c) => c.text).join(''),
      status: (job.messageLog ?? []).find((x) => x.id === m?.id)?.status ?? null,
    }));
    return {
      job_id: id,
      status: job.status,
      available: !!inbox,
      next_step: inbox ? view(inbox.nextStep) : [],
      next_turn: inbox ? view(inbox.nextTurn) : [],
      message_log: (job.messageLog ?? []).slice(-20),
    };
  }

  /**
   * Withdraw one pending message from a running worker's inbox by id. Only
   * messages not yet claimed by a step can be removed; a claimed or delivered
   * message is reported as not pending.
   */
  withdraw(id, messageId) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    const inbox = workerInbox(job);
    if (!inbox || typeof inbox.remove !== 'function') throw new Error('this host has no inbox.remove; withdraw is unavailable');
    const removed = inbox.remove(messageId);
    if (removed) {
      this.noteMessage(job, { id: messageId }, 'withdrawn');
      this.publish();
    }
    return { job_id: id, message_id: messageId, removed: !!removed };
  }

  /** Replace the text of one pending inbox message in place. */
  editInbox(id, messageId, text) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    const inbox = workerInbox(job);
    if (!inbox || typeof inbox.replace !== 'function') throw new Error('this host has no inbox.replace; edit is unavailable');
    const pending = [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])].find((m) => m?.id === messageId);
    if (!pending) return { job_id: id, message_id: messageId, replaced: false, note: 'message is not pending (already claimed or delivered)' };
    const next = Object.freeze({ ...pending, content: [{ type: 'text', text: String(text) }] });
    const replaced = inbox.replace(messageId, next);
    if (replaced) {
      const entry = job.messageLog?.find(m => m.id === messageId);
      if (entry) entry.summary = taskTitle(String(text));
      this.publish();
    }
    return { job_id: id, message_id: messageId, replaced: !!replaced };
  }

  /**
   * Clear every pending inbox message of a running worker in one call: native
   * inbox.clear() when the host has it, otherwise remove() each pending id.
   * Cleared messages are recorded as withdrawn in the ledger.
   */
  clearInbox(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    const inbox = workerInbox(job);
    if (!inbox) throw new Error('this host has no agent.inbox; clear is unavailable');
    const ids = [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])]
      .map((m) => m?.id).filter((x) => typeof x === 'string');
    let cleared = 0;
    if (typeof inbox.clear === 'function') {
      inbox.clear();
      cleared = ids.length;
    } else if (typeof inbox.remove === 'function') {
      for (const messageId of ids) if (inbox.remove(messageId)) cleared += 1;
    } else {
      throw new Error('this host has no inbox.clear or inbox.remove; clear is unavailable');
    }
    for (const messageId of ids) this.noteMessage(job, { id: messageId }, 'withdrawn');
    if (cleared > 0) this.publish();
    return { job_id: id, cleared, message_ids: ids };
  }


  /** The grouping choice a historical job ran under, when the record predates the field. */
  defaultSingleProject() {
    const registry = this.ctx.get?.('workspaceRegistry');
    const cfg = this.getConfig?.() ?? {};
    const mode = projectSetting('project_mode', cfg.project_mode ?? GLOBAL_CONFIG_DEFAULTS.project_mode);
    return !!registry && mode === 'single';
  }

  /**
   * Rebuild continuation inputs for a job this process no longer holds in
   * memory. Terminal jobs are persisted to history.jsonl, so after a hub
   * restart (or once pruneSettled drops an old row) the id is still known and
   * its DSH session can be resumed cold. The record is only metadata: the
   * conversation lives in DSH's session store, and a missing session fails
   * with a clear error instead of masquerading as an unknown job.
   */
  historicalJob(record) {
    if (!record.cwd) throw new Error(`cannot continue ${record.id}: the history record has no workspace directory`);
    if (!record.sessionId) throw new Error(`cannot continue ${record.id}: the history record has no session id`);
    return {
      id: record.id,
      sessionId: record.sessionId,
      tier: record.tier ?? undefined,
      provider: record.provider ?? undefined,
      model: record.model ?? undefined,
      effort: record.effort ?? undefined,
      source: record.source ?? undefined,
      cwd: record.cwd,
      task: record.task ?? '',
      title: record.title,
      project: record.project,
      status: record.status ?? 'done',
      singleProject: record.singleProject === undefined ? this.defaultSingleProject() : record.singleProject === true,
      ...(record.role === undefined ? {} : { role: record.role }),
      ...(record.worktree === undefined ? {} : { worktree: record.worktree }),
      ...(record.budget === undefined ? {} : { budget: record.budget }),
      continueOpen: false,
      handle: null,
      workspaceHeld: false,
    };
  }

  /** Continue a settled hub job in the same worker session. */
  async continueJob(id, text, { timeout_seconds, manage_lock, idempotency_key, role } = {}) {
    if (role !== undefined) workerRole(role);
    const existing = this.priorDispatch(idempotency_key, id, role);
    if (existing) return existing;
    let previous = this.jobs.get(id);
    if (!previous) {
      const record = readHistoryRecord(id);
      if (!record) throw new Error(`no such job: ${id}`);
      previous = this.historicalJob(record);
    }
    if (previous.native) throw new Error('DSH native recovery is running. Poll this job instead of resubmitting.');
    if (previous.status === 'running') throw new Error('worker is running: use dsh_worker_message to steer it');
    if (previous._cancelling || previous.disposing) throw new Error('worker is still stopping; wait for cancellation to finish');
    if (previous.continueOpen === true) throw new Error('worker is already being continued');
    if (typeof text !== 'string' || text.trim() === '') throw new Error('text must be non-empty');
    previous.continueOpen = true;
    try {
      return await this.startContinuation(previous, text, timeout_seconds, manage_lock, idempotency_key, role);
    } catch (err) {
      previous.continueOpen = false;
      throw err;
    }
  }

  async startContinuation(previous, text, timeoutSeconds, manageLock = previous.manageLock, idempotencyKey, requestedRole) {
    // An older job id can point to a session kept warm by a later turn.
    const owner = this.sessionJobs.get(previous.sessionId) ?? previous;
    if (owner.status === 'running' || owner._cancelling || owner.disposing) {
      throw new Error(`session ${previous.sessionId} is already running as job ${owner.id}`);
    }
    let desktop = owner.handle ? undefined : desktopAgentFor(this.ctx, previous);
    const role = requestedRole ?? previous.role ?? 'developer';
    const needsWrite = requestedRole === 'developer' || (role === 'developer' && owner.role === 'reviewer');
    const active = desktop ?? owner.handle?.agent;
    if (needsWrite && active) requireWritableSession(active);
    const newId = `hub-${this.nextId++}-${process.pid.toString(36)}-${Date.now().toString(36)}`;
    const timeout = Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : (Number(previous.timeoutSeconds) > 0 ? Number(previous.timeoutSeconds) : 1800);
    const job = {
      title: taskTitle(text), project: previous.project, manageLock: needsWrite || manageLock, idempotencyKey,
      id: newId, sessionId: previous.sessionId, tier: previous.tier, model: previous.model, provider: previous.provider,
      effort: previous.effort, task: text, source: previous.source, cwd: previous.cwd, mode: 'hub',
      status: 'running', turn: 0, step: 0, currentTool: null, toolCalls: 0,
      tokens: { input: 0, output: 0, reasoning: 0 }, ...jobTiming(timeout), endedAt: null,
      result: null, error: null, stopReason: null, handle: null, waiters: [], lastText: '',
      events: [], eventSeq: 0, disposing: false, continued_from: previous.id,
      singleProject: previous.singleProject,
      messages: { delivered: 0, pending: 0, refused: 0 }, messageLog: [], texts: [],
      role,
      ...(previous.worktree === undefined ? {} : { worktree: previous.worktree }),
      ...(previous.budget === undefined ? {} : { budget: previous.budget }),
    };
    this.register(job);
    // The continuation writes the same workspace as the job it continues, so it
    // must take over the claim. No timer remains to clear the old job's
    // flag after we move a warm handle to its successor.
    job.workspaceHeld = true;
    owner.workspaceHeld = false;
    if (job.releaseLock) owner.releaseLock = undefined; // the new claim replaced this handle
    const oldHandle = owner.handle;
    if (owner._idleTimer) { clearTimeout(owner._idleTimer); owner._idleTimer = undefined; }
    owner.handle = null;
    const run = async () => {
      let handle = oldHandle;
      if (!handle && !desktop) {
        if (typeof this.ctx.agents?.resume !== 'function') throw new Error('cold continuation is not supported by this host');
        try {
          handle = await this.ctx.agents.resume({
            resumeSessionId: previous.sessionId,
            agentOptions: { provider: previous.provider, model: previous.model, ...(previous.effort === undefined ? {} : { reasoningEffort: previous.effort }) },
            setup: async (agentCtx, agent) => {
              installModelSelection(agentCtx, { current: { provider: previous.provider, model: previous.model, reasoningEffort: previous.effort }, assembled: undefined });
              recordModelSelection(agent, { provider: previous.provider, model: previous.model, ...(previous.effort === undefined ? {} : { reasoningEffort: previous.effort }) });
              // agents.resume restores the transcript. The caller mounts the
              // session's tool preset, just as the DSH session controller does.
              const presets = this.ctx.get('agentPresets');
              if (presets) {
                const saved = presets.presetForSession?.(agent.session) ?? agent.session.header?.agentPreset;
                await presets.mount(agentCtx, (await presets.resolve(saved)).id);
              }
              installWorkerQuestionHandoff(agentCtx, job, target => this.workspaceChanged(target), () => this.sessionJobs.get(previous.sessionId) ?? job);
              this.attachMessageTracking(agentCtx, job);
              agentCtx.on('session/event', (_session, event) => this.trackEvent(previous.sessionId, event));
              agentCtx.on('agent/error', (payload) => {
                const target = this.sessionJobs.get(previous.sessionId) ?? job;
                const err = payload?.error;
                if (target.status !== 'needs_input') target.error = err?.message ?? String(err);
              });
            },
          });
        } catch (err) {
          if (isMissingSessionError(err)) {
            throw new Error(`cannot resume the original DSH session ${previous.sessionId} for job ${previous.id}: that session was not found on this machine (the history record alone cannot restore the conversation)`);
          }
          // DSH may have opened this session during the asynchronous resume.
          if (err.name !== 'SessionAlreadyOwnedError') throw err;
          desktop = desktopAgentFor(this.ctx, previous);
          if (!desktop) throw new Error(`DSH session ${previous.sessionId} is held outside this Hub. Release it in its owner before continuing. No message sent.`);
          if (needsWrite) requireWritableSession(desktop);
        }
      }
      if (desktop) {
        if (job.status !== 'running') return;
        await this.runDesktopTurn(job, desktop);
      } else {
        // Restore the checkout before message() can queue another turn.
        try {
          if (needsWrite && !oldHandle) requireWritableSession(handle.agent);
          if (job.singleProject && job.status === 'running') await setTaskDirectory(handle.agent.ctx, handle.agent, job.cwd);
        } catch (err) {
          try { await handle.dispose(); } catch {}
          throw err;
        }
        if (job.status !== 'running') { await handle.dispose().catch(() => {}); return; }
        job.handle = handle;
        const off = [];
        try {
          restrictContinuation(handle.agent, job, off);
          if (!needsWrite) {
            const approval = this.ctx.get?.('approval') ?? this.ctx.approval;
            approval?.setPolicy?.(handle.agent, 'never');
          }
          await handle.agent.whenIdle();
          if (job.status !== 'running') return;
          handle.agent.followup(userMessage(text));
          await handle.agent.whenIdle();
          await this.awaitRedirects(job, handle);
        } finally {
          for (const remove of off.reverse()) remove();
        }
      }
      await this.finishTurn(job, (desktop ?? handle.agent).session);
    };
    job.promise = run().catch((err) => {
      if (job.status === 'running') job.status = 'failed';
      job.failureKind = job.failureKind ?? 'agent_error';
      job.error = job.error ?? (err?.message ?? String(err));
    }).finally(() => {
      job.endedAt = new Date().toISOString();
      job.currentTool = null;
      delete job.lease;
      previous.continueOpen = false;
      // Retire only this question from the inbox. Its original outcome stays in history.
      if (previous.status === 'needs_input' && job.status === 'done') previous.continued_by = job.id;
      if (job.manageLock && job.status !== 'cancelled' && !job.disposing) job.workspaceHeld = false;
      this.scheduleIdleRelease(job);
      this.workspaceChanged(job);
      for (const w of job.waiters.splice(0)) w();
    });
    this.publish();
    this.startWatchdog();
    return job;
  }

  /** Borrow one turn. The desktop retains its writer, model and approval settings. */
  async runDesktopTurn(job, agent) {
    const { ctx, session } = agent;
    const message = userMessage(job.task);
    const selection = agent.model?.current?.();
    if (selection) {
      job.provider = selection.provider;
      job.model = selection.model;
      job.effort = selection.reasoningEffort;
    }
    const off = [];
    let delivered = false, ended = false, finish;
    const turnEnd = new Promise(resolve => { finish = resolve; });
    const handle = {
      agent, borrowed: true,
      detach() { ended = true; finish(); },
      waitForTurn: () => Promise.race([turnEnd, agent.whenIdle()]),
      desktopPending: () => agent.inbox.nextTurn.some(m => m.id !== message.id && !sentByAdapter(m)),
      // Cancellation, expiry and a question may stop our turn, never the desktop.
      async dispose() {
        if (ended) return;
        for (const pending of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
          if (sentByAdapter(pending) || pending.id === message.id) agent.inbox.remove(pending.id);
        }
        agent.cancel({ kind: 'user' }, { keepInbox: true });
        await handle.waitForTurn();
      },
    };
    try {
      restrictContinuation(agent, job, off);
      off.push(...this.attachMessageTracking(ctx, job));
      off.push(installWorkerQuestionHandoff(ctx, job, target => this.workspaceChanged(target)));
      off.push(ctx.on('agent/error', ({ error }) => {
        if (!ended && job.status === 'running') job.error = error?.message ?? String(error);
      }));
      off.push(ctx.on('session/event', (source, event) => {
        if (source !== session || ended) return;
        if (event.type === 'user/message' && event.data.id === message.id) delivered = true;
        this.trackEvent(job.sessionId, event);
        if (event.type !== 'turn/end') return;
        // whenIdle() also waits for unrelated desktop prompts queued behind us.
        if (job.redirectBarriers?.length || agent.inbox.nextTurn.some(sentByAdapter)) return;
        ended = true;
        finish();
      }));
      job.handle = handle;
      agent.followup(message);
      await handle.waitForTurn();
      // Once the last adapter turn ends, a past queue count (including a
      // withdrawn prompt) must not delay cleanup until the desktop is idle.
      if (!ended) await this.awaitRedirects(job, handle);
      if (job.status === 'running' && job.stopReason === 'completed' && !delivered) {
        throw new Error('DSH did not confirm delivery of the continuation to the open session');
      }
    } finally {
      job.handle = null;
      for (const remove of off.reverse()) remove();
    }
  }

  /** One interval for every job in this process; cheap and unref'd. */
  startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => this.sweepStalled(), 30_000);
    this.watchdog.unref?.();
  }

  sweepStalled() {
    const stall = Number(this.getConfig?.().stall_timeout_seconds) > 0
      ? Number(this.getConfig().stall_timeout_seconds)
      : DEFAULT_STALL_SECONDS;
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.native) continue;
      // A job already marked terminal but still disposing is the retry case:
      // its first dispose() rejected, so the sweep must try again. Without
      // this branch the retry inside disposeJob() could never run (the loop
      // used to skip every non-running job), and the cwd lock stayed held for
      // the lifetime of the process.
      if (job.status !== 'running' && job.disposing === true && job.handle) {
        this.disposeJob(job);
        continue;
      }
      const expiry = job.status === 'running' && job.lease && now > job.lease.expiresAt ? { kind: 'lease', reason: 'lease expired: dispatcher stopped polling' } : null;
      if (job.queued && !expiry) continue;
      const problem = expiry ?? budgetProblem(job, this.getConfig?.().cost_prices) ?? jobProblem(job, now, stall);
      if (!problem) continue;
      job.status = 'failed';
      job.failureKind = problem.kind ?? 'unknown';
      job.stopReason = problem.kind;
      job.error = problem.reason;
      job.endedAt = new Date().toISOString();
      // Keep the cwd lock until the runtime has actually stopped: a status
      // flip alone is not proof that the old session stopped writing.
      job.disposing = true;
      this.workspaceChanged(job);
      this.disposeJob(job);
      for (const w of job.waiters.splice(0)) w();
    }
    this.pruneSettled(now);
  }

  /**
   * Dispose a stopped job's runtime, retrying on later sweeps.
   *
   * A rejected dispose() used to leave disposing=true forever with no retry:
   * hubViewTerminal() then never called the job terminal, so the cwd lock was
   * never released and every later dispatch into that workspace was refused
   * for the rest of the process lifetime. Retry a few times (the runtime may
   * still be shutting down), then give up loudly: releasing the lock after a
   * bounded window is strictly better than wedging the workspace forever, and
   * the failure is recorded on the job so the board can show it.
   */
  disposeJob(job) {
    const handle = job.handle;
    const attempts = (job._disposeAttempts ?? 0) + 1;
    job._disposeAttempts = attempts;
    let disposal;
    try { disposal = Promise.resolve(handle?.dispose?.()); }
    catch (err) { disposal = Promise.reject(err); }
    disposal
      .then(() => {
        job.disposing = false;
        job._disposeAttempts = 0;
        job.handle = null;
        this.scheduleIdleRelease(job);
        this.workspaceChanged(job);
      })
      .catch((err) => {
        if (attempts < 3) {
          // Keep disposing=true (the runtime may still be alive) and let the
          // next watchdog sweep retry; the cwd lock stays held in the meantime.
          job._disposeError = err?.message ?? String(err);
          return;
        }
        // Bounded give-up: stop claiming the workspace. The handle is dropped
        // so the next sweep can prune the job; the error is kept for the board.
        job.disposing = false;
        job.handle = null;
        job._disposeError = err?.message ?? String(err);
        this.scheduleIdleRelease(job);
        this.workspaceChanged(job);
      });
  }

  /**
   * Drop settled jobs after a retention window and cap the terminal backlog.
   * The live board is a UI convenience; durable history is already written by
   * publish(), so losing a terminal job here only changes /jobs lookups.
   */
  pruneSettled(now = Date.now()) {
    const terminal = [...this.jobs.values()]
      .filter(job => job.status !== 'running' && !job.disposing && job.endedAt && !job.handle)
      .sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
    for (const [i, job] of terminal.entries()) {
      if (i >= terminal.length - MAX_SETTLED_JOBS && now - Date.parse(job.endedAt) <= SETTLED_JOB_TTL_MS) break;
      this.jobs.delete(job.id);
      if (job.idempotencyKey) this.idempotency.delete(job.idempotencyKey);
      this.recorded?.delete(job.id);
      this.hookFired?.delete(job.id);
      if (this.sessionJobs?.get(job.sessionId)?.id === job.id) this.sessionJobs.delete(job.sessionId);
    }
  }

  async wait(id, timeoutMs) {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job.status !== 'running') return job;
    if (job.lease) job.lease.expiresAt = Date.now() + job.lease.seconds * 1000;
    const leaseTimer = job.lease ? setInterval(() => {
      if (job.status === 'running' && job.lease) job.lease.expiresAt = Date.now() + job.lease.seconds * 1000;
    }, Math.max(1000, Math.min(30_000, Math.floor(job.lease.seconds * 1000 / 3)))) : null;
    let timer;
    let resolveWaiter;
    const waiter = new Promise((res) => { resolveWaiter = res; job.waiters.push(res); });
    try {
      await Promise.race([
        waiter,
        timeoutMs > 0
          ? new Promise((res) => { timer = setTimeout(res, timeoutMs); timer.unref?.(); })
          : Promise.resolve(),
      ]);
    } finally {
      // A long-poll that timed out must not leave its timer or its waiter
      // behind: one is an event-loop handle, the other grows the job's waiter
      // list for as long as the job runs (every poll added one before).
      if (timer) clearTimeout(timer);
      if (leaseTimer) clearInterval(leaseTimer);
      const at = job.waiters.indexOf(resolveWaiter);
      if (at !== -1) job.waiters.splice(at, 1);
    }
    return job;
  }

  /**
   * Compare one file from a job's latest workspace/changes summary.
   * Returns { available, diff } or { available:false, reason }.
   */
  async diff(id, index) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    if (job.changesSeq === undefined || job.changesSeq === null) return { available: false, reason: 'this job has no workspace change summary' };
    const wc = this.ctx.get?.('workspaceChanges');
    if (typeof wc?.diff !== 'function') return { available: false, reason: 'the host workspaceChanges service is not available' };
    const diff = await wc.diff(job.sessionId, job.changesSeq, index, new AbortController().signal);
    return diff === undefined ? { available: false, reason: 'the change summary is no longer available' } : { available: true, diff };
  }

  /**
   * Stop a running worker.
   *
   * Native-first: agent.cancel({kind:'user'}) aborts the active turn and lets
   * the driver converge to idle, which keeps the SESSION alive — the user can
   * then dsh_worker_continue it with a corrected instruction. The previous
   * implementation called handle.dispose() directly, which tore the runtime
   * down: the session was gone, the transcript was truncated mid-turn, and
   * "stop, then tell it what to do instead" was impossible (the exact
   * complaint this fixes).
   *
   * Disposal remains the bounded fallback for a host without agent.cancel or
   * a driver that refuses to converge: after the grace window we stop waiting
   * for politeness and release the runtime so the workspace lock cannot wedge.
   */
  async cancel(id, { keepSession = true } = {}) {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job._cancelling || job.disposing) return job;
    if (job.status !== 'running') { this.releaseIdle(job); return job; }
    if (job._idleTimer) { clearTimeout(job._idleTimer); job._idleTimer = undefined; }
    if (job.native) throw new Error('This job is running in DSH native recovery. Stop it in the original DSH session.');
    const agent = job.handle?.agent;
    // Mark the outcome now so a caller polling immediately sees "stopped";
    // the transcript and idle convergence continue in the background.
    job._cancelling = true;
    job.workspaceHeld = true;
    job.status = 'cancelled';
    job.stopReason = 'cancelled';
    job.failureKind = 'cancelled';
    job.error = 'cancelled by request';
    job.endedAt = new Date().toISOString();
    this.workspaceChanged(job);
    for (const w of job.waiters.splice(0)) w();

    if (keepSession && !job.handle?.borrowed && typeof agent?.cancel === 'function') {
      try { agent.cancel({ kind: 'user' }); } catch { /* fall through to dispose */ }
      // Give the driver a bounded window to reach quiescence. When it does,
      // the handle stays warm and continueJob() can resume the same session.
      let idle = false;
      let timer;
      try {
        idle = await Promise.race([
          Promise.resolve(agent.whenIdle()).then(() => true, () => false),
          new Promise((resolve) => { timer = setTimeout(() => resolve(false), 10_000); }),
        ]);
      } catch { idle = false; }
      finally { clearTimeout(timer); }
      if (idle) {
        // The run() finally already settled the record; keep the handle so a
        // continue reuses the same agent (no cold resume needed). The workspace
        // stays claimed until that handle is actually released: this warm
        // session can still be resumed by continueJob() and write again.
        try { if (!this.closed && job.handle) await this.ctx.sessions.flush(agent.session); } catch { /* best effort */ }
        job._cancelling = false;
        this.scheduleIdleRelease(job);
        this.workspaceChanged(job);
        return job;
      }
      // Not idle: the runtime is still writing. Fall through to disposal so a
      // stuck driver cannot hold the workspace forever.
    }

    job.disposing = true;
    job._cancelling = false;
    this.publish();
    const hadHandle = job.handle !== null && job.handle !== undefined;
    let disposed = !hadHandle;
    let timer;
    try {
      disposed = await Promise.race([
        Promise.resolve(job.handle?.dispose()).then(() => true, () => false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5000); }),
      ]);
    } catch {}
    finally { clearTimeout(timer); }
    // A timed-out/rejected dispose is NOT proof the runtime stopped: keep
    // disposing=true so hubViewTerminal() cannot release the cwd lock.
    if (disposed) {
      job.disposing = false;
      job.workspaceHeld = false;
      job.handle = null;
    }
    this.workspaceChanged(job);
    return job;
  }

  async dispose() {
    this.closed = true;
    this.recoveries?.dispose();
    clearTimeout(this.progressTimer);
    clearTimeout(this.queueTimer);
    for (const job of this.waiting) {
      job.status = 'cancelled';
      job.queued = false;
      job.wake();
    }
    this.waiting.clear();
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = undefined; }
    for (const job of this.jobs.values()) {
      if (job._idleTimer) { clearTimeout(job._idleTimer); job._idleTimer = undefined; }
      const handle = job.handle;
      if (job.status === 'running' && !job.native && job.turn && !job.stopReason) markInterrupted(this, job);
      job.handle = null;
      if (handle?.borrowed) handle.detach();
      else if (handle) { try { await handle.dispose(); } catch {} }
      job.releaseLock?.();
    }
    this.sessionJobs.clear();
    this.shard.dispose?.();
  }
}

// ---------- loopback route helpers (pattern from dsh-noema) ----------

export function isIpv4Loopback(a) { return /^127(\.\d{1,3}){3}$/.test(a); }
export function isLoopbackAddress(address) {
  if (!address) return false;
  const n = address.toLowerCase().split('%', 1)[0];
  if (n === '::1' || isIpv4Loopback(n)) return true;
  if (!n.startsWith('::ffff:')) return false;
  return isIpv4Loopback(n.slice(7));
}
/**
 * Host header without its port. IPv6 literals keep their brackets: splitting
 * "[::1]:59306" on every colon yields "[" and would reject every request the
 * browser makes to an IPv6 loopback origin.
 */
export function hostHeaderName(value) {
  const host = String(value ?? '').trim().toLowerCase();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    return close === -1 ? host : host.slice(0, close + 1);
  }
  const colon = host.indexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}
export function isLoopbackRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const host = hostHeaderName(req.headers?.host);
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || isIpv4Loopback(host);
}

// A browser request aimed at this loopback listener: it carries the DSH
// browser cookie, an Origin/Referer, or Fetch-Site metadata. `sec-fetch-mode`
// is deliberately not listed: Node's own fetch (the bundled MCP client) sends
// `sec-fetch-mode: cors`, while a browser also sends `sec-fetch-site`.
const BROWSER_MARKER_HEADERS = ['origin', 'referer', 'cookie', 'sec-fetch-site', 'sec-fetch-dest'];

function headerValue(headers, name) {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.get(name) ?? undefined;
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function hasBrowserMarkers(req) {
  const headers = req?.headers ?? {};
  return BROWSER_MARKER_HEADERS.some((name) => headerValue(headers, name) !== undefined);
}

/**
 * Route-level auth policy for DSH 0.3's WebServer (WebAuthenticationRule).
 *
 * A request carrying browser markers is authenticated by the HOST (auth:
 * 'required'): the host runs the full credential check with the real request
 * facts (signal/socket) and only then calls the handler, passing the Peer.
 * The bundled MCP child has no browser markers and stays 'anonymous'; its
 * handlers then require the installation token. Keeping the credential gate
 * in one place (the host) is what closed the bypass where any request with a
 * Cookie/Origin header was treated as an already-authenticated browser.
 */
export function routeAuth(request) {
  return hasBrowserMarkers({ headers: request?.headers }) ? 'required' : 'anonymous';
}

/**
 * DSH's `connection` service is the authority on browser trust. Its
 * `requestRejection()` applies the Host/Origin fence (defeating DNS rebinding
 * and cross-site calls) and requires an authenticated live Peer. These routes
 * used to check only `isLoopbackRequest`, which accepts a request from any Web
 * page open in the user's browser — a page can reach 127.0.0.1 even though it
 * cannot read the response, and state-changing POSTs would still run.
 *
 * The bundled MCP server is a local non-browser client: it has no browser
 * cookie, so `requestRejection()` returns 401 for it. A 401 on a plain
 * loopback request with no browser markers is therefore allowed through; the
 * MCP process can already do anything the signed-in user can do locally.
 * Anything carrying browser markers, or coming from a non-loopback peer, is
 * subject to the rejection unchanged.
 *
 * @returns undefined when the request may proceed, otherwise 401 or 403.
 */
let hubToken = '';
export function setHubToken(token) { hubToken = String(token ?? ''); }

export function requestRejectionFor(ctx, req) {
  let connection;
  try {
    connection = ctx?.get?.('connection') ?? ctx?.connection;
  } catch {
    connection = undefined;
  }
  // DSH 0.3 removed connection.requestRejection(). Before this handler runs,
  // the host WebServer evaluates the route's auth rule (routeAuth):
  //   - a request carrying browser markers resolves to auth:'required', so the
  //     host has already run the full credential check (with the real request
  //     facts) and passed a Peer;
  //   - a request without browser markers (the bundled MCP child) resolves to
  //     auth:'anonymous', which skips credentials but keeps the host's
  //     Host/Origin source check. It must therefore still prove itself with the
  //     installation token.
  // Re-running connection.admit() here was both redundant and wrong: the
  // handler only has a bare {headers, method, url} object, and treating mere
  // browser-marker headers as "already authenticated" let any client bypass the
  // token with a Cookie header. Credential enforcement belongs in routeAuth.
  if (connection !== undefined && typeof connection.requestRejection !== 'function') {
    if (hasBrowserMarkers(req)) return undefined;
    if (hubToken && String(req?.headers?.['x-dsh-adapter-token'] ?? '') !== hubToken) return 401;
    return undefined;
  }
  // DSH 0.2: connection.requestRejection() applies the Host/Origin fence and
  // requires a live authenticated Peer. The bundled MCP child has no browser
  // cookie, so a 401 on a plain loopback request without browser markers is
  // allowed through once it presents the installation token.
  if (connection !== undefined) {
    let rejection;
    try {
      rejection = connection.requestRejection(req);
    } catch {
      rejection = 403;
    }
    if (rejection === undefined) return undefined;
    if (rejection === 401 && isLoopbackRequest(req) && !hasBrowserMarkers(req)) {
      // With a token configured (normal runtime), require the MCP child to
      // prove it read our 0600 token. Empty token keeps old/test callers usable.
      if (!hubToken || String(req?.headers?.['x-dsh-adapter-token'] ?? '') === hubToken) return undefined;
    }
    return rejection;
  }
  // No connection service at all: keep the plain loopback + installation-token gate.
  if (!isLoopbackRequest(req)) return 403;
  if (hubToken && String(req?.headers?.['x-dsh-adapter-token'] ?? '') !== hubToken) return 401;
  return undefined;
}
function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    ...headers,
  });
  res.end(body);
}
/**
 * The panel is the authority on the active locale (DSH's setting may be unset,
 * leaving it to the browser), so it tags requests with ?lang= / body.lang and
 * the hub adopts it. Conversation-side paths with no request behind them —
 * pasted-image transcription — then follow the same language.
 */
function adoptLang(value) {
  if (value === 'zh' || value === 'en') setLang(value);
}

/**
 * `?wait` as a non-negative integer second count. Absent/empty means 0;
 * anything non-numeric, fractional or negative is null (HTTP 400) — a
 * garbage wait must be an error, never a silent no-wait (PATTERN-AUDIT D2:
 * `?wait=abc` used to return immediately with 200 OK because
 * Math.min(NaN, 600) is NaN and the wait promise resolved instantly).
 */
export function parseWaitSeconds(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (!/^\d+$/.test(String(value))) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n)) return null;
  return n;
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > limit) {
      const error = new Error('payload too large');
      error.code = 'E_TOO_LARGE';
      throw error;
    }
    chunks.push(buf);
  }
  // Decode once: concatenating Buffer.toString() per chunk splits multi-byte
  // UTF-8 characters and silently replaces them with U+FFFD.
  const body = Buffer.concat(chunks).toString('utf8');
  return body.trim() === '' ? {} : JSON.parse(body);
}

// ---------- plugin entry ----------

export async function apply(ctx) {
  seedLangFromHost(ctx);
  const { ensureHubToken } = await import('../hub-token.mjs');
  setHubToken(ensureHubToken());
  // Sandboxed commands need a temp root this user can grant on; fix that
  // before any worker session exists (see sandbox-temp.mjs).
  const sandboxTemp = prepareSandboxTemp();
  ctx.logger?.info?.(`dsh-adapter: sandbox temp ${sandboxTemp.root}${sandboxTemp.switched ? ' (switched: ' + sandboxTemp.reason + ')' : ''}`);
  const hub = new WorkerRegistry(ctx);
  const mcpVersions = new Map();
  // Providers DSH already has configured are offered to the multimodal bridge
  // as ready-made entries, so a vision model needs no manual base URL or key.
  let autoProviders = [];
  const mergeAutoProviders = (cfg) => {
    const user = Array.isArray(cfg.custom_providers) ? cfg.custom_providers : [];
    const extra = autoProviders.filter((a) => !user.some((u) => u.id === a.id));
    return extra.length === 0 ? cfg : { ...cfg, custom_providers: [...user, ...extra] };
  };
  const refreshAutoProviders = async () => {
    try {
      const cfg = readGlobalConfig();
      const list = [];
      for (const p of ctx.llm.listProviders()) {
        const endpoint = resolveProviderEndpoint(p.id, (cfg.upstream_caps ?? {})[p.id]);
        if (!endpoint?.baseUrl) continue;
        const models = [];
        try {
          for (const m of await ctx.llm.listModels(p.id)) {
            try {
              const info = await ctx.llm.resolveModelInfo(p.id, m.id);
              if ((info.inputModalities ?? []).includes('image')) models.push(m.id);
            } catch { /* model without metadata */ }
          }
        } catch { /* adapter without a catalog */ }
        if (models.length === 0) continue;
        list.push({
          id: 'dsh-' + p.id,
          name: (p.name ?? p.id) + ' (DSH)',
          type: 'api',
          base_url: endpoint.baseUrl,
          ...(endpoint.apiKeyEnv === undefined ? {} : { api_key_env: endpoint.apiKeyEnv }),
          models,
          auto: true,
        });
      }
      autoProviders = list;
    } catch { /* multimodal stays manual */ }
  };
  try {
    const { readGlobalConfig } = await import('../install/install.mjs');
    hub.getConfig = () => mergeAutoProviders(readGlobalConfig());
    try { backfillHistory(); } catch { /* best effort */ }
    hub.refreshAutoProviders = refreshAutoProviders;
    void refreshAutoProviders();
  } catch {}
  await hub.observeRecoveries();
  const disposers = [];

  // Multimodal bridge: register describe_image / generate_image for the DS
  // model. Config is read per call so settings-page edits apply live.
  try {
    const { createMultimodalTools } = await import('../multimodal.mjs');
    const { readGlobalConfig } = await import('../install/install.mjs');
    for (const tool of createMultimodalTools(() => hub.getConfig())) {
      disposers.push(ctx.effect(() => ctx.tools.register(tool), `dsh-adapter: ${tool.name} tool`));
    }
  } catch (err) {
    ctx.logger?.warn?.(`dsh-adapter: multimodal tools unavailable: ${err?.message ?? err}`);
  }

  // Vision route: image paste on the text-only DS models (admission adapter +
  // pre-step transcription).
  try {
    const { installVisionRoute } = await import('../vision-route.mjs');
    const { readGlobalConfig } = await import('../install/install.mjs');
    disposers.push(installVisionRoute(ctx, () => hub.getConfig()));
  } catch (err) {
    ctx.logger?.warn?.(`dsh-adapter: vision route unavailable: ${err?.message ?? err}`);
  }

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer;
    const disposers = [];

    // The desktop host binds an OS-assigned port on every launch, so a fixed
    // hub_url goes stale after each restart and the host-side MCP shim falls
    // back to standalone mode. Publish this instance's origin into the shared
    // config instead; a hub_url that names another machine is left untouched.
    const originOf = () => {
      try {
        const value = webServer.getOrigin?.();
        if (typeof value === 'string' && value) return value;
      } catch { /* listener not bound yet */ }
      try {
        const port = webServer.port;
        if (Number.isInteger(port) && port > 0) return 'http://127.0.0.1:' + port;
      } catch { /* port accessor unavailable */ }
      return undefined;
    };
    const syncHubUrl = (attempt = 0) => {
      const origin = originOf();
      if (!origin) {
        // The listener can bind well after plugins apply; keep trying quietly.
        if (attempt < 15) { setTimeout(() => syncHubUrl(attempt + 1), 2000).unref?.(); return; }
        ctx.logger?.warn?.('dsh-adapter: hub_url sync gave up waiting for the listener');
        return;
      }
      try {
        const current = readGlobalConfig();
        const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(current.hub_url ?? '');
        if ((!current.hub_url || isLocal) && current.hub_url !== origin) {
          writeGlobalConfig({ hub_url: origin });
          ctx.logger?.info?.('dsh-adapter: hub_url synced to ' + origin);
        }
      } catch (err) {
        ctx.logger?.warn?.('dsh-adapter: hub_url sync skipped: ' + (err?.message ?? err));
      }
    };
    syncHubUrl();

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/worker-probe`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return sendJson(res, 415, { ok: false, error: 'application/json required' });
        try {
          const body = await readBody(req);
          if (typeof body.provider !== 'string' || body.provider.trim() === '' || typeof body.model !== 'string' || body.model.trim() === '') return sendJson(res, 400, { ok: false, error: 'provider and model required' });
          const result = await probeProvider(ctx.llm, { provider: body.provider.trim(), model: body.model.trim() });
          return sendJson(res, 200, { ok: true, result });
        } catch { return sendJson(res, 400, { ok: false, error: 'invalid probe request' }); }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/ping`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        const version = req.headers?.['x-dsh-adapter-version'];
        const pid = parsePid(req.headers?.['x-dsh-adapter-pid']);
        if (pid && typeof version === 'string') mcpVersions.set(pid, version);
        return sendJson(res, 200, { ok: true, service: 'dsh-adapter-hub', version: HUB_VERSION, manages_cwd_locks: true, manages_worktrees: true, supports_continue_role: true });
      },
    }));

    // WPC14: liveness probe for a ghost job's recorded pid. The panel probes
    // orphaned tombstones that carry a pid so it can offer the "process still
    // alive" badge and a kill button; same process.kill(pid, 0) probe the
    // status shard uses for writer liveness (status-shard.mjs writerProcessAlive).
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/proc-alive`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const pid = parsePid(url.searchParams.get('pid'));
          if (pid === null) return sendJson(res, 400, { ok: false, error: 'pid must be a positive integer' });
          return sendJson(res, 200, { ok: true, alive: procAlive(pid) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    // WPC14: verified kill of a ghost job's recorded pid. The pid may have
    // been recycled since the job died, so the command line is read (ps) and
    // must match a process shape this plugin spawns (DSH runtime / agy /
    // grok) before anything is signalled; then SIGTERM (whole group when a
    // pgid is given) and SIGKILL after a ~3s grace. Refusals are readable,
    // in the origin-guard style.
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/proc-kill`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        try {
          const body = await readBody(req);
          adoptLang(body?.lang);
          const pid = parsePid(body?.pid);
          if (pid === null) return sendJson(res, 400, { ok: false, error: 'pid must be a positive integer' });
          const jobId = typeof body?.job_id === 'string' ? body.job_id : '';
          if (!jobId) return sendJson(res, 400, { ok: false, error: 'job_id is required for a verified kill' });
          let pgid = null;
          if (body.pgid !== undefined && body.pgid !== null) {
            pgid = parsePid(body.pgid);
            if (pgid === null) return sendJson(res, 400, { ok: false, error: 'pgid must be a positive integer' });
          }
          const live = hub.jobs.get(jobId);
          const known = live ?? readMergedStatus({ excludeWriter: hub.shard.writer }).find((j) => j.id === jobId);
          if (!known) return sendJson(res, 404, { ok: false, error: 'no such job' });
          // A dead writer's last shard still says "running"; that is the ghost
          // this endpoint exists for. Only live registry jobs are protected.
          const ownerDead = live === undefined && known.originWriterAlive === false;
          if (!ownerDead && (known.status === 'running' || known.status === 'needs_input')) return sendJson(res, 409, { ok: false, error: 'refusing to kill a running job through the orphan endpoint' });
          if (!Number.isInteger(known.pid) || known.pid !== pid) {
            return sendJson(res, 409, { ok: false, error: 'pid does not match the recorded job pid' });
          }
          const result = await killWorkerProcess({ pid, pgid });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          if (err instanceof ProcKillRefused) {
            return sendJson(res, 403, { ok: false, error: err.message, code: err.code, pid: err.pid ?? null });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'prefix', path: `${ROUTE_BASE}/jobs`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const suffix = url.pathname.slice(`${ROUTE_BASE}/jobs`.length);
          // The slots API matches this route by prefix; without a boundary,
          // /jobsAnything would be treated as job id "Anything".
          if (suffix !== '' && !suffix.startsWith('/')) return sendJson(res, 404, { ok: false, error: 'not found' });
          const parts = suffix.split('/').filter(Boolean);
          if (req.method === 'GET' && parts.length === 0) {
            // Machine-wide view: this hub's live jobs plus fresh shards from
            // other writers (standalone MCP sessions, other hub instances).
            const summary = url.searchParams.get('summary') === '1';
            const activeOnly = url.searchParams.get('active_only') === '1';
            const key = url.searchParams.get('idempotency_key');
            const matches = j => (!activeOnly || activeJob(j)) && (!key || (j.idempotencyKey ?? j.idempotency_key) === key);
            const own = [...hub.jobs.values()].filter(matches).map(j => ({ ...hub.view(j, false, summary), origin: hub.shard.writer }));
            const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).filter(j => !hub.jobs.has(j.id) && matches(j));
            if (summary) for (const job of foreign) delete job.events;
            return sendJson(res, 200, { ok: true, jobs: [...own, ...foreign] });
          }
          if (req.method === 'GET' && parts.length === 1) {
            const wait = parseWaitSeconds(url.searchParams.get('wait'));
            if (wait === null) return sendJson(res, 400, { ok: false, error: 'wait must be a non-negative integer number of seconds' });
            const job = await hub.wait(parts[0], Math.min(wait, 600) * 1000);
            if (!job) {
              // A job listed from another writer's shard has no local handle
              // to wait on, but its current snapshot is still readable.
              const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).find((j) => j.id === parts[0]);
              if (!foreign || foreign.originWriterAlive === false || hubViewTerminal(foreign)) {
                const saved = archivedJob(readHistoryRecord(parts[0]));
                if (saved) return sendJson(res, 200, { ok: true, job: saved });
              }
              if (foreign) return sendJson(res, 200, { ok: true, job: foreign, foreign: true });
              return sendJson(res, 404, { ok: false, error: 'no such job' });
            }
            return sendJson(res, 200, { ok: true, job: hub.view(job, true) });
          }
          if (req.method === 'POST' && parts.length === 0) {
            const payload = await readBody(req);
            try {
              const key = payload.idempotency_key;
              const duplicate = hub.starting.has(key) || hub.idempotency.has(key);
              const job = hub.view(await hub.spawn(payload));
              if (duplicate) job.duplicate = true;
              return sendJson(res, 200, { ok: true, job });
            } catch (err) {
              const registered = hub.idempotency.has(payload?.idempotency_key);
              const status = err.status ?? (registered ? 500 : 400);
              return sendJson(res, status, { ok: false, error: err.message, rejected_by: err.rejected_by,
                ...(err.holder ? { rejected_by: 'cwd-lock', holder: { jobId: err.holder } } : {}) });
            }
          }
          if (req.method === 'GET' && parts.length === 2 && parts[1] === 'events') {
            const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
            const wait = parseWaitSeconds(url.searchParams.get('wait'));
            // A garbage `wait` must be an error, never a silent no-wait: the
            // sibling /jobs/:id route already rejects it, and `?? 0` here made
            // `?wait=abc` look like a successful immediate poll.
            if (wait === null) return sendJson(res, 400, { ok: false, error: 'wait must be a non-negative integer number of seconds' });
            const deadline = Date.now() + Math.min(wait, 300) * 1000;
            for (;;) {
              const live = hub.jobs.get(parts[0]);
              if (live?.lease) live.lease.expiresAt = Date.now() + live.lease.seconds * 1000;
              if (!live) {
                const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).some((j) => j.id === parts[0]);
                return sendJson(res, foreign ? 409 : 404, {
                  ok: false,
                  error: foreign ? 'this job belongs to another writer; live events are only available from its writer' : 'no such job',
                  ...(foreign ? { foreign: true } : {}),
                });
              }
              const events = (live.events ?? []).filter((e) => e.seq > after);
              if (events.length > 0 || live.status !== 'running' || Date.now() >= deadline) {
                return sendJson(res, 200, {
                  ok: true,
                  status: live.status,
                  events,
                  cursor: live.eventSeq ?? after,
                  staleSeconds: quietSeconds(live),
                  currentTool: live.currentTool ?? null,
                });
              }
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
          if (req.method === 'GET' && parts.length === 2 && parts[1] === 'log') {
            const job = hub.jobs.get(parts[0]);
            if (!job) {
              // Same contract as GET /jobs/:id: another writer's job has no
              // local handle, but its snapshot is readable. Returning 404 here
              // made dsh_worker_log unusable for every job that was not spawned
              // by this exact hub process, while the sibling read route worked.
              const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).find((j) => j.id === parts[0]);
              if (foreign) return sendJson(res, 200, { ok: true, job: foreign, foreign: true, log: (foreign.events ?? []).slice(-200) });
              return sendJson(res, 404, { ok: false, error: 'no such job' });
            }
            return sendJson(res, 200, { ok: true, job: hub.view(job, true), log: (job.events ?? []).slice(-200) });
          }
          if (req.method === 'GET' && parts.length === 2 && parts[1] === 'diff') {
            const index = Number(url.searchParams.get('index') ?? '0');
            if (!Number.isInteger(index) || index < 0) return sendJson(res, 400, { ok: false, error: 'index must be a non-negative integer' });
            try {
              return sendJson(res, 200, { ok: true, ...(await hub.diff(parts[0], index)) });
            } catch (err) {
              return sendJson(res, err?.message?.startsWith('no such job') ? 404 : 500, { ok: false, error: err?.message ?? String(err) });
            }
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'message') {
            const body = await readBody(req);
            const text = typeof body?.message === 'string' ? body.message : '';
            if (!text.trim()) return sendJson(res, 400, { ok: false, error: 'message is required' });
            try {
              const result = await hub.message(parts[0], text, body);
              return sendJson(res, 200, { ok: true, ...result });
            } catch (err) {
              return sendJson(res, err?.message?.startsWith('no such job') ? 404 : 409, { ok: false, error: err?.message ?? String(err) });
            }
          }
          if (req.method === 'GET' && parts.length === 2 && parts[1] === 'inbox') {
            try { return sendJson(res, 200, { ok: true, ...hub.inbox(parts[0]) }); }
            catch (err) { return sendJson(res, err?.message?.startsWith('no such job') ? 404 : 409, { ok: false, error: err?.message ?? String(err) }); }
          }
          if (req.method === 'POST' && parts.length === 3 && parts[1] === 'inbox' && parts[2] === 'clear') {
            try { return sendJson(res, 200, { ok: true, ...hub.clearInbox(parts[0]) }); }
            catch (err) { return sendJson(res, err?.message?.startsWith('no such job') ? 404 : 409, { ok: false, error: err?.message ?? String(err) }); }
          }
          // /jobs/{id}/inbox/{messageId}/withdraw|edit — the message id is a
          // path segment because it may contain characters that do not fit a
          // body lookup on older clients; decode it explicitly.
          if (req.method === 'POST' && parts.length === 4 && parts[1] === 'inbox' && (parts[3] === 'withdraw' || parts[3] === 'edit')) {
            let messageId = '';
            try { messageId = decodeURIComponent(parts[2]); } catch { messageId = parts[2]; }
            const body = await readBody(req);
            if (!messageId) return sendJson(res, 400, { ok: false, error: 'message_id is required' });
            try {
              if (parts[3] === 'withdraw') return sendJson(res, 200, { ok: true, ...hub.withdraw(parts[0], messageId) });
              const text = typeof body?.text === 'string' ? body.text : '';
              if (!text.trim()) return sendJson(res, 400, { ok: false, error: 'text is required' });
              return sendJson(res, 200, { ok: true, ...hub.editInbox(parts[0], messageId, text) });
            } catch (err) { return sendJson(res, err?.message?.startsWith('no such job') ? 404 : 409, { ok: false, error: err?.message ?? String(err) }); }
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'attach-project') {
            const job = await hub.retryProject(parts[0]);
            if (!job) return sendJson(res, 404, { ok: false, error: 'no such job' });
            const attached = job.project.status === 'attached';
            return sendJson(res, 200, { ok: attached, error: job.project.error, job: hub.jobs.has(job.id) ? hub.view(job) : job });
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'continue') {
            const body = await readBody(req);
            const text = typeof body?.text === 'string' ? body.text : '';
            if (!text.trim()) return sendJson(res, 400, { ok: false, error: 'text is required' });
            try {
              const duplicate = hub.idempotency.has(body.idempotency_key);
              const job = hub.view(await hub.continueJob(parts[0], text, body));
              if (duplicate) job.duplicate = true;
              return sendJson(res, 200, { ok: true, job });
            } catch (err) {
              const status = err.status ?? (hub.idempotency.has(body.idempotency_key) ? 500 : (err.message.startsWith('no such job') ? 404 : 409));
              return sendJson(res, status, { ok: false, error: err.message });
            }
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'cancel') {
            const job = await hub.cancel(parts[0]);
            if (!job) {
              const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).some((j) => j.id === parts[0]);
              if (foreign) return sendJson(res, 409, { ok: false, error: 'this job belongs to another writer; cancel it from that writer', foreign: true });
              return sendJson(res, 404, { ok: false, error: 'no such job' });
            }
            return sendJson(res, 200, { ok: true, job: hub.view(job, true) });
          }
          return sendJson(res, 404, { ok: false, error: 'unknown jobs endpoint' });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/config`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { readGlobalConfig, writeGlobalConfig } = await import(`../install/install.mjs?t=${Date.now()}`);
          if (req.method === 'GET') {
            adoptLang(new URL(req.url, 'http://localhost').searchParams.get('lang'));
            await hub.refreshAutoProviders?.();
            return sendJson(res, 200, { ok: true, config: hub.getConfig() });
          }
          if (req.method === 'POST') {
            writeGlobalConfig(await readBody(req));
            return sendJson(res, 200, { ok: true, config: hub.getConfig() });
          }
          return sendJson(res, 405, { ok: false, error: 'GET or POST' }, { allow: 'GET, POST' });
        } catch (err) {
          return sendJson(res, err?.status === 400 ? 400 : 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/presets`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const presets = ctx.get('agentPresets');
          if (presets === undefined) return sendJson(res, 200, { ok: true, presets: [] });
          const list = await presets.list();
          return sendJson(res, 200, {
            ok: true,
            defaultId: presets.defaultId,
            presets: list.map((p) => ({ id: p.id, name: p.name ?? p.id, trust: p.trust })),
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    // The MCP server runs as its own process and cannot reach ctx.llm, so the
    // routes the HOST has configured are published here. This is the whole
    // point of issue #10: a local model is configured once in DSH, and the
    // worker config names it instead of redefining it.
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/providers`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { readGlobalConfig } = await import('../install/install.mjs');
          await hub.refreshAutoProviders?.();
          const providers = [];
          for (const p of ctx.llm.listProviders()) {
            let models = [];
            const modelInfo = {};
            try { models = (await ctx.llm.listModels(p.id)).map((m) => m.id); } catch { /* adapter without a catalog */ }
            for (const id of models) {
              try {
                const info = await ctx.llm.resolveModelInfo(p.id, id);
                modelInfo[id] = {
                  efforts: (info?.reasoning?.efforts ?? []).map((e) => e.id),
                  ...(info?.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort }),
                };
              } catch { /* metadata optional */ }
            }
            providers.push({ id: p.id, name: p.name ?? p.id, models, model_info: modelInfo });
          }
          return sendJson(res, 200, {
            ok: true,
            providers,
            bindings: describeBindings(readGlobalConfig()),
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    // One plugin update at a time: two tabs (or a direct API call) must not
    // interleave remove+install against the same profile.
    let updateInFlight = false;
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/update`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (updateInFlight) return sendJson(res, 409, { ok: false, error: 'an update is already in progress' });
        updateInFlight = true;
        try {
          const manager = ctx.get?.('pluginManager');
          const { runUpdate, clearUpdateCache } = await import('../update-center.mjs');
          try {
            return sendJson(res, 200, await runUpdate({ manager, clearCache: clearUpdateCache }));
          } catch (err) {
            clearUpdateCache?.();
            return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
          }
        } finally {
          updateInFlight = false;
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/update-status`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { fetchUpdateStatus, installedVersion } = await import('../update-center.mjs');
          try {
            return sendJson(res, 200, { ok: true, ...(await fetchUpdateStatus()) });
          } catch (err) {
            return sendJson(res, 200, { ok: false, error: err?.message ?? String(err), current: installedVersion(), update_available: null });
          }
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/model-caps`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const cfg = readGlobalConfig();
          if (req.method === 'POST') {
            const body = await readBody(req);
            const provider = typeof body?.provider === 'string' ? body.provider.trim() : '';
            if (!provider) return sendJson(res, 400, { ok: false, error: 'provider required' });
            const endpoint = resolveProviderEndpoint(provider, (cfg.upstream_caps ?? {})[provider]);
            const entry = await fetchUpstreamCaps(provider, endpoint, { ttlSeconds: cfg.caps_ttl_seconds });
            const cache = writeCapsCache(provider, entry);
            return sendJson(res, 200, { ok: true, entry, cached: cache.providers[provider] });
          }
          const endpoints = {};
          for (const p of ctx.llm.listProviders()) {
            const endpoint = resolveProviderEndpoint(p.id, (cfg.upstream_caps ?? {})[p.id]);
            endpoints[p.id] = endpoint ? { baseUrl: endpoint.baseUrl, apiKeyEnv: endpoint.apiKeyEnv, source: endpoint.source } : null;
          }
          return sendJson(res, 200, { ok: true, cache: readCapsCache(), endpoints });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/vision-models`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const provider = url.searchParams.get('provider');
          const force = url.searchParams.get('refresh') === '1';
          const lang = url.searchParams.get('lang');
          adoptLang(lang);
          const { listVisionModels } = await import('../multimodal.mjs');
          const { readGlobalConfig } = await import('../install/install.mjs');
          return sendJson(res, 200, { ok: true, models: await listVisionModels(provider, force, () => readGlobalConfig(), lang) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/provider-test`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        try {
          // The entry comes from the panel form so unsaved edits can be probed.
          const entry = await readBody(req);
          adoptLang(entry?.lang);
          const { testProvider } = await import('../multimodal.mjs');
          const result = await testProvider(entry, entry?.lang);
          return sendJson(res, 200, { ok: true, result });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/install/status`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { installStatus } = await import(`../install/install.mjs?t=${Date.now()}`);
          return sendJson(res, 200, { ok: true, status: installStatus() });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/install`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        try {
          const body = await readBody(req);
          adoptLang(body?.lang);
          const { target, statusline } = body;
          // Cache-busted import: the installer must always run the code
          // currently on disk, not whatever this process first loaded —
          // a stale cached copy once re-broke user settings after a fix.
          const {
            installClaudeCode, installCodex, installHudSegment, uninstallClaudeCode, uninstallCodex,
            installAgy, installGrok, uninstallAgy, uninstallGrok,
          } = await import(`../install/install.mjs?t=${Date.now()}`);
          if (target === 'claude') {
            const base = await installClaudeCode({ statusline: !!statusline });
            const hud = installHudSegment({});
            return sendJson(res, 200, {
              ok: base.ok,
              actions: [...base.actions, ...hud.actions.map((a) => `hud: ${a}`)],
            });
          }
          if (target === 'codex') return sendJson(res, 200, installCodex({ globalMcp: hub.getConfig().codex_global_mcp !== false }));
          if (target === 'agy') return sendJson(res, 200, installAgy({}));
          if (target === 'grok') return sendJson(res, 200, installGrok({}));
          if (target === 'claude-uninstall') return sendJson(res, 200, await uninstallClaudeCode({}));
          if (target === 'codex-uninstall') return sendJson(res, 200, uninstallCodex({}));
          if (target === 'agy-uninstall') return sendJson(res, 200, uninstallAgy({}));
          if (target === 'grok-uninstall') return sendJson(res, 200, uninstallGrok({}));
          return sendJson(res, 400, { ok: false, error: 'target must be claude | codex | agy | grok | claude-uninstall | codex-uninstall | agy-uninstall | grok-uninstall' });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));


    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/history`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const filter = Object.fromEntries(['tier', 'status', 'source', 'q', 'project', 'project_id', 'idempotency_key', 'model', 'from', 'to', 'sessionId']
            .map((key) => [key, url.searchParams.get(key) || undefined]));
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          return sendJson(res, 200, { ok: true, ...readHistory({ ...filter, limit, offset, includeStats: true }) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));


    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/doctor`,
      // Browser-marked requests resolve to auth:'required' (routeAuth), so the
      // host runs its full credential check before the handler; the MCP child
      // stays anonymous and proves itself with the installation token below.
      auth: routeAuth,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const cfg = hub.getConfig();
          const [{ readHubToken }, { getCwdLocks }, { hostCompatibility, hostVersionFromContext }] = await Promise.all([
            import('../hub-token.mjs'),
            import('../cwd-lock.mjs'),
            import('../compat.mjs'),
          ]);
          for (const pid of mcpVersions.keys()) if (!procAlive(pid)) mcpVersions.delete(pid);
          const update = await fetchUpdateStatus({ timeoutMs: 3000 }).catch(() => null);
          const { providers, bindings } = await diagnoseBindings(ctx.llm, cfg);
          return sendJson(res, 200, {
            ok: true,
            versions: { installed: installedVersion(), hub: HUB_VERSION, mcp: [...new Set(mcpVersions.values())], latest: update?.latest ?? null },
            providers, bindings, queued: hub.waiting.size,
            hub_url: cfg.hub_url,
            mode: cfg.mode,
            temp: prepareSandboxTemp(),
            hub_reachable: true,
            hub_token_configured: readHubToken() !== '',
            host: hostCompatibility(hostVersionFromContext(ctx)),
            jobs: hub.jobs.size,
            workspace_locks: getCwdLocks(),
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    const extras = registerExtraRoutes({ webServer, ctx, hub, ROUTE_BASE, requestRejectionFor, sendJson, readBody, disposers, routeAuth });
    // Event hooks: fire matching hooks when a job settles (best-effort).
    hub.onSettled = extras?.fireHooks;

    return () => { for (const d of disposers.reverse()) d(); };
  });

  ctx.logger?.info?.('dsh-adapter hub mounted (jobs API + installer endpoints + multimodal tools)');
  return async () => {
    for (const d of disposers.reverse()) { try { d(); } catch {} }
    await hub.dispose();
  };
}
