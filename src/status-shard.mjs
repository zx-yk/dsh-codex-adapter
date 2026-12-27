// Sharded worker-status publishing: every writer (hub process, per-session
// standalone MCP server) owns one file under ~/.config/dsh-adapter/status.d/
// and readers merge all fresh shards. Kills the last-writer-wins race that a
// single shared status.json had with multiple concurrent writers.

import { writeFileSync, mkdirSync, rmSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');
const SHARD_DIR = join(CONFIG_DIR, 'status.d');
export const SHARD_FRESH_MS = 30 * 60 * 1000;
export const SHARD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Rows that still need work, an answer or a workspace handoff. */
export function activeJob(job) {
  return job.status === 'running' || (job.status === 'needs_input' && !job.continued_by) || job.queued === true
    || job.disposing === true || job.workspaceHeld === true;
}

/** A shard is fresh only when its timestamp parses and is inside the window. */
export function shardFresh(updatedAt, now = Date.now()) {
  const t = Date.parse(updatedAt);
  // A backward clock jump must not make a shard fresh forever.
  return Number.isFinite(t) && t <= now + 60_000 && now - t <= SHARD_FRESH_MS;
}

export function createShardWriter(kind) {
  const writer = `${kind}-${process.pid}`;
  const file = join(SHARD_DIR, `${writer}.json`);
  const cleanup = () => { try { rmSync(file, { force: true }); } catch {} };
  process.once('exit', cleanup);
  process.once('SIGINT', () => { cleanup(); process.exit(130); });
  process.once('SIGTERM', () => { cleanup(); process.exit(143); });
  return {
    writer,
    publish(jobs) {
      try {
        mkdirSync(SHARD_DIR, { recursive: true });
        // Write-then-rename, never write-in-place: every reader does a plain
        // readFileSync + JSON.parse, so an in-place write let them observe a
        // truncated document. Measured before this fix: 200/200 concurrent
        // reads of a shard being published saw torn JSON, which the reader
        // swallows in its catch — the job silently vanished from the board.
        const body = JSON.stringify({ updatedAt: new Date().toISOString(), writer, jobs });
        const temp = `${file}.tmp-${process.pid}`;
        try {
          writeFileSync(temp, body);
          renameSync(temp, file);
        } catch (err) {
          try { rmSync(temp, { force: true }); } catch {}
          throw err;
        }
      } catch {}
    },
    dispose: cleanup,
  };
}

/**
 * Whether the process that wrote a shard still exists. Writers are named
 * "<kind>-<pid>"; process.kill(pid, 0) answers existence without signalling
 * (ESRCH = gone, EPERM = exists but owned elsewhere). Returns null when the
 * writer is not a parseable "<kind>-<pid>" (e.g. the legacy status.json).
 */
export function writerProcessAlive(writer) {
  if (typeof writer !== 'string') return null;
  const m = /-(\d+)$/.exec(writer);
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; }
  catch (err) {
    if (err?.code === 'ESRCH') return false;
    if (err?.code === 'EPERM') return true;
    return null;
  }
}

/** Merge fresh shards (plus the legacy status.json during transition). */
export function readMergedStatus({ excludeWriter } = {}) {
  const jobs = [];
  const now = Date.now();
  const consume = (raw, file) => {
    try {
      const shard = JSON.parse(raw);
      if (shard.writer === excludeWriter) return;
      const updated = Date.parse(shard.updatedAt);
      // A pid can be recycled by an unrelated process, so writer-alive alone
      // must not keep a malformed/ancient shard on the board forever.
      if (!Number.isFinite(updated) || updated > now + 60_000 || now - updated > SHARD_MAX_AGE_MS) {
        if (file) { try { rmSync(file, { force: true }); } catch {} }
        return;
      }
      const fresh = shardFresh(shard.updatedAt, now);
      const writerAlive = writerProcessAlive(shard.writer);
      if (!fresh) {
        // A writer killed hard (SIGKILL, crash) never ran its exit cleanup, so
        // its shard file lingers and every reader re-reads it forever. Drop it
        // only when the writer is provably gone (or the shard is ancient).
        if (file && writerAlive === false) {
          try { rmSync(file, { force: true }); } catch {}
        }
        // A live writer can legitimately sit in one long tool call with no
        // event for >30 min; keep its running jobs, flagged as stale rather
        // than making them disappear from the board.
        if (writerAlive !== true) return;
      }
      // WPC10: expose the owning writer's liveness and last-write time so the
      // panel can flag running jobs whose instance died (orphans) instead of
      // showing them as running forever or dropping them silently.
      for (const job of shard.jobs ?? []) {
        jobs.push({
          ...job,
          origin: shard.writer ?? 'legacy',
          originWriterAlive: writerAlive,
          originStale: !fresh,
          originShardUpdatedAt: typeof shard.updatedAt === 'string' ? shard.updatedAt : null,
        });
      }
    } catch {}
  };
  try {
    for (const f of readdirSync(SHARD_DIR)) {
      if (f.endsWith('.json')) {
        const p = join(SHARD_DIR, f);
        try { consume(readFileSync(p, 'utf8'), p); } catch {}
      }
    }
  } catch {}
  try { consume(readFileSync(join(CONFIG_DIR, 'status.json'), 'utf8')); } catch {}
  return jobs;
}
