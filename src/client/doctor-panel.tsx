import { useState } from 'react';
import { compareSemver } from '../semver.mjs';
import type { PanelCopy } from './index';
import { S } from './styles';

export function updateState(info: any) {
  if (info?.ok === false) return 'failed';
  const order = compareSemver(info?.current, info?.latest);
  if (order === null) return 'unknown';
  return order > 0 ? 'ahead' : order === 0 ? 'current' : 'available';
}

export function DoctorReport({ report, copy }: { report: any; copy: PanelCopy }) {
  const { versions = {}, bindings, providers } = report;
  const mcp = versions.mcp ?? [];
  const differs = (version: string) => (compareSemver(versions.installed, version) ?? 0) !== 0;
  const connection = report.hub_reachable === true ? copy.doctorConnected
    : report.hub_reachable === false ? copy.doctorDisconnected : copy.unknown;
  const token = report.hub_token_configured === true ? copy.keySet
    : report.hub_token_configured === false ? copy.doctorNoToken : copy.unknown;
  const versionsToShow = [
    [copy.doctorDisk, versions.installed], [copy.doctorHub, versions.hub],
    [copy.doctorMcp, mcp.join(', ')], [copy.doctorLatest, versions.latest],
  ];
  return (
    <div style={S.block}>
      <div style={{ ...S.blockGrid, gridTemplateColumns: 'repeat(auto-fit, minmax(132px, 1fr))' }}>
        {versionsToShow.map(([label, version]) => (
          <div key={label}>
            <div style={S.muted}>{label}</div>
            <strong style={S.mono}>{version || copy.unknown}</strong>
          </div>
        ))}
      </div>
      {differs(versions.hub) && <div style={{ color: '#d97706' }}>{copy.doctorHubRestart}</div>}
      {mcp.some(differs) && <div style={{ color: '#d97706' }}>{copy.doctorMcpRestart}</div>}
      <div style={{ ...S.row, fontSize: 12, overflowWrap: 'anywhere' }}>
        <strong>{copy.doctorConnection}</strong>
        <span>{connection} · {report.hub_url || copy.unknown}</span>
        <span style={S.muted}>{copy.mode} · {report.mode || copy.unknown}</span>
        <span style={S.muted}>{copy.doctorToken} · {token}</span>
        <span style={S.muted}>{copy.doctorHost} · {report.host?.version || copy.unknown}</span>
      </div>
      <div style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
        <strong>{copy.doctorRoute}</strong>
        {['flash', 'pro'].map((tier) => {
          const binding = bindings?.[tier];
          const availability = binding?.availability ?? 'unknown';
          return (
            <div key={tier} style={S.row}>
              <span style={{ ...S.mono, width: 44 }}>{tier}</span>
              <span>{binding?.provider || copy.unknown} / {binding?.model || copy.unknown}</span>
              <span style={{ ...S.muted, color: availability === 'missing' ? '#d97706' : 'inherit' }}>
                {copy.modelAvailability[availability]}
              </span>
              {binding?.provider && providers?.length > 0 && !providers.includes(binding.provider) && (
                <span style={{ color: '#d97706' }}>{copy.doctorUnlisted}</span>
              )}
            </div>
          );
        })}
        <div style={S.settingDesc}>{copy.doctorProviders} · {providers?.join(', ') || copy.unknown}</div>
      </div>
    </div>
  );
}

export function DoctorPanel({ get, copy, onVersions }: {
  get: (path: string) => Promise<any>; copy: PanelCopy; onVersions: (versions: { current: string; latest: string }) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<any>(null);
  const run = async () => {
    setBusy(true);
    setReport(null);
    setError('');
    try {
      const result = await get('/doctor');
      if (!result.ok) throw new Error(result.error || copy.doctorFailed);
      setReport(result);
      if (result.versions?.latest) onVersions({ current: result.versions.installed, latest: result.versions.latest });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div style={S.row}>
        <button type="button" style={S.btn} disabled={busy} onClick={run}>{busy ? copy.working : copy.doctor}</button>
        <span style={S.muted}>{copy.doctorTip}</span>
        {report && <button type="button" style={S.btn} onClick={() => setReport(null)}>{copy.collapse}</button>}
      </div>
      {error && <div role="alert" style={S.alert}>{copy.doctorFailed} · {error}</div>}
      {report && <DoctorReport report={report} copy={copy} />}
    </>
  );
}
