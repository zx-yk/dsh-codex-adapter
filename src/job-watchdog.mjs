// A hub job is a DSH agent session. Some tool paths can wait forever (a PTC
// REPL evaluation whose nested await never settles is the case we measured),
// and the agent loop has no deadline of its own. These two rules are the
// safety net: a hard runtime cap and a no-progress cap, both evaluated
// independently of what the tool is doing.

import { costBudgetProblem } from './cost-budget.mjs';

export const DEFAULT_STALL_SECONDS = 600;

/**
 * Why a running job should be stopped, or null.
 * @param {{status?: string, lastEventAt?: string|null, startedAt?: string|null, deadlineAt?: string|null, timeoutSeconds?: number|null}} job
 * @param {number} now
 * @param {number} stallSeconds
 */
export function jobProblem(job, now, stallSeconds = DEFAULT_STALL_SECONDS) {
  if (!job || job.status !== 'running') return null;
  const deadline = job.deadlineAt ? Date.parse(job.deadlineAt) : NaN;
  if (Number.isFinite(deadline) && now >= deadline) {
    return { kind: 'timeout', reason: `timed out after ${job.timeoutSeconds ?? Math.round((deadline - Date.parse(job.startedAt ?? '')) / 1000)}s` };
  }
  const last = Date.parse(job.lastEventAt ?? job.startedAt ?? '');
  if (!Number.isFinite(last)) return null;
  const quiet = Math.round((now - last) / 1000);
  if (quiet >= stallSeconds) {
    return { kind: 'stall', reason: `stalled: no session events for ${quiet}s (last tool: ${job.currentTool ?? 'none'})` };
  }
  return null;
}

/**
 * Budget rules, evaluated alongside the time/stall rules above. A worker that
 * loops tool calls or burns tokens without hitting the stall window can still
 * consume an unbounded amount of quota; these caps stop it on the event that
 * crosses the line. Zero/undefined means "no cap" so existing deployments are
 * unchanged.
 *
 * @param {{status?: string, tokens?: {input?: number, output?: number, reasoning?: number}, toolCalls?: number, step?: number, budget?: {tokens?: number, tool_calls?: number, max_steps?: number}}} job
 * @returns {{kind: string, reason: string} | null}
 */
export function budgetProblem(job, prices) {
  if (!job || job.status !== 'running') return null;
  const budget = job.budget ?? {};
  const tokensCap = Number(budget.tokens) > 0 ? Number(budget.tokens) : 0;
  const callsCap = Number(budget.tool_calls) > 0 ? Number(budget.tool_calls) : 0;
  const stepsCap = Number(budget.max_steps) > 0 ? Number(budget.max_steps) : 0;
  const t = job.tokens ?? {};
  const usedTokens = (Number(t.input) || 0) + (Number(t.output) || 0);
  if (tokensCap > 0 && usedTokens >= tokensCap) {
    return { kind: 'budget', reason: `token budget exceeded: ${usedTokens} of ${tokensCap} tokens used` };
  }
  if (callsCap > 0 && (Number(job.toolCalls) || 0) >= callsCap) {
    return { kind: 'budget', reason: `tool-call budget exceeded: ${job.toolCalls} of ${callsCap} tool calls` };
  }
  if (stepsCap > 0 && (Number(job.step) || 0) >= stepsCap) {
    return { kind: 'budget', reason: `step budget exceeded: ${job.step} of ${stepsCap} steps` };
  }
  const cost = costBudgetProblem(job, prices);
  if (cost) return cost;
  return null;
}

/** How long a running job has been quiet, in seconds (null when unknown). */
export function quietSeconds(job, now = Date.now()) {
  const last = Date.parse(job?.lastEventAt ?? job?.startedAt ?? '');
  if (!Number.isFinite(last)) return null;
  return Math.max(0, Math.round((now - last) / 1000));
}
