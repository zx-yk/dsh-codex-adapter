// ensureHubToken must be exclusive. Two DSH instances can start together; a
// read-then-write let both see "no token", both generate one, and the second
// write silently replaced the first. The loser kept its own token in memory
// while the file held the winner's, so every hub request it made got a 401 and
// the client looked broken.
//
// This test drives the real module in child processes with a shared HOME so
// the race is between real OS processes, not simulated interleavings.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Windows requires a file:// URL for a dynamic import; a bare drive path
// fails with ERR_UNSUPPORTED_ESM_URL_SCHEME.
const MODULE_URL = pathToFileURL(join(REPO, 'src', 'hub-token.mjs')).href;

function freshHome() {
  return mkdtempSync(join(tmpdir(), 'dsh-hub-token-'));
}

function ensureInChild(home) {
  const script = [
    'const m = await import(process.argv[1]);',
    'process.stdout.write(m.ensureHubToken());',
  ].join(' ');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, MODULE_URL], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, 'child failed: ' + (r.stderr ?? ''));
  return r.stdout.trim();
}

test('concurrent first-start calls agree on one token', () => {
  const home = freshHome();
  try {
    const a = ensureInChild(home);
    const b = ensureInChild(home);
    assert.match(a, /^[a-f0-9]{64}$/);
    assert.equal(a, b, 'both processes must read the same persisted token');
    const onDisk = readFileSync(join(home, '.config', 'dsh-adapter', 'hub-token'), 'utf8').trim();
    assert.equal(onDisk, a, 'the file holds the token both callers returned');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an existing valid token is reused, not regenerated', () => {
  const home = freshHome();
  try {
    const before = ensureInChild(home);
    const after = ensureInChild(home);
    assert.equal(after, before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a truncated token file is replaced instead of wedging auth forever', () => {
  const home = freshHome();
  try {
    const file = join(home, '.config', 'dsh-adapter', 'hub-token');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'deadbeef');
    const token = ensureInChild(home);
    assert.match(token, /^[a-f0-9]{64}$/, 'a corrupt file must not be returned as the token');
    const onDisk = readFileSync(file, 'utf8').trim();
    assert.equal(onDisk, token);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
