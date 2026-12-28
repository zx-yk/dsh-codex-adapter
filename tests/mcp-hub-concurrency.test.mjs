// The real hub's HTTP routes, disk locks and two stdio MCP processes. Only the
// DSH agent is simulated. All state (including the hub token) lives in HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

test('two MCP processes share one Hub job per key and respect the Hub workspace lock', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-two-mcp-'));
  const cwd = join(home, 'repo');
  const lockDir = join(home, 'locks');
  const pool = join(home, '.dsh', 'worktrees', 'repo');
  const trace = join(home, 'git-trace.jsonl');
  const env = {
    HOME: home, USERPROFILE: home, TEMP: home, TMP: home, LOCALAPPDATA: home, CLAUDECODE: '1',
    GIT_TRACE2_EVENT: trace, DSH_ADAPTER_LOCK_DIR: lockDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  };
  Object.assign(process.env, env);
  mkdirSync(cwd);
  const routes = [];
  const clients = [];
  const runs = [];
  const inboxCalls = [];
  const dispatched = gate();
  const flushing = gate();
  const flushed = gate();
  let releaseHost, releaseRoutes, failBeforeStart = true, dropReply = false, hideList = false, posts = 0;
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    const route = routes.find((r) => r.kind === 'exact' ? r.path === path : path.startsWith(r.path));
    if (!route) return res.writeHead(404).end();
    if (hideList && req.method === 'GET' && path.endsWith('/jobs')) return res.destroy();
    if (req.method === 'POST' && path.endsWith('/jobs')) {
      if (!failBeforeStart && ++posts === 10) dispatched.open();
      if (dropReply) res.end = () => res.destroy();
    }
    return route.handler(req, res);
  });
  t.after(async () => {
    dispatched.open();
    flushed.open();
    for (const run of runs) run.finish();
    await Promise.all(clients.map((client) => client.close()));
    releaseRoutes?.();
    await releaseHost?.();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init');
  const branches = () => git('branch', '--list', 'dsh/*', '--format=%(refname:short)').split('\n').filter(Boolean);
  const worktrees = () => existsSync(pool) ? readdirSync(pool) : [];
  // Count all checkouts, including any duplicate branch later cleaned up.
  const checkouts = () => readFileSync(trace, 'utf8').split('\n')
    .filter(line => line.includes('"event":"start"') && line.includes('"worktree","add"')).length;
  const locks = () => !existsSync(lockDir) ? [] : readdirSync(lockDir).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(lockDir, f), 'utf8')).jobId);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const webServer = { port: server.address().port, register: (route) => { routes.push(route); return () => {}; } };
  const loader = {
    async await() {
      if (failBeforeStart) throw new Error('loader rejected this request');
      // Keep registration in flight until both processes have submitted.
      await dispatched.promise;
    },
  };
  const get = (key) => key === 'loader' ? loader : undefined;
  const agents = {
    async create({ sessionId, setup }) {
      const idle = gate();
      const events = new Map();
      const ctx = { get, on: (name, fn) => events.set(name, fn) };
      const session = { id: sessionId };
      let started = false;
      const agent = {
        ctx, session, status: 'idle',
        inject: message => inboxCalls.push(['inject', message.id]),
        steer: message => inboxCalls.push(['steer', message.id]),
        inbox: { prepend: (queue, message) => inboxCalls.push(['prepend', queue, message.id]) },
        wakeDriver: () => inboxCalls.push(['wake']),
        whenIdle: async () => { if (started) await idle.promise; },
        followup() {
          started = true;
          const emit = events.get('session/event');
          runs.push({ sessionId, finish(answer) {
            if (answer) emit(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: answer }] } } });
            emit(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
            idle.open();
          } });
        },
      };
      await setup(ctx, agent);
      return { agent, dispose: async () => idle.open() };
    },
  };
  // Load modules only after setting the temporary profile: several capture it on import.
  const { writeGlobalConfig } = await import('../src/install/install.mjs');
  writeGlobalConfig({ mode: 'hub', flash_provider: 'test', flash_model: 'test', default_tier: 'flash' });
  const { apply } = await import('../src/hub/index.mjs');
  const mount = () => apply({
    get, agents, sessions: { async flush() { flushing.open(); await flushed.promise; } }, llm: { listProviders: () => [] },
    inject(keys, fn) { releaseRoutes = fn({ webServer }); },
    tools: { register: () => () => {} }, effect: (register) => register(), logger: { info() {}, warn() {} },
  });
  releaseHost = await mount();
  async function connect() {
    const client = new Client({ name: 'process-' + clients.length, version: '1' });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
      env: { ...env, DSHPLUGIN_ADAPTER_HUB: 'http://127.0.0.1:' + webServer.port },
    }));
    return async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
  }
  const [a, b] = await Promise.all([connect(), connect()]);
  const spawn = 'dsh_spawn_worker';
  const status = 'dsh_worker_status';
  const result = 'dsh_worker_result';
  const isolated = { task: 'first', cwd: join(cwd, 'module'), isolation: 'worktree', idempotency_key: 'one' };
  mkdirSync(isolated.cwd);

  const refused = await Promise.all([a(spawn, isolated), b(spawn, isolated)]);
  for (const rejection of refused) assert.match(rejection.error, /loader rejected/);
  assert.deepEqual(branches(), []);
  assert.deepEqual(worktrees(), []);
  assert.equal(checkouts(), 0);
  assert.deepEqual(locks(), []);

  failBeforeStart = false;
  const jobs = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
    const job = await (i % 2 ? a : b)(spawn, isolated);
    assert.ok(job.id, JSON.stringify(job));
    return job;
  }));
  const first = jobs[0];
  assert.equal(posts, 10);
  assert.equal(jobs.filter(job => job.duplicate).length, 9);
  assert.equal(checkouts(), 1);
  assert.ok(jobs.every((j) => j.id === first.id && j.cwd === first.cwd));
  assert.equal(first.cwd, join(first.worktree.path, 'module'));
  assert.equal(runs.length, 1);
  assert.deepEqual(branches(), [first.worktree.branch]);
  assert.equal(worktrees().length, 1);
  assert.ok(existsSync(first.worktree.path));
  assert.deepEqual(locks(), [first.id]);
  assert.equal((await b(status)).filter((row) => !row.kind).length, 1);
  // A second MCP cannot delete or roll back the running worker's checkout.
  const { path, branch, repository_root } = first.worktree;
  const tree = { action: 'remove', path, branch, repository_root };
  const checkpoint = await b('dsh_checkpoint_create', { cwd: first.worktree.path });
  assert.ok(checkpoint.id);
  const removal = await b('dsh_worker_worktree', tree);
  const restore = await b('dsh_checkpoint_restore', { checkpoint_id: checkpoint.id });
  for (const response of [removal, restore]) {
    assert.equal(response.rejected_by, 'cwd-lock', JSON.stringify(response));
    assert.equal(response.holder.jobId, first.id);
  }
  assert.ok(existsSync(first.worktree.path));
  // Exercise both sides of the HTTP boundary. Neither insert may wake the driver.
  for (const position of ['back', 'front']) {
    const receipt = await b('dsh_worker_message', {
      job_id: first.id, mode: 'inject', position, message: 'context', client_message_id: position,
    });
    assert.equal(receipt.delivery, 'injected');
  }
  assert.deepEqual(inboxCalls, [['inject', 'back'], ['prepend', 'next-step', 'front']]);
  runs[0].finish();
  await flushing.promise;
  // A persistence error can still fail this turn. Both readers must see
  // the job running and leave its lock intact until the flush completes.
  assert.equal((await a(result, { job_id: first.id })).status, 'running');
  assert.equal((await b(status, { active_only: true })).find(j => j.id === first.id).status, 'running');
  await b(status);
  assert.deepEqual(locks(), [first.id]);
  flushed.open();
  assert.equal((await a(result, { job_id: first.id, wait_seconds: 3 })).status, 'done');
  await a(status);
  assert.deepEqual(locks(), []);
  const recovered = await b('dsh_run_worker', isolated);
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.duplicate, true);
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.result, '');
  assert.equal((await b('dsh_checkpoint_restore', { checkpoint_id: checkpoint.id })).restored, true);
  assert.equal((await b('dsh_worker_worktree', tree)).branch_deleted, true);

  // A lost reply on a new shared workspace must not submit another job.
  dropReply = true;
  const active = await a(spawn, { task: 'writer', cwd });
  dropReply = false;
  assert.equal(active.status, 'running', JSON.stringify(active));
  const queued = await b(spawn, { task: 'queued', cwd });
  assert.equal(queued.queued, true);
  assert.equal(queued.waiting_for, active.id);
  const busy = await b(status, { active_only: true });
  assert.deepEqual(busy.filter(row => !row.kind).map(row => row.id), [active.id, queued.id]);
  assert.equal(busy.find(row => row.kind === 'cwd-lock').holder.jobId, active.id);
  assert.ok(busy.every(row => !('events' in row)));
  assert.equal((await a(status)).filter(row => !row.kind).length, 3);
  assert.equal(runs.length, 2);
  assert.equal((await a(result, { job_id: queued.id })).queued, true);
  const conflict = await b(spawn, { task: 'immediate', cwd, queue_if_busy: false });
  assert.equal(conflict.rejected_by, 'cwd-lock');
  assert.equal(conflict.holder.jobId, active.id);
  await b(status);
  assert.deepEqual(locks(), [active.id]);
  runs[1].finish();
  await Promise.all([a(result, { job_id: active.id, wait_seconds: 3 }), b(status)]);
  assert.equal((await b(result, { job_id: queued.id })).queued, false);
  assert.deepEqual(locks(), [queued.id]);
  assert.equal(runs.length, 3);
  runs[2].finish();
  assert.equal((await b(result, { job_id: queued.id, wait_seconds: 3 })).status, 'done');
  assert.deepEqual(locks(), []);
  assert.equal(posts, 13);

  // Both the dispatch response and the subsequent lookup are lost. Finish
  // the job before restarting the Hub with a fresh registry on the same home.
  const spec = { task: 'write once', cwd, idempotency_key: 'lost+restart' };
  dropReply = hideList = true;
  const unknown = await a(spawn, spec);
  assert.equal(unknown.kind, 'pending-dispatch');
  dropReply = hideList = false;
  const last = (await b(status, { active_only: true }))[0];
  runs[3].finish('A'.repeat(1700));
  assert.equal((await b(result, { job_id: last.id, wait_seconds: 3 })).result.length, 1700);
  releaseRoutes();
  await releaseHost();
  routes.length = 0;
  releaseHost = await mount();

  const receipts = await a(status, { active_only: true });
  assert.deepEqual(receipts.map(row => row.id), [last.id]);
  assert.equal(receipts[0].from_history, true);
  assert.deepEqual(await a(status), []);
  const fresh = await connect();
  const archived = await fresh(result, { job_id: last.id });
  assert.equal(archived.status, 'done');
  assert.equal(archived.from_history, true);
  assert.equal(archived.result_truncated, true);
  assert.equal(archived.result.length, 1501);
  const again = await fresh(spawn, spec);
  assert.equal(again.duplicate, true);
  assert.equal(again.id, last.id);
  assert.equal((await fresh('dsh_worker_history', { idempotency_key: spec.idempotency_key })).total, 1);
  assert.equal((await fresh('dsh_run_worker', isolated)).id, first.id);
  assert.equal(posts, 14);
  assert.equal(runs.length, 4);
  assert.equal(checkouts(), 1);
});
