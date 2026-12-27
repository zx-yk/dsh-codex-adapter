import { useEffect, useRef, useState } from 'react';
import type { PanelCopy } from './index';
import { jobNoticeChanges, statusInfoOf } from './jobs-view';
import { S } from './styles';

export function canNotifyDesktop() {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

/** Keep the first good snapshot quiet. Track changes even while alerts are off. */
export function JobNotices({ jobs, enabled, desktop, copy }: {
  jobs: any[] | null; enabled: boolean; desktop: boolean; copy: PanelCopy;
}) {
  const [mountedAt] = useState(Date.now);
  const previous = useRef<Map<string, string> | null>(null);
  const [alerts, setAlerts] = useState<any[]>([]);
  useEffect(() => {
    if (!jobs) return;
    const { statuses, changed, continued } = jobNoticeChanges(previous.current, jobs, mountedAt);
    previous.current = statuses;
    if (!enabled) { setAlerts((old) => old.length ? [] : old); return; }
    if (!changed.length && !continued.size) return;
    setAlerts((old) => [...changed, ...old.filter((j) => !continued.has(j.id) && !changed.some((n) => n.id === j.id))]);
    if (desktop && canNotifyDesktop() && (document.hidden || !document.hasFocus())) {
      for (const job of changed) {
        try {
          new Notification(`DSH · ${statusInfoOf(job, copy).label}`, {
            body: job.title || job.id, tag: `dsh-adapter-${job.id}`,
          });
        } catch { /* Some embedded browsers allow only service-worker notifications. */ }
      }
    }
  }, [jobs, enabled, desktop, copy, mountedAt]);

  useEffect(() => {
    if (!alerts.length) return;
    const id = setTimeout(() => setAlerts([]), 10_000);
    return () => clearTimeout(id);
  }, [alerts]);

  if (!enabled || !alerts.length) return null;
  return (
    <div role="status" aria-live="polite" style={{ ...S.card, padding: '6px 10px', background: 'Canvas', position: 'sticky', top: 44, zIndex: 5, borderColor: 'rgba(76,141,255,0.35)' }}>
      <div style={{ flex: 1, minWidth: 0, maxHeight: 96, overflowY: 'auto' }}>
        {alerts.map((job) => {
          const info = statusInfoOf(job, copy);
          return (
            <div key={job.id} style={{ ...S.truncate, fontSize: 12 }}>
              <strong style={{ color: info.color }}>{info.label}</strong> · {job.title || job.task || job.id}
            </div>
          );
        })}
      </div>
      <button type="button" aria-label={copy.dismiss} style={{ ...S.btn, border: 0, padding: '2px 6px' }} onClick={() => setAlerts([])}>×</button>
    </div>
  );
}

export function ProjectAttachment({ job, copy, post, onUpdated }: {
  job: any; copy: PanelCopy; post: (path: string, payload: any) => Promise<any>; onUpdated: (job: any) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const project = job.project;
  if (!project) return null;
  if (project.status !== 'failed') {
    return <span style={{ ...S.muted, ...S.truncate }} title={project.path}>
      {project.status === 'pending' ? `${copy.projectPending} · ` : ''}{project.title}
    </span>;
  }
  const retry = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await post(`/jobs/${encodeURIComponent(job.id)}/attach-project`, {});
      if (!result.ok) throw new Error(result.error || result.job?.project?.error || copy.projectFailed);
      onUpdated(result.job);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ ...S.row, gap: 4, whiteSpace: 'normal', fontSize: 11.5, color: '#d97706', overflowWrap: 'anywhere' }}>
      <span>{copy.projectFailed} · {project.title}</span>
      <button type="button" style={{ ...S.btn, padding: '1px 6px', fontSize: 11.5 }} disabled={busy}
        title={copy.projectRetryHint} onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); void retry(); }}>
        {busy ? copy.working : copy.projectRetry}
      </button>
      {(error || project.error) && <span role="status">{error || project.error}</span>}
    </div>
  );
}
