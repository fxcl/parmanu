import { isUtf8 } from 'node:buffer';
import { closeSync, constants, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { changedFiles, git, revertFiles } from '../git/git';

/**
 * A green checkpoint: the content of every changed file at the moment the check passed. M0 showed the 27B often
 * has a correct fix at step ~47 and then keeps changing things until the step limit; restoring the last green
 * state means wandering after the fix can no longer cost the fix.
 */
export interface Checkpoint {
  files: Record<string, string | null>;
  /** Files that are not UTF-8 text (images, executables), as base64: read as text they would not come back byte for byte. */
  binary?: Record<string, string>;
  diff: string;
}

/** Each of these files as a checkpoint keeps it: its text, null when it does not exist, base64 when it is not text. */
export function fileStates(root: string, paths: string[]): Pick<Checkpoint, 'files' | 'binary'> {
  const files: Record<string, string | null> = {};
  let binary: Record<string, string> | undefined;
  for (const f of paths) {
    const abs = join(root, f);
    // Gone, or a directory where the file was (git names it when a tracked file is deleted that way).
    if (!existsSync(abs) || statSync(abs).isDirectory()) {
      files[f] = null;
      continue;
    }
    const bytes = readFileSync(abs);
    if (isUtf8(bytes)) files[f] = bytes.toString('utf8');
    else (binary ??= {})[f] = bytes.toString('base64');
  }
  return binary ? { files, binary } : { files };
}

export function takeCheckpoint(root: string, base: string): Checkpoint {
  return { ...fileStates(root, changedFiles(root, base)), diff: git(root, ['diff', base]).out };
}

/** Every file the checkpoint has and how: the text files, and the binary ones as base64. */
const contents = (cp: Checkpoint): Record<string, string | null> => ({ ...cp.files, ...cp.binary });

/** True when the working tree is exactly the checkpoint. */
export function atCheckpoint(root: string, base: string, cp: Checkpoint): boolean {
  const now = contents(takeCheckpoint(root, base));
  const was = contents(cp);
  const a = Object.keys(now).sort();
  const b = Object.keys(was).sort();
  return a.length === b.length && a.every((f, i) => f === b[i] && now[f] === was[f]);
}

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Why these files cannot be written and removed as the tree is now, checked before anything is. A directory in the
 * way would stop a restore half-way. A symbolic link anywhere in the path would send the write wherever it points, so
 * only a removal may end on one (it removes the link). And a checkpoint file is data in the run directory, which the
 * project's own tools can write: its paths are not trusted to stay inside the project or out of .git.
 */
function writeProblem(root: string, writes: string[], removals: string[]): string | null {
  const real = realpathSync(root);
  const kinds = new Map<string, 'link' | 'dir' | 'file' | 'missing'>();
  const kind = (abs: string): 'link' | 'dir' | 'file' | 'missing' => {
    let k = kinds.get(abs);
    if (k === undefined) {
      try {
        const st = lstatSync(abs);
        k = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file';
      } catch (e) {
        // Only a path that is not there is missing; a directory without search permission is something else, and
        // reading or writing it would fail later, half-way through a restore.
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'file';
        k = 'missing';
      }
      kinds.set(abs, k);
    }
    return k;
  };
  const problem = (f: string, endOnLink: boolean): string | null => {
    // / and \ both separate, so that a path written for one system cannot hide a directory on the other. One at a
    // time: a doubled one is an empty part, which join would quietly drop.
    const parts = f.split(/[/\\]/);
    if (f.includes('\0') || isAbsolute(f) || parts.includes('..')) return `${f}: the path leaves the project`;
    // .git by any spelling and at any depth (a submodule has one too): behind a ./, in another case, with backslashes.
    if (parts.some((p) => p.toLowerCase() === '.git')) return `${f}: inside .git`;
    if (parts.some((p) => !p || p === '.')) return `${f}: the path is not a plain one`;
    for (let i = 1; i <= parts.length; i++) {
      const k = kind(join(real, ...parts.slice(0, i)));
      const above = parts.slice(0, i).join('/');
      const last = i === parts.length;
      if (k === 'link' && !(last && endOnLink)) return `${f}: ${last ? 'it' : above} is a symbolic link now`;
      if (k === 'dir' && last) return `${f}: it is a directory now`;
      if (k === 'file' && !last) return `${f}: ${above} is a file now, not a directory`;
    }
    return null;
  };
  for (const f of writes) {
    const p = problem(f, false);
    if (p) return p;
  }
  for (const f of removals) {
    const p = problem(f, true);
    if (p) return p;
  }
  return null;
}

const CONTROL = /[\x00-\x1f\x7f]/;

/**
 * A checkpoint file edited by hand or written by something else: what it says is not trusted either. A path with a
 * control character in it could also break into a new line in a note to the model or on the screen.
 */
export function damagedCheckpoint(cp: Checkpoint): boolean {
  const version = (v: unknown) => v === null || typeof v === 'string';
  // Both maps must be maps: a string or an array in their place would be read as file names.
  const map = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
  return (
    typeof cp !== 'object' ||
    cp === null ||
    !map(cp.files) ||
    !Object.entries(cp.files).every(([f, v]) => !CONTROL.test(f) && version(v)) ||
    (cp.binary !== undefined && (!map(cp.binary) || !Object.entries(cp.binary).every(([f, v]) => !CONTROL.test(f) && typeof v === 'string')))
  );
}

/** A restore's write plan: each path's content, or null to remove the file. */
export type Writes = Record<string, string | Buffer | null>;

/**
 * The no-follow flag, where the platform has one. It is absent on Windows, where there is no dirfd-relative open
 * either, so there the per-component recheck in swapProblem is the only guard and a swap landing between that
 * recheck and the open can still slip through; everywhere else the open itself enforces it.
 */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * Why one path cannot be written or removed as the tree is now, rechecked at write time: the plan check named
 * links, and one swapped in since must not redirect the write. Missing parent directories are made one component
 * at a time, so no step ever follows a link to create the next. A removal may end on a link (it removes the link).
 * With `makeMissing` false nothing is created: a missing component ends the check there, since nothing below it
 * can exist yet, so a whole plan can be rechecked before a directory is made or a file created empty.
 */
function swapProblem(root: string, f: string, end: 'write' | 'remove', makeMissing = true): string | null {
  const parts = f.split(/[/\\]/);
  for (let i = 0; i < parts.length; i++) {
    const abs = join(root, ...parts.slice(0, i + 1));
    const above = parts.slice(0, i + 1).join('/');
    const last = i === parts.length - 1;
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(abs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return `${f}: ${above} cannot be checked`;
      if (last || !makeMissing) return null;
      try {
        mkdirSync(abs);
      } catch {
        /* created, replaced or removed since: the lstat below reports what is there now */
      }
      try {
        st = lstatSync(abs);
      } catch {
        return `${f}: ${above} cannot be checked`;
      }
    }
    if (st.isSymbolicLink() && !(last && end === 'remove')) return last ? `${f}: it is a symbolic link now` : `${f}: ${above} is a symbolic link now`;
    if (!last && !st.isDirectory()) return `${f}: ${above} is a file now, not a directory`;
    if (last && st.isDirectory()) return `${f}: it is a directory now`;
  }
  return null;
}

/** Opens one file of the plan for writing, without truncating it yet (see writeFiles). */
function openPut(root: string, f: string): number | string {
  const problem = swapProblem(root, f, 'write');
  if (problem) return problem;
  let fd: number;
  try {
    fd = openSync(join(root, f), constants.O_WRONLY | constants.O_CREAT | NOFOLLOW);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return `${f}: it is a symbolic link now`;
    throw e;
  }
  // O_NOFOLLOW protects the last component only; a parent swapped between swapProblem and open could still
  // redirect it. Check the opened path before writing: the fd stays on the inode opened here even if the path
  // is swapped again after this.
  try {
    const inside = relative(realpathSync(root), realpathSync(join(root, f)));
    if (inside.startsWith('..') || isAbsolute(inside)) {
      closeSync(fd);
      return `${f}: it is outside the project now`;
    }
  } catch {
    closeSync(fd);
    return `${f}: it cannot be checked after opening`;
  }
  return fd;
}

/** Truncates one already-open file and writes the whole buffer to it. A short write is retried until the buffer is out. */
function writeFd(fd: number, buf: Buffer): void {
  ftruncateSync(fd, 0);
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (n <= 0) throw new Error('writing a restored file made no progress');
    off += n;
  }
}

/** Why writeFiles would write nothing, checked before anything is. */
export function filesProblem(root: string, files: Writes): string | null {
  const entries = Object.entries(files);
  return writeProblem(
    root,
    entries.filter(([, c]) => c !== null).map(([f]) => f),
    entries.filter(([, c]) => c === null).map(([f]) => f),
  );
}

/**
 * Writes every file in the plan (null removes it), all of their paths checked before the first one is written.
 * Returns why the plan was refused before any file was truncated or removed. A directory or empty file opened
 * earlier in the plan can remain if the tree changes midway.
 */
export function writeFiles(root: string, files: Writes): string | null {
  const problem = filesProblem(root, files);
  if (problem) return problem;
  // Every path is rechecked without creating anything first, and only then reopened, so a link swapped in
  // since the plan check refuses the whole plan before a directory is made or a file created empty.
  for (const [f, content] of Object.entries(files)) {
    const p = swapProblem(root, f, content === null ? 'remove' : 'write', false);
    if (p) return p;
  }
  // Every path is reopened and rechecked before anything is truncated or removed, so a link swapped in since
  // the plan check refuses content writes; a directory or empty file may have been created before the refusal.
  const opened: { fd: number; buf: Buffer }[] = [];
  const removalsToMake: string[] = [];
  try {
    for (const [f, content] of Object.entries(files)) {
      if (content === null) {
        const p = swapProblem(root, f, 'remove', false);
        if (p) return p;
        removalsToMake.push(f);
      } else {
        const fd = openPut(root, f);
        if (typeof fd === 'string') return fd;
        opened.push({ fd, buf: Buffer.isBuffer(content) ? content : Buffer.from(content) });
      }
    }
    for (const f of removalsToMake) rmSync(join(root, f), { force: true });
    for (const { fd, buf } of opened) writeFd(fd, buf);
    return null;
  } finally {
    for (const { fd } of opened) closeSync(fd);
  }
}

/** The files that go back to the base: those the checkpoint has as deleted, and those made after it. */
function removals(root: string, base: string, cp: Checkpoint): string[] {
  const binary = cp.binary ?? {};
  const gone = Object.keys(cp.files).filter((f) => cp.files[f] === null);
  return [...gone, ...changedFiles(root, base).filter((f) => !Object.hasOwn(cp.files, f) && !Object.hasOwn(binary, f))];
}

/**
 * Why the commit a checkpoint was taken against cannot be used: not a commit's hash, or one this repository no longer
 * has (rebased and pruned, or a session copied over from another clone). Without it "back to the base" would mean gone.
 */
export function baseProblem(root: string, base: string): string | null {
  if (!COMMIT.test(base)) return 'the checkpoint does not name a commit';
  if (git(root, ['cat-file', '-e', `${base}^{commit}`]).code !== 0) return 'the checkpoint names a commit the repository no longer has';
  return null;
}

/** Why restoreCheckpoint would write nothing, checked before anything is; null when the tree can take the checkpoint. */
export function checkpointProblem(root: string, base: string, cp: Checkpoint): string | null {
  if (damagedCheckpoint(cp)) return 'the checkpoint is damaged';
  const gone = baseProblem(root, base);
  if (gone) return gone;
  return writeProblem(
    root,
    [...Object.keys(cp.files).filter((f) => cp.files[f] !== null), ...Object.keys(cp.binary ?? {})],
    removals(root, base, cp),
  );
}

/**
 * Puts the tree back as the checkpoint has it. Returns why it was not done, with nothing written, when the tree is
 * not as the checkpoint expects; null when the tree is the checkpoint again.
 */
export function restoreCheckpoint(root: string, base: string, cp: Checkpoint): string | null {
  const problem = checkpointProblem(root, base, cp);
  if (problem) return problem;
  const writes: [string, Buffer][] = [];
  for (const [f, content] of Object.entries(cp.files)) if (content !== null) writes.push([f, Buffer.from(content)]);
  for (const [f, b64] of Object.entries(cp.binary ?? {})) writes.push([f, Buffer.from(b64, 'base64')]);
  // A path the checkpoint writes itself is never reverted to the base, and neither is its ancestor: reverting
  // an ancestor recreates the base's file where the checkpoint has a directory, deleting the file opened
  // below it (the write would land in an unlinked file and the restored tree would lose it).
  const writePaths = writes.map(([w]) => w.replaceAll('\\', '/'));
  const underWrite = (p: string) => {
    const n = p.replaceAll('\\', '/');
    return writePaths.some((w) => w === n || w.startsWith(`${n}/`));
  };
  const revertPaths = removals(root, base, cp).filter((p) => !underWrite(p));
  // Rechecked and opened before the revert, not after it: the revert recreates removed paths from the base,
  // which can put a file where a checkpoint file needs a directory, and a link swapped in meanwhile must
  // refuse the restore before anything has been reverted or written.
  for (const [f] of writes) {
    const p = swapProblem(root, f, 'write', false);
    if (p) return p;
  }
  for (const f of revertPaths) {
    const p = swapProblem(root, f, 'remove', false);
    if (p) return p;
  }
  const opened: { fd: number; buf: Buffer }[] = [];
  try {
    for (const [f, buf] of writes) {
      const fd = openPut(root, f);
      if (typeof fd === 'string') return fd;
      opened.push({ fd, buf });
    }
    revertFiles(root, base, revertPaths);
    for (const { fd, buf } of opened) writeFd(fd, buf);
    return null;
  } finally {
    for (const { fd } of opened) closeSync(fd);
  }
}
