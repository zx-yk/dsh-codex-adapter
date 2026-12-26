import test from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY_PAGE_SIZE, historyPath, historyStatItems, groupHistoryByDay, defaultHistoryDay, historyDayKey, formatHistoryAvg } from '../src/client/history-view.mjs';

const copy = {
  historyTotal: 'Total',
  historyDone: 'Done',
  historyFailed: 'Failed',
  historyAvg: 'Average duration',
};

test('history summary defaults missing values before the first response', () => {
  assert.deepEqual(historyStatItems(null, copy), [
    { key: 'total', label: 'Total', value: 0 },
    { key: 'done', label: 'Done', value: 0 },
    { key: 'failed', label: 'Failed', value: 0 },
    { key: 'avg', label: 'Average duration', value: '0s' },
  ]);
});

test('history summary maps server totals and average duration', () => {
  assert.deepEqual(historyStatItems({ total: 9, done: 7, failed: 2, avgSeconds: 12 }, copy), [
    { key: 'total', label: 'Total', value: 9 },
    { key: 'done', label: 'Done', value: 7 },
    { key: 'failed', label: 'Failed', value: 2 },
    { key: 'avg', label: 'Average duration', value: '12s' },
  ]);
});

test('history rows group by local day, newest first, unknown last', () => {
  const rows = [
    { id: 'a', endedAt: '2026-12-20T09:00:00' },
    { id: 'b', endedAt: '2026-12-19T09:00:00' },
    { id: 'c', endedAt: '2026-12-20T01:00:00' },
    { id: 'd', endedAt: null, startedAt: null },
  ];
  const days = groupHistoryByDay(rows);
  assert.deepEqual(days.map((d) => d.day), ['2026-12-20', '2026-12-19', 'unknown']);
  assert.deepEqual(days[0].items.map((r) => r.id), ['a', 'c']);
  assert.equal(days[0].count, 2);
  assert.equal(historyDayKey('not-a-date'), 'unknown');
});

test('the default expanded day is today when present, else the newest day', () => {
  const now = new Date('2026-12-20T12:00:00');
  const days = groupHistoryByDay([
    { id: 'a', endedAt: '2026-12-20T09:00:00' },
    { id: 'b', endedAt: '2026-12-18T09:00:00' },
  ]);
  assert.equal(defaultHistoryDay(days, now), '2026-12-20');
  const older = groupHistoryByDay([{ id: 'b', endedAt: '2026-12-18T09:00:00' }]);
  assert.equal(defaultHistoryDay(older, now), '2026-12-18');
  assert.equal(defaultHistoryDay([], now), null);
});

test('history average duration formats hours and minutes instead of raw seconds', () => {
  assert.equal(formatHistoryAvg(12), '12s');
  assert.equal(formatHistoryAvg(65), '1m05s');
  assert.equal(formatHistoryAvg(3900), '1h05m');
  assert.equal(formatHistoryAvg(undefined), '0s');
});

test('history sends real page offsets and preserves search text and group names', () => {
  const filters = { q: 'D:\\目录 + data', project: 'A & B', model: 'model/v1', status: 'failed', from: '' };
  const { searchParams: query } = new URL(historyPath(filters, 2), 'http://localhost');
  assert.equal(query.get('offset'), String(2 * HISTORY_PAGE_SIZE));
  assert.equal(query.get('limit'), String(HISTORY_PAGE_SIZE));
  for (const key of ['q', 'project', 'model', 'status']) assert.equal(query.get(key), filters[key]);
  assert.equal(query.has('from'), false);
  const session = new URL(historyPath({ sessionId: 's/1?#' }, 0), 'http://localhost');
  assert.equal(session.searchParams.get('sessionId'), 's/1?#');
  assert.equal(session.searchParams.get('offset'), '0');
});

test('project drill-down sends the exact id instead of a disambiguated display label', () => {
  const filters = { project: 'api · /a/api', project_id: '/a/api + 库', status: 'failed' };
  const { searchParams } = new URL(historyPath(filters, 0), 'http://localhost');
  assert.equal(searchParams.get('project_id'), filters.project_id);
  assert.equal(searchParams.has('project'), false);
  assert.equal(searchParams.get('status'), 'failed');
});

test('filter end date includes the whole local day and grouping uses the start date', () => {
  const date = '2026-12-31';
  const { searchParams } = new URL(historyPath({ from: date, to: date }, 0), 'http://localhost');
  assert.equal(searchParams.get('from'), new Date(2026, 11, 31).toISOString());
  assert.equal(searchParams.get('to'), new Date(2027, 0, 1).toISOString());
  const days = groupHistoryByDay([{ startedAt: '2026-12-31T23:58:00', endedAt: '2027-01-01T00:02:00' }]);
  assert.equal(days[0].day, date);
});
