/**
 * Hang guard (cboth r1, java/hangman): checks that finished in 6-7 s started hanging once the code compiled (an
 * RxJava stream that never completes), and each hung check sat the full 180 s timeout. About 850 s of a 960 s run
 * was spent waiting, and the timeout message told the model to make the check faster, which it cannot: the tests
 * are fixed, the code hangs. Once a check has finished, later checks get a timeout scaled to how long it took, and a
 * timeout says the code hangs and what usually causes it.
 */
export const HANG = {
  /** Never cut a check shorter than this. */
  floorMs: 30_000,
  /** A check may take this many times the longest finished run before it counts as hung. */
  factor: 5,
};

export class HangGuard {
  /** Longest check run that finished, or 0 before any. */
  longestMs = 0;
  hangs = 0;
  private cmd: string | null = null;

  /** A different check command has its own run time: start over. */
  forCheck(cmd: string): void {
    if (cmd === this.cmd) return;
    this.cmd = cmd;
    this.longestMs = 0;
    this.hangs = 0;
  }

  /** Timeout for the next check: the default until a run has finished, then scaled to it. */
  timeout(defaultMs: number): number {
    if (!this.longestMs) return defaultMs;
    return Math.min(defaultMs, Math.max(HANG.floorMs, HANG.factor * this.longestMs));
  }

  /** Records a run; returns the note to append when it timed out, else ''. */
  onRun(ms: number, timedOut: boolean, limitMs: number): string {
    if (!timedOut) {
      this.longestMs = Math.max(this.longestMs, ms);
      return '';
    }
    this.hangs++;
    return hangNote(limitMs, this.longestMs, this.hangs);
  }
}

export function hangNote(limitMs: number, longestMs: number, hangs: number): string {
  const before = longestMs ? ` Earlier runs of the same check finished in ${Math.max(1, Math.round(longestMs / 1000))} s,` : '';
  const again = hangs > 1 ? ` This is hang number ${hangs}.` : '';
  return `\n\nThe tests started but did not finish within ${Math.round(limitMs / 1000)} s.${before} so the check is not the problem: your code hangs.${again} The usual causes: a loop whose exit condition is never reached; a wait, lock, latch or blocking call that is never released; a stream, observable, channel or future that is never completed or closed, so a test waiting for it to end waits forever; recursion that never reaches its base case. Look at what your last change can block on or repeat forever, and fix that. Do not run the tests yourself with a longer timeout: they will hang there too.`;
}

