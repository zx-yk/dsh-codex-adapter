// Workflow store: template validation, plan order, approval gate, journaled
// execution, failure/resume, cancellation, persistence caps and reload.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createWorkflowStore } from '../src/workflows.mjs';

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-workflows-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'workflows.json');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Records dispatch/wait/cancel calls; `outcome(spec)` decides how each job settles.
function fakeWorkers({ outcome = () => ({ status: 'done' }) } = {}) {
  const calls = { dispatch: [], wait: [], cancel: [] };
  const jobs = new Map();
  let seq = 0;
  return {
    calls,
    async dispatch(spec) {
      const id = `job-${++seq}`;
      jobs.set(id, { id, spec });
      calls.dispatch.push({ id, spec });
      return { id, status: 'running' };
    },
    async wait(jobId, timeoutSeconds) {
      calls.wait.push({ jobId, timeoutSeconds });
      return { id: jobId, ...outcome(jobs.get(jobId).spec) };
    },
    async cancel(jobId) {
      calls.cancel.push(jobId);
    },
  };
}

test('saveTemplate rejects invalid templates without storing them', (t) => {
  const store = createWorkflowStore({ file: tempFile(t) });
  assert.throws(() => store.saveTemplate({ name: '', steps: [{ id: 'a', task: 'x' }] }), /name/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [] }), /at least one step/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [{ id: 'a', task: 'x' }, { id: 'a', task: 'y' }] }), /duplicate/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [{ id: 'a', task: 'x', depends_on: ['ghost'] }] }), /unknown/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [
    { id: 'a', task: 'x', depends_on: ['b'] },
    { id: 'b', task: 'y', depends_on: ['a'] },
  ] }), /cycle/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [{ id: 'a', task: 'x', depends_on: ['a'] }] }), /cycle/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [{ id: 'a', task: '   ' }] }), /task/i);
  assert.throws(() => store.saveTemplate({ name: 'x', steps: [{ id: '', task: 'x' }] }), /id/i);
  assert.equal(store.listTemplates().length, 0);
});

test('saveTemplate generates wf- ids, normalizes defaults and keeps createdAt on update', (t) => {
  let clock = '2026-01-01T00:00:00.000Z';
  const store = createWorkflowStore({ file: tempFile(t), now: () => clock });
  const first = store.saveTemplate({ name: ' build ', steps: [{ id: 'compile', task: 'compile' }, { id: 'test', task: 'test', depends_on: ['compile'] }] });
  assert.match(first.id, /^wf-[a-z0-9]+$/);
  assert.equal(first.name, 'build');
  assert.equal(first.description, '');
  assert.equal(first.require_approval, false);
  assert.equal(first.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(first.updatedAt, first.createdAt);
  assert.deepEqual(first.steps[0].depends_on, []);
  assert.deepEqual(first.steps[1].depends_on, ['compile']);

  clock = '2026-01-02T00:00:00.000Z';
  const updated = store.saveTemplate({ ...first, name: 'build v2' });
  assert.equal(updated.id, first.id);
  assert.equal(updated.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(updated.updatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(store.listTemplates().length, 1);
  assert.equal(store.getTemplate(first.id).name, 'build v2');
  assert.equal(store.getTemplate('wf-missing'), null);
});

test('planRun returns a stable topological order with args resolved and dispatches nothing', (t) => {
  const workers = fakeWorkers();
  const store = createWorkflowStore({ file: tempFile(t), ...workers });
  const template = store.saveTemplate({
    name: 'release',
    steps: [
      { id: 'test', task: 'test {{repo}} on {{branch}}', depends_on: ['build'] },
      { id: 'build', task: 'build {{repo}}' },
      { id: 'lint', task: 'lint', cwd: '{{workdir}}' },
      { id: 'announce', task: 'announce {{missing}}', depends_on: ['test', 'lint'] },
    ],
  });
  const plan = store.planRun(template.id, { repo: 'dsh', branch: 'main', workdir: 'C:/work' });
  assert.deepEqual(plan.order, ['build', 'test', 'lint', 'announce']);
  assert.deepEqual(plan.steps.map((step) => step.id), plan.order);
  assert.deepEqual(plan.steps.map((step) => step.task), ['build dsh', 'test dsh on main', 'lint', 'announce {{missing}}']);
  assert.equal(plan.steps[2].cwd, 'C:/work');
  assert.deepEqual(plan.steps[0].depends_on, []);
  assert.deepEqual(plan.steps[3].depends_on, ['test', 'lint']);
  assert.deepEqual(plan.template, store.getTemplate(template.id));
  assert.equal(workers.calls.dispatch.length, 0);
  assert.equal(store.listRuns().length, 0);
  assert.throws(() => store.planRun('wf-missing'), /not found/i);
});

test('require_approval parks the run without dispatch; approveRun executes it', async (t) => {
  const workers = fakeWorkers();
  const store = createWorkflowStore({ file: tempFile(t), ...workers });
  const template = store.saveTemplate({
    name: 'guarded',
    require_approval: true,
    steps: [{ id: 'one', task: 'one' }, { id: 'two', task: 'two', depends_on: ['one'] }],
  });
  const run = await store.startRun(template.id, { args: { x: 1 } });
  assert.equal(run.status, 'awaiting_approval');
  assert.equal(run.startedAt, undefined);
  assert.equal(run.endedAt, undefined);
  assert.deepEqual(run.args, { x: 1 });
  assert.deepEqual(run.steps.map((step) => step.status), ['pending', 'pending']);
  assert.equal(workers.calls.dispatch.length, 0);
  assert.equal(store.getRun(run.id).status, 'awaiting_approval');
  await assert.rejects(store.resumeRun(run.id), /approval/i);

  const finished = await store.approveRun(run.id);
  assert.equal(finished.status, 'done');
  assert.equal(workers.calls.dispatch.length, 2);
  assert.deepEqual(finished.steps.map((step) => step.status), ['done', 'done']);
  assert.ok(finished.startedAt);
  assert.ok(finished.endedAt);
  await assert.rejects(store.approveRun(run.id), /not awaiting approval/i);

  const direct = await store.startRun(template.id, { approved: true });
  assert.equal(direct.status, 'done');
  assert.equal(workers.calls.dispatch.length, 4);
});

test('happy path runs steps in dependency order with arg substitution and journals every step', async (t) => {
  const file = tempFile(t);
  const workers = fakeWorkers({ outcome: (spec) => ({ status: 'done', result: `out:${spec.id}:${spec.task}` }) });
  const store = createWorkflowStore({ file, ...workers });
  const template = store.saveTemplate({
    name: 'deploy',
    steps: [
      { id: 'fetch', task: 'fetch {{repo}}', timeout_seconds: 10 },
      { id: 'build', task: 'build {{repo}} @ {{ref}}', cwd: '/srv/{{repo}}', depends_on: ['fetch'], tier: 'pro', effort: 'high' },
      { id: 'ship', task: 'ship {{ref}}', depends_on: ['build'] },
    ],
  });
  const run = await store.startRun(template.id, { args: { repo: 'dsh', ref: 'v1' } });
  assert.equal(run.status, 'done');
  assert.equal(run.name, 'deploy');
  assert.equal(run.templateId, template.id);
  assert.deepEqual(run.args, { repo: 'dsh', ref: 'v1' });
  assert.deepEqual(workers.calls.dispatch.map((call) => call.spec.id), ['fetch', 'build', 'ship']);
  assert.deepEqual(workers.calls.dispatch.map((call) => call.spec.task), ['fetch dsh', 'build dsh @ v1', 'ship v1']);
  assert.equal(workers.calls.dispatch[1].spec.cwd, '/srv/dsh');
  assert.equal(workers.calls.dispatch[1].spec.tier, 'pro');
  assert.equal(workers.calls.dispatch[1].spec.effort, 'high');
  assert.equal(workers.calls.dispatch[0].spec.timeout_seconds, 10);
  assert.deepEqual(workers.calls.wait, [
    { jobId: workers.calls.dispatch[0].id, timeoutSeconds: 10 },
    { jobId: workers.calls.dispatch[1].id, timeoutSeconds: undefined },
    { jobId: workers.calls.dispatch[2].id, timeoutSeconds: undefined },
  ]);
  for (const [i, step] of run.steps.entries()) {
    assert.equal(step.id, ['fetch', 'build', 'ship'][i]);
    assert.equal(step.status, 'done');
    assert.equal(step.attempts, 1);
    assert.equal(step.jobId, workers.calls.dispatch[i].id);
    assert.equal(step.result, `out:${step.id}:${workers.calls.dispatch[i].spec.task}`);
    assert.ok(step.startedAt);
    assert.ok(step.endedAt);
    assert.equal(step.error, undefined);
  }

  const persisted = JSON.parse(readFileSync(file, 'utf8'));
  const storedRun = persisted.runs.find((entry) => entry.id === run.id);
  assert.equal(storedRun.status, 'done');
  assert.equal(storedRun.steps[1].jobId, workers.calls.dispatch[1].id);
  assert.equal(storedRun.steps[1].result, 'out:build:build dsh @ v1');
});

test('a failed step skips its dependents and fails the run; resume re-runs only failed and skipped steps', async (t) => {
  let broken = true;
  const workers = fakeWorkers({
    outcome: (spec) => (spec.task === 'test' && broken ? { status: 'failed', error: 'tests are red' } : { status: 'done', result: `ok:${spec.task}` }),
  });
  const store = createWorkflowStore({ file: tempFile(t), ...workers });
  const template = store.saveTemplate({
    name: 'pipeline',
    steps: [
      { id: 'setup', task: 'setup' },
      { id: 'test', task: 'test', depends_on: ['setup'] },
      { id: 'deploy', task: 'deploy', depends_on: ['test'] },
      { id: 'docs', task: 'docs' },
    ],
  });
  const first = await store.startRun(template.id);
  assert.equal(first.status, 'failed');
  assert.deepEqual(first.steps.map((step) => [step.id, step.status]), [
    ['setup', 'done'], ['test', 'failed'], ['deploy', 'skipped'], ['docs', 'done'],
  ]);
  assert.equal(first.steps[1].error, 'tests are red');
  assert.match(first.steps[2].error, /test/);
  assert.ok(first.endedAt);
  assert.deepEqual(workers.calls.dispatch.map((call) => call.spec.id), ['setup', 'test', 'docs']);
  assert.equal(workers.calls.dispatch[0].spec.runId, first.id);
  assert.equal(workers.calls.dispatch[0].spec.stepId, 'setup');

  broken = false;
  const resumed = await store.resumeRun(first.id);
  assert.equal(resumed.status, 'done');
  assert.deepEqual(resumed.steps.map((step) => [step.id, step.status, step.attempts]), [
    ['setup', 'done', 1], ['test', 'done', 2], ['deploy', 'done', 1], ['docs', 'done', 1],
  ]);
  assert.deepEqual(workers.calls.dispatch.slice(3).map((call) => call.spec.id), ['test', 'deploy']);
  assert.notEqual(workers.calls.dispatch[1].spec.idempotency_key, workers.calls.dispatch[3].spec.idempotency_key);
  assert.equal(resumed.steps[1].error, undefined);
  assert.equal(resumed.steps[2].error, undefined);
  assert.equal(store.getRun(first.id).status, 'done');

  const before = workers.calls.dispatch.length;
  await store.resumeRun(first.id);
  assert.equal(workers.calls.dispatch.length, before); // a done run is not executed again
});

test('resumeRun refuses while the run is still executing', async (t) => {
  const started = deferred();
  const gate = deferred();
  const workers = fakeWorkers();
  workers.dispatch = async (spec) => { started.resolve(); return { id: 'job-x', status: 'running' }; };
  workers.wait = async () => { await gate.promise; return { id: 'job-x', status: 'done', result: 'ok' }; };
  const store = createWorkflowStore({ file: tempFile(t), ...workers });
  const template = store.saveTemplate({ name: 'slow', steps: [{ id: 'a', task: 'a' }] });
  const pending = store.startRun(template.id);
  await started.promise;
  const running = store.listRuns()[0];
  assert.equal(running.status, 'running');
  assert.equal(running.steps[0].status, 'running');
  await assert.rejects(store.resumeRun(running.id), /running/i);
  gate.resolve();
  const done = await pending;
  assert.equal(done.status, 'done');
});

test('a lost dispatch response keeps the key until registration and then waits for that job', async t => {
  const file = tempFile(t);
  const keys = [];
  const workers = {
    async dispatch(spec, previous, register) {
      keys.push(spec.idempotency_key);
      if (keys.length === 2) register({ id: 'accepted' });
      throw new Error('lost response');
    },
    async wait(id) { assert.equal(id, 'accepted'); return { status: 'done' }; },
    async cancel() {},
  };
  const store = createWorkflowStore({ file, ...workers });
  const template = store.saveTemplate({ name: 'lost', steps: [{ id: 'a', task: 'a' }] });
  const first = await store.startRun(template.id);
  assert.equal(first.status, 'failed');
  const resumed = await createWorkflowStore({ file, ...workers }).resumeRun(first.id);
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.steps[0].jobId, 'accepted');
  assert.equal(keys[0], keys[1]);
});

test('cancelRun cancels the active job, marks pending steps skipped, and the run can be resumed', async (t) => {
  const started = deferred();
  const gate = deferred();
  const cancelled = [];
  // The store captures wait/cancel once, so the swapped-out `waitImpl` is what lets
  // the test simulate a healthy worker after the cancellation.
  let waitImpl = async (jobId) => {
    await gate.promise;
    return { id: jobId, status: 'cancelled' };
  };
  const workers = {
    calls: { dispatch: [] },
    async dispatch(spec) {
      workers.calls.dispatch.push({ id: 'job-1', spec });
      started.resolve();
      return { id: 'job-1', status: 'running' };
    },
    wait: (jobId, timeoutSeconds) => waitImpl(jobId, timeoutSeconds),
    async cancel(jobId) {
      cancelled.push(jobId);
      gate.resolve();
    },
  };
  const store = createWorkflowStore({ file: tempFile(t), ...workers });
  const template = store.saveTemplate({ name: 'long', steps: [
    { id: 'a', task: 'a' },
    { id: 'b', task: 'b', depends_on: ['a'] },
    { id: 'c', task: 'c', depends_on: ['b'] },
  ] });
  const pending = store.startRun(template.id);
  await started.promise;
  const run = store.listRuns()[0];
  assert.equal(run.steps[0].status, 'running');
  assert.equal(run.steps[0].jobId, 'job-1');
  const cancelledRun = await store.cancelRun(run.id);
  assert.equal(cancelledRun.status, 'cancelled');
  assert.deepEqual(cancelledRun.steps.map((step) => step.status), ['skipped', 'skipped', 'skipped']);
  assert.deepEqual(cancelled, ['job-1']);
  const final = await pending;
  assert.equal(final.status, 'cancelled');
  assert.deepEqual(final.steps.map((step) => step.status), ['skipped', 'skipped', 'skipped']);
  assert.ok(final.endedAt);
  assert.equal(store.getRun(run.id).status, 'cancelled');
  await assert.rejects(store.cancelRun('run-missing'), /not found/i);

  // Once the worker is healthy again, resume re-runs exactly the skipped steps.
  waitImpl = async (jobId) => ({ id: jobId, status: 'done', result: 'resumed' });
  const resumed = await store.resumeRun(run.id);
  assert.equal(resumed.status, 'done');
  assert.equal(workers.calls.dispatch.length, 4);
  assert.deepEqual(resumed.steps.map((step) => step.status), ['done', 'done', 'done']);
});

test('cancelRun during an in-flight dispatch cancels the job that arrives next and skips the rest', async (t) => {
  const dispatchStarted = deferred();
  const releaseDispatch = deferred();
  const cancelled = [];
  const store = createWorkflowStore({
    file: tempFile(t),
    async dispatch() { dispatchStarted.resolve(); await releaseDispatch.promise; return { id: 'late-job', status: 'running' }; },
    async wait() { throw new Error('wait must not be called for a cancelled run'); },
    async cancel(jobId) { cancelled.push(jobId); },
  });
  const template = store.saveTemplate({ name: 'late', steps: [{ id: 'a', task: 'a' }, { id: 'b', task: 'b', depends_on: ['a'] }] });
  const pending = store.startRun(template.id);
  await dispatchStarted.promise;
  const run = store.listRuns()[0];
  const cancelledRun = await store.cancelRun(run.id);
  assert.equal(cancelledRun.status, 'cancelled');
  releaseDispatch.resolve();
  const final = await pending;
  assert.equal(final.status, 'cancelled');
  assert.deepEqual(cancelled, ['late-job']);
  assert.deepEqual(final.steps.map((step) => step.status), ['skipped', 'skipped']);
});
test('a new store on the same file reloads templates and run journals', async (t) => {
  const file = tempFile(t);
  const workers = fakeWorkers({ outcome: (spec) => ({ status: 'done', result: `result-of-${spec.id}` }) });
  const store = createWorkflowStore({ file, ...workers });
  const template = store.saveTemplate({
    name: 'persisted',
    description: 'reload me',
    steps: [{ id: 'a', task: 'a' }, { id: 'b', task: 'b', depends_on: ['a'] }],
  });
  const run = await store.startRun(template.id, { args: { k: 'v' } });

  const reloaded = createWorkflowStore({ file });
  assert.deepEqual(reloaded.getTemplate(template.id), store.getTemplate(template.id));
  assert.deepEqual(reloaded.listTemplates(), store.listTemplates());
  assert.equal(reloaded.listRuns().length, 1);
  assert.deepEqual(reloaded.getRun(run.id), run);
  assert.equal(reloaded.getRun('run-missing'), null);
});

test('execution methods refuse without dispatch, wait and cancel instead of losing a run', async (t) => {
  const file = tempFile(t);
  const plain = createWorkflowStore({ file });
  const template = plain.saveTemplate({ name: 'plain', steps: [{ id: 'a', task: 'a' }] });
  await assert.rejects(plain.startRun(template.id), /dispatch.*wait.*cancel/i);
  assert.equal(plain.listRuns().length, 0);

  const failing = createWorkflowStore({ file, ...fakeWorkers({ outcome: () => ({ status: 'failed', error: 'boom' }) }) });
  const failed = await failing.startRun(template.id);
  assert.equal(failed.status, 'failed');
  const reloaded = createWorkflowStore({ file });
  await assert.rejects(reloaded.resumeRun(failed.id), /dispatch.*wait.*cancel/i);

  const parkedTemplate = failing.saveTemplate({ name: 'parked', require_approval: true, steps: [{ id: 'a', task: 'a' }] });
  const parked = await failing.startRun(parkedTemplate.id);
  const fresh = createWorkflowStore({ file });
  await assert.rejects(fresh.approveRun(parked.id), /dispatch.*wait.*cancel/i);
});

test('a missing or corrupt file loads as an empty store and the next save repairs it', (t) => {
  const file = tempFile(t);
  const missing = createWorkflowStore({ file });
  assert.deepEqual(missing.listTemplates(), []);
  assert.deepEqual(missing.listRuns(), []);

  writeFileSync(file, '{ not json');
  const corrupt = createWorkflowStore({ file });
  assert.deepEqual(corrupt.listTemplates(), []);
  assert.deepEqual(corrupt.listRuns(), []);
  corrupt.saveTemplate({ name: 'recovered', steps: [{ id: 'a', task: 'a' }] });
  const reloaded = createWorkflowStore({ file });
  assert.equal(reloaded.listTemplates().length, 1);
  assert.equal(reloaded.listTemplates()[0].name, 'recovered');
  assert.deepEqual(readdirSync(dirname(file)).filter((name) => name.endsWith('.tmp')), []);
});

test('deleteTemplate refuses while its run is executing and a parked run keeps its snapshot', async (t) => {
  const started = deferred();
  const gate = deferred();
  const seen = [];
  const workers = {
    async dispatch(spec) { seen.push(spec.task); started.resolve(); return { id: 'job-1', status: 'running' }; },
    async wait(jobId) { await gate.promise; return { id: jobId, status: 'done' }; },
    async cancel() {},
  };
  const file = tempFile(t);
  const store = createWorkflowStore({ file, ...workers });
  const template = store.saveTemplate({ name: 'busy', steps: [{ id: 'a', task: 'a' }] });
  const pending = store.startRun(template.id);
  await started.promise;
  assert.throws(() => store.deleteTemplate(template.id), /running/i);
  gate.resolve();
  await pending;
  assert.equal(store.deleteTemplate(template.id), true);
  assert.equal(store.getTemplate(template.id), null);
  assert.equal(store.deleteTemplate(template.id), false);

  const parkedTemplate = store.saveTemplate({ name: 'parked', require_approval: true, steps: [{ id: 'only', task: 'only {{x}}' }] });
  const parked = await store.startRun(parkedTemplate.id, { args: { x: 'now' } });
  assert.equal(store.deleteTemplate(parkedTemplate.id), true);
  const reloaded = createWorkflowStore({ file, ...workers });
  const finished = await reloaded.approveRun(parked.id);
  assert.equal(finished.status, 'done');
  assert.equal(seen.at(-1), 'only now');
});

test('the store caps templates at 100 and terminal runs at 200, dropping the oldest', async (t) => {
  const workers = fakeWorkers();
  const store = createWorkflowStore({ file: tempFile(t), ...workers });
  for (let i = 0; i < 105; i++) {
    store.saveTemplate({ id: `tpl-${String(i).padStart(3, '0')}`, name: `tpl ${i}`, steps: [{ id: 'a', task: 'a' }] });
  }
  const templates = store.listTemplates();
  assert.equal(templates.length, 100);
  assert.equal(templates[0].id, 'tpl-005');
  assert.equal(templates.at(-1).id, 'tpl-104');

  const template = store.saveTemplate({ id: 'runner', name: 'runner', steps: [{ id: 'a', task: 'a' }] });
  const runIds = [];
  for (let i = 0; i < 205; i++) runIds.push((await store.startRun(template.id)).id);
  const runs = store.listRuns();
  assert.equal(runs.length, 200);
  assert.equal(runs[0].id, runIds[5]);
  assert.equal(runs.at(-1).id, runIds.at(-1));
  assert.equal(store.getRun(runIds[0]), null);
});
