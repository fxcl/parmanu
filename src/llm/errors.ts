// Each server words an over-long prompt its own way; these cover the OpenAI-compatible ones parmanu is used with.
const OVERFLOW =
  /context_length_exceeded|context length|context window|context size|maximum context|prompt is too long|input token count[\s\S]*exceeds|reduce the length of the messages/i;
const RATE_LIMIT = /rate limit|too many requests/i;

/**
 * True when a failed request's own error text (its code or message) says the prompt no longer fits the model's context
 * window. A rate limit is transient, so it is never read as overflow, even when the text also mentions the context.
 */
export function isContextOverflow(text: string, status = 0): boolean {
  return status !== 429 && !RATE_LIMIT.test(text) && OVERFLOW.test(text);
}
