import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CALLSITE, CallSiteTracker, errorKey, localPath, testSites } from '../../src/agent/callsite';
import { policiesFromEnv } from '../../src/agent/loop';

const repo = () => {
  const root = mkdtempSync(join(tmpdir(), 'callsite-'));
  writeFileSync(join(root, 'tree_test.cpp'), ['#include "tree.h"', 'TEST_CASE("left") {', '  const tree_ptr<int>& l = t->left();', '  REQUIRE(l);', '}'].join('\n'));
  writeFileSync(join(root, 'tree.h'), 'struct tree {};\n');
  return root;
};

const gcc = (ty: string) =>
  [
    `/run/tree/tree.h:12:5: error: use of deleted function '${ty}'`,
    '/run/tree/tree_test.cpp:3:30:   required from here',
    '/usr/include/c++/13/bits/unique_ptr.h:522:7: note: declared here',
  ].join('\n');

describe('call-site hint', () => {
  test('errorKey drops paths, numbers and quoted names, so variants of one mistake match', () => {
    expect(errorKey(gcc('std::unique_ptr<int>::unique_ptr(const std::unique_ptr<int>&)'))).toBe(errorKey(gcc('std::unique_ptr<tree>::unique_ptr(const std::unique_ptr<tree>&)')));
    expect(errorKey('all good')).toBeNull();
  });

  test('localPath maps a container path to the repo; testSites keeps only test files', () => {
    const root = repo();
    expect(localPath(root, '/run/tree/tree_test.cpp')).toBe('tree_test.cpp');
    expect(localPath(root, '/nowhere/else.cpp')).toBeNull();
    expect(testSites(root, gcc('x'))).toEqual([{ file: 'tree_test.cpp', line: 3 }]);
  });

  test('fires on the third repeat of an error, shows the test line, and not when tests ran', () => {
    const root = repo();
    const t = new CallSiteTracker();
    expect(t.onCheck(root, 2, gcc('a'), false)).toBe('');
    expect(t.onCheck(root, 0, 'ok', true)).toBe('');
    expect(t.onCheck(root, 2, gcc('b'), false)).toBe('');
    const note = t.onCheck(root, 2, gcc('c'), false);
    expect(note).toContain('come back 3 times');
    expect(note).toContain('>    3    const tree_ptr<int>& l = t->left();');
    expect(t.onCheck(root, 1, gcc('d'), true)).toBe('');
  });

  test('skips include chains and include lines; each error gets the hint once, at most CALLSITE.max per run', () => {
    const root = repo();
    const chain = ['In file included from /run/tree/tree_test.cpp:1:', gcc('x')].join('\n');
    expect(testSites(root, chain)).toEqual([{ file: 'tree_test.cpp', line: 3 }]);
    expect(testSites(root, '/run/tree/tree_test.cpp:1:10: required from here')).toEqual([]);
    const t = new CallSiteTracker();
    for (let i = 0; i < 3; i++) t.onCheck(root, 2, gcc('a'), false);
    expect(t.fired).toBe(1);
    for (let i = 0; i < 6; i++) expect(t.onCheck(root, 2, gcc('a'), false)).toBe('');
    const other = (n: number) => gcc('a').replace('use of deleted function', `error kind ${'x'.repeat(n)}`);
    for (let n = 1; n <= 4; n++) for (let i = 0; i < 3; i++) t.onCheck(root, 2, other(n), false);
    expect(t.fired).toBe(CALLSITE.max);
  });

  test('off unless ANU_CALLSITE=1', () => {
    expect(policiesFromEnv({}).callsite).toBe(false);
    expect(policiesFromEnv({ ANU_CALLSITE: '1' }).callsite).toBe(true);
  });
});
