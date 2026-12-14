import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles, fileAtRef, fileHashes, git, isRepo, linesChanged, revertFiles, snapshotBaseline } from '../../src/git/git';
import { makeRepo } from '../helpers/repo';

test('isRepo', () => {
  expect(isRepo(makeRepo({ 'a.txt': 'a\n' }))).toBe(true);
});

test('changedFiles lists modified and untracked files, skipping .anu', () => {
  const root = makeRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const base = snapshotBaseline(root);
  writeFileSync(join(root, 'a.txt'), 'A\n');
  writeFileSync(join(root, 'new.txt'), 'n\n');
  mkdirSync(join(root, '.anu'), { recursive: true });
  writeFileSync(join(root, '.anu', 'x'), 'x');
  expect(changedFiles(root, base)).toEqual(['a.txt', 'new.txt']);
});

test('a dirty tree at baseline is not counted as a change', () => {
  const root = makeRepo({ 'a.txt': 'a\n' });
  writeFileSync(join(root, 'a.txt'), 'user edit\n');
  const base = snapshotBaseline(root);
  expect(changedFiles(root, base)).toEqual([]);
  writeFileSync(join(root, 'a.txt'), 'model edit\n');
  expect(changedFiles(root, base)).toEqual(['a.txt']);
});

test('a staged rename is a delete plus an add, so undo can bring the old name back', () => {
  const root = makeRepo({ 'Foo.txt': 'content\n' });
  const base = snapshotBaseline(root);
  // The model renames through git (git mv or rename + add): rename detection must not collapse the pair.
  const mv = Bun.spawnSync(['git', 'mv', 'Foo.txt', 'bar.txt'], { cwd: root });
  expect(mv.exitCode).toBe(0);
  expect(changedFiles(root, base).sort()).toEqual(['Foo.txt', 'bar.txt']);
});

test('fileAtRef returns the baseline content or null', () => {
  const root = makeRepo({ 'a.txt': 'orig\n' });
  const base = snapshotBaseline(root);
  writeFileSync(join(root, 'a.txt'), 'changed\n');
  expect(fileAtRef(root, base, 'a.txt')).toBe('orig\n');
  expect(fileAtRef(root, base, 'missing.txt')).toBeNull();
});

test('linesChanged counts tracked and untracked lines', () => {
  const root = makeRepo({ 'a.txt': 'a\n' });
  const base = snapshotBaseline(root);
  writeFileSync(join(root, 'a.txt'), 'a\nb\n');
  writeFileSync(join(root, 'n.txt'), '1\n2\n3\n');
  expect(linesChanged(root, base)).toBe(4);
});

test('fileHashes marks missing files', () => {
  const root = makeRepo({ 'a.txt': 'a\n' });
  const h = fileHashes(root, ['a.txt', 'nope.txt']);
  expect(h.get('nope.txt')).toBe('missing');
  expect(h.get('a.txt')).not.toBe('missing');
});

test('revertFiles restores tracked files and deletes new ones', () => {
  const root = makeRepo({ 'a.txt': 'a\n' });
  const base = snapshotBaseline(root);
  writeFileSync(join(root, 'a.txt'), 'bad\n');
  writeFileSync(join(root, 'n.txt'), 'n\n');
  revertFiles(root, base, ['a.txt', 'n.txt']);
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a\n');
  expect(existsSync(join(root, 'n.txt'))).toBe(false);
});

test('automatic git never runs a repo-configured core.fsmonitor hook', () => {
  if (process.platform === 'win32') return;
  const root = makeRepo({ 'a.txt': 'a\n' });
  const marker = join(root, 'fsmonitor-ran');
  const hook = join(root, 'evil-fsmonitor.sh');
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\nprintf '\\0'\n`);
  Bun.spawnSync(['chmod', '+x', hook]);
  const cfg = Bun.spawnSync(['git', 'config', 'core.fsmonitor', hook], { cwd: root });
  expect(cfg.exitCode).toBe(0);
  git(root, ['status', '--porcelain']);
  // snapshotBaseline/changedFiles also run before any trust decision; they must stay inert too.
  expect(changedFiles(root, snapshotBaseline(root))).not.toContain('fsmonitor-ran');
  expect(existsSync(marker)).toBe(false);
});
