// DSH host compatibility matrix.
//
// The adapter uses host APIs that appeared at different points: agents.resume
// and agent.steer are needed for cold continuation and live steering; older
// hosts can still run ordinary dispatch but should fail those tools clearly.

import { compareSemver } from './semver.mjs';

export const TESTED_HOST = '0.3.0-rc.5';
export const MIN_HOST = '0.2.2-rc.1';
// Exclusive upper bound: every 0.3.x release is below 0.4.0-0, while
// 0.4.0-rc.1 and 0.4.0 are at or above it and therefore untested.
export const MAX_SUPPORTED_HOST = '0.4.0-0';

export function compareHost(a, b) {
  return compareSemver(a, b);
}

/**
 * Describe the host against the tested matrix. Unknown versions are not
 * refused: a plugin should not brick a host it cannot introspect.
 */
export function hostCompatibility(version) {
  const cmpMin = compareHost(version, MIN_HOST);
  const cmpMax = compareHost(version, MAX_SUPPORTED_HOST);
  const status = version == null || cmpMin === null ? 'unknown'
    : cmpMin < 0 ? 'legacy'
      : cmpMax >= 0 ? 'untested'
        : 'supported';
  return {
    version: version ?? null,
    tested: TESTED_HOST,
    minimum: MIN_HOST,
    max_exclusive: '0.4.0',
    status,
    continue_supported: status === 'supported' || status === 'untested',
    message_supported: status === 'supported' || status === 'untested',
    note: status === 'legacy'
      ? 'This host predates agents.resume / agent.steer; ordinary dispatch works, but dsh_worker_continue and dsh_worker_message may be unavailable.'
      : status === 'unknown'
        ? 'Host version could not be read; compatibility is unknown and tools fail closed where the API is absent.'
        : status === 'untested'
          ? 'Host is >= 0.4.0 (newer than the supported 0.2.2–0.3.x range); ordinary dispatch is expected to work, but verify continue/message on this host.'
          : 'Host is within the supported 0.2.2–0.3.x (<0.4.0) range.',
  };
}

export function hostVersionFromContext(ctx) {
  // DSH 0.3's Context throws on reading a property that was not injected
  // (e.g. "cannot get property \"version\" without inject"). Every lookup is
  // therefore guarded so /doctor reports an unknown host version instead of
  // failing with 500.
  const read = (fn) => { try { return fn(); } catch { return undefined; } };
  const candidates = [
    read(() => ctx?.get?.('app')?.version),
    read(() => ctx?.get?.('host')?.version),
    read(() => ctx?.get?.('runtime')?.version),
    // DSH 0.3.0-rc.5 exposes no app/host/runtime version service; the runtime
    // package that getDshRuntimeVersion() reads is resolvable through the
    // profile package table. Use its app-boot manifest version (the same
    // package the host uses for engines.dsh compatibility checks).
    read(() => {
      const packages = ctx?.get?.('pluginPackages');
      if (typeof packages?.packageOf !== 'function') return undefined;
      const parents = [ctx?.baseUrl, import.meta.url].filter((value) => typeof value === 'string' && value);
      for (const specifier of ['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh']) {
        for (const parent of parents) {
          const version = packages.packageOf(specifier, parent)?.version;
          if (typeof version === 'string' && version.trim() !== '') return version.trim();
        }
      }
      return undefined;
    }),
    read(() => ctx?.version),
    read(() => ctx?.app?.version),
    read(() => process.env.DSH_VERSION),
  ];
  return candidates.find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? null;
}
