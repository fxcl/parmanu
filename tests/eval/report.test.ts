import { expect, test } from 'bun:test';
import { buildReport } from '../../src/eval/report';
import type { EvalResult } from '../../src/eval/results';

function r(over: Partial<EvalResult>): EvalResult {
  return {
    config: 'parmanu', model: 'm', exercise: 'python/a', lang: 'python', split: 'dev', parmanuCommit: 'abc', benchCommit: 'def',
    startedAt: '2026-11-12T00:00:00.000Z', wallMs: 2000, agentExit: 0, agentTimedOut: false, claimed: true, passed: true,
    testExit: 0, testTimedOut: false, promptTokens: 100, completionTokens: 10, asks: 0, falseClaimsCaught: 0, parseFailures: 0,
    testTail: '', ...over,
  };
}

const AIDER = { config: 'aider' as const, claimed: null, promptTokens: null, completionTokens: null, asks: null, falseClaimsCaught: null, parseFailures: null };

const RESULTS: EvalResult[] = [
  r({ exercise: 'python/a', passed: true }),
  r({ exercise: 'python/b', passed: true }),
  r({ exercise: 'python/c', passed: false }),
  r({ ...AIDER, exercise: 'python/a', passed: false }),
  r({ ...AIDER, exercise: 'python/b', passed: true }),
  r({ ...AIDER, exercise: 'python/c', passed: false }),
];

test('one row per config and split with rate, CI, false claims, wall and tokens', () => {
  const md = buildReport(RESULTS);
  expect(md).toContain('## m');
  expect(md).toContain('| parmanu | dev | 3 | 2 | 66.7% (');
  expect(md).toContain('| 1/3 | 2s | 100/10 |');
  expect(md).toContain('| aider | dev | 3 | 1 | 33.3% (');
  expect(md).toContain('| n/a | 2s | n/a |');
  expect(md.indexOf('| parmanu |')).toBeLessThan(md.indexOf('| aider |'));
});

test('diagnostic totals include only runs with available ledger metrics', () => {
  const md = buildReport([
    r({ llmReplies: 3, emptyReplyRetries: 1, compactions: 2, argAliases: 1, argCoercions: 4 }),
    r({ exercise: 'python/b' }),
  ]);
  expect(md).toContain('- Diagnostics (parmanu, dev; known runs only): main LLM replies 3 (1/2 runs); empty-reply retries 1 (1/2 runs); successful compactions 2 (1/2 runs); argument aliases 1 (1/2 runs); argument coercions 4 (1/2 runs).');
});

test('diagnostics stay n/a for legacy result rows', () => {
  const legacy = buildReport([r({})]);
  expect(legacy).toContain('- Diagnostics (parmanu, dev; known runs only): main LLM replies n/a; empty-reply retries n/a; successful compactions n/a; argument aliases n/a; argument coercions n/a.');
  expect(legacy).not.toContain('main LLM replies 0');
});

test('pairs parmanu with each other config', () => {
  expect(buildReport(RESULTS)).toContain('- parmanu vs aider: 3 paired exercises, parmanu only 1, aider only 0, McNemar p = 1.00');
});

test('an empty results file still gives a report', () => {
  expect(buildReport([])).toContain('# Aider polyglot results');
});

test('passes that needed grace minutes are counted apart', () => {
  const base = { config: 'parmanu', model: 'm', lang: 'python', split: 'dev', parmanuCommit: 'a', benchCommit: 'b', startedAt: '', wallMs: 1000, agentExit: 0, agentTimedOut: false, claimed: true, testExit: 0, testTimedOut: false, promptTokens: null, completionTokens: null, asks: null, falseClaimsCaught: null, parseFailures: null, testTail: '' } as const;
  const md = buildReport([
    { ...base, exercise: 'python/a', passed: true },
    { ...base, exercise: 'python/b', passed: true, late: true },
    { ...base, exercise: 'python/c', passed: false, late: true },
  ]);
  expect(md).toContain('| parmanu | dev | 3 | 2 (1 in grace) |');
});
