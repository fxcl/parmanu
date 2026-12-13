import { readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { type SessionEntry, listSessions, trashDir } from './index';
import { isSessionLocked } from './lock';

type Env = Record<string, string | undefined>;

export interface GcCandidate {
  id: string;
  dir: string;
  updated: number;
  bytes: number;
}

const DAY_MS = 86_400_000;
/** A session touched within the last hour may still be open somewhere; gc never takes it. */
const ACTIVE_MS = 3_600_000;

function dirBytes(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      try {
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) total += statSync(p).size;
      } catch {
        // A file removed underfoot is not a reason to fail the sweep.
      }
    }
  };
  try {
    walk(dir);
  } catch {
    return total;
  }
  return total;
}

/** Sessions untouched for at least `days` days, never one still active (or the caller's own, when named). */
export function gcCandidates(env: Env, opts: { days?: number; now?: number; currentId?: string } = {}): GcCandidate[] {
  const now = opts.now ?? Date.now();
  const cutoff = now - (opts.days ?? 30) * DAY_MS;
  const inside = (e: SessionEntry) => resolve(e.dir).startsWith(resolve(e.runsDir) + sep);
  return listSessions(env)
    .filter((e) => e.updated <= cutoff && now - e.updated >= ACTIVE_MS && e.id !== opts.currentId && inside(e) && !isSessionLocked(e.dir))
    .map((e) => ({ id: e.id, dir: e.dir, updated: e.updated, bytes: dirBytes(e.dir) }));
}

export interface GcResult {
  candidates: GcCandidate[];
  /** Session ids moved to the recycle bin; empty on a dry run. */
  removed: string[];
  /** Sessions the recycle bin refused, with the reason; the rest of the sweep still happened. */
  failed: Array<{ id: string; error: string }>;
  dryRun: boolean;
}

/**
 * Recycles the candidates through the same trash path as deleting one session, so nothing gc removes is
 * unrecoverable. A dry run (the default) only reports them.
 */
export function runGc(
  env: Env,
  opts: { days?: number; now?: number; currentId?: string; dryRun?: boolean; trash?: (path: string) => void } = {},
): GcResult {
  const candidates = gcCandidates(env, opts);
  const dryRun = opts.dryRun ?? true;
  const removed: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  if (!dryRun) {
    const trash = opts.trash ?? trashDir;
    for (const c of candidates) {
      if (isSessionLocked(c.dir)) continue; // opened since the sweep began: not gc's to take
      // One refused session (a locked file, no trash binary) must not abandon the rest of the sweep
      // or hide the ones already recycled behind a single thrown error.
      try {
        trash(c.dir);
        removed.push(c.id);
      } catch (e) {
        failed.push({ id: c.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { candidates, removed, failed, dryRun };
}

/** A byte count a person can skim: `312 B`, `4.1 MB`. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
