// Each server words an over-long prompt its own way; these cover the OpenAI-compatible ones parmanu is used with.
const OVERFLOW =
  /context_length_exceeded|exceeded_context_size|maximum context|maximum prompt length|(context (length|size|window)|exceed)[\s\S]{0,40}(exceed|context (length|size|window))|prompt is too long|prompt too long|input token count[\s\S]*exceeds|available context size|model token limit|model'?s context size|reduce the length of the messages|too many (input )?tokens|token limit exceeded/i;
const RATE_LIMIT = /rate limit|too many requests|throttl/i;

/**
 * Error codes retrying cannot fix: quota/billing exhausted or a credential the server will never accept.
 * Named in the error text itself (a structured `code` or `type` field — servers split the two ways — or,
 * when the body is not JSON, the code as a word in a gateway's prose); a bare 429/5xx without one is retried.
 */
export const NON_RETRYABLE_CODES = new Set([
  'insufficient_quota',
  'quota_exceeded',
  'usage_limit_reached',
  'billing_hard_limit_reached',
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'invalid_request_error',
  'model_not_found',
  'content_policy_violation',
]);

/** The non-retryable code a failed request named, or null. The code token is safe to show; the body around it is not quoted. */
export function nonRetryableCode(text: string): string | null {
  try {
    const walk = (v: unknown, depth: number): string | null => {
      if (depth > 6 || v === null || typeof v !== 'object') return null;
      if (Array.isArray(v)) {
        for (const item of v) { const hit = walk(item, depth + 1); if (hit) return hit; }
        return null;
      }
      const o = v as Record<string, unknown>;
      for (const field of [o.code, o.type]) {
        if (typeof field === 'string' && NON_RETRYABLE_CODES.has(field)) return field;
      }
      for (const item of Object.values(o)) { const hit = walk(item, depth + 1); if (hit) return hit; }
      return null;
    };
    return walk(JSON.parse(text), 0);
  } catch {
    /* not JSON: the word search below still applies */
  }
  return [...NON_RETRYABLE_CODES].sort((a, b) => b.length - a.length).find((c) => text.includes(c)) ?? null;
}

/** HTTP 402 is the provider's standard "payment required"; the body is not quoted, so this is the safe reason. */
export const PAYMENT_REQUIRED = 'payment or quota is needed for this request (HTTP 402); check the provider account';

/**
 * True when a failed request's own error text (its code or message) says the prompt no longer fits the model's context
 * window. A rate limit is transient, so it is never read as overflow, even when the text also mentions the context.
 */
export function isContextOverflow(text: string, status = 0): boolean {
  return status !== 429 && !RATE_LIMIT.test(text) && OVERFLOW.test(text);
}

/** What a rejected request was rejected for, as far as its own error text says: pictures, carried-over
 * reasoning, or neither — the two shapes the loop can sanitize away by resending the same turn. */
export type RejectionKind = 'image' | 'reasoning' | 'other';

const IMAGE_ERROR = /\b(image|vision|multimodal)\b|invalid_image|image_(input|url)|unsupported.*(picture|photo)/i;
const REASONING_ERROR = /reasoning|encrypted|thinking|signature|thought/i;

/**
 * Classifies a rejection from its error text. A plain schema 400 mentions neither, an endpoint that refuses
 * pictures says so, and reasoning left over from another endpoint/model (a signature it cannot verify, an
 * encrypted block it cannot read) says that. Image first: dropping pictures resends a valid shape either way.
 */
export function classifyRejection(text: string): RejectionKind {
  if (IMAGE_ERROR.test(text)) return 'image';
  if (REASONING_ERROR.test(text)) return 'reasoning';
  return 'other';
}

/**
 * The innermost message of a gateway error body, unwrapped level by level (LiteLLM and friends wrap the
 * upstream error inside their own). Falls back to the text itself when it is not JSON. Bounded and flattened
 * to one line: it is shown to the person, never sent to the model.
 */
export function innermostErrorText(body: string): string {
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300);
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return flat(body);
  }
  for (let depth = 0; depth < 8 && v !== null && typeof v === 'object'; depth++) {
    const o = v as Record<string, unknown>;
    const inner = o.error ?? o.detail ?? o.message;
    if (inner !== undefined && inner !== v) {
      if (typeof inner === 'string') return flat(inner);
      if (inner !== null && typeof inner === 'object') { v = inner; continue; }
    }
    const parts = [o.message, o.code, o.type, o.param].filter((x) => typeof x === 'string' || typeof x === 'number').map(String);
    if (parts.length) return flat(parts.join(': '));
    break;
  }
  return typeof v === 'string' ? flat(v) : flat(body);
}
