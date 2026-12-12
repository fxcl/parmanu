import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { Transport } from '../../src/mcp/client';
import { McpManager } from '../../src/mcp/manager';
import { ChatRuntime } from '../../src/runtime/chat';
import { App } from '../../src/tui/app';
import { setPalette } from '../../src/tui/style';
import { LIGHT } from '../../src/tui/theme';
import { FakeLLM, lastUser, say } from '../helpers/fake-llm';
import { FakeTerminal } from '../helpers/fake-term';
import { handle } from '../helpers/mcp-server';
import { fixtureFiles, makeRepo } from '../helpers/repo';

afterEach(() => setPalette(LIGHT));

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
}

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

async function setup(llm: FakeLLM) {
  const root = makeRepo(fixtureFiles('js-add'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-appm-')) };
  const mcp = new McpManager([{ name: 'docs', type: 'stdio', command: 'x', args: [], env: {}, source: 'test' }], {
    root,
    timeoutMs: 5000,
    toolTimeoutMs: 5000,
    connect: () => memTransport(),
  });
  await mcp.start();
  const rt = new ChatRuntime({
    root,
    env,
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => llm,
    mcp,
  });
  const term = new FakeTerminal(110, 30);
  const app = new App(rt, term, {
    root,
    version: '0.1.0',
    env,
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    history: [],
    saveHistory: () => {},
    listModels: async () => [],
    mcp,
  });
  return { app, term, rt, mcp };
}

describe('App: MCP servers', () => {
  test('/mcp lists the servers and tools; an MCP prompt runs as a slash command', async () => {
    const fake = new FakeLLM([say('reviewed')]);
    const { app, term, rt, mcp } = await setup(fake);
    app.start();
    term.send('/mcp\r');
    await until(() => term.text().includes('MCP servers:'));
    expect(term.text()).toContain('docs  connected (stdio)  2 tools, 1 prompt, 1 resource');
    term.send('/mcp tools docs\r');
    await until(() => term.text().includes('mcp__docs__echo (read-only)'));
    expect(term.text()).toContain('mcp__docs__fail');
    term.send('/mcp__docs__review\r');
    await until(() => term.text().includes('missing file'));
    term.send('/mcp__docs__review math.js speed\r');
    await until(() => !rt.busy && term.text().includes('reviewed'));
    const user = lastUser(fake.requests[0]!);
    expect(user).toContain('Review math.js for speed.');
    term.send('/mcp reconnect docs\r');
    await until(() => term.text().includes('Reconnected docs: 2 tools.'));
    await mcp.close();
  });

  test('the slash menu offers MCP prompts and the @ menu offers MCP resources', async () => {
    const { app, term, mcp } = await setup(new FakeLLM([]));
    app.start();
    term.send('/mcp__');
    await until(() => term.text().includes('Review a file <file> [focus]'));
    term.send('\x15');
    term.send('@docs:');
    await until(() => term.text().includes('@docs:note://hello'));
    expect(term.text()).toContain('Hello note');
    await mcp.close();
  });
});
