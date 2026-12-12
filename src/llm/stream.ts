import { isContextOverflow } from './errors';

/** A piece of streamed text, thinking, or a tool call's arguments (toolArgs, for the call named tool) as they arrive. */
export type Delta = { content?: string; reasoning?: string; tool?: string; toolArgs?: string };

/**
 * A reply that started but did not finish. `overflow` marks the one cause that sending the same prompt again cannot fix.
 */
export class StreamError extends Error {
  constructor(message: string, readonly overflow = false) {
    super(message);
  }
}

/**
 * Reads a /chat/completions server-sent-event stream and rebuilds the body a non-streamed request would have
 * returned (choices[0].message with content, reasoning_content and tool_calls; finish_reason; usage; timings), so the
 * client parses both the same way. Each piece of text is passed to onDelta as it arrives.
 */
export async function readStream(res: Response, onDelta: (d: Delta) => void): Promise<any> {
  let content = '';
  let reasoning = '';
  let finish: string | null = null;
  let done = false;
  let usage: unknown;
  let timings: unknown;
  const calls: Array<{ id?: string; name: string; args: string }> = [];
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
      throw new StreamError(overflow ? "the context no longer fits the model's window" : 'the server failed mid-stream', overflow);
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
    for (const tc of d.tool_calls ?? []) {
      const i = typeof tc.index === 'number' ? tc.index : calls.length;
      calls[i] ??= { name: '', args: '' };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) {
        calls[i].args += tc.function.arguments;
        onDelta({ tool: calls[i].name, toolArgs: tc.function.arguments });
      }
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
  if (!done && !finish) throw new StreamError('the reply was cut off before it finished (the stream ended without a finish reason)');
  const message: Record<string, unknown> = { content };
  if (reasoning) message.reasoning_content = reasoning;
  const toolCalls = calls
    .filter(Boolean)
    .map((c) => ({ ...(c.id ? { id: c.id } : {}), type: 'function', function: { name: c.name, arguments: c.args } }));
  if (toolCalls.length) message.tool_calls = toolCalls;
  return { choices: [{ message, finish_reason: finish }], ...(usage ? { usage } : {}), ...(timings ? { timings } : {}) };
}
