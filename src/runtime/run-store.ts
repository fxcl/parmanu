/**
 * The run directory's turn marks and checkpoints: what one chat message leaves behind for /rewind and for a resume.
 * Kept out of ChatRuntime so the persistence seam stands alone; everything goes through explicit arguments.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Checkpoint, captureContents, takeCheckpoint } from '../agent/agent';
import { git } from '../git/git';
import { addTurn, lineCount, readTurns, setTurnCp, setTurnEnd } from '../sessions/turns';
import { writeFileAtomic } from '../util';

/** The message whose turn is running, with the checkpoint taken before it: its end checkpoint is attached to it. */
export interface OpenTurn {
  turn: number;
  base: string;
  cp: string;
}

/** Writes through a sibling temp file so a crash mid-write cannot leave a torn JSON behind (a torn one reads as a damaged checkpoint). */
function writeCheckpoint(dir: string, name: string, json: string): void {
  mkdirSync(join(dir, 'checkpoints'), { recursive: true });
  writeFileAtomic(join(dir, 'checkpoints', name), json);
}

/** The changed files as they are now, saved under the run for /rewind; null when they cannot be read. */
function saveCheckpoint(root: string, dir: string, base: string, name: string): string | null {
  try {
    const c: Checkpoint & { base: string } = { ...takeCheckpoint(root, base), base };
    writeCheckpoint(dir, name, JSON.stringify(c));
    return name;
  } catch {
    return null;
  }
}

/** A turn mark whose pre-turn checkpoint is being taken in the background: `ready` settles when it lands. */
export interface StartedTurn {
  open: OpenTurn | null;
  ready: Promise<OpenTurn | null>;
  /** Whether a snapshot was attempted at all (false outside a git repo, where there is nothing to take). */
  attempted: boolean;
}

/**
 * Marks a sent message and starts its pre-turn checkpoint without waiting for its slow half: the file
 * contents are captured at the mark, in this tick, exactly as before — a later capture could photograph
 * the turn's own writes. Producing the diff text and writing the checkpoint file then happen in the
 * background while the first model request is already on its way, and the caller gates tool execution
 * on `ready`. A failed snapshot resolves null and leaves the mark without a cp, which /rewind already
 * reads as "undo whole".
 */
export function startMarkTurn(root: string, dir: string, sessionPath: string, text: string): StartedTurn {
  const n = readTurns(dir).length;
  const head = git(root, ['rev-parse', 'HEAD']);
  const base = head.code === 0 && head.out.trim() ? head.out.trim() : null;
  addTurn(dir, { line: lineCount(sessionPath), text, at: Date.now() });
  if (!base) return { open: null, ready: Promise.resolve(null), attempted: false };
  const name = `${Date.now()}-${n}.json`;
  const open: OpenTurn = { turn: n, base, cp: name };
  let captured: ReturnType<typeof captureContents>;
  try {
    captured = captureContents(root, base);
  } catch {
    return { open, ready: Promise.resolve(null), attempted: true };
  }
  const ready = new Promise<OpenTurn | null>((resolve) => {
    setTimeout(() => {
      try {
        const c: Checkpoint & { base: string } = { ...captured, diff: git(root, ['diff', base]).out, base };
        writeCheckpoint(dir, name, JSON.stringify(c));
        setTurnCp(dir, n, name);
        resolve(open);
      } catch {
        resolve(null);
      }
    }, 0);
  });
  return { open, ready, attempted: true };
}

/** Marks a sent message: its line in the session file, its text, and the checkpoint taken before it. */
export function markTurn(root: string, dir: string, sessionPath: string, text: string): OpenTurn | null {
  const n = readTurns(dir).length;
  const head = git(root, ['rev-parse', 'HEAD']);
  const base = head.code === 0 && head.out.trim() ? head.out.trim() : null;
  const cp = base ? saveCheckpoint(root, dir, base, `${Date.now()}-${n}.json`) : null;
  addTurn(dir, { line: lineCount(sessionPath), text, at: Date.now(), ...(cp ? { cp } : {}) });
  return base && cp ? { turn: n, base, cp } : null;
}

/**
 * The files as the turn left them, so that undoing the message can tell its changes from the ones made since.
 * Nothing here may keep the turn from being closed over, whatever is wrong with the run directory: without an end
 * checkpoint the message is undone whole.
 */
export function closeTurn(root: string, dir: string, open: OpenTurn | null): void {
  try {
    // The run or its marks may have changed under the turn: then there is no message to attach it to.
    if (!open || readTurns(dir)[open.turn]?.cp !== open.cp) return;
    const end = saveCheckpoint(root, dir, open.base, open.cp.replace(/\.json$/, '.end.json'));
    if (end) setTurnEnd(dir, open.turn, end);
  } catch {
    /* undone whole, then */
  }
}
