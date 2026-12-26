// P1 features from the OSS review:
//   1. reviewer role: host sandbox/mode=read-only + write tools denied
//   2. isolation=worktree: a dispatch can run in its own git worktree + branch

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkerRegistry } from '../src/hub/index.mjs';
import { hubSpawnSpec } from '../src/dispatch-spec.mjs';
import { createWorktree, removeWorktree, listWorktrees, repoRootOf } from '../src/worktree.mjs';

const shard = { publish() {}, writer: 'test' };

function registry() {
  const ctx = {
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      return undefined;
    },
    sessions: { flush: async () => {} },
    logger: { info() {}, warn() {} },
  };
  const r = new WorkerRegistry(ctx, shard);
  r.getConfig = () => ({ stall_timeout_seconds: 600, idle_release_seconds: 300 });
  return r;
}

test('reviewer role appends sandbox/mode=read-only and denies write tools', () => {
  const r = registry();
  const appended = [];
  const restricted = [];
  const agent = { session: { append: (type, data) => appended.push([type, data]) } };
  const agentCtx = { tools: { restrict: (f) => restricted.push(f) } };
  r.applyReviewerPolicy(agentCtx, agent);
  assert.deepEqual(appended, [['sandbox/mode', { mode: 'read-only' }]]);
  assert.equal(restricted.length, 1);
  for (const name of ['write', 'edit', 'apply_patch', 'str_replace_editor']) {
    assert.ok(restricted[0].deny.includes(name), name + ' must be denied');
  }
});

test('reviewer role tolerates a host without tools.restrict or session.append', () => {
  const r = registry();
  assert.doesNotThrow(() => r.applyReviewerPolicy({}, {}));
});

test('spawn rejects an unknown role before creating a job', async () => {
  const r = registry();
  await assert.rejects(() => r.spawn({ task: 'x', cwd: '/repo', role: 'superuser' }), /role must be developer \| reviewer/);
  assert.equal(r.jobs.size, 0);
});

test('hubSpawnSpec carries role only when not developer, and carries worktree', () => {
  const base = { task: 't', tier: 'flash', effort: 'high', cwd: '/repo', source: 'codex', timeoutSeconds: 60 };
  assert.equal(Object.hasOwn(hubSpawnSpec({ ...base, role: 'developer' }), 'role'), false);
  assert.equal(hubSpawnSpec({ ...base, role: 'reviewer' }).role, 'reviewer');
  assert.equal(Object.hasOwn(hubSpawnSpec(base), 'worktree'), false);
  const wt = { path: '/tmp/wt', branch: 'dsh/wt', base_commit: 'abc', repository_root: '/repo' };
  assert.deepEqual(hubSpawnSpec({ ...base, worktree: wt }).worktree, wt);
});

test('createWorktree creates a branch + checkout and removeWorktree cleans both', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-wt-src-'));
  const poolBefore = new Set(listWorktrees(root).map((w) => w.path));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: root });
    writeFileSync(join(root, 'a.txt'), 'one\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
    assert.equal(repoRootOf(root), realpathSync(root));
    const wt = await createWorktree({ cwd: root });
    assert.ok(existsSync(wt.path), 'worktree dir exists');
    assert.ok(existsSync(join(wt.path, 'a.txt')), 'worktree has the committed file');
    assert.ok(wt.branch.startsWith('dsh/'), 'branch is namespaced');
    assert.equal(wt.repository_root, realpathSync(root));
    assert.ok(listWorktrees(root).some((w) => w.branch === wt.branch), 'worktree is listed');
    // The worktree has its own branch and does not disturb the source tree.
    writeFileSync(join(wt.path, 'a.txt'), 'two\n');
    assert.equal(execFileSync('git', ['show', 'HEAD:a.txt'], { cwd: root, encoding: 'utf8' }).trim(), 'one');
    // Git's lock is authoritative even when the caller requested force.
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('worktree', 'lock', '--reason', 'unfinished edits', wt.path);
    assert.throws(() => removeWorktree(wt), /locked|unfinished edits/);
    assert.ok(existsSync(join(wt.path, 'a.txt')));
    git('worktree', 'unlock', wt.path);
    assert.throws(() => removeWorktree({ ...wt, branch: 'dsh/wrong' }), /matching/);
    assert.throws(() => removeWorktree({ ...wt, path: root }), /matching/);
    assert.ok(existsSync(join(root, 'a.txt')));
    const removed = removeWorktree(wt);
    assert.equal(removed.removed, true);
    assert.equal(removed.branch_deleted, true);
    assert.equal(removeWorktree(wt).removed, false);
    const manual = join(root, 'manual');
    git('worktree', 'add', '-qb', 'dsh/manual', manual);
    writeFileSync(join(manual, 'notes.txt'), 'keep this file');
    assert.throws(() => removeWorktree({ path: manual, repository_root: root }), /matching/);
    assert.ok(existsSync(join(manual, 'notes.txt')));
    // A colliding name is not a partial branch owned by the failed add.
    const name = 'kept-branch';
    git('branch', 'dsh/' + name);
    await assert.rejects(createWorktree({ cwd: root, name }), /could not create worktree/);
    assert.equal(git('branch', '--format=%(refname:short)', '--list', 'dsh/' + name), 'dsh/' + name);
    assert.equal(existsSync(wt.path), false);
    assert.equal(listWorktrees(root).some((w) => w.branch === wt.branch), false);
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('createWorktree refuses a directory that is not a git checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wt-nogit-'));
  try {
    assert.equal(repoRootOf(dir), null);
    assert.throws(() => removeWorktree({ path: dir }), /matching/);
    assert.ok(existsSync(dir));
    await assert.rejects(createWorktree({ cwd: dir }), /needs a git checkout/);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
