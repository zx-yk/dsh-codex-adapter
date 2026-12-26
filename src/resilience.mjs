// Network resilience contract for hub dispatch.
//
// A hub dispatch can fail in two very different ways:
//   - the hub is unreachable (DSH restarting, port changed, token rotated) —
//     no job exists and the caller can safely retry;
//   - the hub accepted the request but the response was lost mid-flight — a
//     job MAY exist, so a blind retry could start a second writer.
//
// Only a failed connection or explicit rejection establishes non-acceptance.

/** Classification of a failed hub call. */
export const HUB_UNREACHABLE = "hub_unreachable";
export const HUB_ERROR = "hub_error";
const CONNECT_FAILURES = new Set([
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * Classify an error thrown by hub-client fetch/call.
 * @param {unknown} err
 * @returns {{code: string, recoverable: boolean, retryable: boolean, rejected: boolean, message: string}}
 */
export function classifyHubError(err) {
  const message = String(err?.message ?? err ?? "unknown hub error");
  const code = err?.code ?? err?.cause?.code ?? "";
  // A generic fetch error, reset or response timeout can hide a successful
  // POST. Only the transport cause can prove a connection never opened.
  const status = err?.status;
  const retryable = status === 401 || (status == null && CONNECT_FAILURES.has(code));
  const rejected = retryable || (status >= 400 && status < 500 && status !== 408);
  const network = status == null && (retryable || /fetch failed|socket hang up|ECONNRESET|network/i.test(message));
  return { code: retryable || network ? HUB_UNREACHABLE : HUB_ERROR, recoverable: true, retryable, rejected, message };
}

/**
 * Whether a dispatch failure is safe to retry blindly (no job could exist).
 */
export function isRetryableWithoutKey(err) {
  return classifyHubError(err).retryable;
}

/**
 * Build the recovery hint returned to the orchestrator for a failed dispatch.
 * @param {unknown} err
 * @param {{jobId?: string, idempotencyKey?: string}} [ctx]
 */
export function dispatchFailure(err, ctx = {}) {
  const info = classifyHubError(err);
  const out = {
    error: info.message,
    failure_kind: info.code,
    recoverable: info.recoverable,
    retryable: !ctx.jobId && info.retryable,
  };
  if (!ctx.jobId && info.rejected) out.rejected = true;
  if (ctx.jobId) out.job_id = ctx.jobId;
  if (ctx.idempotencyKey) out.idempotency_key = ctx.idempotencyKey;
  if (ctx.jobId) out.hint = "the job already started; poll dsh_worker_result with job_id";
  else if (info.retryable) out.hint = ctx.idempotencyKey
    ? "no job started; retry with the same idempotency_key"
    : "no job started; retrying is safe";
  else if (info.rejected) out.hint = "the hub rejected this request; correct the reported issue before dispatching again";
  else out.hint = "do not resubmit; check dsh_worker_status for this idempotency_key";
  return out;
}

/**
 * In-memory idempotency map used by standalone/CLI dispatches, which have no
 * hub registry to dedupe against. Key -> job id.
 */
export function createIdempotencyCache() {
  const map = new Map();
  return {
    get(key) { return key === undefined || key === null || key === "" ? undefined : map.get(key); },
    set(key, jobId) { if (key !== undefined && key !== null && key !== "") map.set(key, jobId); },
    delete(key) { map.delete(key); },
    clear() { map.clear(); },
    get size() { return map.size; },
  };
}
