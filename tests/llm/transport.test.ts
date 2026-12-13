import { describe, expect, test } from 'bun:test';
import { bodyText, ensureLoopbackProxyBypass, isConnectionRefused, isLoopbackUrl, retryAfterMs, retryWaitBudgetMs, RetryWaiter } from '../../src/llm/transport';

describe('retry pacing', () => {
  test('backoff grows exponentially with ±10% jitter', async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
    };
    const low = new RetryWaiter(1_000_000, () => 0, sleep);
    const none = new RetryWaiter(1_000_000, () => 0.5, sleep);
    const high = new RetryWaiter(1_000_000, () => 0.999, sleep);
    for (const w of [low, none, high]) {
      expect(await w.wait(1, 1000)).toBe(true);
      expect(await w.wait(2, 1000)).toBe(true);
      expect(await w.wait(3, 1000)).toBe(true);
    }
    expect(slept).toEqual([900, 1800, 3600, 1000, 2000, 4000, 1100, 2200, 4399]);
  });

  test('a Retry-After wait wins over backoff and counts against one shared budget', async () => {
    const slept: number[] = [];
    const w = new RetryWaiter(250, () => 0.5, async (ms) => {
      slept.push(ms);
    });
    expect(await w.wait(1, 1000, 200)).toBe(true);
    expect(await w.wait(2, 1000, 200)).toBe(false); // 200 + 200 would pass the 250 budget
    expect(slept).toEqual([200]);
  });

  test('a zero budget refuses even the first wait', async () => {
    const w = new RetryWaiter(0, () => 0.5, async () => {});
    expect(await w.wait(1, 1)).toBe(false);
  });

  test('Retry-After parses seconds and HTTP dates and is capped', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(retryAfterMs(new Headers(), now)).toBeNull();
    expect(retryAfterMs(new Headers({ 'retry-after': '2' }), now)).toBe(2000);
    expect(retryAfterMs(new Headers({ 'retry-after': '120' }), now)).toBe(60_000);
    expect(retryAfterMs(new Headers({ 'retry-after': new Date(now + 5000).toUTCString() }), now)).toBe(5000);
    expect(retryAfterMs(new Headers({ 'retry-after': 'soon' }), now)).toBeNull();
  });

  test('the wait budget reads ANU_RETRY_WAIT_MS and falls back when it is not a number', () => {
    expect(retryWaitBudgetMs({})).toBe(120_000);
    expect(retryWaitBudgetMs({ ANU_RETRY_WAIT_MS: '5000' })).toBe(5000);
    expect(retryWaitBudgetMs({ ANU_RETRY_WAIT_MS: 'later' })).toBe(120_000);
    expect(retryWaitBudgetMs({ ANU_RETRY_WAIT_MS: '-1' })).toBe(120_000);
  });

  test('loopback and refused classification', () => {
    expect(isLoopbackUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackUrl('http://localhost:11434')).toBe(true);
    expect(isLoopbackUrl('https://api.example.com')).toBe(false);
    expect(isConnectionRefused(Object.assign(new Error('x'), { code: 'ConnectionRefused' }))).toBe(true);
    expect(isConnectionRefused(new Error('connect ECONNREFUSED 127.0.0.1:11434'))).toBe(true);
    expect(isConnectionRefused(new Error('socket hang up'))).toBe(false);
  });
});

const enc = new TextEncoder();

/** A Response-shaped stand-in whose body reader is handed to bodyText directly. */
function fakeResponse(read: () => Promise<{ done: boolean; value?: Uint8Array }>, onCancel?: () => void): Response {
  const reader = {
    read,
    cancel: async () => {
      onCancel?.();
    },
    releaseLock: () => {},
  };
  return { body: { getReader: () => reader } } as unknown as Response;
}

describe('bodyText', () => {
  test('a body that never ends is cut at the limit and its reader is cancelled', async () => {
    let cancelled = false;
    const res = fakeResponse(
      async () => ({ done: false, value: enc.encode('x'.repeat(100)) }),
      () => {
        cancelled = true;
      },
    );
    expect(await bodyText(res, 10)).toBe('x'.repeat(10));
    expect(cancelled).toBe(true);
  });

  test('what was read before the stream failed is kept for classification', async () => {
    let first = true;
    const res = fakeResponse(async () => {
      if (first) {
        first = false;
        return { done: false, value: enc.encode('{"error":"context_length_exceeded"}') };
      }
      throw new Error('stream broke');
    });
    expect(await bodyText(res)).toBe('{"error":"context_length_exceeded"}');
  });

  test('a short body comes back whole', async () => {
    let first = true;
    const res = fakeResponse(async () => {
      if (first) {
        first = false;
        return { done: false, value: enc.encode('too many tokens') };
      }
      return { done: true, value: undefined };
    });
    expect(await bodyText(res)).toBe('too many tokens');
  });

  test('a character split across chunks comes back whole, not as replacement characters', async () => {
    const bytes = enc.encode('tökén'); // ö and é are two bytes each in UTF-8
    let at = 0;
    const res = fakeResponse(async () => {
      if (at >= bytes.length) return { done: true, value: undefined };
      const value = bytes.subarray(at, at + 2);
      at += 2;
      return { done: false, value };
    });
    expect(await bodyText(res)).toBe('tökén');
  });
});

describe('loopback proxy bypass', () => {
  test('loopback names join NO_PROXY once, existing entries kept, remote URLs untouched', () => {
    const env: Record<string, string | undefined> = {};
    expect(ensureLoopbackProxyBypass('http://127.0.0.1:1234/v1', env)).toBe(true);
    const once = env.NO_PROXY!;
    expect(once).toContain('127.0.0.1');
    expect(once).toContain('localhost');
    expect(once).toContain('::1');
    expect(env.no_proxy).toContain('127.0.0.1');
    expect(ensureLoopbackProxyBypass('http://localhost:1234', env)).toBe(true);
    expect(env.NO_PROXY).toBe(once);
    const kept: Record<string, string | undefined> = { NO_PROXY: 'example.com' };
    expect(ensureLoopbackProxyBypass('http://localhost:1234', kept)).toBe(true);
    expect(kept.NO_PROXY).toContain('example.com');
    expect(kept.NO_PROXY).toContain('localhost');
    const remote: Record<string, string | undefined> = {};
    expect(ensureLoopbackProxyBypass('https://api.example.com/v1', remote)).toBe(false);
    expect(remote.NO_PROXY).toBeUndefined();
  });
});
