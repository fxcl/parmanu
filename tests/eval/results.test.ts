import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendResult, type EvalResult, readResults, resultKey } from '../../src/eval/results';

export function sample(over: Partial<EvalResult> = {}): EvalResult {
  return {
    config: 'parmanu',
    model: 'm',
    exercise: 'python/two-fer',
    lang: 'python',
    split: 'dev',
    parmanuCommit: 'abc',
    benchCommit: 'def',
    startedAt: '2026-11-12T00:00:00.000Z',
    wallMs: 2000,
    agentExit: 0,
    agentTimedOut: false,
    claimed: true,
    passed: true,
    testExit: 0,
    testTimedOut: false,
    promptTokens: 100,
    completionTokens: 10,
    asks: 0,
    falseClaimsCaught: 0,
    parseFailures: 0,
    testTail: '1 passed',
    ...over,
  };
}

test('appendResult writes JSON lines and readResults keeps the latest per key', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parmanu-res-')), 'sub', 'r.jsonl');
  expect(readResults(path)).toEqual([]);
  appendResult(path, sample());
  appendResult(path, sample({ exercise: 'rust/hello', lang: 'rust' }));
  appendResult(path, sample({ passed: false }));
  appendFileSync(path, '{"config":"parmanu","mod');
  const rs = readResults(path);
  expect(rs.length).toBe(2);
  expect(rs.find((r) => r.exercise === 'python/two-fer')!.passed).toBe(false);
  expect(rs.find((r) => r.exercise === 'python/two-fer')!.llmReplies).toBeUndefined();
});

test('resultKey is config, model and exercise', () => {
  expect(resultKey(sample())).toBe('parmanu|m|python/two-fer');
});
