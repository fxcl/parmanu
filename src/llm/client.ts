import { classifyRejection, innermostErrorText, isContextOverflow, nonRetryableCode, PAYMENT_REQUIRED, type RejectionKind } from './errors';
import type { Profile } from './profiles';
import { type Delta, readStream, StreamError } from './stream';
import type { WireTrace } from './calltrace';
import { bodyText, ensureLoopbackProxyBypass, isConnectionRefused, isLoopbackUrl, networkFailure, retryAfterMs, RetryWaiter, retryWaitBudgetMs, shownUrl, USER_AGENT } from './transport';
import { parseToolCallsFromText, uniqueCallIds } from './toolparse';
import type { ChatRequest, ChatResult, LLM, Message, ToolCall, ToolSchema } from './types';

export class InfraError extends Error {}

/** The server says the prompt no longer fits the model's context window, so sending the same prompt again cannot help. */
export class ContextOverflowError extends InfraError {}

/**
 * The server rejected this one request (a non-retryable 4xx), as opposed to being unreachable or failing.
 * The status travels with the error so the loop can tell a shape problem it may sanitize away (400/422,
 * typically pictures the endpoint refuses) from a wrong URL or model (404), which resending cannot fix.
 */
export class RequestRejectedError extends InfraError {
  constructor(
    message: string,
    readonly status: number,
    /** What the rejection was about, from its own text: the loop sanitizes only on a named kind. */
    readonly kind: RejectionKind = 'other',
    /** The innermost server message, for the person reading the failure; never sent back to the model. */
    readonly detail = '',
  ) {
    // The detail stays off the message: error messages are shown to the model, which must not read the server's text.
    super(message);
  }
}

/** Appended when a refused loopback connection is given up on: three tries say nothing is listening, and the usual
 * reason at that point is a startup race — the local server simply has not come up yet — which the bare refusal
 * code does not tell the person apart from a wrong address. */
export const NOT_STARTED_HINT = 'the local model server may not have started yet: start it first, or retry in a moment';

export interface ClientOptions {
  baseUrl: string;
  apiKey?: string;
  profile: Profile;
  fetchFn?: typeof fetch;
  retries?: number;
  backoffMs?: number;
  /** Ceiling on total waiting between this request's retries; ANU_RETRY_WAIT_MS when unset. */
  retryWaitMs?: number;
  /** Extra request headers (models.json provider headers, e.g. Azure's api-key). */
  headers?: Record<string, string>;
  /** ANU_CALLTRACE=1: records each successful round trip's wire body and reply under the user home (never inside the project). */
  trace?: WireTrace;
}

function toWire(m: Message): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', content: m.isError ? (m.content.startsWith('Tool error:') ? m.content : `Tool error:\n${m.content}`) : m.content, tool_call_id: m.toolCallId };
  if (m.role === 'assistant' && m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content || null,
      ...(m.reasoningDetails !== undefined ? { reasoning_details: m.reasoningDetails } : {}),
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) }, ...(c.extra ?? {}) })),
    };
  }
  if (m.role === 'assistant' && m.reasoningDetails !== undefined) return { role: 'assistant', content: m.content, reasoning_details: m.reasoningDetails };
  return { role: m.role, content: withImages(m) };
}

/** The message's text, or OpenAI content parts (text, then each image as a data URL) when it carries images. */
function withImages(m: Message): string | Record<string, unknown>[] {
  if (!m.images?.length) return m.content;
  return [
    { type: 'text', text: m.content },
    ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } })),
  ];
}

function toTextMode(msgs: Message[], tools: ToolSchema[]): Record<string, unknown>[] {
  const toolDoc = tools.length
    ? `\n\n# Tools\nCall tools in this format, one per line, when they are needed:\n<tool_call>{"name": "<tool>", "arguments": {...}}</tool_call>\nAvailable tools:\n` +
      tools.map((t) => `- ${t.name}: ${t.description} Parameters: ${JSON.stringify(t.parameters)}`).join('\n')
    : '';
  return msgs.map((m, i) => {
    if (m.role === 'system' && i === 0) return { role: 'system', content: m.content + toolDoc };
    if (m.role === 'tool') return { role: 'user', content: m.isError ? (m.content.startsWith('Tool error:') ? m.content : `Tool error:\n${m.content}`) : `Tool result:\n${m.content}` };
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const calls = m.toolCalls.map((c) => `<tool_call>${JSON.stringify({ name: c.name, arguments: c.args })}</tool_call>`).join('\n');
      return { role: 'assistant', content: `${m.content}\n${calls}`.trim() };
    }
    return { role: m.role, content: withImages(m) };
  });
}

/** Injected before the end-of-thinking tag when the budget runs out, so the reply turns to action. */
const THINK_BUDGET_MESSAGE = '\n\nI have thought enough. Now I act.\n';

export class OpenAIClient implements LLM {
  /** Raised for the rest of the run once a reply is cut off: a model that thinks long once will do it again. */
  private maxOut: number;
  /** Each piece of a reply as it arrives (chat). When set, requests stream; the result is the same either way. */
  onDelta?: (d: Delta) => void;
  /** Dropped for the rest of the run once a server rejects stream_options: an older server fails the request instead of ignoring it. */
  private streamOptions = true;

  constructor(private o: ClientOptions) {
    this.maxOut = o.profile.maxOutput;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const usage: { prompt: number; completion: number; cost?: number } = { prompt: 0, completion: 0 };
    for (;;) {
      const r = await this.once(req, req.maxTokens ?? this.maxOut);
      usage.prompt += r.usage.prompt;
      usage.completion += r.usage.completion;
      if (r.usage.cost !== undefined) usage.cost = (usage.cost ?? 0) + r.usage.cost;
      const ceiling = this.o.profile.maxOutputCeiling;
      if (!r.truncated || req.maxTokens !== undefined || this.maxOut >= ceiling) return { ...r, usage };
      this.maxOut = Math.min(this.maxOut * 2, ceiling);
    }
  }

  private async once(req: ChatRequest, maxTokens: number): Promise<ChatResult> {
    const p = this.o.profile;
    const textMode = p.toolMode === 'text';
    const body: Record<string, unknown> = {
      model: p.model,
      messages: textMode ? toTextMode(req.messages, req.tools ?? []) : req.messages.map(toWire),
      temperature: req.temperature ?? p.temperature,
      max_tokens: maxTokens,
    };
    if (!textMode && req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
    const kwargs = { ...p.chatTemplateKwargs, ...(req.think === undefined ? {} : { enable_thinking: req.think }) };
    if (Object.keys(kwargs).length) body.chat_template_kwargs = kwargs;
    // Without a cap a reasoning model can think for minutes on one tool call; llama-server ends the block at the budget.
    const budget = req.thinkBudget ?? p.thinkBudget;
    if (req.think !== false && budget > 0) {
      body.thinking_budget_tokens = budget;
      body.reasoning_budget_message = req.budgetMessage ?? THINK_BUDGET_MESSAGE;
    }

    const json = await this.post(body, req.signal, req.timeoutMs);
    const choice = json?.choices?.[0] ?? {};
    const msg = choice.message ?? {};
    const content: string = msg.content ?? '';
    let parseFailures = 0;
    let toolCalls: ToolCall[] = [];
    for (const tc of msg.tool_calls ?? []) {
      try {
        const extra: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(tc)) {
          if (k === 'id' || k === 'type' || k === 'function' || k === 'index' || v === undefined) continue;
          extra[k] = v;
        }
        toolCalls.push({ id: typeof tc.id === 'string' ? tc.id : '', name: tc.function.name, args: JSON.parse(tc.function.arguments || '{}'), ...(Object.keys(extra).length ? { extra } : {}) });
      } catch {
        parseFailures++;
      }
    }
    if (toolCalls.length === 0 && parseFailures === 0) {
      const r = parseToolCallsFromText(content);
      toolCalls = r.calls;
      parseFailures += r.failures;
    }
    // A tool call written inside the thinking block is dropped by llama.cpp's parser (llama.cpp #20837) and the reply
    // looks like a silent stop. Recover it from the reasoning text.
    const reasoning: string = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
    if (toolCalls.length === 0 && parseFailures === 0 && reasoning.includes('<tool_call>')) {
      const r = parseToolCallsFromText(reasoning);
      toolCalls = r.calls;
    }
    // A reply cut off at the output limit may end in a half-written call; acting on it writes broken files.
    const cut = choice.finish_reason === 'length';
    if (cut) toolCalls = [];
    const t = json?.timings;
    const hitTokens = typeof json?.usage?.prompt_cache_hit_tokens === 'number' ? json.usage.prompt_cache_hit_tokens : undefined;
    const cost = typeof json?.usage?.cost === 'number' ? json.usage.cost : undefined;
    return {
      content,
      toolCalls: uniqueCallIds(toolCalls),
      parseFailures,
      truncated: cut,
      usage: { prompt: json?.usage?.prompt_tokens ?? 0, completion: json?.usage?.completion_tokens ?? 0, ...(cost !== undefined ? { cost } : {}) },
      ...(t && typeof t.cache_n === 'number'
        ? { cache: { hit: t.cache_n, prompt: (t.prompt_n ?? 0) + t.cache_n } }
        : hitTokens !== undefined
          ? { cache: { hit: hitTokens, prompt: json?.usage?.prompt_tokens ?? hitTokens } }
          : {}),
      ...(msg.reasoning_details !== undefined ? { reasoningDetails: msg.reasoning_details } : {}),
    };
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<any> {
    const f = this.o.fetchFn ?? fetch;
    const retries = this.o.retries ?? 1;
    const backoff = this.o.backoffMs ?? 3000;
    ensureLoopbackProxyBypass(this.o.baseUrl);
    const url = `${this.o.baseUrl.replace(/\/$/, '')}/chat/completions`;
    let lastErr = '';
    const limit = timeoutMs ?? this.o.profile.timeoutMs;
    const waiter = new RetryWaiter(this.o.retryWaitMs ?? retryWaitBudgetMs());
    let attempts = 0;
    // A refused loopback connection means no server was started there; three tries are enough to say so,
    // however many retries a remote failure would get.
    let localRefused = false;
    let afterMs: number | null = null;
    /** A 200 that carried an error instead of a reply, classified: physical resends only, like any failure. */
    let fakeKind: RejectionKind = 'other';
    let fakeDetail = '';
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) break;
      attempts++;
      if (attempt > 0) {
        if (!(await waiter.wait(attempt, backoff, afterMs))) break;
        afterMs = null;
      }
      try {
        const wire = this.onDelta ? { ...body, stream: true, ...(this.streamOptions ? { stream_options: { include_usage: true } } : {}) } : body;
        const res = await f(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...this.o.headers, ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}) },
          body: JSON.stringify(wire),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(limit)]) : AbortSignal.timeout(limit),
        });
        if (res.ok) {
          if (this.onDelta) {
            const streamed = await readStream(res, this.onDelta, { idleMs: Math.min(limit, 120_000) });
            this.o.trace?.record(wire, streamed);
            return streamed;
          }
          const json: any = await res.json().catch(() => null);
          if (json && !json.error && Array.isArray(json.choices) && json.choices.length) {
            this.o.trace?.record(wire, json);
            return json;
          }
          // A 200 with an error body or no choices is a failed reply wearing a success status: retry it
          // like any other failure instead of handing the loop an empty message to act on.
          const errBody = json?.error ? JSON.stringify(json.error) : '';
          fakeKind = classifyRejection(errBody);
          const deadCode = nonRetryableCode(errBody);
          // A classified fake-200 (pictures, carried-over reasoning) still exhausts its retries and surfaces below as a
          // 400 the loop can sanitize; the dead-code shortcut is only for kinds resending the same shape cannot fix.
          if (deadCode && fakeKind === 'other') throw new RequestRejectedError(`LLM request rejected: ${deadCode} (HTTP 200)`, 200, fakeKind, innermostErrorText(errBody));
          fakeDetail = errBody ? innermostErrorText(errBody) : '';
          lastErr = json?.error ? 'HTTP 200 with an error body' : 'HTTP 200 without choices';
          continue;
        }
        // The body is read only to tell the failures apart; an unreadable one still reports the status.
        const detail = res.status === 413 ? '' : await bodyText(res);
        if (res.status === 413 || isContextOverflow(detail, res.status)) {
          // Resending cannot make the prompt fit, so this is not retried whatever the status.
          throw new ContextOverflowError(`LLM request rejected: the context no longer fits the model's window (HTTP ${res.status})`);
        }
        const deadCode = nonRetryableCode(detail);
        if (deadCode && (res.status === 408 || res.status === 429 || res.status >= 500)) {
          // Quota or a credential it will never accept: retrying spends the wait budget to learn the same thing.
          throw new RequestRejectedError(`LLM request rejected: ${deadCode} (HTTP ${res.status})`, res.status, classifyRejection(detail), detail ? innermostErrorText(detail) : '');
        }
        if (this.onDelta && res.status === 400 && this.streamOptions && detail.includes('stream_options')) {
          // An older server fails the whole request over a field it does not know instead of ignoring it. Sent again at
          // once without it: that request is the first real one, not a retry, so it takes no backoff and no attempt.
          this.streamOptions = false;
          attempt--;
          attempts--;
          continue;
        }
        lastErr = `HTTP ${res.status}`;
        if (res.status < 500 && res.status !== 408 && res.status !== 429) {
          // The usual causes are a base URL without /v1 or a model the server does not have loaded.
          const rejected =
            res.status === 402
              ? PAYMENT_REQUIRED
              : res.status === 404
                ? `${shownUrl(this.o.baseUrl)} has no chat/completions endpoint or does not serve the model ${this.o.profile.model}; check --base-url (it usually ends in /v1) and the model name`
                : lastErr;
          throw new RequestRejectedError(`LLM request rejected: ${rejected}`, res.status, classifyRejection(detail), detail ? innermostErrorText(detail) : '');
        }
        afterMs = retryAfterMs(res.headers);
      } catch (e) {
        if (e instanceof StreamError && e.overflow) throw new ContextOverflowError(`LLM request rejected: ${e.message} (reported mid-stream)`);
        // A mid-stream error that names pictures or carried-over reasoning is a rejection of this shape,
        // reported after the 200: the loop sanitizes and resends the turn once, as for an HTTP 400.
        if (e instanceof StreamError && e.kind !== 'other') throw new RequestRejectedError('LLM request rejected: HTTP 400 (mid-stream)', 400, e.kind);
        if (e instanceof InfraError) throw e;
        if (isConnectionRefused(e) && isLoopbackUrl(this.o.baseUrl)) localRefused = true;
        // A failure inside the stream is already put into words; a network error is only a name and a code.
        lastErr = e instanceof StreamError ? e.message : networkFailure(e as Error, this.o.baseUrl);
        // The caller sized the limit to the time it has left; the same request would only run that time out again.
        if (timeoutMs !== undefined && lastErr === 'TimeoutError') break;
      }
      if (localRefused && attempts >= 3) break;
    }
    if (fakeKind !== 'other') throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, fakeKind, fakeDetail);
    throw new InfraError(`LLM request failed after ${attempts} attempts: ${lastErr}${localRefused ? `; ${NOT_STARTED_HINT}` : ''}`);
  }
}