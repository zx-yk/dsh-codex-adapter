// A per-profile bearer token for the bundled MCP client. The hub trusts a
// browser session through DSH's connection service; a non-browser loopback
// process must prove it belongs to this installation instead of merely being
// local (loopback is not user-scoped on a multi-user machine).
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export const HUB_TOKEN_FILE = join(homedir(), '.config', 'dsh-adapter', 'hub-token');

const TOKEN_RE = /^[a-f0-9]{64}$/i;

export function readHubToken() {
  try {
    const value = readFileSync(HUB_TOKEN_FILE, 'utf8').trim();
    return TOKEN_RE.test(value) ? value : '';
  } catch { return ''; }
}

/** Synchronous sleep without an event-loop turn (ensureHubToken is sync). */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

/**
 * Read the token, creating it once if absent.
 *
 * Creation is EXCLUSIVE (open 'wx'), not read-then-write: two DSH instances
 * starting together both saw "no token", both generated one, and the second
 * write silently replaced the first. The loser kept its own token in memory
 * while the file held the winner's, so every request it made to the hub was
 * rejected with 401 and the client looked broken. Measured before this fix:
 * two concurrent calls returned two different 64-char tokens.
 *
 * The winner writes through the same exclusive descriptor, so a loser that
 * loses the race cannot observe a half-created file as "the token".
 */
export function ensureHubToken() {
  const existing = readHubToken();
  if (existing) return existing;

  const token = randomBytes(32).toString('hex');
  mkdirSync(dirname(HUB_TOKEN_FILE), { recursive: true });
  try {
    const fd = openSync(HUB_TOKEN_FILE, 'wx', 0o600);
    try { writeSync(fd, token + '\n'); } finally { closeSync(fd); }
    try { chmodSync(HUB_TOKEN_FILE, 0o600); } catch { /* best effort on Windows */ }
    return token;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  // Another process won the race. Its write may still be in flight (the file
  // exists before the payload lands), so retry briefly before giving up.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const winner = readHubToken();
    if (winner) return winner;
    sleepSync(10);
  }

  // The file exists but never became a valid token (truncated by a crash, or a
  // user-created empty file). Replace it rather than leaving auth permanently
  // broken; the value is regenerated, never guessed.
  try { unlinkSync(HUB_TOKEN_FILE); } catch { /* already gone */ }
  const fd = openSync(HUB_TOKEN_FILE, 'wx', 0o600);
  try { writeSync(fd, token + '\n'); } finally { closeSync(fd); }
  try { chmodSync(HUB_TOKEN_FILE, 0o600); } catch { /* best effort on Windows */ }
  return token;
}
