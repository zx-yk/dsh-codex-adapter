// Exercise the real MCP transport with a local Hub stub, including a socket
// closed only after the Hub has read and recorded the full POST.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MCP_VERSION } from '../src/runtime-version.mjs';

async function fixture(t, { managed = false, worktrees = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-receipt-'));
  const cwd = join(home, 'repo');
  mkdirSync(cwd);
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TMP: home, TEMP: home, CLAUDECODE: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'), DSH_ADAPTER_LOCK_DIR: join(home, 'locks'),
  };
  const state = { jobs: [], posts: [], cwd, home };
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0].replace('/_dsh/dsh-adapter', '');
    const send = (body, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    if (path === '/ping') {
      state.ping = req.headers;
      return send({ service: 'dsh-adapter-hub', manages_cwd_locks: managed, manages_worktrees: worktrees });
    }
    if (req.method === 'POST') {
      let data = '';
      for await (const part of req) data += part;
      const spec = JSON.parse(data);
      state.posts.push(spec);
      return state.post(spec, res, send);
    }
    if (path === '/jobs' && state.listDown) return res.destroy();
    if (path === '/jobs') return send({ jobs: state.jobs });
    const job = state.jobs.find((j) => path === '/jobs/' + j.id);
    if (job && state.losePoll) return res.destroy();
    return job ? send({ job }) : send({ error: 'missing' }, 404);
  });
  let client;
  t.after(async () => {
    await client?.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.reconnect = async () => {
    await client?.close();
    client = new Client({ name: 'receipt-test', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
      env: { ...env, DSHPLUGIN_ADAPTER_HUB: 'http://127.0.0.1:' + server.address().port },
    }));
  };
  await state.reconnect();
  state.initRepo = () => {
    const git = (...args) => execFileSync('git', args, { cwd, env: { ...process.env, ...env }, stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init');
  };
  state.call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  state.locks = async () => (await state.call('dsh_worker_status')).filter((j) => j.kind === 'cwd-lock').map((j) => j.holder.jobId);
  return state;
}

test('run and spawn recover accepted worktrees after a lost response, including an already completed job', async (t) => {
  const s = await fixture(t);
  s.initRepo();
  const nested = join(s.cwd, '空目录');
  mkdirSync(nested);
  s.post = (spec, res) => {
    writeFileSync(join(spec.cwd, 'partial.txt'), 'worker output');
    s.jobs.push({ ...spec, id: 'hub-' + spec.task, status: spec.task === 'run' ? 'done' : 'running', result: 'output' });
    res.destroy();
  };
  for (const task of ['run', 'spawn']) {
    const cwd = task === 'run' ? s.cwd : nested;
    const job = await s.call('dsh_' + task + '_worker', { task, cwd, isolation: 'worktree' });
    assert.equal(job.id, 'hub-' + task);
    assert.ok(job.idempotency_key);
    assert.equal(job.cwd, task === 'run' ? job.worktree.path : join(job.worktree.path, '空目录'));
    assert.ok(existsSync(join(job.cwd, 'partial.txt')));
    assert.deepEqual(await s.locks(), task === 'run' ? [] : [job.id]);
  }
  assert.equal(s.posts.length, 2);
  assert.notEqual(s.posts[0].idempotency_key, s.posts[1].idempotency_key);
  assert.equal(s.posts[0].manage_lock, undefined);
});

test('empty list cannot clear an uncertain reservation, explicit release keeps the files', async (t) => {
  const s = await fixture(t);
  s.initRepo();
  s.post = (_, res, send) => send({ error: 'lost' }, 503);
  const args = { task: 'pending', cwd: s.cwd, isolation: 'worktree', idempotency_key: 'one' };
  const unknown = await s.call('dsh_run_worker', args);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.retryable, false);
  assert.match(unknown.hint, /release_pending/);
  assert.deepEqual(await s.locks(), [null]);
  assert.equal((await s.call('dsh_spawn_worker', args)).status, 'unknown');
  assert.equal(s.posts.length, 1);
  const rows = await s.call('dsh_worker_status', { release_pending: 'one' });
  assert.equal(rows.find((r) => r.kind === 'pending-dispatch').status, 'released');
  assert.deepEqual(await s.locks(), []);
  assert.ok(existsSync(unknown.worktree.path));
});

test('an archived cancellation resolves the receipt but is not proof that the live lock is free', async t => {
  const s = await fixture(t);
  s.post = (_, res) => res.destroy();
  s.listDown = true;
  const pending = await s.call('dsh_spawn_worker', { task: 'write', cwd: s.cwd });
  const record = { id: 'hub-stopping', status: 'cancelled', idempotency_key: pending.idempotency_key, cwd: s.cwd };
  const dir = join(s.home, '.config', 'dsh-adapter');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify(record) + '\n');
  const status = () => s.call('dsh_worker_status', { active_only: true });
  const recovered = await status();
  assert.ok(recovered.some(j => j.id === record.id && j.from_history));
  assert.equal(recovered.find(j => j.kind === 'cwd-lock').holder.jobId, record.id);
  s.listDown = false;
  s.jobs.push({ ...record, disposing: true, workspaceHeld: true });
  assert.ok((await status()).some(j => j.kind === 'cwd-lock'));
  s.jobs[0] = record;
  assert.deepEqual(await status(), []);
});

test('active_only keeps unanswered requests from an old Hub and omits events', async t => {
  const s = await fixture(t);
  s.jobs.push({ id: 'hub-ok', status: 'done' },
    { id: 'hub-question', status: 'needs_input', questions: ['file?'], events: [{ kind: 'step' }] });
  const rows = await s.call('dsh_worker_status', { active_only: true });
  assert.deepEqual(rows, [{ id: 'hub-question', status: 'needs_input', questions: ['file?'] }]);
  assert.equal((await s.call('dsh_worker_status'))[1].events.length, 1);
});

test('status binds a late accepted job before considering a manual release', async (t) => {
  const s = await fixture(t);
  s.post = (_, res) => res.destroy();
  const unknown = await s.call('dsh_spawn_worker', { task: 'pending', cwd: s.cwd });
  assert.equal(unknown.kind, 'pending-dispatch');
  assert.deepEqual(await s.locks(), [null]);
  const other = await s.call('dsh_spawn_worker', { task: 'other', cwd: s.cwd });
  assert.equal(other.rejected_by, 'cwd-lock');
  s.jobs.push({ ...s.posts[0], id: 'hub-late', status: 'running' });
  const rows = await s.call('dsh_worker_status', { release_pending: unknown.idempotency_key });
  assert.equal(rows.some((r) => r.kind === 'pending-dispatch'), false);
  assert.deepEqual(await s.locks(), ['hub-late']);
  const retry = await s.call('dsh_spawn_worker', { task: 'pending', cwd: s.cwd, idempotency_key: unknown.idempotency_key });
  assert.equal(retry.id, 'hub-late');
  assert.equal(retry.duplicate, true);
  assert.equal(s.posts.length, 1);
  s.losePoll = true;
  const lost = await s.call('dsh_worker_result', { job_id: retry.id, wait_seconds: 5 });
  assert.equal(lost.job_id, retry.id);
  assert.match(lost.hint, /dsh_worker_result/);
  assert.deepEqual(await s.locks(), [retry.id]);
});

test('a duplicate using a different worktree and a rejected job leave neither a stray lock nor a checkout', async (t) => {
  const s = await fixture(t);
  s.initRepo();
  s.post = (spec, res, send) => {
    const job = { id: 'hub-existing', status: 'running', cwd: s.cwd, idempotency_key: spec.idempotency_key };
    s.jobs.push(job);
    send({ job });
  };
  const args = { task: 'duplicate', cwd: s.cwd, isolation: 'worktree' };
  const prior = await s.call('dsh_spawn_worker', { ...args, idempotency_key: 'racing' });
  assert.equal(prior.id, 'hub-existing');
  assert.equal(prior.duplicate, true);
  assert.equal(existsSync(s.posts[0].cwd), false);
  assert.deepEqual(await s.locks(), []);
  s.post = (_, res, send) => send({ error: 'busy', rejected_by: 'cwd-lock', holder: { jobId: prior.id } }, 409);
  const refused = await s.call('dsh_run_worker', args);
  assert.equal(refused.holder.jobId, prior.id);
  assert.equal(existsSync(s.posts[1].cwd), false);
  assert.deepEqual(await s.locks(), []);
});

test('status finds the exact terminal continuation, ignoring previous children of the same parent', async (t) => {
  const s = await fixture(t);
  s.jobs.push({ id: 'hub-parent', status: 'done', cwd: s.cwd },
    { id: 'hub-older', status: 'running', continued_from: 'hub-parent', cwd: s.cwd, idempotency_key: 'older' });
  s.post = (_, res) => res.end('{"job":');
  const args = { job_id: 'hub-parent', text: 'next' };
  const unknown = await s.call('dsh_worker_continue', args);
  assert.equal(unknown.status, 'unknown');
  assert.deepEqual(await s.locks(), [null]);
  assert.equal((await s.call('dsh_worker_continue', args)).status, 'unknown');
  assert.equal(s.posts.length, 1);
  s.jobs.push({ id: 'hub-new', cwd: s.cwd, status: 'done', continued_from: args.job_id, idempotency_key: unknown.idempotency_key });
  const rows = await s.call('dsh_worker_status', { release_pending: unknown.idempotency_key });
  assert.equal(rows.some((r) => r.kind), false);
  assert.equal(rows.find((r) => r.idempotency_key === unknown.idempotency_key).id, 'hub-new');
});

test('a lost continuation can be looked up by key from a fresh MCP without repeating the turn', async t => {
  const s = await fixture(t, { managed: true });
  const parent = { id: 'hub-parent', status: 'done', cwd: s.cwd, idempotency_key: 'start' };
  s.jobs.push(parent);
  const args = { job_id: parent.id, text: 'add one row', idempotency_key: 'add-row' };
  const resume = overrides => s.call('dsh_worker_continue', { ...args, ...overrides });
  s.post = (spec, res) => {
    s.jobs.push({ id: 'hub-next', cwd: s.cwd, status: 'running', continued_from: parent.id, idempotency_key: spec.idempotency_key });
    s.listDown = true;
    res.destroy();
  };
  const lost = await resume();
  assert.equal(lost.status, 'unknown');
  assert.equal(lost.idempotency_key, args.idempotency_key);
  assert.equal((await resume()).status, 'unknown');
  assert.match((await resume({ job_id: 'hub-other' })).error, /idempotency_key/);
  await s.reconnect();
  s.listDown = false;
  const retry = await resume();
  assert.equal(retry.id, 'hub-next');
  assert.equal(retry.duplicate, true);
  assert.match((await resume({ job_id: 'hub-other' })).error, /idempotency_key/);
  assert.match((await resume({ idempotency_key: parent.idempotency_key })).error, /idempotency_key/);
  assert.match((await s.call('dsh_spawn_worker', { task: 'new', cwd: s.cwd, idempotency_key: args.idempotency_key })).error, /idempotency_key/);
  const dir = join(s.home, '.config', 'dsh-adapter');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify({ ...s.jobs[1], status: 'done' }) + '\n');
  s.jobs.length = 0; // both jobs left memory, only the continuation is retained
  const archived = await resume();
  assert.equal(archived.id, retry.id);
  assert.equal(archived.from_history, true);
  assert.equal(s.posts.length, 1);
});

test('managed Hub owns the lock, receives queue options and uses distinct keys for escalation and continuation', async (t) => {
  const s = await fixture(t, { managed: true });
  await s.call('dsh_worker_config', { escalate_on_failure: true, tier_policy: 'auto' });
  s.post = (spec, res, send) => {
    const job = { ...spec, id: 'hub-' + s.posts.length, cwd: s.cwd, status: spec.tier === 'flash' ? 'failed' : 'done' };
    if (spec.text) job.continued_from = 'hub-2';
    if (spec.task === 'queued') Object.assign(job, { status: 'running', queued: true, queue_position: 1, waiting_for: 'hub-other' });
    s.jobs.push(job);
    if (spec.text || spec.task === 'queued') return res.end('{}');
    send({ job });
  };
  const run = await s.call('dsh_run_worker', { task: 'go', cwd: s.cwd, tier: 'flash', idempotency_key: 'user', queue_if_busy: false });
  assert.equal(run.id, 'hub-2');
  assert.equal(run.escalated, true);
  assert.deepEqual(s.posts.map((p) => p.tier), ['flash', 'pro']);
  assert.equal(s.posts[0].idempotency_key, 'user');
  assert.notEqual(s.posts[1].idempotency_key, 'user');
  const next = await s.call('dsh_worker_continue', { job_id: run.id, text: 'next' });
  assert.equal(next.id, 'hub-3');
  const queued = await s.call('dsh_spawn_worker', { task: 'queued', cwd: s.cwd, queue_if_busy: true });
  assert.equal(queued.queue_position, 1);
  assert.equal(queued.waiting_for, 'hub-other');
  assert.deepEqual(s.posts.map((p) => p.queue_if_busy), [false, false, undefined, true]);
  assert.ok(s.posts.every((p) => p.manage_lock === true));
  assert.deepEqual(await s.locks(), []);
  assert.equal(s.ping['x-dsh-adapter-version'], MCP_VERSION);
  assert.ok(Number(s.ping['x-dsh-adapter-pid']) > 0);
});

test('a managed worktree can have a different cwd without being a duplicate, even after a lost reply', async (t) => {
  const s = await fixture(t, { managed: true, worktrees: true });
  // Deliberately not a Git repo. The MCP must delegate creation to the Hub.
  const worktree = { path: join(s.cwd, 'checkout'), branch: 'dsh/owned' };
  const args = { task: 'start', cwd: s.cwd, isolation: 'worktree' };
  s.post = (spec, res, send) => {
    if (spec.task === 'reject') return send({ error: 'no HEAD', rejected_by: 'isolation' }, 400);
    if (spec.task === 'retry') return send({ job: { ...s.jobs[0], duplicate: true } });
    s.jobs.push({ id: 'hub-first', status: 'running', idempotency_key: spec.idempotency_key, cwd: worktree.path, worktree });
    res.destroy();
  };
  const first = await s.call('dsh_spawn_worker', args);
  assert.equal(first.id, 'hub-first');
  assert.equal(first.duplicate, undefined);
  assert.deepEqual(first.worktree, worktree);
  assert.equal((await s.call('dsh_spawn_worker', { ...args, task: 'retry' })).duplicate, true);
  assert.equal((await s.call('dsh_spawn_worker', { ...args, task: 'reject' })).rejected_by, 'isolation');
  assert.ok(s.posts.every((p) => p.cwd === s.cwd && p.isolation === 'worktree' && p.manage_lock && !p.worktree));
  assert.deepEqual(await s.locks(), []);
});

test('escalation reuses the managed worktree and preserves the flash edits if pro is rejected', async (t) => {
  const s = await fixture(t, { managed: true, worktrees: true });
  await s.call('dsh_worker_config', { escalate_on_failure: true, tier_policy: 'auto' });
  const worktree = { path: join(s.cwd, 'checkout'), branch: 'dsh/owned' };
  const marker = join(worktree.path, 'partial.txt');
  s.post = (spec, res, send) => {
    if (spec.tier === 'pro') return send({ error: 'pro unavailable' }, 409);
    mkdirSync(worktree.path);
    writeFileSync(marker, 'first attempt');
    s.jobs.push({ id: 'hub-flash', idempotency_key: spec.idempotency_key, status: 'failed', cwd: worktree.path, worktree });
    res.destroy();
  };
  const result = await s.call('dsh_run_worker', { task: 'edit', cwd: s.cwd, tier: 'flash', isolation: 'worktree' });
  assert.deepEqual(s.posts.map((p) => p.tier), ['flash', 'pro']);
  const [flash, pro] = s.posts;
  assert.equal(flash.cwd, s.cwd);
  assert.equal(flash.isolation, 'worktree');
  assert.equal(flash.worktree, undefined);
  assert.equal(pro.cwd, worktree.path);
  assert.deepEqual(pro.worktree, worktree);
  assert.equal(pro.isolation, undefined);
  assert.equal(pro.manage_lock, true);
  assert.deepEqual(result.worktree, worktree);
  assert.ok(existsSync(marker));
});
