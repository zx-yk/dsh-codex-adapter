// A worker holds the file system TREE, not a path string.
//
// Codex dispatches several DSH sessions into one project and each names a
// different directory of it (repo root for one task, src/ for another). The
// old exact-key lock treated those as different workspaces and let both write
// the same files - the reported "multiple sessions fight over project files".

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-overlap-'));
process.env.DSH_ADAPTER_LOCK_DIR = join(HOME, 'locks');

const { cwdOverlaps, acquireCwdLock, CwdLockError } = await import('../src/cwd-lock.mjs');

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch {} });

test('equal paths overlap', () => {
  assert.equal(cwdOverlaps('/repo', '/repo'), true);
});

test('a parent and its child overlap', () => {
  assert.equal(cwdOverlaps('/repo', '/repo/src'), true);
  assert.equal(cwdOverlaps('/repo/src', '/repo'), true);
});

test('siblings do not overlap', () => {
  assert.equal(cwdOverlaps('/repo/a', '/repo/b'), false);
});

test('a shared string prefix without a separator boundary does not overlap', () => {
  // /repo-extra must not be treated as inside /repo.
  assert.equal(cwdOverlaps('/repo', '/repo-extra'), false);
});

test('trailing separators and mixed separators are normalised', () => {
  assert.equal(cwdOverlaps('/repo/', '/repo/src/'), true);
  assert.equal(cwdOverlaps('C:\\repo', 'C:/repo/src'), true);
  // Separator folding is unconditional. Only case folding depends on the OS.
  assert.equal(cwdOverlaps('C:\\Repo', 'C:/repo/src'), process.platform === 'win32');
});

test('a nested workspace is refused while the parent is held', () => {
  const repo = join(HOME, 'proj');
  const sub = join(repo, 'src');
  mkdirSync(sub, { recursive: true });
  const held = acquireCwdLock({ cwd: repo, jobId: 'job-root', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() });
  try {
    assert.throws(
      () => acquireCwdLock({ cwd: sub, jobId: 'job-sub', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() }),
      (err) => err instanceof CwdLockError && err.holder.conflict === 'overlapping-workspace',
    );
  } finally {
    held.release();
  }
  // After the parent releases, the child is free.
  const again = acquireCwdLock({ cwd: sub, jobId: 'job-sub', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() });
  again.release();
});

test('allow_concurrent_cwd still bypasses the overlap check', () => {
  const repo = join(HOME, 'proj2');
  const sub = join(repo, 'src');
  mkdirSync(sub, { recursive: true });
  const held = acquireCwdLock({ cwd: repo, jobId: 'job-r2', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() });
  try {
    const shared = acquireCwdLock({ cwd: sub, jobId: 'job-s2', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString(), allowConcurrent: true });
    assert.equal(shared.holder, null);
    shared.release();
  } finally {
    held.release();
  }
});
