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
