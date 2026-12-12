import { isUtf8 } from 'node:buffer';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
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
export function writeProblem(root: string, writes: string[], removals: string[]): string | null {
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

function put(root: string, f: string, content: string | Buffer): void {
  const abs = join(root, f);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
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
 * Returns why nothing was written, when one of them cannot be written as the tree is now.
 */
export function writeFiles(root: string, files: Writes): string | null {
  const problem = filesProblem(root, files);
  if (problem) return problem;
  for (const [f, content] of Object.entries(files)) {
    if (content === null) rmSync(join(root, f), { force: true });
    else put(root, f, content);
  }
  return null;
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
  revertFiles(root, base, removals(root, base, cp));
  for (const [f, content] of Object.entries(cp.files)) if (content !== null) put(root, f, content);
  for (const [f, b64] of Object.entries(cp.binary ?? {})) put(root, f, Buffer.from(b64, 'base64'));
  return null;
}
