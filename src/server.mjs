// MCP stdio server exposing the DSH worker pool to Claude Code / Codex.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { startJob, waitJob, cancelJob, listJobs, getJob, jobView } from './jobs.mjs';
import { hubAvailable, hubManagesCwdLocks, hubManagesWorktrees, hubSupportsContinueRole, hub } from './hub-client.mjs';
import { startCliJob } from './cli-workers.mjs';
import { listProfiles, resolveProfile } from './worker-profiles.mjs';
import { readInheritedOrigin, extendOrigin, DEFAULT_ORIGIN_DEPTH_LIMIT } from './origin-guard.mjs';
import { acquireCwdLock, releaseCwdLockByJobId, updateCwdLockHolder, getCwdLocks, settledHubLockIds, hubViewTerminal, CwdLockError, normalizeCwd } from './cwd-lock.mjs';
import { hubSpawnSpec } from './dispatch-spec.mjs';
import { createWorktree, discardWorktree, removeWorktree, listWorktrees, repoRootOf, worktreeCwd } from './worktree.mjs';
import { resolveWorkerCwd } from './paths.mjs';
import { detectOrchestrator } from './process-info.mjs';
import { prepareSandboxTemp } from './sandbox-temp.mjs';
import { archivedJob, readHistory, readHistoryByKey, readHistoryRecord } from './history.mjs';
import { activeJob } from './status-shard.mjs';
import { MCP_VERSION } from './runtime-version.mjs';
import { roleProblem, cliOptionProblem } from './dispatch-policy.mjs';
import { dispatchFailure, createIdempotencyCache } from './resilience.mjs';

// A custom TEMP without inheritable FullControl breaks every sandboxed command;
// switch to the plugin's own directory before any dispatch.
const sandboxTemp = prepareSandboxTemp();

const server = new McpServer({ name: 'dsh-adapter', version: MCP_VERSION });

const tierSchema = z.enum(['flash', 'pro']).optional().describe('Worker model tier. flash = mechanical, well-scoped work (single-file edits, lookups, formatting); pro = multi-file changes, debugging, design judgment. Omit to use the session default. Ignored when worker= is set.');
const effortSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Reasoning effort for the worker (off, minimal, low, medium, high, xhigh, max). Omit to use the session default. With worker= it only applies when passed explicitly and the profile supports it (agy maps to low/medium/high).');
const workerSchema = z.string().optional().describe('Named CLI worker profile (e.g. "agy" or "grok"). Explicit opt-in only: set it when the user explicitly asks for that external coding CLI, never as a default. When set, dispatch bypasses tier/mode and runs the task through that CLI; the profile pins backend×model×effort. See dsh_worker_config output, worker_profiles field, for the available profiles.');
const allowConcurrentCwdSchema = z.boolean().optional().describe('Allow read-only review in an occupied workspace. Requires role="reviewer" in hub mode.');
const queueIfBusySchema = z.boolean().optional().describe('Queue a new hub job when another worker holds the workspace. Omit to use the hub setting (default true). Set false to reject immediately. Older hubs, standalone and CLI workers reject conflicts.');
// Optional hard caps for one worker job. Zero/omitted = no cap (unchanged
// default). Enforced on every session event by the hub and by the 30s
// watchdog sweep, so a looping worker stops without waiting for the timeout.
const budgetSchema = z.object({
  tokens: z.number().int().positive().optional().describe('Cap on total input+output tokens for this job'),
  tool_calls: z.number().int().positive().optional().describe('Cap on tool calls for this job'),
  max_steps: z.number().int().positive().optional().describe('Cap on agent steps (one model call plus its tools) for this job'),
  usd: z.number().positive().optional().describe('Cap on estimated USD spend (uses the configurable price table; unpriced routes never trip it)'),
}).optional().describe('Optional hard caps for this job: {tokens?, tool_calls?, max_steps?, usd?}. Omitted = no budget cap (timeout/stall rules still apply).');
const isolationSchema = z.enum(['shared', 'worktree']).optional().describe('Workspace isolation: shared (default) uses cwd directly under the cwd lock; worktree creates a fresh Git checkout and branch at HEAD, keeping the same relative subdirectory. The job reports cwd for execution and worktree.path for merging or removal. Supported for DSH dispatches only; external CLI workers (worker=...) refuse it.');
const idempotencyKeySchema = z.string().min(1).max(200).optional().describe('Optional deduplication key: retrying a dispatch with the same key returns the original job instead of starting a second writer.');
// Worker role: reviewer runs read-only (host sandbox read-only + write tools denied).
const roleSchema = z.enum(['developer', 'reviewer']).optional().describe('Worker role: developer (default, full tools) or reviewer (read-only: host sandbox set to read-only and write tools denied). Reviewer is enforced in hub mode only; standalone and external CLI dispatches refuse it because they cannot enforce read-only. Required for allow_concurrent_cwd.');

// A capable Hub creates the checkout after deduplication. Older hubs and
// standalone workers still need an existing worktree before dispatch.
async function resolveDispatchIsolation(workDir, isolation, mode) {
  if (isolation !== 'worktree') return { cwd: workDir };
  if (mode === 'hub' && hubManagesWorktrees()) return { cwd: workDir, isolation };
  const wt = await createWorktree({ cwd: workDir });
  return { cwd: worktreeCwd(wt), worktree: wt };
}

/** Server-facing wrappers around the pure capability gates (dispatch-policy.mjs). */
function roleGate({ role, allow_concurrent_cwd, backend }) {
  const problem = roleProblem({ role, allow_concurrent_cwd, backend });
  return problem ? text({ error: problem, rejected_by: 'role' }) : null;
}

function cliOptionGate({ role, allow_concurrent_cwd, isolation, budget }) {
  const problem = cliOptionProblem({ role, allow_concurrent_cwd, isolation, budget });
  return problem ? text(problem) : null;
}

// Session-level configuration. This MCP server process lives exactly as long
// as one Claude Code / Codex session, so plain memory IS session scope.
// Initial values come from the global config (~/.config/dsh-adapter/config.json,
// edited on the DSH settings page); dsh_worker_config overrides per session.
import { readGlobalConfig } from './install/install.mjs';
import { describeBindings, resolveTierBinding } from './tier-binding.mjs';
const globalDefaults = readGlobalConfig();
// Only these keys belong to a session; keeping an allow-list prevents the
// whole config file (including custom-provider API keys) from being copied
// into sessionConfig and printed by dsh_worker_config.
const SESSION_KEYS = [
  'enabled', 'default_tier', 'default_effort', 'mode', 'default_timeout_seconds',
  'tier_policy', 'escalate_on_failure', 'preset_flash', 'preset_pro',
  'flash_provider', 'flash_model', 'pro_provider', 'pro_model', 'flash_auto', 'pro_auto', 'origin_depth_limit',
];
const sessionConfig = {
  enabled: true,
  default_tier: globalDefaults.default_tier,
  default_effort: globalDefaults.default_effort,
  mode: globalDefaults.mode, // auto | hub | standalone
  default_timeout_seconds: globalDefaults.default_timeout_seconds,
  tier_policy: globalDefaults.tier_policy, // auto | flash-only | pro-only
  escalate_on_failure: globalDefaults.escalate_on_failure,
  preset_flash: globalDefaults.preset_flash ?? 'default',
  preset_pro: globalDefaults.preset_pro ?? 'default',
  // Tier -> LLM route. A provider id names a route the HOST already has
  // configured; blank means the tier's built-in DeepSeek default (#10).
  flash_provider: globalDefaults.flash_provider ?? '',
  flash_model: globalDefaults.flash_model ?? '',
  pro_provider: globalDefaults.pro_provider ?? '',
  pro_model: globalDefaults.pro_model ?? '',
  flash_auto: globalDefaults.flash_auto === true,
  pro_auto: globalDefaults.pro_auto === true,
  // WPC9: max worker→worker nesting depth before a dispatch is refused.
  origin_depth_limit: DEFAULT_ORIGIN_DEPTH_LIMIT,
};
// Keys explicitly set through dsh_worker_config this session. A policy the
// user did NOT override here is refreshed from global config on every
// dispatch, so changing tier_policy in DSH Settings applies immediately.
const sessionOverrides = new Set();

/**
 * The {provider, model} this session pins for `tier`, or {} when the user has
 * not pinned anything. Sending the resolved default here would look like an
 * explicit choice to the hub and disable its usable-route fallback, which is
 * exactly how an install without DEEPSEEK_API_KEY kept failing.
 */
function bindingForTier(tier) {
  // An auto-discovered route is a cache entry written by the hub, not a user
  // pin: forwarding it as explicit args would freeze a stale route forever.
  if (sessionConfig[`${tier}_auto`] === true) return {};
  const pinned = [sessionConfig[`${tier}_provider`], sessionConfig[`${tier}_model`]]
    .some((v) => typeof v === 'string' && v.trim() !== '');
  return pinned ? resolveTierBinding(tier, sessionConfig) : {};
}

function presetForTier(tier) {
  const p = tier === 'flash' ? sessionConfig.preset_flash : sessionConfig.preset_pro;
  return !p || p === 'default' ? undefined : p;
}

/** Tool-layer tier enforcement: the policy overrides whatever was requested. */
function applyTierPolicy(tier) {
  if (!sessionOverrides.has('tier_policy')) {
    sessionConfig.tier_policy = readGlobalConfig().tier_policy;
  }
  if (sessionConfig.tier_policy === 'flash-only') return 'flash';
  if (sessionConfig.tier_policy === 'pro-only') return 'pro';
  return tier ?? sessionConfig.default_tier;
}

function text(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

// Which orchestrator spawned this MCP server — stamped on every job so the
// panel can show where a dispatch came from.
const ORCHESTRATOR = detectOrchestrator();

// ---------- WPC9 guardrails ----------

// Origin chain this adapter instance inherited from whoever spawned it (read at
// startup from the env written by the dispatching adapter — origin-guard.mjs).
// Every dispatch appends its own hop and refuses loops / over-deep chains
// BEFORE anything is spawned, so recursion can never start burning quota.
const INHERITED_ORIGIN = readInheritedOrigin(process.env);
const depthLimitNow = () => sessionConfig.origin_depth_limit ?? DEFAULT_ORIGIN_DEPTH_LIMIT;

// Hub jobs run inside the DSH host and have no settle callback on this side,
// so the origin recorded at spawn time is kept here and re-attached to every
// hub view this session returns (the hub itself ignores the extra spawn
// fields until the hub side adopts them).
const hubOrigins = new Map();
const HUB_ORIGIN_CACHE_MAX = 500;

function rememberHubOrigin(jobId, origin) {
  if (typeof jobId !== 'string' || !origin) return;
  hubOrigins.set(jobId, origin);
  // This MCP process is long-lived; without a cap the map grows once per hub
  // dispatch forever. Old origins only affect the optional origin_chain fields
  // on a later view, never the job result.
  while (hubOrigins.size > HUB_ORIGIN_CACHE_MAX) {
    const oldest = hubOrigins.keys().next().value;
    if (oldest === undefined) break;
    hubOrigins.delete(oldest);
  }
}

function attachOrigin(view, jobId) {
  if (!view || typeof view !== 'object') return view;
  const o = hubOrigins.get(jobId);
  if (o && view.origin_depth === undefined) {
    view.origin_depth = o.depth;
    view.origin_chain = o.chain;
  }
  return view;
}

/** Readable refusal payload for the two origin guard checks. */
function originRefusal(res) {
  return text({ error: `dispatch refused by origin guard: ${res.error.reason}`, ...res.error });
}

/**
 * A retry carrying an idempotency_key must get the ORIGINAL job back even when
 * that job still holds the cwd lock: otherwise the duplicate dispatch is
 * refused by the lock its own first attempt took, which reads as a failure.
 * The hub is the authority (spawn() dedupes synchronously); this lookup just
 * answers early, before the lock is attempted.
 */
const localIdempotency = createIdempotencyCache();
const pendingDispatches = new Set();
const keyConflict = { error: 'idempotency_key belongs to another dispatch', rejected_by: 'idempotency_key' };

const sameDispatch = (job, previousId, role) => (job.continued_from ?? undefined) === previousId
  && (role === undefined || (job.role ?? 'developer') === role);

async function findIdempotentJob(key, { withResult = false, previousId, role } = {}) {
  if (typeof key !== 'string' || key.trim() === '') return undefined;
  const duplicate = (job) => ({
    ...job, ...(!withResult && { result: undefined }), duplicate: true,
    note: 'idempotency_key matched an existing job. No new worker was started.',
  });
  // Standalone/CLI dispatches have no hub registry; the local cache answers
  // first so a retry with the same key resolves to the original job even
  // when the hub is unreachable.
  const cached = localIdempotency.get(key);
  if (cached !== undefined) {
    const local = getJob(cached);
    if (local) return previousId ? keyConflict : duplicate(jobView(local, { withResult }));
    localIdempotency.delete(key);
  }
  const jobs = await hub.list({ summary: true, key }).catch(() => null);
  const prior = dispatchByKey(key, jobs);
  if (prior) {
    if (!sameDispatch(prior, previousId, role)) return keyConflict;
    reconcilePending([prior]);
    if (withResult && !prior.from_history && prior.status !== 'running') {
      return duplicate(await hub.get(prior.id).catch(() => prior));
    }
    return duplicate(prior);
  }
  // Even an empty snapshot can precede completion of a dropped POST.
  const pending = [...pendingDispatches].find((p) => p.key === key);
  if (pending) return sameDispatch(pending.view, previousId, role) ? pending.view : keyConflict;
}

// Older hubs leave the workspace reservation to this MCP process.
async function acquireDispatchLock({ cwd, backend, mode, allowConcurrent, continueFrom }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return acquireCwdLock({ cwd, jobId: null, backend, mode, startedAt: new Date().toISOString(), allowConcurrent, continueFrom });
    } catch (err) {
      if (!(err instanceof CwdLockError) || attempt > 0) throw err;
      if (err.holder.mode !== 'hub') {
        // A local standalone/CLI job can be terminal while its harness is
        // still closing; only release after the job itself released the lock.
        const local = getJob(err.holder.jobId);
        if (local && local.status !== 'running' && local._releaseCwdLock == null) {
          releaseCwdLockByJobId(err.holder.jobId);
          continue;
        }
        throw err;
      }
      // The holder may still be inside hub.spawn: its jobId is null until the
      // spawn response comes back. "null" is not "no such job" — probing it
      // would release the in-flight lock and let two writers into one cwd.
      if (typeof err.holder.jobId !== 'string' || err.holder.jobId === '') throw err;
      let settled = false;
      try {
        let view = await hub.get(err.holder.jobId, 0);
        // A watchdog/cancel marks the job failed and keeps `disposing` true
        // until its runtime stops. Wait briefly for that terminal edge instead
        // of misreporting the just-failed job as a live lock holder.
        if (view?.disposing === true) {
          for (let waited = 0; waited < 5000 && view?.disposing === true; waited += 200) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            view = await hub.get(err.holder.jobId, 0);
          }
        }
        settled = hubViewTerminal(view);
      } catch (e) {
        if (e.status === 404 && /no such job/i.test(e.message)) settled = true;
      }
      if (!settled) throw err;
      releaseCwdLockByJobId(err.holder.jobId);
    }
  }
}

// Both the direct reply and a later /jobs lookup perform this handoff.
// A coalesced request may own a different worktree from the original job.
function claimDispatch(request, job) {
  const { lock, cwd, worktree, dropWorktree, origin } = request;
  pendingDispatches.delete(request);
  const actualCwd = job.cwd ?? job.worktree?.path;
  if (request.isolation !== 'worktree' && actualCwd && actualCwd !== cwd && job.worktree?.path !== cwd && normalizeCwd(actualCwd) !== normalizeCwd(cwd)) {
    lock?.release();
    dropWorktree?.();
    job.duplicate = true;
    return job;
  }
  if (lock?.holder) {
    updateCwdLockHolder({ cwd, jobId: job.id });
    if (job.status && hubViewTerminal(job)) lock.release();
  }
  if (worktree) job.worktree ??= worktree;
  rememberHubOrigin(job.id, origin);
  return attachOrigin(job, job.id);
}

function dispatchByKey(key, jobs) {
  let job = Array.isArray(jobs) && jobs.find(j => j?.id && j.idempotency_key === key);
  if (!job || job.originWriterAlive === false) job = archivedJob(readHistoryByKey(key)) ?? job;
  return job;
}

function matchDispatch({ key, previousId, role }, jobs) {
  const job = dispatchByKey(key, jobs);
  if (job && sameDispatch(job, previousId, role)) return job;
}

function reconcilePending(jobs) {
  const recovered = [];
  for (const request of pendingDispatches) {
    const job = matchDispatch(request, jobs);
    if (job) recovered.push(claimDispatch(request, job));
  }
  return recovered;
}

// Never repeat a POST after a lost reply. A missing row may simply mean
// the first request is still starting, so keep its reservation and files.
async function dispatchToHub({ key = randomUUID(), cwd, isolation, worktree, dropWorktree, origin, allowConcurrent, previous, role }, post) {
  const managed = isolation === 'worktree' || hubManagesCwdLocks();
  let lock, sent;
  try {
    if (!managed) {
      lock = await acquireDispatchLock({
        cwd, backend: 'hub', mode: 'hub', allowConcurrent,
        continueFrom: previous?.workspaceHeld ? previous.id : undefined,
      });
    }
    sent = post({ idempotency_key: key, ...(managed ? { manage_lock: true } : {}), ...(role && { role }) });
  } catch (err) {
    // Local validation or lock acquisition failed before the POST.
    lock?.release();
    dropWorktree?.();
    if (err instanceof CwdLockError) return { failure: { error: err.message, rejected_by: 'cwd-lock', holder: err.holder } };
    return { failure: { error: err.message } };
  }
  const request = { key, cwd, isolation, worktree, dropWorktree, origin, previousId: previous?.id, role, lock };
  let job;
  try {
    job = await sent;
    if (!job?.id) throw new Error('hub returned no job id');
    // Older hubs compared the key alone, even across different parents.
    if (!sameDispatch(job, request.previousId, role)) throw Object.assign(new Error(keyConflict.error), { status: 409, rejected_by: 'idempotency_key' });
  } catch (err) {
    const failure = dispatchFailure(err, { idempotencyKey: key });
    if (failure.rejected) {
      lock?.release();
      dropWorktree?.();
      return { failure: { ...failure, rejected_by: err.rejected_by, holder: err.holder } };
    }
    const jobs = await hub.list({ summary: true, key }).catch(() => null);
    try { job = matchDispatch(request, jobs); } catch { /* unreadable history: retain the reservation */ }
    if (!job?.id) {
      request.view = {
        ...failure, kind: 'pending-dispatch', status: 'unknown', cwd, worktree, continued_from: previous?.id,
        ...(previous && { role: role ?? previous.role ?? 'developer' }),
        error: `Dispatch outcome unknown: ${failure.error}`,
        hint: 'Do not resubmit. Check dsh_worker_status. Only after confirming no job started, pass its idempotency_key as release_pending to dsh_worker_status. Any worktree is kept.',
      };
      pendingDispatches.add(request);
      return { failure: request.view };
    }
  }
  return { job: claimDispatch(request, job) };
}

function spawnOnHub({ task, tier, effort, timeout, budget, role, lease, queueIfBusy, ...request }) {
  return dispatchToHub(request, (options) => hub.spawn({
    ...hubSpawnSpec({
      task, tier, effort, cwd: request.cwd, source: ORCHESTRATOR, preset: presetForTier(tier),
      timeoutSeconds: timeout, binding: bindingForTier(tier), origin: request.origin,
      allowConcurrentCwd: request.allowConcurrent, leaseSeconds: lease, budget, role, worktree: request.worktree,
    }),
    ...options, isolation: request.isolation, queue_if_busy: queueIfBusy,
  }));
}

/**
 * Wait for a promise but stop early when the MCP caller cancels the request.
 *
 * The MCP SDK hands every tool handler an AbortSignal in `extra.signal`. It
 * fires when the client abandons the call — Codex pressing stop, a tool
 * timeout on its side, a dropped connection. Ignoring it is what made a
 * blocked dsh_run_worker sit for the full worker lifetime even though nobody
 * was waiting any more: the adapter held the workspace lock and the model kept
 * spending tokens for a caller that had already gone.
 *
 * Cancelling the WAIT is deliberately not the same as cancelling the WORKER:
 * the worker is a first-class DSH session the user can still see and steer, so
 * we detach and report the job id instead of killing it. Killing is an
 * explicit decision (dsh_worker_cancel).
 *
 * @param promise the work to wait for
 * @param signal the caller's abort signal (may be undefined)
 * @returns { kind: 'settled', value } or { kind: 'aborted' }
 */
function waitAbortable(promise, signal) {
  if (!signal) return promise.then((value) => ({ kind: 'settled', value }));
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      fn(arg);
    };
    const onAbort = () => finish(resolve, { kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(resolve, { kind: 'settled', value }),
      (err) => finish(reject, err),
    );
  });
}

function dispatchDisabled() {
  return text({
    error: 'worker dispatch is disabled for this session (set via dsh_worker_config). Report this to the user instead of doing the task yourself.',
  });
}

async function resolveMode() {
  if (sessionConfig.mode === 'standalone') return 'standalone';
  const up = await hubAvailable();
  if (sessionConfig.mode === 'hub' && !up) throw new Error('session mode is "hub" but the DSH workers hub is not reachable');
  return up ? 'hub' : 'standalone';
}

server.registerTool('dsh_run_worker', {
  title: 'Run DSH worker (blocking)',
  description: 'Run one DSH (DeepSeek Harness) coding agent task and block until it finishes. Tier guidance: flash for mechanical, well-scoped work (single-file edits, lookups, formatting); pro for multi-file changes, debugging, and design judgment. The task string must be self-contained: the worker has zero conversation context, so include absolute paths, exact acceptance criteria, and constraints. Set worker="agy" or "grok" only when the user explicitly asks for that CLI, never as a default. Origin-chain recursion is refused. Busy workspaces can queue on supported hubs. allow_concurrent_cwd: true is read-only fan-out and requires role="reviewer" (hub mode).',
  inputSchema: {
    task: z.string().describe('Full task description for the worker, self-contained'),
    tier: tierSchema,
    effort: effortSchema,
    worker: workerSchema,
    cwd: z.string().optional().describe('Workspace directory for the worker. Relative paths resolve against the caller\'s current workspace; "." or "current" mean the current workspace. Omit for the current workspace.'),
    timeout_seconds: z.number().int().positive().max(7200).optional(),
    allow_concurrent_cwd: allowConcurrentCwdSchema,
    queue_if_busy: queueIfBusySchema,
    budget: budgetSchema,
    idempotency_key: idempotencyKeySchema,
    role: roleSchema,
    isolation: isolationSchema,
  },
}, async ({ task, tier, effort, worker, cwd, timeout_seconds, allow_concurrent_cwd, queue_if_busy, budget, idempotency_key, role, isolation }, extra) => {
  if (!sessionConfig.enabled) return dispatchDisabled();
  const workDir = resolveWorkerCwd(cwd);
  const e = effort ?? sessionConfig.default_effort;
  const timeout = timeout_seconds ?? sessionConfig.default_timeout_seconds;
  const depthLimit = depthLimitNow();
  if (idempotency_key !== undefined) {
    const prior = await findIdempotentJob(idempotency_key, { withResult: true });
    if (prior) return text(prior);
  }

  // CLI profile dispatch: worker= names a profile and bypasses the
  // hub/standalone tier logic entirely (no tier policy, no escalation — the
  // profile pins backend×model×effort). Calls without worker= are untouched.
  if (worker) {
    const gated = cliOptionGate({ role, allow_concurrent_cwd, isolation, budget });
    if (gated) return gated;
    const profile = resolveProfile(worker); // throws listing the available profile names
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: profile.backend, cwd: workDir, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) return originRefusal(origin);
    let job;
    try {
      job = await startCliJob({ worker, task, idempotencyKey: idempotency_key, cwd: workDir, timeoutMs: timeout * 1000, source: ORCHESTRATOR, effort, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd });
      localIdempotency.set(idempotency_key, job.id);
    } catch (err) {
      if (err instanceof CwdLockError) return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
      throw err;
    }
    const waited = await waitAbortable(waitJob(job.id, timeout * 1000), extra?.signal);
    if (waited.kind === 'aborted') return text({ ...jobView(job), detached: true, note: 'the caller cancelled the wait; the worker is still running — poll dsh_worker_result or stop it with dsh_worker_cancel' });
    const view = jobView(job, { withResult: true });
    if (view.status === 'running') return text({ ...view, note: `still running after ${timeout}s; poll with dsh_worker_result` });
    return text(view);
  }

  // Isolation is resolved ONCE for the whole dispatch, lazily after the
  // capability gate passes: an escalation retry reuses the same worktree
  // instead of creating a second orphan branch, and a dispatch refused by the
  // gate never creates one in the first place.
  let isolated = null;
  let anyRunStarted = false;
  const dropWorktree = () => {
    // Never delete a worktree a run already used: its partial changes are the
    // user's evidence to inspect/merge. Only an unused one is cleaned up.
    if (anyRunStarted || !isolated?.worktree) return;
    try { discardWorktree(isolated.worktree); } catch { /* best effort */ }
    isolated = null;
  };

  const runOnce = async (t, key) => {
    const mode = await resolveMode();
    const gated = roleGate({ role, allow_concurrent_cwd, backend: mode });
    if (gated) return { refusal: gated };
    try { isolated ??= await resolveDispatchIsolation(workDir, isolation, mode); }
    catch (err) { return { refusal: text({ error: err?.message ?? String(err), rejected_by: 'isolation' }) }; }
    const dispatchCwd = isolated.cwd;
    if (mode === 'hub') {
      const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'hub', cwd: dispatchCwd, source: ORCHESTRATOR, depthLimit });
      if (!origin.ok) { dropWorktree(); return { refusal: originRefusal(origin) }; }
      const { job: spawned, failure } = await spawnOnHub({
        ...isolated, key, origin: origin.origin, dropWorktree, allowConcurrent: !!allow_concurrent_cwd,
        task, tier: t, effort: e, timeout, budget, role, queueIfBusy: queue_if_busy,
      });
      if (failure) return { refusal: text(failure), pending: failure.kind === 'pending-dispatch' ? failure : undefined };
      anyRunStarted = true;
      // An escalation must use the tree that already contains the flash edits.
      if (isolated?.isolation === 'worktree') isolated = { cwd: spawned.cwd, worktree: spawned.worktree };
      // The hub client slices this wait internally; a single request that
      // waits minutes would be cut by undici's 300 s header timeout and
      // reported as a bare "fetch failed" while the job kept running.
      let got;
      try { got = await waitAbortable(hub.get(spawned.id, timeout), extra?.signal).then((w) => {
        if (w.kind === 'aborted') throw Object.assign(new Error('caller cancelled the wait'), { code: 'ABORTED_WAIT' });
        return w.value;
      }); }
      catch (err) {
        // The caller went away mid-wait. The worker is a visible DSH session,
        // so report the id instead of pretending the dispatch failed.
        if (err?.code === 'ABORTED_WAIT') return { view: { ...spawned, detached: true, note: 'the caller cancelled the wait; the worker is still running — poll dsh_worker_result or stop it with dsh_worker_cancel' } };
        // The worker did start; losing its id to a transient poll failure
        // would orphan a running job. Return the spawn claim plus the error.
        const failure = dispatchFailure(err, { jobId: spawned.id, idempotencyKey: spawned.idempotency_key ?? key });
        return { view: { ...spawned, ...failure, note: `spawned (job ${spawned.id}), but the status poll failed: ${failure.error}; poll with dsh_worker_result`, poll_error: failure.error } };
      }
      attachOrigin(got, spawned.id);
      if (spawned.duplicate) got.duplicate = true;
      if (hubViewTerminal(got)) releaseCwdLockByJobId(spawned.id);
      return { view: got };
    }
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'standalone', cwd: dispatchCwd, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) { dropWorktree(); return { refusal: originRefusal(origin) }; }
    let job;
    try {
      job = await startJob({ task, idempotencyKey: key, worktree: isolated.worktree, tier: t, effort: e, cwd: dispatchCwd, timeoutMs: timeout * 1000, source: ORCHESTRATOR, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd, budget, ...bindingForTier(t) });
      localIdempotency.set(idempotency_key, job.id);
      anyRunStarted = true;
    } catch (err) {
      if (err instanceof CwdLockError) { dropWorktree(); return { refusal: text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder }) }; }
      dropWorktree();
      throw err;
    }
    const waited = await waitAbortable(waitJob(job.id, timeout * 1000), extra?.signal);
    const wt = isolated?.worktree === undefined ? {} : { worktree: isolated.worktree };
    if (waited.kind === 'aborted') return { view: { ...jobView(job), ...wt, detached: true, note: 'the caller cancelled the wait; the worker is still running — poll dsh_worker_result or stop it with dsh_worker_cancel' } };
    return { view: { ...jobView(job, { withResult: true }), ...wt } };
  };

  const firstTier = applyTierPolicy(tier);
  let res = await runOnce(firstTier, idempotency_key);
  if (res.refusal) return res.refusal;
  let job = res.view;
  if (job.status === 'running') return text({ ...job, note: job.note ?? `still running after ${timeout}s; poll with dsh_worker_result` });

  // Escalate on evidence, not prediction: a failed flash run retries once on
  // pro — unless the policy pins the tier to flash.
  if (job.status === 'failed' && !job.recovery && !job.duplicate && sessionConfig.escalate_on_failure
      && firstTier === 'flash' && sessionConfig.tier_policy !== 'flash-only') {
    const firstError = job.error ?? job.stopReason ?? 'unknown failure';
    // A deliberate second attempt needs its own key. Racing callers for the
    // same flash job must still converge on a single pro attempt.
    res = await runOnce('pro', `escalate-${job.id}`);
    if (res.pending) return text({ ...res.pending, flash_failure: String(firstError).slice(0, 200) });
    if (res.refusal) {
      const refusal = res.refusal?.content?.[0]?.text ?? String(res.refusal);
      return text({
        error: 'escalation refused after flash failure',
        flash_failure: String(firstError).slice(0, 200),
        escalation_refused: refusal,
        ...(isolated?.worktree === undefined ? {} : { worktree: isolated.worktree }),
      });
    }
    job = res.view;
    if (job.status === 'running') return text({ ...job, escalated: true, note: `escalated to pro, still running after ${timeout}s; poll with dsh_worker_result` });
    return text({ ...job, escalated: true, flash_failure: String(firstError).slice(0, 200) });
  }
  return text(job);
});

server.registerTool('dsh_worker_probe', {
  title: 'Probe a configured worker model route',
  description: 'Explicitly test one DSH-configured provider/model with a small no-op tool-call request. Requires the hub. Does not start a worker, touch files, or change bindings; it may consume one model request. A listed provider is not proof of agent/tool support. Results are observations at checked_at, not a permanent capability guarantee.',
  inputSchema: { tier: z.enum(['flash', 'pro']).optional(), provider: z.string().optional(), model: z.string().optional() },
}, async ({ tier, provider, model }) => {
  if (!(await hubAvailable())) return text({ status: 'hub_unavailable', tool_call_verified: false });
  const t = applyTierPolicy(tier ?? sessionConfig.default_tier);
  const bound = bindingForTier(t);
  const fallback = resolveTierBinding(t, sessionConfig);
  return text(await hub.probe({
    provider: provider?.trim() || bound.provider || fallback.provider,
    model: model?.trim() || bound.model || fallback.model,
  }));
});

server.registerTool('dsh_worker_config', {
  title: 'Session worker configuration',
  description: 'Read or update session-level worker settings: enable/disable dispatch, default tier/effort/timeout, execution mode (auto = prefer hub, hub = require the DSH hub, standalone = never use it), tier policy, failure escalation, and which LLM route each tier dispatches to. Call with no arguments to read. To run workers on a local model (Ollama and the like), configure that provider ONCE in DSH and then name it here with flash_provider/flash_model or pro_provider/pro_model — this plugin never defines providers of its own. available_providers lists what the host has configured (hub mode only); bindings shows what each tier currently resolves to. The output includes worker_profiles — the external-CLI backends (agy, grok) usable via the worker= parameter of dsh_run_worker / dsh_spawn_worker — and origin, the inherited worker→worker dispatch chain with its depth limit. Session-only.',
  inputSchema: {
    enabled: z.boolean().optional().describe('false = refuse all worker dispatch this session'),
    default_tier: z.enum(['flash', 'pro']).optional(),
    default_effort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    mode: z.enum(['auto', 'hub', 'standalone']).optional(),
    default_timeout_seconds: z.number().int().positive().max(7200).optional(),
    tier_policy: z.enum(['auto', 'flash-only', 'pro-only']).optional().describe('flash-only / pro-only clamp every dispatch to one tier'),
    escalate_on_failure: z.boolean().optional().describe('retry a failed blocking flash run once on pro'),
    preset_flash: z.string().optional().describe('hub-mode agent preset for flash workers (preset id, or "default")'),
    preset_pro: z.string().optional().describe('hub-mode agent preset for pro workers (preset id, or "default")'),
    flash_provider: z.string().optional().describe('LLM provider route the flash tier dispatches to. Must be a provider DSH already has configured — see available_providers in this tool\'s output. Empty string restores the built-in DeepSeek default. Configure the provider itself in DSH, not here.'),
    flash_model: z.string().optional().describe('Model id for the flash tier, as that provider names it (e.g. a local Ollama model). Empty string restores the default.'),
    pro_provider: z.string().optional().describe('LLM provider route the pro tier dispatches to. Same rules as flash_provider.'),
    pro_model: z.string().optional().describe('Model id for the pro tier. Empty string restores the default.'),
    origin_depth_limit: z.number().int().min(1).max(32).optional().describe('Max worker→worker origin-chain depth (default 3). Deeper dispatches are refused to stop recursive self-amplification; raise only for deliberate deep delegation.'),
    reset: z.boolean().optional().describe('true = restore all defaults first'),
  },
}, async ({ reset, ...patch }) => {
  if (reset) {
    const defaults = Object.fromEntries(SESSION_KEYS.map((key) => [key, globalDefaults[key]]));
    Object.assign(sessionConfig, defaults, { enabled: true, origin_depth_limit: DEFAULT_ORIGIN_DEPTH_LIMIT });
    sessionOverrides.clear();
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      sessionConfig[k] = v;
      sessionOverrides.add(k);
    }
  }
  const reachable = await hubAvailable();
  // Only the hub can enumerate the host's LLM routes (this process has no
  // ctx.llm), so in standalone mode the list is honestly absent rather than
  // empty — "we cannot see them" is not "there are none".
  const available = reachable ? (await hub.providers()).providers : null;
  const bindings = describeBindings(sessionConfig);
  const custom = Object.entries(bindings).filter(([, b]) => b.custom).map(([tier]) => tier);
  const unknown = available === null
    ? []
    : custom.filter((tier) => !available.some((p) => p.id === bindings[tier].provider));
  const availableModels = available === null
    ? null
    : Object.fromEntries(available.map((p) => [p.id, p.models ?? []]));
  const sessionView = Object.fromEntries(SESSION_KEYS.map((key) => [key, sessionConfig[key]]));
  // config.json seeds new sessions; a running MCP session keeps its in-memory
  // defaults. Surface the mismatch instead of silently dispatching old routes.
  const fileConfig = readGlobalConfig();
  const configDrift = SESSION_KEYS
    .filter((key) => fileConfig[key] !== undefined && JSON.stringify(fileConfig[key]) !== JSON.stringify(sessionConfig[key]))
    .map((key) => ({ key, session: sessionConfig[key], file: fileConfig[key] }));
  return text({
    ...sessionView,
    mcp_version: MCP_VERSION,
    queue_if_busy: fileConfig.queue_if_busy,
    notify_jobs: fileConfig.notify_jobs,
    hub_reachable: reachable,
    ...(configDrift.length === 0 ? {} : {
      config_drift: configDrift,
      config_drift_note: 'config.json differs from this running MCP session. File changes only seed new sessions; restart the host session or set the value here to apply it now.',
    }),
    bindings,
    available_providers: available,
    available_models: availableModels,
    ...(available === null && custom.length > 0
      ? { providers_note: 'The hub is not reachable, so the configured provider ids could not be checked against what DSH actually has. A route DSH does not know will fail at dispatch, not here.' }
      : {}),
    ...(unknown.length > 0
      ? { providers_warning: `DSH has no provider route named ${unknown.map((t) => JSON.stringify(bindings[t].provider)).join(', ')} (bound to: ${unknown.join(', ')}). Configure it in DSH first, or these dispatches will fail.` }
      : {}),
    ...(custom.length > 0
      ? { route_caveat: 'Appearing in available_providers only means an adapter is registered, NOT that it can run a worker. Measured: a route registered purely to re-route another provider fails a dispatch with "registration.adapter.prepareCall is not a function". Nor does DSH report tool-calling support anywhere, and a worker that cannot call tools returns prose and touches no files. A tier bound to a custom route is therefore UNVERIFIED until you call dsh_worker_probe for the configured route; the probe observes one request and is not a permanent capability guarantee.' }
      : {}),
    worker_profiles: listProfiles(),
    origin: { chain: INHERITED_ORIGIN.chain, depth: INHERITED_ORIGIN.depth, depth_limit: depthLimitNow() },
  });
});

server.registerTool('dsh_spawn_worker', {
  title: 'Spawn DSH worker (async)',
  description: 'Start a DSH (DeepSeek Harness) coding agent in the background and return immediately with a job id — use it to fan out several workers in parallel. The spawn response carries claims, not results: always fetch each job\'s final result later with dsh_worker_result. Same tier guidance as dsh_run_worker: flash for mechanical, well-scoped work, pro for multi-file changes and debugging. The task string must be self-contained (absolute paths, acceptance criteria, constraints) — the worker sees nothing of your conversation. worker="agy" or "grok" only when the user explicitly asks for that CLI, never a default. Origin-chain recursion is refused. Busy workspaces can queue on supported hubs. allow_concurrent_cwd: true is read-only fan-out and requires role="reviewer" (hub mode).',
  inputSchema: {
    task: z.string().describe('Full task description for the worker, self-contained — the worker has no conversation context, so include absolute paths, acceptance criteria and constraints'),
    tier: tierSchema,
    effort: effortSchema,
    worker: workerSchema,
    cwd: z.string().optional().describe('Workspace directory for the worker. Relative paths resolve against the caller\'s current workspace; "." or "current" mean the current workspace. Omit for the current workspace.'),
    allow_concurrent_cwd: allowConcurrentCwdSchema,
    queue_if_busy: queueIfBusySchema,
    lease_seconds: z.number().int().min(60).max(3600).optional().describe('Opt-in dispatcher lease; expires if the caller stops polling'),
    budget: budgetSchema,
    idempotency_key: idempotencyKeySchema,
    role: roleSchema,
    isolation: isolationSchema,
  },
}, async ({ task, tier, effort, worker, cwd, allow_concurrent_cwd, queue_if_busy, lease_seconds, budget, idempotency_key, role, isolation }) => {
  if (!sessionConfig.enabled) return dispatchDisabled();
  const workDir = resolveWorkerCwd(cwd);
  const depthLimit = depthLimitNow();
  if (idempotency_key !== undefined) {
    const prior = await findIdempotentJob(idempotency_key);
    if (prior) return text(prior);
  }
  // This tool starts the job and returns immediately, so the cap is the
  // session default (there is no per-call timeout_seconds in its schema).
  const timeout = sessionConfig.default_timeout_seconds;
  if (worker) {
    // CLI profile dispatch; no hub/standalone involvement, no tier policy.
    const gated = cliOptionGate({ role, allow_concurrent_cwd, isolation, budget });
    if (gated) return gated;
    const profile = resolveProfile(worker);
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: profile.backend, cwd: workDir, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) return originRefusal(origin);
    try {
      const job = await startCliJob({ worker, task, idempotencyKey: idempotency_key, cwd: workDir, timeoutMs: timeout * 1000, source: ORCHESTRATOR, effort, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd });
      localIdempotency.set(idempotency_key, job.id);
      return text(jobView(job));
    } catch (err) {
      if (err instanceof CwdLockError) return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
      throw err;
    }
  }
  const t = applyTierPolicy(tier);
  const e = effort ?? sessionConfig.default_effort;
  const mode = await resolveMode();
  const gated = roleGate({ role, allow_concurrent_cwd, backend: mode });
  if (gated) return gated;
  let isolated;
  try { isolated = await resolveDispatchIsolation(workDir, isolation, mode); }
  catch (err) { return text({ error: err?.message ?? String(err), rejected_by: 'isolation' }); }
  const dispatchCwd = isolated.cwd;
  const dropWorktree = () => {
    if (!isolated.worktree) return;
    try { discardWorktree(isolated.worktree); } catch { /* best effort */ }
  };
  if (mode === 'hub') {
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'hub', cwd: dispatchCwd, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) { dropWorktree(); return originRefusal(origin); }
    const { job, failure } = await spawnOnHub({
      ...isolated, key: idempotency_key, origin: origin.origin, dropWorktree, allowConcurrent: !!allow_concurrent_cwd,
      task, tier: t, effort: e, timeout, budget, role, lease: lease_seconds, queueIfBusy: queue_if_busy,
    });
    return text(failure ?? job);
  }
  const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'standalone', cwd: dispatchCwd, source: ORCHESTRATOR, depthLimit });
  if (!origin.ok) { dropWorktree(); return originRefusal(origin); }
  try {
    const job = await startJob({ task, idempotencyKey: idempotency_key, worktree: isolated.worktree, tier: t, effort: e, cwd: dispatchCwd, timeoutMs: timeout * 1000, source: ORCHESTRATOR, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd, budget, ...bindingForTier(t) });
    localIdempotency.set(idempotency_key, job.id);
    return text({ ...jobView(job), ...(isolated.worktree === undefined ? {} : { worktree: isolated.worktree }) });
  } catch (err) {
    if (err instanceof CwdLockError) { dropWorktree(); return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder }); }
    dropWorktree();
    throw err;
  }
});


server.registerTool('dsh_worker_status', {
  title: 'DSH worker status',
  description: 'List worker progress, workspace locks and unresolved dispatches. Use active_only for routine checks. Lost replies are matched against live jobs and retained history.',
  inputSchema: {
    active_only: z.boolean().optional().describe('Omit settled jobs and event logs. Keep running, queued, stopping and needs_input jobs, locks, and dispatch receipts recovered during this check.'),
    release_pending: z.string().min(1).optional().describe('Only after confirming the hub did not accept a pending-dispatch, pass its idempotency_key to release the reservation. Leaves worktrees untouched.'),
  },
}, async ({ release_pending, active_only }) => {
  const hubUp = await hubAvailable();
  // null means "the list did not arrive" (hub down or the fetch failed); []
  // means the hub answered and has no jobs. Only the latter may release locks:
  // a down hub says nothing about whether its jobs still run.
  // A continuation can acquire a new job id while list() is in flight.
  // An older snapshot cannot prove that the new job is missing.
  const observedLocks = getCwdLocks();
  // Older MCP-managed locks and lost receipts require the complete snapshot
  // for reconciliation, even when the caller only wants active rows.
  const activeOnly = active_only && !pendingDispatches.size && !observedLocks.some(l => l.holder?.mode === 'hub');
  const remote = hubUp ? await hub.list({ summary: active_only, activeOnly }).catch(() => null) : null;
  // Only an actual array is an authoritative answer. A hub that answered 200
  // without a jobs field yields undefined, which must not be converted to []
  // and then treated as "the hub has no jobs" (that would release every lock).
  const arrived = Array.isArray(remote);
  const remoteJobs = arrived ? remote : [];
  const recovered = reconcilePending(remoteJobs);
  if (arrived && !activeOnly) {
    // Only a full live list can confirm a workspace is free.
    for (const jobId of settledHubLockIds(remoteJobs, observedLocks)) releaseCwdLockByJobId(jobId);
  }
  for (const j of remoteJobs) attachOrigin(j, j.id);
  const local = listJobs().map((j) => jobView(j));
  // /jobs merges the hub shard with every MCP shard, including this same
  // process's mcp-<pid>.json. Showing those rows twice (remote + local) is
  // confusing and makes the panel count a job as two workers.
  const localIds = new Set(local.map((j) => j.id));
  const remoteOnly = remoteJobs.filter((j) => !localIds.has(j?.id));
  const pending = [];
  for (const request of pendingDispatches) {
    if (request.key === release_pending) {
      request.lock?.release();
      pendingDispatches.delete(request);
      pending.push({ kind: 'pending-dispatch', status: 'released', idempotency_key: request.key, cwd: request.cwd, worktree: request.worktree });
    } else pending.push(request.view);
  }
  const locks = getCwdLocks().map((l, i) => ({
    kind: 'cwd-lock',
    id: `cwd-lock-${i + 1}`,
    cwd: l.cwd,
    holder: l.holder,
    note: 'A worker holds this workspace. New writers must queue or wait for it to be released.',
  }));
  // A newly matched receipt belongs in this reply even if it already settled.
  const rows = [...remoteOnly, ...local];
  for (const job of recovered) {
    if (!job.from_history) continue;
    const index = rows.findIndex(row => row.id === job.id);
    if (index === -1) rows.push(job);
    else rows[index] = job;
  }
  const shown = active_only ? rows.filter(j => activeJob(j) || recovered.includes(j)) : rows;
  if (active_only) for (const job of shown) delete job.events; // older hubs may ignore summary
  return text([...shown, ...locks, ...pending]);
});

server.registerTool('dsh_worker_result', {
  title: 'DSH worker result',
  description: 'Fetch the final result of a worker job, optionally waiting up to wait_seconds. Always call this for spawned jobs: the dsh_spawn_worker response returns only the job id and status claims, never the result. After restart, retained results have from_history=true and result_truncated indicates whether the stored answer was clipped.',
  inputSchema: {
    job_id: z.string(),
    wait_seconds: z.number().int().min(0).max(7200).default(0).describe('0 = return current state immediately'),
  },
}, async ({ job_id, wait_seconds }, extra) => {
  const saved = () => archivedJob(readHistoryRecord(job_id));
  if (job_id.startsWith('hub-')) {
    if (!(await hubAvailable())) return text(saved() ?? { job_id, error: 'hub not reachable' });
    let view;
    try {
      const waited = await waitAbortable(hub.get(job_id, wait_seconds), extra?.signal);
      if (waited.kind === 'aborted') return text({ job_id, detached: true, note: 'the caller cancelled the wait; the job is unchanged — poll again with dsh_worker_result' });
      view = waited.value;
    } catch (err) {
      return text(saved() ?? { job_id, error: err.message, hint: 'Check dsh_worker_status or poll dsh_worker_result again with this job_id.' });
    }
    if (view && view.id) {
      reconcilePending([view]);
      attachOrigin(view, view.id);
      if (hubViewTerminal(view)) releaseCwdLockByJobId(job_id);
    }
    return text(view);
  }
  if (!getJob(job_id)) return text(saved() ?? { error: `no such job: ${job_id}` });
  if (wait_seconds > 0) {
    const waited = await waitAbortable(waitJob(job_id, wait_seconds * 1000), extra?.signal);
    if (waited.kind === 'aborted') return text({ job_id, detached: true, note: 'the caller cancelled the wait; the job is unchanged — poll again with dsh_worker_result' });
    return text(jobView(waited.value, { withResult: true }));
  }
  const job = await waitJob(job_id, 1);
  return text(jobView(job, { withResult: true }));
});


server.registerTool('dsh_worker_watch', {
  title: 'Follow a DSH worker live',
  description: 'Return the next slice of a running worker live events: tool calls (with their arguments), tool results, assistant text, step boundaries, as they happen. Call it repeatedly with the returned cursor to narrate real progress to the user instead of guessing. Blocks up to wait_seconds while waiting for something to happen. Hub mode only.',
  inputSchema: {
    job_id: z.string(),
    after: z.number().int().min(0).default(0).describe('Cursor from the previous response; 0 starts from the earliest retained event'),
    wait_seconds: z.number().int().min(0).max(120).default(30).describe('How long to wait for new events before returning an empty slice'),
  },
}, async ({ job_id, after, wait_seconds }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable; live events are only available in hub mode' });
  try {
    return text(await hub.events(job_id, after, wait_seconds));
  } catch (err) {
    return text({ error: err?.message ?? String(err) });
  }
});

server.registerTool('dsh_worker_log', {
  title: 'Read a DSH worker event log',
  description: 'Return the bounded live log of one worker job: step/tool/text/turn events retained by the hub. For a settled job this is its durable in-memory log until the job is pruned; use dsh_worker_result for the final answer.',
  inputSchema: {
    job_id: z.string(),
    limit: z.number().int().min(1).max(200).default(80).describe('Maximum number of recent events to return'),
  },
}, async ({ job_id, limit }) => {
  if (job_id.startsWith('hub-')) {
    if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
    try {
      const result = await hub.log(job_id);
      return text({ job_id, job: result.job, log: result.log.slice(-limit) });
    } catch (err) { return text({ error: err?.message ?? String(err) }); }
  }
  const job = getJob(job_id);
  if (!job) return text({ error: `no such job: ${job_id}` });
  return text({ job_id, job: jobView(job, { withResult: true }), log: (job.events ?? []).slice(-limit) });
});

server.registerTool('dsh_worker_diff', {
  title: 'Show what a worker changed',
  description: 'Read the per-turn file-change summary of a hub worker job (from the host workspaceChanges service): changed files, added/deleted lines. With index, return the unified diff of one listed file. Jobs run by an older host without workspaceChanges report available=false with a reason.',
  inputSchema: {
    job_id: z.string(),
    index: z.number().int().min(0).optional().describe('When set, return the diff of the file at this index in changed_files.files'),
  },
}, async ({ job_id, index }) => {
  if (!job_id.startsWith('hub-')) return text({ error: 'change summaries are only available for hub jobs' });
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try {
    if (index === undefined) {
      const view = await hub.get(job_id, 0);
      return text({ job_id, changed_files: view?.changed_files ?? null, changes_seq: view?.changes_seq ?? null, note: view?.changed_files ? undefined : 'no workspace change summary recorded yet (it is written at the end of each turn)' });
    }
    return text({ job_id, index, ...(await hub.diff(job_id, index)) });
  } catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_worker_inbox', {
  title: 'Inspect, edit or clear a running worker inbox',
  description: 'Inspect the pending inbox of a RUNNING hub worker (messages queued for the next step or next turn, with their delivery status), or withdraw/edit/clear messages that have not been claimed yet. Hub worker jobs only: standalone and external CLI workers have no native inbox. action="list" (default) returns next_step/next_turn; action="withdraw" removes one pending message by message_id; action="edit" replaces the text of one pending message; action="clear" empties both queues in one call. Once a message is claimed by a step it can no longer be withdrawn.',
  inputSchema: {
    job_id: z.string(),
    action: z.enum(['list', 'withdraw', 'edit', 'clear']).default('list').describe('list = show pending inbox; withdraw = remove a pending message; edit = replace its text; clear = remove every pending message'),
    message_id: z.string().optional().describe('Message id for withdraw/edit (from a previous dsh_worker_message or the inbox list)'),
    message: z.string().min(1).max(16000).optional().describe('New text for action="edit"'),
  },
}, async ({ job_id, action, message_id, message }) => {
  if (!job_id.startsWith('hub-')) return text({ error: 'the inbox is only available for hub jobs' });
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try {
    if (action === 'withdraw') {
      if (!message_id) return text({ error: 'message_id is required for action="withdraw"' });
      return text(await hub.withdraw(job_id, message_id));
    }
    if (action === 'clear') return text(await hub.clearInbox(job_id));
    if (action === 'edit') {
      if (!message_id) return text({ error: 'message_id is required for action="edit"' });
      if (!message) return text({ error: 'message is required for action="edit"' });
      return text(await hub.editInbox(job_id, message_id, message));
    }
    return text(await hub.inbox(job_id));
  } catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_worker_history', {
  title: 'Query persisted worker history',
  description: 'Read the durable worker-task history (every terminal job, across restarts) with optional filters and pagination, plus aggregate stats. Use it to find a previous job id, review what ran before, or inspect past results. Live jobs are read with dsh_worker_status instead.',
  inputSchema: {
    tier: z.enum(['flash', 'pro']).optional().describe('Filter by tier'),
    status: z.string().optional().describe('Filter by terminal status (done, failed, cancelled, needs_input)'),
    source: z.string().optional().describe('Filter by source (orchestrator id)'),
    q: z.string().optional().describe('Search by title, job or session id, task, directory, project or model'),
    project: z.string().optional().describe('Exact project name from stats.byProject'),
    project_id: z.string().optional().describe('Exact project key from stats.byProject[].project_id'),
    idempotency_key: z.string().optional().describe('Exact dispatch key, including across restarts'),
    model: z.string().optional(),
    from: z.string().optional().describe('Inclusive start time (ISO 8601)'),
    to: z.string().optional().describe('Exclusive start time (ISO 8601)'),
    sessionId: z.string().optional().describe('Return one session in chronological order, including continued_from links'),
    limit: z.number().int().min(1).max(500).default(50).describe('Maximum records to return'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset (newest first)'),
  },
}, async (filter) => {
  try {
    return text(readHistory({ ...filter, includeStats: true }));
  } catch (err) { return text({ error: err?.message ?? String(err) }); }
});

function gitOperationError(err) {
  return text({ error: err?.message ?? String(err), ...(err.holder && { rejected_by: 'cwd-lock', holder: err.holder }) });
}

server.registerTool('dsh_worker_worktree', {
  title: 'List or remove worker git worktrees',
  description: 'List git worktrees of a repository or remove one created by an isolation="worktree" dispatch. action="list" (default) lists worktrees under a cwd; action="remove" asks Git to remove the matching dsh/ worktree (force) and optionally its branch. Locked trees are kept. Use the worktree fields reported in a dispatch result to merge or discard isolated work.',
  inputSchema: {
    action: z.enum(['list', 'remove']).default('list').describe('list = show worktrees of the repo containing cwd; remove = delete one worktree'),
    cwd: z.string().optional().describe('Repository directory for action="list" (defaults to the current workspace)'),
    path: z.string().optional().describe('Worktree path to remove (action="remove")'),
    branch: z.string().optional().describe('Branch to delete with the worktree (action="remove", default true when known)'),
    repository_root: z.string().optional().describe('Source repository root (optional for action="remove")'),
  },
}, async ({ action, cwd, path, branch, repository_root }) => {
  try {
    if (action === 'remove') {
      if (!path) return text({ error: 'path is required for action="remove"' });
      return text({ ok: true, ...removeWorktree({ path, branch, repository_root }) });
    }
    const dir = resolveWorkerCwd(cwd);
    return text({ ok: true, cwd: dir, worktrees: listWorktrees(dir) });
  } catch (err) { return gitOperationError(err); }
});

server.registerTool('dsh_worker_message', {
  title: 'Steer, interrupt, queue or inject a message into a running DSH worker',
  description: 'Reach a RUNNING hub worker without starting a new dispatch. Hub worker jobs only: standalone and external CLI workers have no native inbox. mode="steer" (default) queues the text for the next step boundary, so the worker keeps the work it already did. mode="interrupt" aborts the active turn immediately and then delivers the text, for when the worker is heading the wrong way and a step boundary is too late. mode="queue" runs the text as a separate next turn after the current work settles. mode="inject" inserts the text for the next step boundary without waking an idle driver. position="front" puts the message before already-pending messages of the same queue (steer/queue/inject). The session survives all modes: dsh_worker_continue can follow up afterwards. Use dsh_worker_continue for work that has already settled.',
  inputSchema: {
    job_id: z.string(),
    message: z.string().min(1).max(16000),
    mode: z.enum(['steer', 'interrupt', 'queue', 'inject']).optional().describe('steer = fold into the current turn at the next step boundary (default); interrupt = abort the active turn now, then deliver; queue = run as a separate next turn after the current work settles; inject = add to the next step boundary without waking an idle driver.'),
    position: z.enum(['back', 'front']).optional().describe('back (default) appends to the queue; front puts the message ahead of already-pending messages in the same queue (steer/queue/inject only).'),
    client_message_id: z.string().min(1).max(200).optional().describe('Optional idempotency key for this message: resending with the same id returns duplicate=true instead of delivering twice.'),
  },
}, async ({ job_id, message, mode, client_message_id, position }) => {
  if (!job_id.startsWith('hub-')) return text({ error: 'live messages (steer/queue/inject) are only supported for hub worker jobs' });
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try {
    return text(await hub.message(job_id, message, mode, client_message_id, position));
  } catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_worker_continue', {
  title: 'Continue a settled DSH worker',
  description: 'Continue a settled hub worker in the SAME DSH session, preserving its conversation context. Creates a new job with continued_from set to the previous job. Use dsh_worker_message instead while the worker is still running.',
  inputSchema: {
    job_id: z.string(),
    text: z.string().min(1),
    timeout_seconds: z.number().int().positive().max(7200).optional(),
    role: roleSchema.describe('Omit to inherit the parent role. Choose reviewer for read-only work. An explicit developer request from a reviewer requires an already authorized writable session on the same host and never grants new permissions.'),
    idempotency_key: idempotencyKeySchema.describe('Retry with the same job_id, role and key. Use a new key for a new instruction or role change.'),
  },
}, async ({ job_id, text: instruction, timeout_seconds, idempotency_key, role }) => {
  if (!sessionConfig.enabled) return dispatchDisabled();
  if (!job_id.startsWith('hub-')) return text({ error: 'continuing is only supported for hub jobs' });
  try {
    if (idempotency_key !== undefined) {
      const prior = await findIdempotentJob(idempotency_key, { previousId: job_id, role });
      if (prior) return text(prior);
    } else {
      // Without a key the parent is the only way to recognize a lost receipt.
      const pending = [...pendingDispatches].find((p) => p.previousId === job_id);
      if (pending) return text(pending.view);
    }
    if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
    let before;
    let fromHistory = false;
    try {
      before = await hub.get(job_id, 0);
    } catch (err) {
      // The hub only knows the jobs of its current process. A job from a
      // previous run (or one pruned after its retention window) is still in
      // history.jsonl: read its workspace and route metadata from there so
      // the hub can resume the original DSH session cold.
      if (err?.status !== 404 || !/no such job/i.test(String(err?.message ?? ''))) throw err;
      const record = readHistoryRecord(job_id);
      if (!record) throw err;
      fromHistory = true;
      before = { ...record, disposing: false, workspaceHeld: false };
    }
    if (before?.status === 'running') return text({ error: 'worker is running: use dsh_worker_message to steer it' });
    if (before?.disposing) return text({ error: 'worker is still disposing' });
    if (!before?.cwd || before.id !== job_id) return text({ error: fromHistory ? 'the historical job has no recorded workspace; cannot reserve its cwd' : 'hub did not identify the worker workspace' });
    // Older Hubs silently ignore a role change, including a request for read-only review.
    if (role && role !== (before.role ?? 'developer') && !hubSupportsContinueRole()) {
      return text({ error: 'This Hub cannot change a continuation role. Update the adapter and restart DSH.', rejected_by: 'role' });
    }
    const cwd = resolveWorkerCwd(before.cwd);
    const { job, failure } = await dispatchToHub({
      cwd, previous: before, role, key: idempotency_key ?? `continue-${randomUUID()}`,
    }, (options) => hub.continue(job_id, instruction, timeout_seconds, options));
    return text(failure ?? job);
  } catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_worker_cancel', {
  title: 'Cancel DSH worker',
  description: 'Cancel a running worker job and release its cwd lock. Uses the host native agent.cancel() first, so the DSH session stays alive for dsh_worker_continue; it falls back to disposing the runtime only if the host lacks native cancel or the agent does not become idle within 10s.',
  inputSchema: { job_id: z.string() },
}, async ({ job_id }) => {
  if (job_id.startsWith('hub-')) {
    if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
    const view = await hub.cancel(job_id).catch((e) => ({ error: e.message }));
    if (view && view.id) {
      attachOrigin(view, view.id);
      if (hubViewTerminal(view)) releaseCwdLockByJobId(job_id);
    }
    return text(view);
  }
  if (!getJob(job_id)) return text({ error: `no such job: ${job_id}` });
  return text(jobView(await cancelJob(job_id), { withResult: true }));
});

// ---------------------------------------------------------------------------
// Workflow templates (durable multi-step recipes)
// ---------------------------------------------------------------------------

server.registerTool('dsh_workflow_save', {
  title: 'Save a workflow template',
  description: 'Create or update a durable workflow template: a small DAG of worker steps. Each step has an id, a task (may use {{arg}} placeholders), optional depends_on, tier/effort/cwd/timeout_seconds. A template with require_approval=true parks runs until dsh_workflow_approve is called. Requires the hub.',
  inputSchema: {
    template: z.object({
      id: z.string().optional(),
      name: z.string(),
      description: z.string().optional(),
      require_approval: z.boolean().optional(),
      steps: z.array(z.object({
        id: z.string(),
        task: z.string(),
        depends_on: z.array(z.string()).optional(),
        tier: z.enum(['flash', 'pro']).optional(),
        effort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
        cwd: z.string().optional(),
        timeout_seconds: z.number().int().positive().max(7200).optional(),
        role: z.enum(['developer', 'reviewer']).optional(),
        isolation: z.enum(['shared', 'worktree']).optional(),
        budget: budgetSchema,
      })).min(1),
    }),
  },
}, async ({ template }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.workflowSaveTemplate(template)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_workflow_list', {
  title: 'List workflow templates',
  description: 'List saved workflow templates. Requires the hub.',
  inputSchema: {},
}, async () => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  return text(await hub.workflowTemplates().catch((e) => ({ error: e.message })));
});

server.registerTool('dsh_workflow_plan', {
  title: 'Plan a workflow run',
  description: 'Return the topological step order and arg-resolved step definitions for a template without dispatching anything. Requires the hub.',
  inputSchema: { template_id: z.string(), args: z.record(z.any()).optional() },
}, async ({ template_id, args }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.workflowPlan(template_id, args)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_workflow_start', {
  title: 'Start a workflow run',
  description: 'Execute a workflow template step by step in dependency order (each step is a hub worker job). Returns the run journal with per-step status/job_id/result. If the template requires approval and approved is not true, the run parks in awaiting_approval without dispatching; call dsh_workflow_approve. For a running snapshot poll dsh_workflow_status with run_id. Do not start a second run. Requires the hub.',
  inputSchema: {
    template_id: z.string(),
    args: z.record(z.any()).optional(),
    approved: z.boolean().optional(),
  },
}, async ({ template_id, args, approved }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.workflowStart(template_id, args, approved === true)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_workflow_status', {
  title: 'Workflow run status',
  description: 'Read a workflow run journal by id, or list all runs when run_id is omitted. Requires the hub.',
  inputSchema: { run_id: z.string().optional() },
}, async ({ run_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try {
    if (run_id) {
      const run = await hub.workflowRun(run_id);
      return text(run ?? { error: 'no such run: ' + run_id });
    }
    return text(await hub.workflowRuns());
  } catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_workflow_approve', {
  title: 'Approve a parked workflow run',
  description: 'Approve an awaiting_approval run. Poll dsh_workflow_status with run_id while running, without re-sending approval. Requires the hub.',
  inputSchema: { run_id: z.string() },
}, async ({ run_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.workflowApprove(run_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_workflow_resume', {
  title: 'Resume a failed workflow run',
  description: 'Resume a failed, cancelled or interrupted run. Completed steps are kept and interrupted jobs are checked before retrying. Poll dsh_workflow_status with run_id while running. Requires the hub.',
  inputSchema: { run_id: z.string() },
}, async ({ run_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.workflowResume(run_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_workflow_cancel', {
  title: 'Cancel a workflow run',
  description: 'Cancel a running workflow run: its active job is cancelled and pending steps are skipped. Requires the hub.',
  inputSchema: { run_id: z.string() },
}, async ({ run_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.workflowCancel(run_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

// ---------------------------------------------------------------------------
// Git file checkpoints
// ---------------------------------------------------------------------------

server.registerTool('dsh_checkpoint_create', {
  title: 'Create a git checkpoint',
  description: 'Snapshot the working tree of a git repository (tracked changes via git stash create, plus the untracked file list) so a worker run can be rolled back. Returns a checkpoint id; restore it with dsh_checkpoint_restore. Requires the hub.',
  inputSchema: {
    cwd: z.string().describe('Repository directory (or a subdirectory) to snapshot'),
    job_id: z.string().optional().describe('Optional worker job id to associate'),
  },
}, async ({ cwd, job_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.checkpointCreate(resolveWorkerCwd(cwd), job_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_checkpoint_list', {
  title: 'List git checkpoints',
  description: 'List saved checkpoints, optionally filtered to one repository cwd. Requires the hub.',
  inputSchema: { cwd: z.string().optional() },
}, async ({ cwd }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  return text(await hub.checkpoints(cwd ? resolveWorkerCwd(cwd) : undefined).catch((e) => ({ error: e.message })));
});

server.registerTool('dsh_checkpoint_restore', {
  title: 'Restore a git checkpoint',
  description: 'Roll back tracked files and remove new untracked files in the checkpoint directory. Refuses while a worker holds the directory or Git is busy. If HEAD moved, force restores only the recorded directory for subdirectory checkpoints and resets the branch for repository-root checkpoints. Requires the hub.',
  inputSchema: { checkpoint_id: z.string(), force: z.boolean().optional() },
}, async ({ checkpoint_id, force }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.checkpointRestore(checkpoint_id, force === true)); }
  catch (err) { return gitOperationError(err); }
});

server.registerTool('dsh_checkpoint_remove', {
  title: 'Remove a git checkpoint',
  description: 'Delete a checkpoint record and its pinned git ref (does not touch the working tree). Requires the hub.',
  inputSchema: { checkpoint_id: z.string() },
}, async ({ checkpoint_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.checkpointRemove(checkpoint_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_checkpoint_cleanup', {
  title: 'Clean up old git checkpoints',
  description: 'Remove checkpoints older than max_age_days (default 14) and keep at most max (default 50) newest. Requires the hub.',
  inputSchema: {
    max_age_days: z.number().int().positive().optional(),
    max: z.number().int().positive().optional(),
  },
}, async ({ max_age_days, max }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.checkpointCleanup(max_age_days, max)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

// ---------------------------------------------------------------------------
// Periodic dispatch schedules (durable; evaluated by the hub watchdog tick)
// ---------------------------------------------------------------------------

server.registerTool('dsh_schedule_save', {
  title: 'Create or update a dispatch schedule',
  description: 'Create or update a durable schedule that dispatches a worker job automatically: kind=interval with interval_seconds >= 60 (recurring) or kind=once with an ISO `at` timestamp. Updating with an id changes only the supplied fields: omitted name, task, timing and dispatch fields keep their stored values. Persisted by the hub and evaluated on its watchdog tick. Requires the hub.',
  inputSchema: {
    id: z.string().optional().describe('Existing schedule id to update; omit to create'),
    name: z.string().optional().describe('Human-readable schedule name (required when creating)'),
    task: z.string().optional().describe('Task text for each dispatched worker job (required when creating)'),
    kind: z.enum(['interval', 'once']).optional().describe('interval (default when creating) or once; omitted on update keeps the stored kind'),
    interval_seconds: z.number().int().min(60).optional().describe('Recurring interval in seconds (>= 60)'),
    at: z.string().optional().describe('ISO timestamp for kind=once'),
    cwd: z.string().optional(),
    tier: z.enum(['flash', 'pro']).optional(),
    effort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    role: z.enum(['developer', 'reviewer']).optional(),
    budget: budgetSchema,
    enabled: z.boolean().optional(),
  },
}, async (args) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.scheduleSave(args)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_schedule_list', {
  title: 'List dispatch schedules',
  description: 'List durable dispatch schedules with their next/last run and status. Requires the hub.',
  inputSchema: {},
}, async () => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text({ schedules: await hub.schedules() }); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_schedule_delete', {
  title: 'Delete a dispatch schedule',
  description: 'Delete a durable dispatch schedule by id. Requires the hub.',
  inputSchema: { schedule_id: z.string() },
}, async ({ schedule_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.scheduleRemove(schedule_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_schedule_toggle', {
  title: 'Enable or disable a dispatch schedule',
  description: 'Enable or disable a durable dispatch schedule without deleting it. Requires the hub.',
  inputSchema: { schedule_id: z.string(), enabled: z.boolean() },
}, async ({ schedule_id, enabled }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.scheduleToggle(schedule_id, enabled)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_schedule_tick', {
  title: 'Run due dispatch schedules now',
  description: 'Evaluate all enabled schedules and dispatch every one that is due right now. Normally the hub watchdog runs this automatically; call it to run due schedules immediately. Requires the hub.',
  inputSchema: {},
}, async () => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.scheduleTick()); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});


// ---------------------------------------------------------------------------
// Mission task board (durable orchestrator task tracking)
// ---------------------------------------------------------------------------

server.registerTool('dsh_mission_save', {
  title: 'Save a mission',
  description: 'Create or update a durable mission: a titled container for orchestrator tasks tracked across worker dispatches. Requires the hub.',
  inputSchema: {
    mission_id: z.string().optional(),
    title: z.string(),
    description: z.string().optional(),
  },
}, async ({ mission_id, title, description }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.missionSave({ ...(mission_id ? { id: mission_id } : {}), title, description })); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_mission_list', {
  title: 'List missions',
  description: 'List all durable missions. Requires the hub.',
  inputSchema: {},
}, async () => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.missionList()); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_mission_get', {
  title: 'Get a mission',
  description: 'Get one mission with its tasks and progress summary (counts by status, ready tasks). Requires the hub.',
  inputSchema: { mission_id: z.string() },
}, async ({ mission_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.missionGet(mission_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_mission_add_task', {
  title: 'Add a mission task',
  description: 'Add a task to a mission. Tasks may depend on other task ids; a task is ready when all dependencies are done. Requires the hub.',
  inputSchema: {
    mission_id: z.string(),
    subject: z.string(),
    description: z.string().optional(),
    depends_on: z.array(z.string()).optional(),
  },
}, async ({ mission_id, subject, description, depends_on }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.missionAddTask(mission_id, { subject, description, depends_on })); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_mission_update_task', {
  title: 'Update a mission task',
  description: 'Update a task status (pending/in_progress/blocked/done/cancelled), link a worker job id, or append a note. Requires the hub.',
  inputSchema: {
    mission_id: z.string(),
    task_id: z.string(),
    status: z.enum(['pending', 'in_progress', 'blocked', 'done', 'cancelled']).optional(),
    subject: z.string().optional(),
    description: z.string().optional(),
    job_id: z.string().optional(),
    note: z.string().optional(),
  },
}, async ({ mission_id, task_id, status, subject, description, job_id, note }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  const patch = {};
  if (status !== undefined) patch.status = status;
  if (subject !== undefined) patch.subject = subject;
  if (description !== undefined) patch.description = description;
  if (job_id !== undefined) patch.job_id = job_id;
  if (note !== undefined) patch.note = note;
  try { return text(await hub.missionUpdateTask(mission_id, task_id, patch)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_mission_remove', {
  title: 'Remove a mission',
  description: 'Delete a mission and its tasks. Requires the hub.',
  inputSchema: { mission_id: z.string() },
}, async ({ mission_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.missionDelete(mission_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

// ---------------------------------------------------------------------------
// Durable memory, skill notes and event hooks
// ---------------------------------------------------------------------------

server.registerTool('dsh_memory_save', {
  title: 'Save a memory or skill note',
  description: 'Create or update a durable memory (a fact/convention to recall) or skill (a reusable instruction block). Stored under ~/.config/dsh-adapter/memory.json. Requires the hub.',
  inputSchema: {
    id: z.string().optional(),
    kind: z.enum(['memory', 'skill']).optional(),
    name: z.string(),
    content: z.string(),
    tags: z.array(z.string()).optional(),
  },
}, async (args) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.memorySave(args)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_memory_list', {
  title: 'List memories and skills',
  description: 'List durable memory/skill entries, optionally filtered by kind or searched with q. Requires the hub.',
  inputSchema: {
    kind: z.enum(['memory', 'skill']).optional(),
    q: z.string().optional(),
  },
}, async ({ kind, q }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(q ? await hub.memorySearch(q, kind) : await hub.memoryList(kind)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_memory_remove', {
  title: 'Remove a memory or skill',
  description: 'Delete one durable memory/skill entry by id. Requires the hub.',
  inputSchema: { id: z.string() },
}, async ({ id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.memoryRemove(id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_hook_save', {
  title: 'Save an event hook',
  description: 'Create or update a hook that dispatches a follow-up worker job when a job settles (job.settled/job.done/job.failed/job.cancelled). Hook jobs do not trigger other hooks. match filters by status/tier/source/role. Requires the hub.',
  inputSchema: {
    id: z.string().optional(),
    name: z.string(),
    event: z.enum(['job.settled', 'job.done', 'job.failed', 'job.cancelled']).optional(),
    match: z.object({
      status: z.enum(['done', 'failed', 'cancelled', 'needs_input']).optional(),
      tier: z.enum(['flash', 'pro']).optional(),
      source: z.string().optional(),
      role: z.enum(['developer', 'reviewer']).optional(),
    }).optional(),
    task: z.string(),
    cwd: z.string().optional(),
    tier: z.enum(['flash', 'pro']).optional(),
    effort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    role: z.enum(['developer', 'reviewer']).optional(),
    budget: budgetSchema,
    enabled: z.boolean().optional(),
  },
}, async (args) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.hookSave(args)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_hook_list', {
  title: 'List event hooks',
  description: 'List durable event hooks with their last run status. Requires the hub.',
  inputSchema: {},
}, async () => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.hooksList()); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_hook_remove', {
  title: 'Remove an event hook',
  description: 'Delete an event hook by id. Requires the hub.',
  inputSchema: { hook_id: z.string() },
}, async ({ hook_id }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.hookRemove(hook_id)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});

server.registerTool('dsh_hook_toggle', {
  title: 'Enable or disable an event hook',
  description: 'Enable or disable an event hook without deleting it. Requires the hub.',
  inputSchema: { hook_id: z.string(), enabled: z.boolean() },
}, async ({ hook_id, enabled }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
  try { return text(await hub.hookToggle(hook_id, enabled)); }
  catch (err) { return text({ error: err?.message ?? String(err) }); }
});
await server.connect(new StdioServerTransport());
