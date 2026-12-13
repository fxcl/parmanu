import { describe, expect, test } from 'bun:test';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { Transport } from '../../src/mcp/client';
import { McpManager } from '../../src/mcp/manager';
import { Permissions, type Mode } from '../../src/perm/policy';
import { parseRule } from '../../src/perm/rules';
import { ChatRuntime } from '../../src/runtime/chat';
import { FakeLLM, call, lastUser, say } from '../helpers/fake-llm';
import { handle } from '../helpers/mcp-server';
import { fixtureFiles, makeRepo } from '../helpers/repo';

/** An in-process server: each message is answered on the next tick. */
function memTransport(): Transport {
  let onMessage: (m: Record<string, unknown>) => void = () => {};
  return {
    listen: (m) => {
      onMessage = m;
    },
    send: async (msg) => {
      const r = handle(msg);
      if (r) queueMicrotask(() => onMessage(r));
    },
    close: async () => {},
  };
}

function runtime(fake: FakeLLM) {
  const root = makeRepo(fixtureFiles('js-add'));
  const mcp = new McpManager([{ name: 'docs', type: 'stdio', command: 'x', args: [], env: {}, source: 'test' }], {
    root,
    timeoutMs: 5000,
    toolTimeoutMs: 5000,
    connect: () => memTransport(),
  });
  mcp.start();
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
    mcp,
  });
  return { rt, mcp };
}

describe('ChatRuntime with MCP servers', () => {
  test('the servers tools are offered as mcp__server__tool and run; @server:uri reads the resource into the message', async () => {
    const fake = new FakeLLM([call('mcp__docs__echo', { text: 'ping' }), say('it said ping')]);
    const { rt, mcp } = runtime(fake);
    expect((await rt.prompt('echo ping, see @docs:note://hello'))?.summary).toBe('it said ping');
    const names = fake.requests[0]!.tools!.map((t) => t.name);
    expect(names).toContain('mcp__docs__echo');
    expect(names).toContain('mcp__docs__fail');
    const user = lastUser(fake.requests[0]!);
    expect(user).toContain('<resource server="docs" uri="note://hello">\nhello world\n</resource>');
    const tool = fake.requests[1]!.messages.filter((m) => m.role === 'tool').at(-1)!.content;
    expect(tool).toBe('echo: ping');
    rt.mcpChanged();
    await mcp.close();
  });

  test('lazy calls are judged as the underlying tool: a deny rule for it blocks, and discovery runs in plan mode', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const lazyManager = () =>
      new McpManager([{ name: 'docs', type: 'stdio', command: 'x', args: [], env: {}, source: 'test' }], {
        root,
        timeoutMs: 5000,
        toolTimeoutMs: 5000,
        lazy: true,
        connect: () => memTransport(),
      });
    const lazyRuntime = (fake: FakeLLM, mode: Mode, denyText?: string) => {
      const mcp = lazyManager();
      mcp.start();
      const deny = denyText ? parseRule(denyText, 'test') : null;
      const permissions = new Permissions({ allow: [], ask: [], deny: deny ? [deny] : [], warnings: [] }, root, mode);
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
        mcp,
        permissions,
      });
      return { rt, mcp };
    };
    const toolContent = (fake: FakeLLM, req: number) => fake.requests[req]!.messages.filter((m) => m.role === 'tool').at(-1)!.content;

    const deniedFake = new FakeLLM([call('mcp', { op: 'call', server: 'docs', tool: 'fail', args: {} }), say('blocked')]);
    const denied = lazyRuntime(deniedFake, 'auto', 'mcp__docs__fail');
    await denied.rt.prompt('call the failing tool');
    expect(toolContent(deniedFake, 1)).toContain('Denied by the permission rule');
    await denied.mcp.close();

    const listedFake = new FakeLLM([call('mcp', { op: 'list' }), say('listed')]);
    const listed = lazyRuntime(listedFake, 'plan');
    await listed.rt.prompt('what tools are there');
    expect(toolContent(listedFake, 1)).toContain('docs:');
    await listed.mcp.close();
  });
});
