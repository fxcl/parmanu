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

/** The body of a failed response. It is read to classify the failure and never quoted: error messages reach the model. */
export async function bodyText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}
