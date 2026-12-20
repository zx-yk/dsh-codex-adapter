// Capability gates for role / isolation / budget on dispatches.
//
// role=reviewer is enforced by the DSH host read-only sandbox + tool mask, which
// only exists in hub mode; standalone and external CLI dispatches must refuse it
// rather than silently run a writer. allow_concurrent_cwd is read-only fan-out and
// requires role=reviewer. CLI workers also refuse isolation=worktree and budget.

import test from 'node:test';
import assert from 'node:assert/strict';
import { roleProblem, cliOptionProblem } from '../src/dispatch-policy.mjs';

test('a developer with allow_concurrent_cwd is refused', () => {
  const p = roleProblem({ role: undefined, allow_concurrent_cwd: true, backend: 'hub' });
  assert.match(p, /allow_concurrent_cwd is read-only fan-out/);
  assert.match(p, /role="reviewer"/);
});

test('a reviewer with allow_concurrent_cwd is allowed in hub mode', () => {
  assert.equal(roleProblem({ role: 'reviewer', allow_concurrent_cwd: true, backend: 'hub' }), null);
});

test('a reviewer is refused outside hub mode', () => {
  assert.match(roleProblem({ role: 'reviewer', backend: 'standalone' }), /only supported in hub mode/);
  assert.match(roleProblem({ role: 'reviewer', backend: 'cli' }), /only supported in hub mode/);
});

test('a plain developer dispatch is allowed everywhere', () => {
  assert.equal(roleProblem({ role: 'developer', backend: 'hub' }), null);
  assert.equal(roleProblem({ role: 'developer', backend: 'standalone' }), null);
  assert.equal(roleProblem({ role: 'developer', backend: 'cli' }), null);
});

test('CLI workers refuse worktree isolation, budget and reviewer', () => {
  assert.equal(cliOptionProblem({ isolation: 'worktree' })?.rejected_by, 'isolation');
  assert.equal(cliOptionProblem({ budget: { tokens: 100 } })?.rejected_by, 'budget');
  assert.equal(cliOptionProblem({ role: 'reviewer' })?.rejected_by, 'role');
  assert.equal(cliOptionProblem({ role: 'developer', isolation: 'shared' }), null);
});

test('a CLI worker with allow_concurrent_cwd is refused even before the role check', () => {
  const p = cliOptionProblem({ role: 'developer', allow_concurrent_cwd: true });
  assert.equal(p?.rejected_by, 'role');
  assert.match(p.error, /allow_concurrent_cwd/);
});
