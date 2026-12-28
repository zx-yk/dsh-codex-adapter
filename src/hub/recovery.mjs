import { appendHistory, historyRecord, interruptedJobs, updateRecovery } from '../history.mjs';

export function wasDisposed(event) {
  const reason = event.data?.reason;
  return event.type === 'turn/end' && reason?.kind === 'aborted' && reason.reason?.kind === 'disposed';
}

export function markInterrupted(hub, job, event) {
  recordInterruption(job, event);
  // Host teardown can close the board before the job promise settles.
  try {
    appendHistory(job);
    (hub.recorded ??= new Set()).add(job.id);
  } catch { /* publish can retry while the board is open */ }
  if (!hub.closed) hub.recoveries?.watch(historyRecord(job), !!event);
}

function recordInterruption(job, event) {
  job.status = 'failed';
  job.stopReason = 'aborted';
  job.failureKind = 'session_disposed';
  job.error = 'DSH session closed during the turn. Check this job for native recovery before retrying.';
  job.endedAt = new Date().toISOString();
  job.handle = null;
  job.recovery = {
    state: 'interrupted', interrupted_turn: event?.data.turn ?? job.turn,
    interrupted_seq: event?.seq ?? job.turnSeq, toolCalls: job.toolCalls, tokens: { ...job.tokens },
  };
}

// Read only. Never open a writer, call resume(), or submit the original task.
async function readTail(ctx, row) {
  const session = ctx.agents?.get(row.sessionId)?.session;
  const from = row.recovery?.interrupted_seq ?? 0;
  if (session?.readEvents) return session.readEvents(from);
  const query = ctx.get?.('sessionQuery');
  if (!query) return [];
  const observation = await query.observeSession(row.sessionId, { projectionMode: 'none' });
  try { return await observation.data.readEvents(from, observation.cursor + 1); }
  finally { observation[Symbol.dispose](); }
}

export async function observeRecoveries(hub) {
  const pending = new Map();
  const { ctx } = hub;
  function watch(row, disposed = false) {
    const state = { row, disposed, seq: -1 };
    pending.set(row.sessionId, state);
    return state;
  }

  function persist(job) {
    try { updateRecovery(job); }
    catch (err) { ctx.logger?.warn?.('Could not update DSH recovery: ' + err.message); }
  }

  function settle(state) {
    const { job, end } = state;
    if (hub.closed || !end || !job) return;
    pending.delete(job.sessionId);
    const ok = job.stopReason === 'completed' && (!state.goal || state.goal.phase === 'complete');
    job.status = ok ? 'done' : 'failed';
    job.recovery.state = ok ? 'completed' : 'failed';
    job.failureKind = ok ? null : 'native_recovery_failed';
    job.error = ok ? null : 'DSH native recovery ended: ' + (state.goal?.phase === 'active' ? job.stopReason : state.goal?.phase ?? job.stopReason);
    job.result = job.lastText;
    job.endedAt = new Date(end.time ?? Date.now()).toISOString();
    job.workspaceHeld = job.native = false;
    job.currentTool = null;
    if (wasDisposed(end)) {
      recordInterruption(job, end);
      Object.assign(state, { row: historyRecord(job), job: null, goal: null, end: null, turn: null });
      pending.set(job.sessionId, state);
    }
    persist(job);
    hub.workspaceChanged(job);
    for (const wake of job.waiters.splice(0)) wake();
  }

  function follow(state, source) {
    const { row } = state;
    const recovery = row.recovery ?? {
      interrupted_turn: row.turn, interrupted_seq: state.abortSeq,
      toolCalls: row.toolCalls, tokens: row.tokens,
    };
    const job = state.job = {
      ...row, recovery: { ...recovery, state: 'running', source: source.kind, goalId: source.goalId },
      native: true, manageLock: true, workspaceHeld: true, idempotencyKey: row.idempotency_key,
      status: 'running', endedAt: null, error: null, failure_kind: null, stopReason: null,
      turn: state.turn, step: state.step, toolCalls: recovery.toolCalls ?? 0,
      tokens: { input: 0, output: 0, reasoning: 0, ...recovery.tokens },
      events: [], eventSeq: 0, waiters: [], texts: [], lastText: '', result: null,
    };
    hub.register(job);
    (hub.recorded ??= new Set()).add(job.id);
    if (!state.buffer) { persist(job); hub.publish(); }
  }

  function consume(state, event) {
    const { row } = state;
    const owner = hub.sessionJobs.get(row.sessionId);
    if (owner && owner.id !== row.id) return pending.delete(row.sessionId);
    if (event.seq <= state.seq) return;
    state.seq = event.seq;
    const { type, data } = event;
    if (!state.disposed) {
      if (wasDisposed(event) && data.turn === (row.recovery?.interrupted_turn ?? row.turn)) {
        state.disposed = true;
        state.abortSeq = event.seq;
      }
      return;
    }
    if (type === 'goal/change') {
      if (data.operation === 'resume' && !state.job) state.goal = data.goal;
      if (data.operation === 'create' && !state.job) return pending.delete(row.sessionId);
      if (state.goal && data.goal?.id === state.goal.id) state.goal = data.goal;
      if (state.goal && data.cleared?.id === state.goal.id) state.goal = { ...state.goal, phase: 'cleared' };
      if (state.goal && state.goal.phase !== 'active') {
        if (!state.job) return pending.delete(row.sessionId);
        if (state.end && state.end.data.turn === state.turn) return settle(state);
      }
    }
    if (type === 'turn/start') {
      state.turn = data.turn;
      state.step = 0;
      state.admitted = false;
    }
    if (type === 'step/start') state.step = data.step;
    if (type === 'user/message' && !state.admitted && state.turn) {
      const src = data.source;
      const matches = src?.kind === 'goal' && state.goal && src.goalId === state.goal.id && src.revision === state.goal.revision;
      if (!matches && src?.kind !== 'session-auto-resume') {
        if (src && !['goal', 'user', 'dsh-adapter-orchestrator'].includes(src.kind)) return;
        if (state.job) settle(state);
        else pending.delete(row.sessionId);
        return;
      }
      state.admitted = true;
      state.end = null;
      if (!state.job) follow(state, src);
      Object.assign(state.job, { turn: state.turn, step: state.step, stopReason: null, lastText: '' });
    }
    if (!state.job || !state.admitted) return;
    hub.trackEvent(row.sessionId, event);
    if (type === 'turn/end') {
      state.end = event;
      state.admitted = false;
      // Between goal rounds DSH checkpoints asynchronously. Only a goal
      // mutation, not a quiet interval or a completed round, ends that work.
      if (state.goal?.phase !== 'active' || state.job.stopReason !== 'completed') settle(state);
    }
  }

  const off = ctx.on?.('session/event', (session, event) => {
    const state = pending.get(session.id);
    if (!state) return;
    if (state.buffer) state.buffer.push(event);
    else consume(state, event);
  });
  await Promise.all(interruptedJobs().map(async row => {
    const state = watch(row);
    state.buffer = [];
    try {
      const events = await readTail(ctx, row);
      for (const event of events) {
        if (!pending.has(row.sessionId)) break;
        consume(state, event);
      }
    } catch (err) { ctx.logger?.warn?.('Could not read DSH recovery: ' + err.message); }
    const buffer = state.buffer;
    delete state.buffer;
    for (const event of buffer) if (pending.has(row.sessionId)) consume(state, event);
    if (state.job?.native) { persist(state.job); hub.publish(); }
  }));
  return { watch, dispose() { off?.(); pending.clear(); } };
}
