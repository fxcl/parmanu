import { afterAll, describe, expect, test } from 'bun:test';
import { AnthropicClient } from '../../src/llm/anthropic';
import { ContextOverflowError, RequestRejectedError } from '../../src/llm/client';
import type { Message } from '../../src/llm/types';

type Reply = { status?: number; headers?: Record<string, string>; body?: unknown; sse?: unknown[] };
const queue: Reply[] = [];
const bodies: any[] = [];
const heads: Headers[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    bodies.push(await req.json());
    heads.push(req.headers);
    const r = queue.shift() ?? { body: {} };
    if (r.sse) {
      const text = r.sse.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json(r.body ?? {}, { status: r.status ?? 200, headers: r.headers });
  },
});
afterAll(() => server.stop(true));
const client = () => new AnthropicClient({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'sk-test-123', model: 'claude-test', maxOutput: 4096, backoffMs: 1 });

const toolReply = {
  content: [
    { type: 'thinking', thinking: 'plan', signature: 'sig1' },
    { type: 'text', text: 'reading' },
    { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a.ts' } },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 },
};
const tools = [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];

describe('AnthropicClient', () => {
  test('a tool-use round trip: request shape, result, cache usage, thinking blocks sent back', async () => {
    queue.push({ body: toolReply });
    const c = client();
    const msgs: Message[] = [
      { role: 'system', content: 'you are parmanu' },
      { role: 'user', content: 'fix it' },
    ];
    const r = await c.chat({ messages: msgs, tools, thinkBudget: 2048 });
    expect(r).toEqual({
      content: 'reading',
      toolCalls: [{ id: 'tu_1', name: 'read', args: { path: 'a.ts' } }],
      usage: { prompt: 100, completion: 5 },
      parseFailures: 0,
      truncated: false,
      cache: { hit: 90, prompt: 100 },
    });
    const b = bodies.at(-1);
    expect(heads.at(-1)!.get('x-api-key')).toBe('sk-test-123');
    expect(heads.at(-1)!.get('anthropic-version')).toBe('2023-06-01');
    expect(heads.at(-1)!.get('user-agent')).toBe('parmanu');
    expect(b.model).toBe('claude-test');
    expect(b.system).toEqual([{ type: 'text', text: 'you are parmanu', cache_control: { type: 'ephemeral' } }]);
    expect(b.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'fix it', cache_control: { type: 'ephemeral' } }] }]);
    expect(b.tools).toEqual([{ name: 'read', description: 'read a file', input_schema: tools[0]!.parameters, cache_control: { type: 'ephemeral' } }]);
    expect(b.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
    expect(b.max_tokens).toBeGreaterThan(2048);
    expect(b.temperature).toBeUndefined();

    queue.push({ body: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } } });
    const next: Message[] = [
      ...msgs,
      { role: 'assistant', content: 'reading', toolCalls: r.toolCalls },
      { role: 'tool', toolCallId: 'tu_1', content: 'const a = 1' },
      { role: 'user', content: 'and also' },
    ];
    expect((await c.chat({ messages: next, tools, thinkBudget: 2048 })).content).toBe('done');
    expect(bodies.at(-1).messages).toEqual([
      { role: 'user', content: 'fix it' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig1' },
          { type: 'text', text: 'reading' },
          { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a.ts' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'const a = 1' }, { type: 'text', text: 'and also', cache_control: { type: 'ephemeral' } }] },
    ]);
  });

  test('a failed tool result carries is_error without changing its content', async () => {
    queue.push({ body: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    await client().chat({
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'read', args: {} }] },
        { role: 'tool', toolCallId: 'old', content: 'file not found', isError: true },
      ],
    });
    expect(bodies.at(-1).messages[1].content).toEqual([{ type: 'tool_result', tool_use_id: 'old', content: 'file not found', is_error: true, cache_control: { type: 'ephemeral' } }]);
  });

  test('thinking is off for think:false, and when a tool-use turn lost its thinking blocks (a resumed session)', async () => {
    queue.push({ body: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    await client().chat({ messages: [{ role: 'user', content: 'x' }], thinkBudget: 2048, think: false, temperature: 0.5 });
    expect(bodies.at(-1).thinking).toBeUndefined();
    expect(bodies.at(-1).temperature).toBe(0.5);
    queue.push({ body: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    await client().chat({
      messages: [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'read', args: {} }] },
        { role: 'tool', toolCallId: 'old', content: 'r' },
      ],
      thinkBudget: 2048,
    });
    expect(bodies.at(-1).thinking).toBeUndefined();
    expect(bodies.at(-1).messages[1].content).toEqual([{ type: 'tool_use', id: 'old', name: 'read', input: {} }]);
  });

  test('streaming rebuilds the same result and passes text and thinking as it arrives', async () => {
    queue.push({
      sse: [
        { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 90 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'pl' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'an' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig1' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'read' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ing' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_1', name: 'read', input: {} } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.ts"}' } },
        { type: 'content_block_stop', index: 2 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ],
    });
    const c = client();
    const deltas: Array<Record<string, string>> = [];
    c.onDelta = (d) => deltas.push(d);
    const r = await c.chat({ messages: [{ role: 'user', content: 'fix it' }], tools, thinkBudget: 2048 });
    expect(bodies.at(-1).stream).toBe(true);
    expect(r).toEqual({
      content: 'reading',
      toolCalls: [{ id: 'tu_1', name: 'read', args: { path: 'a.ts' } }],
      usage: { prompt: 100, completion: 5 },
      parseFailures: 0,
      truncated: false,
      cache: { hit: 90, prompt: 100 },
    });
    expect(deltas).toEqual([
      { reasoning: 'pl' },
      { reasoning: 'an' },
      { content: 'read' },
      { content: 'ing' },
      { tool: 'read', toolArgs: '{"path":' },
      { tool: 'read', toolArgs: '"a.ts"}' },
    ]);
  });

  test('max_tokens drops half-written tool calls; 429 and 529 are retried; 400 is not', async () => {
    queue.push({ body: { content: [{ type: 'tool_use', id: 't', name: 'read', input: {} }], stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 1 } } });
    const cut = await client().chat({ messages: [{ role: 'user', content: 'x' }] });
    expect(cut.truncated).toBe(true);
    expect(cut.toolCalls).toEqual([]);
    queue.push({ status: 429, headers: { 'retry-after': '0' }, body: { error: {} } });
    queue.push({ status: 529, body: { error: {} } });
    queue.push({ body: { content: [{ type: 'text', text: 'finally' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    const n = bodies.length;
    expect((await client().chat({ messages: [{ role: 'user', content: 'x' }] })).content).toBe('finally');
    expect(bodies.length - n).toBe(3);
    queue.push({ status: 400, body: { error: { message: 'bad' } } });
    const err = await client().chat({ messages: [{ role: 'user', content: 'x' }] }).then(() => '', (e: Error) => e.message);
    expect(err).toContain('HTTP 400');
    expect(err).not.toContain('sk-test-123');
  });

  test('a 429 naming exhausted quota is rejected at once, not retried', async () => {
    queue.push({ status: 429, body: { error: { type: 'insufficient_quota', message: 'You exceeded your current quota' } } });
    queue.push({ body: { content: [{ type: 'text', text: 'never' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    const n = bodies.length;
    const err = await client().chat({ messages: [{ role: 'user', content: 'x' }] }).then(() => new Error('no error'), (e: Error) => e);
    expect(err).toBeInstanceOf(RequestRejectedError);
    expect(err.message).toContain('insufficient_quota');
    expect(bodies.length - n).toBe(1);
    queue.shift(); // drop the unconsumed success reply
  });

  test('the error of a rejected request never repeats the server\'s own text, and a prompt too long is told apart', async () => {
    queue.push({ status: 400, body: { error: { message: 'the model does not support that' } } });
    const err = await client().chat({ messages: [{ role: 'user', content: 'x' }] }).then(() => '', (e: Error) => e.message);
    expect(err).toContain('HTTP 400');
    expect(err).not.toContain('the model does not support that');

    queue.push({ status: 400, body: { error: { type: 'invalid_request_error', message: 'prompt is too long: 250000 tokens > 200000 maximum' } } });
    const over = await client().chat({ messages: [{ role: 'user', content: 'x' }] }).then(
      () => new Error('no error'),
      (e: Error) => e,
    );
    expect(over).toBeInstanceOf(ContextOverflowError);
    expect(over.message).toContain('the context no longer fits');
    expect(over.message).not.toContain('250000');
  });

  test('a stream that ends without its stop marker is an error, not a half answer', async () => {
    queue.push({
      sse: [
        { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } },
      ],
    });
    const c = client();
    c.onDelta = () => {};
    const err = await c.chat({ messages: [{ role: 'user', content: 'x' }] }).then(() => '', (e: Error) => e.message);
    expect(err).toContain('cut off before it finished');
  });

  test('a user message with images is sent as a text block and base64 image blocks', async () => {
    queue.push({ body: { content: [{ type: 'text', text: 'a cat' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    await client().chat({ messages: [{ role: 'user', content: 'what is this?', images: [{ mime: 'image/jpeg', data: '/9j/4AAQ' }] }] });
    expect(bodies.at(-1).messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' }, cache_control: { type: 'ephemeral' } },
        ],
      },
    ]);

  });

  test('unsendable thinking residue is cleaned, cache breakpoints stay within budget, and stripReasoning sends none', async () => {
    queue.push({
      body: {
        content: [
          { type: 'thinking', thinking: 'unsigned residue' },
          { type: 'redacted_thinking', data: '' },
          { type: 'thinking', thinking: 'unsigned too', signature: '' },
          { type: 'thinking', thinking: 'valid plan', signature: 'sig-ok' },
          { type: 'text', text: '' },
          { type: 'tool_use', id: 'tu_9', name: 'read', input: { path: 'a.ts' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    const c = client();
    const first = await c.chat({ messages: [{ role: 'user', content: 'fix it' }], tools, thinkBudget: 2048 });
    queue.push({ body: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } } });
    await c.chat({
      messages: [
        { role: 'user', content: 'fix it' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: 'tu_9', content: 'const a = 1' },
      ],
      tools,
      thinkBudget: 2048,
    });
    const sent = bodies.at(-1);
    expect(sent.messages[1].content).toEqual([
      { type: 'thinking', thinking: 'valid plan', signature: 'sig-ok' },
      { type: 'tool_use', id: 'tu_9', name: 'read', input: { path: 'a.ts' } },
    ]);
    const breaks = JSON.stringify(sent).match(/cache_control/g) ?? [];
    expect(breaks.length).toBeLessThanOrEqual(4);
    expect(breaks.length).toBe(2); // no system message here: last tool + last message block
    queue.push({ body: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } } });
    await c.chat({
      messages: [
        { role: 'user', content: 'fix it' },
        { role: 'assistant', content: '', toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: 'tu_9', content: 'const a = 1' },
      ],
      tools,
      stripReasoning: true,
    });
    expect(bodies.at(-1).messages[1].content).toEqual([{ type: 'tool_use', id: 'tu_9', name: 'read', input: { path: 'a.ts' } }]);
  });

  test('hasCarriedReasoning reports the thinking blocks held for a tool call, and none once stripped', async () => {
    queue.push({ body: toolReply });
    const c = client();
    const first = await c.chat({ messages: [{ role: 'user', content: 'fix it' }], tools, thinkBudget: 2048 });
    const turn: Message[] = [{ role: 'assistant', content: 'reading', toolCalls: first.toolCalls }];
    // The session message carries no reasoning field; the blocks live only in this client.
    expect(turn[0]!.reasoningDetails).toBeUndefined();
    expect(c.hasCarriedReasoning(turn)).toBe(true);
    expect(c.hasCarriedReasoning([{ role: 'assistant', content: '', toolCalls: [{ id: 'other', name: 'read', args: {} }] }])).toBe(false);
    queue.push({ body: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } } });
    await c.chat({ messages: [{ role: 'user', content: 'fix it' }, ...turn, { role: 'tool', toolCallId: 'tu_1', content: 'x' }], tools, stripReasoning: true });
    expect(c.hasCarriedReasoning(turn)).toBe(false);
  });
});
