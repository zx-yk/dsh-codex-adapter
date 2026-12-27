// Git worktree isolation for a single worker dispatch.
//
// A worktree gives one worker its own checkout + branch of a repository, so
// several writers can run at once without corrupting one tree (the cwd lock
// only refuses the second writer). Git owns the checkout and its removal.

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { withGitWorkspaceLock } from './cwd-lock.mjs';

const GIT_TIMEOUT_MS = 60_000;
const run = promisify(execFile);

function git(args, cwd) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Top-level checkout root for cwd, or null when cwd is not in a git work tree. */
export function repoRootOf(cwd) {
  try {
    const root = git(['rev-parse', '--show-toplevel'], cwd);
    // git prints forward slashes even on Windows; normalise to the platform
    // form so callers comparing against their own cwd (or path.resolve) match.
    return root === '' ? null : resolve(root);
  } catch { return null; }
}

function slug(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'worker';
}

/**
 * Create a worktree + branch for one dispatch.
 * @param {{cwd: string, name?: string}} opts
 * @returns {Promise<{path: string, branch: string, base_commit: string, repository_root: string, subdir?: string}>}
 */
export async function createWorktree({ cwd, name } = {}) {
  // A checkout can take seconds. Leave the host free to serve other jobs.
  const gitAsync = async (...args) => (await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true,
  })).stdout.trim();
  let root, subdir, baseCommit;
  try {
    const location = await gitAsync('rev-parse', '--show-toplevel', '--show-prefix');
    [root, subdir] = location.split(/\r?\n/);
    root = resolve(root);
  } catch { throw new Error(`isolation=worktree needs a git checkout: ${cwd} is not inside one`); }
  try { baseCommit = await gitAsync('rev-parse', '--verify', 'HEAD'); }
  catch { throw new Error(`isolation=worktree needs at least one commit: ${root} has no HEAD`); }
  const tag = name ? slug(name) : `w-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  // One directory per repo under the user's home: always writable, never
  // pollutes the repository's own status with an untracked worktree.
  const pool = join(homedir(), '.dsh', 'worktrees', slug(basename(root)));
  mkdirSync(pool, { recursive: true });
  let path = join(pool, tag);
  let suffix = 1;
  while (existsSync(path)) { path = join(pool, `${tag}-${suffix++}`); }
  const branch = `dsh/${slug(basename(path))}`;
  try {
    await gitAsync('worktree', 'add', '-b', branch, path, baseCommit);
  } catch (err) {
    // A failed 'add' can mean the branch or directory already belonged to
    // somebody else. Only Git knows which part of the checkout it created.
    const detail = (err?.stderr ?? err?.message ?? String(err)).toString().trim().slice(0, 400);
    throw new Error(`could not create worktree for ${root}: ${detail}`);
  }
  const tree = { path, branch, base_commit: baseCommit, repository_root: root };
  if (subdir) {
    tree.subdir = subdir.slice(0, -1); // --show-prefix ends with a slash.
    // Git omits empty or untracked directories. Keep the requested cwd even there.
    try { mkdirSync(worktreeCwd(tree), { recursive: true }); }
    catch (err) { discardWorktree(tree); throw err; }
  }
  return tree;
}

/** The checkout can move between attempts. Its relative working directory stays the same. */
export function worktreeCwd(tree) {
  return tree.subdir ? join(tree.path, tree.subdir) : tree.path;
}

/** Remove only a registered adapter checkout. Git may refuse a locked tree. */
export function removeWorktree(tree = {}) {
  if (!tree.path) throw new Error('removeWorktree needs a path');
  return withGitWorkspaceLock(tree.path, 'worktree-remove', () => discardWorktree(tree));
}

// A rejected dispatch can discard its own fresh, unregistered checkout even
// when a lock on the parent directory was the reason it could not start.
export function discardWorktree({ repository_root, path, branch, deleteBranch = true }) {
  const out = { path, removed: false, branch_deleted: false };
  const [main, ...linked] = listWorktrees(repository_root ?? path);
  const tree = linked.find(entry => relative(entry.path, path) === '');
  if (!tree && !existsSync(path)) return out; // already removed
  // Path-only cleanup is for our own checkout pool. A moved checkout
  // requires its original branch as an explicit match.
  const inPool = relative(join(homedir(), '.dsh', 'worktrees'), dirname(dirname(resolve(path)))) === '';
  const expected = branch || (inPool && `dsh/${slug(basename(path))}`);
  if (!tree?.branch?.startsWith('dsh/') || expected !== tree.branch) {
    throw new Error(`not a matching DSH worktree: ${path}`);
  }
  git(['worktree', 'remove', '--force', '--', tree.path], main.path);
  out.removed = true;
  if (deleteBranch && branch) {
    try {
      git(['branch', '-D', '--', tree.branch], main.path);
      out.branch_deleted = true;
    } catch (err) {
      out.branch_error = String(err.stderr || err.message).trim();
    }
  }
  return out;
}

/** List worktrees of the repository containing cwd (porcelain, first column). */
export function listWorktrees(cwd) {
  const root = repoRootOf(cwd);
  if (!root) return [];
  let text = '';
  try { text = git(['worktree', 'list', '--porcelain'], root); } catch { return []; }
  return text.split(/\r?\n\r?\n/).map((block) => {
    const lines = block.split(/\r?\n/);
    const entry = {};
    for (const line of lines) {
      if (line.startsWith('worktree ')) entry.path = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) entry.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) entry.branch = line.slice(7).replace(/^refs\/heads\//, '').trim();
      else if (line === 'bare') entry.bare = true;
    }
    return entry.path ? entry : null;
  }).filter(Boolean);
}
