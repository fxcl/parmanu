import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ENV, applySettings, readSettings, setSetting } from '../../src/config/settings';

const tmp = () => mkdtempSync(join(tmpdir(), 'parmanu-settings-'));

describe('settings', () => {
  test('with no files the 45/45 switches are the defaults', () => {
    const r = applySettings({ ANU_HOME: tmp() }, tmp());
    expect(r.files).toEqual([]);
    for (const [k, v] of Object.entries(DEFAULT_ENV)) expect(r.env[k]).toBe(v);
    expect(DEFAULT_ENV).toEqual({
      ANU_RACE: '0',
      ANU_LOOP: '0',
      ANU_TEMPERATURE: '1.0',
      ANU_PROMPT: 'full',
      ANU_DESIGN: '1',
      ANU_CALLSITE: '1',
      ANU_HANG: '1',
      ANU_WHY: '1',
    });
  });

  test('project overrides global, and a variable already set overrides both', () => {
    const home = tmp();
    const root = tmp();
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ model: 'g-model', baseUrl: 'http://g/v1', env: { ANU_PROMPT: 'long', ANU_HANG: '0' } }));
    mkdirSync(join(root, '.anu'));
    writeFileSync(join(root, '.anu', 'settings.json'), JSON.stringify({ model: 'p-model', env: { ANU_PROMPT: 'short' } }));
    const r = applySettings({ ANU_HOME: home, ANU_HANG: '1' }, root);
    expect(r.env.ANU_MODEL).toBe('p-model');
    expect(r.env.ANU_BASE_URL).toBe('http://g/v1');
    expect(r.env.ANU_PROMPT).toBe('short');
    expect(r.env.ANU_HANG).toBe('1');
    expect(r.files).toHaveLength(2);
  });

  test('a broken file names itself', () => {
    const home = tmp();
    writeFileSync(join(home, 'settings.json'), '{ nope');
    expect(() => applySettings({ ANU_HOME: home }, tmp())).toThrow(/settings\.json: not valid JSON/);
  });

  test('setSetting writes model, baseUrl and env keys, and rejects others', () => {
    const p = join(tmp(), 'sub', 'settings.json');
    setSetting(p, 'model', 'm');
    setSetting(p, 'env.ANU_PROMPT', 'long');
    expect(readSettings(p)).toEqual({ model: 'm', env: { ANU_PROMPT: 'long' } });
    expect(() => setSetting(p, 'colour', 'x')).toThrow(/unknown setting/);
  });

  test('setSetting goes through a temp file and leaves none behind', () => {
    const p = join(tmp(), 'settings.json');
    setSetting(p, 'model', 'm');
    setSetting(p, 'model', 'n');
    expect(existsSync(`${p}.${process.pid}.tmp`)).toBe(false);
    expect(readSettings(p).model).toBe('n');
  });
});
