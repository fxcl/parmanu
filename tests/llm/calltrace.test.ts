import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconstructAll, traceDirFor, WireTrace } from '../../src/llm/calltrace';

test('two recorded round trips reconstruct byte for byte, with the shared prefix stored once', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'parmanu-trace-')), 'calltrace');
  const trace = new WireTrace(dir);
  const m1 = { role: 'system', content: 'sys' };
  const m2 = { role: 'user', content: 'hi' };
  const m3 = { role: 'assistant', content: 'hello' };
  const m4 = { role: 'user', content: 'again' };
  trace.record({ model: 'm', messages: [m1, m2], temperature: 0.2 }, { choices: [{ message: m3 }] });
  trace.record({ model: 'm', messages: [m1, m2, m3, m4], temperature: 0.2 }, { choices: [{ message: { content: 'ok' } }] });

  const blobs = readFileSync(join(dir, 'blobs.jsonl'), 'utf8').trim().split('\n');
  // 4 distinct messages + 2 distinct responses; the shared prefix is not duplicated.
  expect(blobs).toHaveLength(6);
  const reqs = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(reqs[0].keep).toBe(0);
  expect(reqs[0].fresh).toHaveLength(2);
  expect(reqs[1].keep).toBe(2);
  expect(reqs[1].fresh).toHaveLength(2);

  const rebuilt = reconstructAll(dir);
  expect(rebuilt).toHaveLength(2);
  expect(rebuilt[0]!.body).toEqual({ model: 'm', messages: [m1, m2], temperature: 0.2 });
  expect(rebuilt[1]!.body).toEqual({ model: 'm', messages: [m1, m2, m3, m4], temperature: 0.2 });
  expect(rebuilt[1]!.response).toEqual({ choices: [{ message: { content: 'ok' } }] });

  // A fresh instance over the same directory does not rewrite blobs it already has.
  const again = new WireTrace(dir);
  again.record({ model: 'm', messages: [m1, m2, m3, m4], temperature: 0.2 }, { choices: [{ message: { content: 'ok' } }] });
  expect(readFileSync(join(dir, 'blobs.jsonl'), 'utf8').trim().split('\n')).toHaveLength(6);
});

test('a trace lives under the user home, not inside the project', () => {
  const home = mkdtempSync(join(tmpdir(), 'parmanu-home-'));
  const dir = traceDirFor({ ANU_HOME: home }, '20260101T000000-abcd');
  expect(dir).toBe(join(home, 'trace', '20260101T000000-abcd'));
  const root = mkdtempSync(join(tmpdir(), 'parmanu-repo-'));
  expect(dir.startsWith(root)).toBe(false);
});

test('nothing credential-shaped is ever written: only bodies and replies are recorded', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'parmanu-trace-')), 'calltrace');
  const trace = new WireTrace(dir);
  trace.record({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { ok: true });
  const all = `${readFileSync(join(dir, 'blobs.jsonl'), 'utf8')}${readFileSync(join(dir, 'requests.jsonl'), 'utf8')}`;
  expect(all).not.toContain('authorization');
  expect(all).not.toContain('Bearer');
  expect(all).not.toContain('x-api-key');
});
