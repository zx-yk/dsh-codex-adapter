// DSH host compatibility matrix.
//
// The adapter uses host APIs that appeared at different points: agents.resume
// and agent.steer are needed for cold continuation and live steering; older
// hosts can still run ordinary dispatch but should fail those tools clearly.

import { compareSemver } from './semver.mjs';

export const TESTED_HOST = '0.2.2-rc.5';
export const MIN_HOST = '0.2.2-rc.1';

export function compareHost(a, b) {
  return compareSemver(a, b);
}

/**
 * Describe the host against the tested matrix. Unknown versions are not
 * refused: a plugin should not brick a host it cannot introspect.
 */
export function hostCompatibility(version) {
  const cmpMin = compareHost(version, MIN_HOST);
  const cmpTested = compareHost(version, TESTED_HOST);
  const status = version == null ? 'unknown'
    : cmpMin === null ? 'unknown'
      : cmpMin < 0 ? 'legacy'
        : cmpTested === 0 ? 'supported'
          : cmpTested > 0 ? 'untested' : 'supported';
  return {
    version: version ?? null,
    tested: TESTED_HOST,
    minimum: MIN_HOST,
    status,
    continue_supported: status === 'supported' || status === 'untested',
    message_supported: status === 'supported' || status === 'untested',
    note: status === 'legacy'
      ? 'This host predates agents.resume / agent.steer; ordinary dispatch works, but dsh_worker_continue and dsh_worker_message may be unavailable.'
      : status === 'unknown'
        ? 'Host version could not be read; compatibility is unknown and tools fail closed where the API is absent.'
        : status === 'untested'
          ? 'Host is newer than the tested build; ordinary dispatch is expected to work, but verify continue/message on this host.'
          : 'Host is within the supported range but older than the tested build; verify continue/message on this host.',
  };
}

export function hostVersionFromContext(ctx) {
  // DSH 0.3's Context throws on reading a property that was not injected
  // (e.g. "cannot get property \"version\" without inject"). Every lookup is
  // therefore guarded so /doctor reports an unknown host version instead of
  // failing with 500.
  const read = (fn) => { try { return fn(); } catch { return undefined; } };
  const candidates = [
    read(() => ctx?.version),
    read(() => ctx?.app?.version),
    read(() => ctx?.get?.('app')?.version),
    read(() => ctx?.get?.('host')?.version),
    read(() => process.env.DSH_VERSION),
  ];
  return candidates.find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? null;
}
