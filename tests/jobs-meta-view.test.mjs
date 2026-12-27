// P0/P1/P2 metadata renderers in jobs-view.ts: budget cap summary, role /
// worktree / changed-files chips and the delivery-ledger summary. Pure
// functions, bundled with esbuild like verify-wpc10-client.mjs does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'dsh-adapter-jobs-meta-'));
await build({
  entryPoints: [join(ROOT, 'src', 'client', 'jobs-view.ts')],
  bundle: true, platform: 'node', format: 'esm',
  outfile: join(tmp, 'jobs-view.mjs'), logLevel: 'silent',
});
const view = await import(pathToFileURL(join(tmp, 'jobs-view.mjs')).href);
test.after(() => rmSync(tmp, { recursive: true, force: true }));

test('budgetSummary renders the caps that are set, in a stable order', () => {
  assert.equal(view.budgetSummary(undefined), '');
  assert.equal(view.budgetSummary({}), '');
  assert.equal(view.budgetSummary({ tokens: 5000, tool_calls: 12, max_steps: 4 }), '5000 tok · 12 calls · 4 steps');
  assert.equal(view.budgetSummary({ tokens: 100 }), '100 tok');
  assert.equal(view.budgetSummary({ max_steps: 2 }), '2 steps');
  assert.equal(view.budgetSummary({ tokens: 0 }), '');
});

test('jobMetaChips surfaces reviewer, worktree branch and changed-file count', () => {
  assert.deepEqual(view.jobMetaChips({}), []);
  assert.deepEqual(view.jobMetaChips({ role: 'developer' }), []);
  assert.deepEqual(view.jobMetaChips({ role: 'reviewer' }), ['reviewer']);
  assert.deepEqual(view.jobMetaChips({ worktree: { branch: 'dsh/x', path: '/tmp/x' } }), ['wt:dsh/x']);
  assert.deepEqual(view.jobMetaChips({ changed_files: { files: [{ path: 'a' }, { path: 'b' }] } }), ['2 files']);
  assert.deepEqual(
    view.jobMetaChips({ role: 'reviewer', worktree: { branch: 'dsh/x' }, changed_files: { files: [{ path: 'a' }] } }),
    ['reviewer', 'wt:dsh/x', '1 file'],
  );
  assert.deepEqual(
    view.jobMetaChips({ role: 'reviewer', worktree: { branch: 'dsh/x' }, changed_files: { files: [{ path: 'a' }] } }, 'zh'),
    ['只读复查', '工作树 dsh/x', '1 个文件'],
  );
});

test('changedFileCount reads the workspaceChanges summary', () => {
  assert.equal(view.changedFileCount({}), 0);
  assert.equal(view.changedFileCount({ changed_files: {} }), 0);
  assert.equal(view.changedFileCount({ changed_files: { files: [] } }), 0);
  assert.equal(view.changedFileCount({ changed_files: { files: [{}, {}, {}] } }), 3);
});

test('messageLedgerSummary reports delivered / pending / refused counts', () => {
  assert.equal(view.messageLedgerSummary({}), '');
  assert.equal(view.messageLedgerSummary({ messages: { delivered: 0, pending: 0, refused: 0 } }), '');
  assert.equal(view.messageLedgerSummary({ messages: { delivered: 2, pending: 1, refused: 0 } }), '2 delivered · 1 pending · 0 refused');
});
