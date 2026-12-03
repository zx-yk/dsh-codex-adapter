// appendHistory must de-duplicate against the FILE, not a caller's cached id
// set. jobs.mjs and hub/index.mjs each snapshot readHistoryIds() at module load
// and own independent copies, so one settled job reaching both writers wrote
// two identical lines (observed: 2 rows for one job) and inflated every count
// on the history board.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-history-dedup-'));
const ORIGINAL = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

const { appendHistory, readHistoryIds, historyPath } = await import('../src/history.mjs');

test.after(() => {
  try { rmSync(HOME, { recursive: true, force: true }); } catch {}
  for (const k of ['USERPROFILE', 'HOME']) {
    if (ORIGINAL[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL[k];
  }
});

test('the same job id is persisted exactly once', () => {
  const job = { id: 'job-dup-1', task: 'a real task', status: 'done', tier: 'flash', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
  appendHistory(job);
  appendHistory(job);
  appendHistory(job);
  const lines = readFileSync(historyPath(), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'one settle writes one row, no matter how many callers report it');
  assert.equal(JSON.parse(lines[0]).id, 'job-dup-1');
});

test('different job ids are both persisted', () => {
  appendHistory({ id: 'job-dup-2', task: 'another task', status: 'done' });
  const ids = readHistoryIds();
  assert.ok(ids.has('job-dup-1'));
  assert.ok(ids.has('job-dup-2'));
});

test('a synthetic job is never persisted', () => {
  const before = readHistoryIds().size;
  appendHistory({ id: 'job-synthetic', task: 'fixture only', status: 'done' });
  assert.equal(readHistoryIds().size, before);
});
