import { isUtf8 } from 'node:buffer';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseProblem, type Checkpoint, fileStates, type Writes } from '../agent/agent';
import { changedFiles, git } from '../git/git';

/** A file a restore changes: the lines that go in and out, between what is on disk and what will be there. */
export interface RestoreChange {
  path: string;
  add: number;
  del: number;
  /** Not text (an image, an executable): the line counts say nothing. */
  binary: boolean;
}

export interface RestoreResult {
  changes: RestoreChange[];
  /** The message's files that were changed again since, on lines next to its own: left as they are. */
  conflicts: string[];
}

/** A file's content: its text, its bytes when it is not UTF-8, or nothing when it does not exist. */
type Saved = { text: string } | { bytes: Buffer } | null;

const textOf = (s: Saved): string => (s === null ? '' : 'text' in s ? s.text : '');
const bytesOf = (s: Saved): string | Buffer | null => (s === null ? null : 'text' in s ? s.text : s.bytes);
const isText = (s: Saved): boolean => s === null || 'text' in s;

function same(a: Saved, b: Saved): boolean {
  if (a === null || b === null) return a === b;
  if ('text' in a && 'text' in b) return a.text === b.text;
  return 'bytes' in a && 'bytes' in b && a.bytes.equals(b.bytes);
}

/** git's output, or null when it failed. The project's own configuration applies: line endings, filters —
 * except core.fsmonitor, which would run a repo-configured command on an automatic call. */
function ask(root: string, args: string[]): Buffer | null {
  const p = Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  return p.exitCode === 0 ? p.stdout : null;
}

/**
 * A file as a checkout of the commit has it, line endings and filters as in the working tree; null when the commit
 * has no such file (the commit itself was checked for). A git that cannot give that form (a filter that does not run
 * here) gives the file as the commit has it instead. A failure is never read as absence: that would take the file for
 * one the message made, and undo would remove it.
 */
function atCommit(root: string, commit: string, f: string): Saved {
  const spec = `${commit}:${f}`;
  const bytes = ask(root, ['cat-file', '--filters', spec]) ?? ask(root, ['cat-file', 'blob', spec]);
  if (bytes) return isUtf8(bytes) ? { text: bytes.toString('utf8') } : { bytes };
  if (ask(root, ['cat-file', '-e', spec])) throw new Error(`${f}: it is in the base commit, but git cannot read it`);
  return null;
}

/** The commit both checkpoints were taken against, which every file they do not speak of is read from. */
function base(root: string, commit: string): string {
  const gone = baseProblem(root, commit);
  if (gone) throw new Error(gone);
  return commit;
}

/** A state's version of a file. A checkpoint that does not speak of the file found it as the base has it. */
function savedOf(root: string, base: string, cp: Pick<Checkpoint, 'files' | 'binary'>, f: string): Saved {
  if (Object.hasOwn(cp.binary ?? {}, f)) return { bytes: Buffer.from(cp.binary![f]!, 'base64') };
  if (Object.hasOwn(cp.files, f)) return cp.files[f] === null ? null : { text: cp.files[f]! };
  return atCommit(root, base, f);
}

/** Lines put in and taken out between two texts, a changed line being one of each. */
function lineDelta(before: string, after: string): { add: number; del: number } {
  const counts = (s: string) => {
    const m = new Map<string, number>();
    for (const l of s.split('\n')) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = counts(before);
  const b = counts(after);
  let add = 0;
  let del = 0;
  for (const [l, n] of a) del += Math.max(0, n - (b.get(l) ?? 0));
  for (const [l, n] of b) add += Math.max(0, n - (a.get(l) ?? 0));
  return { add, del };
}

function describe(path: string, from: Saved, to: Saved): RestoreChange {
  if (!isText(from) || !isText(to)) return { path, add: 0, del: 0, binary: true };
  return { path, ...lineDelta(textOf(from), textOf(to)), binary: false };
}

/** Every file the checkpoints speak of, in order. */
export function pathsOf(...cps: Checkpoint[]): string[] {
  return [...new Set(cps.flatMap((cp) => [...Object.keys(cp.files), ...Object.keys(cp.binary ?? {})]))].sort();
}

/**
 * git merge-file's answer to taking the message's changes (after → before) out of the tree as it is now
 * (after → current). undefined when both touch the same lines, or when the file is not text.
 */
function merged(root: string, after: Saved, current: Saved, before: Saved): Saved | undefined {
  if (!isText(after) || !isText(current) || !isText(before)) return undefined;
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-merge-'));
  try {
    const file = (name: string, s: Saved) => {
      const p = join(dir, name);
      writeFileSync(p, textOf(s));
      return p;
    };
    const r = git(root, ['merge-file', '-p', file('now', current), file('after', after), file('before', before)]);
    if (r.code !== 0) return undefined;
    // A file the message made has nothing of its own left once its lines are out: it goes, as before the message.
    return before === null && !r.out ? null : { text: r.out };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Undoing a message's file changes on the tree as it is now. A file untouched since the message ended goes back to
 * how it was before it. A file changed again since keeps those changes, minus the lines the message itself put in or
 * took out; where the two touch the same lines the file is left as it is and named in conflicts. Nothing is written.
 */
export function planUndo(root: string, commit: string, start: Checkpoint, end: Checkpoint): RestoreResult & { writes: Writes } {
  base(root, commit);
  const paths = pathsOf(start, end);
  const now = fileStates(root, paths);
  const writes: Writes = {};
  const changes: RestoreChange[] = [];
  const conflicts: string[] = [];
  for (const f of paths) {
    const before = savedOf(root, commit, start, f);
    const after = savedOf(root, commit, end, f);
    const current = savedOf(root, commit, now, f);
    // Untouched since the message: back to before it. Not touched by the message, or already back: stays.
    const target = same(current, after) ? before : same(before, after) || same(before, current) ? current : merged(root, after, current, before);
    if (target === undefined) conflicts.push(f);
    else if (!same(target, current)) {
      writes[f] = bytesOf(target);
      changes.push(describe(f, current, target));
    }
  }
  return { writes, changes, conflicts };
}

/** The files exactly as they were before the message: what is done with the conflicting ones when the user insists. */
export function planExact(root: string, commit: string, start: Checkpoint, paths: string[]): RestoreResult & { writes: Writes } {
  base(root, commit);
  const now = fileStates(root, paths);
  const writes: Writes = {};
  const changes: RestoreChange[] = [];
  for (const f of paths) {
    const before = savedOf(root, commit, start, f);
    const current = savedOf(root, commit, now, f);
    if (same(before, current)) continue;
    writes[f] = bytesOf(before);
    changes.push(describe(f, current, before));
  }
  return { writes, changes, conflicts: [] };
}

/** What putting the whole tree back as the checkpoint has it changes. The files made after it go too. */
export function wholeChanges(root: string, commit: string, start: Checkpoint): RestoreChange[] {
  base(root, commit);
  const paths = [...new Set([...pathsOf(start), ...changedFiles(root, commit)])].sort();
  const now = fileStates(root, paths);
  const changes: RestoreChange[] = [];
  for (const f of paths) {
    const current = savedOf(root, commit, now, f);
    const before = savedOf(root, commit, start, f);
    if (!same(current, before)) changes.push(describe(f, current, before));
  }
  return changes;
}
