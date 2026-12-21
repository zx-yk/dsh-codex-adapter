import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { clipTask, WorkerRegistry, applyHubTierPolicy } from '../src/hub/index.mjs';
import { jobView, pruneSettledJobs } from '../src/jobs.mjs';
import { applyGlobalConfigPatch, GLOBAL_CONFIG_DEFAULTS } from '../src/install/install.mjs';
import { shardFresh } from '../src/status-shard.mjs';

test('job views tolerate a missing task', () => {
  const view = jobView({ id: 'j1', task: undefined, tier: 'flash', status: 'done' });
  assert.equal(view.task, '');
});

test('spawn refuses a missing or blank task before creating a job', async () => {
  const registry = Object.create(WorkerRegistry.prototype);
  await assert.rejects(() => registry.spawn({}), /task must be a non-empty string/);
  await assert.rejects(() => registry.spawn({ task: '   ' }), /task must be a non-empty string/);
});

test('clipTask tolerates a missing task and still marks truncation', () => {
  assert.equal(clipTask(undefined), '');
  assert.equal(clipTask(null), '');
  assert.equal(clipTask('short'), 'short');
  const long = 'x'.repeat(400);
  assert.equal(clipTask(long, 300), 'x'.repeat(300) + '…');
});

test('new and unconfigured profiles default to one project, with an optional absolute directory', () => {
  const defaults = GLOBAL_CONFIG_DEFAULTS;
  assert.equal(defaults.project_mode, 'single');
  assert.equal(defaults.project_name, 'Codex Tasks');
  assert.equal(defaults.project_path, '');
  const path = resolve('tasks');
  const next = applyGlobalConfigPatch(defaults, { project_mode: 'per-cwd', project_name: '  Team  ', project_path: path });
  assert.equal(next.project_mode, 'per-cwd');
  assert.equal(next.project_name, 'Team');
  assert.equal(next.project_path, path);
  assert.deepEqual(applyGlobalConfigPatch(next, { project_mode: 'single', project_name: ' ', project_path: '' }), defaults);
  for (const patch of [{ project_mode: 'other' }, { project_name: 1 }, { project_path: '../tasks' }, { project_path: null }]) {
    assert.throws(() => applyGlobalConfigPatch(defaults, patch), { status: 400 });
  }
});

test('config patches cannot reach Object.prototype names', () => {
  const patch = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"toString":"evil","default_tier":"pro"}');
  const next = applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, patch);

  assert.equal(next.default_tier, 'pro');
  assert.equal(Object.hasOwn(next, '__proto__'), false);
  assert.equal(next.polluted, undefined);
  assert.equal(Object.getPrototypeOf(next), Object.prototype);
  assert.equal(Object.hasOwn(next, 'toString'), false);
});

test('settled hub jobs are pruned by age and count, running jobs stay', () => {
  const registry = Object.create(WorkerRegistry.prototype);
  const now = Date.now();
  const old = new Date(now - 7 * 60 * 60 * 1000).toISOString();
  const recent = new Date(now - 60 * 1000).toISOString();
  registry.jobs = new Map([
    ['old', { id: 'old', status: 'done', endedAt: old, disposing: false }],
    ['recent', { id: 'recent', status: 'done', endedAt: recent, disposing: false }],
    ['running', { id: 'running', status: 'running', endedAt: null, disposing: false }],
  ]);
  registry.recorded = new Set(['old', 'recent']);
  registry.pruneSettled(now);
  assert.equal(registry.jobs.has('old'), false);
  assert.equal(registry.jobs.has('recent'), true);
  assert.equal(registry.jobs.has('running'), true);
  assert.equal(registry.recorded.has('old'), false);

  for (let i = 0; i < 510; i += 1) {
    registry.jobs.set('settled-' + i, { id: 'settled-' + i, status: 'done', endedAt: recent, disposing: false });
  }
  registry.pruneSettled(now);
  const settled = [...registry.jobs.values()].filter((j) => j.status !== 'running').length;
  assert.equal(settled, 500);
});

test('standalone/CLI job cache is pruned by age and count', () => {
  const now = Date.now();
  const old = new Date(now - 7 * 60 * 60 * 1000).toISOString();
  const recent = new Date(now - 1000).toISOString();
  const map = new Map([
    ['old', { status: 'done', endedAt: old }],
    ['recent', { status: 'done', endedAt: recent }],
    ['running', { status: 'running', endedAt: null }],
  ]);
  pruneSettledJobs(now, map);
  assert.equal(map.has('old'), false);
  assert.equal(map.has('recent'), true);
  assert.equal(map.has('running'), true);
});

test('a status shard with an unparseable timestamp is never fresh', () => {
  assert.equal(shardFresh(undefined), false);
  assert.equal(shardFresh('not-a-date'), false);
  assert.equal(shardFresh(new Date().toISOString()), true);
});

test('applyHubTierPolicy clamps pro to flash and drops the caller route and preset', () => {
  const clamped = applyHubTierPolicy({
    tier: 'pro',
    provider: 'deepseek-official',
    model: 'deepseek-pro',
    preset: 'pro-preset',
    tierPolicy: 'flash-only',
  });
  assert.equal(clamped.tier, 'flash');
  assert.equal(clamped.provider, undefined);
  assert.equal(clamped.model, undefined);
  assert.equal(clamped.preset, undefined);
  assert.equal(clamped.clampedByPolicy, true);
});

test('applyHubTierPolicy keeps the requested tier and route under auto policy', () => {
  const kept = applyHubTierPolicy({
    tier: 'pro',
    provider: 'deepseek-official',
    model: 'deepseek-pro',
    preset: 'pro-preset',
    tierPolicy: 'auto',
  });
  assert.equal(kept.tier, 'pro');
  assert.equal(kept.provider, 'deepseek-official');
  assert.equal(kept.model, 'deepseek-pro');
  assert.equal(kept.preset, 'pro-preset');
  assert.equal(kept.clampedByPolicy, false);
});

test('WorkerRegistry.spawn clamps a pro request to the configured flash route under flash-only', async () => {
  const registry = new WorkerRegistry({ get: () => undefined }, { publish() {} });
  // Keep this unit test side-effect free: no history writes or watchdog timer.
  registry.publish = () => {};
  registry.scheduleIdleRelease = () => {};
  registry.startWatchdog = () => {};
  registry.getConfig = () => ({
    tier_policy: 'flash-only',
    flash_provider: 'deepseek-official',
    flash_model: 'deepseek-flash',
    preset_flash: 'default',
    preset_pro: 'default',
  });
  const job = await registry.spawn({
    task: 'tier clamp test',
    tier: 'pro',
    effort: 'high',
    cwd: process.cwd(),
    provider: 'caller-pro-provider',
    model: 'caller-pro-model',
    preset: 'caller-pro-preset',
    allowConcurrentCwd: true,
  });
  assert.equal(job.tier, 'flash');
  assert.equal(job.provider, 'deepseek-official');
  assert.equal(job.model, 'deepseek-flash');
  // Let the deliberately unstubbed run() settle as a failed job.
  await job.promise.catch(() => {});
});

test('effortForModel clamps unsupported effort to closest supported level (including xhigh)', async () => {
  const registry = Object.create(WorkerRegistry.prototype);
  registry.upstreamCaps = async () => undefined;
  const llm = {
    resolveModelInfo: async (_p, m) => (
      m === 'deepseek-v4-pro'
        ? { reasoning: { defaultEffort: 'high', efforts: [{ id: 'high' }, { id: 'xhigh' }] } }
        : { reasoning: { defaultEffort: 'high', efforts: [{ id: 'high' }] } }
    ),
  };
  const proClamped = await registry.effortForModel(llm, { provider: 'custom-provider', model: 'deepseek-v4-pro' }, 'max');
  assert.equal(proClamped.effort, 'xhigh');
  const singleClamped = await registry.effortForModel(llm, { provider: 'custom-provider', model: 'single-effort-model' }, 'max');
  assert.equal(singleClamped.effort, 'high');
});
