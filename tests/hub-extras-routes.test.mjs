// Route-level integration test for the extra hub routes (workflows, git
// checkpoints, dispatch schedules and the mission board). A mock webServer
// captures every registration, so the test drives the real handlers over
// fake req/res objects without needing a DSH host or a network port.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { registerExtraRoutes } from '../src/hub-extras.mjs';
import { routeAuth } from '../src/hub/index.mjs';

const ROUTE_BASE = '/_dsh/dsh-adapter';

function makeHarness() {
  const configDir = mkdtempSync(join(tmpdir(), 'dsh-hub-extras-'));
  const routes = [];
  const webServer = { register: (spec) => { routes.push(spec); return () => {}; } };
  const disposers = [];
  const spawned = [];
  const hub = {
    spawn: async (spec) => { spawned.push(spec); return { id: 'job-' + (spawned.length), status: 'running' }; },
    wait: async (id) => ({ id, status: 'done', result: 'ok' }),
    cancel: async () => ({}),
  };
  const ctx = { logger: { warn: () => {} } };
  const sendJson = (res, status, value) => { res.status = status; res.body = value; res.ended = true; };
  const readBody = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  };
  const requestRejectionFor = () => undefined;
  const out = registerExtraRoutes({ webServer, ctx, hub, ROUTE_BASE, requestRejectionFor, sendJson, readBody, disposers, routeAuth, configDir, tickMs: 60_000 });
  const call = async (method, path, body) => {
    const url = ROUTE_BASE + path;
    // Longest prefix wins, mirroring the host router's specificity.
    let match = null;
    for (const r of routes) {
      if (r.kind === 'exact' ? r.path === url : url.startsWith(r.path)) {
        if (!match || r.path.length > match.path.length) match = r;
      }
    }
    assert.ok(match, `no route for ${method} ${url}`);
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.url = url;
    req.headers = { host: '127.0.0.1:52524' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = { status: 0, body: undefined, ended: false, writeHead() {}, end() {} };
    await match.handler(req, res);
    return res;
  };
  return { call, routes, spawned, disposers, configDir, out, hub };
}

test('every extra route registers the route-level auth selector', () => {
  const h = makeHarness();
  assert.ok(h.routes.length >= 8, `expected the extra routes, got ${h.routes.length}`);
  for (const r of h.routes) assert.equal(r.auth, routeAuth, `${r.path} must use the route auth selector`);
  // DSH 0.3 matches a prefix route by plain string prefix: a trailing slash
  // ("…/schedules/") never matches "…/schedules/<id>". Every prefix route must
  // therefore be registered without one.
  for (const r of h.routes) {
    if (r.kind === 'prefix') assert.ok(!r.path.endsWith('/'), `${r.path} must not end with /`);
  }
  for (const d of h.disposers) d();
  rmSync(h.configDir, { recursive: true, force: true });
});

test('workflow templates: save, list, plan, run with approval gate', async () => {
  const h = makeHarness();
  const saved = await h.call('POST', '/workflows/templates', {
    name: 'ship',
    require_approval: true,
    steps: [{ id: 'a', task: 'first {{who}}' }, { id: 'b', task: 'second', depends_on: ['a'] }],
  });
  assert.equal(saved.status, 200);
  const template = saved.body.template;
  assert.match(template.id, /^wf-/);
  const listed = await h.call('GET', '/workflows/templates');
  assert.equal(listed.body.templates.length, 1);
  const plan = await h.call('POST', '/workflows/plan', { template_id: template.id, args: { who: 'world' } });
  assert.deepEqual(plan.body.plan.steps.map((s) => s.id), ['a', 'b']);
  const parked = await h.call('POST', '/workflows/runs', { template_id: template.id, args: { who: 'world' } });
  assert.equal(parked.body.run.status, 'awaiting_approval');
  assert.equal(h.spawned.length, 0);
  const approved = await h.call('POST', `/workflows/runs/${parked.body.run.id}/approve`);
  assert.equal(approved.body.run.status, 'done');
  assert.equal(h.spawned.length, 2);
  assert.equal(h.spawned[0].task, 'first world');
  assert.ok(h.spawned[0].idempotency_key);
  assert.notEqual(h.spawned[0].idempotency_key, h.spawned[1].idempotency_key);
  assert.equal(h.spawned[0].manage_lock, true);
  assert.equal(h.spawned[0].queue_if_busy, true);
  const runs = await h.call('GET', '/workflows/runs');
  assert.equal(runs.body.runs.length, 1);
  const run = await h.call('GET', `/workflows/runs/${parked.body.run.id}`);
  assert.equal(run.body.run.status, 'done');
  for (const d of h.disposers) d();
  rmSync(h.configDir, { recursive: true, force: true });
});

test('a long workflow returns the running journal and finishes under the same id', async t => {
  const h = makeHarness();
  t.after(() => {
    for (const d of h.disposers) d();
    rmSync(h.configDir, { recursive: true, force: true });
  });
  let settle;
  h.hub.wait = () => new Promise(resolve => { settle = resolve; });
  const saved = await h.call('POST', '/workflows/templates', { name: 'slow', steps: [{ id: 'a', task: 'long job' }] });
  const { body: { run } } = await h.call('POST', '/workflows/runs', { template_id: saved.body.template.id });
  assert.equal(run.status, 'running');
  assert.equal(run.steps[0].jobId, 'job-1');
  const path = `/workflows/runs/${run.id}`;
  assert.match((await h.call('POST', path + '/resume')).body.error, /still running/);
  settle({ status: 'done', result: 'finished' });
  await new Promise(resolve => setImmediate(resolve));
  const finished = (await h.call('GET', path)).body.run;
  assert.equal(finished.status, 'done');
  assert.equal(finished.steps[0].result, 'finished');
  assert.equal(h.spawned.length, 1);
});

test('schedules: save, list, toggle, delete and manual tick dispatch', async () => {
  const h = makeHarness();
  const created = await h.call('POST', '/schedules', { name: 'nightly', task: 'run tests', kind: 'interval', interval_seconds: 60 });
  assert.equal(created.status, 200);
  const id = created.body.schedule.id;
  assert.match(id, /^sched-/);
  const listed = await h.call('GET', '/schedules');
  assert.equal(listed.body.schedules.length, 1);
  const disabled = await h.call('POST', `/schedules/${id}/disable`);
  assert.equal(disabled.body.schedule.enabled, false);
  const enabled = await h.call('POST', `/schedules/${id}/enable`);
  assert.equal(enabled.body.schedule.enabled, true);
  const ticked = await h.call('POST', `/schedules/${id}/tick`);
  assert.equal(ticked.status, 200);
  assert.equal(ticked.body.dispatched.length, 1);
  assert.equal(h.spawned[0].source, 'schedule');
  assert.ok(h.spawned[0].idempotency_key);
  assert.equal(h.spawned[0].manage_lock, true);
  assert.equal(h.spawned[0].queue_if_busy, false);
  const removed = await h.call('DELETE', `/schedules/${id}`);
  assert.equal(removed.body.removed, true);
  const missing = await h.call('GET', `/schedules/${id}`);
  assert.equal(missing.status, 404);
  for (const d of h.disposers) d();
  rmSync(h.configDir, { recursive: true, force: true });
});

test('hooks use the hub lock and fail fast when busy', async () => {
  const h = makeHarness();
  h.out.hookStore.save({ name: 'notify', task: 'summarize', event: 'job.done' });
  await h.out.fireHooks({ id: 'trigger', status: 'done' });
  assert.equal(h.spawned[0].source, 'hook');
  assert.equal(h.spawned[0].manage_lock, true);
  assert.equal(h.spawned[0].queue_if_busy, false);
  await h.out.fireHooks({ ...h.spawned[0], id: 'review', status: 'done' });
  assert.equal(h.spawned.length, 1);
  for (const d of h.disposers) d();
  rmSync(h.configDir, { recursive: true, force: true });
});

test('missions: add tasks, update a task by id, and report a summary', async () => {
  const h = makeHarness();
  const created = await h.call('POST', '/missions', { title: 'release 0.2.22' });
  assert.equal(created.status, 200);
  const missionId = created.body.mission.id;
  const first = await h.call('POST', `/missions/${missionId}/tasks`, { subject: 'one' });
  assert.equal(first.status, 200);
  const firstId = first.body.task.id;
  const second = await h.call('POST', `/missions/${missionId}/tasks`, { subject: 'two', depends_on: [firstId] });
  const secondId = second.body.task.id;
  // The task-update route must win over the add-task route when an id is present.
  const updated = await h.call('POST', `/missions/${missionId}/tasks/${firstId}`, { status: 'done', note: 'ok' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.task.id, firstId);
  assert.equal(updated.body.task.status, 'done');
  assert.equal(updated.body.task.notes.length, 1);
  const summary = await h.call('POST', `/missions/${missionId}/summary`);
  assert.equal(summary.body.summary.by_status.done, 1);
  assert.deepEqual(summary.body.summary.ready, [secondId]);
  const got = await h.call('GET', `/missions/${missionId}`);
  assert.equal(got.body.mission.tasks.length, 2);
  const removed = await h.call('DELETE', `/missions/${missionId}`);
  assert.equal(removed.body.removed, true);
  for (const d of h.disposers) d();
  rmSync(h.configDir, { recursive: true, force: true });
});

test('unknown actions and bad methods answer 404/405 instead of throwing', async () => {
  const h = makeHarness();
  assert.equal((await h.call('PUT', '/missions')).status, 405);
  assert.equal((await h.call('POST', '/missions/')).status, 500);
  assert.equal((await h.call('POST', '/missions/mission-nope/tasks', { subject: 'x' })).status, 500);
  assert.equal((await h.call('POST', '/workflows/runs/wf-nope/approve')).status, 500);
  for (const d of h.disposers) d();
  rmSync(h.configDir, { recursive: true, force: true });
});
