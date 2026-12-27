// Workspace group headers must understand Windows separators: a hub running on
// Windows reports cwds like D:\repo\sub, and basenameOf() used to return the
// whole path there, so every group header showed the full path instead of the
// repo name. Node's built-in type stripping lets this import the TypeScript
// source directly; older runtimes skip instead of failing.

import test from 'node:test';
import assert from 'node:assert/strict';

const canLoadTs = typeof process.features?.typescript === 'string';
const loadOpts = canLoadTs ? {} : { skip: 'this Node cannot import TypeScript sources' };

let mod;
async function view() {
  mod ??= await import('../src/client/jobs-view.ts');
  return mod;
}

test('queued jobs follow the holder in queue order and never look stalled or claim the folder', loadOpts, async () => {
  const { isExecuting, isQueued, groupJobs, statusInfoOf, workspaceLocks, heldWorkspaces } = await view();
  const holder = { id: 'h', cwd: '/a', status: 'running' };
  const first = { ...holder, id: 'q1', queued: true, queue_position: 1, waiting_for: 'h', staleSeconds: 500 };
  const second = { ...first, id: 'q2', queue_position: 2 };
  const jobs = [second, first, holder];
  assert.deepEqual(jobs.filter(isExecuting), [holder]);
  assert.deepEqual(jobs.filter(isQueued), [second, first]);
  assert.deepEqual(groupJobs(jobs)[0].jobs, [holder, first, second]);
  assert.deepEqual(heldWorkspaces(jobs)[0].jobs, [holder]);
  assert.deepEqual(workspaceLocks(jobs).map((lock) => lock.holder.jobId), ['h']);
  const status = statusInfoOf(first, { statusQueued: (n) => 'queued ' + n, queueWait: (id) => 'waiting ' + id });
  assert.equal(status.label, 'queued 1');
  assert.equal(status.title, 'waiting h');
  assert.equal(statusInfoOf({ status: 'failed', stopReason: 'timeout' }, { statusTimeout: 'timeout' }).label, 'timeout');
});

test('3.5s job snapshots survive 3s refresh ticks and notify once', loadOpts, async (t) => {
  const { createJobPoll, jobNoticeChanges } = await view();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updates = [], notices = [], errors = [];
  let previous = null, requests = 0;
  const poll = createJobPoll(() => {
    const status = ++requests === 1 ? 'running' : 'done';
    return new Promise(resolve => setTimeout(() => resolve([{ id: 'one', status }]), 3500));
  }, jobs => {
    const diff = jobNoticeChanges(previous, jobs, 0);
    previous = diff.statuses;
    updates.push(jobs[0].status);
    notices.push(...diff.changed.map(job => job.status));
  }, error => errors.push(error));
  for (let i = 0; i < 3; i++) {
    const response = poll.refresh();
    t.mock.timers.tick(3000);
    await poll.refresh();
    t.mock.timers.tick(500);
    await response;
    t.mock.timers.tick(2500);
  }
  assert.equal(requests, 3);
  assert.deepEqual(updates, ['running', 'done', 'done']);
  assert.deepEqual(notices, ['done']);
  assert.deepEqual(errors, []);
});

test('manual refresh supersedes late replies, cancellation ignores late errors, and a timeout releases the next poll', loadOpts, async (t) => {
  const { createJobPoll } = await view();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [], updates = [], errors = [];
  const poll = createJobPoll(signal => new Promise((resolve, reject) => {
    requests.push({ signal, resolve, reject });
  }), jobs => updates.push(jobs), error => errors.push(error.name));
  const slow = poll.refresh();
  const fresh = poll.refresh(true);
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve(['done']);
  await fresh;
  requests[0].resolve(['running']);
  await slow;
  const stopped = poll.refresh();
  poll.cancel();
  requests[2].reject(new Error('no longer relevant'));
  await stopped;
  const hung = poll.refresh();
  const { signal, reject } = requests[3];
  signal.addEventListener('abort', () => reject(signal.reason));
  t.mock.timers.tick(30000);
  await hung;
  const recovered = poll.refresh();
  requests[4].resolve(['recovered']);
  await recovered;
  assert.deepEqual(updates, [['done'], ['recovered']]);
  assert.deepEqual(errors, ['AbortError']);
});

test('alerts suppress old snapshots but include short jobs and new status transitions exactly once', loadOpts, async () => {
  const { jobNoticeChanges } = await view();
  const old = { id: 'old', status: 'done', startedAt: new Date(0).toISOString() };
  const live = { ...old, id: 'live', status: 'running' };
  const initial = jobNoticeChanges(null, [old, live], 1000);
  assert.deepEqual(initial.changed, []);
  const waiting = { ...live, status: 'needs_input' };
  const short = { id: 'short', status: 'done', startedAt: new Date(2000).toISOString() };
  const tick = jobNoticeChanges(initial.statuses, [waiting, short, { ...old, id: 'backfill' }], 1000);
  assert.deepEqual(tick.changed, [waiting, short]);
  const missed = jobNoticeChanges(tick.statuses, [], 1000);
  assert.deepEqual(jobNoticeChanges(missed.statuses, [old, waiting, short], 1000).changed, []);
  const failure = { ...waiting, status: 'failed', stopReason: 'timeout' };
  assert.deepEqual(jobNoticeChanges(tick.statuses, [failure, short], 1000).changed, [failure]);
});

test('POSIX and Windows paths both yield their last component', loadOpts, async () => {
  const { basenameOf } = await view();
  assert.equal(basenameOf('/a/b/c/'), 'c');
  assert.equal(basenameOf('/'), '/');
  assert.equal(basenameOf('D:\\repo\\sub'), 'sub');
  assert.equal(basenameOf('C:/repo/sub/'), 'sub');
  assert.equal(basenameOf('\\\\server\\share\\proj'), 'proj');
  assert.equal(basenameOf('D:\\'), 'D:\\');
  assert.equal(basenameOf('D:'), 'D:');
  assert.equal(basenameOf(null), '');
  assert.equal(basenameOf(''), '');
});

test('abbrevPath collapses a Windows home with the separator the home uses', loadOpts, async () => {
  const { abbrevPath } = await view();
  assert.equal(abbrevPath('C:\\Users\\me\\repo', 'C:\\Users\\me'), '~\\repo');
  assert.equal(abbrevPath('/home/me/repo', '/home/me'), '~/repo');
  assert.equal(abbrevPath('/home/me', '/home/me'), '~');
});

test('abbrevPath accepts mixed separators between home and cwd', loadOpts, async () => {
  const { abbrevPath } = await view();
  assert.equal(abbrevPath('C:/Users/me/repo', 'C:\\Users\\me'), '~/repo');
  assert.equal(abbrevPath('C:\\Users\\me/repo', 'C:/Users/me'), '~/repo');
  assert.equal(abbrevPath('C:/Users/me/repo/', 'C:\\Users\\me\\'), '~/repo/');
});

test('invalid timestamps render empty, never NaN', loadOpts, async () => {
  const { timeAgo, lockAge } = await view();
  assert.equal(timeAgo('not-a-date'), '');
  assert.equal(timeAgo(undefined), '');
  assert.equal(lockAge('not-a-date'), '');
  assert.equal(lockAge(undefined), '');
});

test('needs_input is tracked as active instead of being treated as a terminal ghost', loadOpts, async () => {
  const { reconcileGhosts, displayJobs } = await view();
  const now = 1000;
  let ghosts = reconcileGhosts([{ id: 'a', status: 'running', startedAt: new Date(now).toISOString() }], {}, now);
  ghosts = reconcileGhosts([{ id: 'a', status: 'needs_input', startedAt: new Date(now).toISOString() }], ghosts, now + 1);
  assert.equal(ghosts.a.job.status, 'needs_input');
  ghosts = reconcileGhosts([], ghosts, now + 2);
  ghosts = reconcileGhosts([], ghosts, now + 3);
  assert.equal(ghosts.a.job.status, 'orphaned');
  assert.equal(displayJobs([], ghosts)[0].status, 'orphaned');
});

test('the ghost cap never evicts live rows', loadOpts, async () => {
  const { reconcileGhosts } = await view();
  const now = 1000;
  let ghosts = reconcileGhosts([], {
    g1: { job: { id: 'g1', status: 'running' }, lastSeenAt: now, misses: 0 },
  }, now);
  const live = Array.from({ length: 45 }, (_, i) => ({ id: 'live-' + i, status: 'running' }));
  ghosts = reconcileGhosts(live, ghosts, now + 1);
  assert.equal(Object.keys(ghosts).length, 46);
  assert.ok(ghosts.g1);
  assert.ok(ghosts['live-0']);
});

test('a needs_input job holds the workspace lock only while disposing', loadOpts, async () => {
  const { workspaceLocks } = await view();
  const base = { id: 'j', cwd: '/repo', status: 'needs_input' };
  assert.equal(workspaceLocks([{ ...base, disposing: true }]).length, 1);
  assert.equal(workspaceLocks([{ ...base, disposing: false }]).length, 0);
  assert.equal(workspaceLocks([{ id: 'f', cwd: '/repo', status: 'failed', disposing: true }]).length, 1);
});

test('board lock badges follow the actual workspace owner, including a cancelled warm writer', loadOpts, async () => {
  const { workspaceLocks, heldWorkspaces } = await view();
  const reader = { id: 'reader', cwd: '/repo', status: 'running', holds_lock: false };
  const writer = { id: 'writer', cwd: '/repo', status: 'cancelled', holds_lock: true, workspaceHeld: true };
  const rows = [reader, writer, { ...writer, id: 'stale', status: 'orphaned' }, { ...writer, id: 'gone', originWriterAlive: false }];
  assert.deepEqual(workspaceLocks(rows).map(l => l.holder.jobId), ['writer']);
  assert.deepEqual(heldWorkspaces(rows)[0].jobs, [writer]);
  assert.deepEqual(workspaceLocks([{ ...writer, holds_lock: false }]), []);
});

test('only a successful direct continuation retires its question and clears its alert', loadOpts, async () => {
  const { boardSnapshot, jobNoticeChanges, reconcileGhosts, finishedCountOf, statusInfoOf } = await view();
  const question = { id: 'q', status: 'needs_input' }, other = { ...question, id: 'other' };
  const old = [question, other];
  const failed = await boardSnapshot([...old, { id: 'fail', continued_from: 'q', status: 'failed' }], {}, assert.fail);
  assert.equal(failed[0].status, 'needs_input');
  const next = await boardSnapshot([{ ...question, continued_by: 'ok' }, other], {}, assert.fail);
  assert.equal(next[0].status, 'continued');
  assert.equal(statusInfoOf(next[0], { statusContinued: '已续接' }).label, '已续接');
  assert.equal(finishedCountOf(next), 1);
  const notices = jobNoticeChanges(jobNoticeChanges(null, old, 0).statuses, next, 0);
  assert.deepEqual([...notices.continued], ['q']);
  assert.deepEqual(notices.changed, []);
  assert.deepEqual(Object.keys(reconcileGhosts(next, reconcileGhosts(old, {}, 0), 1)), ['other']);
});

test('a disappearing job gets one history lookup before the board decides to show an orphan', loadOpts, async () => {
  const { boardSnapshot, reconcileGhosts, displayJobs } = await view();
  const running = ['done', 'fail', 'missing', 'error'].map(id => ({ id, status: 'running' }));
  const calls = [];
  const lookup = async id => {
    calls.push(id);
    if (id === 'error') throw new Error('unreachable');
    if (id === 'missing') return;
    return { id, status: id === 'done' ? 'done' : 'failed', result: 'full answer', from_history: true };
  };
  let ghosts = reconcileGhosts(running, {}, 0);
  for (let i = 1; i <= 6; i++) {
    const live = await boardSnapshot([], ghosts, lookup);
    ghosts = reconcileGhosts(live, ghosts, i * 3000);
    const rows = displayJobs(live, ghosts);
    assert.equal(rows.length, 4);
    if (i === 1) { assert.deepEqual(calls, []); continue; }
    assert.deepEqual(rows.map(j => j.status).sort(), ['done', 'failed', 'orphaned', 'orphaned']);
    assert.equal(ghosts.done.job.result, undefined);
  }
  assert.deepEqual(calls.sort(), ['done', 'error', 'fail', 'missing']);
  assert.equal((await boardSnapshot([running[0]], ghosts, assert.fail))[0].status, 'running');
});

test('a dead writer yields to history, and a cold continuation can retire a cached question', loadOpts, async () => {
  const { boardSnapshot, reconcileGhosts } = await view();
  const stale = [{ id: 'q', status: 'running', originWriterAlive: false }];
  const snapshot = await boardSnapshot(stale, {}, async id => ({ id, status: 'needs_input', from_history: true }));
  assert.equal(snapshot[0].status, 'needs_input');
  const ghosts = reconcileGhosts(snapshot, {}, 1);
  assert.deepEqual(await boardSnapshot(stale, ghosts, assert.fail), snapshot);
  const next = await boardSnapshot([{ id: 'next', status: 'done', continued_from: 'q' }], ghosts, assert.fail);
  assert.equal(next.find(j => j.id === 'q').status, 'continued');
});

test('elapsed clock freezes while orphaned and resumes after reconnect', loadOpts, async () => {
  const { reconcileGhosts, displayJobs, activeElapsedSeconds, elapsedOf, formatElapsed, orphanFreezeAt } = await view();
  const t0 = 1_700_000_000_000;
  const iso = (ms) => new Date(ms).toISOString();
  const startedAt = iso(t0);
  const running = { id: 'j1', status: 'running', startedAt };
  let ghosts = reconcileGhosts([running], {}, t0 + 10_000);
  assert.equal(activeElapsedSeconds({ ...running, pausedMs: ghosts.j1.pausedMs }, t0 + 10_000), 10);

  // Two misses -> orphaned; clock freezes at last-seen time (t0+10s).
  ghosts = reconcileGhosts([], ghosts, t0 + 13_000);
  ghosts = reconcileGhosts([], ghosts, t0 + 16_000);
  assert.equal(ghosts.j1.job.status, 'orphaned');
  const orphanRow = displayJobs([], ghosts)[0];
  assert.equal(activeElapsedSeconds(orphanRow, t0 + 70_000), 10);
  assert.equal(elapsedOf(orphanRow, t0 + 70_000), '10s');

  // Reconnect at t0+70s: the 60s gap is banked as pausedMs, clock resumes at 10s.
  ghosts = reconcileGhosts([running], ghosts, t0 + 70_000);
  assert.equal(ghosts.j1.pausedMs, 60_000);
  const resumedRow = displayJobs([running], ghosts)[0];
  assert.equal(activeElapsedSeconds(resumedRow, t0 + 70_000), 10);
  assert.equal(activeElapsedSeconds(resumedRow, t0 + 80_000), 20);

  // Repeated polls must not double-bank the gap.
  ghosts = reconcileGhosts([running], ghosts, t0 + 73_000);
  assert.equal(ghosts.j1.pausedMs, 60_000);

  // Terminal transition after reconnect keeps pausedMs: total excludes the gap.
  const done = { id: 'j1', status: 'done', startedAt, endedAt: iso(t0 + 76_000) };
  ghosts = reconcileGhosts([done], ghosts, t0 + 76_000);
  const doneRow = displayJobs([done], ghosts)[0];
  assert.equal(doneRow.pausedMs, 60_000);
  assert.equal(activeElapsedSeconds(doneRow, t0 + 90_000), 16);
  assert.equal(elapsedOf(doneRow, t0 + 90_000), '16s');

  // Writer-gone freeze: last shard write, not the later poll.
  const wg = { id: 'j2', status: 'running', startedAt, originWriterAlive: false, originShardUpdatedAt: iso(t0 + 10_000) };
  let g2 = reconcileGhosts([wg], {}, t0 + 10_000);
  const liveRow = displayJobs([wg], g2)[0];
  assert.equal(liveRow.status, 'orphaned');
  assert.equal(activeElapsedSeconds(liveRow, t0 + 1_810_000), 10);
  // After the stale shard is dropped (30 min later) the freeze time must not jump.
  g2 = reconcileGhosts([], g2, t0 + 1_813_000);
  g2 = reconcileGhosts([], g2, t0 + 1_816_000);
  const ghostRow = displayJobs([], g2)[0];
  assert.equal(ghostRow.orphan.kind, 'writer-gone');
  assert.equal(orphanFreezeAt(ghostRow), t0 + 10_000);
  assert.equal(activeElapsedSeconds(ghostRow, t0 + 1_900_000), 10);
});

test('formatElapsed never renders unbounded minutes', loadOpts, async () => {
  const { formatElapsed } = await view();
  assert.equal(formatElapsed(0), '0s');
  assert.equal(formatElapsed(59), '59s');
  assert.equal(formatElapsed(60), '1m00s');
  assert.equal(formatElapsed(3600), '1h00m');
  assert.equal(formatElapsed(9999), '2h46m');
  assert.equal(formatElapsed(null), '—');
  assert.equal(formatElapsed(NaN), '—');
});

test('terminal rows without endedAt show a dash instead of counting forever', loadOpts, async () => {
  const { activeElapsedSeconds, elapsedOf } = await view();
  const job = { id: 't', status: 'failed', startedAt: new Date(1_700_000_000_000).toISOString() };
  assert.equal(activeElapsedSeconds(job, 1_700_000_100_000), null);
  assert.equal(elapsedOf(job, 1_700_000_100_000), '—');
});

test('lockAge subtracts paused time', loadOpts, async () => {
  const { lockAge } = await view();
  const now = 1_700_000_100_000;
  assert.equal(lockAge(new Date(now - 70_000).toISOString(), now), '1m10s');
  assert.equal(lockAge(new Date(now - 70_000).toISOString(), now, 60_000), '10s');
});
