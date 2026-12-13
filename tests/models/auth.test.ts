import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authPath, readAuth, removeKey, resolveKeyValue, setKey } from '../../src/models/auth';

const env = () => ({ ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-auth-')) });

describe('auth.json', () => {
  test('set, read and remove a key; the file is private where the OS allows', () => {
    const e = env();
    expect(readAuth(e)).toEqual({});
    setKey(e, 'openai', 'sk-test-123');
    setKey(e, 'groq', '$GROQ_TEST');
    expect(readAuth(e)).toEqual({ openai: { apiKey: 'sk-test-123' }, groq: { apiKey: '$GROQ_TEST' } });
    if (process.platform !== 'win32') expect(statSync(authPath(e)).mode & 0o777).toBe(0o600);
    expect(removeKey(e, 'openai')).toBe(true);
    expect(removeKey(e, 'openai')).toBe(false);
    expect(Object.keys(readAuth(e))).toEqual(['groq']);
  });

  test('writing a key tightens an existing open settings home to owner-only', () => {
    if (process.platform === 'win32') return;
    const e = env();
    chmodSync(e.ANU_HOME!, 0o755);
    setKey(e, 'openai', 'sk-test-123');
    expect(statSync(e.ANU_HOME!).mode & 0o777).toBe(0o700);
  });

  test('a broken auth.json is an error that names the file, not a crash later', () => {
    const e = env();
    setKey(e, 'openai', 'x');
    writeFileSync(authPath(e), '{nope');
    expect(() => readAuth(e)).toThrow(authPath(e));
  });
});

describe('key values', () => {
  test('literal, $ENV and !command', () => {
    expect(resolveKeyValue('sk-test-123', {})).toBe('sk-test-123');
    expect(resolveKeyValue('$MY_KEY', { MY_KEY: 'sk-env' })).toBe('sk-env');
    expect(resolveKeyValue('$MISSING', {})).toBeNull();
    expect(resolveKeyValue('!echo sk-cmd', {})).toBe('sk-cmd');
  });

  test('a failing command is an error that does not echo its output', () => {
    expect(() => resolveKeyValue('!exit 3', {})).toThrow('key command failed');
  });
});
