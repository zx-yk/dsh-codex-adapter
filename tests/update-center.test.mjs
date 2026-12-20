import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, updateStatus } from '../src/update-center.mjs';

test('compareVersions orders releases and prereleases', () => {
  assert.equal(compareVersions('0.2.4', '0.2.3'), 1);
  assert.equal(compareVersions('0.2.3', '0.2.4'), -1);
  assert.equal(compareVersions('0.2.4', '0.2.4'), 0);
  assert.equal(compareVersions('0.3.0-rc.1', '0.3.0'), -1);
});

test('updateStatus reports latest and rollback from real metadata shape', () => {
  const status = updateStatus({
    current: '0.2.4',
    npmTags: { latest: '0.2.5' },
    npmVersions: {
      '0.2.3': { time: '2026-01-01T00:00:00Z' },
      '0.2.4': { time: '2026-01-02T00:00:00Z' },
      '0.2.5': { time: '2026-01-03T00:00:00Z' },
    },
  });
  assert.equal(status.latest, '0.2.5');
  assert.equal(status.update_available, true);
  assert.equal(status.rollback_available, true);
  assert.deepEqual(status.versions.map((v) => v.version), ['0.2.5', '0.2.4', '0.2.3']);
  assert.match(status.install_command, /@0\.2\.5$/);
});

test('updateStatus is quiet when already latest', () => {
  const status = updateStatus({ current: '0.2.4', npmTags: { latest: '0.2.4' }, npmVersions: { '0.2.4': {} } });
  assert.equal(status.update_available, false);
  assert.equal(status.rollback_available, false);
});


import { runUpdate } from '../src/update-center.mjs';

const status = (current, latest) => ({ current, latest });

test('runUpdate refuses a host without pluginManager.updateBundle', async () => {
  const r = await runUpdate({ manager: null, fetchStatus: async () => status('0.2.25', '0.2.26') });
  assert.equal(r.ok, false);
  assert.match(r.error, /pluginManager/);
});

test('runUpdate reports an npm lookup failure without calling updateBundle', async () => {
  let called = false;
  const r = await runUpdate({
    manager: { updateBundle: async () => { called = true; return {}; } },
    fetchStatus: async () => { throw new Error('offline'); },
  });
  assert.equal(r.ok, false);
  assert.equal(called, false);
});

test('runUpdate short-circuits when already at the latest version and clears the cache', async () => {
  let called = false, cleared = 0;
  const r = await runUpdate({
    manager: { updateBundle: async () => { called = true; return {}; } },
    fetchStatus: async () => status('0.2.25', '0.2.25'),
    clearCache: () => { cleared += 1; },
  });
  assert.deepEqual(r, { ok: true, updated: false, current: '0.2.25', latest: '0.2.25' });
  assert.equal(called, false);
  assert.equal(cleared, 1);
});

test('runUpdate refuses to treat an unparseable version as already current', async () => {
  let called = false;
  const r = await runUpdate({
    manager: { updateBundle: async () => { called = true; return {}; } },
    fetchStatus: async () => status('garbage', '0.2.26'),
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /compare versions/);
  assert.equal(called, false);
});

test('runUpdate installs the latest version and clears the cache on success', async () => {
  const calls = [];
  let cleared = 0;
  const r = await runUpdate({
    manager: { updateBundle: async (name, version) => { calls.push([name, version]); return { step: 'install', result: { application: 'restart-required' } }; } },
    fetchStatus: async () => status('0.2.25', '0.2.26'),
    clearCache: () => { cleared += 1; },
  });
  assert.deepEqual(calls, [['@zoraxylia/dsh-codex-adapter', '0.2.26']]);
  assert.equal(r.ok, true);
  assert.equal(r.application, 'restart-required');
  assert.equal(cleared, 1);
});

test('runUpdate maps a failed updateBundle result to ok:false with its diagnostic', async () => {
  let cleared = 0;
  const r = await runUpdate({
    manager: { updateBundle: async () => ({ step: 'check', result: { application: 'failed', error: { code: 'incompatible-version', diagnostic: 'needs DSH 0.4' } } }) },
    fetchStatus: async () => status('0.2.25', '0.2.26'),
    clearCache: () => { cleared += 1; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'needs DSH 0.4');
  assert.equal(cleared, 0);
});

test('runUpdate treats a cancelled update as a failure', async () => {
  let cleared = 0;
  const r = await runUpdate({
    manager: { updateBundle: async () => ({ step: 'remove', result: { application: 'cancelled' } }) },
    fetchStatus: async () => status('0.2.25', '0.2.26'),
    clearCache: () => { cleared += 1; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.application, 'cancelled');
  assert.equal(cleared, 0);
});

test('runUpdate propagates a throwing updateBundle so the route can report 500', async () => {
  let cleared = 0;
  await assert.rejects(
    () => runUpdate({
      manager: { updateBundle: async () => { throw new Error('pnpm exploded'); } },
      fetchStatus: async () => status('0.2.25', '0.2.26'),
      clearCache: () => { cleared += 1; },
    }),
    /pnpm exploded/,
  );
  assert.equal(cleared, 0);
});
