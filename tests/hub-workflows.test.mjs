import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// History, locks and the worktree pool must stay inside the test home.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-hub-workflows-')));
process.env.HOME = process.env.USERPROFILE = home;
process.env.DSH_HOME = join(home, '.dsh');
test.after(() => rmSync(home, { recursive: true, force: true }));
const { WorkerRegistry } = await import('../src/hub/index.mjs');
const { buildWorkflowStore } = await import('../src/hub-extras.mjs');
const { appendHistory } = await import('../src/history.mjs');
const { listWorktrees } = await import('../src/worktree.mjs');
const { acquireCwdLock } = await import('../src/cwd-lock.mjs');

function gate() {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { open, promise };
}

// The registry, waiters, cancellation and journal are real. Only the host agent is simulated.
function fixture(t, work = () => {}) {
  const cwd = mkdtempSync(join(home, 'repo-'));
  const file = join(cwd, 'workflows.json');
  const calls = [];
  const agents = {
    async create({ sessionId, meta, setup }) {
      const listeners = new Map();
      const ctx = { get: () => undefined, on: (event, fn) => listeners.set(event, fn) };
      const session = { id: sessionId };
      let turn;
      const agent = {
        session, ctx, whenIdle: () => turn,
        followup() {
          calls.push(meta.cwd);
          turn = Promise.resolve().then(() => work(meta.cwd, calls.length)).then(() => {
            listeners.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
          });
        },
      };
      await setup(ctx, agent);
      return { agent, dispose: async () => {} };
    },
  };
  const hub = new WorkerRegistry({ get: () => undefined, agents, sessions: { flush: async () => {} } }, {});
  hub.publish = () => {};
  hub.getConfig = () => ({ flash_provider: 'test', flash_model: 'test' });
  t.after(() => hub.dispose());
  const store = buildWorkflowStore(hub, { file });
  const start = (step = {}, rest = []) => {
    const template = store.saveTemplate({ name: 'workflow', steps: [{ id: 'a', task: 'first', cwd, ...step }, ...rest] });
    return store.startRun(template.id);
  };
  return { cwd, file, calls, hub, store, start };
}

test('a registry wait timeout polls the same worker again in milliseconds', async t => {
  const release = gate();
  const { start, calls, hub } = fixture(t, () => release.promise);
  const wait = hub.wait.bind(hub);
  const polls = [];
  hub.wait = (id, ms) => {
    polls.push([id, ms]);
    if (polls.length === 1) return wait(id, 0);
    release.open();
    return wait(id, ms);
  };
  const run = await start({ timeout_seconds: 7 });
  assert.equal(run.status, 'done', run.steps[0].error);
  assert.deepEqual(polls, Array(2).fill([run.steps[0].jobId, 7000]));
  assert.equal(calls.length, 1);
});

test('resume reattaches to an active worker after a wait exception', async t => {
  const release = gate();
  const { start, hub, store, calls, cwd } = fixture(t, () => release.promise);
  const wait = hub.wait.bind(hub);
  hub.wait = async () => { throw new Error('wait interrupted'); };
  const paused = await start({}, [{ id: 'b', task: 'next', depends_on: ['a'], cwd }]);
  assert.equal(paused.status, 'interrupted');
  assert.equal(paused.steps[1].status, 'pending');
  assert.equal(hub.jobs.get(paused.steps[0].jobId).status, 'running');
  hub.wait = wait;
  const pending = store.resumeRun(paused.id);
  release.open();
  const resumed = await pending;
  assert.equal(resumed.status, 'done', resumed.steps[1].error);
  assert.equal(resumed.steps[0].jobId, paused.steps[0].jobId);
  assert.deepEqual(resumed.steps.map(step => step.attempts), [1, 1]);
  assert.equal(calls.length, 2);
});

test('reloading a running or legacy failed journal checks history before dispatching', async t => {
  const { start, hub, file, calls } = fixture(t);
  const finished = await start();
  const jobId = finished.steps[0].jobId;
  appendHistory({ ...hub.jobs.get(jobId), result: 'already finished' });
  hub.jobs.delete(jobId);
  const journal = JSON.parse(readFileSync(file, 'utf8'));
  const [run] = journal.runs;
  const [step] = run.steps;
  delete step.jobStatus;
  delete step.result;
  run.status = step.status = 'failed';
  step.error = 'hub.get is not a function';
  writeFileSync(file, JSON.stringify(journal));
  const recovered = await buildWorkflowStore(hub, { file }).resumeRun(run.id);
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.steps[0].result, 'already finished');
  assert.equal(recovered.steps[0].jobId, jobId);

  run.status = step.status = 'running';
  step.jobId = 'unknown-job';
  writeFileSync(file, JSON.stringify(journal));
  const reloaded = buildWorkflowStore(hub, { file });
  assert.equal(reloaded.getRun(run.id).status, 'interrupted');
  const missing = await reloaded.resumeRun(run.id);
  assert.equal(missing.status, 'interrupted');
  assert.match(missing.steps[0].error, /unknown-job/);
  assert.equal(calls.length, 1);
});

test('resume before registration reuses the attempt key and journals the worker before it starts', async t => {
  const { start, hub, file, cwd, calls } = fixture(t);
  const before = join(cwd, 'before.json'), registered = join(cwd, 'registered.json');
  let loads = 0;
  hub.ctx.get = name => name === 'loader' ? { async await() {
    if (++loads !== 2) return;
    copyFileSync(file, before);
    throw new Error('simulated stop in loader');
  } } : undefined;
  const initial = await start({}, [{ id: 'b', cwd, task: 'next', depends_on: ['a'] }]);
  assert.equal(initial.status, 'failed');
  const prior = JSON.parse(readFileSync(before, 'utf8')).runs[0];
  assert.ok(prior.steps[1].dispatchKey);
  assert.equal(prior.steps[1].jobId, undefined);
  const create = hub.ctx.agents.create;
  hub.ctx.agents.create = async spec => {
    copyFileSync(before, registered);
    return create(spec);
  };
  const resumed = await buildWorkflowStore(hub, { file: before }).resumeRun(prior.id);
  assert.equal(resumed.status, 'done', resumed.steps[1].error);
  assert.deepEqual(resumed.steps.map(step => step.attempts), [1, 1]);
  const step = resumed.steps[1];
  assert.equal(hub.jobs.get(step.jobId).idempotencyKey, prior.steps[1].dispatchKey);
  assert.equal(JSON.parse(readFileSync(registered, 'utf8')).runs[0].steps[1].jobId, step.jobId);
  assert.equal(calls.length, 2);

  // A known registration with no live worker or history is uncertain. Do not start another.
  const finished = hub.jobs.get(step.jobId);
  hub.jobs.delete(step.jobId);
  const missing = await buildWorkflowStore(hub, { file: registered }).resumeRun(prior.id);
  assert.equal(missing.status, 'interrupted');
  assert.equal(calls.length, 2);

  // An older snapshot with only the key still finds the completed worker in history.
  appendHistory({ ...finished, result: 'already finished' });
  const journal = JSON.parse(readFileSync(before, 'utf8'));
  journal.runs = [prior];
  writeFileSync(before, JSON.stringify(journal));
  const recovered = await buildWorkflowStore(hub, { file: before }).resumeRun(prior.id);
  assert.equal(recovered.steps[1].jobId, step.jobId);
  assert.equal(recovered.steps[1].result, 'already finished');
  assert.equal(calls.length, 2);

  // An old journal without either identifier is also ambiguous.
  delete prior.steps[1].dispatchKey;
  writeFileSync(before, JSON.stringify(journal));
  const legacy = await buildWorkflowStore(hub, { file: before }).resumeRun(prior.id);
  assert.equal(legacy.status, 'interrupted');
  assert.equal(calls.length, 2);
});

test('cancelling a workflow stops the registry worker and skips later steps', async t => {
  const started = gate(), release = gate();
  const { start, store, hub, calls, cwd } = fixture(t, () => { started.open(); return release.promise; });
  const pending = start({}, [{ id: 'b', task: 'later', cwd }]);
  await started.promise;
  const [run] = store.listRuns();
  const job = hub.jobs.get(run.steps[0].jobId);
  await store.cancelRun(run.id);
  release.open();
  await job.promise;
  assert.equal(job.status, 'cancelled');
  assert.equal((await pending).status, 'cancelled');
  assert.deepEqual(store.getRun(run.id).steps.map(step => step.status), ['skipped', 'skipped']);
  assert.equal(calls.length, 1);
});

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

test('retry preserves the source subdirectory in a moved worktree and refuses to replace a missing checkout', async t => {
  const { start, store, cwd, calls } = fixture(t, (dir, attempt) => {
    if (attempt === 1) {
      assert.equal(readFileSync(join(dir, 'tracked'), 'utf8'), 'module');
      writeFileSync(join(dir, 'tracked'), 'unfinished edit');
      throw new Error('stopped');
    }
    assert.equal(readFileSync(join(dir, 'tracked'), 'utf8'), 'unfinished edit');
  });
  git(cwd, 'init', '-q');
  const moduleDir = join(cwd, 'nested', 'project space');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(join(moduleDir, 'tracked'), 'module');
  writeFileSync(join(cwd, 'tracked'), 'original');
  git(cwd, 'add', 'tracked', 'nested');
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
  const failed = await start({ cwd: moduleDir, isolation: 'worktree' });
  const tree = failed.steps[0].worktree;
  const moved = join(home, 'relocated checkout');
  git(cwd, 'worktree', 'move', tree.path, moved);
  git(moved, 'branch', '-m', 'other');
  const missing = await store.resumeRun(failed.id);
  assert.equal(missing.status, 'failed');
  assert.match(missing.steps[0].error, /worktree/);
  assert.equal(calls.length, 1);

  git(moved, 'branch', '-m', tree.branch);
  const result = await store.resumeRun(failed.id);
  assert.equal(result.status, 'done', result.steps[0].error);
  assert.equal(result.steps[0].worktree.path, moved);
  assert.equal(result.steps[0].worktree.branch, tree.branch);
  assert.deepEqual(calls, [tree.path, moved].map(dir => join(dir, 'nested', 'project space')));
  assert.equal(listWorktrees(cwd).length, 2);
  assert.equal(readFileSync(join(moduleDir, 'tracked'), 'utf8'), 'module');
  assert.equal(readFileSync(join(moved, 'tracked'), 'utf8'), 'original');
  assert.equal(readFileSync(join(cwd, 'tracked'), 'utf8'), 'original');
});

test('an isolated step writes on its own branch, reuses it on retry and cleans a rejected checkout', async t => {
  const { start, store, cwd, calls, hub } = fixture(t, (dir, attempt) => {
    if (attempt === 1) {
      writeFileSync(join(dir, 'tracked'), 'edit');
      throw new Error('failed after edit');
    }
    assert.equal(readFileSync(join(dir, 'tracked'), 'utf8'), 'edit');
  });
  git(cwd, 'init', '-q');
  writeFileSync(join(cwd, 'tracked'), 'original');
  git(cwd, 'add', 'tracked');
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
  const failed = await start({ isolation: 'worktree' });
  const [step] = failed.steps;
  assert.match(step.error, /failed after edit/);
  const tree = step.worktree;
  assert.notEqual(resolve(tree.path), cwd);
  assert.equal(tree.path, hub.jobs.get(step.jobId).cwd);
  assert.equal(tree.branch, git(tree.path, 'branch', '--show-current'));
  assert.notEqual(tree.branch, git(cwd, 'branch', '--show-current'));
  assert.equal(readFileSync(join(cwd, 'tracked'), 'utf8'), 'original');
  const resumed = await store.resumeRun(failed.id);
  assert.equal(resumed.status, 'done', resumed.steps[0].error);
  assert.deepEqual(calls, [tree.path, tree.path]);
  const rejected = await start({ isolation: 'worktree', role: 'invalid' });
  assert.match(rejected.steps[0].error, /role/);

  // Force registration to fail *after* a checkout. Only the new one can go.
  const lock = acquireCwdLock({ cwd: join(home, '.dsh', 'worktrees'), jobId: 'owner', mode: 'hub-host', backend: 'hub' });
  try {
    await assert.rejects(hub.spawn({
      task: 'busy', cwd, isolation: 'worktree', manage_lock: true, queue_if_busy: false,
    }), /held by running job owner/);
  } finally { lock.release(); }
  assert.equal(listWorktrees(cwd).length, 2);
  assert.equal(git(cwd, 'branch', '--format=%(refname:short)', '--list', 'dsh/*'), tree.branch);
  assert.equal(readFileSync(join(tree.path, 'tracked'), 'utf8'), 'edit');
});
