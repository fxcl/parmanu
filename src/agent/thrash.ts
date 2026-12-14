import { type Checkpoint } from './checkpoint';
import { countLine, testCount, testScore } from './testcount';

/**
 * Rewrite thrash. A model that cannot make its design work starts over instead of fixing it: java/hangman (27B Q6,
 * libidx-rerun r1) wrote Hangman.java whole 18 times in 42 turns, each a different reactive design, every one a
 * compile failure, and ran out of time. The stall guards never fired, because a compile failure has no test count, so
 * the progress score stayed at 0 the whole run. This guard ranks failing builds too (fewer compile errors is closer),
 * keeps the closest version, and when rewrites stop getting closer it puts that version back and makes the model edit
 * it: small edits converge where fresh starts do not.
 */

/** Whole-file rewrites of existing files since the best version, and checks since it, before the guard steps in. */
export const THRASH = { rewrites: 4, checks: 5, blockTurns: 8, refireTurns: 8 } as const;

/** How many compile errors a failed build reports, or null when the output shows none. */
export function compileErrors(output: string): number | null {
  // javac: "3 errors" / "1 error" on a line of its own.
  const javac = output.match(/^(\d+) errors?\s*$/m);
  if (javac) return Number(javac[1]);
  // rustc: "could not compile `x` (lib) due to 4 previous errors" / "due to 1 previous error" / "due to previous error".
  const rust = output.match(/due to (\d+ )?previous errors?/);
  if (rust) return rust[1] ? Number(rust[1]) : 1;
  let n = 0;
  for (const line of output.split('\n')) {
    // gcc/clang/tsc/rustc lines ("x.cpp:3:5: error: ...", "error[E0425]: ..."), go ("./x.go:3:5: undefined: y"),
    // python ("SyntaxError: ...").
    if (/\berror(\[\w+\])?:/i.test(line) || /^\S+\.go:\d+:\d+: /.test(line) || /^\s*\w*(Syntax|Indentation)Error\b/.test(line)) n++;
  }
  return n || null;
}

/**
 * Closeness of a failed check: any test count beats any compile failure (testScore >= 1), and among compile failures
 * fewer errors is closer. 0 when the output shows neither.
 */
export function closeness(code: number, output: string): number {
  const s = testScore(code, output);
  if (s > 0) return s;
  const errs = compileErrors(output);
  return errs ? 0.5 / (1 + errs) : 0;
}

/** What a check result was, in words, for the note. */
export function describeRun(output: string): string {
  const line = countLine(testCount(output));
  if (line) return line;
  const errs = compileErrors(output);
  return errs ? `${errs} compile error${errs === 1 ? '' : 's'}` : 'the check failed';
}

export interface Best {
  cp: Checkpoint;
  score: number;
  turn: number;
  output: string;
}

export class Thrash {
  /** ANU_THRASH=0 (see policiesFromEnv): a disabled guard records nothing and never blocks a write, so a run
   * can be A/B-compared or triaged with the guard fully out of the way. Resets must carry this flag over. */
  readonly enabled: boolean;
  constructor(enabled = true) {
    this.enabled = enabled;
  }
  best: Best | null = null;
  /** Closeness of the latest check run (Infinity once one passed): the looper compares it with the best. */
  last = -1;
  /** Whole-file rewrites of existing files since the best version, per path. */
  private rewrites = new Map<string, number>();
  private checks = 0;
  private fired = -Infinity;
  /** Paths whose whole-file writes are refused, and the turn the refusal ends. */
  private blocked = new Map<string, number>();

  /** A write that replaced a file that already existed. */
  onRewrite(path: string): void {
    if (!this.enabled) return;
    this.rewrites.set(path, (this.rewrites.get(path) ?? 0) + 1);
  }

  /** A failed check run. A closer result becomes the best version (snapshotted now) and restarts the counts. */
  onFail(turn: number, code: number, output: string, snapshot: () => Checkpoint): boolean {
    const score = closeness(code, output);
    this.last = score;
    // Disabled: closeness is still tracked for the looper's comparisons, but no best version is kept,
    // so due() can never fire and no write is ever blocked.
    if (!this.enabled) return false;
    if (!this.best || score > this.best.score) {
      this.best = { cp: snapshot(), score, turn, output };
      this.rewrites.clear();
      this.checks = 0;
      return true;
    }
    this.checks++;
    return false;
  }

  /** A passing check: the green checkpoint takes over, and nothing is blocked. */
  onPass(): void {
    this.last = Infinity;
    this.best = null;
    this.rewrites.clear();
    this.checks = 0;
    this.blocked.clear();
  }

  private total = () => [...this.rewrites.values()].reduce((s, n) => s + n, 0);

  /** True when rewrites since the best version have stopped getting closer, and the guard has not just fired. */
  due(turn: number): boolean {
    return this.best !== null && this.total() >= THRASH.rewrites && this.checks >= THRASH.checks && turn - this.fired >= THRASH.refireTurns;
  }

  /** Fires the guard: blocks whole-file writes of the rewritten files and returns them with the counts. */
  fire(turn: number): { files: string[]; rewrites: number; checks: number; best: Best } {
    const files = [...this.rewrites.keys()].sort();
    const out = { files, rewrites: this.total(), checks: this.checks, best: this.best! };
    for (const f of files) this.blocked.set(f, turn + THRASH.blockTurns);
    this.fired = turn;
    this.rewrites.clear();
    this.checks = 0;
    return out;
  }

  /** The refusal for a whole-file write of a blocked path, or null when the write may go ahead. */
  refuseWrite(path: string, turn: number): string | null {
    const until = this.blocked.get(path);
    if (until === undefined) return null;
    if (turn > until) {
      this.blocked.delete(path);
      return null;
    }
    return `(The harness did not write ${path}: whole-file rewrites of it are paused until turn ${until + 1}, because starting over has stopped getting closer. Change it with edit: read the part you need, then replace only that.)`;
  }
}

/** refused: why the near-miss could not be put back, so the model knows the repository does not hold it. */
export const THRASH_NOTE = (t: { files: string[]; rewrites: number; checks: number; best: Best }, restored: boolean, tail: string, refused?: string | null) =>
  `Note from the harness: since turn ${t.best.turn} you have rewritten ${t.files.join(', ')} ${t.rewrites} times and run the check ${t.checks} times, and no version got closer than the one you had at turn ${t.best.turn} (${describeRun(t.best.output)}). Starting over again will not converge.` +
  (restored
    ? ` That version is back in the repository.`
    : refused
      ? ` It could not be put back (${refused}): the repository holds your latest version, not that one. Read the file before you edit it.`
      : ` The repository already holds that version.`) +
  ` For the next ${THRASH.blockTurns} turns whole-file writes of ${t.files.join(', ')} are refused: keep that design and fix it with small edits. Read the file first, then fix the first error below.\n${tail}`;
