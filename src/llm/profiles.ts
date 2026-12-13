export interface Profile {
  model: string;
  ctxTarget: number;
  /** The output limit to start at. Reasoning models think inside it, so the client raises it when replies get cut off. */
  maxOutput: number;
  /** The highest the client raises the output limit to. */
  maxOutputCeiling: number;
  /** Hidden-reasoning tokens allowed per reply; the server then closes the thinking block. -1 means no cap. */
  thinkBudget: number;
  /** Unset: the request carries no temperature and the server uses the model's own sampling defaults, as claude-code does. */
  temperature?: number;
  timeoutMs: number;
  chatTemplateKwargs?: Record<string, unknown>;
  toolMode: 'native' | 'text';
  /** US dollars per million tokens, when a price is known; unset means no cost is ever quoted for this model. */
  cost?: { input: number; output: number; cacheRead?: number };
}

const DEFAULT: Omit<Profile, 'model'> = {
  ctxTarget: 8000,
  maxOutput: 8192,
  maxOutputCeiling: 16384,
  thinkBudget: 3072,
  timeoutMs: 180_000,
  toolMode: 'native',
};

// Later entries win. The router swaps models, so large ones need time to load.
const OVERRIDES: Array<[RegExp, Partial<Profile>]> = [
  [/^gemma/i, { chatTemplateKwargs: { enable_thinking: false } }],
  [/qwen3\.6-35b/i, { timeoutMs: 300_000 }],
  [/27b|31b/i, { timeoutMs: 600_000 }],
  // Large models handle long context well; trimming history at 6k made them re-read the same files every few turns.
  [/(?<![\d.])(2[4-9]|[3-9]\d|\d{3})b/i, { ctxTarget: 24_000 }],
];

export function profileFor(model: string): Profile {
  let p: Profile = { model, ...DEFAULT };
  for (const [re, o] of OVERRIDES) if (re.test(model)) p = { ...p, ...o };
  return p;
}

/** ANU_TEMPERATURE pins the sampling temperature (claude-code sends 1.0); unset or invalid keeps the profile's. */
export function withEnvTemperature(p: Profile, env: Record<string, string | undefined>): Profile {
  const raw = env.ANU_TEMPERATURE;
  const t = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(t) && t >= 0 && t <= 2 ? { ...p, temperature: t } : p;
}

/**
 * US dollars for a usage at per-million-token rates; cache hits are part of prompt and billed at cacheRead.
 * Lives here, not in the models layer, because the agent loop prices its own meter line from the profile
 * and must not pull the models facade (whose thinking levels read back into the agent) just for arithmetic.
 */
export function costOf(u: { prompt: number; completion: number; cacheHit?: number }, cost?: { input: number; output: number; cacheRead?: number }): number {
  if (!cost) return 0;
  const hit = Math.min(u.cacheHit ?? 0, u.prompt);
  return ((u.prompt - hit) * cost.input + hit * (cost.cacheRead ?? cost.input) + u.completion * cost.output) / 1_000_000;
}

export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}
