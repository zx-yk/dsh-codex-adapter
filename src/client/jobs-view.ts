// Pure view helpers for the worker-jobs table (WPC10), with the WPC13
// workspace-group view layered on top: per-cwd grouping, group-header lock
// badges and finished-job counts. No React, no window: everything is a
// function of the job snapshot, so it is side-effect free and unit-testable
// (scripts/verify-wpc10-client.mjs).

export const ORPHAN_MISSES = 2;         // consecutive OK snapshots without the job -> orphaned
export const GHOST_CAP = 40;            // keep at most this many orphaned records
export const SHARD_STALE_HINT_MIN = 5;  // minutes: surface the stale hint in the tooltip
export const SHARD_STALE_WARN_MIN = 10; // minutes: amber dot instead of blue while still running
export const STALL_SECONDS = 120;       // display-only mirror of STALL_SECONDS in cli-workers.mjs

export interface GhostEntry {
  job: any;
  lastSeenAt: number;
  misses: number;
  /** Cumulative ms this job spent disconnected (orphaned); excluded from its elapsed clock. */
  pausedMs?: number;
  /** Carrier for a settled job's pausedMs: kept only while the job is still in the feed, never rendered as a ghost row. */
  settled?: boolean;
}

/** "3m4s ago"-style readable age for a timestamp (ISO string or epoch ms). */
export function timeAgo(ts: any): string {
  if (ts === undefined || ts === null || ts === '') return '';
  const at = +new Date(ts);
  if (!Number.isFinite(at)) return '';
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
}

/**
 * Epoch ms at which an orphaned job was last known alive. Its elapsed clock
 * freezes here instead of running forever: an orphaned job is no longer
 * reporting, so counting minutes past its last sighting is meaningless.
 */
export function orphanFreezeAt(job: any): number {
  // An explicit freeze (set when the orphan was created) always wins.
  const explicit = job?.orphan?.lastSeenAt;
  const explicitAt = typeof explicit === 'number' && Number.isFinite(explicit)
    ? explicit
    : (typeof explicit === 'string' && explicit !== '' ? Date.parse(explicit) : NaN);
  if (Number.isFinite(explicitAt)) return explicitAt;
  // Otherwise freeze at the latest timestamp the job was known alive. For a
  // writer-gone job the shard write time (originShardUpdatedAt) is the last
  // thing the dead writer published; lastEventAt / startedAt are fallbacks.
  const candidates = [
    job?.originShardUpdatedAt,
    job?.lastEventAt,
    job?.lastSeenAt,
    job?.startedAt,
  ];
  let best = NaN;
  for (const c of candidates) {
    let t = NaN;
    if (typeof c === 'number' && Number.isFinite(c)) t = c;
    else if (typeof c === 'string' && c !== '') {
      const parsed = Date.parse(c);
      if (Number.isFinite(parsed)) t = parsed;
    }
    if (Number.isFinite(t) && (!Number.isFinite(best) || t > best)) best = t;
  }
  return best;
}

/**
 * Seconds a job was actually reachable: ended jobs stop at endedAt, orphaned
 * jobs stop at their last-seen time, and time spent disconnected is removed
 * via pausedMs so a reconnect resumes where the clock stopped.
 */
export function activeElapsedSeconds(job: any, now: number = Date.now()): number | null {
  const start = Date.parse(job?.startedAt ?? '');
  if (!Number.isFinite(start)) return null;
  const paused = Number.isFinite(job?.pausedMs) ? Math.max(0, job.pausedMs) : 0;
  const status = job?.status;
  const active = status === 'running' || status === 'needs_input';
  let end: number;
  if (job?.endedAt) end = Date.parse(job.endedAt);
  else if (status === 'orphaned') end = orphanFreezeAt(job);
  else if (active) end = now;
  else end = NaN; // terminal without endedAt: never keep counting forever
  if (!Number.isFinite(end)) return null;
  return Math.max(0, Math.round((end - start - paused) / 1000));
}

/** "7m42s" / "2h05m" / "45s"; hours for long runs so it never reads "41816m33s". */
export function formatElapsed(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}

/** One-call renderer for the progress cell. */
export function elapsedOf(job: any, now: number = Date.now()): string {
  return formatElapsed(activeElapsedSeconds(job, now));
}

/** Ellipsize a path by trimming the HEAD: the tail (repo name) is the part that matters. */
export function shortPath(p: any): string {
  const s = String(p ?? '');
  if (s.length <= 34) return s;
  return '…' + s.slice(-33);
}

export function isQueued(job: any): boolean {
  return job.status === 'running' && job.queued === true && job.originWriterAlive !== false;
}

export function isExecuting(job: any): boolean {
  return job.status === 'running' && !job.queued && job.originWriterAlive !== false;
}

/** Auto refresh waits for an in-flight snapshot. A manual refresh supersedes
 * it, and a stalled connection must not block the board indefinitely. */
export function createJobPoll(load: (signal: AbortSignal) => Promise<any[]>, onJobs: (jobs: any[]) => void, onError: (error: any) => void) {
  let pending: AbortController | null = null;
  const cancel = () => { pending?.abort(); pending = null; };
  const refresh = async (force = false) => {
    if (pending && !force) return;
    cancel();
    const request = pending = new AbortController();
    const timeout = setTimeout(() => request.abort(), 30_000);
    try {
      const jobs = await load(request.signal);
      if (request === pending) onJobs(jobs);
    } catch (error) {
      if (request === pending) onError(error);
    } finally {
      clearTimeout(timeout);
      if (request === pending) pending = null;
    }
  };
  return { refresh, cancel };
}

/** A short job can start and finish between polls. Ignore older jobs first seen
 * after a reconnect, but still report transitions of jobs active at mount. */
export function jobNoticeChanges(previous: Map<string, string> | null, jobs: any[], mountedAt: number) {
  const statuses = new Map(previous);
  const changed = [];
  const continued = new Set<string>();
  for (const job of jobs) {
    const prior = previous?.get(job.id);
    statuses.set(job.id, job.status);
    if (!previous || prior === job.status) continue;
    if (prior === 'needs_input' && job.status === 'continued') continued.add(job.id);
    if (!prior && !(Date.parse(job.startedAt) >= mountedAt)) continue;
    if (['done', 'failed', 'needs_input'].includes(job.status)) changed.push(job);
  }
  return { statuses, changed, continued };
}

/** Multi-line rendering of an origin chain for tooltips (mirrors origin-guard formatChain). */
export function chainText(chain: any): string {
  if (!Array.isArray(chain)) return '';
  return chain
    .map((h: any, i: number) => `  ${i + 1}. ${h?.source ?? '?'} → ${h?.backend ?? '?'} @ ${h?.cwd ?? '?'}`)
    .join('\n');
}

/** Ordering rank: running → orphaned → everything else (finished). */
function rankOf(j: any): number {
  return j?.status === 'running' || j?.status === 'needs_input' ? 0 : j?.status === 'orphaned' ? 1 : 2;
}

/** Check history once when a row would become orphaned. Reuse the board's
 * bounded cache for recovered summaries, never the full answer or event log. */
export async function boardSnapshot(live: any[], ghosts: Record<string, GhostEntry>, lookup: (id: string) => Promise<any>) {
  const rows = new Map(live.map(job => [job.id, job]));
  const missing: string[] = [];
  for (const [id, g] of Object.entries(ghosts)) {
    if (g.settled || !g.job || rows.has(id)) continue;
    if (g.job.from_history) rows.set(id, g.job);
    else if (g.misses === ORPHAN_MISSES - 1 && g.job.originWriterAlive !== false) missing.push(id);
  }
  for (const job of live) {
    if (job.originWriterAlive !== false || rankOf(job) !== 0) continue;
    const previous = ghosts[job.id]?.job;
    if (previous?.from_history) rows.set(job.id, previous);
    else if (previous?.originWriterAlive !== false) missing.push(job.id);
  }
  await Promise.all(missing.map(async id => {
    const saved = await lookup(id).catch(() => null);
    if (!saved?.from_history) return;
    const { result, message_log, events, ...summary } = saved;
    rows.set(id, summary);
  }));
  const continued = new Map<string, string>();
  for (const job of rows.values()) {
    if (job.status === 'done' && job.continued_from) continued.set(job.continued_from, job.id);
  }
  return [...rows.values()].map(job => {
    const successor = job.continued_by ?? continued.get(job.id);
    return job.status === 'needs_input' && successor ? { ...job, status: 'continued', continued_by: successor } : job;
  });
}

/**
 * Fold a fresh OK /jobs snapshot into the ghost registry. Running jobs are
 * (re-)registered with a fresh snapshot; a previously-running job missing
 * from ORPHAN_MISSES consecutive OK snapshots becomes an orphaned ghost —
 * rendered on the board instead of silently disappearing (WPC10 incident:
 * a hub restart killed a running job and erased every trace of it).
 * A non-OK fetch must never reach this function.
 */
export function reconcileGhosts(live: any[], ghosts: Record<string, GhostEntry>, now: number): Record<string, GhostEntry> {
  const next: Record<string, GhostEntry> = {};
  const terminal = new Set<string>();
  for (const j of live ?? []) {
    if (!j || !j.id) continue;
    const prev = ghosts?.[j.id];
    if (j.from_history) {
      next[j.id] = { job: j, lastSeenAt: prev?.lastSeenAt ?? now, misses: 0 };
      continue;
    }
    // needs_input is active: its runtime may still be disposing, and losing
    // the row on a hub restart is exactly the WPC10 failure this registry
    // exists to prevent.
    if (j.status === 'running' || j.status === 'needs_input') {
      let pausedMs = Number.isFinite(prev?.pausedMs) ? prev.pausedMs : 0;
      // Reconnected after being orphaned: the time it was unreachable must not
      // count toward the elapsed clock, so bank the gap and resume from there.
      if (prev && prev.job?.status === 'orphaned') {
        const frozenAt = orphanFreezeAt(prev.job);
        if (Number.isFinite(frozenAt) && now > frozenAt) pausedMs += now - frozenAt;
      }
      next[j.id] = { job: j, lastSeenAt: now, misses: 0, ...(pausedMs > 0 ? { pausedMs } : {}) };
    } else {
      // Settled in the feed. Bank the final disconnected gap (if it was
      // orphaned) and keep a tiny carrier so the terminal row's elapsed clock
      // still excludes the time it was unreachable; the carrier is dropped
      // once the job leaves the feed.
      let pausedMs = Number.isFinite(prev?.pausedMs) ? prev.pausedMs : 0;
      if (prev && prev.job?.status === 'orphaned') {
        const frozenAt = orphanFreezeAt(prev.job);
        const ended = Date.parse(j.endedAt ?? '');
        const resumeAt = Number.isFinite(ended) ? ended : now;
        if (Number.isFinite(frozenAt) && resumeAt > frozenAt) pausedMs += resumeAt - frozenAt;
      }
      terminal.add(j.id);
      if (pausedMs > 0) {
        next[j.id] = {
          job: { id: j.id, status: j.status, startedAt: j.startedAt ?? null, endedAt: j.endedAt ?? null },
          lastSeenAt: now, misses: 0, pausedMs, settled: true,
        };
      }
    }
  }
  for (const [id, g] of Object.entries(ghosts ?? {})) {
    if (!g || !g.job) continue;
    if (g.settled) continue; // carrier for a settled job; dropped once it leaves the feed
    if (next[id] || terminal.has(id)) continue; // still alive, or finished normally
    const lastSeenAt = Number.isFinite(g.lastSeenAt) ? g.lastSeenAt : now;
    const misses = (Number.isFinite(g.misses) ? g.misses : 0) + 1;
    const writerGone = g.job.originWriterAlive === false;
    // A writer-gone job freezes at the dead writer's last shard write, not at
    // the poll where it finally disappeared from the feed (which can be much
    // later, e.g. after the stale shard is dropped).
    const frozenAt = writerGone ? orphanFreezeAt(g.job) : NaN;
    const orphanLastSeen = Number.isFinite(frozenAt) ? Math.min(lastSeenAt, frozenAt) : lastSeenAt;
    const job = misses >= ORPHAN_MISSES
      ? {
          ...g.job,
          status: 'orphaned',
          orphan: {
            kind: writerGone ? 'writer-gone' : 'vanished',
            origin: g.job.origin ?? null,
            lastSeenAt: orphanLastSeen,
          },
        }
      : g.job; // first miss: keep showing it as running (torn shard-read protection)
    next[id] = { job, lastSeenAt, misses, ...(Number.isFinite(g.pausedMs) && g.pausedMs > 0 ? { pausedMs: g.pausedMs } : {}) };
  }
  const ids = Object.keys(next).sort((a, b) => next[b].lastSeenAt - next[a].lastSeenAt);
  const liveIds = new Set((live ?? []).filter((j) => j?.id && !j.from_history && rankOf(j) === 0).map((j) => j.id));
  const ghostIds = ids.filter((id) => !liveIds.has(id) && !next[id]?.settled);
  for (const id of ghostIds.slice(GHOST_CAP)) delete next[id];
  return next;
}

/**
 * The rows the board renders: the live snapshot plus any ghost rows (jobs the
 * feed no longer lists), with running jobs whose writer process is gone
 * re-labeled as orphaned — sorted running-first (running → orphaned →
 * finished, newest startedAt first within each group).
 */
export function displayJobs(live: any[], ghosts: Record<string, GhostEntry>): any[] {
  const rows: any[] = [];
  for (const j of live ?? []) {
    const g = j?.id ? ghosts?.[j.id] : undefined;
    const pausedMs = Number.isFinite(g?.pausedMs) ? g.pausedMs : 0;
    rows.push(pausedMs > 0 ? { ...j, pausedMs } : j);
  }
  const seen = new Set(rows.map((j) => j?.id));
  for (const [id, g] of Object.entries(ghosts ?? {})) {
    if (seen.has(id) || !g?.job || g.settled) continue;
    const pausedMs = Number.isFinite(g.pausedMs) ? g.pausedMs : 0;
    rows.push(pausedMs > 0 ? { ...g.job, pausedMs } : g.job);
  }
  return rows
    .map((j) => {
      if ((j?.status === 'running' || j?.status === 'needs_input') && j.originWriterAlive === false) {
        // Freeze the elapsed clock at the last shard write / event instead of
        // counting forever: the writer process is gone.
        const frozen = orphanFreezeAt(j);
        return { ...j, status: 'orphaned', orphan: { kind: 'writer-gone', origin: j.origin ?? null, lastSeenAt: Number.isFinite(frozen) ? frozen : null } };
      }
      return j;
    })
    .sort((a, b) => {
      const d = rankOf(a) - rankOf(b);
      if (d !== 0) return d;
      return +new Date(b?.startedAt ?? 0) - +new Date(a?.startedAt ?? 0);
    });
}

/** Older writers omit holds_lock. Their running and disposal states are the best available signal. */
function holdsWorkspace(job: any) {
  if (job.queued || job.originWriterAlive === false || job.status === 'orphaned') return false;
  return job.holds_lock ?? (isExecuting(job) || job.disposing === true || job.workspaceHeld === true);
}

export function heldWorkspaces(rows: any[]): Array<{ cwd: string; jobs: any[] }> {
  const byCwd = new Map<string, any[]>();
  for (const j of rows ?? []) {
    if (!j?.cwd || !holdsWorkspace(j)) continue;
    const list = byCwd.get(j.cwd) ?? [];
    list.push(j);
    byCwd.set(j.cwd, list);
  }
  return [...byCwd.entries()]
    .map(([cwd, jobs]) => ({
      cwd,
      jobs: jobs.sort((a, b) => +new Date(b.startedAt ?? 0) - +new Date(a.startedAt ?? 0)),
    }))
    .sort((a, b) => a.cwd.localeCompare(b.cwd));
}

/** Dot color + label + tooltip for a job's status cell. */
export function statusInfoOf(job: any, copy: any): { color: string; label: string; title: string } {
  const st = job?.status;
  if (st === 'orphaned') {
    if (job.orphan?.kind === 'writer-gone') {
      return {
        color: '#f0883e',
        label: copy.statusOrphaned,
        title: copy.orphanWriterGone(job.orphan?.origin ?? job.origin ?? '?'),
      };
    }
    return {
      color: '#f0883e',
      label: copy.statusOrphaned,
      title: copy.orphanVanished(timeAgo(job.orphan?.lastSeenAt) || '…'),
    };
  }
  if (st === 'running') {
    if (job.queued) return { color: '#a077d7', label: copy.statusQueued(job.queue_position), title: copy.queueWait(job.waiting_for) };
    // Hub jobs carry staleSeconds; a session that emits no event for two
    // minutes is worth flagging even before the watchdog fails it.
    if ((job.staleSeconds ?? 0) >= 120) {
      return { color: '#d29922', label: copy.statusStalled, title: copy.quietTip(job.currentTool ?? '') };
    }
    if (job.liveness === 'stalled') {
      const last = job.activityLastEventAt ? timeAgo(job.activityLastEventAt) : '';
      return { color: '#d29922', label: copy.statusStalled, title: copy.stalledTip(last) };
    }
    if (job.originShardUpdatedAt) {
      const shardAt = +new Date(job.originShardUpdatedAt);
      const mins = Number.isFinite(shardAt) ? Math.floor((Date.now() - shardAt) / 60_000) : 0;
      if (mins >= SHARD_STALE_HINT_MIN) {
        return {
          color: mins >= SHARD_STALE_WARN_MIN ? '#d29922' : '#4a9eff',
          label: copy.statusRunning,
          title: copy.shardStale(mins),
        };
      }
    }
    return { color: '#4a9eff', label: copy.statusRunning, title: copy.statusTitle(st) };
  }
  if (st === 'done') return { color: '#3fb950', label: copy.statusDone, title: copy.statusTitle(st) };
  if (st === 'failed' && job.stopReason === 'timeout') return { color: '#e5484d', label: copy.statusTimeout, title: job.error || copy.statusTimeout };
  if (st === 'needs_input') return { color: '#d29922', label: copy.statusNeedsInput, title: copy.statusNeedsInput };
  if (st === 'continued') return { color: '#8b949e', label: copy.statusContinued, title: job.continued_by };
  if (st === 'cancelled') return { color: '#f85149', label: copy.statusCancelled, title: copy.statusTitle(st) };
  return { color: '#f85149', label: copy.statusFailed, title: copy.statusTitle(st ?? '?') };
}

// ---------------------------------------------------------------------------
// WPC13: workspace grouping, group-header lock badges, finished counts.

/**
 * Stable localStorage key for a workspace path (FNV-1a 32-bit → hex): the
 * panel keys per-workspace collapse state by this, so paths never leak into
 * storage keys and survive path reordering.
 */
export function workspaceKey(cwd: string | null | undefined): string {
  let h = 0x811c9dc5;
  const s = cwd == null || cwd === '' ? '\u0000' : String(cwd);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'w' + h.toString(16).padStart(8, '0');
}

/**
 * Directory basename for the group header ("/a/b/c/" → "c", "/" → "/",
 * "D:\\repo\\sub" → "sub", null → ''). Both separators are understood because
 * worker cwds may be Windows paths even when the panel runs elsewhere.
 */
export function basenameOf(cwd: string | null | undefined): string {
  if (cwd == null || cwd === '') return '';
  const s = String(cwd);
  if (/^[\\/]+$/.test(s)) return s.includes('\\') ? '\\' : '/';
  // A bare drive root ("D:\" / "C:/") has no component to return.
  if (/^[A-Za-z]:[\\/]+$/.test(s)) return s.slice(0, 2) + (s.includes('\\') ? '\\' : '/');
  const trimmed = s.replace(/[\\/]+$/, '');
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return i < 0 ? trimmed : trimmed.slice(i + 1);
}

/**
 * Abbreviated full path for the group header: $HOME collapses to ~, and a
 * still-too-long result is middle-ellipsized with both head and tail kept.
 * `home` is optional — browsers cannot read $HOME, so the panel calls this
 * without it and gets the middle-ellipsis behavior alone.
 */
export function abbrevPath(p: any, home?: string | null): string {
  let s = String(p ?? '');
  if (home) {
    // Compare normalized separators, then rebuild the suffix with the
    // separator the cwd uses: Windows paths can be "C:\Users\me/repo".
    const h = String(home).replace(/[\\/]+$/, '');
    const norm = (x: string) => x.replace(/\\/g, '/').replace(/\/+/g, '/');
    if (norm(s) === norm(h)) return '~';
    if (norm(s).startsWith(norm(h) + '/')) {
      const sep = s.charAt(h.length) === '\\' ? '\\' : '/';
      const suffix = s.slice(h.length).replace(/^[\\/]+/, '')
        .replace(sep === '\\' ? /\//g : /\\/g, sep);
      return '~' + sep + suffix;
    }
  }
  if (s.length <= 44) return s;
  return s.slice(0, 16) + '…' + s.slice(-26);
}

/**
 * WPC13 workspace grouping: every job row under its cwd; rows without a cwd
 * collect in the trailing null-cwd group. Groups are sorted by path, and
 * within a group running rows come first (running → orphaned → finished,
 * newest startedAt first) — the finished ones feed the "已结束 (n)" fold.
 * Non-job feed entries (kind: "cwd-lock" status rows) are skipped.
 */
export function groupJobs(rows: any[]): Array<{ cwd: string | null; jobs: any[] }> {
  const byCwd = new Map<string, any[]>();
  const none: any[] = [];
  for (const j of rows ?? []) {
    if (!j || j.kind === 'cwd-lock') continue;
    const cwd = j.cwd ? String(j.cwd) : null;
    const list = cwd === null ? none : (byCwd.get(cwd) ?? []);
    if (cwd !== null) byCwd.set(cwd, list);
    list.push(j);
  }
  const sortJobs = (jobs: any[]) => jobs.sort((a, b) => {
    const d = rankOf(a) - rankOf(b);
    if (d !== 0) return d;
    if (isQueued(a) || isQueued(b)) return (a.queue_position ?? 0) - (b.queue_position ?? 0);
    return +new Date(b.startedAt ?? 0) - +new Date(a.startedAt ?? 0);
  });
  const groups = [...byCwd.entries()]
    .map(([cwd, jobs]) => ({ cwd, jobs: sortJobs(jobs) }))
    .sort((a, b) => a.cwd.localeCompare(b.cwd));
  if (none.length > 0) groups.push({ cwd: null, jobs: sortJobs(none) });
  return groups;
}

/** Settled rows (done / failed / cancelled / …) in a group — the per-group "已结束 (n)" fold. */
export function finishedCountOf(jobs: any[]): number {
  return (jobs ?? []).filter((j) => j && rankOf(j) === 2).length;
}

/**
 * WPC13 lock view: which cwd is held by whom, feeding the group-header badge.
 * Primary source: kind:"cwd-lock" status entries (holder = jobId / backend /
 * mode / startedAt, as dsh_worker_status lists them), or a job's holds_lock
 * field in the panel's /jobs feed.
 */
export function workspaceLocks(rows: any[]): Array<{ cwd: string; holder: any }> {
  const locks: Array<{ cwd: string; holder: any }> = [];
  const seen = new Set<string>();
  for (const j of rows ?? []) {
    if (!j || !j.cwd) continue;
    if (j.kind === 'cwd-lock') {
      if (!j.holder) continue;
      const key = `lock:${j.cwd}:${j.holder.jobId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      locks.push({ cwd: String(j.cwd), holder: j.holder });
      continue;
    }
    if (holdsWorkspace(j)) {
      const key = `job:${j.cwd}:${j.id ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      locks.push({
        cwd: String(j.cwd),
        holder: { jobId: j.id, backend: j.backend ?? j.mode, mode: j.mode, startedAt: j.startedAt, cwd: String(j.cwd), ...(Number.isFinite(j.pausedMs) && j.pausedMs > 0 ? { pausedMs: j.pausedMs } : {}) },
      });
    }
  }
  return locks;
}

/** "7m42s"-style running age since startedAt (epoch ms or ISO), computed against `now`. */
export function lockAge(startedAt: any, now?: number, pausedMs = 0): string {
  if (startedAt === undefined || startedAt === null || startedAt === '') return '';
  const at = +new Date(startedAt);
  if (!Number.isFinite(at)) return '';
  const paused = Number.isFinite(pausedMs) ? Math.max(0, pausedMs) : 0;
  const s = Math.max(0, Math.round(((now ?? Date.now()) - at - paused) / 1000));
  return formatElapsed(s);
}

/**
 * Compact lock badge for a workspace group header: "🔒 backend · 7m42s" with
 * the old held-workspaces explanation moved into the title. Returns null when
 * the workspace is free (or has no path). The age is derived from the
 * holder's startedAt, so it ticks on every panel refresh.
 */
export function lockBadgeOf(
  locks: Array<{ cwd: string; holder: any }>,
  cwd: string | null,
  copy: any,
  now?: number,
): { text: string; title: string } | null {
  if (cwd === null) return null;
  const lock = (locks ?? []).find((l) => l.cwd === cwd);
  if (!lock) return null;
  const { holder } = lock;
  return {
    text: `🔒 ${holder?.backend ?? '?'} · ${lockAge(holder?.startedAt, now, holder?.pausedMs ?? 0)}`,
    title: copy?.lockBadgeTip?.(holder) ?? '',
  };
}
// ---------------------------------------------------------------------------
// WPC14: ghost-process liveness probing and the verified-kill badge/button.

/** Min gap between two proc-alive probe attempts for the same ghost. */
export const PROC_PROBE_INTERVAL_MS = 10_000;

/**
 * The pid/pgid pair recorded on a job snapshot, or null when absent or
 * invalid. pid must be a positive integer; a present pgid must be one too.
 * Hub jobs never carry a pid, so their tombstones derive nothing here.
 */
export function ghostPidOf(job: any): { pid: number; pgid: number | null } | null {
  if (!job || typeof job !== 'object') return null;
  const pid = job.pid;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const pgid = job.pgid;
  if (pgid === undefined || pgid === null) return { pid, pgid: null };
  if (!Number.isInteger(pgid) || pgid <= 0) return null;
  return { pid, pgid };
}

/**
 * Badge/button derivation for an orphaned ghost row: only an affirmative
 * proc-alive probe shows the "process still alive" badge and the kill
 * button. No pid, no probe yet, a failed probe (alive: null = probe error /
 * hub unreachable / stale hub) or a dead-process probe all hide it, so the
 * row stays a plain tombstone. A probe failure must never look like a dead
 * process, and a dead process never gets a kill button.
 */
export function procBadgeOf(
  job: any,
  probe: { alive: boolean | null } | null | undefined,
): { pid: number; pgid: number | null } | null {
  if (!job || job.status !== 'orphaned') return null;
  const p = ghostPidOf(job);
  if (!p) return null;
  if (!probe || typeof probe.alive !== 'boolean' || !probe.alive) return null;
  return p;
}

/**
 * Which orphaned ghosts are due for a fresh proc-alive probe: pid-carrying
 * tombstones whose last probe attempt (probedAt, keyed by job id) is older
 * than PROC_PROBE_INTERVAL_MS. Keeps the per-refresh probe storm down to at
 * most one request per ghost per interval, batched by the caller.
 */
export function dueProcProbes(
  ghosts: Record<string, GhostEntry>,
  probedAt: Record<string, number>,
  now: number,
): Array<{ id: string; pid: number; pgid: number | null }> {
  const out: Array<{ id: string; pid: number; pgid: number | null }> = [];
  for (const [id, g] of Object.entries(ghosts ?? {})) {
    if (!g?.job || (g.job.status !== 'orphaned' && g.job.originWriterAlive !== false)) continue;
    const p = ghostPidOf(g.job);
    if (!p) continue;
    const at = probedAt?.[id];
    if (Number.isFinite(at) && now - at < PROC_PROBE_INTERVAL_MS) continue;
    out.push({ id, ...p });
  }
  return out;
}

// ---------------------------------------------------------------------------
// P0/P1/P2 metadata: compact renderers for the job row / expanded panel.

/** "1.2k/3.4k tok · 12 calls · 4 steps" cap summary, or empty when unset. */
export function budgetSummary(budget: any): string {
  if (!budget || typeof budget !== "object") return "";
  const parts: string[] = [];
  if (Number.isFinite(Number(budget.tokens)) && Number(budget.tokens) > 0) parts.push(`${Number(budget.tokens)} tok`);
  if (Number.isFinite(Number(budget.tool_calls)) && Number(budget.tool_calls) > 0) parts.push(`${Number(budget.tool_calls)} calls`);
  if (Number.isFinite(Number(budget.max_steps)) && Number(budget.max_steps) > 0) parts.push(`${Number(budget.max_steps)} steps`);
  return parts.join(" · ");
}

/** Short labels next to a job title. */
export function jobMetaChips(job: any, locale = 'en'): string[] {
  const chips: string[] = [];
  const zh = locale === 'zh';
  if (job?.role === 'reviewer') chips.push(zh ? '只读复查' : 'reviewer');
  if (job?.worktree?.branch) chips.push((zh ? '工作树 ' : 'wt:') + job.worktree.branch);
  const count = changedFileCount(job);
  if (count) chips.push(zh ? `${count} 个文件` : `${count} ${count === 1 ? 'file' : 'files'}`);
  return chips;
}

/** Count of changed files from a workspaceChanges summary (0 when absent). */
export function changedFileCount(job: any): number {
  const files = job?.changed_files?.files;
  return Array.isArray(files) ? files.length : 0;
}

/** Delivery-ledger summary: delivered / pending / refused counts. */
export function messageLedgerSummary(job: any): string {
  const m = job?.messages;
  if (!m || typeof m !== "object") return "";
  const d = Number(m.delivered) || 0;
  const p = Number(m.pending) || 0;
  const r = Number(m.refused) || 0;
  if (d + p + r === 0) return "";
  return `${d} delivered · ${p} pending · ${r} refused`;
}
