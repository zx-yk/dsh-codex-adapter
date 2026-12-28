// Persistent worker-task history. The live board only knows the jobs of the
// current process (plus shards of other running processes); a finished job
// disappears on restart. Every terminal job is appended here once, so the
// settings page can show a durable history board with basic aggregates.

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { withFileMutex } from './file-mutex.mjs';
import { homedir } from 'node:os';

const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');
const FILE = join(CONFIG_DIR, 'history.jsonl');
const MUTEX = join(CONFIG_DIR, '.history.lock');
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
  const messageLog = job.messageLog ?? job.message_log;
  const result = asText(job.result);
  return {
    id: job.id,
    sessionId: job.sessionId ?? null,
    continued_from: job.continued_from ?? null,
    title: clip(job.title, 120),
    project: job.project ?? null,
    stopReason: job.stopReason ?? null,
    ...(job.recovery && { recovery: job.recovery }),
    failure_kind: job.failureKind ?? job.failure_kind ?? null,
    idempotency_key: job.idempotencyKey ?? job.idempotency_key ?? null,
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
    result: clip(result, 1500),
    ...(result?.length > 1500 ? { result_truncated: true } : {}),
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
    ...(job.role === undefined ? {} : { role: asText(job.role) }),
    ...(job.worktree === undefined ? {} : { worktree: job.worktree }),
    ...(job.budget === undefined ? {} : { budget: job.budget }),
    ...(job.changedFiles === undefined ? {} : { changed_files: job.changedFiles }),
    ...(messageLog === undefined ? {} : { message_log: messageLog.slice(-20) }),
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

// The Hub and standalone workers share one file. Rebuild the index only when
// another writer has changed it, instead of reparsing up to 8 MiB per job.
let index;
function historyIndex() {
  const stat = statSync(FILE, { throwIfNoEntry: false });
  if (index && index.size === stat?.size && index.mtimeMs === stat?.mtimeMs && index.ino === stat?.ino) return index;
  const rows = lines();
  if (!rows) throw new Error('Could not read worker history');
  const jobs = new Map();
  for (const line of rows) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.id && !synthetic(rec)) jobs.set(rec.id, normalizeTextColumns(rec));
  }
  index = { jobs, byKey: new Map(), continuedBy: new Map(), size: stat?.size, mtimeMs: stat?.mtimeMs, ino: stat?.ino, count: rows.length };
  for (const record of jobs.values()) indexLinks(index, record);
  return index;
}

function indexLinks(current, record) {
  if (record.idempotency_key) current.byKey.set(record.idempotency_key, record.id);
  if (record.status === 'done' && record.continued_from) current.continuedBy.set(record.continued_from, record.id);
}

/** Lookup is bounded by the same retention policy as history.jsonl. */
export function readHistoryByKey(key) {
  if (!key) return null;
  const { jobs, byKey } = historyIndex();
  return structuredClone(jobs.get(byKey.get(key)) ?? null);
}

/** Mark archived answers explicitly. Older records only signalled clipping with an ellipsis. */
export function archivedJob(record) {
  if (!record) return null;
  const clipped = record.result_truncated ?? (record.result?.length === 1501 && record.result.endsWith('…'));
  return { ...record, from_history: true, result_truncated: clipped };
}

export function readHistoryIds() {
  try { return new Set(historyIndex().jobs.keys()); }
  catch { return new Set(); } // unavailable history must not block live work
}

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
// Leave 5% headroom after compaction so the next append is cheap too.
function rewriteHistory(jobs) {
  const all = [...jobs.values()].map((job) => JSON.stringify(job) + '\n');
  let bytes = 0;
  let first = all.length;
  const compact = all.length > MAX_RECORDS || all.reduce((n, line) => n + Buffer.byteLength(line), 0) > MAX_BYTES;
  if (compact) {
    while (first > 0 && all.length - first < MAX_RECORDS * 0.95) {
      bytes += Buffer.byteLength(all[first - 1]);
      if (bytes > MAX_BYTES * 0.95) break;
      first--;
    }
  } else first = 0;
  const temp = `${FILE}.tmp-${process.pid}`;
  writeFileSync(temp, all.slice(first).join(''));
  renameWithRetry(temp, FILE);
  index = undefined;
}

export function appendHistory(job) {
  if (synthetic(job)) return;
  withFileMutex(MUTEX, () => {
    const current = historyIndex();
    if (current.jobs.has(job.id)) return;
    const line = JSON.stringify(historyRecord(job)) + '\n';
    appendFileSync(FILE, line);
    const { size, mtimeMs, ino } = statSync(FILE);
    const record = JSON.parse(line);
    current.jobs.set(job.id, record);
    indexLinks(current, record);
    Object.assign(current, { size, mtimeMs, ino, count: current.count + 1 });
    if (size > MAX_BYTES || current.count > MAX_RECORDS) rewriteHistory(current.jobs);
  });
}

// Only the latest adapter turn in each session can still be linked to a
// native recovery. Include the signature written by 0.2.44 before the fix.
export function interruptedJobs() {
  const latest = new Map();
  for (const row of historyIndex().jobs.values()) latest.set(row.sessionId, row);
  return [...latest.values()].filter(row => row.sessionId && row.cwd && row.turn && (
    row.recovery?.state === 'interrupted' || row.recovery?.state === 'running' ||
    (row.status === 'failed' && row.stopReason === 'aborted' &&
      (row.error?.includes('flush on a closed handle') || row.failure_kind === 'cancelled'))
  ));
}

// Keep the original receipt and idempotency key. A resumed turn isn't a new dispatch.
export function updateRecovery(job) {
  withFileMutex(MUTEX, () => {
    const jobs = new Map(historyIndex().jobs);
    const old = jobs.get(job.id);
    if (!old || old.sessionId !== job.sessionId) return;
    jobs.set(job.id, { ...old, ...historyRecord(job) });
    rewriteHistory(jobs);
  });
}

/** Repair the association for the entire session, including old continuations. */
export function updateSessionProject(sessionId, project) {
  withFileMutex(MUTEX, () => {
    const jobs = new Map(historyIndex().jobs);
    let changed = false;
    for (const [id, record] of jobs) {
      if (record.sessionId !== sessionId) continue;
      jobs.set(id, { ...record, project });
      changed = true;
    }
    if (changed) rewriteHistory(jobs);
  });
}

const TEXT_COLUMNS = ['title', 'task', 'result', 'error', 'model', 'tier', 'effort', 'status', 'source', 'backend', 'profile'];
function normalizeTextColumns(rec) {
  // Old records may contain arrays/objects in text columns (the empty-object
  // task once crashed React with error #31). Normalize on read as well as write.
  for (const key of TEXT_COLUMNS) {
    if (rec[key] !== undefined && rec[key] !== null && typeof rec[key] !== 'string') rec[key] = asText(rec[key]);
  }
  return rec;
}

function projectName(record) {
  return record.project?.title || record.project?.path || record.cwd || 'unknown';
}

function projectPath(record) {
  return record.project?.path || (record.singleProject ? null : record.cwd) || null;
}

// A single project can own several checkout directories. Older rows may
// only have a workspace path or a shared project name.
function projectId(record) {
  return String(record.project?.id || projectPath(record) || projectName(record));
}

function localDay(time) {
  if (!Number.isFinite(time)) return 'unknown';
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/** Filter the full dataset once, then derive the page and its aggregates. */
export function readHistory({ limit = 100, offset = 0, tier, status, source, q, project, project_id, model, from, to, sessionId, idempotency_key, includeStats = false } = {}) {
  const query = q?.trim().toLowerCase();
  const start = Date.parse(from);
  const end = Date.parse(to);
  const records = [];
  for (const rec of historyIndex().jobs.values()) {
    if (tier && rec.tier !== tier) continue;
    if (status && rec.status !== status) continue;
    if (source && rec.source !== source) continue;
    if (project && projectName(rec) !== project) continue;
    if (project_id && projectId(rec) !== project_id) continue;
    if (model && (rec.model || 'unknown') !== model) continue;
    if (sessionId && rec.sessionId !== sessionId) continue;
    if (idempotency_key && rec.idempotency_key !== idempotency_key) continue;
    if (from && !(Date.parse(rec.startedAt) >= start)) continue;
    if (to && !(Date.parse(rec.startedAt) < end)) continue;
    if (query && ![rec.title, rec.id, rec.sessionId, rec.task, rec.cwd, projectName(rec), rec.model]
      .some((value) => value?.toLowerCase().includes(query))) continue;
    records.push(rec);
  }
  if (sessionId) records.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  else records.reverse();
  const page = records.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, limit));
  return { records: structuredClone(page), total: records.length, ...(includeStats ? { stats: aggregate(records) } : {}) };
}

export function readHistoryRecord(id) {
  const { jobs, continuedBy } = historyIndex();
  const record = structuredClone(jobs.get(id) ?? null);
  if (record?.status === 'needs_input' && continuedBy.has(id)) record.continued_by = continuedBy.get(id);
  return record;
}

export function historyStats(filter = {}) {
  return readHistory({ ...filter, limit: 1, includeStats: true }).stats;
}

function addGroup(groups, key, rec, project_id) {
  const id = project_id ?? key;
  let group = groups.get(id);
  if (!group) {
    group = { key, total: 0, done: 0, failed: 0, tokens: { input: 0, output: 0, reasoning: 0 } };
    if (project_id) {
      group.project_id = project_id;
      group.project_path = projectPath(rec);
    }
    groups.set(id, group);
  }
  group.total++;
  if (rec.status === 'done') group.done++;
  if (rec.status === 'failed') group.failed++;
  for (const field of Object.keys(group.tokens)) group.tokens[field] += Number(rec.tokens?.[field]) || 0;
}

function aggregate(records) {
  const byModel = new Map(), byProject = new Map(), byDay = new Map();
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
    addGroup(byProject, projectName(rec), rec, projectId(rec));
    addGroup(byModel, rec.model || 'unknown', rec);
    addGroup(byDay, localDay(start), rec);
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
    byModel: [...byModel.values()],
    byProject: [...byProject.values()],
    byDay: [...byDay.values()].sort((a, b) => b.key.localeCompare(a.key)),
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
