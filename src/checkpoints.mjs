// File checkpoints and rollback for worker jobs.
//
// Before a worker runs in a git checkout we snapshot the working tree: HEAD, a
// stash commit object from `git stash create` (which does NOT modify the
// working tree), and the untracked file list. After the worker finishes,
// restoreCheckpoint puts tracked files back to that snapshot and deletes
// untracked files the worker added.
//
// A stash commit is not reachable from any ref, so a `git gc` could prune it.
// createCheckpoint pins it at refs/dsh-checkpoints/<id> and removeCheckpoint
// deletes that ref again. Metadata lives in
// ~/.config/dsh-adapter/checkpoints/<id>.json (tests/callers may pass `dir`).
//
// Paths are relative to `cwd` (the directory git runs in): a cwd that is a
// repo subdirectory stashes the whole repo but only restores files and
// untracked entries under that subtree.
//
// Limitations:
//   - `git stash create` does not capture untracked files. Recorded untracked
//     files are preserved by restore (never deleted), but edits a worker made
//     to them cannot be rolled back.
//   - Ignored files are neither recorded nor removed.
//   - Restore resets the index to the recorded head, so the staged/unstaged
//     split at checkpoint time is not recreated (file contents are).
//   - If the worker committed, restore refuses unless `force: true`, which
//     also resets the branch back to the recorded head (like a hard reset,
//     dropping the worker's commits from the branch).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

const GIT_TIMEOUT_MS = 60_000;
const DEFAULT_DIR = join(homedir(), '.config', 'dsh-adapter', 'checkpoints');
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_CHECKPOINTS = 200;
// Markers git leaves in the git dir while an operation owns the work tree;
// checkout/reset during one of these would silently abort it.
const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer'];

function git(args, cwd, { raw = false } = {}) {
  const out = execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return raw ? out : out.trim();
}

function gitFailure(err, context) {
  const raw = err?.stderr ? String(err.stderr) : String(err?.message ?? err);
  return new Error(`${context}: ${raw.trim().slice(0, 400)}`);
}

function metaDir(dir) {
  return dir ? resolve(dir) : DEFAULT_DIR;
}

function assertId(id) {
  // The id names both a metadata file and a git ref: no separators, no '..'.
  if (typeof id !== 'string' || !/^ckpt-[A-Za-z0-9._-]+$/.test(id) || id.includes('..')) {
    throw new Error(`invalid checkpoint id: ${String(id)}`);
  }
  return id;
}

function metaPath(id, dir) {
  return join(metaDir(dir), `${assertId(id)}.json`);
}

function readRecord(id, dir) {
  const path = metaPath(id, dir);
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  let record;
  try { record = JSON.parse(raw); } catch {
    throw new Error(`checkpoint metadata is not valid JSON: ${path}`);
  }
  if (!record || typeof record !== 'object' || typeof record.cwd !== 'string' || typeof record.head !== 'string') {
    throw new Error(`checkpoint metadata is malformed: ${path}`);
  }
  return record;
}

function timeOf(record) {
  const t = Date.parse(record?.createdAt);
  return Number.isFinite(t) ? t : 0;
}
function byNewest(a, b) {
  return timeOf(b) - timeOf(a) || String(b.id).localeCompare(String(a.id));
}

function readAll(dir) {
  const root = metaDir(dir);
  let names;
  try { names = readdirSync(root); } catch { return []; }
  const records = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue; // skip in-flight *.tmp writes
    try {
      const record = JSON.parse(readFileSync(join(root, name), 'utf8'));
      if (record && typeof record === 'object' && typeof record.id === 'string') records.push(record);
    } catch { /* one corrupt file must not hide the other checkpoints */ }
  }
  return records.sort(byNewest);
}

function writeRecord(record, dir) {
  const root = metaDir(dir);
  mkdirSync(root, { recursive: true });
  const target = join(root, `${record.id}.json`);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, target);
}

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Snapshot the working tree of `cwd` before a worker runs.
 * @param {{cwd: string, jobId?: string, dir?: string}} opts
 * @returns {{id: string, cwd: string, jobId?: string, head: string, stash: string|null, untracked: string[], createdAt: string}}
 */
export function createCheckpoint({ cwd, jobId, dir } = {}) {
  if (!cwd) throw new Error('createCheckpoint needs a cwd');
  const absCwd = resolve(cwd);
  if (!existsSync(absCwd)) throw new Error(`cannot create checkpoint: ${absCwd} does not exist`);
  let inside = '';
  try { inside = git(['rev-parse', '--is-inside-work-tree'], absCwd); } catch {}
  if (inside !== 'true') throw new Error(`cannot create checkpoint: ${absCwd} is not a git repository`);
  let head = '';
  try { head = git(['rev-parse', '--verify', 'HEAD'], absCwd); } catch {}
  if (!head) throw new Error(`cannot create checkpoint: ${absCwd} has no commits yet`);

  let stash = '';
  try {
    // An explicit identity keeps the snapshot working in repos/CI that never
    // configured user.name/email (stash create still writes a commit object).
    stash = git(['-c', 'user.name=dsh-checkpoint', '-c', 'user.email=checkpoint@dsh.local', 'stash', 'create'], absCwd);
  } catch (err) {
    throw gitFailure(err, `could not snapshot the working tree in ${absCwd}`);
  }

  let untracked = [];
  try {
    untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], absCwd, { raw: true }).split('\0').filter(Boolean);
  } catch (err) {
    throw gitFailure(err, `could not list untracked files in ${absCwd}`);
  }

  const id = `ckpt-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  if (stash) {
    try { git(['update-ref', `refs/dsh-checkpoints/${id}`, stash], absCwd); } catch (err) {
      throw gitFailure(err, `could not pin checkpoint ${id} in ${absCwd}`);
    }
  }
  const record = {
    id,
    cwd: absCwd,
    ...(jobId !== undefined ? { jobId } : {}),
    head,
    stash: stash || null,
    untracked,
    createdAt: new Date().toISOString(),
  };
  try {
    writeRecord(record, dir);
  } catch (err) {
    if (stash) { try { git(['update-ref', '-d', `refs/dsh-checkpoints/${id}`], absCwd); } catch {} }
    throw new Error(`could not write checkpoint metadata for ${id}: ${err?.message ?? err}`);
  }
  // Best effort: a full/unreadable metadata dir must not fail the snapshot.
  try { enforceCap(dir); } catch {}
  return record;
}

/**
 * Put the working tree back to the checkpoint's snapshot.
 * Refuses while a merge/rebase/cherry-pick/revert is in progress, or when HEAD
 * moved since the checkpoint (pass force: true to also reset the branch back
 * to the recorded head, discarding commits made since).
 * @param {string} id
 * @param {{dir?: string, force?: boolean}} opts
 * @returns {{id: string, restored: true, removed: string[], headReset: boolean, note?: string}}
 */
export function restoreCheckpoint(id, { dir, force = false } = {}) {
  const record = readRecord(assertId(id), dir);
  if (!record) throw new Error(`checkpoint not found: ${id}`);
  const cwd = record.cwd;
  if (!existsSync(cwd)) throw new Error(`cannot restore checkpoint ${id}: ${cwd} no longer exists`);
  let inside = '';
  try { inside = git(['rev-parse', '--is-inside-work-tree'], cwd); } catch {}
  if (inside !== 'true') throw new Error(`cannot restore checkpoint ${id}: ${cwd} is not a git repository`);

  let gitDir = '';
  try { gitDir = git(['rev-parse', '--absolute-git-dir'], cwd); } catch (err) {
    throw gitFailure(err, `cannot restore checkpoint ${id}`);
  }
  const marker = IN_PROGRESS_MARKERS.find((name) => existsSync(join(gitDir, name)));
  if (marker) {
    throw new Error(`cannot restore checkpoint ${id}: a merge, rebase, cherry-pick or revert is in progress in ${cwd} (${marker} exists); finish or abort it first`);
  }

  // Verify the objects exist before touching anything: a checkpoint whose ref
  // was deleted (or whose objects were gc'd) must fail cleanly, not halfway.
  const verifyCommit = (rev, label) => {
    try { git(['cat-file', '-e', `${rev}^{commit}`], cwd); } catch {
      throw new Error(`cannot restore checkpoint ${id}: its ${label} object ${rev} is missing`);
    }
  };
  verifyCommit(record.head, 'head');
  if (record.stash) verifyCommit(record.stash, 'stash');

  let currentHead = '';
  try { currentHead = git(['rev-parse', '--verify', 'HEAD'], cwd); } catch (err) {
    throw gitFailure(err, `cannot restore checkpoint ${id}: cannot resolve HEAD`);
  }
  const movedHead = currentHead !== record.head;
  if (movedHead) {
    if (!force) {
      throw new Error(`checkpoint ${id} was taken at ${record.head} but HEAD is now ${currentHead}; pass force: true to reset the branch back to the checkpoint`);
    }
    try { git(['reset', '-q', '--hard', record.head], cwd); } catch (err) {
      throw gitFailure(err, `could not reset ${cwd} to checkpoint head ${record.head}`);
    }
  }

  // `git checkout <tree> -- .` only writes paths present in <tree>; a tracked
  // file the snapshot itself had deleted would otherwise keep the worker's copy.
  let deletedAtSnapshot = [];
  if (record.stash) {
    try {
      deletedAtSnapshot = git(['diff', '--relative', '--no-renames', '--name-only', '--diff-filter=D', '-z', record.head, record.stash], cwd, { raw: true })
        .split('\0')
        .filter(Boolean);
    } catch (err) {
      throw gitFailure(err, `could not read the deleted paths of checkpoint ${id}`);
    }
  }
  const treeish = record.stash ?? record.head;
  try {
    git(['checkout', treeish, '--', '.'], cwd);
    for (const rel of deletedAtSnapshot) rmSync(join(cwd, rel), { force: true });
    // checkout stages what it writes; put the index back at the recorded head
    // so the snapshot's diff is left unstaged, like a normal working tree.
    git(['reset', '-q', '--mixed', record.head, '--', '.'], cwd);
  } catch (err) {
    throw gitFailure(err, `could not restore tracked files for checkpoint ${id} in ${cwd}`);
  }

  // Delete untracked files the worker added; keep ones recorded at checkpoint
  // time (their contents were never captured, so deleting them would lose data).
  let present = [];
  try {
    present = git(['ls-files', '--others', '--exclude-standard', '-z'], cwd, { raw: true }).split('\0').filter(Boolean);
  } catch (err) {
    throw gitFailure(err, `could not list untracked files after restoring checkpoint ${id}`);
  }
  const keep = new Set(Array.isArray(record.untracked) ? record.untracked : []);
  const removed = [];
  for (const rel of present) {
    if (keep.has(rel)) continue;
    try { rmSync(join(cwd, rel), { force: true }); removed.push(rel); } catch { /* report only what we removed */ }
  }

  const result = { id: record.id, restored: true, removed, headReset: movedHead };
  if (keep.size > 0) {
    result.note = 'untracked files present at checkpoint time are not stored in the stash; they were kept, so edits the worker made to them remain';
  }
  return result;
}

/** Checkpoint metadata by id, or null when there is no such checkpoint. */
export function getCheckpoint(id, { dir } = {}) {
  return readRecord(id, dir);
}

/** Checkpoint records, newest first; `cwd` limits the list to one directory. */
export function listCheckpoints({ cwd, dir } = {}) {
  const records = readAll(dir);
  if (!cwd) return records;
  const wanted = resolve(cwd);
  return records.filter((record) => typeof record.cwd === 'string' && samePath(record.cwd, wanted));
}

/** Delete a checkpoint's metadata and its pinned stash ref. */
export function removeCheckpoint(id, { dir } = {}) {
  assertId(id);
  const path = metaPath(id, dir);
  let record = null;
  let readable = true;
  try { record = readRecord(id, dir); } catch { readable = false; }
  if (!readable) {
    if (!existsSync(path)) return { id, removed: false, refRemoved: false };
    rmSync(path, { force: true });
    return { id, removed: true, refRemoved: false };
  }
  if (!record) return { id, removed: false, refRemoved: false };
  let refRemoved = false;
  if (record.stash && typeof record.cwd === 'string' && existsSync(record.cwd)) {
    try { git(['update-ref', '-d', `refs/dsh-checkpoints/${id}`], record.cwd); refRemoved = true; } catch {}
  }
  rmSync(path, { force: true });
  return { id, removed: true, refRemoved };
}

function enforceCap(dir) {
  const records = readAll(dir);
  for (const record of records.slice(MAX_CHECKPOINTS)) removeCheckpoint(record.id, { dir });
}

/**
 * Remove checkpoints older than `maxAgeDays` and all but the newest `max`.
 * @param {{dir?: string, maxAgeDays?: number, max?: number, now?: number|Date}} opts
 * @returns {{removed: string[], kept: number}}
 */
export function cleanupOldCheckpoints({ dir, maxAgeDays = 14, max = 50, now = Date.now() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const cutoff = nowMs - maxAgeDays * DAY_MS;
  const records = readAll(dir);
  const removed = [];
  let kept = 0;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (index < max && timeOf(record) >= cutoff) { kept++; continue; }
    try { removeCheckpoint(record.id, { dir }); removed.push(record.id); } catch {}
  }
  return { removed, kept };
}
