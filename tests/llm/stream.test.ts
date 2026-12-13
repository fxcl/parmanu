import { describe, expect, test } from 'bun:test';
import { ContextOverflowError, InfraError, OpenAIClient, RequestRejectedError } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import { readStream } from '../../src/llm/stream';

const sse = (events: unknown[]) =>
  new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });

describe('streaming', () => {
  test('a streamed reply gives the same result and reports each piece of text', async () => {
    let sent: any;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return sse([
        { choices: [{ delta: { reasoning_content: 'hmm' } }] },
        { choices: [{ delta: { content: 'Let me ' } }] },
        { choices: [{ delta: { content: 'read.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.js"}' } }] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } },
      ]);
    }) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('fake-model'), fetchFn });
    const deltas: Array<Record<string, string>> = [];
    c.onDelta = (d) => deltas.push(d);
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
    expect(sent.stream).toBe(true);
    expect(sent.stream_options).toEqual({ include_usage: true });
    expect(r.content).toBe('Let me read.');
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'read', args: { path: 'a.js' } }]);
    expect(r.usage).toEqual({ prompt: 12, completion: 7 });
    expect(deltas).toEqual([
      { reasoning: 'hmm' },
      { content: 'Let me ' },
      { content: 'read.' },
      { tool: 'read', toolArgs: '{"pa' },
      { tool: 'read', toolArgs: 'th":"a.js"}' },
    ]);
  });

  test('a cut-off streamed reply is truncated, like a non-streamed one', async () => {
    const fetchFn = (async () => sse([{ choices: [{ delta: { content: 'abc' }, finish_reason: 'length' }] }])) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('fake-model'), fetchFn });
    c.onDelta = () => {};
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
    expect(r.truncated).toBe(true);
    expect(r.content).toBe('abc');
  });

  test('without onDelta the request does not ask to stream', async () => {
    let sent: any;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    }) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('fake-model'), fetchFn });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
    expect(sent.stream).toBeUndefined();
    expect(r.content).toBe('ok');
  });
  test('vendor fields on streamed tool calls and reasoning details survive the merge', async () => {
    const fetchFn = (async () =>
      sse([
        { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: 'plan' }], tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"path":"a.js"}' }, extra_content: { google: { thought_signature: 'sig-9' } } }] }, finish_reason: 'tool_calls' }] },
      ])) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('fake-model'), fetchFn });
    c.onDelta = () => {};
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });
    expect(r.toolCalls[0]!.extra).toEqual({ extra_content: { google: { thought_signature: 'sig-9' } } });
    expect(r.reasoningDetails).toEqual([{ type: 'reasoning.text', text: 'plan' }]);
  });

  test('a mid-stream error naming pictures rejects as a classified 400 instead of a generic failure', async () => {
    const { c, calls } = streaming(() => raw('data: {"error":{"code":"invalid_image","message":"image input is not supported by this model"}}\n\ndata: [DONE]\n\n'));
    const err = await ask(c).catch((e) => e);
    expect(err).toBeInstanceOf(RequestRejectedError);
    expect((err as RequestRejectedError).kind).toBe('image');
    expect(calls.n).toBe(1);
  });

});

const raw = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });

/** A streaming client whose server answers every request through `respond`; `calls.n` counts the requests. */
function streaming(respond: () => Response, calls: { n: number } = { n: 0 }) {
  const c = new OpenAIClient({
    baseUrl: 'http://x/v1',
    profile: profileFor('fake-model'),
    backoffMs: 1,
    fetchFn: (async () => {
      calls.n++;
      return respond();
    }) as unknown as typeof fetch,
  });
  c.onDelta = () => {};
  return { c, calls };
}

const ask = (c: OpenAIClient) => c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 });

describe('stream failures', () => {
  test('a stream that ends with neither a finish reason nor [DONE] is reported as a reply cut off before it finished', async () => {
    const { c, calls } = streaming(() => raw('data: {"choices":[{"delta":{"content":"abc"}}]}\n\ndata: {"choices":[{"delta":{"content":"def"}}]}\n\n'));
    const err = await ask(c).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(String(err.message)).toContain('cut off before it finished');
    expect(String(err.message)).toContain('without a finish reason');
    expect(calls.n).toBe(2);
  });

  test('a stream that ends on [DONE] alone or on a finish reason alone is a complete reply', async () => {
    const endings = ['data: [DONE]\n\n', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'];
    for (const ending of endings) {
      const { c } = streaming(() => raw(`data: {"choices":[{"delta":{"content":"abc"}}]}\n\n${ending}`));
      expect((await ask(c)).content).toBe('abc');
    }
  });
});

describe('errors inside the stream', () => {
  test('an overflow reported inside the stream is a ContextOverflowError and is not sent again', async () => {
    const { c, calls } = streaming(() =>
      raw('data: {"error":{"code":400,"message":"the request exceeds the available context size, try increasing it"}}\n\ndata: [DONE]\n\n'),
    );
    const err = await ask(c).catch((e) => e);
    expect(err).toBeInstanceOf(ContextOverflowError);
    expect(calls.n).toBe(1);
  });

  test('another error inside the stream is sent again, then reported without the server\'s text', async () => {
    const { c, calls } = streaming(() => raw('data: {"error":{"code":500,"message":"cuda out of memory on device 0"}}\n\ndata: [DONE]\n\n'));
    const err = await ask(c).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(err).not.toBeInstanceOf(ContextOverflowError);
    expect(String(err.message)).toContain('mid-stream');
    expect(String(err.message)).not.toContain('cuda');
    expect(calls.n).toBe(2);
  });
});

describe('stream_options', () => {
  test('a 400 that names stream_options is sent again without it, and it stays off for the client', async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return bodies.length === 1
        ? Response.json({ error: { message: "Unknown parameter: 'stream_options'." } }, { status: 400 })
        : sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
    }) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('fake-model'), backoffMs: 1, fetchFn });
    c.onDelta = () => {};
    expect((await ask(c)).content).toBe('ok');
    await ask(c);
    expect(bodies.map((b) => 'stream_options' in b)).toEqual([true, false, false]);
  });

  test('the resend takes no backoff and is not one of the retries', async () => {
    let n = 0;
    const fetchFn = (async () =>
      ++n === 1
        ? Response.json({ error: { message: "Unknown parameter: 'stream_options'." } }, { status: 400 })
        : Promise.reject(Object.assign(new Error('Connection refused'), { code: 'ConnectionRefused' }))) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('fake-model'), backoffMs: 1, fetchFn });
    c.onDelta = () => {};
    const err = await ask(c).catch((e) => e);
    expect(n).toBe(3);
    expect(String(err.message)).toContain('after 2 attempts');
  });

  test('a 400 that does not name stream_options is not sent again', async () => {
    const { c, calls } = streaming(() => Response.json({ error: { message: 'bad request' } }, { status: 400 }));
    const err = await ask(c).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(calls.n).toBe(1);
  });
});

describe('stream idle stalls', () => {
  const enc = new TextEncoder();
  const streamOf = (chunks: Array<{ at: number; text: string }>, closeAt?: number) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const { at, text } of chunks) setTimeout(() => { try { c.enqueue(enc.encode(text)); } catch { /* closed */ } }, at);
          if (closeAt !== undefined) setTimeout(() => { try { c.close(); } catch { /* closed */ } }, closeAt);
        },
      }),
    );

  test('silence stalls at the idle budget', async () => {
    const t0 = Date.now();
    const err = await readStream(streamOf([]), () => {}, { idleMs: 30 }).then(() => null, (e) => e);
    expect(String(err.message)).toContain('stalled');
    expect(Date.now() - t0).toBeLessThan(110);
  });

  test('SSE keep-alive comments buy four times the idle budget, not immortality', async () => {
    const t0 = Date.now();
    const err = await readStream(streamOf([{ at: 0, text: ': ping\n\n' }]), () => {}, { idleMs: 30 }).then(() => null, (e) => e);
    expect(String(err.message)).toContain('stalled');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(105);
  });

  test('real data resets the idle clock', async () => {
    const data = (s: string) => `data: {"choices":[{"delta":{"content":"${s}"}}]}\n\n`;
    const out = await readStream(
      streamOf(
        [
          { at: 20, text: data('a') },
          { at: 45, text: data('b') },
          { at: 70, text: 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' },
        ],
        75,
      ),
      () => {},
      { idleMs: 35 },
    );
    expect(out.choices[0].message.content).toBe('ab');
  });
});
