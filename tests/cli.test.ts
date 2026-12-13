import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatProgress, main, type CliIO } from '../src/cli';
import { InfraError } from '../src/llm/client';
import { Session } from '../src/agent/session';
import { addTurn } from '../src/sessions/turns';
import { VERSION } from '../src/version';
import { call, FakeLLM, type Turn } from './helpers/fake-llm';
import { fixtureFiles, makeRepo } from './helpers/repo';

function io(cwd: string, script: Turn[] = []): CliIO & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return {
    outs,
    errs,
    out: (s) => outs.push(s),
    err: (s) => errs.push(s),
    env: { ANU_MODEL: 'fake-model' },
    cwd,
    isTTY: false,
    makeLLM: () => new FakeLLM(script),
  };
}

const FIX = call('edit', { path: 'math.js', old: 'return a - b;', new: 'return a + b;' });
const DONE = call('done', { summary: 'fixed add', files_changed: ['math.js'], tests_passed: true });

describe('main', () => {
  test('--version', async () => {
    const x = io('.');
    expect(await main(['--version'], x)).toBe(0);
    expect(x.outs).toEqual([VERSION]);
  });

  test('usage errors exit 1', async () => {
    expect(await main([], io('.'))).toBe(1);
    expect(await main(['run'], io('.'))).toBe(1);
    expect(await main(['frobnicate'], io('.'))).toBe(1);
    const noModel = { ...io('.'), env: {} };
    expect(await main(['run', 'do it'], noModel)).toBe(1);
    expect(noModel.errs.join('\n')).toContain('ANU_MODEL');
  });

  test('run --loose --json prints ledger records and exits 0 when verified', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const x = io(root, [FIX, DONE]);
    expect(await main(['run', '--loose', '--json', '--no-global', 'Fix add in math.js'], x)).toBe(0);
    const recs = x.outs.map((l) => JSON.parse(l));
    expect(recs[0].t).toBe('run_start');
    expect(recs.at(-1)).toMatchObject({ t: 'final', status: 'done', verified: true });

    const view = io(root);
    expect(await main(['ledger'], view)).toBe(0);
    expect(view.outs.join('\n')).toContain('parmanu done (verified)');
  }, 60_000);

  test('without --json the summary goes to stdout and progress to stderr', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const x = io(root, [FIX, DONE]);
    expect(await main(['run', '--loose', '--no-global', 'Fix add in math.js'], x)).toBe(0);
    expect(x.outs.join('\n')).toContain('parmanu done (verified)');
    expect(x.errs.join('\n')).toContain('● loose 1');
  }, 60_000);

  test('an agent infra error says how to resume once, without repeating it as progress', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const x = io(root, [() => { throw new InfraError('LLM request rejected: HTTP 402. The session is saved.'); }]);
    x.env.ANU_CTX = '32768';
    expect(await main(['run', '--agent', '--no-global', 'Fix add in math.js'], x)).toBe(2);
    expect(x.outs.join('\n')).toContain('Resume it with: anu resume.');
    expect(x.errs.join('\n')).not.toContain('infrastructure error');
  }, 60_000);
});

test('formatProgress shows failed checks and hides passing ones', () => {
  expect(formatProgress({ t: 'gate', ts: 0, gate: 'claim_match', pass: false, reason: 'you said X\nmore' })).toBe('  ✗ claim_match: you said X');
  expect(formatProgress({ t: 'gate', ts: 0, gate: 'parses', pass: true, reason: 'ok' })).toBeNull();
  expect(formatProgress({ t: 'tool_call', ts: 0, name: 'read', ok: true, args: { path: 'a.js' } })).toBe('  · read {"path":"a.js"}');
});

describe('export and import subcommands', () => {
  test('anu export --jsonl then anu import prints a run id in another repo', async () => {
    const src = makeRepo(fixtureFiles('js-add'));
    const dir = join(src, '.anu', 'runs', '20261101T000000-aaaa');
    new Session(join(dir, 'session.jsonl')).start({ task: 'fix add', model: 'm', base: 'abc', window: 1000 }, [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'fix add' },
    ]);
    addTurn(dir, { line: 0, text: 'fix add', at: 5 });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-home-'));
    const a = { ...io(src), env: { ANU_HOME: home } };
    expect(await main(['export', '20261101T000000-aaaa', '--jsonl', '-o', 'out.jsonl'], a)).toBe(0);
    const dst = makeRepo(fixtureFiles('js-add'));
    const b = { ...io(dst), env: { ANU_HOME: home } };
    expect(await main(['import', join(src, 'out.jsonl')], b)).toBe(0);
    const id = b.outs.at(-1)!;
    expect(id).toMatch(/\S+/);
    expect(existsSync(join(dst, '.anu', 'runs', id, 'session.jsonl'))).toBe(true);
  });

  test('anu export of an unknown session exits 1', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const x = { ...io(root), env: { ANU_HOME: mkdtempSync(join(tmpdir(), 'parmanu-home-')) } };
    expect(await main(['export', 'nope'], x)).toBe(1);
    expect(x.errs.join('\n')).toContain('no session nope');
  });
});
