// Version/update information for the installed adapter.
//
// The marketplace can lag behind npm (mirror cache, old dshmarket), so the
// settings panel asks npm directly and shows the real installed version next
// to the latest published one. Nothing here installs anything: installing a
// plugin is a profile operation owned by `dsh plugin`.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSemver } from './semver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REGISTRY = 'https://registry.npmjs.org';
export const PACKAGE = '@zoraxylia/dsh-codex-adapter';
export const CACHE_MS = 60_000;
let cache;

export function installedVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch { return null; }
}

export { compareSemver };
export const compareVersions = compareSemver;

export function updateStatus({ current, npmTags = {}, npmVersions = {}, fetchedAt = Date.now() } = {}) {
  const latest = typeof npmTags.latest === 'string' ? npmTags.latest : null;
  const versions = Object.entries(npmVersions)
    .filter(([v]) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v))
    .map(([version, meta]) => ({ version, publishedAt: meta?.time ?? null }))
    .sort((a, b) => compareVersions(b.version, a.version))
    .slice(0, 20);
  return {
    current: current ?? null,
    latest,
    update_available: Boolean(current && latest && compareVersions(latest, current) > 0),
    rollback_available: Boolean(current && versions.some((v) => compareVersions(v.version, current) < 0)),
    versions,
    fetched_at: new Date(fetchedAt).toISOString(),
    install_command: latest ? `dsh plugin --profile <profile> add ${PACKAGE}@${latest}` : null,
    rollback_command: current ? `dsh plugin --profile <profile> add ${PACKAGE}@<version>` : null,
  };
}

async function fetchJson(url, timeoutMs = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`npm registry HTTP ${res.status}`);
  return res.json();
}

export async function fetchUpdateStatus({ registry = REGISTRY, packageName = PACKAGE, timeoutMs = 8000 } = {}) {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const encoded = encodeURIComponent(packageName).replace(/^%40/, '@');
  const meta = await fetchJson(`${registry}/${encoded}`, timeoutMs);
  const value = {
    ...updateStatus({ current: installedVersion(), npmTags: meta['dist-tags'] ?? {}, npmVersions: meta.versions ?? {}, fetchedAt: Date.now() }),
    registry,
    package: packageName,
  };
  cache = { at: Date.now(), value };
  return value;
}

export function clearUpdateCache() { cache = undefined; }


/**
 * Run one plugin update through the host's pluginManager. Kept separate from
 * the HTTP route so the success / already-latest / failure branches can be
 * tested with a fake manager and a fake npm status.
 */
export async function runUpdate({
  manager,
  fetchStatus = fetchUpdateStatus,
  packageName = PACKAGE,
  clearCache = clearUpdateCache,
} = {}) {
  if (!manager || typeof manager.updateBundle !== 'function') {
    return { ok: false, error: 'this host does not expose pluginManager.updateBundle' };
  }
  let status = null;
  try { status = await fetchStatus(); } catch { /* reported below */ }
  if (!status?.latest) return { ok: false, error: 'could not read the latest npm version' };
  const latest = status.latest;
  const current = status.current ?? installedVersion();
  // compareVersions returns null when a version is unparseable; a bare <= 0
  // would treat that as "already up to date" and hide the error.
  const cmp = current ? compareVersions(latest, current) : null;
  if (current && cmp === null) {
    return { ok: false, error: 'could not compare versions: ' + current + ' vs ' + latest };
  }
  if (current && cmp <= 0) {
    clearCache();
    return { ok: true, updated: false, current, latest };
  }
  const result = await manager.updateBundle(packageName, latest, {});
  const application = result?.result?.application;
  const failed = application === 'failed' || application === 'cancelled';
  if (!failed) clearCache();
  return {
    ok: !failed,
    current,
    latest,
    step: result?.step,
    application,
    error: failed ? (result?.result?.error?.diagnostic ?? result?.result?.error?.code ?? 'update failed') : undefined,
  };
}
