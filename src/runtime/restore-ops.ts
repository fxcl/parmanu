/**
 * Undoing a message's file changes, kept out of ChatRuntime so the checkpoint seam stands alone: everything here goes
 * through the host — the project root, the run directory, and the two words the runtime owes the UI and the model.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkpointProblem, type Checkpoint, damagedCheckpoint, fileStates, filesProblem, restoreCheckpoint, writeFiles } from '../agent/checkpoint';
import { planExact, planUndo, pathsOf, type RestoreResult, wholeChanges } from '../sessions/restore';
import { readTurns } from '../sessions/turns';

/** What undoing a message's file changes would do now; nothing is written. */
export interface RestorePreview extends RestoreResult {
  /** The message's turn ended without a checkpoint of the files (an earlier version, or a turn cut off): the tree goes back whole. */
  whole: boolean;
  /** Why nothing can be written as the tree is now. */
  refused?: string;
}

/** What a restore needs of the runtime: the project, the run directory, and the words it owes the UI and the model. */
export interface RestoreHost {
  root: string;
  runDir(): string;
  /** Refuses the call while a turn is running, which may be editing the same files. */
  idle(what: string): void;
  /** Queues a note for the next message, so the model knows the files were put back. */
  remember(text: string): void;
}

/** What the next message is told once files were put back: the conversation still shows the changes as made. */
function restoredNote(n: number, text: string, r: RestoreResult, how: string): string {
  const asked = text.split('\n')[0]!.slice(0, 80);
  return [
    `Note from the harness: at the user's request, the files were put back to how they were before message ${n} ("${asked}"). ${how}`,
    r.changes.length ? ` Changed on disk: ${r.changes.map((c) => c.path).join(', ')}.` : ' No file needed changing.',
    r.conflicts.length ? ` Left unchanged, because they were changed again since: ${r.conflicts.join(', ')}.` : '',
    ' The conversation above still shows those changes as made: read a file before you edit it.',
  ].join('');
}

/** A checkpoint file's name in the run directory. */
const CHECKPOINT_NAME = /^[\w.-]+$/;

/** The paths of a checkpoint as the plan sees them: every one of them is written. */
const pathsToFiles = (paths: string[]): Record<string, string> => Object.fromEntries(paths.map((p) => [p, '']));

/** The checkpoints around message `turn`: before it, and after its turn when it left one (else whole). */
function checkpointsOf(host: RestoreHost, turn: number): { start: Checkpoint & { base: string }; end?: Checkpoint; whole: boolean } {
  const t = readTurns(host.runDir())[turn];
  if (!t) throw new Error(`no message ${turn + 1} in this session`);
  if (!t.cp) throw new Error('no file checkpoint for that message (not a git repo, or written before 0.2.0)');
  // The run directory is the project's to write: a checkpoint is read as data and checked before any of it is used.
  const read = (name: string): Checkpoint & { base: string } => {
    let c: unknown = {};
    try {
      if (CHECKPOINT_NAME.test(name)) c = JSON.parse(readFileSync(join(host.runDir(), 'checkpoints', name), 'utf8'));
    } catch {
      /* unreadable: damaged */
    }
    const cp = c as Partial<Checkpoint & { base: string }>;
    if (!cp || typeof cp !== 'object' || typeof cp.base !== 'string' || damagedCheckpoint(cp as Checkpoint)) throw new Error('the file checkpoint is damaged');
    return cp as Checkpoint & { base: string };
  };
  const start = read(t.cp);
  return t.end ? { start, end: read(t.end), whole: false } : { start, whole: true };
}

/** What undoing message `turn`'s file changes would do now; nothing is written. */
export function restorePreview(host: RestoreHost, turn: number): RestorePreview {
  host.idle('preview a restore');
  let checkpoints: { start: Checkpoint & { base: string }; end?: Checkpoint; whole: boolean };
  try {
    checkpoints = checkpointsOf(host, turn);
  } catch (e) {
    // A checkpoint that cannot be read is named, not reported as a missing one.
    return { whole: false, changes: [], conflicts: [], refused: (e as Error).message };
  }
  const { start, end, whole } = checkpoints;
  if (whole) {
    const refused = checkpointProblem(host.root, start.base, start);
    try {
      return { whole, conflicts: [], changes: refused ? [] : wholeChanges(host.root, start.base, start), ...(refused ? { refused } : {}) };
    } catch (e) {
      return { whole, conflicts: [], changes: [], refused: refused ?? (e as Error).message };
    }
  }
  // The same rule the restore itself uses: a path that cannot be written is named before anything is read.
  const refused = filesProblem(host.root, pathsToFiles(pathsOf(start, end!)));
  if (refused) return { whole, changes: [], conflicts: [], refused };
  try {
    const plan = planUndo(host.root, start.base, start, end!);
    return { whole, changes: plan.changes, conflicts: plan.conflicts };
  } catch (e) {
    return { whole, changes: [], conflicts: [], refused: (e as Error).message };
  }
}

/**
 * Undoes message `turn`'s file changes; the conversation stays as it is. Files changed again since keep those
 * changes, except where they overlap the message's own (conflicts: left as they are; force puts those back exactly
 * as they were, after saving what is there). The next message tells the model. Throws, nothing written, when a
 * path is in the way.
 */
export function restoreFiles(host: RestoreHost, turn: number, opts: { force?: boolean } = {}): RestoreResult {
  host.idle('restore files');
  const { start, end, whole } = checkpointsOf(host, turn);
  const asked = readTurns(host.runDir())[turn]!.text;
  const n = turn + 1;
  if (whole) {
    const changes = wholeChanges(host.root, start.base, start);
    const refused = restoreCheckpoint(host.root, start.base, start);
    if (refused) throw new Error(`Nothing was restored: ${refused}`);
    const result = { changes, conflicts: [] };
    if (changes.length) host.remember(restoredNote(n, asked, result, 'The tree is exactly as it was then: files made since are gone.'));
    return result;
  }
  // A plan that cannot be made is a restore that writes nothing.
  const { plan, done } = undoPlan(() => {
    // The paths are checked before any of them is read: a checkpoint in the run directory is data, and its paths
    // may name a file outside the project.
    const paths = pathsOf(start, end!);
    const unreadable = filesProblem(host.root, pathsToFiles(paths));
    if (unreadable) throw new Error(unreadable);
    const plan = planUndo(host.root, start.base, start, end!);
    const done = opts.force ? planExact(host.root, start.base, start, plan.conflicts) : plan;
    const refused = filesProblem(host.root, done.writes);
    if (refused) throw new Error(refused);
    return { plan, done };
  });
  // What is replaced by force is kept: it is a version the user may want back.
  let saved = '';
  if (opts.force && plan.conflicts.length) {
    const name = `${readTurns(host.runDir())[turn]!.cp!.replace(/\.json$/, '')}.overwritten-${Date.now()}.json`;
    const { files, binary } = fileStates(host.root, plan.conflicts);
    mkdirSync(join(host.runDir(), 'checkpoints'), { recursive: true });
    writeFileSync(join(host.runDir(), 'checkpoints', name), JSON.stringify({ files, ...(binary ? { binary } : {}), base: start.base }));
    saved = ` What they had instead is saved as ${name} under checkpoints/ in the run directory.`;
  }
  const refused = writeFiles(host.root, done.writes);
  if (refused) throw new Error(`Nothing was restored: ${refused}`);
  const result = { changes: done.changes, conflicts: opts.force ? [] : plan.conflicts };
  if (result.changes.length) {
    const how = opts.force
      ? `Those files are exactly as they were then.${saved}`
      : `Later changes in them were kept: only the lines that message's turn put in or took out went back.`;
    host.remember(restoredNote(n, asked, result, how));
  }
  return result;
}

/** Runs what makes an undo plan; a plan that cannot be made is a restore that writes nothing. */
function undoPlan<T>(make: () => T): T {
  try {
    return make();
  } catch (e) {
    throw new Error(`Nothing was restored: ${(e as Error).message}`);
  }
}
