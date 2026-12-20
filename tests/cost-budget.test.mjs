import test from 'node:test';
import assert from 'node:assert/strict';
import { priceFor, estimateCostUsd, costBudgetProblem, DEFAULT_PRICES } from '../src/cost-budget.mjs';
import { budgetProblem } from '../src/job-watchdog.mjs';

test('priceFor resolves exact model, versioned prefix and provider fallback', () => {
  assert.equal(priceFor('deepseek-v4-flash').input, DEFAULT_PRICES['deepseek-v4-flash'].input);
  assert.equal(priceFor('deepseek-v4-flash-20260101').source, 'model-prefix');
  const p = priceFor('mystery', 'acme', { 'provider:acme': { input: 1, output: 2 } });
  assert.deepEqual(p, { input: 1, output: 2, source: 'provider' });
  assert.equal(priceFor('mystery', 'nope'), null);
});

test('estimateCostUsd returns null for an unpriced route, never a fake zero', () => {
  assert.equal(estimateCostUsd({ model: 'unknown-model', provider: 'x', tokens: { input: 1000, output: 500 } }), null);
  const est = estimateCostUsd({ model: 'deepseek-v4-flash', tokens: { input: 1_000_000, output: 1_000_000 } });
  assert.equal(est.priced, true);
  assert.equal(est.usd, DEFAULT_PRICES['deepseek-v4-flash'].input + DEFAULT_PRICES['deepseek-v4-flash'].output);
});

test('costBudgetProblem trips only when an estimated price crosses the USD cap', () => {
  const job = { status: 'running', model: 'deepseek-v4-flash', budget: { usd: 0.001 }, tokens: { input: 5000, output: 1000 } };
  const hit = costBudgetProblem(job);
  assert.equal(hit.kind, 'budget');
  assert.match(hit.reason, /USD budget exceeded/);
  assert.equal(costBudgetProblem({ ...job, budget: { usd: 100 } }), null);
  assert.equal(costBudgetProblem({ ...job, model: 'unpriced' }), null);
  assert.equal(costBudgetProblem({ ...job, status: 'done' }), null);
});

test('budgetProblem enforces the USD cap alongside token/tool/step caps', () => {
  const job = { status: 'running', model: 'deepseek-v4-flash', budget: { usd: 0.0001 }, tokens: { input: 1000, output: 1000 } };
  assert.match(budgetProblem(job).reason, /USD budget exceeded/);
});
