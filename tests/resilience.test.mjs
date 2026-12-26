import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyHubError, isRetryableWithoutKey, dispatchFailure, createIdempotencyCache, HUB_UNREACHABLE, HUB_ERROR } from '../src/resilience.mjs';

test('network errors classify as recoverable hub_unreachable', () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const info = classifyHubError(refused);
  assert.equal(info.code, HUB_UNREACHABLE);
  assert.equal(info.retryable, true);
  assert.equal(isRetryableWithoutKey(refused), true);
  const reset = new Error('socket hang up');
  assert.equal(classifyHubError(reset).code, HUB_UNREACHABLE);
});

test('a 401 stale installation token is retryable and classified unreachable', () => {
  const err = Object.assign(new Error('hub GET /jobs → 401 Unauthorized: unauthorized'), { status: 401 });
  const info = classifyHubError(err);
  assert.equal(info.code, HUB_UNREACHABLE);
  assert.equal(info.retryable, true);
});

test('an ambiguous 500 is recoverable but not blindly retryable', () => {
  const err = Object.assign(new Error('hub request failed (500)'), { status: 500 });
  const info = classifyHubError(err);
  assert.equal(info.code, HUB_ERROR);
  assert.equal(info.retryable, false);
});

test('only connection failures or an explicit rejection prove the hub did not accept the job', () => {
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'ETIMEDOUT', undefined]) {
    const info = classifyHubError(Object.assign(new Error('fetch failed'), { cause: { code } }));
    assert.equal(info.retryable, false);
    assert.equal(info.rejected, false);
  }
  for (const status of [200, 408, 500, 503]) {
    const err = Object.assign(new Error('network error 401 in job output'), { status });
    assert.equal(classifyHubError(err).rejected, false);
    assert.equal(dispatchFailure(err).retryable, false);
  }
  assert.equal(classifyHubError({ status: 409 }).rejected, true);
  const lostPoll = dispatchFailure({ code: 'ECONNREFUSED' }, { jobId: 'hub-known' });
  assert.equal(lostPoll.retryable, false);
  assert.match(lostPoll.hint, /dsh_worker_result/);
});

test('dispatchFailure guides a safe retry without a key and an idempotent retry with one', () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const a = dispatchFailure(refused);
  assert.equal(a.failure_kind, HUB_UNREACHABLE);
  assert.match(a.hint, /retrying is safe/);
  const b = dispatchFailure(refused, { idempotencyKey: 'k1' });
  assert.equal(b.idempotency_key, 'k1');
  assert.match(b.hint, /same idempotency_key/);
  const ambiguous = dispatchFailure(Object.assign(new Error('hub request failed (500)'), { status: 500 }));
  assert.match(ambiguous.hint, /idempotency_key/);
});

test('idempotency cache maps keys to job ids and ignores empty keys', () => {
  const c = createIdempotencyCache();
  assert.equal(c.get('k'), undefined);
  c.set('k', 'job-1');
  assert.equal(c.get('k'), 'job-1');
  c.set('', 'job-2');
  assert.equal(c.get(''), undefined);
  assert.equal(c.size, 1);
  c.delete('k');
  assert.equal(c.get('k'), undefined);
});
