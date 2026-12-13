import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServerState } from '../../src/mcp/manager';
import { doctor, formatChecks } from '../../src/doctor/doctor';
import { makeRepo } from '../helpers/repo';

const mcp = (name: string, status: McpServerState['status'], error?: string): McpServerState => ({
  name,
  type: 'stdio',
  source: 'project',
  status,
  ...(error ? { error } : {}),
  tools: [],
  resources: [],
  prompts: [],
});

describe('doctor', () => {
  test('all well: every line is ok', async () => {
    const root = makeRepo({ 'AGENTS.md': 'x\n' });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-doc-'));
    const checks = await doctor({
      env: { ANU_HOME: join(home, '.anu') },
      root,
      home,
      version: '9.9.9',
      model: 'm1',
      baseUrl: 'http://x/v1',
      listModels: async () => ['m1', 'm2'],
      probe: (cmd) => `${cmd} version 1`,
      mcp: [mcp('docs', 'connected')],
    });
    expect(checks.every((c) => c.level === 'ok')).toBe(true);
    const text = formatChecks(checks);
    expect(text).toContain('parmanu 9.9.9');
    expect(text).toContain('ok    git version 1');
    expect(text).toContain('server http://x/v1 answers; model m1');
    expect(text).toContain('MCP docs: 0 tools');
    expect(text).toContain(`context files: ${join(root, 'AGENTS.md')}`);
  });

  test('problems: no git, bad settings, a dead server, a failed MCP server', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    mkdirSync(join(root, '.anu'), { recursive: true });
    writeFileSync(join(root, '.anu', 'settings.json'), '{ nope');
    const home = mkdtempSync(join(tmpdir(), 'parmanu-doc-'));
    const checks = await doctor({
      env: { ANU_HOME: join(home, '.anu') },
      root,
      home,
      version: '9.9.9',
      model: 'm1',
      baseUrl: 'http://x/v1',
      listModels: async () => {
        throw new Error('connection refused');
      },
      probe: (cmd) => (cmd === 'git' ? null : 'GNU bash 5'),
      mcp: [mcp('docs', 'failed', 'spawn ENOENT'), mcp('slow', 'connecting')],
    });
    const text = formatChecks(checks);
    expect(text).toContain('FAIL  git not found');
    expect(text).toContain('ok    bash: GNU bash 5');
    expect(text).toContain(`FAIL  settings: ${join(root, '.anu', 'settings.json')}`);
    expect(text).toContain('FAIL  server http://x/v1 does not answer: connection refused');
    expect(text).toContain('FAIL  MCP docs: failed (spawn ENOENT)');
    expect(text).toContain('warn  MCP slow: connecting');
    expect(text).toContain('context files: none (/init writes an AGENTS.md)');
  });

  test('a server that does not list the model is a warning', async () => {
    const checks = await doctor({
      env: { ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-doc-')) },
      root: makeRepo({ 'a.txt': 'x\n' }),
      home: mkdtempSync(join(tmpdir(), 'parmanu-doc-')),
      version: '1',
      model: 'm1',
      baseUrl: 'http://x/v1',
      listModels: async () => ['other'],
      probe: () => 'v',
    });
    expect(formatChecks(checks)).toContain('warn  server http://x/v1 answers but does not list m1 (it offers other)');
  });

  test('a base URL carrying credentials is shown without them', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    const checks = await doctor({
      env: { ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-doc-')) },
      root,
      home: mkdtempSync(join(tmpdir(), 'parmanu-doc-')),
      version: '1',
      model: 'm1',
      baseUrl: 'http://user:hunter2@x/v1?api_key=zzz',
      listModels: async () => ['m1'],
      probe: () => 'v',
    });
    const text = formatChecks(checks);
    expect(text).toContain('server http://x/v1 answers; model m1');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('zzz');
    expect(text).not.toContain('user:');
  });

  test('disk usage names the home and project .anu sizes', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-doc-'));
    const anuHome = join(home, '.anu');
    mkdirSync(join(anuHome, 'runs', 'r1'), { recursive: true });
    writeFileSync(join(anuHome, 'runs', 'r1', 'session.jsonl'), 'x'.repeat(2048));
    mkdirSync(join(root, '.anu', 'runs', 'r1'), { recursive: true });
    writeFileSync(join(root, '.anu', 'runs', 'r1', 'ledger.jsonl'), 'y'.repeat(512));
    const checks = await doctor({
      env: { ANU_HOME: anuHome },
      root,
      home,
      version: '1',
      model: 'm1',
      baseUrl: 'http://x/v1',
      listModels: async () => ['m1'],
      probe: () => 'v',
    });
    const text = formatChecks(checks);
    expect(text).toContain(`disk: ${anuHome}: 2.0 KB`);
    expect(text).toContain(`disk: ${join(root, '.anu')}: 512 B`);
  });
});
