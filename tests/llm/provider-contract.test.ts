import { afterAll, describe, expect, test } from 'bun:test';
import { AnthropicClient } from '../../src/llm/anthropic';
import { ContextOverflowError, InfraError, OpenAIClient } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';
import { makeClient, profileForModel } from '../../src/models';

type Scripted = { status: number; body: unknown };
/** One queue of scripted failures for both wire formats; the body 'OK' becomes each provider's success shape. */
const queue: Scripted[] = [];
const hits: string[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    hits.push(path);
    const r = queue.shift()!;
    if (r.status === 200) {
      const body = path.endsWith('/messages')
        ? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
        : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
      return Response.json(body);
    }
    return Response.json(r.body, { status: r.status });
  },
});
afterAll(() => server.stop(true));

const clients = (): Array<[string, LLM]> => [
  ['openai', new OpenAIClient({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'sk-test', profile: profileFor('fake-model'), backoffMs: 1 })],
  ['anthropic', new AnthropicClient({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'sk-test', model: 'claude-test', maxOutput: 4096, backoffMs: 1 })],
  // The factory path the chat actually uses: makeClient must hand back clients under the same contract.
  [
    'openai via makeClient',
    makeClient(
      { baseUrl: `http://127.0.0.1:${server.port}/v1`, api: 'openai-completions', models: [] },
      { id: 'fake-model' },
      'sk-test',
      profileForModel({ id: 'fake-model' }),
    ),
  ],
  [
    'anthropic via makeClient',
    makeClient(
      { baseUrl: `http://127.0.0.1:${server.port}/v1`, api: 'anthropic-messages', models: [] },
      { id: 'claude-test' },
      'sk-test',
      profileForModel({ id: 'claude-test' }),
    ),
  ],
];

describe('provider contract', () => {
  test('a prompt too long is a ContextOverflowError whose message never repeats the server body', async () => {
    for (const [name, c] of clients()) {
      queue.length = 0;
      queue.push({ status: 400, body: { error: { message: 'prompt is too long: 250000 tokens > 200000 maximum' } } });
      const e = await c.chat({ messages: [{ role: 'user', content: 'x' }] }).then(
        () => null,
        (e: Error) => e,
      );
      expect(e, name).toBeInstanceOf(ContextOverflowError);
      expect(e!.message, name).toContain('the context no longer fits');
      expect(e!.message, name).not.toContain('250000');
      expect(e!.message, name).not.toContain('sk-test');
    }
  });

  test('a rejected request says the status, never the body', async () => {
    for (const [name, c] of clients()) {
      queue.length = 0;
      queue.push({ status: 400, body: { error: { message: 'the model does not support that thing' } } });
      const e = await c.chat({ messages: [{ role: 'user', content: 'x' }] }).then(
        () => null,
        (e: Error) => e,
      );
      // An overflow is an InfraError too: this has to be the plain one, or a plain refusal would compact the run.
      expect(e, name).toBeInstanceOf(InfraError);
      expect(e, name).not.toBeInstanceOf(ContextOverflowError);
      expect(e!.message, name).toContain('HTTP 400');
      expect(e!.message, name).not.toContain('does not support');
      expect(e!.message, name).not.toContain('sk-test');
    }
  });

  test('402 says the provider wants payment or quota, never the body', async () => {
    for (const [name, c] of clients()) {
      queue.length = 0;
      queue.push({ status: 402, body: { error: { message: 'insufficient balance: 0' } } });
      const e = await c.chat({ messages: [{ role: 'user', content: 'x' }] }).then(
        () => null,
        (e: Error) => e,
      );
      expect(e, name).toBeInstanceOf(InfraError);
      expect(e, name).not.toBeInstanceOf(ContextOverflowError);
      expect(e!.message, name).toContain('HTTP 402');
      expect(e!.message, name).toContain('payment or quota');
      expect(e!.message, name).not.toContain('insufficient balance');
      expect(e!.message, name).not.toContain('sk-test');
    }
  });

  test('a refused loopback connection is tried three times at most, however many retries are configured', async () => {
    let calls = 0;
    const refused = (async () => {
      calls++;
      throw Object.assign(new Error('connect failed'), { code: 'ConnectionRefused' });
    }) as unknown as typeof fetch;
    const base = `http://127.0.0.1:${server.port}/v1`;
    const tries: Array<[string, LLM]> = [
      ['openai', new OpenAIClient({ baseUrl: base, apiKey: 'sk-test', profile: profileFor('fake-model'), retries: 5, backoffMs: 1, fetchFn: refused })],
      ['anthropic', new AnthropicClient({ baseUrl: base, apiKey: 'sk-test', model: 'claude-test', maxOutput: 4096, retries: 5, backoffMs: 1, fetchFn: refused })],
    ];
    for (const [name, c] of tries) {
      calls = 0;
      const e = await c.chat({ messages: [{ role: 'user', content: 'x' }] }).then(
        () => null,
        (e: Error) => e,
      );
      expect(e, name).toBeInstanceOf(InfraError);
      expect(calls, name).toBe(3);
      expect(e!.message, name).toContain('after 3 attempts');
      // Giving up on a refused loopback socket must name the startup race: the server may simply not be up yet.
      expect(e!.message, name).toContain('may not have started yet');
      expect(e!.message, name).toContain('retry in a moment');
    }
  });

  test('429 is retried once and a success after it resolves with the reply', async () => {
    // The makeClient clients carry the production backoff, which would outwait the test timeout;
    // their contract is covered by the non-retrying cases above.
    for (const [name, c] of clients().filter(([name]) => !name.includes('makeClient'))) {
      queue.length = 0;
      hits.length = 0;
      queue.push({ status: 429, body: { error: {} } });
      queue.push({ status: 200, body: 'OK' });
      const r = await c.chat({ messages: [{ role: 'user', content: 'x' }] });
      expect(r.content, name).toBe('ok');
      expect(hits, name).toHaveLength(2);
    }
  });
});
