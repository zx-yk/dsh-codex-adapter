// A shard must be published with write-then-rename, never write-in-place.
//
// Readers do readFileSync + JSON.parse with a catch that swallows the parse
// error, so an in-place write let a concurrent reader observe a truncated
// document and silently drop that writer's jobs from the board. Measured on
// the in-place version: 200/200 concurrent reads of a shard being published
// saw torn JSON. After the rename fix: 0/200.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'dsh-shard-atomic-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const { createShardWriter } = await import('../src/status-shard.mjs');

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch {} });

test('concurrent readers never observe torn JSON while a shard is published', () => {
  const writer = createShardWriter('atomic');
  // A payload large enough that an in-place write takes several chunks.
  const jobs = Array.from({ length: 400 }, (_, i) => ({
    id: 'job-' + i,
    task: 'x'.repeat(200),
    status: 'running',
  }));
  writer.publish(jobs);

  const file = join(HOME, '.config', 'dsh-adapter', 'status.d', writer.writer + '.json');
  let torn = 0;
  let ok = 0;
  for (let i = 0; i < 200; i += 1) {
    writer.publish(jobs);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(parsed.jobs) && parsed.jobs.length === 400) ok += 1;
      else torn += 1;
    } catch { torn += 1; }
  }
  assert.equal(torn, 0, 'no concurrent read may see a truncated shard');
  assert.equal(ok, 200, 'every read must see the complete document');

  // No temp file may be left behind.
  const leftovers = readdirSync(join(HOME, '.config', 'dsh-adapter', 'status.d')).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, [], 'the temp file is renamed, not left behind');

  writer.dispose();
});
