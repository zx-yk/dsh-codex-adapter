// Checkpoint tests drive real temporary git repositories: snapshot via
// `git stash create` + a pinned ref, then restore tracked files and clean up
// untracked files the simulated worker added. Skipped only without git.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'dsh-checkpoints-'));
process.env.DSH_ADAPTER_LOCK_DIR = join(ROOT, 'locks');
const { acquireCwdLock } = await import('../src/cwd-lock.mjs');
const {
  MAX_CHECKPOINTS,
  cleanupOldCheckpoints,
  createCheckpoint,
  getCheckpoint,
  listCheckpoints,
  removeCheckpoint,
  restoreCheckpoint,
} = await import('../src/checkpoints.mjs');

let gitAvailable = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { gitAvailable = false; }
const gitTest = gitAvailable ? test : (name, fn) => test(name, { skip: 'git is not available' }, fn);

const DAY_MS = 24 * 60 * 60 * 1000;
after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch {} });

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function makeRepo(name) {
  const cwd = join(ROOT, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.email', 'checkpoint-test@example.com');
  git(cwd, 'config', 'user.name', 'Checkpoint Test');
  git(cwd, 'config', 'core.autocrlf', 'false');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(cwd, 'tracked.txt'), 'base\n');
  writeFileSync(join(cwd, 'second.txt'), 'second\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'initial');
  return cwd;
}

function metaDir(name) {
  const dir = join(ROOT, `meta-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function refOf(id) {
  return `refs/dsh-checkpoints/${id}`;
}

function setCreatedAt(dir, id, ms) {
  const file = join(dir, `${id}.json`);
  const record = JSON.parse(readFileSync(file, 'utf8'));
  record.createdAt = new Date(ms).toISOString();
  writeFileSync(file, JSON.stringify(record));
}

gitTest('snapshot + restore: tracked files return, worker untracked is removed, pre-existing untracked is kept', () => {
  const repo = makeRepo('snapshot-restore');
  const dir = metaDir('snapshot-restore');
  writeFileSync(join(repo, 'tracked.txt'), 'snapshot version\n');
  writeFileSync(join(repo, 'pre-existing.txt'), 'keep me\n');

  const record = createCheckpoint({ cwd: repo, jobId: 'job-42', dir });
  assert.match(record.id, /^ckpt-[a-z0-9-]+$/);
  assert.equal(record.cwd, resolve(repo));
  assert.equal(record.jobId, 'job-42');
  assert.equal(record.head, git(repo, 'rev-parse', 'HEAD'));
  assert.match(record.stash, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(record.untracked, ['pre-existing.txt']);
  assert.ok(Number.isFinite(Date.parse(record.createdAt)));
  // stash create must not disturb the working tree it snapshots
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'snapshot version\n');
  assert.equal(git(repo, 'rev-parse', refOf(record.id)), record.stash);

  // What a worker does next: edit tracked, delete tracked, add new untracked.
  writeFileSync(join(repo, 'tracked.txt'), 'worker version\n');
  rmSync(join(repo, 'second.txt'));
  mkdirSync(join(repo, 'scratch', 'deep'), { recursive: true });
  writeFileSync(join(repo, 'new-by-worker.txt'), 'new\n');
  writeFileSync(join(repo, 'scratch', 'deep', 'note.txt'), 'note\n');

  const result = restoreCheckpoint(record.id, { dir });
  assert.equal(result.id, record.id);
  assert.equal(result.restored, true);
  assert.equal(result.headReset, false);
  assert.deepEqual([...result.removed].sort(), ['new-by-worker.txt', 'scratch/deep/note.txt']);
  assert.match(result.note, /untracked/i);
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'snapshot version\n');
  assert.equal(readFileSync(join(repo, 'second.txt'), 'utf8'), 'second\n');
  assert.equal(readFileSync(join(repo, 'pre-existing.txt'), 'utf8'), 'keep me\n');
  assert.equal(existsSync(join(repo, 'new-by-worker.txt')), false);
  assert.equal(existsSync(join(repo, 'scratch', 'deep', 'note.txt')), false);
  const status = git(repo, 'status', '--porcelain').split(/\r?\n/).filter(Boolean).map((line) => line.trim()).sort();
  assert.deepEqual(status, ['M tracked.txt', '?? pre-existing.txt'].sort());
});

gitTest('clean-tree checkpoint (stash null) still restores tracked edits and removes added untracked files', () => {
  const repo = makeRepo('clean-tree');
  const dir = metaDir('clean-tree');
  const record = createCheckpoint({ cwd: repo, dir });
  assert.equal(record.stash, null);
  assert.deepEqual(record.untracked, []);
  assert.equal(record.jobId, undefined);
  assert.throws(() => git(repo, 'show-ref', '--verify', refOf(record.id)), 'a clean snapshot pins no ref');

  writeFileSync(join(repo, 'tracked.txt'), 'worker edit\n');
  rmSync(join(repo, 'second.txt'));
  writeFileSync(join(repo, 'added.txt'), 'added\n');

  const result = restoreCheckpoint(record.id, { dir });
  assert.deepEqual(result.removed, ['added.txt']);
  assert.equal(result.note, undefined);
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'base\n');
  assert.equal(readFileSync(join(repo, 'second.txt'), 'utf8'), 'second\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

gitTest('createCheckpoint rejects non-git dirs and commit-less repos; missing checkpoints are readable errors', () => {
  const dir = metaDir('errors');
  const plain = join(ROOT, 'not-a-repo');
  mkdirSync(plain, { recursive: true });
  assert.throws(() => createCheckpoint({ cwd: plain, dir }), /not a git repository/i);

  const empty = join(ROOT, 'empty-repo');
  mkdirSync(empty, { recursive: true });
  git(empty, 'init', '-q');
  assert.throws(() => createCheckpoint({ cwd: empty, dir }), /no commits/i);

  assert.throws(() => restoreCheckpoint('ckpt-missing', { dir }), /not found/i);
  assert.throws(() => getCheckpoint('../escape', { dir }), /invalid checkpoint id/i);
});

gitTest('list/get/remove work and remove deletes the pinned ref', () => {
  const repo = makeRepo('list-remove');
  const dir = metaDir('list-remove');
  writeFileSync(join(repo, 'tracked.txt'), 'one\n');
  const first = createCheckpoint({ cwd: repo, dir });
  sleep(25);
  writeFileSync(join(repo, 'tracked.txt'), 'two\n');
  const second = createCheckpoint({ cwd: repo, dir });

  assert.deepEqual(listCheckpoints({ dir }).map((r) => r.id), [second.id, first.id]);
  assert.deepEqual(listCheckpoints({ cwd: repo, dir }).map((r) => r.id), [second.id, first.id]);
  assert.deepEqual(listCheckpoints({ cwd: join(ROOT, 'elsewhere'), dir }), []);
  assert.deepEqual(getCheckpoint(first.id, { dir }), first);
  assert.equal(getCheckpoint('ckpt-does-not-exist', { dir }), null);
  assert.equal(git(repo, 'rev-parse', refOf(first.id)), first.stash);

  const removed = removeCheckpoint(first.id, { dir });
  assert.equal(removed.removed, true);
  assert.equal(removed.refRemoved, true);
  assert.equal(getCheckpoint(first.id, { dir }), null);
  assert.throws(() => git(repo, 'show-ref', '--verify', refOf(first.id)), 'pinned ref is gone after remove');
  assert.equal(git(repo, 'rev-parse', refOf(second.id)), second.stash);
  assert.deepEqual(listCheckpoints({ dir }).map((r) => r.id), [second.id]);
  assert.equal(removeCheckpoint(first.id, { dir }).removed, false);

  assert.equal(removeCheckpoint(second.id, { dir }).removed, true);
  assert.throws(() => git(repo, 'show-ref', '--verify', refOf(second.id)));
  assert.deepEqual(listCheckpoints({ dir }), []);
});

gitTest('cleanupOldCheckpoints prunes entries older than maxAgeDays and beyond max', () => {
  const repo = makeRepo('cleanup');
  const dir = metaDir('cleanup');
  const now = Date.now();
  writeFileSync(join(repo, 'tracked.txt'), 'v1\n');
  const old = createCheckpoint({ cwd: repo, dir });
  writeFileSync(join(repo, 'tracked.txt'), 'v2\n');
  const mid = createCheckpoint({ cwd: repo, dir });
  writeFileSync(join(repo, 'tracked.txt'), 'v3\n');
  const newest = createCheckpoint({ cwd: repo, dir });
  setCreatedAt(dir, old.id, now - 30 * DAY_MS);
  setCreatedAt(dir, mid.id, now - 2 * DAY_MS);
  setCreatedAt(dir, newest.id, now - 60_000);
  assert.deepEqual(listCheckpoints({ dir }).map((r) => r.id), [newest.id, mid.id, old.id]);

  const firstPass = cleanupOldCheckpoints({ dir, maxAgeDays: 14, max: 50, now });
  assert.deepEqual(firstPass.removed, [old.id]);
  assert.equal(firstPass.kept, 2);
  assert.deepEqual(listCheckpoints({ dir }).map((r) => r.id), [newest.id, mid.id]);
  assert.throws(() => git(repo, 'show-ref', '--verify', refOf(old.id)), 'cleanup removes the pinned ref too');
  assert.equal(git(repo, 'rev-parse', refOf(mid.id)), mid.stash);

  const secondPass = cleanupOldCheckpoints({ dir, maxAgeDays: 14, max: 1, now });
  assert.deepEqual(secondPass.removed, [mid.id]);
  assert.equal(secondPass.kept, 1);
  assert.deepEqual(listCheckpoints({ dir }).map((r) => r.id), [newest.id]);
});

gitTest('restore refuses when HEAD moved and force rolls the branch back', () => {
  const repo = makeRepo('head-moved');
  const dir = metaDir('head-moved');
  writeFileSync(join(repo, 'tracked.txt'), 'snapshot\n');
  const record = createCheckpoint({ cwd: repo, dir });
  writeFileSync(join(repo, 'tracked.txt'), 'worker commit\n');
  git(repo, 'add', 'tracked.txt');
  git(repo, 'commit', '-q', '-m', 'worker commit');
  const moved = git(repo, 'rev-parse', 'HEAD');
  assert.notEqual(moved, record.head);

  assert.throws(() => restoreCheckpoint(record.id, { dir }), /force/i);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), moved, 'refused restore leaves HEAD alone');
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'worker commit\n');

  const result = restoreCheckpoint(record.id, { dir, force: true });
  assert.equal(result.restored, true);
  assert.equal(result.headReset, true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), record.head);
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'snapshot\n');
});

gitTest('restore refuses while a merge/rebase is in progress', () => {
  const repo = makeRepo('merge-state');
  const dir = metaDir('merge-state');
  const record = createCheckpoint({ cwd: repo, dir });
  const gitDir = git(repo, 'rev-parse', '--absolute-git-dir');
  writeFileSync(join(gitDir, 'MERGE_HEAD'), `${record.head}\n`);
  assert.throws(() => restoreCheckpoint(record.id, { dir }), /in progress/i);
  rmSync(join(gitDir, 'MERGE_HEAD'));
  assert.equal(restoreCheckpoint(record.id, { dir }).restored, true);
});

gitTest('restore also removes tracked files that the snapshot itself had deleted', () => {
  const repo = makeRepo('snapshot-deletion');
  const dir = metaDir('snapshot-deletion');
  rmSync(join(repo, 'second.txt'));
  writeFileSync(join(repo, 'tracked.txt'), 'snapshot\n');
  const record = createCheckpoint({ cwd: repo, dir });
  writeFileSync(join(repo, 'second.txt'), 'worker recreated\n');
  const result = restoreCheckpoint(record.id, { dir });
  assert.deepEqual(result.removed, []);
  assert.equal(existsSync(join(repo, 'second.txt')), false);
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'snapshot\n');
});

gitTest('a checkpoint taken in a subdirectory only restores that subtree', () => {
  const repo = makeRepo('subdir');
  const sub = join(repo, 'sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'inside.txt'), 'base\n');
  writeFileSync(join(repo, 'outside.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'add sub');
  const dir = metaDir('subdir');

  writeFileSync(join(sub, 'inside.txt'), 'snapshot\n');
  const record = createCheckpoint({ cwd: sub, dir });
  assert.deepEqual(record.untracked, []);

  writeFileSync(join(sub, 'inside.txt'), 'worker\n');
  writeFileSync(join(sub, 'new-inside.txt'), 'new\n');
  writeFileSync(join(repo, 'outside.txt'), 'worker outside\n');
  writeFileSync(join(repo, 'new-outside.txt'), 'new\n');
  const result = restoreCheckpoint(record.id, { dir });
  assert.deepEqual(result.removed, ['new-inside.txt']);
  assert.equal(readFileSync(join(sub, 'inside.txt'), 'utf8'), 'snapshot\n');
  assert.equal(existsSync(join(sub, 'new-inside.txt')), false);
  assert.equal(readFileSync(join(repo, 'outside.txt'), 'utf8'), 'worker outside\n', 'files outside cwd are not touched');
  assert.equal(existsSync(join(repo, 'new-outside.txt')), true);
});

gitTest('restore respects active writers, even with force, without locking sibling directories', () => {
  const repo = makeRepo('busy');
  const dir = metaDir('busy');
  const active = join(repo, 'active');
  const sibling = join(repo, 'sibling');
  mkdirSync(active);
  mkdirSync(sibling);
  const file = join(active, 'tracked');
  const draft = join(active, 'draft');
  writeFileSync(file, 'original');
  writeFileSync(join(sibling, 'tracked'), 'other');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'two modules');
  const root = createCheckpoint({ cwd: repo, dir });
  const other = createCheckpoint({ cwd: sibling, dir });
  const lock = acquireCwdLock({ cwd: active, jobId: 'writing', backend: 'hub', mode: 'hub-host' });
  try {
    writeFileSync(file, 'edited');
    writeFileSync(draft, 'new');
    for (const force of [false, true]) {
      assert.throws(() => restoreCheckpoint(root.id, { dir, force }), { name: 'CwdLockError', message: /writing/ });
    }
    assert.equal(restoreCheckpoint(other.id, { dir }).restored, true);
    assert.equal(readFileSync(file, 'utf8'), 'edited');
    assert.equal(readFileSync(draft, 'utf8'), 'new');
  } finally { lock.release(); }
  assert.equal(restoreCheckpoint(root.id, { dir }).restored, true);
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.equal(existsSync(draft), false);
});

gitTest('force in a subtree restores only its files and preserves sibling index and HEAD', () => {
  const repo = makeRepo('subdir-head');
  const dir = metaDir('subdir-head');
  const sub = join(repo, 'module');
  mkdirSync(sub);
  const inside = join(sub, 'inside.txt');
  const sibling = join(repo, 'tracked.txt');
  writeFileSync(inside, 'base');
  writeFileSync(join(sub, 'old.txt'), 'old');
  git(repo, 'add', 'module');
  git(repo, 'commit', '-qm', 'module');
  writeFileSync(inside, 'snapshot');
  writeFileSync(sibling, 'original sibling edit');
  const record = createCheckpoint({ cwd: sub, dir });
  writeFileSync(inside, 'commit');
  rmSync(join(sub, 'old.txt'));
  writeFileSync(join(sub, 'worker.txt'), 'new file');
  git(repo, 'add', 'module');
  git(repo, 'commit', '-qm', 'worker change');
  const head = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(sibling, 'staged');
  git(repo, 'add', 'tracked.txt');
  writeFileSync(sibling, 'unstaged');
  assert.throws(() => restoreCheckpoint(record.id, { dir }), /without moving HEAD/);
  assert.equal(restoreCheckpoint(record.id, { dir, force: true }).headReset, false);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(inside, 'utf8'), 'snapshot');
  assert.equal(readFileSync(join(sub, 'old.txt'), 'utf8'), 'old');
  assert.equal(existsSync(join(sub, 'worker.txt')), false);
  assert.equal(git(repo, 'show', ':tracked.txt'), 'staged');
  assert.equal(readFileSync(sibling, 'utf8'), 'unstaged');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'tracked.txt');
});

gitTest('untracked files present before the checkpoint survive later staging and commits', () => {
  const repo = makeRepo('untracked-index');
  const sub = join(repo, 'only-untracked');
  mkdirSync(sub);
  const dir = metaDir('untracked-index');
  const original = join(sub, 'notes.txt');
  writeFileSync(original, 'my notes');
  const subRecord = createCheckpoint({ cwd: sub, dir });
  const rootRecord = createCheckpoint({ cwd: repo, dir });
  writeFileSync(join(sub, 'added.txt'), 'worker');
  git(repo, 'add', '-A');
  writeFileSync(original, 'current contents');
  assert.deepEqual(restoreCheckpoint(subRecord.id, { dir }).removed, ['added.txt']);
  assert.equal(readFileSync(original, 'utf8'), 'current contents');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'include notes');
  writeFileSync(original, 'newer contents');
  assert.ok(restoreCheckpoint(rootRecord.id, { dir, force: true }).headReset);
  assert.equal(readFileSync(original, 'utf8'), 'newer contents');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), rootRecord.head);
});

gitTest('checkpoint metadata is capped at MAX_CHECKPOINTS entries', () => {
  const repo = makeRepo('cap');
  const dir = metaDir('cap');
  const base = Date.now() - 10 * DAY_MS;
  for (let i = 0; i < MAX_CHECKPOINTS; i++) {
    const id = `ckpt-seed-${String(i).padStart(3, '0')}`;
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({
      id,
      cwd: repo,
      head: '0'.repeat(40),
      stash: null,
      untracked: [],
      createdAt: new Date(base + i * 1000).toISOString(),
    }));
  }
  assert.equal(listCheckpoints({ dir }).length, MAX_CHECKPOINTS);
  const record = createCheckpoint({ cwd: repo, dir });
  const all = listCheckpoints({ dir });
  assert.equal(all.length, MAX_CHECKPOINTS);
  assert.equal(all[0].id, record.id);
  assert.equal(getCheckpoint('ckpt-seed-000', { dir }), null, 'oldest metadata was evicted');
  assert.ok(getCheckpoint('ckpt-seed-001', { dir }));
});
