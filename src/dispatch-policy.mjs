// Capability gates for dispatch options.
//
// role="reviewer" is enforced by the DSH host's own read-only sandbox and tool
// mask, which only exists in hub mode. The standalone runtime and external CLI
// profiles have no equivalent, so they must refuse instead of silently running
// a "reviewer" with write access (fail closed). allow_concurrent_cwd is
// documented as read-only fan-out, so it requires the reviewer role that makes
// read-only real; a concurrent developer could corrupt the shared workspace.

/**
 * @param {{role?: string, allow_concurrent_cwd?: boolean, backend?: string}} opts
 * @returns {string | null} a readable refusal, or null when the combination is allowed
 */
export function roleProblem({ role, allow_concurrent_cwd, backend } = {}) {
  if (allow_concurrent_cwd && role !== 'reviewer') {
    return 'allow_concurrent_cwd is read-only fan-out: pass role="reviewer" (a concurrent developer could corrupt the shared workspace)';
  }
  if (role === 'reviewer' && backend !== 'hub') {
    return `role="reviewer" needs the DSH host sandbox and is only supported in hub mode; ${backend ?? 'this'} dispatch cannot enforce read-only`;
  }
  return null;
}

/**
 * External CLI workers (worker="agy"/"grok") run an opaque third-party CLI with
 * its own approval model, so options this adapter can only enforce for DSH
 * sessions must fail closed instead of being silently ignored: no host
 * read-only sandbox (reviewer), no git worktree isolation, no budget cap.
 *
 * @param {{role?: string, allow_concurrent_cwd?: boolean, isolation?: string, budget?: unknown}} opts
 * @returns {{error: string, rejected_by: string} | null}
 */
export function cliOptionProblem({ role, allow_concurrent_cwd, isolation, budget } = {}) {
  const roleRefusal = roleProblem({ role, allow_concurrent_cwd, backend: 'cli' });
  if (roleRefusal) return { error: roleRefusal, rejected_by: 'role' };
  if (isolation === 'worktree') {
    return { error: 'isolation="worktree" is not supported for external CLI workers (worker=...); use a DSH hub dispatch for worktree isolation', rejected_by: 'isolation' };
  }
  if (budget !== undefined) {
    return { error: 'budget is not supported for external CLI workers (worker=...); use a DSH hub or standalone dispatch for budget caps', rejected_by: 'budget' };
  }
  return null;
}
