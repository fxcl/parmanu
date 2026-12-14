/**
 * What the provider clients may say about a failed request, kept apart from either wire format: a URL without what a
 * key can hide in, a network failure in words, and the body of a failed response, which is read to tell the failures
 * apart and never quoted (error messages reach the model). Only the body is read by both clients today; how much of
 * it is looked at is the caller's decision. The classification itself lives in errors.ts; the retry loops stay with
 * each provider's wire format.
 */

const LOOPBACK = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)([/:]|$)/i;

/** The base URL as it may appear in an error message: without the user info or query, where a key can hide. */
export function shownUrl(baseUrl: string): string {
  return baseUrl.replace(/\/\/[^/]*@/, '//').replace(/[?#].*$/, '');
}

/**
 * Sent as User-Agent on model calls, model listing and catalog sync: some gateways reject requests whose UA
 * they do not recognise, and paths that say different UAs are a common way to trip them (the model path
 * worked while the catalog path did not).
 */
export const USER_AGENT = 'parmanu';

/**
 * A network failure in words. Bun reports a refused connection as a plain Error, so the name alone tells the reader
 * nothing; on this machine a refusal means that no model server was started at that address.
 */
export function networkFailure(e: { name?: string; code?: unknown }, baseUrl: string): string {
  // A DOMException's code is a legacy number (23 for a timeout), so only a string code is worth showing.
  const code = typeof e.code === 'string' ? e.code : undefined;
  if (code === 'ConnectionRefused' && LOOPBACK.test(baseUrl)) {
    return `nothing is listening at ${shownUrl(baseUrl)} (the connection was refused); start the model server there or check --base-url`;
  }
  return code ?? e.name ?? 'network error';
}

/** The loopback test networkFailure already uses, exported for the retry loops' local-refusal cap. */
export const isLoopbackUrl = (baseUrl: string): boolean => LOOPBACK.test(baseUrl);

/**
 * Loopback endpoints bypass any system HTTP proxy: a proxy in the environment would otherwise swallow
 * (or fail) traffic meant for a local llama.cpp or gateway on this machine. Bun's fetch honours
 * NO_PROXY, so the loopback names are added to it once, preserving whatever is already there.
 */
export function ensureLoopbackProxyBypass(baseUrl: string, env: Record<string, string | undefined> = process.env): boolean {
  if (!isLoopbackUrl(baseUrl)) return false;
  let host = 'localhost';
  try {
    host = new URL(baseUrl).hostname || 'localhost';
  } catch {
    /* the loopback regex already matched; keep the default name */
  }
  const names = [...new Set([host, 'localhost', '127.0.0.1', '::1'])];
  for (const key of ['NO_PROXY', 'no_proxy'] as const) {
    const cur = (env[key] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const merged = [...new Set([...cur, ...names])];
    if (merged.length !== cur.length) env[key] = merged.join(',');
  }
  return true;
}

/** True when a fetch failed because nothing listened. Bun reports it as a ConnectionRefused code; other runtimes as ECONNREFUSED. */
export function isConnectionRefused(e: unknown): boolean {
  const o = e as { code?: unknown; name?: string; message?: string } | null;
  return o?.code === 'ConnectionRefused' || o?.code === 'ECONNREFUSED' || o?.name === 'ConnectionRefused' || /ECONNREFUSED|connection refused/i.test(o?.message ?? '');
}

/** A Retry-After header in milliseconds: whole seconds or an HTTP date, capped so one header cannot park a run. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  const raw = headers.get('retry-after');
  if (raw === null) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, Math.min(at - now, 60_000)) : null;
}

/** The default ceiling on time spent waiting between retries of one request; ANU_RETRY_WAIT_MS overrides it. */
export const DEFAULT_RETRY_WAIT_MS = 120_000;

export function retryWaitBudgetMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.ANU_RETRY_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETRY_WAIT_MS;
}

/**
 * Paces the retries of one request: exponential backoff with ±10% jitter, a server's Retry-After when it gave
 * one, and a total waiting budget kept apart from the turn's wall clock. `wait` returns false when the next
 * wait would spend past the budget, so the caller stops instead of parking the run. Streamed partials already
 * sent downstream cannot be withdrawn when a retry resends the whole request; non-streamed replies can.
 */
export class RetryWaiter {
  private spent = 0;

  constructor(
    private budgetMs: number,
    private random: () => number = Math.random,
    private sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
  ) {}

  /** Waits before retry `attempt` (1-based). Returns false without waiting when the budget is spent. */
  async wait(attempt: number, baseMs: number, afterMs: number | null = null): Promise<boolean> {
    const backoff = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), 60_000);
    const planned = afterMs ?? Math.round(backoff * (0.9 + this.random() * 0.2));
    if (this.spent + planned > this.budgetMs) return false;
    this.spent += planned;
    if (planned > 0) await this.sleep(planned);
    return true;
  }
}

/**
 * The start of a failed response's body, at most `limit` bytes of it. It is read to classify the failure and never
 * quoted: error messages reach the model. Read through a reader where there is one, so a body without an end is
 * not held whole in memory just to look at its start.
 */
export async function bodyText(res: Response, limit = 4096): Promise<string> {
  let reader;
  try {
    reader = res.body?.getReader();
  } catch {
    reader = undefined;
  }
  if (!reader) {
    try {
      // No reader to stop early with: the body is already in hand, so only the returned text is bounded.
      return (await res.text()).slice(0, limit);
    } catch {
      return '';
    }
  }
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const slice = value.subarray(0, limit - total);
      // Streaming decode: a character split by a chunk (or by the limit) is held until the rest of it arrives.
      text += decoder.decode(slice, { stream: true });
      total += slice.length;
    }
    text += decoder.decode();
  } catch {
    // What was read before the stream failed still classifies the failure; the finally cancels the rest.
  } finally {
    // Stop a body that goes on past the limit (or failed) instead of leaving its stream and connection held.
    try {
      await reader.cancel();
    } catch {
      /* already closed or errored */
    }
    reader.releaseLock();
  }
  return text;
}
