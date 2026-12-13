import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addHistory, loadHistory } from '../../src/tui/history';

test('this project\'s messages come after other projects\' (found first walking up), repeats collapsed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-hist-'));
  const path = join(dir, 'history.jsonl');
  const mine = '/work/mine';
  writeFileSync(
    path,
    [
      JSON.stringify({ root: '/elsewhere', text: 'other one' }),
      JSON.stringify({ root: mine, text: 'mine one' }),
      JSON.stringify({ root: '/elsewhere', text: 'other two' }),
      JSON.stringify({ root: mine, text: 'mine one' }),
      JSON.stringify({ root: mine, text: 'mine two' }),
      JSON.stringify({ root: '/elsewhere', text: 'other two' }),
      'torn line',
      JSON.stringify({ text: 'rootless' }),
    ].join('\n') + '\n',
  );
  expect(loadHistory(path, mine)).toEqual(['other one', 'other two', 'rootless', 'mine one', 'mine two']);
  expect(loadHistory(path, '/nowhere')).toEqual(['other one', 'mine one', 'other two', 'mine one', 'mine two', 'other two', 'rootless']);
  // The cap drops from the front of the combined list, keeping this project's tail.
  expect(loadHistory(path, mine, 2)).toEqual(['mine one', 'mine two']);
  expect(loadHistory(join(dir, 'missing.jsonl'), mine)).toEqual([]);
});

test('addHistory appends a line loadHistory reads back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-hist-'));
  const path = join(dir, 'sub', 'history.jsonl');
  addHistory(path, '/work/mine', 'hello');
  expect(loadHistory(path, '/work/mine')).toEqual(['hello']);
});
