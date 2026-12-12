import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import { buildSession } from '../../src/session/build';
import { trustProject } from '../../src/models/registry';
import { FakeLLM, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function setup(extra: Record<string, unknown> = {}) {
  const root = makeRepo(fixtureFiles('js-add'));
  const home = mkdtempSync(join(tmpdir(), 'parmanu-build-'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  return {
    root,
    home,
    o: {
      root,
      env,
      model: 'fake-model',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: undefined,
      includeGlobal: false,
      wallMs: 120_000,
      makeLLM: () => new FakeLLM([say('hi')]),
      ...extra,
    },
  };
}

describe('buildSession', () => {
  test('builds a runtime that answers, with no hooks, extensions or MCP servers by default', async () => {
    const { o } = setup();
    const s = await buildSession(o, new HeadlessAsker());
    expect((await s.runtime.prompt('hello'))?.summary).toBe('hi');
    expect(s.mcp).toBeUndefined();
    expect(s.ext.empty).toBe(true);
    expect(s.warnings).toEqual([]);
  });

  test('--allowedTools and --disallowedTools add rules for this session', async () => {
    const { o } = setup({ permissionMode: 'default', allowedTools: ['Bash(npm test *)'], disallowedTools: ['Read'] });
    const s = await buildSession(o, new HeadlessAsker());
    const p = s.runtime.permissions()!;
    expect(p.decide({ name: 'bash', args: { cmd: 'npm test -- x' }, readOnly: false }).kind).toBe('allow');
    expect(p.decide({ name: 'bash', args: { cmd: 'rm -rf x' }, readOnly: false }).kind).toBe('ask');
    expect(p.decide({ name: 'read', args: { path: 'a.js' }, readOnly: true }).kind).toBe('deny');
  });

  test('an untrusted project MCP config is not started and says why', async () => {
    const { o, root } = setup();
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'x' } } }));
    mkdirSync(join(root, '.anu'), { recursive: true });
    const s = await buildSession(o, new HeadlessAsker());
    expect(s.mcp).toBeUndefined();
    expect(s.warnings.join('\n')).toContain('trust it (anu trust)');
  });

  test("a hook of an event Claude Code has and parmanu does not fire is no warning, and /hooks names it; a name that is no event is a warning", async () => {
    const { o, root } = setup();
    mkdirSync(join(root, '.claude'), { recursive: true });
    const file = join(root, '.claude', 'settings.json');
    const command = (c: string) => [{ hooks: [{ type: 'command', command: c }] }];
    writeFileSync(file, JSON.stringify({ hooks: { PermissionRequest: command('ask.sh'), PreToolUses: command('typo.sh') } }));
    trustProject(o.env, root);
    const s = await buildSession(o, new HeadlessAsker());
    expect(s.warnings).toEqual([`${file}: parmanu does not fire the PreToolUses hook yet; it is skipped`]);
    expect(s.hooks?.describe()).toEqual([`Not fired by parmanu, skipped: PermissionRequest  (${file})`]);
  });
});
