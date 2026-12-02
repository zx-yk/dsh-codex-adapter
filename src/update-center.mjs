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
