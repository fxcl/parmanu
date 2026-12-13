import { describe, expect, test } from 'bun:test';
import type { Transport } from '../../src/mcp/client';
import type { McpServerConfig } from '../../src/mcp/config';
import { McpManager, mcpToolName, promptArgs } from '../../src/mcp/manager';
import { ToolError } from '../../src/tools/types';
import { handle } from '../helpers/mcp-server';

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

const cfg = (name: string): McpServerConfig => ({ name, type: 'stdio', command: name, args: [], env: {}, source: 'test' });

function manager(lazy = false) {
  return new McpManager([cfg('docs'), cfg('broken')], {
    root: process.cwd(),
    timeoutMs: 5000,
    toolTimeoutMs: 5000,
    lazy,
    connect: (c) => {
      if (c.name === 'broken') throw new Error('spawn broken ENOENT');
      return memTransport();
    },
  });
}

const ctx = {} as Parameters<import('../../src/tools/types').Tool['run']>[1];

describe('McpManager', () => {
  test('tools are mcp__server__tool; readOnlyHint makes a tool read-only; an error result is a ToolError', async () => {
    const m = manager();
    await m.ready();
    const tools = m.tools();
    expect(tools.map((t) => [t.schema.name, t.readOnly])).toEqual([
      ['mcp__docs__echo', true],
      ['mcp__docs__fail', false],
    ]);
    expect(tools[0]!.schema.description).toBe('Echoes text (MCP server docs)');
    expect(await tools[0]!.run({ text: 'yo' }, ctx)).toBe('echo: yo');
    await expect(tools[1]!.run({}, ctx)).rejects.toBeInstanceOf(ToolError);
    expect(m.describe()).toEqual(['  docs  connected (stdio)  2 tools, 1 prompt, 1 resource', '  broken  failed: spawn broken ENOENT']);
    await m.close();
  });

  test('lazy mode offers one discovery tool: list, describe and call through it; allTools still lists everything', async () => {
    const m = manager(true);
    await m.ready();
    const tools = m.tools();
    expect(tools.map((t) => t.schema.name)).toEqual(['mcp']);
    expect(m.allTools().map((t) => t.schema.name)).toEqual(['mcp__docs__echo', 'mcp__docs__fail']);
    const meta = tools[0]!;
    expect(await meta.run({ op: 'list' }, ctx)).toContain('docs:\n- echo: Echoes text');
    const described = JSON.parse(await meta.run({ op: 'describe', server: 'docs', tool: 'echo' }, ctx));
    expect(described.name).toBe('mcp__docs__echo');
    expect(described.parameters).toMatchObject({ type: 'object' });
    expect(await meta.run({ op: 'call', server: 'docs', tool: 'echo', args: { text: 'yo' } }, ctx)).toBe('echo: yo');
    await expect(meta.run({ op: 'describe', server: 'docs', tool: 'nope' }, ctx)).rejects.toThrow('no such MCP tool: docs/nope');
    await expect(meta.run({ op: 'dance' }, ctx)).rejects.toThrow('op must be');
    await m.close();
  });

  test('prompts are slash commands; @server:uri adds the resource to the message', async () => {
    const m = manager();
    await m.ready();
    const cmds = m.promptCommands();
    expect([...cmds.keys()]).toEqual(['mcp__docs__review']);
    expect(cmds.get('mcp__docs__review')!.description).toBe('Review a file <file> [focus]');
    expect(await cmds.get('mcp__docs__review')!.run('a.ts naming and style')).toBe('Review a.ts for naming and style.');
    await expect(cmds.get('mcp__docs__review')!.run('')).rejects.toThrow('needs: <file> <focus> (missing file)');
    expect(await m.expandMentions('read @docs:note://hello please')).toBe(
      'read @docs:note://hello please\n\n<resource server="docs" uri="note://hello">\nhello world\n</resource>',
    );
    expect(await m.expandMentions('mail me@broken:x and @nobody:y')).toBe('mail me@broken:x and @nobody:y');
    expect(m.resourceMentions()).toEqual([{ value: '@docs:note://hello', description: 'Hello note' }]);
    await m.close();
  });

  test('names are cleaned and cut to 64 characters; promptArgs gives the last argument the rest', () => {
    expect(mcpToolName('gh', 'list.issues/all')).toBe('mcp__gh__list_issues_all');
    expect(mcpToolName('s', 'x'.repeat(80))).toHaveLength(64);
    expect(promptArgs({ name: 'p', arguments: [{ name: 'a' }, { name: 'b' }] }, 'one two three')).toEqual({ a: 'one', b: 'two three' });
  });

  test('reconnect starts a server again; an unknown name is refused', async () => {
    const m = manager();
    await m.ready();
    expect((await m.reconnect('docs')).status).toBe('connected');
    await expect(m.reconnect('nope')).rejects.toThrow('No MCP server nope. /mcp lists them.');
    await m.close();
  });
});
