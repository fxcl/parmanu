import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localPath } from './callsite';

/**
 * Failure reasons (9B pass matrix, 2026-11-26): the check note keeps the last 2500 characters of the test output.
 * For `go test`, jest and pytest, that tail is the list of failing test NAMES; the reason (expected vs got, the thrown
 * error, the assertion line) comes earlier and is cut. go/forth's reason lines ("expected [1 1 1], got an error:
 * \"undefined operation\"") sat 5,000 characters above the tail. This pulls, per failing test, the reason lines and
 * the test line that failed, and puts them after the tail, where nothing cuts them.
 */
export const WHY = {
  /** Failing tests shown. */
  tests: 3,
  /** Reason lines per test. */
  lines: 8,
  /** Characters per reason line. */
  width: 300,
  /** Lines of test source shown above the failing line. */
  above: 3,
};

export interface Failure {
  test: string;
  reason: string[];
  /** A path from the output and a line, in a test file. */
  at?: { file: string; line: number };
}

const clip = (l: string) => (l.length > WHY.width ? `${l.slice(0, WHY.width)}...` : l);
const keep = (ls: string[]) => ls.map((l) => clip(l.trimEnd())).filter((l) => l.trim()).slice(0, WHY.lines);

/** `go test -v`: `    forth_test.go:19: <message>` under `=== RUN   TestX/sub`. */
function goFailures(lines: string[]): Failure[] {
  const out: Failure[] = [];
  let test = '';
  for (let i = 0; i < lines.length; i++) {
    const run = lines[i].match(/^=== RUN\s+(\S+)/);
    if (run) test = run[1];
    const m = lines[i].match(/^\s+(\S+_test\.go):(\d+): (.*)$/);
    if (!m) continue;
    const reason = [m[3]];
    for (let j = i + 1; j < lines.length && /^\s{8,}\S/.test(lines[j]) && !/^\s+\S+_test\.go:\d+:/.test(lines[j]); j++) reason.push(lines[j].trim());
    out.push({ test, reason: keep(reason), at: { file: m[1], line: Number(m[2]) } });
  }
  return out;
}

/**
 * A Go panic or fatal error kills the whole test binary; the goroutine dump after it fills the tail (cboth r2 go/forth:
 * 30 KB, the model never saw "fatal error: stack overflow" nor which test ran). The message, the test that was
 * running, and the first frames in the project's own code, with a note when they repeat (endless recursion).
 */
function goCrash(lines: string[]): Failure[] {
  const i = lines.findIndex((l) => /^(panic: |fatal error: )/.test(l));
  if (i < 0) return [];
  let test = '';
  for (let k = i - 1; k >= 0; k--) {
    const run = lines[k].match(/^=== RUN\s+(\S+)/);
    if (run) { test = run[1]; break; }
  }
  const reason = lines.slice(Math.max(0, i - 3), i).filter((l) => /^runtime: goroutine stack exceeds/.test(l));
  for (let k = i; k < lines.length && lines[k].trim() && !/^goroutine \d+/.test(lines[k]); k++) reason.push(lines[k]);
  const frames: string[] = [];
  let at: Failure['at'];
  let repeats = false;
  const start = lines.findIndex((l, k) => k > i && /^goroutine \d+ .*\[running\]/.test(l));
  for (let k = start + 1; start >= 0 && k + 1 < lines.length && lines[k].trim(); k++) {
    const loc = lines[k + 1].match(/^\s+(\S+\.go):(\d+)/);
    if (!loc || /\/usr\/local\/go\/|\/go\/pkg\/mod\//.test(loc[1]) || /^(runtime|testing)\./.test(lines[k])) continue;
    const frame = `at ${lines[k].replace(/\(0x[^)]*\)|\([^)]*0x[^)]*\)/g, '(...)')}  ${loc[1].split('/').pop()}:${loc[2]}`;
    at ??= { file: loc[1], line: Number(loc[2]) };
    // The innermost frame is wherever the stack ran out; on a repeat, point at the call that recurs instead.
    if (frames.includes(frame)) { repeats = true; at = { file: loc[1], line: Number(loc[2]) }; break; }
    frames.push(frame);
  }
  if (repeats) frames.push('(these frames repeat: the calls never stop)');
  return [{ test: test ? `${test} (crashed the test run)` : 'test run crashed', reason: keep([...reason, ...frames]), at }];
}

/** pytest: blocks under `____ name ____`, reason from `E ` lines, location from the first `x_test.py:N:` line. */
function pyFailures(lines: string[]): Failure[] {
  const out: Failure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^_{3,} (.+?) _{3,}$/);
    if (!h) continue;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length && !/^_{3,} .+ _{3,}$/.test(lines[j]) && !/^={3,}/.test(lines[j]); j++) block.push(lines[j]);
    const reason = block.filter((l) => /^E\s/.test(l)).map((l) => l.replace(/^E\s+/, ''));
    const loc = block.map((l) => l.match(/^(\S*test\S*\.py):(\d+):/)).find(Boolean);
    const src = block.filter((l) => /^>\s/.test(l)).map((l) => l.replace(/^>\s+/, ''));
    out.push({ test: h[1], reason: keep([...src.slice(-1), ...reason]), at: loc ? { file: loc[1], line: Number(loc[2]) } : undefined });
  }
  return out;
}

/** jest: blocks under `  ● name`; the message, Expected/Received and code frames, without node_modules frames. */
function jestFailures(lines: string[]): Failure[] {
  const out: Failure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^\s*● (.+)$/);
    if (!h) continue;
    const block: string[] = [];
    let at: Failure['at'];
    for (let j = i + 1; j < lines.length && !/^\s*● /.test(lines[j]) && !/^(PASS|FAIL) /.test(lines[j]) && !/^Test Suites:/.test(lines[j]); j++) {
      const l = lines[j];
      const frame = l.match(/^\s+at .*?\(?([^\s()]+\.(?:spec|test)\.[jt]s):(\d+):\d+\)?$/);
      if (frame && !at) at = { file: frame[1], line: Number(frame[2]) };
      if (/^\s+at /.test(l) || /node_modules|jestjs\.io|Jest (encountered|failed)|Out of the box|^\s+•|By default|Here's what|config options|custom transformations/.test(l)) continue;
      block.push(l);
    }
    out.push({ test: h[1], reason: keep(block), at });
  }
  return out;
}

/** Gradle/JUnit: `Class > test() FAILED`, then the indented exception and its first test-class frame. */
function javaFailures(lines: string[]): Failure[] {
  const out: Failure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^(\S+ > .+) FAILED$/);
    if (!h) continue;
    const reason: string[] = [];
    let at: Failure['at'];
    for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) {
      const frame = lines[j].match(/^\s+at .*\((\w*Test\w*\.java):(\d+)\)$/);
      if (frame && !at) at = { file: frame[1], line: Number(frame[2]) };
      if (!/^\s+at /.test(lines[j])) reason.push(lines[j].trim());
    }
    out.push({ test: h[1], reason: keep(reason), at });
  }
  return out;
}

/** Catch2: `file.cpp:N: FAILED:` and the lines up to the next blank-line gap. */
function catchFailures(lines: string[]): Failure[] {
  const out: Failure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^(\S+\.(?:cpp|cc|cxx)):(\d+): FAILED:$/);
    if (!h) continue;
    const reason: string[] = [];
    for (let j = i + 1; j < lines.length && !/^[-=.]{10,}/.test(lines[j]) && !(lines[j].trim() === '' && (lines[j + 1] ?? '').trim() === ''); j++) reason.push(lines[j]);
    let test = '';
    for (let k = i - 1; k >= 0 && k > i - 15; k--) if (/^-{10,}/.test(lines[k]) && lines[k - 1]?.trim() && !/^[-.]{10,}/.test(lines[k - 1])) { test = lines[k - 1].trim(); break; }
    out.push({ test, reason: keep(reason), at: { file: h[1], line: Number(h[2]) } });
  }
  return out;
}

/** cargo test: `---- name stdout ----` and the panic message with left/right. */
function rustFailures(lines: string[]): Failure[] {
  const out: Failure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^---- (\S+) stdout ----$/);
    if (!h) continue;
    const reason: string[] = [];
    let at: Failure['at'];
    for (let j = i + 1; j < lines.length && !/^---- /.test(lines[j]) && !/^(failures|note: run with)/.test(lines[j]); j++) {
      const p = lines[j].match(/panicked at (\S+\.rs):(\d+):\d+/);
      if (p && !at && /tests?[\/\\]|_test\.rs/.test(p[1])) at = { file: p[1], line: Number(p[2]) };
      reason.push(lines[j]);
    }
    out.push({ test: h[1], reason: keep(reason), at });
  }
  return out;
}

/**
 * A cargo test binary killed by a signal (SIGSEGV, SIGABRT in unsafe code) never prints its `---- name stdout ----`
 * blocks: cwhy r1 rust/doubly-linked-list showed nothing for 69 checks. The signal, any panic line that reached
 * stderr, the tests that had already failed, and how many tests reported at all.
 */
function rustCrash(lines: string[]): Failure[] {
  const sig = lines.map((l) => l.match(/process didn't exit successfully: .*\((signal: \d+, [^)]*)\)\s*$/)).find(Boolean);
  if (!sig) return [];
  const reason: string[] = [];
  let at: Failure['at'];
  const p = lines.findIndex((l) => /^thread '.*' (\(\d+\) )?panicked at \S+\.rs:\d+:\d+:$/.test(l));
  if (p >= 0) {
    const loc = lines[p].match(/panicked at (\S+\.rs):(\d+):\d+:$/)!;
    at = { file: loc[1], line: Number(loc[2]) };
    reason.push(lines[p]);
    if (lines[p + 1]?.trim()) reason.push(lines[p + 1]);
  }
  const failed = lines.map((l) => l.match(/^test (.+) \.\.\. FAILED$/)?.[1]).filter((x): x is string => !!x);
  if (failed.length) reason.push(`Tests that had failed before the crash (their messages were lost with it): ${failed.join(', ')}`);
  const reported = lines.filter((l) => /^test .+ \.\.\. (ok|FAILED|ignored)$/.test(l)).length;
  const runs = lines.map((l) => l.match(/^running (\d+) tests?$/)).filter(Boolean);
  const planned = runs.length ? Number(runs[runs.length - 1]![1]) : 0;
  if (planned > reported) reason.push(`${reported} of ${planned} tests reported before the crash; the rest never ran or never finished.`);
  return [{ test: `the test binary crashed (${sig[1]})`, reason: reason.map(clip), at }];
}

const PARSERS = [(ls: string[]) => [...goCrash(ls), ...goFailures(ls)], pyFailures, jestFailures, javaFailures, catchFailures, (ls: string[]) => [...rustCrash(ls), ...rustFailures(ls)]];

/** Failing tests with their reasons, from whichever runner's format the output is in. */
export function failures(output: string): Failure[] {
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  for (const p of PARSERS) {
    const f = p(lines).filter((x) => x.reason.length);
    if (f.length) return f;
  }
  return [];
}

function testSource(root: string, at: Failure['at']): string {
  if (!at) return '';
  const rel = localPath(root, at.file);
  if (!rel || !existsSync(join(root, rel))) return '';
  const lines = readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n').split('\n');
  if (at.line < 1 || at.line > lines.length) return '';
  const from = Math.max(1, at.line - WHY.above);
  const body: string[] = [];
  for (let i = from; i <= at.line; i++) body.push(`${i === at.line ? '>' : ' '}${String(i).padStart(5)}  ${clip(lines[i - 1])}`);
  return `  ${rel}:${at.line}\n${body.map((l) => `  ${l}`).join('\n')}`;
}

/** The note after the output tail: the first failing tests, why each failed, and the test line, or '' if none parse. */
export function whyNote(root: string, output: string): string {
  const all = failures(output);
  if (!all.length) return '';
  const shown = all.slice(0, WHY.tests).map((f) => {
    const src = testSource(root, f.at);
    return `- ${f.test || 'test'}\n${f.reason.map((l) => `    ${l}`).join('\n')}${src ? `\n${src}` : ''}`;
  });
  const more = all.length > WHY.tests ? `\n(${all.length - WHY.tests} more failing tests not shown.)` : '';
  return `\n\nWhy the first failing tests fail (taken from the full output, which is longer than the part shown above):\n${shown.join('\n')}${more}`;
}

