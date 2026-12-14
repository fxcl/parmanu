/**
 * The context window of one server slot, measured rather than assumed: a 27B can take 252k tokens, but most
 * machines serve it at 32k–200k, and llama.cpp's `-np N` splits ctx-size between N slots.
 */
export interface Window {
  tokens: number;
  source: 'env' | 'props' | 'models' | 'default';
  /** Parallel slots on the server, when it says; a second slot lets parmanu race whole-file samples against the agent. */
  slots?: number;
}

export const DEFAULT_WINDOW = 32_768;

type Fetch = typeof fetch;

const origin = (baseUrl: string) => baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');

/** Reads `--ctx-size` and `--parallel` from the router's launch arguments for this model. */
export function windowFromArgs(args: string[]): number | null {
  const val = (...flags: string[]) => {
    for (const flag of flags) {
      const i = args.indexOf(flag);
      if (i >= 0) return Number(args[i + 1]);
      const eq = args.find((a) => a.startsWith(`${flag}=`));
      if (eq) return Number(eq.slice(flag.length + 1));
    }
    return NaN;
  };
  const ctx = val('--ctx-size', '-c');
  if (!(ctx > 0)) return null;
  const np = val('--parallel', '-np');
  return Math.floor(ctx / (np > 0 ? np : 1));
}

async function getJson(f: Fetch, url: string, apiKey?: string): Promise<any> {
  const res = await f(url, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(600_000), // /props may load the model first
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function detectWindow(
  baseUrl: string,
  model: string,
  apiKey: string | undefined,
  env: Record<string, string | undefined>,
  f: Fetch = fetch,
): Promise<Window> {
  const forced = Number(env.ANU_CTX);
  if (forced > 0) return { tokens: Math.floor(forced), source: 'env' };
  const o = origin(baseUrl);
  try {
    const d = await getJson(f, `${o}/props?model=${encodeURIComponent(model)}`, apiKey);
    const n = Number(d?.default_generation_settings?.n_ctx);
    const slots = Number(d?.total_slots);
    if (n > 0) return { tokens: n, source: 'props', ...(slots > 0 ? { slots } : {}) };
  } catch {
    /* not llama.cpp, or no /props: try the model list */
  }
  try {
    const d = await getJson(f, `${o}/models`, apiKey);
    const m = (d?.data ?? []).find((x: any) => x?.id === model);
    const n = Array.isArray(m?.status?.args) ? windowFromArgs(m.status.args.map(String)) : null;
    const args: string[] = Array.isArray(m?.status?.args) ? m.status.args.map(String) : [];
    const i = args.findIndex((a) => a === '--parallel' || a === '-np');
    const slots = i >= 0 ? Number(args[i + 1]) : NaN;
    if (n) return { tokens: n, source: 'models', ...(slots > 0 ? { slots } : {}) };
  } catch {
    /* fall through */
  }
  return { tokens: DEFAULT_WINDOW, source: 'default' };
}

export interface Budget {
  window: number;
  /** Output tokens kept free for the reply, thinking included. */
  reserve: number;
  /** Compact at the next natural break above this many prompt tokens. */
  soft: number;
  /** Compact before the next request above this many prompt tokens, wherever the run is. */
  hard: number;
  /** The largest a single tool result may be. */
  toolOutput: number;
}

export function budgetFor(window: number, maxOutput = 16_384): Budget {
  const reserve = Math.min(maxOutput, Math.floor(window * 0.2));
  const hard = Math.min(Math.floor(window * 0.85), window - reserve);
  const soft = Math.min(Math.floor(window * 0.7), hard);
  const toolOutput = Math.max(1_000, Math.min(8_000, Math.floor(window * 0.06)));
  return { window, reserve, soft, hard, toolOutput };
}
