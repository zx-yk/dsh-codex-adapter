// Render the client components against fixed responses without opening DSH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const { outputFiles: [bundle] } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)),
    contents: `
      import { createElement } from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      export { DoctorReport, updateState } from './doctor-panel';
      export { GroupStats, Corrections } from './history-panel';
      export { ProjectAttachment } from './job-feedback';
      export const render = (component, props) => renderToStaticMarkup(createElement(component, props));
    `,
  },
  write: false, format: 'esm', platform: 'browser', bundle: true, jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
});
const { render, DoctorReport, updateState, GroupStats, Corrections, ProjectAttachment } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.contents).toString('base64'));

test('version comparisons distinguish unknown, current, behind, ahead and failed checks', () => {
  assert.equal(updateState({ current: '0.2.38', latest: null, update_available: false }), 'unknown');
  assert.equal(updateState({ current: 'n/a', latest: '0.2.38' }), 'unknown');
  assert.equal(updateState({ current: '0.2.38', latest: '0.2.38' }), 'current');
  assert.equal(updateState({ current: '0.2.38', latest: '0.2.39' }), 'available');
  assert.equal(updateState({ current: '0.2.39', latest: '0.2.38' }), 'ahead');
  assert.equal(updateState({ ok: false }), 'failed');
});

test('diagnostics request restarts only for known version differences', () => {
  const copy = {
    doctorHubRestart: 'restart hub', doctorMcpRestart: 'restart MCP', unknown: 'unknown',
    doctorConnected: 'connected', doctorUnlisted: 'not listed',
    modelAvailability: { available: 'catalog match', missing: 'model missing', unknown: 'catalog unavailable' },
  };
  const show = (report) => render(DoctorReport, { report, copy });
  const missing = show({ versions: { installed: '0.2.39', hub: null, mcp: [] } });
  assert.match(missing, /unknown/);
  assert.match(missing, /catalog unavailable/);
  assert.doesNotMatch(missing, /restart|connected|not listed/);
  const current = show({ versions: { installed: '0.2.39', hub: '0.2.39', mcp: ['0.2.39'] } });
  assert.doesNotMatch(current, /restart/);
  const drift = show({
    versions: { installed: '0.2.39', hub: '0.2.38', mcp: ['0.2.38', '0.2.39'] },
    hub_reachable: true, providers: ['A'], bindings: {
      flash: { provider: 'A', model: 'model2', availability: 'available' },
      pro: { provider: 'B', model: 'model3', availability: 'missing' },
    },
  });
  for (const text of ['restart hub', 'restart MCP', 'connected', 'model3', 'not listed', 'catalog match', 'model missing']) assert.ok(drift.includes(text));
});

test('session corrections show each delivery in order and still read old ledger entries', () => {
  const messages = [
    { id: 'old-id', status: 'queued', at: '2026-12-14T03:05:00Z' },
    { id: 'new-id', status: 'delivered', mode: 'interrupt', at: '2026-12-14T03:06:00Z', summary: 'Check the amended task' },
  ];
  const copy = { messageModes: { interrupt: 'Interrupt' }, messageStates: { queued: 'Pending', delivered: 'Delivered' } };
  const html = render(Corrections, { messages, copy });
  assert.match(html, /Pending.*old-id.*Interrupt.*Delivered.*Check the amended task/);
  assert.equal(render(Corrections, { messages: [], copy }), '');
});

test('group totals use all runs for the success rate and include all three token columns', () => {
  const rows = [{ key: 'Workspace', done: 3, failed: 1, total: 5, tokens: { input: 270, output: 95, reasoning: 64 } }];
  const html = render(GroupStats, { rows, label: 'Project', copy: {} });
  for (const text of ['Workspace', '60.0%', '270', '95', '64']) assert.ok(html.includes(text));
});

test('matching project names are distinguished by their paths in the history table', () => {
  const rows = [
    { key: 'api', project_id: 'p1', project_path: '/a/api' },
    { key: 'api', project_id: 'p2', project_path: '/b/api' },
    { key: 'unique', project_id: 'p3', project_path: '/c/unique' },
  ];
  const html = render(GroupStats, { rows, label: 'Project', copy: {} });
  assert.match(html, /api · \/a\/api/);
  assert.match(html, /api · \/b\/api/);
  assert.doesNotMatch(html, /\/c\/unique/);
});

test('only a failed project association shows the retry action', () => {
  const show = (status) => render(ProjectAttachment, {
    job: { project: { status, title: 'Shared' } }, copy: { projectRetry: 'Retry link' },
  });
  assert.match(show('failed'), /Retry link/);
  assert.doesNotMatch(show('pending'), /Retry link/);
  assert.doesNotMatch(show('attached'), /Retry link/);
});
