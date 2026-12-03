// releaseCwdLockByJobId must release the in-memory lock even when the on-disk
// lock directory contains an unreadable file. The original loop ran
// JSON.parse inside the loop but kept try/catch outside it, so one corrupt
// shard threw out of the scan before the in-memory release ran, wedging the
// workspace for the rest of the process lifetime.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'dsh-lock-release-'));
const LOCK_DIR = join(TEST_HOME, 'locks');
process.env.DSH_ADAPTER_LOCK_DIR = LOCK_DIR;

const { acquireCwdLock, releaseCwdLockByJobId, getCwdLocks } = await import('../src/cwd-lock.mjs');

test.after(() => { try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch {} });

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
