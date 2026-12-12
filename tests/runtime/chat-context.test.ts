import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateInputTokens } from '../../src/agent/request';
import { Session } from '../../src/agent/session';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import { ChatRuntime } from '../../src/runtime/chat';
import { FakeLLM, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function runtime(fake: FakeLLM) {
  const root = makeRepo(fixtureFiles('js-add'));
  const rt = new ChatRuntime({
    root,
    env: { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0' },
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => fake,
  });
  return { rt, root };
}

describe('contextUsage', () => {
  test('before the first message: the system prompt, the tools and the memory files', async () => {
    const { rt, root } = runtime(new FakeLLM([]));
    writeFileSync(join(root, 'AGENTS.md'), 'Run bun test.\n');
    const u = await rt.contextUsage();
    expect(u.window).toBe(32768);
    expect(u.system).toBeGreaterThan(100);
    expect(u.toolCount).toBeGreaterThan(5);
    expect(u.tools).toBeGreaterThan(u.toolCount * 10);
    expect(u).toMatchObject({ messages: 0, messageCount: 0 });
    expect(u.harness).toBeGreaterThan(0);
    expect(u.files).toEqual([{ path: join(root, 'AGENTS.md'), tokens: 4 }]);
  });

  test('conversation usage counts pictures as part of estimated input', async () => {
    const { rt } = runtime(new FakeLLM([]));
    const session = new Session(join(rt.runDir(), 'session.jsonl'));
    const message = { role: 'user' as const, content: 'compare', images: [
      { mime: 'image/png', data: 'YQ==' }, { mime: 'image/png', data: 'Yg==' },
    ] };
    session.push(message);
    const u = await rt.contextUsage();
    expect(u.messageCount).toBe(1);
    expect(u.messages).toBe(estimateInputTokens({ messages: [message] }));
  });

  test('after a message the conversation counts, and the session system message is used', async () => {
    const fake = new FakeLLM([say('The add function subtracts.')]);
    const { rt } = runtime(fake);
    await rt.prompt('what does add do?');
    const u = await rt.contextUsage();
    expect(u.messageCount).toBeGreaterThanOrEqual(2);
    expect(u.messages).toBeGreaterThan(5);
    const sent = fake.requests[0]!.messages.find((m) => m.role === 'system')!.content;
    expect(u.system).toBe(Math.ceil(sent.length / 3.2) + 6);
    expect(u.harness).toBeGreaterThan(0);
  });
});
