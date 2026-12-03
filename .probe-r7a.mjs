
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// 1) hub-token concurrent creation race
const dir = mkdtempSync(join(tmpdir(), 'tok-'));
process.env.USERPROFILE = dir; process.env.HOME = dir;
const { ensureHubToken, readHubToken, HUB_TOKEN_FILE } = await import('./src/hub-token.mjs');
console.log('TOKEN_FILE', HUB_TOKEN_FILE);
// simulate two concurrent creators: both see no token, both write
const a = ensureHubToken();
writeFileSync(HUB_TOKEN_FILE, ''); // wipe to simulate "other process won last write"
const b = ensureHubToken();
console.log('a===b', a === b, 'a.len', a.length, 'b.len', b.length);
rmSync(dir, { recursive: true, force: true });
