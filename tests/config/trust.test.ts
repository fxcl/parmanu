import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settingsHome } from '../../src/config/settings';
import { isTrusted, trustProject } from '../../src/config/trust';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'parmanu-trust-'));
  const root = mkdtempSync(join(tmpdir(), 'parmanu-trustproj-'));
  return { env: { ANU_HOME: home } as Record<string, string | undefined>, home, root };
}

describe('trust', () => {
  test('trusting writes the project, and a missing file starts empty', () => {
    const { env, home, root } = setup();
    expect(isTrusted(env, root)).toBe(false);
    trustProject(env, root);
    expect(isTrusted(env, root)).toBe(true);
    expect(existsSync(join(settingsHome(env), 'trusted.json'))).toBe(true);
    expect(home).toContain('parmanu-trust-');
  });

  test('a trusted.json that is not valid JSON is refused, never overwritten', () => {
    const { env, home, root } = setup();
    const p = join(settingsHome(env), 'trusted.json');
    mkdirSync(settingsHome(env), { recursive: true });
    writeFileSync(p, '{ nope');
    expect(() => trustProject(env, root)).toThrow(/trusted\.json: not valid JSON/);
    expect(readFileSync(p, 'utf8')).toBe('{ nope');
    expect(isTrusted(env, root)).toBe(false);
    expect(home).toContain('parmanu-trust-');
  });
});
