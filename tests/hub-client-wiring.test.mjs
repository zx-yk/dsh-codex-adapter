// Wiring checks for the MCP server's hub client. The server calls hub methods
// by name; a typo or a missing wrapper used to fail only in the live tool
// (dsh_schedule_toggle called a hub.scheduleToggle that did not exist).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hub, hubAvailable, hubManagesCwdLocks, hubManagesWorktrees } from '../src/hub-client.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const server = readFileSync(join(root, 'src/server.mjs'), 'utf8');

test('every hub method called by the server exists on the hub client', () => {
  const refs = [...new Set([...server.matchAll(/\bhub\.([A-Za-z0-9_]+)\s*\(/g)].map((m) => m[1]))];
  const missing = refs.filter((name) => typeof hub[name] !== 'function');
  assert.deepEqual(missing, []);
});

test('a cached workspace-lock capability follows the hub address and expires', async (t) => {
  const saved = process.env.DSHPLUGIN_ADAPTER_HUB;
  t.after(() => {
    if (saved === undefined) delete process.env.DSHPLUGIN_ADAPTER_HUB;
    else process.env.DSHPLUGIN_ADAPTER_HUB = saved;
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let managed = true;
  let worktrees = true;
  const probe = t.mock.method(globalThis, 'fetch', async () => Response.json({
    service: 'dsh-adapter-hub', manages_cwd_locks: managed, manages_worktrees: worktrees,
  }));
  process.env.DSHPLUGIN_ADAPTER_HUB = 'http://127.0.0.1:45201';
  assert.equal(await hubAvailable(), true);
  assert.equal(hubManagesCwdLocks(), true);
  assert.equal(hubManagesWorktrees(), true);
  process.env.DSHPLUGIN_ADAPTER_HUB = 'http://127.0.0.1:45202';
  assert.equal(hubManagesCwdLocks(), false);
  assert.equal(hubManagesWorktrees(), false);
  managed = false;
  assert.equal(await hubAvailable(), true);
  assert.equal(hubManagesCwdLocks(), false);
  assert.equal(hubManagesWorktrees(), false);
  managed = true;
  worktrees = false;
  now += 10_001;
  assert.equal(await hubAvailable(), true);
  assert.equal(hubManagesCwdLocks(), true);
  assert.equal(hubManagesWorktrees(), false);
  assert.equal(probe.mock.callCount(), 3);
});

test('scheduleToggle posts to the enable or disable route', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    return new Response(JSON.stringify({ ok: true, schedule: { id: 'sched-1' } }), { status: 200 });
  };
  try {
    assert.equal(typeof hub.scheduleToggle, 'function');
    await hub.scheduleToggle('sched-1', true);
    await hub.scheduleToggle('sched-1', false);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/schedules\/sched-1\/enable$/);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[1].url, /\/schedules\/sched-1\/disable$/);
  assert.equal(calls[1].method, 'POST');
});
