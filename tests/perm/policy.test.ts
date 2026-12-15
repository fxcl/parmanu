import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeCall, type PermSettings, Permissions, PLAN_BLOCKED, readPermissions, suggestRule } from '../../src/perm/policy';
import { parseRule } from '../../src/perm/rules';

const root = process.platform === 'win32' ? 'C:\\proj' : '/proj';
const none = (): PermSettings => ({ allow: [], ask: [], deny: [], warnings: [] });
const call = (name: string, args: Record<string, unknown> = {}, readOnly = false) => ({ name, args, readOnly });

describe('permission policy', () => {
  test('reads permissions from settings files; lists add up, the last defaultMode wins', () => {
    const d = mkdtempSync(join(tmpdir(), 'parmanu-perm-'));
    const a = join(d, 'a.json');
    const b = join(d, 'b.json');
    const c = join(d, 'c.json');
    writeFileSync(a, JSON.stringify({ permissions: { allow: ['Bash(npm test)'], deny: ['Read(.env)', 7], defaultMode: 'acceptEdits' } }));
    writeFileSync(b, JSON.stringify({ permissions: { ask: ['Bash(git push *)'], allow: 'Bash', defaultMode: 'plan' } }));
    writeFileSync(c, '{ not json');
    const s = readPermissions([a, b, c]);
    expect(s.allow.map((r) => r.text)).toEqual(['Bash(npm test)']);
    expect(s.ask.map((r) => r.text)).toEqual(['Bash(git push *)']);
    expect(s.deny.map((r) => [r.text, r.source])).toEqual([['Read(.env)', a]]);
    expect(s.defaultMode).toBe('plan');
    expect(s.warnings).toEqual([`${a}: permissions.deny: not a rule: 7`, `${b}: permissions.allow must be a list of rules`]);
  });

  test("an untrusted project's file gives only deny and ask rules", () => {
    const d = mkdtempSync(join(tmpdir(), 'parmanu-perm-'));
    const f = join(d, 'settings.json');
    writeFileSync(f, JSON.stringify({ permissions: { allow: ['Bash'], ask: ['Bash(git push *)'], deny: ['Read(.env)'], defaultMode: 'bypassPermissions' } }));
    const s = readPermissions([f], [f]);
    expect(s.allow).toEqual([]);
    expect(s.defaultMode).toBeUndefined();
    expect([s.ask.length, s.deny.length]).toEqual([1, 1]);
    expect(s.warnings).toEqual([`${f}: allow rules and defaultMode are skipped until you trust this project (/trust)`]);
  });

  test('auto runs everything but ask rules; deny rules always win', () => {
    const p = new Permissions({ ...none(), ask: [{ tool: 'Bash', spec: 'git push *', text: 'Bash(git push *)', source: 's' }], deny: [{ tool: 'Edit', spec: '.env', text: 'Edit(.env)', source: 's' }] }, root);
    expect(p.mode).toBe('auto');
    expect(p.decide(call('bash', { cmd: 'npm test' }))).toEqual({ kind: 'allow' });
    expect(p.decide(call('bash', { cmd: 'git push origin main' })).kind).toBe('ask');
    const d = p.decide(call('write', { path: '.env' }));
    expect(d.kind === 'deny' && d.reason).toContain('Edit(.env)');
    p.setMode('bypassPermissions');
    expect(p.decide(call('bash', { cmd: 'git push' })).kind).toBe('allow');
    expect(p.decide(call('edit', { path: 'x/.env' })).kind).toBe('deny');
  });

  test('default asks before edits and commands; acceptEdits runs edits; allow rules skip the question', () => {
    const p = new Permissions({ ...none(), allow: [{ tool: 'Bash', spec: 'npm *', text: 'Bash(npm *)', source: 's' }], defaultMode: 'default' }, root);
    expect(p.mode).toBe('default');
    expect(p.decide(call('read', { path: 'a' }, true)).kind).toBe('allow');
    expect(p.decide(call('edit', { path: 'a' })).kind).toBe('ask');
    expect(p.decide(call('bash', { cmd: 'npm test' })).kind).toBe('allow');
    expect(p.decide(call('bash', { cmd: 'npm test && curl x' })).kind).toBe('ask');
    expect(p.decide(call('my_tool')).kind).toBe('ask');
    p.setMode('acceptEdits');
    expect(p.decide(call('edit', { path: 'a' })).kind).toBe('allow');
    expect(p.decide(call('bash', { cmd: 'make' })).kind).toBe('ask');
    p.add('allow', 'Bash(make)');
    expect(p.decide(call('bash', { cmd: 'make' })).kind).toBe('allow');
    expect(p.rules().allow.map((r) => r.source)).toEqual(['s', 'session']);
    expect(p.add('deny', 'nope!')).toBeNull();
  });

  test('plan mode lets read-only tools run and returns to the mode it came from', () => {
    const p = new Permissions(none(), root, 'acceptEdits');
    p.setMode('plan');
    expect(p.decide(call('grep', { pattern: 'x' }, true)).kind).toBe('allow');
    expect(p.decide(call('write', { path: 'a' }))).toEqual({ kind: 'deny', reason: PLAN_BLOCKED });
    expect(p.previousMode()).toBe('acceptEdits');
    expect(new Permissions(none(), root, 'plan').previousMode()).toBe('auto');
  });

  test('Shift+Tab cycles auto, default, acceptEdits, plan; bypass only when the chat started in it', () => {
    const p = new Permissions(none(), root);
    expect([p.cycle(), p.cycle(), p.cycle(), p.cycle()]).toEqual(['default', 'acceptEdits', 'plan', 'auto']);
    const b = new Permissions(none(), root, 'bypassPermissions');
    expect([b.cycle(), b.cycle(), b.cycle(), b.cycle(), b.cycle()]).toEqual(['auto', 'default', 'acceptEdits', 'plan', 'auto']);
    const s = new Permissions({ ...none(), defaultMode: 'bypassPermissions' }, root);
    expect([s.cycle(), s.cycle(), s.cycle(), s.cycle(), s.cycle()]).toEqual(['auto', 'default', 'acceptEdits', 'plan', 'bypassPermissions']);
  });

  test('writableRoots refuse edits outside them, in every mode; reads and shell are not path-checked', () => {
    const s = { ...none(), writableRoots: ['src'] };
    for (const mode of ['auto', 'acceptEdits', 'bypassPermissions'] as const) {
      const p = new Permissions(s, root, mode);
      expect(p.decide(call('write', { path: 'src/a.ts' })).kind).toBe('allow');
      expect(p.decide(call('edit', { path: 'src' })).kind).toBe('allow');
      expect(p.decide(call('write', { path: 'srcx/a.ts' })).kind).toBe('deny');
      expect(p.decide(call('write', { path: '../outside.ts' })).kind).toBe('deny');
      expect(p.decide(call('read', { path: 'elsewhere.ts' }, true)).kind).toBe('allow');
    }
    const refused = new Permissions(s, root).decide(call('write', { path: 'docs/a.md' }));
    expect(refused.kind).toBe('deny');
    if (refused.kind === 'deny') expect(refused.reason).toContain('outside every writableRoot (src)');
  });

  test('writableRoots see through symlinks: an edit reaching outside through a link inside a root is refused', () => {
    const d = mkdtempSync(join(tmpdir(), 'parmanu-perm-'));
    const proj = join(d, 'proj');
    const outside = join(d, 'outside');
    mkdirSync(join(proj, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'x');
    try {
      symlinkSync(outside, join(proj, 'src', 'link'), 'dir');
      symlinkSync(join(outside, 'secret.txt'), join(proj, 'src', 'file-link.txt'));
    } catch {
      return; // symlink creation can need a privilege this platform does not grant the test runner
    }
    const p = new Permissions({ ...none(), writableRoots: ['src'] }, proj, 'bypassPermissions');
    expect(p.decide(call('write', { path: 'src/link/evil.ts' })).kind).toBe('deny');
    expect(p.decide(call('edit', { path: 'src/file-link.txt' })).kind).toBe('deny');
    expect(p.decide(call('write', { path: 'src/ok.ts' })).kind).toBe('allow');
  });

  test('writableRoots are read from settings, and an untrusted project cannot set them', () => {
    const d = mkdtempSync(join(tmpdir(), 'parmanu-perm-'));
    const f = join(d, 'settings.json');
    writeFileSync(f, JSON.stringify({ permissions: { writableRoots: ['src', 7, ''] } }));
    const s = readPermissions([f]);
    expect(s.writableRoots).toEqual(['src']);
    expect(s.warnings).toEqual([`${f}: permissions.writableRoots: not a directory: 7`, `${f}: permissions.writableRoots: not a directory: ""`]);
    const untrusted = readPermissions([f], [f]);
    expect(untrusted.writableRoots).toEqual([]);
    expect(untrusted.warnings).toEqual([`${f}: writableRoots is skipped until you trust this project (/trust)`]);
  });

  test('the question and the suggested rule', () => {
    expect(describeCall('bash', { cmd: 'npm test' })).toEqual({ tool: 'Bash', detail: 'npm test' });
    expect(describeCall('write', { path: 'a.ts', content: 'x' })).toEqual({ tool: 'Edit', detail: 'a.ts' });
    expect(describeCall('my_tool', { q: 1 })).toEqual({ tool: 'my_tool', detail: '{"q":1}' });
    expect(suggestRule('bash', { cmd: 'npm test' })).toBe('Bash(npm test)');
    expect(suggestRule('my_tool', {})).toBe('my_tool');
  });

  test('web tools ask first though they only read; plan mode does not block them; notebook_edit is an edit', () => {
    const p = new Permissions(none(), root, 'default');
    expect(p.decide(call('web_fetch', { url: 'https://x.dev/' }, true)).kind).toBe('ask');
    expect(p.decide(call('web_search', { query: 'bun' }, true)).kind).toBe('ask');
    expect(p.decide(call('notebook_read', { path: 'a.ipynb' }, true)).kind).toBe('allow');
    p.setMode('acceptEdits');
    expect(p.decide(call('notebook_edit', { path: 'a.ipynb' })).kind).toBe('allow');
    p.setMode('plan');
    expect(p.decide(call('web_fetch', { url: 'https://x.dev/' }, true)).kind).toBe('ask');
    expect(p.decide(call('notebook_edit', { path: 'a.ipynb' })).kind).toBe('deny');
    const s = new Permissions({ ...none(), allow: [parseRule('WebFetch(domain:x.dev)', 't')!] }, root, 'default');
    expect(s.decide(call('web_fetch', { url: 'https://docs.x.dev/a' }, true)).kind).toBe('allow');
    expect(s.decide(call('web_fetch', { url: 'https://y.dev/a' }, true)).kind).toBe('ask');
    expect(describeCall('web_fetch', { url: 'https://x.dev/a' })).toEqual({ tool: 'WebFetch', detail: 'https://x.dev/a' });
    expect(suggestRule('web_fetch', { url: 'https://Docs.X.dev/a?b=1' })).toBe('WebFetch(domain:docs.x.dev)');
    expect(suggestRule('web_search', { query: 'q' })).toBe('WebSearch');
  });
});
