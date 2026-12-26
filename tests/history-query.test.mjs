import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const home = mkdtempSync(join(tmpdir(), 'adapter-history-query-'));
process.env.HOME = process.env.USERPROFILE = home;
test.after(() => rmSync(home, { recursive: true, force: true }));
const { appendHistory, historyPath, readHistory, readHistoryRecord, updateSessionProject } = await import('../src/history.mjs');

test('all filtered rows contribute to the summary and the 101st record can be found', () => {
  const start = new Date(2026, 9, 1, 10);
  for (let i = 0; i <= 100; i++) appendHistory({
    id: 'job-' + i, sessionId: i < 2 ? 'one' : 's-' + i, continued_from: i === 1 ? 'job-0' : null,
    title: '检查账单', task: 'Order #' + i, cwd: '/dev/shop', status: i === 0 ? 'failed' : 'done',
    project: { title: '订单' }, model: i < 2 ? 'pro' : 'flash', tokens: { input: 3, output: 2, reasoning: 1 },
    startedAt: new Date(+start + i * 1000).toISOString(), endedAt: new Date(+start + (i + 8) * 1000).toISOString(),
  });
  const { records, stats } = readHistory({ limit: 5, includeStats: true });
  assert.equal(records.length, 5);
  assert.equal(stats.total, 101);
  assert.equal(stats.failed, 1);
  assert.equal(stats.avgSeconds, 8);
  assert.equal(stats.byDay[0].key, '2026-10-01');
  assert.equal(stats.byProject[0].done, 100);
  assert.deepEqual(stats.byProject[0].tokens, { input: 303, output: 202, reasoning: 101 });
  assert.equal(readHistory({ offset: 100 }).records[0].id, 'job-0');
  assert.equal(readHistory({ status: 'failed' }).records[0].id, 'job-0');
  assert.equal(readHistory({ model: 'pro', q: 'ORDER', project: '订单', includeStats: true }).stats.total, 2);
  assert.equal(readHistory({ q: '账单' }).total, 101);
  assert.equal(readHistory({ q: '/DEV/SHOP' }).total, 101);
  assert.equal(readHistory({ q: 'job-31' }).total, 1);
  const page = readHistory({ from: start.toISOString(), to: new Date(+start + 1000).toISOString() });
  assert.deepEqual(page.records.map(r => r.id), ['job-0']);
  assert.deepEqual(readHistory({ sessionId: 'one' }).records.map(r => r.id), ['job-0', 'job-1']);
  updateSessionProject('one', { title: '补归集' });
  const repaired = readHistory({ project: '补归集', sessionId: 'one' });
  assert.equal(repaired.total, 2);
  assert.equal(repaired.records[1].continued_from, 'job-0');
});

test('an external append refreshes the cached index and does not create a duplicate', () => {
  const row = { id: 'external', task: 'shared', status: 'done' };
  appendFileSync(historyPath(), JSON.stringify(row) + '\n');
  assert.equal(readHistoryRecord('external').task, 'shared');
  appendHistory(row);
  assert.equal(readFileSync(historyPath(), 'utf8').split('"external"').length, 2);
});

test('concurrent writers deduplicate shared jobs and preserve new records across project repairs', async () => {
  const src = new URL('../src/history.mjs', import.meta.url).href;
  const run = promisify(execFile);
  const writers = ['hub', 'mcp', 'cli'];
  await Promise.all(writers.map(writer => run(process.execPath, ['--input-type=module', '-e', `
    import { appendHistory, updateSessionProject } from ${JSON.stringify(src)};
    for (let i = 0; i < 20; i++) {
      appendHistory({ id: 'shared-' + i, status: 'done' });
      appendHistory({ id: '${writer}-' + i, sessionId: '${writer}', status: 'done' });
      if (i % 5 === 0) updateSessionProject('${writer}', { title: 'linked' });
    }
  `])));
  const ids = readFileSync(historyPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line).id);
  const expected = ['shared', ...writers].flatMap(writer => Array.from({ length: 20 }, (_, i) => writer + '-' + i));
  assert.deepEqual(ids.filter(id => /^(hub|mcp|cli|shared)-/.test(id)).sort(), expected.sort());
  for (const writer of writers) assert.equal(readHistoryRecord(writer + '-15').project.title, 'linked');
});

test('large multilingual rows leave space below 8 MiB, keep the latest rows and persist valid JSONL', () => {
  for (let i = 0; i <= 1500; i++) appendHistory({
    id: 'multi-' + i, task: '中文'.repeat(200), result: '答案'.repeat(750), status: 'done',
  });
  assert.ok(statSync(historyPath()).size <= 8 * 1024 * 1024);
  const rows = readFileSync(historyPath(), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.length > 1200 && rows.length <= 2000);
  assert.equal(rows.at(-1).id, 'multi-1500');
  assert.equal(rows.at(-1).result, '答案'.repeat(750));
  assert.equal(readHistory().total, rows.length);
});
