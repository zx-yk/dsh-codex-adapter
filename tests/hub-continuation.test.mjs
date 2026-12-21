import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';

const shard = { publish() {}, writer: 'test' };

function registryWith(job) {
  const registry = new WorkerRegistry({}, shard);
  registry.jobs.set(job.id, job);
  registry.sessionJobs.set(job.sessionId, job);
  return registry;
}

test('message steers a running hub job and records delivery', async () => {
  const seen = [];
  const job = {
    id: 'hub-1-x', sessionId: 'session-x', status: 'running',
    handle: { agent: { steer: async (m) => seen.push(m) } },
    messages: { delivered: 0, pending: 0, refused: 0 },
  };
  const registry = registryWith(job);
  const result = await registry.message(job.id, 'please focus on tests');
  assert.equal(result.accepted, true);
  assert.equal(result.delivery, 'steered');
  assert.equal(seen.length, 1);
  assert.match(seen[0].content?.[0]?.text ?? '', /focus on tests/);
  assert.equal(job.messages.delivered, 0);
  assert.equal(job.messages.pending, 1);
});

test('message refuses a settled job', async () => {
  const job = { id: 'hub-1-y', sessionId: 'session-y', status: 'done', handle: null, messages: {} };
  const registry = registryWith(job);
  await assert.rejects(() => registry.message(job.id, 'late'), /use dsh_worker_continue/);
});

test('continue claims a settled job and creates a continuation record', async () => {
  const previous = { id: 'hub-1-z', sessionId: 'session-z', status: 'done', continueOpen: false, task: 'first' };
  const registry = registryWith(previous);
  let captured = null;
  registry.startContinuation = async (p, text) => {
    captured = { p, text };
    return { id: 'hub-2-z', continued_from: p.id, task: text };
  };
  const job = await registry.continueJob(previous.id, 'second');
  assert.equal(job.continued_from, previous.id);
  assert.equal(captured.text, 'second');
  assert.equal(previous.continueOpen, true);
});

test('continue refuses while running and refuses a double claim', async () => {
  const running = { id: 'hub-1-r', sessionId: 's-r', status: 'running', continueOpen: false };
  const registry = registryWith(running);
  await assert.rejects(() => registry.continueJob(running.id, 'x'), /use dsh_worker_message/);
  running.status = 'done';
  running.continueOpen = true;
  await assert.rejects(() => registry.continueJob(running.id, 'x'), /already being continued/);
});

test('trackEvent records into the session current job', () => {
  const job = {
    id: 'hub-1-e', sessionId: 's-e', status: 'running', events: [], eventSeq: 0,
    turn: 0, step: 0, currentTool: null, toolCalls: 0, tokens: { input: 0, output: 0, reasoning: 0 },
    lastText: '', texts: [],
  };
  const registry = registryWith(job);
  registry.trackEvent('s-e', { type: 'tool/call', data: { name: 'bash', input: { command: 'ls' } } });
  assert.equal(job.events.length, 1);
  assert.equal(job.events[0].kind, 'tool');
  assert.equal(job.currentTool, 'bash');
  assert.equal(job.toolCalls, 1);
});
