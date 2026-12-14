import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { IGNORED } from '../tools/walk';

/**
 * Runs git with byte-exact settings: no CRLF conversion (so snapshots and reverts restore files exactly,
 * and Windows "LF will be replaced by CRLF" warnings never appear) and stderr kept out of `out`. The repo's
 * own core.fsmonitor is disabled too: automatic calls run before any trust decision, so a configured hook
 * command must never execute just because the directory was opened.
 */
export function git(root: string, args: string[]): { code: number; out: string; err: string } {
  const p = Bun.spawnSync(['git', '-c', 'core.quotepath=off', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
}

export function isRepo(root: string): boolean {
  return git(root, ['rev-parse', '--is-inside-work-tree']).out.trim() === 'true';
}

export function ensureExcluded(root: string, pattern = '.anu/'): void {
  const r = git(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (r.code !== 0) return;
  const p = resolve(root, r.out.trim());
  const cur = existsSync(p) ? readFileSync(p, 'utf8') : '';
  if (!cur.split(/\r?\n/).includes(pattern)) appendFileSync(p, `${cur && !cur.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

/** Returns the ref every later diff is measured against. */
export function snapshotBaseline(root: string): string {
  ensureExcluded(root);
  const stash = git(root, ['stash', 'create']).out.trim();
  if (/^[0-9a-f]{40}$/.test(stash)) return stash;
  const head = git(root, ['rev-parse', 'HEAD']);
  if (head.code !== 0) throw new Error('the repository has no commits; commit once before running parmanu');
  return head.out.trim();
}

const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

export function changedFiles(root: string, base: string): string[] {
  // --no-renames: a collapsed rename would name only the new path, so the old path would be in no
  // checkpoint and an undo could never bring it back. Delete+add keeps both sides of a rename visible.
  const tracked = lines(git(root, ['diff', '--name-only', '--no-renames', base]).out);
  const untracked = lines(git(root, ['ls-files', '--others', '--exclude-standard']).out);
  return [...new Set([...tracked, ...untracked].map((f) => f.replaceAll('\\', '/')))].filter((f) => !IGNORED.test(f)).sort();
}

export function fileAtRef(root: string, ref: string, path: string): string | null {
  const r = git(root, ['show', `${ref}:${path}`]);
  return r.code === 0 ? r.out : null;
}

export function linesChanged(root: string, base: string): number {
  let n = 0;
  for (const l of lines(git(root, ['diff', '--numstat', base]).out)) {
    const [a, d] = l.split(/\s+/);
    n += (Number(a) || 0) + (Number(d) || 0);
  }
  for (const f of lines(git(root, ['ls-files', '--others', '--exclude-standard']).out)) {
    if (IGNORED.test(f)) continue;
    try {
      n += readFileSync(join(root, f), 'utf8').split('\n').filter((x, i, arr) => x !== '' || i < arr.length - 1).length;
    } catch {
      /* unreadable files count as 0 */
    }
  }
  return n;
}

export function fileHashes(root: string, paths: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of paths) {
    const abs = join(root, p);
    m.set(p, existsSync(abs) ? String(Bun.hash(readFileSync(abs))) : 'missing');
  }
  return m;
}

/**
 * Whether a path sits in a nested repository: itself or any ancestor below the root carries its own .git
 * (a directory for a clone, a file for a submodule). The outer repo captured only a gitlink for such a
 * tree, so deleting inside it would lose history nothing here can restore.
 */
export function inNestedRepo(root: string, p: string): boolean {
  const parts = p.replaceAll('\\', '/').split('/').filter((x) => x && x !== '.');
  for (let i = 1; i <= parts.length; i++) {
    if (existsSync(join(root, ...parts.slice(0, i), '.git'))) return true;
  }
  return false;
}

export function revertFiles(root: string, base: string, paths: string[]): void {
  for (const p of paths) {
    if (fileAtRef(root, base, p) !== null) git(root, ['checkout', base, '--', p]);
    else if (!inNestedRepo(root, p)) rmSync(join(root, p), { force: true });
    // A file the base never had, inside a nested repository, is left alone: it is not the outer repo's to delete.
  }
}
