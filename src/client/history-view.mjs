/**
 * Four summary tiles shown above the history table. Labels come from the
 * active locale copy; values fall back to zero before the first response so
 * the panel never renders "undefined" while /history is still pending.
 */
export function historyStatItems(stats, copy) {
  return [
    { key: 'total', label: copy.historyTotal, value: stats?.total ?? 0 },
    { key: 'done', label: copy.historyDone, value: stats?.done ?? 0 },
    { key: 'failed', label: copy.historyFailed, value: stats?.failed ?? 0 },
    { key: 'avg', label: copy.historyAvg, value: formatHistoryAvg(stats?.avgSeconds) },
  ];
}

const pad2 = (n) => String(n).padStart(2, '0');

export const HISTORY_PAGE_SIZE = 25;

/** A calendar day ends at the following local midnight, including DST changes. */
export function historyPath(filters, page) {
  const search = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE), offset: String(page * HISTORY_PAGE_SIZE) });
  for (const [key, value] of Object.entries(filters)) {
    // With a stable project id, the project string is just the filter chip's
    // display label. Older hubs only return a name and still accept project.
    if (!value || (key === 'project' && filters.project_id)) continue;
    if (key === 'from' || key === 'to') {
      const day = new Date(value + 'T00:00:00');
      if (key === 'to') day.setDate(day.getDate() + 1);
      search.set(key, day.toISOString());
    } else search.set(key, value);
  }
  return '/history?' + search;
}

/** "12s" / "1m05s" / "2h05m" — never an unbounded seconds count. */
export function formatHistoryAvg(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s >= 3600) return `${Math.floor(s / 3600)}h${pad2(Math.floor((s % 3600) / 60))}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${pad2(s % 60)}s`;
  return `${s}s`;
}

/** Local calendar day key for `now`, matching historyDayKey. */
export function historyTodayKey(now = new Date()) {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/**
 * Local calendar day key ("YYYY-MM-DD") for a history row timestamp. Rows
 * without a parseable timestamp land in the "unknown" bucket at the end.
 */
export function historyDayKey(iso) {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Group history rows by day, newest day first, preserving row order inside
 * each group. The board expands one day at a time; the default day is today
 * when it has rows, otherwise the newest day that does.
 */
export function groupHistoryByDay(rows) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const day = historyDayKey(row?.startedAt ?? row?.endedAt);
    const list = groups.get(day);
    if (list) list.push(row);
    else groups.set(day, [row]);
  }
  return [...groups.entries()]
    .map(([day, items]) => ({ day, items, count: items.length }))
    .sort((a, b) => {
      if (a.day === 'unknown') return 1;
      if (b.day === 'unknown') return -1;
      return a.day < b.day ? 1 : a.day > b.day ? -1 : 0;
    });
}

/** The day group to expand first: today when present, else the newest day. */
export function defaultHistoryDay(days, now = new Date()) {
  if (!Array.isArray(days) || days.length === 0) return null;
  const today = historyTodayKey(now);
  return days.some((d) => d.day === today) ? today : days[0].day;
}
