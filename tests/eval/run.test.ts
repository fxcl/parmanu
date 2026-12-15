import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readResults } from '../../src/eval/results';
import { type PolyglotDeps, type PolyglotOptions, runPolyglot } from '../../src/eval/run';
import { makeBench } from '../helpers/bench';

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'parmanu-run-'));
  const calls: Array<{ argv: string[]; cwd: string }> = [];
  const deps: PolyglotDeps = {
    runAgent: async (argv, o) => {
      calls.push({ argv, cwd: o.cwd });
      return { code: 0, timedOut: false, stdout: 'ok sk-secret-1\n', stderr: '', ms: 1200 };
    },
    score: async (ex) => ({ passed: ex.lang === 'python', testExit: ex.lang === 'python' ? 0 : 1, testTimedOut: false, testTail: 'tail' }),
    parmanuCommit: () => 'abc',
    benchCommit: () => 'def',
  };
  const lines: string[] = [];
  const opts: PolyglotOptions = {
    bench: makeBench(),
    config: 'parmanu',
    model: 'm/x',
    baseUrl: 'http://h/v1',
    apiKey: 'sk-secret-1',
    split: 'all',
    work: join(tmp, 'work'),
    results: join(tmp, 'results.jsonl'),
    image: 'img:1',
    wallMin: 1,
    env: {},
    log: (l) => lines.push(l),
  };
  return { tmp, calls, deps, lines, opts };
}

test('runs each exercise, scores it and appends a result', async () => {
  const { tmp, calls, deps, lines, opts } = fixture();
  const res = await runPolyglot(opts, deps);
  expect(res.map((r) => r.exercise)).toEqual(['java/leap', 'javascript/bob', 'python/two-fer', 'rust/hello']);
  expect(res.every((r) => r.split === 'dev')).toBe(true);
  expect(res.find((r) => r.exercise === 'python/two-fer')).toMatchObject({
    passed: true, claimed: true, parmanuCommit: 'abc', benchCommit: 'def', wallMs: 1200, agentExit: 0, model: 'm/x',
  });
  expect(lines[0]).toBe('[1/4] java/leap: fail (false claim) 1s');
  const leapDir = join(tmp, 'work', 'parmanu', 'm_x', 'java', 'leap');
  expect(calls[0].cwd).toBe(join(leapDir, 'repo'));
  expect(calls[0].argv).toContain('--task-file');
  expect(readFileSync(join(leapDir, 'prompt.md'), 'utf8')).toContain('Leap years.');
  expect(readFileSync(join(leapDir, 'agent.out'), 'utf8')).not.toContain('sk-secret-1');
  expect(readResults(opts.results).length).toBe(4);
});

test('reads one run ledger and does not count its JSON stdout copy twice', async () => {
  const { deps, opts } = fixture();
  const res = await runPolyglot({ ...opts, only: ['python/two-fer'] }, {
    ...deps,
    runAgent: async (_argv, o) => {
      const ledgerDir = join(o.cwd, '.anu', 'runs', 'synthetic-run');
      const records = [
        { t: 'run_start', task: 'x' },
        { t: 'llm', prompt: 10, completion: 2 },
        { t: 'empty_reply_retry', attempt: 1 },
        { t: 'llm', prompt: 20, completion: 3 },
        { t: 'compact', reason: 'soft' },
        { t: 'arg_coerced', adjustments: [{ kind: 'alias' }, { kind: 'coerce' }] },
        { t: 'final', status: 'done', asks: 0, falseClaims: 0 },
      ].map((r) => JSON.stringify(r));
      mkdirSync(ledgerDir, { recursive: true });
      writeFileSync(join(ledgerDir, 'ledger.jsonl'), `${records.join('\n')}\n`);
      return { code: 0, timedOut: false, stdout: `${records.join('\n')}\n`, stderr: '', ms: 1200 };
    },
  });
  expect(res[0]).toMatchObject({
    llmReplies: 2,
    emptyReplyRetries: 1,
    compactions: 1,
    argAliases: 1,
    argCoercions: 1,
  });
});

test('a second run skips exercises that already have a result', async () => {
  const { calls, deps, opts } = fixture();
  await runPolyglot(opts, deps);
  expect(await runPolyglot(opts, deps)).toEqual([]);
  expect(calls.length).toBe(4);
});

test('only and limit pick exercises', async () => {
  const { deps, opts } = fixture();
  const res = await runPolyglot({ ...opts, only: ['rust', 'python/two-fer'], limit: 1 }, deps);
  expect(res.map((r) => r.exercise)).toEqual(['python/two-fer']);
});

test('restores a scoring image an agent deleted, before scoring and before the next agent, and flags the result', async () => {
  const { deps, lines, opts } = fixture();
  let present = true;
  const restores: string[] = [];
  const res = await runPolyglot({ ...opts, only: ['java/leap', 'javascript/bob'] }, {
    ...deps,
    runAgent: async (argv, o) => {
      if (o.cwd.includes('leap')) present = false; // the first agent prunes the image
      return deps.runAgent(argv, o);
    },
    ensureImage: (image) => {
      if (present) return false;
      restores.push(image);
      present = true;
      return true;
    },
  });
  expect(restores).toEqual(['img:1']);
  expect(res[0].imageLost).toBe(true);
  expect(res[1].imageLost).toBeUndefined();
  expect(lines[0]).toContain('restored before scoring');
});

test('grace: past the wall mark an agent gets grace minutes, the result says it ran late, and parmanu gets the whole budget', async () => {
  const { calls, deps, lines, opts } = fixture();
  const timeouts: number[] = [];
  const res = await runPolyglot({ ...opts, wallMin: 8, graceMin: 5, only: ['java/leap', 'python/two-fer'] }, {
    ...deps,
    runAgent: async (argv, o) => {
      calls.push({ argv, cwd: o.cwd });
      timeouts.push(o.timeoutMs);
      const ms = o.cwd.includes('two-fer') ? 9 * 60_000 : 60_000;
      return { code: 0, timedOut: false, stdout: '', stderr: '', ms };
    },
  });
  expect(timeouts).toEqual([14 * 60_000, 14 * 60_000]);
  expect(calls[0].argv[calls[0].argv.indexOf('--wall-min') + 1]).toBe('13');
  expect(res.find((r) => r.exercise === 'java/leap')?.late).toBeUndefined();
  expect(res.find((r) => r.exercise === 'python/two-fer')?.late).toBe(true);
  expect(lines[1]).toContain('PASS (in grace, past 8 min)');
});

test('without grace the timeout and parmanu budget stay the wall', async () => {
  const { calls, deps, opts } = fixture();
  const timeouts: number[] = [];
  await runPolyglot({ ...opts, wallMin: 10, only: ['java/leap'] }, {
    ...deps,
    runAgent: async (argv, o) => { timeouts.push(o.timeoutMs); return deps.runAgent(argv, o); },
  });
  expect(timeouts).toEqual([11 * 60_000]);
  expect(calls[0].argv[calls[0].argv.indexOf('--wall-min') + 1]).toBe('10');
});
