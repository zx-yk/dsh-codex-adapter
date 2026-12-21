import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerRegistry } from '../src/hub/index.mjs';

// DSH attaches by the immutable session header. Tools use the independently
// movable working directory, which can be reset to the header on recovery.
function fixture(t, options = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hub-project-')));
  const [project, a, b] = ['project', 'a', 'b'].map(name => join(root, name));
  for (const dir of [project, a, b]) mkdirSync(dir);
  const config = { flash_provider: 'test', flash_model: 'test', project_path: project, ...options };
  const sessions = new Map();
  const projects = new Map();
  const runs = [];
  const workingDirectory = {
    get: session => session.cwd,
    ensure: async agent => agent.session.cwd,
    async set(agent, path) {
      agent.session.cwd = realpathSync.native(path);
      return agent.session.cwd;
    },
  };
  const workspaceRegistry = {
    resolveByPath: async path => projects.get(path),
    async create(path, title) {
      if (!projects.has(path)) projects.set(path, {
        path, title, members: new Set(),
        async attachSession(id) {
          assert.equal(sessions.get(id).header.cwd, path);
          this.members.add(id);
        },
      });
      return projects.get(path);
    },
  };
  const get = key => ({ workingDirectory, workspaceRegistry })[key];
  async function open(session, setup) {
    const listeners = new Map();
    const ctx = { get, on: (name, fn) => listeners.set(name, fn) };
    const agent = {
      ctx, session, whenIdle: async () => {},
      followup() {
        runs.push({ id: session.id, cwd: workingDirectory.get(session) });
        listeners.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    };
    await setup(ctx, agent);
    return { agent, dispose: async () => {} };
  }
  const agents = {
    async create({ sessionId, meta, setup }) {
      const session = { id: sessionId, header: Object.freeze({ ...meta }), cwd: meta.cwd };
      sessions.set(sessionId, session);
      return open(session, setup);
    },
    async resume({ resumeSessionId, setup }) {
      return open(sessions.get(resumeSessionId), setup);
    },
  };
  const registry = new WorkerRegistry({ get, agents, sessions: { flush: async () => {} } }, {});
  registry.publish = () => {}; // Never append these synthetic jobs to user history.
  registry.getConfig = () => config;
  t.after(async () => {
    await registry.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const spawn = cwd => registry.spawn({ cwd, task: 'check directory' });
  return { registry, config, spawn, sessions, projects, runs, workingDirectory, project, a, b };
}

test('default grouping shares one project across simultaneous jobs but locks and runs by task cwd', async t => {
  const { spawn, projects, runs, workingDirectory, project, a, b } = fixture(t);
  // Keep both writers live until the competing spawn has been checked.
  const set = workingDirectory.set;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  workingDirectory.set = async (...args) => { await gate; return set(...args); };
  const [first, second] = await Promise.all([spawn(a), spawn(b)]);
  try {
    await assert.rejects(spawn(a), /already held/);
  } finally {
    release();
    await Promise.all([first.promise, second.promise]);
  }
  assert.equal(first.status, 'done', first.error);
  assert.equal(second.status, 'done', second.error);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.deepEqual([first.cwd, second.cwd], [a, b]);
  assert.deepEqual([...projects.keys()], [project]);
  assert.equal(projects.get(project).title, 'Codex Tasks');
  assert.deepEqual(projects.get(project).members, new Set([first.sessionId, second.sessionId]));
  assert.deepEqual(new Set(runs), new Set([{ id: first.sessionId, cwd: a }, { id: second.sessionId, cwd: b }]));
});

test('per-cwd retains the original workspace and session header for each directory', async t => {
  const { spawn, projects, runs, a, b } = fixture(t, { project_mode: 'per-cwd' });
  for (const cwd of [a, b]) {
    const job = await spawn(cwd);
    await job.promise;
    assert.equal(job.status, 'done', job.error);
    assert.deepEqual(projects.get(cwd)?.members, new Set([job.sessionId]));
  }
  assert.deepEqual([...projects.keys()], [a, b]);
  assert.deepEqual(runs.map(run => run.cwd), [a, b]);
});

test('a failed move never runs a task in the shared project directory', async t => {
  const { spawn, workingDirectory, runs, a } = fixture(t, { project_mode: 'single' });
  workingDirectory.set = async () => { throw new Error('move rejected'); };
  const job = await spawn(a);
  await job.promise;
  assert.equal(job.status, 'failed');
  assert.deepEqual(runs, []);
});

test('rejects a move that returns a different directory without throwing', async t => {
  const { spawn, workingDirectory, runs, project, a } = fixture(t);
  workingDirectory.set = async () => project;
  const job = await spawn(a);
  await job.promise;
  assert.equal(job.status, 'failed');
  assert.deepEqual(runs, []);
});

test('a missing checkout stops continuation before any new prompt reaches the agent', async t => {
  const { registry, spawn, runs, a } = fixture(t);
  const first = await spawn(a);
  await first.promise;
  assert.equal(first.status, 'done', first.error);
  rmdirSync(a);
  const next = await registry.continueJob(first.id, 'continue');
  await next.promise;
  assert.equal(next.status, 'failed');
  assert.equal(next.handle, null);
  assert.equal(next.workspaceHeld, false);
  assert.deepEqual(runs, [{ id: first.sessionId, cwd: a }]);
});

for (const kind of ['warm', 'cold']) {
  test(`${kind} continuation restores the real task cwd even after the grouping preference changes`, async t => {
    const { registry, config, spawn, sessions, runs, projects, project, a } = fixture(t, { project_name: 'My tasks' });
    const first = await spawn(a);
    await first.promise;
    assert.equal(first.status, 'done', first.error);
    assert.equal(projects.get(project)?.title, 'My tasks');
    if (kind === 'cold') registry.releaseIdle(first);
    config.project_mode = 'per-cwd';
    sessions.get(first.sessionId).cwd = project;
    const next = await registry.continueJob(first.id, 'continue');
    await next.promise;
    assert.equal(next.status, 'done', next.error);
    assert.equal(next.sessionId, first.sessionId);
    assert.deepEqual(runs, [{ id: first.sessionId, cwd: a }, { id: first.sessionId, cwd: a }]);
    assert.deepEqual([...projects.keys()], [project]);
  });
}
