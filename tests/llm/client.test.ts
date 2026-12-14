import { describe, expect, test } from 'bun:test';
import { ContextOverflowError, InfraError, OpenAIClient, RequestRejectedError } from '../../src/llm/client';
import { nonRetryableCode } from '../../src/llm/errors';
import { profileFor } from '../../src/llm/profiles';
import type { ToolSchema } from '../../src/llm/types';

type Seen = { url: string; body: any; headers: any };

function fakeFetch(responses: Array<{ status: number; body?: unknown }>, seen: Seen[] = []) {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
    const r = responses.shift()!;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  }) as unknown as typeof fetch;
}

const ok = (message: unknown) => ({
  status: 200,
  body: { choices: [{ message }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
});

const READ: ToolSchema = { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } };

describe('OpenAIClient', () => {
  test('requests carry a parmanu User-Agent (some gateways reject unknown UAs)', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), fetchFn: fakeFetch([ok({ content: 'x' })], seen) });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(seen[0]!.headers['user-agent']).toBe('parmanu');
  });

  test('parses native tool calls and sends tools', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1/',
      profile: profileFor('qwen3.5-9b'),
      fetchFn: fakeFetch([ok({ content: '', tool_calls: [{ id: 't1', function: { name: 'read', arguments: '{"path":"a.py"}' } }] })], seen),
    });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [READ] });
    expect(seen[0].url).toBe('http://x/v1/chat/completions');
    expect(seen[0].body.tools[0].function.name).toBe('read');
    expect(r.toolCalls).toEqual([{ id: 't1', name: 'read', args: { path: 'a.py' } }]);
    expect(r.usage).toEqual({ prompt: 3, completion: 2 });
  });

  test('missing and repeated call ids cannot overwrite another result in a batch', async () => {
    const tool_calls = [undefined, 'call_0', 'call_0', 'server-id'].map((id) => ({ id, function: { name: 'read', arguments: '{}' } }));
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), fetchFn: fakeFetch([ok({ tool_calls })]) });
    const ids = (await c.chat({ messages: [] })).toolCalls.map((call) => call.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids[1]).toBe('call_0');
    expect(ids[3]).toBe('server-id');
  });

  test('falls back to parsing tool calls from text', async () => {
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.5-9b'),
      fetchFn: fakeFetch([ok({ content: '<tool_call>{"name":"read","arguments":{"path":"b"}}</tool_call>' })]),
    });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [READ] });
    expect(r.toolCalls.map((t) => t.name)).toEqual(['read']);
  });

  test('sends chat_template_kwargs for gemma', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('gemma-4-12b'), fetchFn: fakeFetch([ok({ content: 'x' })], seen) });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(seen[0].body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  test('retries a 503 once, then succeeds', async () => {
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.5-9b'),
      backoffMs: 1,
      fetchFn: fakeFetch([{ status: 503 }, ok({ content: 'ready' })]),
    });
    expect((await c.chat({ messages: [{ role: 'user', content: 'hi' }] })).content).toBe('ready');
  });

  test('a request that runs out the caller time limit is not sent again', async () => {
    let attempts = 0;
    const hang = (async () => {
      attempts++;
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }) as unknown as typeof fetch;
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.5-9b'), backoffMs: 1, fetchFn: hang });
    const err = await c.chat({ messages: [{ role: 'user', content: 'hi' }], timeoutMs: 50 }).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(String(err.message)).toContain('TimeoutError');
    expect(attempts).toBe(1);
  });

  test('401 throws InfraError immediately and never leaks the key', async () => {
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      apiKey: 'sekrit',
      profile: profileFor('qwen3.5-9b'),
      backoffMs: 1,
      fetchFn: fakeFetch([{ status: 401 }, ok({ content: 'never' })]),
    });
    const err = await c.chat({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(String(err.message)).not.toContain('sekrit');
  });

  test('counts malformed native arguments as parse failures', async () => {
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.5-9b'),
      fetchFn: fakeFetch([ok({ content: '', tool_calls: [{ id: 't', function: { name: 'read', arguments: '{bad' } }] })]),
    });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [READ] });
    expect(r.parseFailures).toBe(1);
    expect(r.toolCalls).toEqual([]);
  });

  test('a reply cut off at the token limit with no tool call is retried with double the limit, and the limit stays raised', async () => {
    const seen: Seen[] = [];
    const cut = { status: 200, body: { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 5, completion_tokens: 8192 } } };
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.8-27b'),
      fetchFn: fakeFetch([cut, ok({ content: '', tool_calls: [{ id: 't', function: { name: 'read', arguments: '{}' } }] }), ok({ content: 'x' })], seen),
    });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [READ] });
    expect(seen.map((s) => s.body.max_tokens)).toEqual([8192, 16384]);
    expect(r.toolCalls.map((t) => t.name)).toEqual(['read']);
    expect(r.truncated).toBe(false);
    // Both attempts count toward usage.
    expect(r.usage).toEqual({ prompt: 8, completion: 8194 });
    await c.chat({ messages: [{ role: 'user', content: 'again' }] });
    expect(seen[2].body.max_tokens).toBe(16384);
  });

  test('stops raising the limit at the ceiling and reports the reply as truncated', async () => {
    const seen: Seen[] = [];
    const cut = () => ({ status: 200, body: { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: {} } });
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.8-27b'), fetchFn: fakeFetch([cut(), cut()], seen) });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(seen.map((s) => s.body.max_tokens)).toEqual([8192, 16384]);
    expect(r.truncated).toBe(true);
  });

  test('an explicit maxTokens is honoured and never raised', async () => {
    const seen: Seen[] = [];
    const cut = { status: 200, body: { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: {} } };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.8-27b'), fetchFn: fakeFetch([cut], seen) });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 200 });
    expect(seen.map((s) => s.body.max_tokens)).toEqual([200]);
    expect(r.truncated).toBe(true);
  });

  test('think: false turns thinking off for that request', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.8-27b'), fetchFn: fakeFetch([ok({ content: 'a' }), ok({ content: 'b' })], seen) });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }], think: false });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(seen[0].body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(seen[1].body.chat_template_kwargs).toBeUndefined();
  });

  test('think: true turns thinking on for that request, over a server started with reasoning off', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.5-9b'), fetchFn: fakeFetch([ok({ content: 'a' })], seen) });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }], think: true, thinkBudget: 2048 });
    expect(seen[0].body.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(seen[0].body.thinking_budget_tokens).toBe(2048);
  });

  test('caps thinking per turn with the profile budget, but not when thinking is off', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.8-27b'), fetchFn: fakeFetch([ok({ content: 'a' }), ok({ content: 'b' })], seen) });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }], think: false });
    expect(seen[0].body.thinking_budget_tokens).toBe(3072);
    expect(seen[0].body.reasoning_budget_message).toContain('act');
    expect(seen[1].body.thinking_budget_tokens).toBeUndefined();
    const unlimited = new OpenAIClient({ baseUrl: 'http://x/v1', profile: { ...profileFor('m'), thinkBudget: -1 }, fetchFn: fakeFetch([ok({ content: 'c' })], seen) });
    await unlimited.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(seen[2].body.thinking_budget_tokens).toBeUndefined();
  });

  test('text tool mode documents tools in the system prompt and maps tool results to user turns', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: { ...profileFor('m'), toolMode: 'text' }, fetchFn: fakeFetch([ok({ content: 'x' })], seen) });
    await c.chat({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read', args: { path: 'p' } }] },
        { role: 'tool', content: 'file text', toolCallId: 'a' },
      ],
      tools: [READ],
    });
    const body = seen[0].body;
    expect(body.tools).toBeUndefined();
    expect(body.messages[0].content).toContain('<tool_call>');
    expect(body.messages[0].content).toContain('Call tools in this format');
    expect(body.messages[2]).toEqual({ role: 'user', content: 'Tool result:\nfile text' });
  });

  test('tool errors are explicit in both native and text wire formats', async () => {
    const seen: Seen[] = [];
    const messages = [
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'a', name: 'read', args: { path: 'p' } }] },
      { role: 'tool' as const, content: 'file not found', toolCallId: 'a', isError: true },
    ];
    for (const toolMode of ['native', 'text'] as const) {
      const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: { ...profileFor('m'), toolMode }, fetchFn: fakeFetch([ok({ content: 'x' })], seen) });
      await c.chat({ messages, tools: [READ] });
      const result = seen.at(-1)!.body.messages.at(-1);
      expect(result.content).toContain('Tool error');
      expect(result.content).toContain('file not found');
    }
  });

  test('a request can replace the end-of-thinking message', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.8-27b'), fetchFn: fakeFetch([ok({ content: 'a' })], seen) });
    await c.chat({ messages: [{ role: 'user', content: 'hi' }], budgetMessage: 'write the files' });
    expect(seen[0].body.reasoning_budget_message).toBe('write the files');
  });

  test('drops tool calls from a reply cut off at the output limit', async () => {
    const cut = {
      status: 200,
      body: { choices: [{ message: { content: '', tool_calls: [{ id: 't', function: { name: 'read', arguments: '{"path":"a"}' } }] }, finish_reason: 'length' }], usage: {} },
    };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), fetchFn: fakeFetch([cut]) });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 });
    expect(r.toolCalls).toEqual([]);
    expect(r.truncated).toBe(true);
  });

  test('recovers a tool call written inside the thinking block', async () => {
    const msg = { content: '', reasoning_content: 'plan\n<tool_call>{"name": "read", "arguments": {"path": "b"}}</tool_call>' };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), fetchFn: fakeFetch([ok(msg)]) });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.toolCalls.map((t) => [t.name, t.args])).toEqual([['read', { path: 'b' }]]);
  });

  test('reports prefix-cache hits from server timings', async () => {
    const res = { status: 200, body: { choices: [{ message: { content: 'x' } }], usage: {}, timings: { cache_n: 900, prompt_n: 100 } } };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), fetchFn: fakeFetch([res]) });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.cache).toEqual({ hit: 900, prompt: 1000 });
  });

  test('a user message with images is sent as text and image_url parts; others stay plain strings', async () => {
    const seen: Seen[] = [];
    const msgs = [
      { role: 'user' as const, content: 'what is this?', images: [{ mime: 'image/png', data: 'iVBORw0K' }] },
      { role: 'assistant' as const, content: 'a cat' },
      { role: 'user' as const, content: 'thanks' },
    ];
    for (const toolMode of ['native', 'text'] as const) {
      const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: { ...profileFor('m'), toolMode }, fetchFn: fakeFetch([ok({ content: 'x' })], seen) });
      await c.chat({ messages: msgs });
      expect(seen.at(-1)!.body.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0K' } }] },
        { role: 'assistant', content: 'a cat' },
        { role: 'user', content: 'thanks' },
      ]);
    }
  });
});

describe('OpenAIClient failure messages', () => {
  // Bun reports a refused connection as a plain Error whose only useful property is the code.
  const refuse = () =>
    (async () => {
      throw Object.assign(new Error('Connection refused'), { code: 'ConnectionRefused' });
    }) as unknown as typeof fetch;
  const hi = { messages: [{ role: 'user' as const, content: 'hi' }] };

  test('a refused connection to an address on this machine says that nothing is listening there', async () => {
    for (const baseUrl of ['http://localhost:8080/v1', 'http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1', 'http://0.0.0.0:8080/v1']) {
      const c = new OpenAIClient({ baseUrl, profile: profileFor('qwen3.5-9b'), backoffMs: 1, fetchFn: refuse() });
      const err = await c.chat(hi).catch((e) => e);
      expect(err).toBeInstanceOf(InfraError);
      expect(String(err.message)).toContain(`nothing is listening at ${baseUrl}`);
      expect(String(err.message)).toContain('--base-url');
    }
  });

  test('a key carried in the base URL is not repeated in the message', async () => {
    const c = new OpenAIClient({ baseUrl: 'http://localhost:8080/v1?api-key=sekrit', profile: profileFor('qwen3.5-9b'), backoffMs: 1, fetchFn: refuse() });
    const err = await c.chat(hi).catch((e) => e);
    expect(String(err.message)).toContain('nothing is listening at http://localhost:8080/v1');
    expect(String(err.message)).not.toContain('sekrit');
  });

  test('a refused connection elsewhere does not say that nothing is listening on this machine', async () => {
    const c = new OpenAIClient({ baseUrl: 'http://models.example:8080/v1', profile: profileFor('qwen3.5-9b'), backoffMs: 1, fetchFn: refuse() });
    const err = await c.chat(hi).catch((e) => e);
    expect(String(err.message)).toContain('ConnectionRefused');
    expect(String(err.message)).not.toContain('nothing is listening');
  });

  test('404 names the address and the model and points at --base-url', async () => {
    const seen: Seen[] = [];
    const profile = profileFor('qwen3.5-9b');
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile, backoffMs: 1, fetchFn: fakeFetch([{ status: 404 }, ok({ content: 'never' })], seen) });
    const err = await c.chat(hi).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(String(err.message)).toContain('http://x/v1 has no chat/completions endpoint');
    expect(String(err.message)).toContain(`does not serve the model ${profile.model}`);
    expect(String(err.message)).toContain('--base-url');
    expect(seen.length).toBe(1);
  });
});

describe('OpenAIClient context overflow', () => {
  const hi = { messages: [{ role: 'user' as const, content: 'hi' }] };

  test('an over-long prompt is rejected as ContextOverflowError and is not sent again, whatever the status', async () => {
    // llama.cpp answers 400 with the reason in the message; OpenAI-style servers use the code; some proxies answer 413.
    for (const rejected of [
      { status: 400, body: { error: { code: 400, message: 'the request exceeds the available context size, try increasing it', type: 'exceeded_context_size' } } },
      { status: 400, body: { error: { message: 'your context window has been exceeded' } } },
      { status: 400, body: { error: { message: 'context window size exceeded: 9000 tokens requested' } } },
      { status: 500, body: { error: { code: 'context_length_exceeded', message: 'internal failure' } } },
      { status: 400, body: { error: { message: 'maximum prompt length is 8192 tokens' } } },
      { status: 400, body: { error: { message: "exceeded the model's context size" } } },
      { status: 400, body: { error: { message: 'input token count 9999 exceeds the maximum' } } },
      { status: 413, body: {} },
    ]) {
      const seen: Seen[] = [];
      const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.5-9b'), backoffMs: 1, fetchFn: fakeFetch([rejected, ok({ content: 'never' })], seen) });
      const err = await c.chat(hi).catch((e) => e);
      expect(err).toBeInstanceOf(ContextOverflowError);
      expect(String(err.message)).toBe(`LLM request rejected: the context no longer fits the model's window (HTTP ${rejected.status})`);
      expect(seen.length).toBe(1);
    }
  });

  test('a context window mentioned without an over-long prompt is not an overflow', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.5-9b'),
      backoffMs: 1,
      fetchFn: fakeFetch([{ status: 400, body: { error: { message: 'the context window is full; lower max_tokens' } } }, ok({ content: 'never' })], seen),
    });
    const err = await c.chat(hi).catch((e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(err).not.toBeInstanceOf(ContextOverflowError);
    expect(seen.length).toBe(1);
  });

  test('a rate limit is not an overflow and is retried as before', async () => {
    for (const limited of [
      { status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached for requests' } } },
      { status: 503, body: { error: { message: 'too many requests; the context window is full' } } },
      { status: 503, body: { error: { message: 'throttled: input token count exceeds the maximum for now' } } },
    ]) {
      const seen: Seen[] = [];
      const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('qwen3.5-9b'), backoffMs: 1, fetchFn: fakeFetch([limited, ok({ content: 'later' })], seen) });
      expect((await c.chat(hi)).content).toBe('later');
      expect(seen.length).toBe(2);
    }

  });

  test('nonRetryableCode reads a structured code or type and a code named in prose, and nothing else', () => {
    expect(nonRetryableCode(JSON.stringify({ error: { code: 'insufficient_quota', message: 'x' } }))).toBe('insufficient_quota');
    expect(nonRetryableCode(JSON.stringify({ error: { type: 'authentication_error', message: 'x' } }))).toBe('authentication_error');
    expect(nonRetryableCode('gateway failed: billing_hard_limit_reached upstream')).toBe('billing_hard_limit_reached');
    expect(nonRetryableCode(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }))).toBeNull();
    expect(nonRetryableCode(JSON.stringify({ error: { code: 'server_error', message: 'mentions insufficient_quota in passing' } }))).toBeNull();
    expect(nonRetryableCode('plain server error')).toBeNull();
  });

  test('a 429 naming exhausted quota is rejected at once, not retried', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.5-9b'),
      backoffMs: 1,
      retries: 3,
      fetchFn: fakeFetch([
        { status: 429, body: { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } } },
        ok({ content: 'never' }),
      ], seen),
    });
    const err = await c.chat(hi).catch((e) => e);
    expect(err).toBeInstanceOf(RequestRejectedError);
    expect((err as Error).message).toContain('insufficient_quota');
    expect(seen.length).toBe(1);
  });

  test('a 200 whose error body names exhausted quota is rejected at once, not retried', async () => {
    const seen: Seen[] = [];
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('qwen3.5-9b'),
      backoffMs: 1,
      retries: 3,
      fetchFn: fakeFetch([
        { status: 200, body: { error: { code: 'usage_limit_reached', message: 'limit reached' } } },
        ok({ content: 'never' }),
      ], seen),
    });
    const err = await c.chat(hi).catch((e) => e);
    expect(err).toBeInstanceOf(RequestRejectedError);
    expect(seen.length).toBe(1);
  });

  test('a 200 whose error body names pictures under a generic type still classifies as a rejection the loop can sanitize', async () => {
    const seen: Seen[] = [];
    const fake = { status: 200, body: { error: { type: 'invalid_request_error', code: 'invalid_image', message: 'image input is not supported by this model' } } };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), backoffMs: 1, retries: 1, fetchFn: fakeFetch([fake, fake], seen) });
    const err: any = await c.chat(hi).catch((e) => e);
    expect(err).toBeInstanceOf(RequestRejectedError);
    expect(err.status).toBe(400);
    expect(err.kind).toBe('image');
    expect(seen.length).toBe(2);
  });

  test('vendor tool-call fields are kept on the call and replayed verbatim; message reasoning_details too', async () => {
    const seen: Seen[] = [];
    const extra = { extra_content: { google: { thought_signature: 'sig-123' } } };
    const c = new OpenAIClient({
      baseUrl: 'http://x/v1',
      profile: profileFor('gemini-model'),
      fetchFn: fakeFetch([
        ok({ content: '', reasoning_details: [{ type: 'reasoning.text', text: 'plan' }], tool_calls: [{ id: 't1', function: { name: 'read', arguments: '{"path":"a.py"}' }, ...extra }] }),
        ok({ content: 'done' }),
      ], seen),
    });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [READ] });
    expect(r.toolCalls[0]!.extra).toEqual(extra);
    expect(r.reasoningDetails).toEqual([{ type: 'reasoning.text', text: 'plan' }]);
    await c.chat({
      messages: [
        { role: 'assistant', content: '', toolCalls: r.toolCalls, reasoningDetails: r.reasoningDetails },
        { role: 'tool', toolCallId: 't1', content: 'x' },
      ],
      tools: [READ],
    });
    const wire = seen[1]!.body.messages[0];
    expect(wire.tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'sig-123' } });
    expect(wire.reasoning_details).toEqual([{ type: 'reasoning.text', text: 'plan' }]);
  });

  test('DeepSeek cache-hit tokens and OpenRouter cost are read into the result', async () => {
    const res = {
      status: 200,
      body: { choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 42, cost: 0.0012 } },
    };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('deepseek-model'), fetchFn: fakeFetch([res]) });
    const r = await c.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(r.cache).toEqual({ hit: 42, prompt: 100 });
    expect(r.usage).toEqual({ prompt: 100, completion: 5, cost: 0.0012 });
  });

  test('a 200 carrying an error body is resent, and exhausted fake-200s classify like a rejection', async () => {
    const seen: Seen[] = [];
    const fake = { status: 200, body: { error: { message: 'invalid image input' } } };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), backoffMs: 1, fetchFn: fakeFetch([fake, ok({ content: 'x' })], seen) });
    expect((await c.chat({ messages: [{ role: 'user', content: 'hi' }] })).content).toBe('x');
    expect(seen.length).toBe(2);
    const c2 = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), backoffMs: 1, fetchFn: fakeFetch([fake, fake]) });
    const err: any = await c2.chat({ messages: [{ role: 'user', content: 'hi' }] }).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(InfraError);
    expect(err.kind).toBe('image');
  });

  test('a rejection is classified from its nested gateway body, without quoting it in the message', async () => {
    const res = { status: 400, body: { error: { error: { message: 'thinking signature is invalid' } } } };
    const c = new OpenAIClient({ baseUrl: 'http://x/v1', profile: profileFor('m'), fetchFn: fakeFetch([res]) });
    const err: any = await c.chat({ messages: [{ role: 'user', content: 'hi' }] }).then(() => null, (e) => e);
    expect(err.status).toBe(400);
    expect(err.kind).toBe('reasoning');
    expect(err.detail).toContain('thinking signature is invalid');
    expect(err.message).not.toContain('thinking signature is invalid');
  });
});
