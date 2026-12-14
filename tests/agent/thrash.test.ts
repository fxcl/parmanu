import { describe, expect, test } from 'bun:test';
import { closeness, compileErrors, describeRun, Thrash, THRASH } from '../../src/agent/thrash';

const cp = (tag: string) => ({ files: { 'a.java': tag }, diff: tag });

describe('ranking failed builds', () => {
  test('compile errors are counted per toolchain', () => {
    expect(compileErrors('Hangman.java:26: error: cannot find symbol\n...\n3 errors\n\nFAILURE: Build failed')).toBe(3);
    expect(compileErrors('error[E0425]: cannot find value\nerror: could not compile `x` (lib) due to 2 previous errors')).toBe(2);
    expect(compileErrors('error: could not compile `x` due to previous error')).toBe(1);
    expect(compileErrors('./bowling.go:12:3: undefined: frame\n./bowling.go:20:1: missing return\nFAIL\tbowling [build failed]')).toBe(2);
    expect(compileErrors('a.cpp:3:5: error: expected ;\na.cpp:9:1: error: no member')).toBe(2);
    expect(compileErrors('  File "x.py", line 3\n    def f(\nSyntaxError: invalid syntax')).toBe(1);
    expect(compileErrors('2 tests completed, 1 failed')).toBeNull();
  });

  test('any test count beats any compile failure; fewer errors is closer', () => {
    const tests = closeness(1, '2 tests completed, 2 failed');
    const one = closeness(1, 'x.java:1: error: y\n1 error');
    const three = closeness(1, '3 errors');
    expect(tests).toBeGreaterThan(one);
    expect(one).toBeGreaterThan(three);
    expect(three).toBeGreaterThan(closeness(1, 'something broke'));
    expect(describeRun('3 errors')).toBe('3 compile errors');
    expect(describeRun('4 tests completed, 1 failed')).toBe('3/4 tests pass');
  });
});

describe('the thrash guard', () => {
  test('a disabled guard tracks closeness for the looper but never fires or blocks a write', () => {
    const t = new Thrash(false);
    for (let i = 0; i < THRASH.rewrites + 2; i++) t.onRewrite('a.java');
    expect(t.onFail(1, 1, '3 errors', () => cp('x'))).toBe(false);
    for (let i = 0; i < THRASH.checks + 2; i++) t.onFail(2 + i, 1, '3 errors', () => cp('x'));
    expect(t.best).toBeNull();
    expect(t.due(99)).toBe(false);
    expect(t.refuseWrite('a.java', 99)).toBeNull();
    expect(t.last).toBeGreaterThan(0);
    expect(t.last).toBeLessThan(1);
  });

  test('fires after rewrites stop getting closer, blocks writes for a while, and a closer result restarts the count', () => {
    const t = new Thrash();
    t.onFail(2, 1, '1 error', () => cp('best'));
    for (let turn = 3; turn < 3 + THRASH.checks; turn++) {
      t.onRewrite('a.java');
      expect(t.onFail(turn, 1, '4 errors', () => cp('worse'))).toBe(false);
    }
    expect(t.due(8)).toBe(true);
    const f = t.fire(8);
    expect(f).toMatchObject({ files: ['a.java'], rewrites: THRASH.checks, checks: THRASH.checks });
    expect(f.best.cp.files['a.java']).toBe('best');
    expect(t.refuseWrite('a.java', 9)).toContain('paused');
    expect(t.refuseWrite('b.java', 9)).toBeNull();
    expect(t.refuseWrite('a.java', 8 + THRASH.blockTurns + 1)).toBeNull();
    expect(t.due(9)).toBe(false);

    // A closer version becomes the new best; rewrites before it no longer count.
    t.onRewrite('a.java');
    t.onRewrite('a.java');
    expect(t.onFail(20, 1, '2 tests completed, 1 failed', () => cp('closer'))).toBe(true);
    expect(t.best?.cp.files['a.java']).toBe('closer');
    expect(t.due(40)).toBe(false);
  });

  test('small edits that keep failing do not trip it: only whole-file rewrites do', () => {
    const t = new Thrash();
    t.onFail(1, 1, '1 error', () => cp('best'));
    for (let turn = 2; turn < 20; turn++) t.onFail(turn, 1, '2 errors', () => cp('x'));
    expect(t.due(20)).toBe(false);
  });

  test('a passing check clears everything', () => {
    const t = new Thrash();
    t.onFail(1, 1, '1 error', () => cp('best'));
    for (let i = 0; i < 6; i++) {
      t.onRewrite('a.java');
      t.onFail(2 + i, 1, '3 errors', () => cp('x'));
    }
    t.fire(9);
    t.onPass();
    expect(t.best).toBeNull();
    expect(t.refuseWrite('a.java', 10)).toBeNull();
  });
});
