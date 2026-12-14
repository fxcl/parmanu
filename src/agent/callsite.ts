import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { firstErrors } from './shape';

/**
 * Call-site hint (research/v2/hard-five-diagnosis.md): on cpp/binary-search-tree the 9B tried ~30 versions of an
 * accessor returning unique_ptr by value, each failing with the same "use of deleted function", while the test that
 * fixes the signature (`const tree_ptr<T>&`) sat in the compiler's "required from here" line. When the same compile
 * error comes back, show the test lines the compiler points at: the tests dictate the signature.
 */
export const CALLSITE = {
  /** Same first error this many times in the run before the hint; each error gets it once (cboth r2: 25 hints, ignored). */
  repeats: 3,
  /** Hints per run at most. */
  max: 3,
  /** Test locations shown. */
  sites: 4,
  /** Lines of context above and below each location. */
  context: 2,
};

const SRC_REF = /([\w.\/\\:-]*?[\w-]+\.(?:c|cc|cpp|cxx|h|hh|hpp|go|java|kt|rs|py|js|mjs|ts|cs|swift|scala|ex|exs)):(\d+)/g;
/** Output lines that only say how a file was reached, not where a call is (cboth r2 showed `#include` lines). */
const INCLUDE_CHAIN = /included from|^\s*from\s/i;
/** Source lines that call nothing: include, import, package and using lines. */
const NO_CALL = /^\s*(#\s*include|import\b|package\b|using\b|$)/;
const IS_TEST = /(^|[\/\\_.-])(tests?|spec)([\/\\_.-]|$)|Tests?\.\w+$|_test\.\w+$|\.test\.\w+$|\.spec\.\w+$/i;

const fileLines = (root: string, file: string) => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n').split('\n');

/**
 * A key for "the same error": the first compiler error with paths, numbers and quoted names removed, so variants of
 * one mistake (each quoting different types) count as one.
 */
export function errorKey(output: string): string | null {
  const first = firstErrors(output, 1)[0];
  if (!first) return null;
  return first
    .replace(SRC_REF, '<file>')
    .replace(/'[^']*'|‘[^’]*’|"[^"]*"|`[^`]*`/g, '_')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Maps a path from the output (maybe from inside a container) to one under root, by dropping leading parts. */
export function localPath(root: string, p: string): string | null {
  const parts = p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '').split('/').filter((x) => x && x !== '.');
  for (let i = 0; i < parts.length; i++) {
    const rel = parts.slice(i).join('/');
    const f = join(root, rel);
    if (existsSync(f) && statSync(f).isFile()) return rel;
  }
  return null;
}

export interface Site {
  file: string;
  line: number;
}

/**
 * Test-file locations named in the output, first seen first, unique, at most CALLSITE.sites. Include chains and
 * lines that call nothing (an `#include`, an import) are skipped: they say how a file was reached, not a signature.
 */
export function testSites(root: string, output: string): Site[] {
  const out: Site[] = [];
  const seen = new Set<string>();
  for (const row of output.split('\n')) {
    if (INCLUDE_CHAIN.test(row)) continue;
    for (const m of row.matchAll(SRC_REF)) {
      if (!IS_TEST.test(m[1])) continue;
      const file = localPath(root, m[1]);
      if (!file || !IS_TEST.test(file)) continue;
      const key = `${file}:${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = fileLines(root, file)[Number(m[2]) - 1];
      if (text === undefined || NO_CALL.test(text)) continue;
      out.push({ file, line: Number(m[2]) });
      if (out.length >= CALLSITE.sites) return out;
    }
  }
  return out;
}

export function siteSnippet(root: string, s: Site, context = CALLSITE.context): string {
  const lines = fileLines(root, s.file);
  const from = Math.max(1, s.line - context);
  const to = Math.min(lines.length, s.line + context);
  const body = [];
  for (let i = from; i <= to; i++) body.push(`${i === s.line ? '>' : ' '}${String(i).padStart(5)}  ${lines[i - 1]}`);
  return `${s.file}:${s.line}\n${body.join('\n')}`;
}

export function callSiteNote(root: string, error: string, sites: Site[], repeats: number): string {
  const snippets = sites.map((s) => siteSnippet(root, s)).join('\n\n');
  return `\n\nThe same compile error has now come back ${repeats} times:\n  ${error}\nThe compiler points at these lines in the tests. The tests are fixed; they dictate the exact signatures, parameter and return types (value, reference, const, pointer) and ownership your code must provide. Make your declarations match these calls exactly instead of trying another variant of the same signature:\n\`\`\`\n${snippets}\n\`\`\``;
}

/** Counts each compile error (by errorKey) over the run and says when to show the hint: once per error, CALLSITE.max per run. */
export class CallSiteTracker {
  private seen = new Map<string, number>();
  repeats = 0;
  fired = 0;
  /** Returns the note to append to this check's output, or ''. */
  onCheck(root: string, code: number, output: string, ranTests: boolean): string {
    const key = code !== 0 && !ranTests ? errorKey(output) : null;
    if (!key) return '';
    this.repeats = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, this.repeats);
    if (this.repeats !== CALLSITE.repeats || this.fired >= CALLSITE.max) return '';
    const sites = testSites(root, output);
    if (!sites.length) return '';
    this.fired++;
    return callSiteNote(root, firstErrors(output, 1)[0], sites, this.repeats);
  }
}

