// When the hub answers 404 to GET /jobs/:id (the job belonged to a previous
// hub process, or pruneSettled dropped it), dsh_worker_continue reads the
// durable history record instead: its workspace and session id are enough to
// reserve the cwd lock and ask the hub to resume the session cold.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('dsh_worker_continue falls back to history when the hub no longer knows the job', { timeout: 20000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mcp-history-'));
  const cwd = join(home, 'repo');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, '.config', 'dsh-adapter'), { recursive: true });
  const record = { id: 'hub-old', sessionId: 's-old', status: 'done', cwd, tier: 'flash', source: 'test', task: 'old task' };
  writeFileSync(join(home, '.config', 'dsh-adapter', 'history.jsonl'), JSON.stringify(record) + '\n');
  const next = { id: 'hub-new', status: 'running', continued_from: 'hub-old', cwd, sessionId: 's-old' };
  let continued = false;
  const continueBodies = [];
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0].replace('/_dsh/dsh-adapter', '');
    const send = (body, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    if (path === '/ping') return send({ service: 'dsh-adapter-hub' });
    if (path === '/jobs') return send(req.method === 'POST' ? { job: record } : { jobs: continued ? [next] : [] });
    if (path === '/jobs/hub-old/continue' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      continueBodies.push(JSON.parse(body));
      continued = true;
      return send({ ok: true, job: next });
    }
    if (path === '/jobs/hub-old') return send({ ok: false, error: 'no such job: hub-old' }, 404);
    if (path === '/jobs/hub-missing') return send({ ok: false, error: 'no such job: hub-missing' }, 404);
    return send({ ok: false, error: 'unknown route' }, 404);
  });
  const client = new Client({ name: 'history-continuation-test', version: '1' });
  t.after(async () => {
    await client.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: {
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TMP: home, TEMP: home, CLAUDECODE: '1',
      DSH_ADAPTER_LOCK_DIR: join(home, 'locks'), DSHPLUGIN_ADAPTER_HUB: 'http://127.0.0.1:' + server.address().port,
    },
  }));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const out = await call('dsh_worker_continue', { job_id: 'hub-old', text: 'next', timeout_seconds: 30 });
  assert.equal(out.id, 'hub-new');
  assert.equal(out.continued_from, 'hub-old');
  assert.equal(out.sessionId, 's-old');
  assert.equal(continueBodies.length, 1);
  const { idempotency_key, ...body } = continueBodies[0];
  assert.match(idempotency_key, /^continue-/);
  assert.deepEqual(body, { text: 'next', timeout_seconds: 30 });
  // The cwd lock now belongs to the continuation, not the historical id.
  const locks = (await call('dsh_worker_status')).filter((j) => j.kind === 'cwd-lock');
  assert.equal(locks.length, 1);
  assert.equal(locks[0].holder.jobId, 'hub-new');
  assert.equal(locks[0].cwd, cwd);
  // An id in neither the live table nor history still reports unknown.
  const missing = await call('dsh_worker_continue', { job_id: 'hub-missing', text: 'x' });
  assert.match(missing.error, /no such job/i);
});
