import { classifyRejection, isContextOverflow, type RejectionKind } from './errors';

/** A piece of streamed text, thinking, or a tool call's arguments (toolArgs, for the call named tool) as they arrive. */
export type Delta = { content?: string; reasoning?: string; tool?: string; toolArgs?: string };

/**
 * A reply that started but did not finish. `overflow` marks the one cause that sending the same prompt again cannot fix.
 */
export class StreamError extends Error {
  constructor(
    message: string,
    readonly overflow = false,
    /** What a mid-stream error said it was about, when it said: pictures or carried-over reasoning. */
    readonly kind: RejectionKind = 'other',
  ) {
    super(message);
  }
}

/**
 * Reads a /chat/completions server-sent-event stream and rebuilds the body a non-streamed request would have
 * returned (choices[0].message with content, reasoning_content and tool_calls; finish_reason; usage; timings), so the
 * client parses both the same way. Each piece of text is passed to onDelta as it arrives.
 */
export async function readStream(res: Response, onDelta: (d: Delta) => void, opts: { idleMs?: number } = {}): Promise<any> {
  let content = '';
  let reasoning = '';
  let finish: string | null = null;
  let done = false;
  let usage: unknown;
  let timings: unknown;
  const calls: Array<{ id?: string; name: string; args: string; extra?: Record<string, unknown> }> = [];
  let reasoningDetails: unknown;
  const handle = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') done = true;
    if (!data || data === '[DONE]') return;
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (j.usage) usage = j.usage;
    if (j.timings) timings = j.timings;
    const ch = j.choices?.[0];
    // A server that fails after it has started replying reports that inside the stream.
    if (j.error && !ch) {
      // The server's own text is not repeated: error messages are shown to the model, which must not read them.
      const overflow = isContextOverflow(data);
      throw new StreamError(overflow ? "the context no longer fits the model's window" : 'the server failed mid-stream', overflow, classifyRejection(data));
    }
    if (!ch) return;
    if (ch.finish_reason) finish = ch.finish_reason;
    const d = ch.delta ?? {};
    if (typeof d.content === 'string' && d.content) {
      content += d.content;
      onDelta({ content: d.content });
    }
    if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
      reasoning += d.reasoning_content;
      onDelta({ reasoning: d.reasoning_content });
    }
    if (d.reasoning_details !== undefined) reasoningDetails = d.reasoning_details;
    for (const tc of d.tool_calls ?? []) {
      const i = typeof tc.index === 'number' ? tc.index : calls.length;
      calls[i] ??= { name: '', args: '' };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) {
        calls[i].args += tc.function.arguments;
        onDelta({ tool: calls[i].name, toolArgs: tc.function.arguments });
      }
      // Vendor fields ride along with the call (Gemini's thought signature, reasoning details): merging
      // them away would make the very next round-trip a 400 on those endpoints.
      const extra: Record<string, unknown> = calls[i].extra ?? {};
      for (const [k, v] of Object.entries(tc)) {
        if (k === 'index' || k === 'id' || k === 'type' || k === 'function' || v === undefined) continue;
        extra[k] = v;
      }
      if (Object.keys(extra).length) calls[i].extra = extra;
      if (tc.reasoning_details !== undefined) reasoningDetails = tc.reasoning_details;
    }
  };
  const dec = new TextDecoder();
  let buf = '';
  const feed = (text: string) => {
    buf += text;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      handle(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  };
  const idleMs = opts.idleMs ?? 0;
  const reader = idleMs > 0 ? res.body?.getReader() : undefined;
  if (reader) {
    // Idle stall detection, apart from the request's total timeout: silence stalls at idleMs, but a
    // server still sending SSE keep-alive comments (long reasoning, a big patch) gets four times that
    // grace — it is thinking, not dead. Real data resets both clocks.
    let lastContentAt = Date.now();
    let keepalive = false;
    const deadline = () => lastContentAt + idleMs * (keepalive ? 4 : 1);
    let pending = reader.read();
    try {
      for (;;) {
        const remaining = deadline() - Date.now();
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          throw new StreamError(`the reply stalled: no data ${keepalive ? 'and then no keep-alive' : ''} for ${Math.round((Date.now() - lastContentAt) / 1000)}s`);
        }
        const raced = await Promise.race([pending.then((v) => ({ v })), Bun.sleep(Math.min(remaining, 250)).then(() => null)]);
        if (!raced) continue;
        const { done: ended, value } = raced.v;
        if (ended) break;
        if (!value) {
          pending = reader.read();
          continue;
        }
        const text = dec.decode(value, { stream: true });
        const lines = text.split('\n').map((l) => l.trim());
        if (lines.some((l) => l.startsWith('data:') && l.slice(5).trim() && l !== 'data: [DONE]')) {
          lastContentAt = Date.now();
          keepalive = false;
        } else if (lines.some((l) => l.startsWith(':'))) {
          keepalive = true;
        }
        feed(text);
        if (done) break;
        pending = reader.read();
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    } finally {
      reader.releaseLock();
    }
  } else {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      feed(dec.decode(chunk, { stream: true }));
    }
  }
  handle(buf.trim());
  // A server that crashes or is killed mid-reply just closes the stream; half a reply must not pass for a whole one.
  if (!done && !finish) throw new StreamError('the reply was cut off before it finished (the stream ended without a finish reason)');
  const message: Record<string, unknown> = { content };
  if (reasoning) message.reasoning_content = reasoning;
  const toolCalls = calls
    .filter(Boolean)
    .map((c) => ({ ...(c.id ? { id: c.id } : {}), type: 'function', function: { name: c.name, arguments: c.args }, ...(c.extra ?? {}) }));
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoningDetails !== undefined) message.reasoning_details = reasoningDetails;
  return { choices: [{ message, finish_reason: finish }], ...(usage ? { usage } : {}), ...(timings ? { timings } : {}) };
}
