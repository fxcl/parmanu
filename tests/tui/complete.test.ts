import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commonPrefix, FileIndex, fileItems, fuzzyScore, listFiles, pathItems, slashItems, walkFiles } from '../../src/tui/complete';
import { makeRepo } from '../helpers/repo';

const CMDS = [
  { name: 'help', help: 'show help' },
  { name: 'model', help: 'pick a model' },
  { name: 'new', help: 'new session' },
  { name: 'quit', help: 'leave' },
];

describe('fuzzyScore', () => {
  test('prefix beats scattered; no match is -1', () => {
    expect(fuzzyScore('src', 'src/main.ts')).toBeGreaterThan(fuzzyScore('src', 'tests/rsc.ts'));
    expect(fuzzyScore('mts', 'src/main.ts')).toBeGreaterThan(0);
    expect(fuzzyScore('xyz', 'src/main.ts')).toBe(-1);
  });
});

describe('slashItems', () => {
  test('a bare slash lists every command; a prefix narrows it', () => {
    expect(slashItems('/', CMDS).map((i) => i.label)).toEqual(['/help', '/model', '/new', '/quit']);
    expect(slashItems('/m', CMDS).map((i) => i.label)).toEqual(['/model']);
    expect(slashItems('/n', CMDS)[0]!.value).toBe('/new ');
    expect(slashItems('hello', CMDS)).toEqual([]);
  });
});

describe('files', () => {
  test('listFiles lists tracked and untracked files; @ completion ranks them', () => {
    const root = makeRepo({ 'src/main.ts': 'x', 'README.md': 'y' });
    writeFileSync(join(root, 'notes.txt'), 'z');
    const files = listFiles(root);
    expect(files).toContain('src/main.ts');
    expect(files).toContain('notes.txt');
    const items = fileItems('@main', files);
    expect(items[0]!.label).toBe('src/main.ts');
    expect(items[0]!.value).toBe('@src/main.ts ');
    expect(fileItems('main', files)).toEqual([]);
  });

  test('names git would quote come through as the real name', () => {
    const root = makeRepo({ 'src/main.ts': 'x' });
    writeFileSync(join(root, '说明 文档.md'), 'z');
    const files = listFiles(root);
    expect(files).toContain('说明 文档.md');
    expect(files.some((f) => f.includes('"') || f.includes('\\'))).toBe(false);
  });

  test('pathItems completes names in a directory, directories with a slash', () => {
    const root = makeRepo({ 'src/main.ts': 'x', 'src/menu.ts': 'y' });
    mkdirSync(join(root, 'src', 'mods'));
    expect(pathItems('sr', root).map((i) => i.label)).toEqual(['src/']);
    expect(pathItems('src/m', root).map((i) => i.label)).toEqual(['src/main.ts', 'src/menu.ts', 'src/mods/']);
    expect(pathItems('src/main', root)[0]!.value).toBe('src/main.ts ');
    expect(pathItems('nope/x', root)).toEqual([]);
  });

  test('commonPrefix', () => {
    expect(commonPrefix(['src/main.ts', 'src/menu.ts'])).toBe('src/m');
    expect(commonPrefix([])).toBe('');
  });
});

describe('FileIndex', () => {
  test('a non-git directory is walked, skipping artifact dirs, and directories complete', () => {
    const root = mkdtempSync(join(tmpdir(), 'parmanu-nogit-idx-'));
    mkdirSync(join(root, 'src', 'sub'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'src', 'main.ts'), 'x');
    writeFileSync(join(root, 'src', 'sub', 'deep.ts'), 'y');
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'z');
    const ix = new FileIndex(root);
    expect(ix.files()).toEqual(['src/main.ts', 'src/sub/deep.ts']);
    expect(ix.dirs()).toEqual(['src/', 'src/sub/']);
    expect(walkFiles(root)).toEqual(['src/main.ts', 'src/sub/deep.ts']);
    const items = fileItems('@src/', ix.files());
    expect(items.map((i) => i.label)).toContain('src/');
    expect(items.map((i) => i.label)).toContain('src/main.ts');
    expect(listFiles(root)).toEqual(['src/main.ts', 'src/sub/deep.ts']);
  });

  test('the listing is cached for the TTL and refreshed after it', () => {
    let now = 1_000;
    let calls = 0;
    const ix = new FileIndex('/somewhere', {
      ttlMs: 100,
      now: () => now,
      list: () => { calls++; return [`f${calls}.ts`]; },
    });
    expect(ix.files()).toEqual(['f1.ts']);
    now += 50;
    expect(ix.files()).toEqual(['f1.ts']);
    expect(calls).toBe(1);
    now += 60;
    expect(ix.files()).toEqual(['f2.ts']);
    expect(ix.refresh()).toEqual(['f3.ts']);
    expect(calls).toBe(3);
  });
});
