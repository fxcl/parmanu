/**
 * The run directory's turn marks and checkpoints: what one chat message leaves behind for /rewind and for a resume.
 * Kept out of ChatRuntime so the persistence seam stands alone; everything goes through explicit arguments.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Checkpoint, takeCheckpoint } from '../agent/checkpoint';
import { git } from '../git/git';
import { addTurn, lineCount, readTurns, setTurnEnd } from '../sessions/turns';

/** The message whose turn is running, with the checkpoint taken before it: its end checkpoint is attached to it. */
export interface OpenTurn {
  turn: number;
  base: string;
  cp: string;
}

/** The changed files as they are now, saved under the run for /rewind; null when they cannot be read. */
function saveCheckpoint(root: string, dir: string, base: string, name: string): string | null {
  try {
    const c: Checkpoint & { base: string } = { ...takeCheckpoint(root, base), base };
    mkdirSync(join(dir, 'checkpoints'), { recursive: true });
    writeFileSync(join(dir, 'checkpoints', name), JSON.stringify(c));
    return name;
  } catch {
    return null;
  }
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
