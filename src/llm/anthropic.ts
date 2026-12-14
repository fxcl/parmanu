import { ContextOverflowError, InfraError, NOT_STARTED_HINT, RequestRejectedError } from './client';
import { classifyRejection, innermostErrorText, isContextOverflow, nonRetryableCode, PAYMENT_REQUIRED } from './errors';
import { uniqueCallIds } from './toolparse';
import { StreamError, type Delta } from './stream';
import type { WireTrace } from './calltrace';
import { bodyText, ensureLoopbackProxyBypass, isConnectionRefused, isLoopbackUrl, retryAfterMs, RetryWaiter, retryWaitBudgetMs, USER_AGENT } from './transport';
import type { ChatRequest, ChatResult, LLM, Message, ToolCall } from './types';

export interface AnthropicOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** The output limit when the request sets none. */
  maxOutput: number;
  headers?: Record<string, string>;
  temperature?: number;
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  /** Ceiling on total waiting between this request's retries; ANU_RETRY_WAIT_MS when unset. */
  retryWaitMs?: number;
  fetchFn?: typeof fetch;
  /** ANU_CALLTRACE=1: records each successful round trip's wire body and reply under the user home (never inside the project). */
  trace?: WireTrace;
}

type Block = Record<string, unknown> & { type: string };
type Turn = { role: 'user' | 'assistant'; content: string | Block[] };

const blocksOf = (c: string | Block[]): Block[] => (typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : c);

/**
 * Blocks that may be sent back: a thinking block without its signature, an empty redacted block and an
 * empty text block are all 400s waiting on the next request — the usual residue of a stream cut short, or
 * of a session resumed in a new process where the kept thinking map is gone.
 */
const sendable = (blocks: Block[]): Block[] =>
  blocks.filter((b) => {
    if (b.type === 'thinking') return typeof b.signature === 'string' && b.signature.length > 0 && typeof b.thinking === 'string' && b.thinking.length > 0;
    if (b.type === 'redacted_thinking') return typeof b.data === 'string' && b.data.length > 0;
    if (b.type === 'text') return typeof b.text === 'string' && b.text.length > 0;
    return true;
  });

export class AnthropicClient implements LLM {
  onDelta?: (d: Delta) => void;
  /** Thinking blocks of replies that called tools, by tool-call id: the API wants them back with those calls. */
  private thinking = new Map<string, Block[]>();

  constructor(private o: AnthropicOptions) {}

  /** Messages API turns; also says whether every tool-use turn still has its thinking blocks. */
  private toWire(messages: Message[], stripReasoning = false): { system: string; turns: Turn[]; thinkingIntact: boolean } {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const turns: Turn[] = [];
    let thinkingIntact = true;
    const push = (role: Turn['role'], content: string | Block[]) => {
      const last = turns.at(-1);
      if (last && last.role === role) last.content = [...blocksOf(last.content), ...blocksOf(content)];
      else turns.push({ role, content });
    };
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content, ...(m.isError ? { is_error: true } : {}) }]);
      } else if (m.role === 'assistant' && m.toolCalls?.length) {
        const kept = stripReasoning ? undefined : this.thinking.get(m.toolCalls[0]!.id);
        if (!kept) thinkingIntact = false;
        push('assistant', [
          ...(kept ? sendable(kept) : []),
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args })),
        ]);
      } else if (m.images?.length) {
        push('user', [
          ...blocksOf(m.content),
          ...m.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })),
        ]);
      } else {
        push(m.role === 'assistant' ? 'assistant' : 'user', m.content);
      }
    }
    // Plain-text turns keep their string form; only turns carrying blocks (or cleaned to them) change shape.
    return {
      system,
      turns: turns
        .filter((t) => sendable(blocksOf(t.content)).length > 0)
        .map((t) => (typeof t.content === 'string' ? t : { ...t, content: sendable(blocksOf(t.content)) })),
      thinkingIntact,
    };
  }

  /**
   * Whether a sendable thinking block is held for any of these messages' tool calls. The blocks live only in this
   * client's memory — never in the session message — so the loop's "is there reasoning to strip?" precondition
   * cannot see them in the stored fields and must ask the client that holds them. Mirrors toWire's first-call
   * lookup, the only key a reply's blocks are ever stored under.
   */
  hasCarriedReasoning(messages: Message[]): boolean {
    return messages.some((m) => {
      const id = m.toolCalls?.[0]?.id;
      return id !== undefined && sendable(this.thinking.get(id) ?? []).length > 0;
    });
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    if (req.stripReasoning) this.thinking.clear();
    const { system, turns, thinkingIntact } = this.toWire(req.messages, req.stripReasoning);
    // One moving breakpoint at the end of the conversation, inside the 4-breakpoint budget the system and
    // tool definitions already spend: each turn's prefix is then the previous turn's cached span.
    const lastTurn = turns.at(-1);
    if (lastTurn) {
      const blocks = blocksOf(lastTurn.content);
      if (blocks.length) lastTurn.content = [...blocks.slice(0, -1), { ...blocks.at(-1)!, cache_control: { type: 'ephemeral' } }];
    }
    const budget = req.thinkBudget ?? 0;
    const think = req.think !== false && budget > 0 && thinkingIntact;
    const maxTokens = req.maxTokens ?? this.o.maxOutput;
    const body: Record<string, unknown> = {
      model: this.o.model,
      max_tokens: think ? Math.max(maxTokens, budget + 1024) : maxTokens,
      messages: turns,
    };
    if (system) body.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    if (req.tools?.length) {
      // eager_input_streaming is an Anthropic-native tool field; a gateway or Bedrock may reject it outright.
      let native = false;
      try {
        native = new URL(this.o.baseUrl).hostname === 'api.anthropic.com';
      } catch {
        native = false;
      }
      body.tools = req.tools.map((t, i, all) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(native ? { eager_input_streaming: true } : {}),
        ...(i === all.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
    }
    if (think) body.thinking = { type: 'enabled', budget_tokens: Math.max(1024, budget) };
    else if ((req.temperature ?? this.o.temperature) !== undefined) body.temperature = req.temperature ?? this.o.temperature;
    if (this.onDelta) body.stream = true;

    const json = await this.post(body, req.signal, req.timeoutMs);
    const content: Block[] = Array.isArray(json?.content) ? json.content : [];
    const text = content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('');
    const cut = json?.stop_reason === 'max_tokens';
    let toolCalls: ToolCall[] = content
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: typeof b.id === 'string' ? b.id : '', name: String(b.name), args: (b.input ?? {}) as Record<string, unknown> }));
    toolCalls = cut ? [] : uniqueCallIds(toolCalls);
    const thinkingBlocks = content.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking');
    if (toolCalls.length && thinkingBlocks.length) this.thinking.set(toolCalls[0]!.id, thinkingBlocks);
    const u = json?.usage ?? {};
    const hit = Number(u.cache_read_input_tokens ?? 0);
    const prompt = Number(u.input_tokens ?? 0) + hit + Number(u.cache_creation_input_tokens ?? 0);
    return {
      content: text,
      toolCalls,
      usage: { prompt, completion: Number(u.output_tokens ?? 0) },
      parseFailures: 0,
      truncated: cut,
      ...(hit ? { cache: { hit, prompt } } : {}),
    };
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<any> {
    const f = this.o.fetchFn ?? fetch;
    const retries = this.o.retries ?? 3;
    const backoff = this.o.backoffMs ?? 2000;
    ensureLoopbackProxyBypass(this.o.baseUrl);
    const url = `${this.o.baseUrl.replace(/\/$/, '')}/messages`;
    const limit = timeoutMs ?? this.o.timeoutMs ?? 600_000;
    let lastErr = '';
    const waiter = new RetryWaiter(this.o.retryWaitMs ?? retryWaitBudgetMs());
    let attempts = 0;
    // A refused loopback connection means no server was started there; three tries are enough to say so.
    let localRefused = false;
    let afterMs: number | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) break;
      attempts++;
      if (attempt > 0) {
        if (!(await waiter.wait(attempt, backoff, afterMs))) break;
        afterMs = null;
      }
      try {
        const res = await f(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            'user-agent': USER_AGENT,
            ...this.o.headers,
            ...(this.o.apiKey ? { 'x-api-key': this.o.apiKey } : {}),
          },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(limit)]) : AbortSignal.timeout(limit),
        });
        if (res.ok) {
          const json = body.stream ? await this.readStream(res) : await res.json();
          this.o.trace?.record(body, json);
          return json;
        }
        lastErr = `HTTP ${res.status}`;
        // The body is read only to tell the failures apart; it is never quoted: error messages reach the model.
        const detail = res.status === 413 ? '' : await bodyText(res);
        if (res.status === 413 || isContextOverflow(detail, res.status)) {
          // Resending cannot make the prompt fit, so this is not retried whatever the status.
          throw new ContextOverflowError(`LLM request rejected: the context no longer fits the model's window (HTTP ${res.status})`);
        }
        const deadCode = nonRetryableCode(detail);
        if (deadCode && (res.status === 408 || res.status === 429 || res.status >= 500)) {
          throw new RequestRejectedError(`LLM request rejected: ${deadCode} (HTTP ${res.status})`, res.status, classifyRejection(detail), detail ? innermostErrorText(detail) : '');
        }
        const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
        if (!retryable) {
          throw new RequestRejectedError(`LLM request rejected: ${res.status === 402 ? PAYMENT_REQUIRED : lastErr}`, res.status, classifyRejection(detail), detail ? innermostErrorText(detail) : '');
        }
        afterMs = retryAfterMs(res.headers);
      } catch (e) {
        if (e instanceof StreamError && e.kind !== 'other') throw new RequestRejectedError('LLM request rejected: HTTP 400 (mid-stream)', 400, e.kind);
        if (e instanceof InfraError) throw e;
        if (isConnectionRefused(e) && isLoopbackUrl(this.o.baseUrl)) localRefused = true;
        lastErr = (e as Error).name || 'network error';
      }
      if (localRefused && attempts >= 3) break;
    }
    throw new InfraError(`LLM request failed after ${attempts} attempts: ${lastErr}${localRefused ? `; ${NOT_STARTED_HINT}` : ''}`);
  }

  /** Rebuilds the non-streamed body from the event stream, passing text and thinking to onDelta as they arrive. */
  private async readStream(res: Response): Promise<any> {
    const blocks: Block[] = [];
    const partial: string[] = [];
    let usage: Record<string, unknown> = {};
    let stop: string | null = null;
    let stopped = false;
    const handle = (line: string) => {
      if (!line.startsWith('data:')) return;
      let e: any;
      try {
        e = JSON.parse(line.slice(5).trim());
      } catch {
        return;
      }
      if (e.type === 'message_start') usage = { ...e.message?.usage };
      else if (e.type === 'content_block_start') {
        blocks[e.index] = { ...e.content_block };
        partial[e.index] = '';
      } else if (e.type === 'content_block_delta') {
        const b = blocks[e.index]!;
        const d = e.delta ?? {};
        if (d.type === 'text_delta') {
          b.text = String(b.text ?? '') + d.text;
          this.onDelta?.({ content: d.text });
        } else if (d.type === 'thinking_delta') {
          b.thinking = String(b.thinking ?? '') + d.thinking;
          this.onDelta?.({ reasoning: d.thinking });
        } else if (d.type === 'signature_delta') b.signature = d.signature;
        else if (d.type === 'input_json_delta') {
          partial[e.index] += d.partial_json;
          this.onDelta?.({ tool: String(b.name ?? ''), toolArgs: d.partial_json });
        }
      } else if (e.type === 'content_block_stop') {
        const b = blocks[e.index];
        if (b?.type === 'tool_use' && partial[e.index]) {
          try {
            b.input = JSON.parse(partial[e.index]!);
          } catch {
            b.input = {};
          }
        }
      } else if (e.type === 'message_delta') {
        if (e.delta?.stop_reason) stop = e.delta.stop_reason;
        usage = { ...usage, ...e.usage };
      } else if (e.type === 'message_stop') {
        stopped = true;
      } else if (e.type === 'error') {
        // The server's own text is not repeated in the message; only its classification travels, so the
        // loop can sanitize (pictures, carried-over reasoning) and resend the turn once.
        throw new StreamError('the server failed mid-stream', false, classifyRejection(JSON.stringify(e.error ?? e)));
      }
    };
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        handle(buf.slice(0, nl).replace(/\r$/, ''));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
    }
    handle(buf.trim());
    // A server that crashes or is killed mid-reply just closes the stream; half a reply must not pass for a whole one.
    if (!stopped && !stop) throw new InfraError('the reply was cut off before it finished (the stream ended without a stop reason)');
    return { content: blocks.filter(Boolean), stop_reason: stop, usage };
  }
}
