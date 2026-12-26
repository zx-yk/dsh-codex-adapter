// releaseCwdLockByJobId must release the in-memory lock even when the on-disk
// lock directory contains an unreadable file. The original loop ran
// JSON.parse inside the loop but kept try/catch outside it, so one corrupt
// shard threw out of the scan before the in-memory release ran, wedging the
// workspace for the rest of the process lifetime.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'dsh-lock-release-'));
const LOCK_DIR = join(TEST_HOME, 'locks');
process.env.DSH_ADAPTER_LOCK_DIR = LOCK_DIR;

const { acquireCwdLock, releaseCwdLockByJobId, getCwdLocks } = await import('../src/cwd-lock.mjs');

test.after(() => { try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch {} });

test('stale and partial locks are recovered or fail promptly without wedging other workspaces', () => {
  // A synchronous EEXIST loop would also block a timeout in this process.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const { acquireCwdLock, CwdLockError } = await import(process.argv[1]);
    const dir = process.env.DSH_ADAPTER_LOCK_DIR;
    const spec = { cwd: process.argv[2], jobId: 'new', mode: 'hub-host', backend: 'hub' };
    const acquire = () => acquireCwdLock(spec);
    const first = acquire();
    const path = join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
    first.release();

    fs.writeFileSync(path, '');
    assert.throws(acquire, CwdLockError);
    const old = new Date(Date.now() - 30_000);
    for (const data of ['', '{"jobId":', '{"pid":0}']) {
      fs.writeFileSync(path, data);
      fs.utimesSync(path, old, old);
      acquire().release();
      assert.equal(fs.existsSync(path), false);
    }

    fs.writeFileSync(path, '');
    fs.utimesSync(path, old, old);
    const remove = fs.rmSync;
    fs.rmSync = (file, options) => {
      if (file === path) throw Object.assign(new Error('lock removal denied'), { code: 'EPERM' });
      return remove(file, options);
    };
    syncBuiltinESMExports();
    assert.throws(acquire, { code: 'EPERM' });
    assert.equal(fs.existsSync(join(dir, '.mutex')), false);
    acquireCwdLock({ ...spec, cwd: spec.cwd + '-sibling' }).release();
  `, new URL('../src/cwd-lock.mjs', import.meta.url).href, join(TEST_HOME, 'stale')], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('a corrupt lock file does not block releasing a real lock', () => {
  const cwd = join(TEST_HOME, 'repo');
  mkdirSync(cwd, { recursive: true });
  const acquired = acquireCwdLock({ cwd, jobId: 'job-real', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() });
  assert.ok(getCwdLocks().some((l) => l.holder.jobId === 'job-real'), 'lock is held');

  mkdirSync(LOCK_DIR, { recursive: true });
  writeFileSync(join(LOCK_DIR, '0000-corrupt.json'), '{not valid json');

  const found = releaseCwdLockByJobId('job-real');
  assert.equal(found, true, 'release reports the lock was found');
  assert.ok(!getCwdLocks().some((l) => l.holder.jobId === 'job-real'), 'in-memory lock is gone');
  acquired.release();
});
