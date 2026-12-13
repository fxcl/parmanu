import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMarkTurn } from '../../src/runtime/run-store';
import { readTurns } from '../../src/sessions/turns';
import { makeRepo } from '../helpers/repo';

test('startMarkTurn returns before the snapshot lands; awaiting ready attaches it to the turn record', async () => {
  const root = makeRepo({ 'a.txt': 'a0\n' });
  const dir = join(root, '.anu', 'runs', 'r1');
  const sessionPath = join(dir, 'session.jsonl');
  writeFileSync(join(root, 'a.txt'), 'a1\n');

  const started = startMarkTurn(root, dir, sessionPath, 'fix it');
  // Synchronously back: the turn is marked, but no checkpoint file or cp reference exists yet.
  expect(started.attempted).toBe(true);
  expect(started.open).not.toBeNull();
  expect(readTurns(dir)[0]!.text).toBe('fix it');
  expect(readTurns(dir)[0]!.cp).toBeUndefined();
  expect(existsSync(join(dir, 'checkpoints', started.open!.cp))).toBe(false);

  // A write after the mark (a fast reply, a background shell) must not enter the pre-turn checkpoint.
  writeFileSync(join(root, 'a.txt'), 'a2-after-mark\n');
  const open = await started.ready;
  expect(open).toEqual(started.open);
  expect(readTurns(dir)[0]!.cp).toBe(started.open!.cp);
  const cp = JSON.parse(readFileSync(join(dir, 'checkpoints', started.open!.cp), 'utf8'));
  expect(cp.base).toBe(open!.base);
  expect(cp.files['a.txt']).toBe('a1\n');
});

test('startMarkTurn outside a git repo attempts no snapshot', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'parmanu-nogit-'));
  const dir = join(root, '.anu', 'runs', 'r1');
  const started = startMarkTurn(root, dir, join(dir, 'session.jsonl'), 'hi');
  expect(started.attempted).toBe(false);
  expect(started.open).toBeNull();
  expect(await started.ready).toBeNull();
  expect(readTurns(dir)).toHaveLength(1);
});
