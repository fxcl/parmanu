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
