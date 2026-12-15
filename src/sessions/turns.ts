import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Chat branches are files. Each chat message leaves a turn mark in its run directory: how many lines the session file
 * had when the message was sent, the message text, and the name of the file checkpoint taken then. Forking at a turn
 * copies that many session lines verbatim, so Session.load replays exactly the state the message was sent from
 * (compactions and harness state included). That holds for v1 files and for v2 ones: every record builds on the
 * ones before it, so a prefix replays the view as it was then.
 */
export interface TurnMark {
  /** Lines in session.jsonl before this message (0 for the first message of a run). */
  line: number;
  text: string;
  at: number;
  /** checkpoints/<n>.json in the run directory, when the root is a git repo. */
  cp?: string;
  /** checkpoints/<n>.end.json: the files as the message's turn left them. Absent when the turn did not end cleanly or ran under an earlier version. */
  end?: string;
}

/** Per-run facts outside the session file: a name, where it was forked from, labels on turns. */
export interface RunInfo {
  name?: string;
  parent?: { run: string; turn: number };
  labels?: Record<string, string>;
}

/**
 * A session title from its first line: cut at a word boundary within `max` characters, so a list never shows
 * half a word. A single word longer than `max` is cut hard — there is no boundary to give it.
 */
export function titleOf(text: string, max = 80): string {
  const line = text.split('\n')[0] ?? '';
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const at = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\t'));
  return (at > 0 ? cut.slice(0, at) : cut).trimEnd();
}

export const sessionFile = (runDir: string) => join(runDir, 'session.jsonl');
const turnsFile = (runDir: string) => join(runDir, 'turns.jsonl');
const infoFile = (runDir: string) => join(runDir, 'info.json');

export function readTurns(runDir: string): TurnMark[] {
  const p = turnsFile(runDir);
  if (!existsSync(p)) return [];
  const out: TurnMark[] = [];
  for (const l of readFileSync(p, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      // a line cut off by a crash
    }
  }
  return out;
}

export function addTurn(runDir: string, t: TurnMark): void {
  mkdirSync(runDir, { recursive: true });
  appendFileSync(turnsFile(runDir), JSON.stringify(t) + '\n');
}

/** Rewrites one turn mark's fields. The file has a line a message, so it is written again whole. */
function rewriteTurn(runDir: string, turn: number, patch: (t: TurnMark) => TurnMark): void {
  const turns = readTurns(runDir);
  if (!turns[turn]) return;
  turns[turn] = patch(turns[turn]!);
  // Through a new file that replaces the old one at once: a crash on the way leaves the marks as they were.
  const next = `${turnsFile(runDir)}.${process.pid}.tmp`;
  writeFileSync(next, turns.map((t) => JSON.stringify(t)).join('\n') + '\n');
  renameSync(next, turnsFile(runDir));
}

/** Names the checkpoint taken when message `turn` ended. */
export function setTurnEnd(runDir: string, turn: number, end: string): void {
  rewriteTurn(runDir, turn, (t) => ({ ...t, end }));
}

/** Names the checkpoint taken before message `turn` was sent; it may land after the mark, in the background. */
export function setTurnCp(runDir: string, turn: number, cp: string): void {
  rewriteTurn(runDir, turn, (t) => ({ ...t, cp }));
}

/** Complete (newline-terminated) lines in a file; 0 when it does not exist. */
export function lineCount(path: string): number {
  if (!existsSync(path)) return 0;
  const s = readFileSync(path, 'utf8');
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

export function readInfo(runDir: string): RunInfo {
  try {
    return JSON.parse(readFileSync(infoFile(runDir), 'utf8')) as RunInfo;
  } catch {
    return {};
  }
}

export function writeInfo(runDir: string, patch: RunInfo): RunInfo {
  const next = { ...readInfo(runDir), ...patch };
  mkdirSync(runDir, { recursive: true });
  writeFileSync(infoFile(runDir), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * Copies run src into the new run dst. turn = k keeps the session as it was when message k was sent (message k itself
 * and everything after it are left out); turn = null copies the whole run (a clone). Labels on the kept turns carry over.
 */
export function copyRun(srcDir: string, dstDir: string, turn: number | null): void {
  const turns = readTurns(srcDir);
  if (turn !== null && (turn < 0 || turn >= turns.length)) throw new Error(`no message ${turn + 1} in this session`);
  const keep = turn === null ? turns : turns.slice(0, turn);
  const src = sessionFile(srcDir);
  if (!existsSync(src)) throw new Error(`no session file in ${srcDir}`);
  mkdirSync(dstDir, { recursive: true });
  const text = readFileSync(src, 'utf8');
  if (turn === null) writeFileSync(sessionFile(dstDir), text.endsWith('\n') || !text ? text : text.slice(0, text.lastIndexOf('\n') + 1));
  else {
    const n = turns[turn]!.line;
    const lines = text.split('\n').slice(0, n);
    if (n > 0) writeFileSync(sessionFile(dstDir), lines.join('\n') + '\n');
  }
  for (const t of keep) addTurn(dstDir, t);
  const cps = join(srcDir, 'checkpoints');
  if (existsSync(cps)) {
    mkdirSync(join(dstDir, 'checkpoints'), { recursive: true });
    const wanted = new Set(keep.flatMap((t) => [t.cp, t.end]).filter((f): f is string => Boolean(f)));
    for (const f of readdirSync(cps)) if (wanted.has(f)) copyFileSync(join(cps, f), join(dstDir, 'checkpoints', f));
  }
  const info = readInfo(srcDir);
  const labels = Object.fromEntries(Object.entries(info.labels ?? {}).filter(([k]) => Number(k) < keep.length));
  writeInfo(dstDir, { labels, ...(info.name ? { name: `${info.name} (${turn === null ? 'clone' : 'fork'})` } : {}) });
}
