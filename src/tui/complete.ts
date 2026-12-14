import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** One completion choice: what the menu shows and what replaces the token. */
export interface Item {
  label: string;
  detail?: string;
  value: string;
}

/**
 * How well query matches text: higher is better, -1 is no match. Every query character must appear in order;
 * a prefix match, matches at word starts, and consecutive matches score higher.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  if (t.startsWith(q)) return 1000 - t.length;
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const at = t.indexOf(ch, ti);
    if (at < 0) return -1;
    score += at === prev + 1 ? 5 : 1;
    if (at === 0 || /[\/\\._\-\s]/.test(t[at - 1]!)) score += 3;
    prev = at;
    ti = at + 1;
  }
  return score - t.length / 100;
}

/** Items matching query, best first, at most limit. */
export function rank(items: Item[], query: string, limit = 8): Item[] {
  return items
    .map((it) => ({ it, s: fuzzyScore(query, it.label) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.it);
}

/** Slash commands matching the token ('/' + name prefix). */
export function slashItems(token: string, commands: Array<{ name: string; help: string }>): Item[] {
  if (!token.startsWith('/')) return [];
  const q = token.slice(1);
  const all = commands.map((c) => ({ label: `/${c.name}`, detail: c.help, value: `/${c.name} ` }));
  return q ? rank(all, q, 10).filter((i) => i.label.slice(1).startsWith(q[0]!)) : all;
}

const SKIPPED_DIRS = new Set(['.git', '.anu', 'node_modules', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache']);

/** A plain walk for directories git does not know (never initialised, or a plain folder): same shape, capped. */
export function walkFiles(root: string, cap = 10_000): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    if (out.length >= cap) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= cap) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) walk(join(dir, e.name), r);
      } else if (e.isFile()) out.push(r);
    }
  };
  walk(root, '');
  return out.sort();
}

function defaultListFiles(root: string): string[] {
  // -z: without it git quotes names with specials (quote marks, backslashes, newlines) and the quoted
  // form would be completed and opened as a literal path that does not exist.
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status === 0) return r.stdout.split('\0').filter(Boolean);
  return walkFiles(root);
}

/** How long a file listing is trusted before @ completion asks again. */
export const FILE_INDEX_TTL_MS = 15_000;

/**
 * The project's files (tracked and untracked, not ignored), forward slashes; a directory walk outside
 * git. Listing spawns git, so it is cached for FILE_INDEX_TTL_MS and refreshed on expiry or on demand.
 */
export class FileIndex {
  private cache: { at: number; files: string[] } | null = null;

  constructor(
    readonly root: string,
    private opts: { ttlMs?: number; now?: () => number; list?: (root: string) => string[] } = {},
  ) {}

  files(): string[] {
    const now = (this.opts.now ?? Date.now)();
    if (this.cache && now - this.cache.at < (this.opts.ttlMs ?? FILE_INDEX_TTL_MS)) return this.cache.files;
    const files = (this.opts.list ?? defaultListFiles)(this.root);
    this.cache = { at: now, files };
    return files;
  }

  refresh(): string[] {
    this.cache = null;
    return this.files();
  }

  /** Every directory holding a listed file, `src/` style, shallowest first. */
  dirs(): string[] {
    return dirsOf(this.files());
  }
}

/** Every ancestor directory of the given files, forward slashes, trailing slash, shallowest first. */
export function dirsOf(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(`${parts.slice(0, i).join('/')}/`);
  }
  return [...dirs].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

const sharedIndexes = new Map<string, FileIndex>();

/** The one cached index per root, shared by every completion surface so they cannot disagree. */
export function fileIndexFor(root: string): FileIndex {
  let ix = sharedIndexes.get(root);
  if (!ix) {
    ix = new FileIndex(root);
    sharedIndexes.set(root, ix);
  }
  return ix;
}

/** The project's files through the shared cached index. */
export function listFiles(root: string): string[] {
  return fileIndexFor(root).files();
}

/** `@path` completion: project files and their directories fuzzy-matched against what follows the '@'.
 * A directory's value has no trailing space, so completing it keeps typing inside it. */
export function fileItems(token: string, files: string[]): Item[] {
  if (!token.startsWith('@')) return [];
  return rank(
    [
      ...files.map((f) => ({ label: f, value: `@${f} ` })),
      ...dirsOf(files).map((d) => ({ label: d, value: `@${d}` })),
    ],
    token.slice(1),
  );
}

/** Tab completion of a path token against the file system, relative to root. Directories end with '/'. */
export function pathItems(token: string, root: string): Item[] {
  const norm = token.replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  const dirPart = slash >= 0 ? norm.slice(0, slash + 1) : '';
  const base = slash >= 0 ? norm.slice(slash + 1) : norm;
  const dir = join(root, dirPart || '.');
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(base) && (base.startsWith('.') || !n.startsWith('.')))
    .sort()
    .slice(0, 50)
    .map((n) => {
      let isDir = false;
      try {
        isDir = statSync(join(dir, n)).isDirectory();
      } catch {
        // unreadable: offer it as a file
      }
      const v = dirPart + n + (isDir ? '/' : '');
      return { label: v, value: isDir ? v : `${v} ` };
    });
}

/** The longest prefix all values share; Tab inserts it when there are several choices. */
export function commonPrefix(values: string[]): string {
  if (!values.length) return '';
  let p = values[0]!;
  for (const v of values.slice(1)) while (!v.startsWith(p)) p = p.slice(0, -1);
  return p;
}
