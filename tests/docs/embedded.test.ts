import { describe, expect, test } from 'bun:test';
import { main, type CliIO } from '../../src/cli';
import { docText, docTopics, docsTool } from '../../src/docs/embedded';
import type { ToolContext } from '../../src/tools/types';

function io(): CliIO & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return { outs, errs, out: (s) => outs.push(s), err: (s) => errs.push(s), env: {}, cwd: '.', isTTY: false };
}

const ctx = {} as ToolContext;

describe('embedded docs', () => {
  test('topics and text', () => {
    expect(docTopics()).toEqual(['quickstart', 'settings', 'permissions', 'hooks', 'extensions', 'packages', 'agents', 'mcp', 'headless', 'web', 'chat', 'learn', 'cloud', 'cli', 'security']);
    expect(docText('security')?.startsWith('# Security')).toBe(true);
    expect(docText('cli')?.startsWith('# Command line')).toBe(true);
    expect(docText('cloud')?.startsWith('# Bedrock and Azure')).toBe(true);
    expect(docText('learn')?.startsWith('# Learned skills')).toBe(true);
    expect(docText('chat')?.startsWith('# Chat commands: rewind, memory, context and more')).toBe(true);
    expect(docText('web')?.startsWith('# Web and notebook tools')).toBe(true);
    expect(docText('headless')?.startsWith('# Headless, JSON, RPC and the SDK')).toBe(true);
    expect(docText('mcp')?.startsWith('# MCP servers')).toBe(true);
    expect(docText('agents')?.startsWith('# Subagents and todos')).toBe(true);
    expect(docText('permissions')?.startsWith('# Permissions')).toBe(true);
    expect(docText('packages')?.startsWith('# Packages')).toBe(true);
    expect(docText('hooks')?.startsWith('# Hooks')).toBe(true);
    expect(docText('quickstart')?.startsWith('# Quickstart')).toBe(true);
    expect(docText('Settings.md')?.startsWith('# Settings')).toBe(true);
    expect(docText('nope')).toBeNull();
  });

  test('the docs tool lists topics, returns a doc, and rejects an unknown one', async () => {
    expect(await docsTool.run({}, ctx)).toBe('Topics: quickstart, settings, permissions, hooks, extensions, packages, agents, mcp, headless, web, chat, learn, cloud, cli, security');
    expect((await docsTool.run({ topic: 'settings' }, ctx)).startsWith('# Settings')).toBe(true);
    await expect(docsTool.run({ topic: 'nope' }, ctx)).rejects.toThrow('unknown topic: nope');
  });

  test('anu docs prints the topics, a doc, or an error', async () => {
    const a = io();
    expect(await main(['docs'], a)).toBe(0);
    expect(a.outs[0]).toContain('Topics: quickstart, settings');
    const b = io();
    expect(await main(['docs', 'quickstart'], b)).toBe(0);
    expect(b.outs[0].startsWith('# Quickstart')).toBe(true);
    const c = io();
    expect(await main(['docs', 'nope'], c)).toBe(1);
    expect(c.errs[0]).toContain('unknown docs topic "nope"');
  });
});
