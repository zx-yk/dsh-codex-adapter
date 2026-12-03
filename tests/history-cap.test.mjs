// history.jsonl has two independent caps: MAX_BYTES (disk safety) and
// MAX_RECORDS (board size). The original prune only checked bytes, so small
// records reached 3000 rows while still under 1 MB and were never pruned.
// This pins the record-count cap, which is the one that actually trips first.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-history-cap-'));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

const { appendHistory, historyPath, readHistory } = await import('../src/history.mjs');

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch {} });

const rec = (i) => ({
  id: 'job-' + i,
  task: 'task ' + i,
  status: 'done',
  tier: 'flash',
  source: 'test',
  startedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
  endedAt: new Date(1_700_000_001_000 + i * 1000).toISOString(),
});

test('the record cap prunes history even while the file is far below the byte cap', () => {
  const file = historyPath();
  for (let i = 0; i < 2500; i += 1) appendHistory(rec(i));

  assert.ok(existsSync(file), 'history file exists');
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length <= 2000, 'history is capped at 2000 rows, got ' + lines.length);
  assert.ok(lines.length >= 1900, 'pruning must not over-trim, got ' + lines.length);

  // The newest record survives; pruning keeps the tail.
  const { records } = readHistory({ limit: 5 });
  assert.equal(records[0].id, 'job-2499', 'newest record is kept first');
  assert.ok(readFileSync(file, 'utf8').length < 8 * 1024 * 1024, 'still far under the byte cap');
});
