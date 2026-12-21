#!/usr/bin/env node
// Create GitHub Releases for tags that only exist as git tags.
//
//   GH_TOKEN=github_pat_... node scripts/sync-github-releases.mjs
//
// The repository's normal git push updates refs/tags, not the Releases page;
// this script backfills every tag newer than the last GitHub Release. It uses
// the REST API and needs a token with repo contents:write. Release notes come
// from docs/releases/<tag>.md when that file exists, so releases describe
// functional changes only and carry no personal information.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const REPO = process.env.GITHUB_REPOSITORY || 'zx-yk/dsh-codex-adapter';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!TOKEN) {
  console.error('Set GH_TOKEN (or GITHUB_TOKEN) with repo contents:write');
  process.exit(1);
}
const api = (path, init = {}) => fetch(`https://api.github.com/repos/${REPO}${path}`, {
  ...init,
  headers: {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${TOKEN}`,
    'x-github-api-version': '2022-11-28',
    ...(init.headers ?? {}),
  },
});

const tags = execFileSync('git', ['tag', '--list', 'v*', '--sort=-version:refname'], { encoding: 'utf8' })
  .trim().split('\n').filter(Boolean);
const notesFor = (tag, prev) => {
  const file = join(ROOT, 'docs', 'releases', `${tag}.md`);
  if (existsSync(file)) return readFileSync(file, 'utf8').trim() + '\n';
  const range = prev ? `${prev}..${tag}` : tag;
  const lines = execFileSync('git', ['log', '--pretty=format:%s', range], { encoding: 'utf8' })
    .trim().split('\n').filter(Boolean)
    .filter((subject) => !/^release: v/.test(subject) && !/^Merge /.test(subject));
  return ['## Changes', ...(lines.length ? lines.map((subject) => '- ' + subject) : ['- Version marker only.']), '', `**Full Changelog**: https://github.com/${REPO}/compare/${prev ?? tag}...${tag}`].join('\n');
};
const existing = new Set();
for (let page = 1; ; page++) {
  const res = await api(`/releases?per_page=100&page=${page}`);
  if (!res.ok) throw new Error(`list releases: HTTP ${res.status}`);
  const batch = await res.json();
  for (const rel of batch) existing.add(rel.tag_name);
  if (batch.length < 100) break;
}
// Oldest to newest so the latest release ends up marked Latest.
const ordered = [...tags].reverse();
let created = 0;
for (let i = 0; i < ordered.length; i++) {
  const tag = ordered[i];
  if (existing.has(tag)) continue;
  const prev = ordered[i - 1];
  const res = await api('/releases', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tag_name: tag, name: tag, body: notesFor(tag, prev), draft: false, prerelease: false }),
  });
  if (!res.ok) throw new Error(`create ${tag}: HTTP ${res.status} ${await res.text()}`);
  created += 1;
  console.log(`created ${tag}`);
}
const newest = tags[0];
if (newest) {
  const all = await (await api('/releases?per_page=100')).json();
  const rel = Array.isArray(all) ? all.find((r) => r.tag_name === newest) : null;
  if (rel) {
    await api(`/releases/${rel.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ make_latest: 'true' }) });
    console.log(`latest release set to ${newest}`);
  }
}
console.log(`done: ${created} release(s) created, ${existing.size} already present`);
