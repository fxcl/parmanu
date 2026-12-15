import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { settingsHome } from '../config/settings';
import { isSessionLocked, lockHolder, SessionBusyError } from './lock';
import { readInfo, readTurns, titleOf } from './turns';

type Env = Record<string, string | undefined>;

/** One session on this machine, read from its run directory. */
export interface SessionEntry {
  id: string;
  runsDir: string;
  dir: string;
  name?: string;
  /** The first message (or the ledger's first task for sessions written before 0.2.0), one line. */
  first: string;
  messages: number;
  created: number;
  /** The session file's mtime: when anything last wrote to it (stats windows and gc read this). */
  updated: number;
  /** When the user last sent a message (the last turn mark), or the file's mtime when there are none. */
  lastUserAt: number;
  parent?: { run: string; turn: number };
}

export const indexPath = (env: Env) => join(settingsHome(env), 'sessions.json');

function readIndex(env: Env): string[] {
  const p = indexPath(env);
  if (!existsSync(p)) return [];
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as { runsDirs?: unknown };
    if (!Array.isArray(j.runsDirs)) throw new Error('bad index');
    return j.runsDirs.map(String);
  } catch {
    renameSync(p, `${p}.bad`);
    return [];
  }
}

function writeIndex(env: Env, runsDirs: string[]): void {
  mkdirSync(settingsHome(env), { recursive: true });
  writeFileSync(indexPath(env), JSON.stringify({ runsDirs }, null, 2) + '\n');
}

/** Remembers a runs dir (a repo's .anu/runs, or a --session-dir). */
export function registerRunsDir(env: Env, runsDir: string): void {
  const dirs = readIndex(env);
  const abs = resolve(runsDir);
  if (!dirs.includes(abs)) writeIndex(env, [...dirs, abs]);
}

function firstTask(dir: string): string {
  const t = readTurns(dir)[0]?.text;
  if (t !== undefined) return t;
  const ledger = join(dir, 'ledger.jsonl');
  if (!existsSync(ledger)) return '';
  for (const l of readFileSync(ledger, 'utf8').split('\n')) {
    try {
      const r = JSON.parse(l) as { t?: string; task?: unknown };
      if (r.t === 'run_start') return String(r.task ?? '');
    } catch {
      // skip
    }
  }
  return '';
}

function entry(runsDir: string, id: string): SessionEntry | null {
  const dir = join(runsDir, id);
  const file = join(dir, 'session.jsonl');
  if (!existsSync(file)) return null;
  const info = readInfo(dir);
  const turns = readTurns(dir);
  const st = statSync(file);
  return {
    id,
    runsDir,
    dir,
    ...(info.name ? { name: info.name } : {}),
    first: titleOf(firstTask(dir)),
    messages: turns.length,
    created: turns[0]?.at ?? st.birthtimeMs,
    updated: Math.round(st.mtimeMs),
    lastUserAt: turns.at(-1)?.at ?? Math.round(st.mtimeMs),
    ...(info.parent ? { parent: info.parent } : {}),
  };
}

export function listSessions(env: Env, opts: { runsDir?: string; named?: boolean; sort?: 'updated' | 'created' | 'name' } = {}): SessionEntry[] {
  const dirs = opts.runsDir ? [resolve(opts.runsDir)] : readIndex(env);
  const out: SessionEntry[] = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const id of readdirSync(d)) {
      const e = entry(d, id);
      if (e && (!opts.named || e.name)) out.push(e);
    }
  }
  const sort = opts.sort ?? 'updated';
  if (sort === 'name') out.sort((a, b) => (a.name ?? a.first).localeCompare(b.name ?? b.first));
  // 'updated' orders by when the user last spoke, not the file's mtime: a session mid-turn writes constantly and
  // would otherwise sit on top of every list until it ends. `updated` itself stays the mtime for stats and gc.
  else if (sort === 'updated') out.sort((a, b) => b.lastUserAt - a.lastUserAt || b.id.localeCompare(a.id));
  else out.sort((a, b) => b[sort] - a[sort] || b.id.localeCompare(a.id));
  return out;
}

/** A run id (in any registered runs dir), a run directory, or a session.jsonl path. */
export function resolveSession(env: Env, ref: string): { runsDir: string; id: string } {
  const p = resolve(ref);
  if (existsSync(p)) {
    const dir = basename(p) === 'session.jsonl' ? dirname(p) : p;
    if (existsSync(join(dir, 'session.jsonl'))) return { runsDir: dirname(dir), id: basename(dir) };
  }
  const hit = listSessions(env).find((s) => s.id === ref);
  if (!hit) throw new Error(`no session ${ref}`);
  return { runsDir: hit.runsDir, id: hit.id };
}

/** Sends a run dir to the recycle bin (PowerShell on Windows, gio trash elsewhere); tests pass their own trash. */
export function removeSession(env: Env, id: string, trash: (path: string) => void = trashDir): void {
  const hit = listSessions(env).find((s) => s.id === id);
  if (!hit) throw new Error(`no session ${id}`);
  if (isSessionLocked(hit.dir)) throw new SessionBusyError(hit.dir, lockHolder(hit.dir));
  trash(hit.dir);
}

export function trashDir(path: string): void {
  const cmd =
    process.platform === 'win32'
      ? ['powershell', '-NoProfile', '-Command', `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${path.replaceAll("'", "''")}', 'OnlyErrorDialogs', 'SendToRecycleBin')`]
      : ['gio', 'trash', path];
  const r = Bun.spawnSync(cmd);
  if (r.exitCode !== 0) throw new Error(`could not move ${path} to the trash: ${r.stderr.toString().trim()}`);
}
