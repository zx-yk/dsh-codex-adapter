// Exercise the actual MCP handlers and lock files against a loopback stub.
// No DSH host, worker, provider, or user settings are involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP continuation reserves the exact warm lock, rolls back rejection and hands off once', { timeout: 20000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-mcp-continue-'));
  const old = { id: 'hub-old', status: 'cancelled', workspaceHeld: true, cwd };
  const next = { id: 'hub-new', status: 'running', continued_from: old.id, cwd };
  const jobs = [old];
  let offline = false;
  const requests = [];
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  let started;
  const received = new Promise((resolve) => { started = resolve; });
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0].replace('/_dsh/dsh-adapter', '');
    const send = (body, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    if (path === '/ping') return send({ service: 'dsh-adapter-hub' });
    if (path === '/jobs/hub-new/continue') {
      let body = '';
      for await (const chunk of req) body += chunk;
      jobs.push({ id: 'hub-recovered', status: 'running', continued_from: next.id, cwd, idempotency_key: JSON.parse(body).idempotency_key });
      offline = true;
      return res.destroy();
    }
    if (offline && path === '/jobs' && req.method === 'GET') return res.destroy();
    if (path === '/jobs') return send(req.method === 'POST' ? { job: old } : { jobs });
    if (path === '/jobs/hub-old/continue') {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      if (requests.length === 1) return send({ error: 'rejected' }, 409);
      if (requests.length > 2) return send({ error: 'duplicate POST' }, 409);
      started();
      await pending;
      jobs.push(next);
      old.workspaceHeld = false;
      return send({ job: next });
    }
    const job = jobs.find((j) => path === '/jobs/' + j.id);
    return job ? send({ job }) : send({ error: 'unknown route' }, 404);
  });
  const client = new Client({ name: 'continuation-test', version: '1' });
  t.after(async () => {
    finish();
    await client.close();
    server.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: {
      HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd, TMP: cwd, TEMP: cwd, CLAUDECODE: '1',
      DSH_ADAPTER_LOCK_DIR: join(cwd, 'locks'), DSHPLUGIN_ADAPTER_HUB: 'http://127.0.0.1:' + server.address().port,
    },
  }));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const holders = async () => (await call('dsh_worker_status')).filter((j) => j.kind === 'cwd-lock').map((j) => j.holder.jobId);
  const resume = () => call('dsh_worker_continue', { job_id: old.id, text: 'next', timeout_seconds: 30 });
  assert.match((await call('dsh_worker_continue', { job_id: 'local', text: 'x' })).error, /hub jobs/);
  assert.equal((await call('dsh_spawn_worker', { task: 'stub', cwd })).id, old.id);
  assert.equal((await resume()).error, 'rejected');
  assert.deepEqual(await holders(), [old.id]);
  const result = resume();
  await received;
  assert.deepEqual(await holders(), [null]);
  assert.match((await resume()).error, /already held/);
  assert.equal((await call('dsh_spawn_worker', { task: 'other', cwd: join(cwd, 'sub') })).rejected_by, 'cwd-lock');
  finish();
  assert.equal((await result).id, next.id);
  assert.deepEqual(requests.map(({ text, timeout_seconds }) => ({ text, timeout_seconds })), Array(2).fill({ text: 'next', timeout_seconds: 30 }));
  assert.match(requests[0].idempotency_key, /^continue-/);
  assert.notEqual(requests[0].idempotency_key, requests[1].idempotency_key);
  assert.deepEqual(await holders(), [next.id]);
  assert.match((await resume()).error, /already held/);
  next.status = 'done';
  assert.deepEqual(await holders(), []);
  const unknown = await call('dsh_worker_continue', { job_id: next.id, text: 'lost response' });
  assert.match(unknown.error, /outcome unknown/);
  assert.deepEqual(await holders(), [null]);
  assert.equal((await call('dsh_spawn_worker', { task: 'other', cwd })).rejected_by, 'cwd-lock');
  offline = false;
  assert.deepEqual(await holders(), ['hub-recovered']);
});
