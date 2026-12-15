import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';

interface ReplaceFileOps {
  isFile(path: string): boolean;
  rename(from: string, to: string): void;
  remove(path: string): void;
}

const replaceOps: ReplaceFileOps = {
  isFile: (path) => existsSync(path) && lstatSync(path).isFile(),
  rename: renameSync,
  remove: (path) => rmSync(path, { force: true }),
};

/** Replaces a prepared sibling file, preserving the old target if a Windows replacement fails. */
export function replaceFile(tmp: string, target: string, platform = process.platform, ops = replaceOps): void {
  try {
    ops.rename(tmp, target);
    return;
  } catch (firstError) {
    const code = (firstError as NodeJS.ErrnoException).code;
    if (platform !== 'win32' || !['EEXIST', 'EPERM', 'EACCES'].includes(code ?? '') || !ops.isFile(target)) throw firstError;
  }

  const backup = `${target}.${process.pid}.${randomUUID()}.bak`;
  ops.rename(target, backup);
  try {
    ops.rename(tmp, target);
  } catch (replaceError) {
    try {
      ops.rename(backup, target);
    } catch (restoreError) {
      throw new Error(`replacement failed and the old file could not be restored; backup remains at ${backup}`, {
        cause: new AggregateError([replaceError, restoreError]),
      });
    }
    throw replaceError;
  }
  try {
    ops.remove(backup);
  } catch {
    // The new file is in place; a leftover backup is safer than turning a successful replacement into a failure.
  }
}

export function toStrArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

/**
 * Writes through a sibling temp file, so a crash mid-write never leaves a torn file at `path` (a torn JSON
 * reads as damaged settings or a damaged checkpoint). A failed write leaves no temp file behind either.
 */
export function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  let mode: number | undefined;
  try {
    const target = lstatSync(path);
    if (target.isFile()) mode = target.mode & 0o7777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }

  try {
    writeFileSync(tmp, content, mode === undefined ? undefined : { mode: 0o600 });
    if (mode !== undefined) chmodSync(tmp, mode);
    replaceFile(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
