import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WHY, failures, whyNote } from '../../src/agent/why';
import { policiesFromEnv } from '../../src/agent/loop';

// Trimmed from real failing runs in the polyglot image.
const GO = [
  '=== RUN   TestForth',
  '=== RUN   TestForth/numbers_just_get_pushed_onto_the_stack',
  '=== RUN   TestForth/can_consist_of_built-in_words',
  '    forth_test.go:19: Forth([]string{": dup-twice dup dup ;", "1 dup-twice"}) expected [1 1 1], got an error: "undefined operation"',
  '=== RUN   TestForth/execute_in_the_right_order',
  '    forth_test.go:19: Forth([]string{": countup 1 2 3 ;", "countup"}) expected [1 2 3], got an error: "undefined operation"',
  '--- FAIL: TestForth (0.00s)',
  '    --- PASS: TestForth/numbers_just_get_pushed_onto_the_stack (0.00s)',
  '    --- FAIL: TestForth/can_consist_of_built-in_words (0.00s)',
  '    --- FAIL: TestForth/execute_in_the_right_order (0.00s)',
  'FAIL',
].join('\n');

const PY = [
  '=================================== FAILURES ===================================',
  '_________________ PovTest.test_can_find_path_not_involving_root _________________',
  '',
  'self = <pov_test.PovTest testMethod=test_can_find_path_not_involving_root>',
  '',
  '    def test_can_find_path_not_involving_root(self):',
  '>       self.assertEqual(tree.path_to("x", "sibling-1"), expected)',
  "E       AssertionError: None != ['x', 'parent', 'sibling-1']",
  '',
  'pov_test.py:3: AssertionError',
  '=========================== short test summary info ============================',
  "FAILED pov_test.py::PovTest::test_can_find_path_not_involving_root - AssertionError: None != ['x', 'parent', 'sibling-1']",
].join('\n');

const JEST = [
  'FAIL ./bowling.spec.js',
  '  ● Test suite failed to run',
  '',
  '    Jest encountered an unexpected token',
  '',
  '    Details:',
  '',
  "    SyntaxError: /run/x/bowling.js: Identifier 'frame' has already been declared. (140:8)",
  '',
  '    > 140 |     let frame = 1;',
  '          |         ^',
  '',
  '      at constructor (node_modules/@babel/parser/src/parse-error.ts:95:45)',
  '',
  'Test Suites: 1 failed, 1 total',
].join('\n');

const JAVA = [
  'RestApiTest > lenderOwesBorrowerSameAsNewLoan() FAILED',
  '    org.opentest4j.AssertionFailedError: ',
  '    expected: "{"balance":0}"',
  '     but was: "{"balance":3}"',
  '        at app//org.junit.jupiter.api.AssertionFailureBuilder.build(AssertionFailureBuilder.java:151)',
  '        at app//RestApiTest.lenderOwesBorrowerSameAsNewLoan(RestApiTest.java:2)',
  '',
  'RestApiTest > noUsers() PASSED',
].join('\n');

const RUST = [
  '---- tests::is_empty stdout ----',
  "thread 'tests::is_empty' panicked at tests/doubly.rs:2:5:",
  'assertion `left == right` failed',
  '  left: 1',
  ' right: 0',
  '',
  'failures:',
].join('\n');

const CATCH = [
  '-------------------------------------------------------------------------------',
  'Inserting data',
  '-------------------------------------------------------------------------------',
  '/run/x/tree_test.cpp:12',
  '...............................................................................',
  '',
  '/run/x/tree_test.cpp:3: FAILED:',
  '  REQUIRE( tested->data() == 4 )',
  'with expansion:',
  '  3 == 4',
  '',
  '',
].join('\n');

describe('failure reasons', () => {
  test('go: reason lines under === RUN, with the subtest name', () => {
    const f = failures(GO);
    expect(f.map((x) => x.test)).toEqual(['TestForth/can_consist_of_built-in_words', 'TestForth/execute_in_the_right_order']);
    expect(f[0].reason[0]).toContain('expected [1 1 1], got an error: "undefined operation"');
    expect(f[0].at).toEqual({ file: 'forth_test.go', line: 19 });
  });

  test('go crash: message, the running test, project frames, and a repeat note for endless recursion', () => {
    const crash = [
      '=== RUN   TestForth/can_add_two_numbers',
      '=== RUN   TestForth/can_consist_of_built-in_words',
      'runtime: goroutine stack exceeds 1000000000-byte limit',
      'runtime: sp=0xc020160358 stack=[0xc020160000, 0xc040160000]',
      'fatal error: stack overflow',
      '',
      'runtime stack:',
      'runtime.throw({0x544cd5?, 0x0?})',
      '\t/usr/local/go/src/runtime/panic.go:1023 +0x5c fp=0xc00008fe18',
      '',
      'goroutine 51 gp=0xc000082700 m=7 mp=0xc000508808 [running]:',
      'strconv.Atoi({0x5469ac?, 0x0?})',
      '\t/usr/local/go/src/strconv/atoi.go:266 +0x1a5 fp=0xc020160470',
      'forth.(*forther).execute(0xc04015fe78, {0x5469ac, 0x9})',
      '\t/run/x/forth.go:79 +0x45 fp=0xc0201604d8',
      'forth.(*forther).executeDefs(0xc04015fe78, {0xc0000b2980?, 0x5469ac?, 0x9?})',
      '\t/run/x/forth.go:103 +0x5c fp=0xc020160510',
      'forth.(*forther).execute(0xc04015fe78, {0x5469ac, 0x9})',
      '\t/run/x/forth.go:86 +0x14d fp=0xc020160578',
      'forth.(*forther).executeDefs(0xc04015fe78, {0xc0000b2980?, 0x5469ac?, 0x9?})',
      '\t/run/x/forth.go:103 +0x5c fp=0xc0201605b0',
      'FAIL\tforth\t1.295s',
    ].join('\n');
    const [f] = failures(crash);
    expect(f.test).toBe('TestForth/can_consist_of_built-in_words (crashed the test run)');
    expect(f.reason).toEqual([
      'runtime: goroutine stack exceeds 1000000000-byte limit',
      'fatal error: stack overflow',
      'at forth.(*forther).execute(...)  forth.go:79',
      'at forth.(*forther).executeDefs(...)  forth.go:103',
      'at forth.(*forther).execute(...)  forth.go:86',
      '(these frames repeat: the calls never stop)',
    ]);
    expect(f.at).toEqual({ file: '/run/x/forth.go', line: 103 });
  });

  test('pytest: the failing source line and the E lines', () => {
    const [f] = failures(PY);
    expect(f.test).toBe('PovTest.test_can_find_path_not_involving_root');
    expect(f.reason).toEqual(['self.assertEqual(tree.path_to("x", "sibling-1"), expected)', "AssertionError: None != ['x', 'parent', 'sibling-1']"]);
    expect(f.at).toEqual({ file: 'pov_test.py', line: 3 });
  });

  test('jest: the message and code frame, without jest boilerplate or node_modules frames', () => {
    const [f] = failures(JEST);
    expect(f.test).toBe('Test suite failed to run');
    expect(f.reason.join('\n')).toContain("Identifier 'frame' has already been declared");
    expect(f.reason.join('\n')).toContain('> 140 |     let frame = 1;');
    expect(f.reason.join('\n')).not.toContain('node_modules');
    expect(f.reason.join('\n')).not.toContain('Jest encountered');
  });

  test('gradle: exception, expected and but-was, and the test frame', () => {
    const [f] = failures(JAVA);
    expect(f.test).toBe('RestApiTest > lenderOwesBorrowerSameAsNewLoan()');
    expect(f.reason).toEqual(['org.opentest4j.AssertionFailedError:', 'expected: "{"balance":0}"', 'but was: "{"balance":3}"']);
    expect(f.at).toEqual({ file: 'RestApiTest.java', line: 2 });
  });

  test('cargo: the panic with left and right', () => {
    const [f] = failures(RUST);
    expect(f.test).toBe('tests::is_empty');
    expect(f.reason).toContain('  left: 1');
    expect(f.at).toEqual({ file: 'tests/doubly.rs', line: 2 });
  });

  test('cargo crash: the signal, any panic line, and the tests that had failed, whose messages the crash lost', () => {
    const out = [
      'running 17 tests',
      'test basics_push_pop_at_back ... FAILED',
      'test cursor_prev_and_peek ... FAILED',
      'test iter ... ok',
      "thread 'cursor_take' (283) panicked at src/lib.rs:238:38:",
      'misaligned pointer dereference: address must be a multiple of 0x8 but is 0xe91b113874bedcb6',
      'thread caused non-unwinding panic. aborting.',
      'error: test failed, to rerun pass `--test doubly-linked-list`',
      '',
      'Caused by:',
      "  process didn't exit successfully: `/run/x/target/debug/build/x/out/x --include-ignored` (signal: 6, SIGABRT: process abort signal)",
    ].join('\n');
    const [f] = failures(out);
    expect(f.test).toBe('the test binary crashed (signal: 6, SIGABRT: process abort signal)');
    expect(f.reason).toEqual([
      "thread 'cursor_take' (283) panicked at src/lib.rs:238:38:",
      'misaligned pointer dereference: address must be a multiple of 0x8 but is 0xe91b113874bedcb6',
      'Tests that had failed before the crash (their messages were lost with it): basics_push_pop_at_back, cursor_prev_and_peek',
      '3 of 17 tests reported before the crash; the rest never ran or never finished.',
    ]);
    expect(f.at).toEqual({ file: 'src/lib.rs', line: 238 });
  });

  test('catch2: the failed REQUIRE and its expansion, with the section name', () => {
    const [f] = failures(CATCH);
    expect(f.test).toBe('Inserting data');
    expect(f.reason).toEqual(['  REQUIRE( tested->data() == 4 )', 'with expansion:', '  3 == 4']);
  });

  test('nothing parses from a compile error or a pass', () => {
    expect(failures("tree.h:12:5: error: use of deleted function 'x'")).toEqual([]);
    expect(whyNote('.', 'ok 1 passed')).toBe('');
  });

  test('note shows at most WHY.tests failures, the test source line, and how many were left out', () => {
    const root = mkdtempSync(join(tmpdir(), 'why-'));
    writeFileSync(join(root, 'pov_test.py'), ['class PovTest:', '  def test_x(self):', '    self.assertEqual(tree.path_to("x", "sibling-1"), expected)'].join('\n'));
    const note = whyNote(root, PY);
    expect(note).toContain('Why the first failing tests fail');
    expect(note).toContain('pov_test.py:3');
    expect(note).toContain('>    3      self.assertEqual');
    const many = Array.from({ length: WHY.tests + 2 }, (_, i) => `=== RUN   T/${i}\n    x_test.go:1: bad ${i}`).join('\n');
    const n = whyNote(root, many);
    expect(n).toContain('bad 0');
    expect(n).not.toContain(`bad ${WHY.tests}`);
    expect(n).toContain('(2 more failing tests not shown.)');
  });

  test('off unless ANU_WHY=1', () => {
    expect(policiesFromEnv({}).why).toBe(false);
    expect(policiesFromEnv({ ANU_WHY: '1' }).why).toBe(true);
  });
});
