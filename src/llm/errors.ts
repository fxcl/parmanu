// Each server words an over-long prompt its own way; these cover the OpenAI-compatible ones parmanu is used with.
const OVERFLOW =
  /context_length_exceeded|exceeded_context_size|maximum context|maximum prompt length|(context (length|size|window)|exceed)[\s\S]{0,40}(exceed|context (length|size|window))|prompt is too long|prompt too long|input token count[\s\S]*exceeds|available context size|model token limit|model'?s context size|reduce the length of the messages|too many (input )?tokens|token limit exceeded/i;
const RATE_LIMIT = /rate limit|too many requests|throttl/i;

/** HTTP 402 is the provider's standard "payment required"; the body is not quoted, so this is the safe reason. */
export const PAYMENT_REQUIRED = 'payment or quota is needed for this request (HTTP 402); check the provider account';

/**
 * True when a failed request's own error text (its code or message) says the prompt no longer fits the model's context
 * window. A rate limit is transient, so it is never read as overflow, even when the text also mentions the context.
 */
export function isContextOverflow(text: string, status = 0): boolean {
  return status !== 429 && !RATE_LIMIT.test(text) && OVERFLOW.test(text);
}
