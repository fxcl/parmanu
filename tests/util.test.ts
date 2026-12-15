import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replaceFile, writeFileAtomic } from '../src/util';

function fakeFiles(failAt = [1, 3]) {
  const files = new Map<string, string>([['temp', 'new'], ['target', 'old']]);
  let renames = 0;
  return {
    files,
    ops: {
      isFile: (path: string) => files.has(path),
      rename(from: string, to: string) {
        renames++;
        if (failAt.includes(renames)) throw Object.assign(new Error('simulated replacement failure'), { code: 'EPERM' });
        const value = files.get(from);
        if (value === undefined) throw new Error(`missing ${from}`);
        files.delete(from);
        files.set(to, value);
      },
      remove(path: string) {
        files.delete(path);
      },
    },
  };
}

test('replaceFile restores the original when the new file cannot replace the backup', () => {
  const { files, ops } = fakeFiles();
  expect(() => replaceFile('temp', 'target', 'win32', ops)).toThrow('simulated replacement failure');
  expect(files.get('target')).toBe('old');
  expect([...files.keys()].some((path) => path.endsWith('.bak'))).toBe(false);
});

test('replaceFile leaves the backup when restoring the original also fails', () => {
  const { files, ops } = fakeFiles([1, 3, 4]);
  let message = '';
  try {
    replaceFile('temp', 'target', 'win32', ops);
  } catch (e) {
    message = (e as Error).message;
  }
  expect(message).toContain('backup remains at');
  const backup = [...files.keys()].find((path) => path.endsWith('.bak'));
  expect(backup).toBeDefined();
  expect(files.get(backup!)).toBe('old');
});

test('replaceFile does not remove a target after a non-Windows rename error', () => {
  const { files, ops: base } = fakeFiles();
  const ops = { ...base, rename() { throw new Error('permission denied'); } };
  expect(() => replaceFile('temp', 'target', 'darwin', ops)).toThrow('permission denied');
  expect(files.get('target')).toBe('old');
});

test('replaceFile does not move the original for an unrelated Windows rename error', () => {
  const { files, ops: base } = fakeFiles([]);
  let moves = 0;
  const ops = {
    ...base,
    rename(from: string, to: string) {
      moves++;
      if (from === 'temp' && to === 'target') throw Object.assign(new Error('disk failure'), { code: 'EIO' });
      base.rename(from, to);
    },
  };
  expect(() => replaceFile('temp', 'target', 'win32', ops)).toThrow('disk failure');
  expect(moves).toBe(1);
  expect([...files]).toEqual([['temp', 'new'], ['target', 'old']]);
});

test('replaceFile never moves a directory or link into the backup path', () => {
  const { files, ops: base } = fakeFiles([1]);
  const ops = { ...base, isFile: () => false };
  expect(() => replaceFile('temp', 'target', 'win32', ops)).toThrow('simulated replacement failure');
  expect([...files]).toEqual([['temp', 'new'], ['target', 'old']]);
});

test('replaceFile installs the new file and removes the backup on Windows', () => {
  const { files, ops } = fakeFiles([1]);
  replaceFile('temp', 'target', 'win32', ops);
  expect([...files]).toEqual([['target', 'new']]);
});

test('replaceFile keeps the original if making its backup fails', () => {
  const { files, ops } = fakeFiles([1, 2]);
  expect(() => replaceFile('temp', 'target', 'win32', ops)).toThrow('simulated replacement failure');
  expect(files.get('target')).toBe('old');
});

test('writeFileAtomic replaces an existing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-atomic-'));
  const path = join(dir, 'settings.json');
  writeFileAtomic(path, 'old');
  writeFileAtomic(path, 'new');
  expect(readFileSync(path, 'utf8')).toBe('new');
});

test('writeFileAtomic preserves an existing file mode', () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-atomic-mode-'));
  const path = join(dir, 'settings.json');
  writeFileAtomic(path, 'old');
  chmodSync(path, 0o600);
  writeFileAtomic(path, 'new');
  expect(statSync(path).mode & 0o777).toBe(0o600);
});
