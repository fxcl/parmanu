import { describe, expect, test } from 'bun:test';
import { bodyText } from '../../src/llm/transport';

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
