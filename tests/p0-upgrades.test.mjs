// P0 features from the open-source review:
//   1. hard budget caps (tokens / tool calls / steps) -> job-watchdog budgetProblem
//   2. dispatch idempotency key -> same job, never a second writer
//   3. message delivery ledger + queue mode + client_message_id dedupe
//   4. workspace change summaries and per-file diff

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { budgetProblem } from '../src/job-watchdog.mjs';
import { hubSpawnSpec } from '../src/dispatch-spec.mjs';

const home = mkdtempSync(join(tmpdir(), 'dsh-idempotency-'));
process.env.HOME = process.env.USERPROFILE = home;
test.after(() => rmSync(home, { recursive: true, force: true }));
const { WorkerRegistry } = await import('../src/hub/index.mjs');
const { appendHistory, readHistoryRecord } = await import('../src/history.mjs');
const shard = { publish() {}, writer: 'test' };

function registry(ctxExtra = {}) {
  const ctx = {
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      if (name === 'agentPresets') return undefined;
      return ctxExtra[name];
    },
    sessions: { flush: async () => {} },
    logger: { info() {}, warn() {} },
    ...ctxExtra,
  };
  const r = new WorkerRegistry(ctx, shard);
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 300 });
  return r;
}

test('budgetProblem: no cap means no problem, each cap trips at its threshold', () => {
  assert.equal(budgetProblem({ status: 'running', tokens: { input: 999999, output: 1 }, toolCalls: 999 }), null);
  assert.equal(budgetProblem({ status: 'running', tokens: { input: 600, output: 400 }, budget: { tokens: 1000 } }).kind, 'budget');
  assert.equal(budgetProblem({ status: 'running', tokens: { input: 599, output: 400 }, budget: { tokens: 1000 } }), null);
  assert.equal(budgetProblem({ status: 'running', toolCalls: 5, budget: { tool_calls: 5 } }).kind, 'budget');
  assert.equal(budgetProblem({ status: 'running', step: 3, budget: { max_steps: 3 } }).kind, 'budget');
  assert.equal(budgetProblem({ status: 'done', tokens: { input: 1e9 }, budget: { tokens: 1 } }), null);
});

test('normalizeBudget drops empty/zero caps and keeps positive integers', () => {
  const r = registry();
  assert.equal(r.normalizeBudget(undefined), undefined);
  assert.equal(r.normalizeBudget({ tokens: 0, tool_calls: -1, max_steps: 0 }), undefined);
  assert.deepEqual(r.normalizeBudget({ tokens: '12000', tool_calls: 40.9 }), { tokens: 12000, tool_calls: 40, max_steps: 0 });
});

test('a session event crossing the budget stops the job immediately', async () => {
  const r = registry();
  let disposed = 0;
  const job = {
    id: 'hub-b1', sessionId: 's-b1', status: 'running', events: [], eventSeq: 0,
    turn: 0, step: 0, currentTool: null, toolCalls: 0, tokens: { input: 0, output: 0, reasoning: 0 },
    budget: { tokens: 1000, tool_calls: 0, max_steps: 0 },
    waiters: [], messageLog: [], handle: { dispose: async () => { disposed += 1; } },
  };
  r.jobs.set(job.id, job);
  r.sessionJobs.set(job.sessionId, job);
  r.trackEvent(job.sessionId, { type: 'assistant/message', data: { usage: { inputTokens: 900, outputTokens: 200 } } });
  assert.equal(job.status, 'failed');
  assert.equal(job.failureKind, 'budget');
  assert.match(job.error, /token budget exceeded/);
  assert.equal(disposed, 1);
});

test('dispatch idempotency key returns the original job and does not spawn twice', async () => {
  const r = registry();
  // Short-circuit spawn after the idempotency lookup: a second call with the
  // same key returns the first job object before any work begins.
  const prior = { id: 'hub-idem-1', sessionId: 's-idem', status: 'running', task: 'x', cwd: '/repo' };
  r.jobs.set(prior.id, prior);
  r.idempotency.set('key-1', prior.id);
  const out = await r.spawn({ task: 'x', cwd: '/repo', idempotency_key: 'key-1' });
  assert.equal(out.id, 'hub-idem-1');
  assert.equal(r.jobs.size, 1);
  await assert.rejects(() => r.spawn({ task: 'x', cwd: '/repo', idempotency_key: '' }), /idempotency_key/);
});

test('a retained dispatch key reuses the archived job without registering a second worker', async () => {
  const r = registry();
  appendHistory({ id: 'hub-archived', status: 'done', idempotencyKey: 'retained', result: 'saved' });
  const job = await r.spawn({ task: 'same', idempotency_key: 'retained' });
  assert.equal(job.id, 'hub-archived');
  assert.equal(r.view(job).duplicate, true);
  assert.equal(r.view(job, true).result, 'saved');
  assert.equal(r.jobs.size, 0);
});

test('a missing idempotency job is replaced, not returned stale', async () => {
  const r = registry();
  r.idempotency.set('key-gone', 'hub-gone');
  // Neither a live job nor retained history exists for this key.
  const out = await r.spawn({ task: 'x', cwd: '/repo', idempotency_key: 'key-gone' });
  assert.notEqual(out.id, 'hub-gone');
  assert.equal(r.idempotency.get('key-gone'), out.id);
  assert.equal(r.jobs.has(out.id), true);
});

test('queue mode uses followup and does not cancel; client_message_id dedupes', async () => {
  const r = registry();
  const calls = [];
  const agent = {
    steer: (m) => calls.push(['steer', m]),
    followup: (m) => calls.push(['followup', m]),
    cancel: () => calls.push(['cancel']),
    whenIdle: async () => {},
  };
  const job = { id: 'hub-q', sessionId: 's-q', status: 'running', cwd: '/repo', messages: { delivered: 0, pending: 0, refused: 0 }, messageLog: [], waiters: [], handle: { agent } };
  r.jobs.set(job.id, job);
  const out = await r.message(job.id, 'after this', { mode: 'queue', client_message_id: 'm-1' });
  assert.equal(out.delivery, 'queued');
  assert.equal(calls.filter((c) => c[0] === 'followup').length, 1);
  assert.equal(calls.some((c) => c[0] === 'cancel'), false);
  assert.equal(job.messageLog[0].status, 'queued');
  const again = await r.message(job.id, 'after this', { mode: 'queue', client_message_id: 'm-1' });
  assert.equal(again.duplicate, true);
  assert.equal(calls.filter((c) => c[0] === 'followup').length, 1);
});

test('message ledger follows inbox inserted -> claimed -> delivered', () => {
  const r = registry();
  const job = { id: 'hub-l', sessionId: 's-l', status: 'running', messages: { delivered: 0, pending: 0, refused: 0 }, messageLog: [], events: [], eventSeq: 0, tokens: { input: 0, output: 0, reasoning: 0 }, toolCalls: 0, step: 0, waiters: [] };
  r.jobs.set(job.id, job);
  r.sessionJobs.set(job.sessionId, job);
  let handlers = {};
  const agentCtx = { on: (name, fn) => { handlers[name] = fn; } };
  r.attachMessageTracking(agentCtx, job);
  const message = { id: 'abc' };
  r.noteMessage(job, message, 'queued');
  handlers['agent/inbox/inserted']({ message });
  assert.equal(job.messageLog[0].status, 'queued');
  handlers['agent/inbox/claimed']({ message });
  assert.equal(job.messageLog[0].status, 'claimed');
  r.trackEvent(job.sessionId, { type: 'user/message', data: { id: 'abc' } });
  assert.equal(job.messageLog[0].status, 'delivered');
  // An unrelated host message must not be added to the ledger.
  r.trackEvent(job.sessionId, { type: 'user/message', data: { id: 'host-injected' } });
  assert.equal(job.messageLog.length, 1);
});

test('workspace/changes reads after the host indexes the event and before the job is archived', async () => {
  const summary = { turn: 1, cwd: '/repo', files: [{ path: 'a.js', added: 2, deleted: 1 }], total: 1, added: 2, deleted: 1 };
  const records = new Map();
  const calls = [];
  const wc = {
    summary: (sid, seq) => { calls.push(['summary', sid, seq]); return records.get(seq); },
    diff: async (sid, seq, index) => { calls.push(['diff', sid, seq, index]); return { kind: 'text', path: 'a.js', hunks: [] }; },
  };
  const r = registry({ workspaceChanges: wc });
  const job = { id: 'hub-w', sessionId: 's-w', status: 'running', events: [], eventSeq: 0, tokens: { input: 0, output: 0, reasoning: 0 }, toolCalls: 0, step: 0, waiters: [] };
  r.jobs.set(job.id, job);
  r.sessionJobs.set(job.sessionId, job);
  r.trackEvent(job.sessionId, { type: 'workspace/changes', seq: 42, data: { turn: 1 } });
  // The host publishes synchronously from session.append(), then stores the record.
  records.set(42, summary);
  await Promise.resolve();
  assert.deepEqual(job.changedFiles, summary);
  assert.equal(job.changesSeq, 42);
  assert.deepEqual(r.view(job).changed_files, summary);
  const d = await r.diff(job.id, 0);
  assert.equal(d.available, true);
  assert.deepEqual(calls, [['summary', 's-w', 42], ['diff', 's-w', 42, 0]]);
  job.status = 'done';
  job.endedAt = new Date().toISOString();
  r.publish();
  assert.deepEqual(readHistoryRecord(job.id).changed_files, summary);
});

test('diff reports unavailable instead of throwing when the host lacks workspaceChanges', async () => {
  const r = registry();
  const job = { id: 'hub-n', sessionId: 's-n', status: 'done' };
  r.jobs.set(job.id, job);
  assert.equal((await r.diff(job.id, 0)).available, false);
});

test('hubSpawnSpec carries budget and idempotency_key only when present', () => {
  const base = { task: 't', tier: 'flash', effort: 'high', cwd: '/repo', source: 'codex', timeoutSeconds: 60 };
  assert.equal(Object.hasOwn(hubSpawnSpec(base), 'budget'), false);
  assert.equal(Object.hasOwn(hubSpawnSpec(base), 'idempotency_key'), false);
  const spec = hubSpawnSpec({ ...base, budget: { tokens: 100 }, idempotencyKey: 'k1' });
  assert.deepEqual(spec.budget, { tokens: 100 });
  assert.equal(spec.idempotency_key, 'k1');
});
