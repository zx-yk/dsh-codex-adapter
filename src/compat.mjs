// DSH host compatibility matrix.
//
// The adapter uses host APIs that appeared at different points: agents.resume
// and agent.steer are needed for cold continuation and live steering; older
// hosts can still run ordinary dispatch but should fail those tools clearly.

export const TESTED_HOST = '0.2.2-rc.5';
export const MIN_HOST = '0.2.2-rc.1';

const parse = (value) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? ''));
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? '' } : null;
};

export function compareHost(a, b) {
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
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
        : cmpTested >= 0 ? 'supported' : 'untested';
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
          : 'Host matches the tested DSH build.',
  };
}

export function hostVersionFromContext(ctx) {
  const candidates = [
    ctx?.version,
    ctx?.app?.version,
    ctx?.get?.('app')?.version,
    ctx?.get?.('host')?.version,
    process.env.DSH_VERSION,
  ];
  return candidates.find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? null;
}
