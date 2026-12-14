import { describe, expect, test } from 'bun:test';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import { ExtHost } from '../../src/ext/host';
import type { Transport } from '../../src/mcp/client';
import { McpManager } from '../../src/mcp/manager';
import { Permissions } from '../../src/perm/policy';
import type { Resources } from '../../src/resources/load';
import { ChatRuntime } from '../../src/runtime/chat';
import type { Tool } from '../../src/tools/types';
import { FakeLLM, say } from '../helpers/fake-llm';
import { handle } from '../helpers/mcp-server';
import { fixtureFiles, makeRepo } from '../helpers/repo';

const named = (name: string): Tool => ({ schema: { name, description: 'synthetic', parameters: { type: 'object', properties: {} } }, readOnly: true, run: async () => '' });

const resources: Resources = { skills: [], prompts: [], contextFiles: false, warnings: [], untrusted: [] };

/** An in-process server: each message is answered on the next tick (as in chat-mcp.test.ts). */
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

/** The names among the chat's extra tools, in the order the model was offered them. */
const EXTRA = ['docs', 'ext_one', 'ext_two', 'mcp__docs__echo', 'mcp__docs__fail', 'web_fetch', 'web_search', 'notebook_read', 'notebook_edit', 'lsp', 'browser', 'bash_background', 'bash_output', 'bash_kill', 'exit_plan_mode', 'todo_write', 'task'];
const extraNames = (fake: FakeLLM) =>
  fake.requests[0]!
    .tools!.map((t) => t.name)
    .filter((n) => EXTRA.includes(n));

describe('the chat extra-tool offer order', () => {
  test('offers the extra tools in order: resources, extensions, MCP, web, notebooks, LSP, browser, background, plan, agents', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const ext = new ExtHost({ cwd: root, note: () => {}, send: () => {} });
    ext.tools.push(named('ext_one'), named('ext_two'));
    const mcp = new McpManager([{ name: 'docs', type: 'stdio', command: 'x', args: [], env: {}, source: 'test' }], {
      root,
      timeoutMs: 5000,
      toolTimeoutMs: 5000,
      connect: () => memTransport(),
    });
    mcp.start();
    const fake = new FakeLLM([say('hi')]);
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
      resources,
      ext,
      mcp,
      permissions: new Permissions({ allow: [], ask: [], deny: [], warnings: [] }, root, 'default'),
    });
    await rt.prompt('hi');
    expect(extraNames(fake)).toEqual([
      'docs',
      'ext_one',
      'ext_two',
      'mcp__docs__echo',
      'mcp__docs__fail',
      'web_fetch',
      'web_search',
      'notebook_read',
      'notebook_edit',
      'lsp',
      'browser',
      'bash_background',
      'bash_output',
      'bash_kill',
      'exit_plan_mode',
      'todo_write',
      'task',
    ]);
    await mcp.close();
  });

  test('leaves out what the chat does not have: no resources, LSP or browser, and ANU_WEB=0 drops the web tools', async () => {
    const fake = new FakeLLM([say('hi')]);
    const rt = new ChatRuntime({
      root: makeRepo(fixtureFiles('js-add')),
      env: { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_WEB: '0', ANU_LSP: '0', ANU_BROWSER_TOOL: '0' },
      model: 'fake-model',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: undefined,
      asker: new HeadlessAsker(),
      includeGlobal: false,
      wallMs: 120_000,
      makeLLM: () => fake,
    });
    await rt.prompt('hi');
    // todo_write/task stay: the chat always contributes its own plan/task tools as the last group.
    expect(extraNames(fake)).toEqual(['notebook_read', 'notebook_edit', 'bash_background', 'bash_output', 'bash_kill', 'todo_write', 'task']);
  });
});
