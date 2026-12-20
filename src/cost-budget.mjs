// USD cost budgeting for worker jobs.
//
// The DSH host reports tokens, not dollars: pricing is provider-specific and
// changes over time, so this module keeps a small configurable price table
// (USD per 1M tokens) and estimates a job's spend from its token counters.
// The estimate is always labelled as an estimate: a missing price yields
// `null`, never a fabricated $0 that would make a cap look satisfied.

/** Built-in list prices, USD per 1M tokens. Override per model in config. */
export const DEFAULT_PRICES = {
  // DeepSeek V4 family (placeholder list prices; override in config when known)
  'deepseek-v4-flash': { input: 0.27, output: 1.10 },
  'deepseek-v4-pro': { input: 1.10, output: 4.40 },
  'deepseek-v4-1-flash-1017': { input: 0.27, output: 1.10 },
};

/** Look up a price for a model id, falling back to a provider-wide entry. */
export function priceFor(model, provider, prices) {
  const table = { ...DEFAULT_PRICES, ...(prices && typeof prices === 'object' ? prices : {}) };
  const key = String(model ?? '').trim();
  const direct = key ? table[key] : undefined;
  if (direct && Number.isFinite(Number(direct.input)) && Number.isFinite(Number(direct.output))) {
    return { input: Number(direct.input), output: Number(direct.output), source: 'model' };
  }
  // Prefix match handles versioned ids such as deepseek-v4-flash-20260101.
  if (key) {
    for (const [id, p] of Object.entries(table)) {
      if (key.startsWith(id) && Number.isFinite(Number(p?.input)) && Number.isFinite(Number(p?.output))) {
        return { input: Number(p.input), output: Number(p.output), source: 'model-prefix' };
      }
    }
  }
  const prov = provider ? table['provider:' + provider] : undefined;
  if (prov && Number.isFinite(Number(prov.input)) && Number.isFinite(Number(prov.output))) {
    return { input: Number(prov.input), output: Number(prov.output), source: 'provider' };
  }
  return null;
}

/**
 * Estimate the USD spend of a job from its token counters.
 * @returns {{usd: number, priced: boolean, input_tokens: number, output_tokens: number} | null}
 *   null when no price is known for the route.
 */
export function estimateCostUsd(job, prices) {
  const t = job?.tokens ?? {};
  const input = Number(t.input) || 0;
  const output = Number(t.output) || 0;
  const price = priceFor(job?.model, job?.provider, prices);
  if (!price) return null;
  const usd = (input / 1_000_000) * price.input + (output / 1_000_000) * price.output;
  return { usd: Math.round(usd * 1e6) / 1e6, priced: true, input_tokens: input, output_tokens: output };
}

/**
 * USD budget rule. `budget.usd` is a positive cap in dollars; a job whose
 * estimated spend reaches it is stopped exactly like a token cap. Unpriced
 * routes never trip the cap (we cannot prove they exceeded it) — the caller
 * reports `priced: false` so the user sees why.
 * @returns {{kind: string, reason: string} | null}
 */
export function costBudgetProblem(job, prices) {
  if (!job || job.status !== 'running') return null;
  const cap = Number(job.budget?.usd);
  if (!(Number.isFinite(cap) && cap > 0)) return null;
  const est = estimateCostUsd(job, prices);
  if (!est) return null;
  if (est.usd >= cap) {
    return { kind: 'budget', reason: `USD budget exceeded: ~$${est.usd.toFixed(4)} of $${cap.toFixed(4)} estimated` };
  }
  return null;
}
