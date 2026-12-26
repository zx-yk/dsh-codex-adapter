import { useEffect, useMemo, useState } from 'react';
import { HISTORY_PAGE_SIZE, historyPath, historyStatItems, historyTodayKey, groupHistoryByDay, defaultHistoryDay } from './history-view.mjs';
import { elapsedOf, statusInfoOf } from './jobs-view';
import { ProjectAttachment } from './job-feedback';
import type { PanelCopy } from './index';
import { S } from './styles';

type GroupBy = 'byProject' | 'byModel' | 'byDay';
type Filters = { q?: string; status?: string; from?: string; to?: string; project?: string; project_id?: string; model?: string };
type PanelProps = {
  active: boolean;
  copy: PanelCopy;
  get: (path: string) => Promise<any>;
  post: (path: string, body: any) => Promise<any>;
};
const number = (n: number) => n == null ? '—' : n.toLocaleString();
const bareButton = { ...S.btn, padding: '2px 4px', border: 'none', textAlign: 'left' as const };
const header = { ...S.tight, fontWeight: 500, opacity: 0.7 };
const numeric = { ...S.tight, ...S.mono, textAlign: 'right' as const };

export function GroupStats({ rows, label, copy, onSelect }: {
  rows: any[]; label: string; copy: PanelCopy; onSelect: (key: string, projectId?: string) => void;
}) {
  const names = new Map<string, number>();
  for (const row of rows) if (row.project_id) names.set(row.key, (names.get(row.key) ?? 0) + 1);
  const rowLabel = (row: any) => names.get(row.key) > 1 ? `${row.key} · ${row.project_path || row.project_id}` : row.key;
  return (
    <>
      <div style={S.muted}>{copy.historyGroupTip}</div>
      <div style={{ overflow: 'auto', maxHeight: 480 }}>
        <table style={{ width: '100%', minWidth: 560, borderCollapse: 'collapse', fontSize: 12 }}>
          <thead style={{ position: 'sticky', top: 0, background: 'Canvas' }}>
            <tr>
              <th style={header}>{label}</th>
              {[copy.historyRuns, copy.historyFailed, copy.historySuccess, copy.historyInput, copy.historyOutput, copy.historyReasoning].map((text) => (
                <th key={text} style={{ ...header, textAlign: 'right' }}>{text}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.project_id ?? row.key}>
                <td style={{ ...S.cell, maxWidth: 240 }}>
                  {row.key === 'unknown' || !row.key ? copy.unknown : (
                    <button type="button" style={{ ...bareButton, color: '#4c8dff', overflowWrap: 'anywhere' }} onClick={() => onSelect(rowLabel(row), row.project_id)}>
                      {rowLabel(row)}
                    </button>
                  )}
                </td>
                <td style={numeric}>{number(row.total)}</td>
                <td style={numeric}>{number(row.failed)}</td>
                <td style={numeric}>{row.total ? (row.done * 100 / row.total).toFixed(1) + '%' : '—'}</td>
                {['input', 'output', 'reasoning'].map((key) => <td style={numeric} key={key}>{number(row.tokens?.[key])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function Corrections({ messages, copy }: { messages: any[]; copy: PanelCopy }) {
  if (!messages?.length) return null;
  return (
    <div style={{ margin: '6px 0 2px 20px', paddingLeft: 10, borderLeft: '2px solid rgba(76,141,255,0.35)' }}>
      <div style={S.muted}>{copy.historyCorrections} · {messages.length}</div>
      {messages.map((entry) => (
        <div key={entry.id} style={{ ...S.row, gap: 6, fontSize: 11.5 }}>
          <time style={S.muted} dateTime={entry.at}>{entry.at ? new Date(entry.at).toLocaleString() : '—'}</time>
          {entry.mode && <strong title={entry.mode}>{copy.messageModes[entry.mode] ?? entry.mode}</strong>}
          <span style={{ color: entry.status === 'delivered' ? '#3fb950' : 'inherit' }}>
            {copy.messageStates[entry.status] ?? entry.status}
          </span>
          <span style={{ overflowWrap: 'anywhere' }}>{entry.summary || entry.id}</span>
        </div>
      ))}
    </div>
  );
}

function HistoryJob({ job, copy, post, onUpdated, openSession, sessionIndex }: {
  job: any; copy: PanelCopy; post: PanelProps['post']; onUpdated: () => void;
  openSession: (sessionId: string) => void; sessionIndex?: number;
}) {
  const [open, setOpen] = useState(false);
  const info = statusInfoOf(job, copy);
  const start = new Date(job.startedAt ?? job.endedAt ?? '');
  const inSession = sessionIndex !== undefined;
  const time = Number.isNaN(start.getTime()) ? '—'
    : inSession ? start.toLocaleString() : start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const model = [job.tier, job.model, job.effort && '@' + job.effort].filter(Boolean).join(' · ');
  return (
    <div style={{ padding: '6px 10px', borderTop: '1px solid rgba(128,128,128,0.14)', fontSize: 12 }}>
      <div style={{ ...S.row, gap: 6, flexWrap: 'nowrap' }}>
        <button type="button" style={{ ...bareButton, flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 7 }}
          aria-expanded={open} onClick={() => setOpen(!open)} title={job.task}>
          <span style={S.muted} aria-hidden="true">{open ? '▾' : '▸'}</span>
          {!inSession && <span style={S.muted}>{time}</span>}
          <span style={{ fontSize: 11.5, color: info.color, whiteSpace: 'nowrap' }}>{info.label}</span>
          <span style={{ ...S.truncate, flex: 1, fontWeight: 500 }}>{job.title || job.task || job.id}</span>
          <span style={{ ...S.muted, ...S.truncate, maxWidth: '32%' }} title={model}>{model}</span>
          <span style={S.mono}>{elapsedOf(job)}</span>
        </button>
        {!inSession && job.sessionId && <button type="button" style={{ ...bareButton, fontSize: 11.5, color: '#4c8dff' }}
          onClick={() => openSession(job.sessionId)}>{copy.historySession}</button>}
      </div>
      <div style={{ ...S.row, marginLeft: 20, fontSize: 11.5 }}>
        {inSession && <>
          <strong>{sessionIndex === 0 && !job.continued_from ? copy.historyFirst : copy.historyFollowUp} · {time}</strong>
          <span style={{ ...S.muted, overflowWrap: 'anywhere' }}>{job.continued_from && `${job.continued_from} → `}{job.id}</span>
        </>}
        {job.project?.status !== 'failed' && job.project && <ProjectAttachment job={job} copy={copy} post={post} onUpdated={onUpdated} />}
        {job.cwd && <span style={{ ...S.truncate, ...S.muted }} title={job.cwd}>{job.cwd}</span>}
      </div>
      {job.project?.status === 'failed' && <ProjectAttachment job={job} copy={copy} post={post} onUpdated={onUpdated} />}
      {inSession && <Corrections messages={job.message_log} copy={copy} />}
      {open && (
        <div style={{ padding: '6px 10px 2px 20px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
          <div style={S.muted}>{[job.id, job.provider, model, job.source].filter(Boolean).join(' · ')}</div>
          {job.cwd && <div style={S.muted}>{copy.historyFolder} · {job.cwd}</div>}
          <div style={S.muted}>Token · {copy.historyInput} {number(job.tokens?.input)} · {copy.historyOutput} {number(job.tokens?.output)} · {copy.historyReasoning} {number(job.tokens?.reasoning)}</div>
          {job.task && <div style={{ marginTop: 5 }}>{job.task}</div>}
          {job.error && <div style={{ color: '#e5484d' }}>{job.error}</div>}
          {job.result && <div style={{ marginTop: 5 }}><strong>{copy.historyResult}</strong>{'\n'}{job.result}</div>}
        </div>
      )}
    </div>
  );
}

export function HistoryPanel({ active, get, post, copy }: PanelProps) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>({});
  const [page, setPage] = useState(0);
  const [groupBy, setGroupBy] = useState<GroupBy | ''>('');
  const [sessionId, setSessionId] = useState('');
  const [sessionPage, setSessionPage] = useState(0);
  const [response, setResponse] = useState<any>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [expandedDay, setExpandedDay] = useState<string | null | undefined>();
  const groups: Record<GroupBy, string> = { byProject: copy.historyProject, byModel: copy.historyModel, byDay: copy.historyDay };
  const currentPage = sessionId ? sessionPage : page;
  const go = sessionId ? setSessionPage : setPage;
  const path = historyPath(sessionId ? { sessionId } : filters, currentPage);
  const changeFilters = (changes: Filters) => { setFilters((old) => ({ ...old, ...changes })); setPage(0); };
  const reset = () => { setQuery(''); setFilters({}); setPage(0); };
  const refresh = () => setReload((n) => n + 1);
  const filtered = Object.values(filters).some(Boolean);

  useEffect(() => {
    if (query.trim() === (filters.q || '')) return;
    const timer = setTimeout(() => changeFilters({ q: query.trim() }), 280);
    return () => clearTimeout(timer);
  }, [query, filters.q]);

  // Only the active tab reads history. An earlier response cannot replace
  // results for a newer search, page, or session.
  useEffect(() => {
    if (!active) return;
    let current = true;
    setError('');
    setResponse(null);
    get(path).then((result) => {
      if (!current) return;
      if (!result.ok) throw new Error(result.error || copy.historyLoadFailed);
      const lastPage = Math.max(0, Math.ceil(result.total / HISTORY_PAGE_SIZE) - 1);
      if (currentPage > lastPage) { go(lastPage); return; }
      setResponse(result);
      setExpandedDay(undefined);
    }).catch((e) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [active, get, path, reload, copy, currentPage, go]);

  const days = useMemo(() => groupHistoryByDay(response?.records), [response]);
  if (!active) return null;
  const stats = response?.stats;
  const loading = !error && !response;
  const pages = Math.ceil(response?.total / HISTORY_PAGE_SIZE);
  const pager = pages > 1 && !groupBy && (
    <div style={{ ...S.row, justifyContent: 'flex-end' }}>
      <button type="button" style={{ ...S.btn, opacity: currentPage ? 1 : 0.45 }} disabled={!currentPage}
        onClick={() => go(currentPage - 1)}>{copy.historyPrev}</button>
      <span style={S.muted}>{copy.historyPage(currentPage + 1, pages, response.total)}</span>
      <button type="button" style={{ ...S.btn, opacity: currentPage + 1 < pages ? 1 : 0.45 }} disabled={currentPage + 1 >= pages}
        onClick={() => go(currentPage + 1)}>{copy.historyNext}</button>
    </div>
  );
  const openSession = (id: string) => { setSessionPage(0); setSessionId(id); };
  const renderJob = (job: any, index?: number) => (
    <HistoryJob key={job.id} job={job} copy={copy} post={post} onUpdated={refresh} openSession={openSession} sessionIndex={index} />
  );
  const selectGroup = (key: string, projectId?: string) => {
    changeFilters(groupBy === 'byDay' ? { from: key, to: key } : groupBy === 'byProject' ? { project: key, project_id: projectId } : { model: key });
    setGroupBy('');
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} aria-busy={loading}>
      {sessionId ? (
        <div style={S.row}>
          <button type="button" style={S.btn} onClick={() => setSessionId('')}>← {copy.historyBack}</button>
          <strong>{copy.historyChain}</strong>
          <span style={{ ...S.muted, ...S.truncate }}>{sessionId}</span>
        </div>
      ) : (
        <>
          <div style={S.row}>
            <input type="search" value={query} aria-label={copy.historyQuery} placeholder={copy.historyQuery}
              onChange={(e) => setQuery(e.target.value)} style={{ ...S.input, flex: '1 1 248px', minWidth: 0, padding: '5px 8px' }} />
            <input type="date" aria-label={copy.historyFrom} title={copy.historyFrom} value={filters.from || ''} max={filters.to}
              style={S.input} onChange={(e) => changeFilters({ from: e.target.value })} />
            <span style={S.muted}>–</span>
            <input type="date" aria-label={copy.historyTo} title={copy.historyTo} value={filters.to || ''} min={filters.from}
              style={S.input} onChange={(e) => changeFilters({ to: e.target.value })} />
            <label style={{ ...S.row, gap: 3, fontSize: 12 }}>
              <input type="checkbox" checked={filters.status === 'failed'}
                onChange={(e) => changeFilters({ status: e.target.checked ? 'failed' : '' })} />{copy.historyFailures}
            </label>
            {(filtered || query) && <button type="button" style={S.btn} onClick={reset}>{copy.historyReset}</button>}
            {(['project', 'model'] as const).map((key) => filters[key] && (
              <button key={key} type="button" style={S.btn} onClick={() => changeFilters(key === 'project' ? { project: '', project_id: '' } : { model: '' })}>
                {key === 'model' ? copy.historyModel : copy.historyProject} · {filters[key]} ×
              </button>
            ))}
          </div>
          <div style={S.row}>
            {(['', 'byProject', 'byModel', 'byDay'] as const).map((key) => (
              <button type="button" key={key} aria-pressed={groupBy === key} style={{
                ...S.btn, borderColor: 'transparent', background: groupBy === key ? 'rgba(76,141,255,0.14)' : 'transparent',
                color: groupBy === key ? '#4c8dff' : 'inherit',
              }} onClick={() => setGroupBy(key)}>{key ? groups[key] : copy.historyJobs}</button>
            ))}
          </div>
        </>
      )}
      <div style={S.row}>
        {stats && (
          <div style={S.statGrid} role="status">
            {historyStatItems(stats, copy).map(({ key, label, value }) => (
              <div key={key} style={S.stat}><span style={S.statLabel}>{label}</span><strong style={S.statValue}>{value}</strong></div>
            ))}
          </div>
        )}
        <span style={{ flex: 1 }} />
        {pager}
        <button type="button" style={S.btn} disabled={loading} onClick={refresh}>{loading ? copy.loading : copy.historyRefresh}</button>
      </div>
      {error ? <div style={S.alert} role="alert">{copy.historyLoadFailed} · {error}</div> : loading ? null : response.total === 0 ? (
        <div style={S.emptyBox}>
          <div style={S.emptyTitle}>{sessionId || filtered ? copy.historyNoMatch : copy.historyEmpty}</div>
          {!sessionId && !filtered && <div style={S.emptyHint}>{copy.historyEmptyHint}</div>}
        </div>
      ) : groupBy ? (
        stats?.[groupBy] ? <GroupStats rows={stats[groupBy]} label={groups[groupBy]} copy={copy} onSelect={selectGroup} />
          : <div role="alert" style={S.alert}>{copy.staleHub}</div>
      ) : sessionId ? (
        <div>{response.records.map((job: any, i: number) => renderJob(job, currentPage * HISTORY_PAGE_SIZE + i))}</div>
      ) : days.map(({ day, items, count }) => {
        const open = day === (expandedDay === undefined ? defaultHistoryDay(days) : expandedDay);
        return (
          <div key={day} style={{ border: '1px solid rgba(128,128,128,0.16)', borderRadius: 10, overflow: 'hidden' }}>
            <button type="button" aria-expanded={open} onClick={() => setExpandedDay(open ? null : day)}
              style={{ ...S.row, ...bareButton, width: '100%', padding: '8px 12px', background: 'rgba(128,128,128,0.05)' }}>
              <span aria-hidden="true">{open ? '▾' : '▸'}</span>
              <strong>{day === 'unknown' ? copy.historyUnknownDay : day === historyTodayKey() ? `${copy.historyToday} · ${day}` : day}</strong>
              <span style={S.muted}>{copy.historyDayCount(count)}</span>
            </button>
            {open && items.map((job) => renderJob(job))}
          </div>
        );
      })}
      {response?.records.length > 8 && pager}
    </div>
  );
}
