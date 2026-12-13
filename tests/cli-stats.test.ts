import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CliIO, main } from '../src/cli';
import { makeRepo } from './helpers/repo';

function io(env: Record<string, string | undefined>, cwd: string): CliIO & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return { outs, errs, out: (s) => outs.push(s), err: (s) => errs.push(s), env, cwd, isTTY: false };
}

function writeRun(root: string, id: string, records: Record<string, unknown>[], ageDays = 0) {
  const dir = join(root, '.anu', 'runs', id);
  mkdirSync(dir, { recursive: true });
  const session = join(dir, 'session.jsonl');
  writeFileSync(session, '{}\n');
  writeFileSync(join(dir, 'ledger.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  if (ageDays) {
    const t = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(session, t, t);
  }
}

describe('anu stats', () => {
  test('aggregates this machine\'s own ledgers over the window', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-stats-'));
    writeRun(root, 'r1', [
      { t: 'llm', prompt: 10000, completion: 3000 },
      { t: 'llm', prompt: 2000, completion: 450 },
      { t: 'compact' },
      { t: 'request_sanitized' },
      { t: 'final', status: 'done' },
    ]);
    writeRun(root, 'r2', [{ t: 'final', status: 'infra_error' }], 30);
    const x = io({ ANU_HOME: home }, root);
    expect(await main(['stats'], x)).toBe(0);
    const text = x.outs.join('\n');
    expect(text).toContain('Sessions (last 7 days): 1');
    expect(text).toContain('Model requests: 2 (12,000 tokens in, 3,450 out)');
    expect(text).toContain('Compactions: 1');
    expect(text).toContain('sanitized retries: 1');
    expect(text).toContain('Finished: done 1');
    expect(text).not.toContain('infra_error');
  });

  test('a wider window includes the older session; bad flags are usage errors', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-stats-'));
    writeRun(root, 'r2', [{ t: 'final', status: 'infra_error' }], 30);
    const wide = io({ ANU_HOME: home }, root);
    expect(await main(['stats', '--days', '60'], wide)).toBe(0);
    expect(wide.outs.join('\n')).toContain('Sessions (last 60 days): 1');
    expect(wide.outs.join('\n')).toContain('infra_error 1');
    const bad = io({ ANU_HOME: home }, root);
    expect(await main(['stats', '--days', 'soon'], bad)).toBe(1);
    expect(bad.errs.join('\n')).toContain('Usage: anu stats');
  });

  test('a ledger torn by a crash mid-line does not break stats', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-stats-'));
    writeRun(root, 'r1', [{ t: 'llm', prompt: 100, completion: 10 }, { t: 'final', status: 'done' }]);
    appendFileSync(join(root, '.anu', 'runs', 'r1', 'ledger.jsonl'), '{"t":"llm","pro');
    const x = io({ ANU_HOME: home }, root);
    expect(await main(['stats'], x)).toBe(0);
    expect(x.outs.join('\n')).toContain('Model requests: 1 (100 tokens in, 10 out)');
    expect(x.outs.join('\n')).toContain('Finished: done 1');
  });

  test('no sessions in the window says so', async () => {
    const root = makeRepo({ 'a.txt': 'x\n' });
    const home = mkdtempSync(join(tmpdir(), 'parmanu-stats-'));
    const x = io({ ANU_HOME: home }, root);
    expect(await main(['stats'], x)).toBe(0);
    expect(x.outs.join('\n')).toContain('Sessions (last 7 days): 0');
    expect(x.outs.join('\n')).toContain('Model requests: 0');
  });
});
