import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexPath, listSessions, registerRunsDir, removeSession, resolveSession } from '../../src/sessions/index';
import { acquireSessionLock } from '../../src/sessions/lock';
import { addTurn, titleOf, writeInfo } from '../../src/sessions/turns';

function env() {
  return { ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-home-')) };
}

function run(runsDir: string, id: string, first: string, mtimeSec: number, name?: string) {
  const dir = join(runsDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.jsonl'), '{"k":"meta"}\n');
  addTurn(dir, { line: 0, text: first, at: mtimeSec * 1000 });
  if (name) writeInfo(dir, { name });
  utimesSync(join(dir, 'session.jsonl'), mtimeSec, mtimeSec);
  return dir;
}

describe('session index', () => {
  test('lists sessions from every registered runs dir, newest first; named-only and sort by name', () => {
    const e = env();
    const a = mkdtempSync(join(tmpdir(), 'parmanu-runsA-'));
    const b = mkdtempSync(join(tmpdir(), 'parmanu-runsB-'));
    run(a, '20261101T000000-aaaa', 'fix the parser', 1000, 'parser');
    run(b, '20261102T000000-bbbb', 'add a flag', 3000);
    run(a, '20261103T000000-cccc', 'write docs', 2000, 'docs');
    mkdirSync(join(a, 'no-session-here'), { recursive: true });
    registerRunsDir(e, a);
    registerRunsDir(e, b);
    registerRunsDir(e, a);
    expect(JSON.parse(readFileSync(indexPath(e), 'utf8')).runsDirs).toHaveLength(2);
    expect(listSessions(e).map((s) => s.id)).toEqual(['20261102T000000-bbbb', '20261103T000000-cccc', '20261101T000000-aaaa']);
    expect(listSessions(e, { named: true }).map((s) => s.name)).toEqual(['docs', 'parser']);
    expect(listSessions(e, { sort: 'name' }).map((s) => s.name ?? s.first)).toEqual(['add a flag', 'docs', 'parser']);
    expect(listSessions(e, { runsDir: b }).map((s) => s.first)).toEqual(['add a flag']);
    const s = listSessions(e)[0]!;
    expect(s).toMatchObject({ runsDir: b, dir: join(b, '20261102T000000-bbbb'), first: 'add a flag', messages: 1 });
    expect(s.updated).toBe(3000 * 1000);
  });

  test('default order follows the last user message, not the file mtime a mid-turn session keeps bumping', () => {
    const e = env();
    const a = mkdtempSync(join(tmpdir(), 'parmanu-runsA-'));
    // aaa: the user spoke at 1000s, but the file was written at 9000s (a long turn still running).
    const dirA = join(a, '20261101T000000-aaaa');
    mkdirSync(dirA, { recursive: true });
    writeFileSync(join(dirA, 'session.jsonl'), '{"k":"meta"}\n');
    addTurn(dirA, { line: 0, text: 'old chat', at: 1000 * 1000 });
    utimesSync(join(dirA, 'session.jsonl'), 9000, 9000);
    // bbb: the user spoke at 5000s and nothing has written since.
    run(a, '20261102T000000-bbbb', 'newer chat', 5000);
    registerRunsDir(e, a);
    const list = listSessions(e);
    expect(list.map((s) => s.id)).toEqual(['20261102T000000-bbbb', '20261101T000000-aaaa']);
    const aaa = list[1]!;
    expect(aaa.updated).toBe(9000 * 1000);
    expect(aaa.lastUserAt).toBe(1000 * 1000);
  });

  test('titleOf cuts at a word boundary and leaves short lines whole', () => {
    expect(titleOf('fix the parser\nand more')).toBe('fix the parser');
    const long = titleOf(`${'word '.repeat(30)}end`);
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith('word')).toBe(true);
    expect(titleOf('x'.repeat(100))).toBe('x'.repeat(80));
  });

  test('a corrupt index is renamed .bad and started again', () => {
    const e = env();
    mkdirSync(join(e.ANU_HOME), { recursive: true });
    writeFileSync(indexPath(e), '{not json');
    const a = mkdtempSync(join(tmpdir(), 'parmanu-runsA-'));
    run(a, '20261101T000000-aaaa', 'one', 1000);
    expect(listSessions(e)).toEqual([]);
    expect(existsSync(`${indexPath(e)}.bad`)).toBe(true);
    registerRunsDir(e, a);
    expect(listSessions(e)).toHaveLength(1);
  });

  test('resolveSession takes a run id, a run dir or a session file', () => {
    const e = env();
    const a = mkdtempSync(join(tmpdir(), 'parmanu-runsA-'));
    const dir = run(a, '20261101T000000-aaaa', 'one', 1000);
    registerRunsDir(e, a);
    const want = { runsDir: a, id: '20261101T000000-aaaa' };
    expect(resolveSession(e, '20261101T000000-aaaa')).toEqual(want);
    expect(resolveSession(e, dir)).toEqual(want);
    expect(resolveSession(e, join(dir, 'session.jsonl'))).toEqual(want);
    expect(() => resolveSession(e, 'nope')).toThrow('no session nope');
  });

  test('removeSession moves the run dir out of the runs dir', () => {
    const e = env();
    const a = mkdtempSync(join(tmpdir(), 'parmanu-runsA-'));
    const dir = run(a, '20261101T000000-aaaa', 'one', 1000);
    registerRunsDir(e, a);
    const moved: string[] = [];
    removeSession(e, '20261101T000000-aaaa', (p) => moved.push(p));
    expect(moved).toEqual([dir]);
  });
});

describe('removeSession and the session lock', () => {
  test('a session open in a live process cannot be removed; after release it can', () => {
    const e = env();
    const a = mkdtempSync(join(tmpdir(), 'parmanu-runsL-'));
    const dir = run(a, '20261101T000000-lock', 'locked', 3000);
    registerRunsDir(e, a);
    const lock = acquireSessionLock(dir);
    const trashed: string[] = [];
    expect(() => removeSession(e, '20261101T000000-lock', (p) => trashed.push(p))).toThrow(/already open/);
    expect(trashed).toEqual([]);
    lock.release();
    removeSession(e, '20261101T000000-lock', (p) => trashed.push(p));
    expect(trashed).toEqual([dir]);
  });
});
