// Advisory per-cwd concurrency lock (WPC9 guardrail 2).
//
// Real incident (2026-08-2x): two workers writing the same repo at once left
// another process reading a half-written file (939 lines, unparseable). As
// the backend matrix (hub / standalone / agy / grok / ...) grows, concurrent
// same-repo workers stop being an edge case, so the dispatcher now REFUSES a
// second running job for one cwd instead of queueing it: queueing would hide
// the caller bug ("you should not have dispatched two writers at one repo")
// behind a silent wait, and a second writer usually corrupts whatever the
// first one is doing anyway.
//
// Scope and lifetime:
//   - Keyed by the canonical absolute path of the cwd — realpath when the
//     directory exists (symlink aliases like macOS's /tmp -> /private/tmp
//     then share one lock), resolve() otherwise.
//   - Canonical cwd -> an in-memory map plus a per-cwd JSON file under
//     ~/.config/dsh-adapter/cwd-locks. The file lets separate MCP sessions
//     coordinate; a lock whose pid is dead is removed on the next acquire.
//     A crashed dispatcher therefore cannot deadlock the workspace forever.
//   - Advisory: allow_concurrent_cwd: true skips acquisition entirely
//     (read-only fan-out over one repo is legitimate).
//   - Released on every terminal path (done / failed / cancelled / timeout)
//     through the job settle hooks: jobs.mjs startJob finally (standalone)
//     and cli-workers settle (CLI). Hub jobs have no settle callback on the
//     client, so their locks are released when a settled state is observed
//     (hub.get after wait, dsh_worker_status purge, stale-check on acquire).

import { resolve, join } from 'node:path';
import { realpathSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, openSync, closeSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

const locks = new Map(); // canonical cwd -> holder
const LOCK_DIR = process.env.DSH_ADAPTER_LOCK_DIR || join(homedir(), '.config', 'dsh-adapter', 'cwd-locks');
// One cross-process mutex for the lock directory itself. Overlap detection
// reads every other lock file, so two processes must not run acquire
// concurrently: without it, both could scan, both see no overlap, and both
// write — reintroducing exactly the same-tree race one layer down.
const MUTEX = join(LOCK_DIR, '.mutex');

function lockPath(key) {
  return join(LOCK_DIR, createHash('sha1').update(key).digest('hex') + '.json');
}
function readLockFile(key) {
  try { const raw = JSON.parse(readFileSync(lockPath(key), 'utf8')); return raw && typeof raw === 'object' ? raw : null; }
  catch { return null; }
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}
function staleHolder(key) {
  let raw;
  try { raw = readFileSync(lockPath(key), 'utf8'); }
  catch (err) { return err?.code === 'ENOENT'; }
  let holder;
  try { holder = JSON.parse(raw); } catch {
    // A half-created lock (open succeeded, write failed/crashed) must not
    // wedge the workspace forever. Give a live writer a short grace window,
    // then reclaim the unreadable file.
    try { return Date.now() - statSync(lockPath(key)).mtimeMs > 5000; } catch { return false; }
  }
  if (!holder || !pidAlive(Number(holder.pid))) {
    try { unlinkSync(lockPath(key)); } catch (e) { if (e?.code !== 'ENOENT') try { rmSync(lockPath(key), { force: true }); } catch {} }
    return true;
  }
  return false;
}
function writeLockFile(key, holder) {
  try { mkdirSync(LOCK_DIR, { recursive: true }); writeFileSync(lockPath(key), JSON.stringify(holder)); } catch { /* disk lock best-effort */ }
}
/** Synchronous sleep: acquireCwdLock is sync, so it cannot await a mutex. */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB: busy spin below */ }
}

/**
 * Run fn while holding the lock-directory mutex, or after a bounded wait when
 * another process holds it. Best effort by design: a directory that cannot be
 * locked must not turn a dispatch into a hang, and the per-key 'wx' create is
 * still atomic on its own.
 */
function withDirMutex(fn) {
  mkdirSync(LOCK_DIR, { recursive: true });
  let held = false;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const fd = openSync(MUTEX, 'wx');
      try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
      held = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break; // cannot lock: proceed unlocked
      let stale = false;
      let holderPid = NaN;
      try { holderPid = Number(readFileSync(MUTEX, 'utf8').trim()); } catch { /* unreadable */ }
      if (Number.isInteger(holderPid) && holderPid > 0) stale = !pidAlive(holderPid);
      else { try { stale = Date.now() - statSync(MUTEX).mtimeMs > 5000; } catch { stale = true; } }
      if (stale) { try { unlinkSync(MUTEX); } catch {} continue; }
      if (Date.now() >= deadline) break;
      sleepSync(15);
    }
  }
  try { return fn(); } finally { if (held) { try { unlinkSync(MUTEX); } catch {} } }
}

/**
 * A live lock file, other than this key's own, whose cwd overlaps key.
 * Dead holders are reclaimed on the spot, exactly like staleHolder.
 */
function overlappingDiskHolder(key) {
  let names = [];
  try { names = readdirSync(LOCK_DIR); } catch { return null; }
  const mine = lockPath(key);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const full = join(LOCK_DIR, name);
    if (full === mine) continue;
    let raw;
    try { raw = readFileSync(full, 'utf8'); } catch { continue; }
    let holder;
    try { holder = JSON.parse(raw); } catch {
      try { if (Date.now() - statSync(full).mtimeMs > 5000) rmSync(full, { force: true }); } catch {}
      continue;
    }
    if (!holder || typeof holder.cwd !== 'string') continue;
    if (!pidAlive(Number(holder.pid))) { try { rmSync(full, { force: true }); } catch {} continue; }
    if (cwdOverlaps(key, holder.cwd)) return holder;
  }
  return null;
}

function canContinue(existing, key, continueFrom) {
  return !!continueFrom && existing?.mode === 'hub' && existing.cwd === key && existing.jobId === continueFrom;
}

function acquireDiskLock(key, holder, continueFrom) {
  mkdirSync(LOCK_DIR, { recursive: true });
  return withDirMutex(() => {
    // Cross-process overlap BEFORE taking our key: another MCP session may
    // already hold a parent or child directory of this workspace.
    const overlapping = overlappingDiskHolder(key);
    if (overlapping) throw new CwdLockError({ ...overlapping, conflict: 'overlapping-workspace' });
    for (;;) {
      try {
        const fd = openSync(lockPath(key), 'wx');
        // Write the payload through the same exclusive descriptor: opening then
        // closing empty lets a concurrent process mistake our half-created lock
        // for a stale one and remove it.
        writeFileSync(fd, JSON.stringify({ ...holder, pid: process.pid }));
        closeSync(fd);
        return;
      } catch (err) {
        if (err?.code !== 'EEXIST') return; // no disk lock available; memory remains
        if (staleHolder(key)) continue;
        const existing = readLockFile(key) ?? { cwd: key, jobId: null, backend: 'unknown', mode: 'unknown', startedAt: null };
        // Reserve the warm job's exact lock without an unlink/recreate gap.
        // jobId:null prevents another continuation or a stale poll from
        // claiming it while the hub is processing the request.
        if (canContinue(existing, key, continueFrom)) {
          writeFileSync(lockPath(key), JSON.stringify(holder));
          return existing;
        }
        throw new CwdLockError(existing);
      }
    }
  });
}

/** Canonical absolute path of a workspace cwd (realpath when it exists). */
export function normalizeCwd(cwd) {
  try { return realpathSync.native(String(cwd)); } catch { return resolve(String(cwd)); }
}

/**
 * True when two canonical cwds overlap on disk: equal, or one contains the
 * other.
 *
 * Exact-path locking was not enough. Codex dispatches several DSH sessions
 * into one project, and each session names a directory of that project
 * (the repo root for one task, `src/` for another). Those are different
 * strings, so the old key-only check let both run and they wrote the same
 * files. The unit of protection is the file system tree, not the string.
 *
 * Separator-aware and case-folded on Windows: `D:/repo` and `D:\\repo\\src`
 * must compare like they do for the OS.
 */
export function cwdOverlaps(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
  const fold = (p) => {
    const slashed = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const x = fold(a);
  const y = fold(b);
  if (x === y) return true;
  return x.startsWith(y + '/') || y.startsWith(x + '/');
}

/** Thrown by acquireCwdLock when another running job holds the cwd. */
export class CwdLockError extends Error {
  constructor(holder) {
    const job = holder.jobId ?? '(starting)';
    super(
      `workspace "${holder.cwd}" is already held by a running worker (job ${job}, backend ${holder.backend}, mode ${holder.mode}, started at ${holder.startedAt}).` +
      (holder.conflict === 'overlapping-workspace'
        ? ' Your cwd overlaps that workspace (one contains the other), so both would write the same files.'
        : '') +
      ' Refusing this dispatch instead of queueing it: two workers writing the same repo concurrently corrupt files. ' +
      'Wait for that job to settle, cancel it, or pass allow_concurrent_cwd: true if this task is read-only.',
    );
    this.name = 'CwdLockError';
    this.holder = { ...holder };
  }
}

/**
 * Acquire the advisory lock for one cwd. Returns { holder, release } where
 * release() is idempotent and safe to call from any settle path. With
 * allowConcurrent: true this is a deliberate no-op (the lock stays advisory).
 */
export function acquireCwdLock({ cwd, jobId, backend, mode, startedAt, allowConcurrent = false, continueFrom }) {
  if (allowConcurrent) return { holder: null, release() {} };
  const key = normalizeCwd(cwd);
  const existing = locks.get(key);
  if (existing && !canContinue(existing, key, continueFrom)) throw new CwdLockError(existing);
  // Nested workspaces: a job in /repo and another in /repo/src are two writers
  // of one tree. Checking only the exact key let both through (see cwdOverlaps).
  for (const [heldKey, heldHolder] of locks) {
    if (heldKey !== key && cwdOverlaps(key, heldKey)) throw new CwdLockError({ ...heldHolder, conflict: 'overlapping-workspace' });
  }
  const holder = { jobId, backend, mode, startedAt, cwd: key, pid: process.pid };
  const previous = acquireDiskLock(key, holder, continueFrom) ?? existing;
  locks.set(key, holder);
  let released = false;
  return {
    holder,
    release() {
      if (released) return;
      released = true;
      if (locks.get(key) !== holder) return;
      // The hub rejected the continuation. Restore its original claim, not
      // an unlocked workspace. Never roll back after binding the new job.
      if (previous && holder.jobId === null) {
        if (previous.pid === process.pid) locks.set(key, previous);
        else locks.delete(key);
        writeLockFile(key, previous);
        return;
      }
      locks.delete(key);
      try {
        const current = readLockFile(key);
        if (!current || current.pid === holder.pid && current.jobId === holder.jobId) { try { unlinkSync(lockPath(key)); } catch (e) { if (e?.code !== 'ENOENT') try { rmSync(lockPath(key), { force: true }); } catch {} } }
      } catch {}
    },
  };
}

/** Backfill the real job id after a spawn whose id was unknown at acquire time (hub path). */
export function updateCwdLockHolder({ cwd, jobId }) {
  const key = normalizeCwd(cwd);
  const holder = locks.get(key);
  if (holder) { holder.jobId = jobId; writeLockFile(key, holder); }
}

/** Release whichever lock the given job holds (idempotent). */
export function releaseCwdLockByJobId(jobId) {
  if (!jobId) return false;
  let found = false;
  for (const [key, holder] of locks) {
    if (holder.jobId === jobId) { locks.delete(key); found = true; }
  }
  // The check and unlink must not straddle another process's handoff.
  try {
    withDirMutex(() => {
      for (const name of readdirSync(LOCK_DIR)) {
        if (!name.endsWith('.json')) continue;
        const path = join(LOCK_DIR, name);
        // A corrupt lock file must not abort the scan.
        let raw;
        try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
        if (raw?.jobId !== jobId) continue;
        try { unlinkSync(path); }
        catch (e) { if (e?.code !== 'ENOENT') try { rmSync(path, { force: true }); } catch {} }
        found = true;
      }
    });
  } catch { /* keep the in-memory release on disk errors */ }
  return found;
}

/** Current lock table for dsh_worker_status: which cwd is held by whom. */
export function getCwdLocks() {
  const out = [...locks.entries()].map(([cwd, holder]) => ({ cwd, holder: { ...holder } }));
  try {
    const seen = new Set(out.map((e) => e.cwd));
    for (const name of readdirSync(LOCK_DIR)) {
      if (!name.endsWith('.json')) continue;
      try {
        const holder = JSON.parse(readFileSync(join(LOCK_DIR, name), 'utf8'));
        if (!holder?.cwd || seen.has(holder.cwd) || !pidAlive(Number(holder.pid))) continue;
        seen.add(holder.cwd); out.push({ cwd: holder.cwd, holder: { ...holder } });
      } catch {}
    }
  } catch {}
  return out;
}

/**
 * A hub view is terminal only when its status has left `running` AND runtime
 * disposal has finished. `needs_input` flips the status before the old runtime
 * has stopped writing; treating that as settled lets a second writer into the
 * workspace during the disposal window.
 */
export function hubViewTerminal(view) {
  if (!Boolean(view) || view.originWriterAlive === false) return false;
  // Cancelling with keepSession leaves the agent warm for dsh_worker_continue.
  // That session can still write the workspace, so it is NOT settled: saying
  // otherwise releases the cwd lock and lets a second writer in.
  if (view.workspaceHeld === true) return false;
  return view.status !== 'running' && view.disposing !== true;
}

/**
 * Job ids whose hub-held locks are provably stale, given one authoritative job
 * list from the hub. A lock is stale when its job is absent from that list or
 * is no longer running. Callers must only pass a list that actually arrived:
 * an empty array from a failed fetch would release every hub lock and defeat
 * the same-workspace guardrail.
 */
export function settledHubLockIds(remoteJobs, currentLocks) {
  // No array means no authoritative answer; never turn that into "release all".
  if (!Array.isArray(remoteJobs)) return [];
  const byId = new Map(remoteJobs.map((j) => [j?.id, j]));
  const out = [];
  for (const entry of currentLocks ?? []) {
    const holder = entry?.holder;
    if (holder?.mode !== 'hub') continue;
    // A hub lock is acquired with jobId: null and backfilled only after
    // hub.spawn returns. That window is NOT evidence the job is gone:
    // treating it as stale would release the lock while the first worker is
    // still starting, letting a second writer into the same workspace.
    if (typeof holder.jobId !== 'string' || holder.jobId === '') continue;
    const job = byId.get(holder.jobId);
    if (job === undefined || hubViewTerminal(job)) out.push(holder.jobId);
  }
  return out;
}
