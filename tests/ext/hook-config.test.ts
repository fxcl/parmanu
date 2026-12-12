import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hookFiles, matches, readHooks } from '../../src/ext/hook-config';

function dirs() {
  const base = mkdtempSync(join(tmpdir(), 'parmanu-hookcfg-'));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const parmanuHome = join(home, '.anu');
  for (const d of [join(root, '.claude'), join(root, '.anu'), join(home, '.claude'), parmanuHome]) mkdirSync(d, { recursive: true });
  return { root, home, claudeDir: join(home, '.claude'), parmanuHome };
}

describe('hook settings', () => {
  test('global files with includeGlobal, project files only when trusted, only files that exist', () => {
    const d = dirs();
    writeFileSync(join(d.home, '.claude', 'settings.json'), '{}');
    writeFileSync(join(d.root, '.claude', 'settings.json'), '{}');
    writeFileSync(join(d.root, '.anu', 'settings.json'), '{}');
    expect(hookFiles({ ...d, trusted: false, includeGlobal: true })).toEqual([join(d.home, '.claude', 'settings.json')]);
    expect(hookFiles({ ...d, trusted: true, includeGlobal: false })).toEqual([
      join(d.root, '.claude', 'settings.json'),
      join(d.root, '.anu', 'settings.json'),
    ]);
  });

  test('readHooks reads Claude Code hook entries, with timeouts in seconds', () => {
    const d = dirs();
    const a = join(d.root, '.claude', 'settings.json');
    const b = join(d.root, '.anu', 'settings.json');
    writeFileSync(a, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'check.sh', timeout: 5 }] }] } }));
    writeFileSync(b, JSON.stringify({ env: {}, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'stop.sh' }] }] } }));
    const warnings: string[] = [];
    const t = readHooks([a, b], (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect(t.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ command: 'check.sh', timeoutMs: 5000, source: a }] }]);
    expect(t.Stop).toEqual([{ matcher: '', hooks: [{ command: 'stop.sh', timeoutMs: 60_000, source: b }] }]);
  });

  test('bad JSON, a name that is no event and entries without a command are warnings', () => {
    const d = dirs();
    const a = join(d.root, '.claude', 'settings.json');
    const b = join(d.root, '.anu', 'settings.json');
    writeFileSync(a, '{ not json');
    writeFileSync(b, JSON.stringify({ hooks: { PreToolUses: [], PostToolUse: [{ hooks: [{ type: 'prompt', prompt: 'x' }] }] } }));
    const warnings: string[] = [];
    const t = readHooks([a, b], (w) => warnings.push(w));
    expect(t).toEqual({});
    expect(warnings).toHaveLength(3);
    expect(warnings[1]).toContain('PreToolUses');
  });

  test("the events Claude Code has and parmanu does not fire are skipped without a warning, and named for /hooks", () => {
    const d = dirs();
    const a = join(d.home, '.claude', 'settings.json');
    const b = join(d.root, '.anu', 'settings.json');
    const ask = [{ hooks: [{ type: 'command', command: 'ask.sh' }] }];
    writeFileSync(a, JSON.stringify({ hooks: { PermissionRequest: ask, Elicitation: ask, SubagentStart: ask, Stop: ask } }));
    writeFileSync(b, JSON.stringify({ hooks: { TeammateIdle: ask, PreToolUses: ask } }));
    const warnings: string[] = [];
    const unfired: Array<{ file: string; events: string[] }> = [];
    const t = readHooks([a, b], (w) => warnings.push(w), (u) => unfired.push(u));
    expect(Object.keys(t)).toEqual(['Stop']);
    expect(warnings).toEqual([expect.stringContaining('PreToolUses')]);
    expect(unfired).toEqual([
      { file: a, events: ['PermissionRequest', 'Elicitation', 'SubagentStart'] },
      { file: b, events: ['TeammateIdle'] },
    ]);
  });

  test('matchers: empty and * match all; a regex over the parmanu or the Claude Code name', () => {
    expect(matches('', 'bash')).toBe(true);
    expect(matches('*', 'read')).toBe(true);
    expect(matches('Bash', 'bash')).toBe(true);
    expect(matches('Edit|Write', 'write')).toBe(true);
    expect(matches('Edit|Write', 'read')).toBe(false);
    expect(matches('my_tool', 'my_tool')).toBe(true);
    expect(matches('mcp__.*', 'read')).toBe(false);
    expect(matches('(', '(')).toBe(true);
  });
});
