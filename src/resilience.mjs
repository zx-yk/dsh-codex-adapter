// Network resilience contract for hub dispatch.
//
// A hub dispatch can fail in two very different ways:
//   - the hub is unreachable (DSH restarting, port changed, token rotated) —
//     no job exists and the caller can safely retry;
//   - the hub accepted the request but the response was lost mid-flight — a
//     job MAY exist, so a blind retry could start a second writer.
//
// This module classifies failures so the MCP server can tell the orchestrator
// exactly what is recoverable, and provides the idempotency-key contract that
// makes a retry exactly-once: the same key always resolves to the original job.

/** Classification of a failed hub call. */
export const HUB_UNREACHABLE = "hub_unreachable";
export const HUB_ERROR = "hub_error";

/**
 * Classify an error thrown by hub-client fetch/call.
 * @param {unknown} err
 * @returns {{code: string, recoverable: boolean, retryable: boolean, message: string}}
 */
export function classifyHubError(err) {
  const message = String(err?.message ?? err ?? "unknown hub error");
  const code = err?.code ?? err?.cause?.code ?? "";
  // fetch() network failures surface as TypeError("fetch failed") with a cause
  // such as ECONNREFUSED, ECONNRESET, UND_ERR_*, ETIMEDOUT.
  const networkCodes = new Set([
    "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
  ]);
  const isNetwork = networkCodes.has(code) || /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|network/i.test(message);
  if (isNetwork) {
    return { code: HUB_UNREACHABLE, recoverable: true, retryable: true, message };
  }
  // A 401 from the hub means our installation token is stale (DSH restarted
  // and regenerated it): retryable after re-reading the token, no job started.
  if (/401|unauthorized|authentication required/i.test(message)) {
    return { code: HUB_UNREACHABLE, recoverable: true, retryable: true, message };
  }
  // A 5xx or a response body we could not parse: the request may have been
  // accepted, so a blind retry is unsafe without an idempotency key.
  return { code: HUB_ERROR, recoverable: true, retryable: false, message };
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
    retryable: info.retryable,
  };
  if (ctx.jobId) out.job_id = ctx.jobId;
  if (ctx.idempotencyKey) out.idempotency_key = ctx.idempotencyKey;
  if (info.retryable && !ctx.idempotencyKey) {
    out.hint = "the hub was unreachable before any job started; retrying is safe (pass idempotency_key to make retries exactly-once)";
  } else if (!info.retryable && !ctx.idempotencyKey) {
    out.hint = "the hub may have accepted this dispatch; retry with an idempotency_key (or check dsh_worker_status) to avoid a second writer";
  } else if (ctx.idempotencyKey) {
    out.hint = "retry with the same idempotency_key to resolve to the original job instead of starting a second one";
  }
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
