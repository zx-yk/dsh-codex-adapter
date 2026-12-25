// Persistent worker-task history. The live board only knows the jobs of the
// current process (plus shards of other running processes); a finished job
// disappears on restart. Every terminal job is appended here once, so the
// settings page can show a durable history board with basic aggregates.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');
const FILE = join(CONFIG_DIR, 'history.jsonl');
const MAX_RECORDS = 2000;
const MAX_BYTES = 8 * 1024 * 1024;
// Tests and verification scripts used to append their synthetic jobs to the
// real profile history. Never show those rows to the user.
const SYNTHETIC_TASKS = new Set(['fixture only', 'Reply with exactly the word: ok']);
function synthetic(job) {
  if (!job || typeof job !== 'object') return true;
  if (job.source === 'verify-script') return true;
  const task = typeof job.task === 'string' ? job.task.trim() : '';
  return SYNTHETIC_TASKS.has(task);
}

const asText = (value) => {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
};
const clip = (value, max) => {
  const text = asText(value);
  return text === null || text.length <= max ? text : text.slice(0, max) + '…';
};

/** The durable subset of a job, with long text clipped. */
export function historyRecord(job) {
  return {
    id: job.id,
    sessionId: job.sessionId ?? null,
    tier: asText(job.tier),
    provider: asText(job.provider),
    model: asText(job.model),
    effort: asText(job.effort),
    status: asText(job.status),
    source: asText(job.source),
    cwd: asText(job.cwd),
    mode: asText(job.mode),
    backend: asText(job.backend),
    profile: asText(job.profile),
    task: clip(job.task, 400),
    result: clip(job.result, 1500),
    error: clip(job.error, 400),
    startedAt: job.startedAt ?? null,
    endedAt: job.endedAt ?? null,
    tokens: job.tokens ?? null,
    toolCalls: job.toolCalls ?? null,
    turn: job.turn ?? null,
    // P1/P2 metadata: additive and bounded so the history board can show the
    // role / isolation / budget / diff summary of a past job. Object columns
    // are kept as objects (never stringified into a text column), matching the
    // existing tokens/questions precedent.
    ...(job.role === undefined || job.role === 'developer' ? {} : { role: asText(job.role) }),
    ...(job.worktree === undefined ? {} : { worktree: job.worktree }),
    ...(job.budget === undefined ? {} : { budget: job.budget }),
    ...(job.changedFiles === undefined ? {} : { changed_files: job.changedFiles }),
    ...(job.messageLog === undefined ? {} : { message_log: job.messageLog.slice(-20) }),
    ...(job.questions === undefined ? {} : { questions: job.questions }),
    // Grouping choice: a cold continuation needs it to reselect the task
    // cwd after DSH restores the session to its immutable header directory.
    ...(job.singleProject === undefined ? {} : { singleProject: job.singleProject === true }),
  };
}

function lines() {
  if (!existsSync(FILE)) return [];
  try { return readFileSync(FILE, 'utf8').split('\n').filter(Boolean); }
  catch { return null; } // a transient read failure is not an empty history
}

/** Ids already persisted, so a restart does not duplicate a job. */
export function readHistoryIds() {
  const ids = new Set();
  for (const line of lines() ?? []) {
    try { const rec = JSON.parse(line); if (rec?.id) ids.add(rec.id); } catch { /* skip */ }
  }
  return ids;
}

// Two independent caps: MAX_BYTES protects the disk, MAX_RECORDS bounds the
// board. A byte-only check let history.jsonl grow far past its documented
// 2000-row cap (observed: 3000 rows, under 1 MB, never pruned), because small
// records reach 2000 long before 8 MB. The count is tracked in memory and
// re-synced from disk periodically so a second writer process cannot make it
// drift far enough to defeat the cap.
let recordCount = null;
let appendsSinceSync = 0;

function renameWithRetry(from, to) {
  const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (err) {
      if (!RETRYABLE.has(err?.code) || attempt >= 8) throw err;
      // Synchronous backoff without a busy loop; Windows lock windows are short.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1)); } catch {}
    }
  }
}
function pruneIfNeeded() {
  let size;
  try { size = statSync(FILE).size; } catch { return; }
  if (recordCount === null || appendsSinceSync >= 250) {
    const actual = lines();
    if (actual === null) return;
    recordCount = actual.length;
    appendsSinceSync = 0;
  }
  if (size <= MAX_BYTES && recordCount <= MAX_RECORDS) return;
  const all = lines();
  if (all === null) return;
  const kept = all.slice(-MAX_RECORDS);
  const temp = `${FILE}.tmp-${process.pid}`;
  writeFileSync(temp, kept.join('\n') + (kept.length ? '\n' : ''));
  // Windows can transiently refuse a rename with EPERM/EBUSY while an indexer,
  // antivirus scan or a concurrent reader holds the destination open. A few
  // bounded retries ride that out instead of failing the append (and the
  // caller's settle path) on a lock that clears in milliseconds.
  renameWithRetry(temp, FILE);
  recordCount = kept.length;
  appendsSinceSync = 0;
}

export function appendHistory(job) {
  if (synthetic(job)) return;
  mkdirSync(CONFIG_DIR, { recursive: true });
  // De-duplicate against the file, not against a caller's cached id set.
  // jobs.mjs and hub/index.mjs each snapshot readHistoryIds() at module load
  // and then own independent copies; the same settled job reaching both
  // appendHistory calls wrote two identical lines (observed: 2 rows for one
  // job), which inflated every count on the history board. The check is
  // cheap (one read per settle) and is the only place that sees the truth.
  if (job?.id) {
    try {
      if (readHistoryIds().has(job.id)) return;
    } catch { /* unreadable history: fall through and append */ }
  }
  appendFileSync(FILE, JSON.stringify(historyRecord(job)) + '\n');
  if (recordCount !== null) recordCount += 1;
  appendsSinceSync += 1;
  pruneIfNeeded();
}

const TEXT_COLUMNS = ['task', 'result', 'error', 'model', 'tier', 'effort', 'status', 'source', 'backend', 'profile'];
function normalizeTextColumns(rec) {
  // Old records may contain arrays/objects in text columns (the empty-object
  // task once crashed React with error #31). Normalize on read as well as write.
  for (const key of TEXT_COLUMNS) {
    if (rec[key] !== undefined && rec[key] !== null && typeof rec[key] !== 'string') rec[key] = asText(rec[key]);
  }
  return rec;
}

/** Newest first, filtered and paged. */
export function readHistory({ limit = 100, offset = 0, tier, status, source } = {}) {
  const records = [];
  for (const line of lines() ?? []) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec?.id || synthetic(rec)) continue;
    if (tier && rec.tier !== tier) continue;
    if (status && rec.status !== status) continue;
    if (source && rec.source !== source) continue;
    records.push(normalizeTextColumns(rec));
  }
  records.reverse();
  const page = records.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, limit));
  return { records: page, total: records.length };
}

/**
 * One persisted record by job id, newest match first, or null. Used to
 * continue a job the current hub process no longer holds in memory: after a
 * restart (or once pruneSettled drops an old row) the id is still durable in
 * history.jsonl, so its workspace and DSH session id remain reachable.
 */
export function readHistoryRecord(id) {
  if (typeof id !== 'string' || id === '') return null;
  const all = lines() ?? [];
  for (let i = all.length - 1; i >= 0; i--) {
    let rec;
    try { rec = JSON.parse(all[i]); } catch { continue; }
    if (!rec || rec.id !== id || synthetic(rec)) continue;
    return normalizeTextColumns(rec);
  }
  return null;
}

/** Aggregates over the filtered set (all of it, not just the page). */
export function historyStats(filter = {}) {
  const { records } = readHistory({ ...filter, limit: 100000, offset: 0 });
  let done = 0;
  let failed = 0;
  let cancelled = 0;
  let durationMs = 0;
  let timed = 0;
  const byTier = {};
  for (const rec of records) {
    if (rec.status === 'done') done += 1;
    else if (rec.status === 'failed') failed += 1;
    else if (rec.status === 'cancelled') cancelled += 1;
    const start = Date.parse(rec.startedAt ?? '');
    const end = Date.parse(rec.endedAt ?? '');
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) { durationMs += end - start; timed += 1; }
    const tier = rec.tier ?? 'unknown';
    byTier[tier] = (byTier[tier] ?? 0) + 1;
  }
  return {
    total: records.length,
    done,
    failed,
    cancelled,
    avgSeconds: timed === 0 ? 0 : Math.round(durationMs / timed / 1000),
    byTier,
  };
}

export function historyPath() { return FILE; }

/**
 * One-time import of jobs still sitting in the status shards, so a fresh
 * history file is not empty just because the board predates this feature.
 */
export function backfillHistory() {
  const dir = join(CONFIG_DIR, 'status.d');
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return 0; }
  const known = readHistoryIds();
  let imported = 0;
  for (const file of files) {
    let parsed;
    try { parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { continue; }
    for (const job of parsed?.jobs ?? []) {
      if (!job?.id || known.has(job.id) || !['done', 'failed', 'cancelled'].includes(job.status)) continue;
      try { appendHistory(job); known.add(job.id); imported += 1; } catch { /* skip */ }
    }
  }
  return imported;
}
