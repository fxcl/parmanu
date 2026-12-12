import { afterAll, describe, expect, test } from 'bun:test';
import { AnthropicClient } from '../../src/llm/anthropic';
import { ContextOverflowError, InfraError, OpenAIClient } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';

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

  test('429 is retried once and a success after it resolves with the reply', async () => {
    for (const [name, c] of clients()) {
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
