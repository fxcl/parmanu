import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSessionLock, isSessionLocked, lockHolder, SessionBusyError, sessionLockPath } from '../../src/sessions/lock';

const runDir = () => mkdtempSync(join(tmpdir(), 'parmanu-lock-'));

test('a second acquire of the same session is refused while the first holds it, and succeeds after release', () => {
  const dir = runDir();
  const first = acquireSessionLock(dir);
  expect(existsSync(sessionLockPath(dir))).toBe(true);
  expect(statSync(sessionLockPath(dir)).mode & 0o777).toBe(0o600);
  expect(lockHolder(dir)!.pid).toBe(process.pid);
  expect(isSessionLocked(dir)).toBe(true);
  expect(() => acquireSessionLock(dir)).toThrow(SessionBusyError);
  try {
    acquireSessionLock(dir);
  } catch (e) {
    expect(e).toBeInstanceOf(SessionBusyError);
    expect((e as Error).message).toContain('already open');
    expect((e as Error).message).not.toContain('sk-');
  }
  first.release();
  expect(existsSync(sessionLockPath(dir))).toBe(false);
  const second = acquireSessionLock(dir);
  second.release();
});

test('a lock left by a dead process is reclaimed; a live foreign holder is not', () => {
  const dir = runDir();
  writeFileSync(sessionLockPath(dir), JSON.stringify({ pid: 424242, host: 'gone', at: Date.now() }));
  expect(isSessionLocked(dir, () => false)).toBe(false);
  const lock = acquireSessionLock(dir, { isAlive: () => false });
  expect(lockHolder(dir)!.pid).toBe(process.pid);
  lock.release();
  writeFileSync(sessionLockPath(dir), JSON.stringify({ pid: 424242, host: 'gone', at: Date.now() }));
  expect(() => acquireSessionLock(dir, { isAlive: () => true })).toThrow(SessionBusyError);
  expect(JSON.parse(readFileSync(sessionLockPath(dir), 'utf8')).pid).toBe(424242);
});

test('a lock held on another host counts as locked here and is never reclaimed from here', () => {
  const dir = runDir();
  writeFileSync(sessionLockPath(dir), JSON.stringify({ pid: 424242, host: 'some-other-host', at: Date.now() }));
  expect(isSessionLocked(dir)).toBe(true);
  expect(() => acquireSessionLock(dir)).toThrow(SessionBusyError);
  expect(JSON.parse(readFileSync(sessionLockPath(dir), 'utf8')).pid).toBe(424242);
  expect(readdirSync(dir).filter((f) => f.includes('.stale-'))).toEqual([]);
});

test('release never lifts a successor lock', () => {
  const dir = runDir();
  const first = acquireSessionLock(dir);
  // Simulate a reclaim: the old lock file replaced by a new holder's.
  writeFileSync(sessionLockPath(dir), JSON.stringify({ pid: 777, host: 'other', at: Date.now() }));
  first.release();
  expect(existsSync(sessionLockPath(dir))).toBe(true);
  expect(lockHolder(dir)!.pid).toBe(777);
});
