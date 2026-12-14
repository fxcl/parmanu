import { describe, expect, test } from 'bun:test';
import { HANG, HangGuard, hangNote } from '../../src/agent/hang';
import { policiesFromEnv } from '../../src/agent/loop';

describe('hang guard', () => {
  test('default timeout until a check has finished', () => {
    expect(new HangGuard().timeout(180_000)).toBe(180_000);
  });

  test('timeout scales to the longest finished run, with a floor and the default as ceiling', () => {
    const g = new HangGuard();
    g.onRun(5_000, false, 180_000);
    expect(g.timeout(180_000)).toBe(HANG.floorMs);
    g.onRun(20_000, false, 180_000);
    expect(g.timeout(180_000)).toBe(100_000);
    g.onRun(60_000, false, 180_000);
    expect(g.timeout(180_000)).toBe(180_000);
  });

  test('a timeout returns a note that says the code hangs, and counts hangs', () => {
    const g = new HangGuard();
    g.onRun(7_000, false, 180_000);
    const first = g.onRun(30_000, true, 30_000);
    expect(first).toContain('did not finish within 30 s');
    expect(first).toContain('finished in 7 s');
    expect(first).toContain('your code hangs');
    expect(first).not.toContain('hang number');
    expect(g.onRun(30_000, true, 30_000)).toContain('hang number 2');
    expect(g.longestMs).toBe(7_000);
  });

  test('a new check command starts over', () => {
    const g = new HangGuard();
    g.forCheck('a');
    g.onRun(5_000, false, 180_000);
    g.forCheck('a');
    expect(g.timeout(180_000)).toBe(HANG.floorMs);
    g.forCheck('b');
    expect(g.timeout(180_000)).toBe(180_000);
  });

  test('a finished run returns no note', () => {
    expect(new HangGuard().onRun(5_000, false, 180_000)).toBe('');
  });

  test('note without an earlier finished run', () => {
    expect(hangNote(180_000, 0, 1)).not.toContain('Earlier runs');
  });

  test('env: on only for ANU_HANG=1', () => {
    expect(policiesFromEnv({ ANU_HANG: '1' }).hang).toBe(true);
    expect(policiesFromEnv({}).hang).toBe(false);
  });
});
