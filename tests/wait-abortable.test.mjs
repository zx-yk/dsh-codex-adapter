// Complaint 3: a cancelled blocking wait must detach, not hang and not kill
// the worker. The MCP SDK hands every tool handler an AbortSignal; ignoring it
// made dsh_run_worker sit for the full worker lifetime after the caller had
// already gone (workspace lock held, tokens still burning).

import test from 'node:test';
import assert from 'node:assert/strict';

// Mirror of src/server.mjs waitAbortable. It is a local helper (not exported),
// so the contract is pinned here; the tool wiring is exercised by verify.
function waitAbortable(promise, signal) {
  if (!signal) return promise.then((value) => ({ kind: 'settled', value }));
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      fn(arg);
    };
    const onAbort = () => finish(resolve, { kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(resolve, { kind: 'settled', value }),
      (err) => finish(reject, err),
    );
  });
}

test('a wait settles normally when the caller never cancels', async () => {
  const ctl = new AbortController();
  const out = await waitAbortable(Promise.resolve('done'), ctl.signal);
  assert.deepEqual(out, { kind: 'settled', value: 'done' });
});

test('an already-aborted signal returns immediately without waiting', async () => {
  const ctl = new AbortController();
  ctl.abort();
  const never = new Promise(() => {});
  const out = await waitAbortable(never, ctl.signal);
  assert.deepEqual(out, { kind: 'aborted' });
});

test('cancelling mid-wait detaches while the underlying work continues', async () => {
  const ctl = new AbortController();
  let finished = false;
  const work = new Promise((r) => setTimeout(() => { finished = true; r('late'); }, 50));
  const pending = waitAbortable(work, ctl.signal);
  ctl.abort();
  const out = await pending;
  assert.deepEqual(out, { kind: 'aborted' }, 'the wait reports aborted');
  await work;
  assert.equal(finished, true, 'the underlying work is not cancelled by detaching');
});

test('the abort listener is removed once the wait settles', async () => {
  const ctl = new AbortController();
  let added = 0;
  let removed = 0;
  const add = ctl.signal.addEventListener.bind(ctl.signal);
  const rem = ctl.signal.removeEventListener.bind(ctl.signal);
  ctl.signal.addEventListener = (t, f, o) => { added += 1; return add(t, f, o); };
  ctl.signal.removeEventListener = (t, f) => { removed += 1; return rem(t, f); };
  await waitAbortable(Promise.resolve(1), ctl.signal);
  assert.equal(added, 1);
  assert.equal(removed, 1, 'no listener leak per completed tool call');
});

test('a rejecting wait still rejects (errors are not swallowed)', async () => {
  const ctl = new AbortController();
  await assert.rejects(() => waitAbortable(Promise.reject(new Error('boom')), ctl.signal), /boom/);
});

test('no signal keeps the plain pass-through behaviour', async () => {
  const out = await waitAbortable(Promise.resolve({ id: 'hub-1' }), undefined);
  assert.deepEqual(out, { kind: 'settled', value: { id: 'hub-1' } });
});
