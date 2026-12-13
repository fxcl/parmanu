/**
 * The cross-process lock one session is held under while it is open: two processes (two terminals,
 * headless plus TUI, ACP plus TUI) writing one session file would interleave their appends and lose
 * turns, so opening a session takes this lock first and gc/deletion ask it before taking a directory.
 * The file itself is the lock (created exclusive, mode 0600); its pid says when it is stale.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const sessionLockPath = (runDir: string): string => join(runDir, 'session.lock');

export interface LockHolder {
  pid: number;
  host: string;
  at: number;
}

export class SessionBusyError extends Error {
  constructor(
    readonly runDir: string,
    readonly holder: LockHolder | null,
  ) {
    super(
      holder
        ? `session ${runDir} is already open in another process (pid ${holder.pid} on ${holder.host}); close it there first`
        : `session ${runDir} is already being opened by another process; try again in a moment`,
    );
  }
}

export interface SessionLock {
  readonly path: string;
  release(): void;
}

const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Who holds the lock right now, when the lock file says so and can be read. */
export function lockHolder(runDir: string): LockHolder | null {
  try {
    const j = JSON.parse(readFileSync(sessionLockPath(runDir), 'utf8')) as Partial<LockHolder>;
    return typeof j.pid === 'number' ? { pid: j.pid, host: String(j.host ?? '?'), at: Number(j.at ?? 0) } : null;
  } catch {
    return null;
  }
}

/** Whether a live process holds this session's lock. A stale (dead holder) lock does not count. */
export function isSessionLocked(runDir: string, isAlive: (pid: number) => boolean = alive): boolean {
  const h = lockHolder(runDir);
  if (h === null) return false;
  // A holder on another host cannot be probed from here: its pid says nothing about this machine.
  if (isAlive === alive && h.host !== hostname()) return true;
  return isAlive(h.pid);
}

/**
 * Takes the session's exclusive lock, or throws SessionBusyError. A lock whose holder is gone (a crash,
 * a kill) is reclaimed: removed and recreated, once of the few races worth losing gracefully — the
 * exclusive create still picks exactly one winner. `isAlive` is injectable for tests.
 */
export function acquireSessionLock(runDir: string, opts: { pid?: number; isAlive?: (pid: number) => boolean } = {}): SessionLock {
  mkdirSync(runDir, { recursive: true });
  const path = sessionLockPath(runDir);
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? alive;
  const mine = JSON.stringify({ pid, host: hostname(), at: Date.now() });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      return {
        path,
        release() {
          // Only ever remove our own lock: if it was reclaimed and retaken, that lock is not ours to lift.
          try {
            if (lockHolder(runDir)?.pid === pid) rmSync(path, { force: true });
          } catch {
            /* already gone */
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const holder = lockHolder(runDir);
      if (holder && isAlive === alive && holder.host !== hostname()) throw new SessionBusyError(runDir, holder);
      if (holder && isAlive(holder.pid)) throw new SessionBusyError(runDir, holder);
      // Stale: a dead holder, or a file too new/corrupt to read — a just-created lock being written by
      // its owner is young, a leftover from a crash is not necessarily; age decides for the unreadable.
      const young = (() => {
        try {
          return Date.now() - statSync(path).mtimeMs < 2_000;
        } catch {
          return false;
        }
      })();
      if (!holder && young) throw new SessionBusyError(runDir, null);
      if (!existsSync(path)) continue;
      // Reclaim by rename, never by delete: only the process whose rename wins owns the stale file,
      // so a successor that already retook the lock keeps it (a plain rm could delete their live lock).
      const stale = `${path}.stale-${process.pid}-${attempt}-${Date.now()}`;
      try {
        renameSync(path, stale);
      } catch {
        continue;
      }
      rmSync(stale, { force: true });
    }
  }
  throw new SessionBusyError(runDir, lockHolder(runDir));
}
