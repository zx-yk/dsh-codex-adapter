import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function fixture(t, supportsRole = true) {
  const home = mkdtempSync(join(tmpdir(), 'mcp-continuation-role-'));
  const parent = { id: 'hub-parent', cwd: home, status: 'done', role: 'reviewer' };
  const jobs = [parent], posts = [];
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0].replace('/_dsh/dsh-adapter', '');
    const send = body => res.end(JSON.stringify(body));
    if (path === '/ping') return send({ service: 'dsh-adapter-hub', manages_cwd_locks: true, supports_continue_role: supportsRole });
    if (path === '/jobs') return send({ jobs });
    const from = jobs.find(j => path === '/jobs/' + j.id);
    if (from) return send({ job: from });
    if (req.method !== 'POST' || path !== '/jobs/hub-parent/continue') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const spec = JSON.parse(raw);
    posts.push(spec);
    if (spec.idempotency_key === 'lost') return res.destroy();
    const job = { ...parent, id: 'hub-' + posts.length, role: spec.role ?? parent.role,
      continued_from: parent.id, idempotency_key: spec.idempotency_key };
    jobs.push(job);
    send({ job });
  });
  const client = new Client({ name: 'continuation-role', version: '1' });
  t.after(async () => {
    await client.close();
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TEMP: home, TMP: home, CLAUDECODE: '1',
      DSH_ADAPTER_LOCK_DIR: join(home, 'locks'), DSHPLUGIN_ADAPTER_HUB: 'http://127.0.0.1:' + server.address().port },
  }));
  async function resume(key, role) {
    const args = { job_id: parent.id, text: 'next', idempotency_key: key, role };
    const reply = await client.callTool({ name: 'dsh_worker_continue', arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  return { client, resume, jobs, posts, parent, home };
}

test('continuation role applies to one request and cannot change under the same key', async t => {
  const { client, resume, jobs, posts, parent, home } = await fixture(t);
  const { inputSchema } = (await client.listTools()).tools.find(tool => tool.name === 'dsh_worker_continue');
  assert.deepEqual(inputSchema.properties.role.enum, ['developer', 'reviewer']);
  assert.ok(!inputSchema.required.includes('role'));
  const next = await resume('write', 'developer');
  assert.deepEqual(posts[0], { text: 'next', role: 'developer', manage_lock: true, idempotency_key: 'write' });
  assert.equal((await resume('write', 'developer')).id, next.id);
  assert.equal((await resume('write')).duplicate, true);
  assert.equal((await resume('write', 'reviewer')).rejected_by, 'idempotency_key');
  assert.equal((await resume('inherit')).role, 'reviewer');
  assert.equal('role' in posts[1], false);
  parent.role = 'developer';
  assert.equal((await resume('inspect', 'reviewer')).role, 'reviewer');
  assert.equal(posts.length, 3);

  // Developer is the implicit role of a saved history row.
  const dir = join(home, '.config', 'dsh-adapter');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify({ ...next, role: undefined }) + '\n');
  jobs.length = 0;
  assert.equal((await resume('write', 'developer')).from_history, true);
  assert.equal((await resume('write', 'reviewer')).rejected_by, 'idempotency_key');
  assert.equal(posts.length, 3);
});

test('an unconfirmed continuation keeps its requested role across retries', async t => {
  const { resume, posts } = await fixture(t);
  assert.equal((await resume('lost', 'developer')).role, 'developer');
  assert.equal((await resume('lost', 'developer')).status, 'unknown');
  assert.equal((await resume('lost', 'reviewer')).rejected_by, 'idempotency_key');
  assert.equal(posts.length, 1);
});

test('a legacy Hub can inherit the role but cannot silently ignore an explicit change', async t => {
  const { resume, posts, parent } = await fixture(t, false);
  assert.equal((await resume('inherit')).role, 'reviewer');
  assert.equal((await resume('same', 'reviewer')).role, 'reviewer');
  assert.equal((await resume('write', 'developer')).rejected_by, 'role');
  parent.role = 'developer';
  assert.equal((await resume('readonly', 'reviewer')).rejected_by, 'role');
  assert.equal(posts.length, 2);
});
