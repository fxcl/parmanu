import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ENV } from '../../src/config/settings';
import { type OutputFormat, runPrint, wireEvent } from '../../src/headless/print';
import type { LLM } from '../../src/llm/types';
import { FakeLLM, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

async function run(format: OutputFormat, partial = false, llm: () => LLM = () => new FakeLLM([say('the answer')])) {
  const root = makeRepo(fixtureFiles('js-add'));
  const home = mkdtempSync(join(tmpdir(), 'parmanu-print-'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  let out = '';
  let err = '';
  const code = await runPrint({
    setup: { root, env, model: 'fake-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: undefined, includeGlobal: false, wallMs: 60_000, makeLLM: llm },
    prompt: 'what is it?',
    format,
    partial,
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
  });
  return { code, out, err };
}

describe('runPrint', () => {
  test('text prints the answer only', async () => {
    const r = await run('text');
    expect(r.code).toBe(0);
    expect(r.out).toBe('the answer\n');
  });

  test('json prints one result object', async () => {
    const r = await run('json');
    const lines = r.out.trim().split('\n');
    expect(lines.length).toBe(1);
    const res = JSON.parse(lines[0]!);
    expect(res).toMatchObject({ type: 'result', subtype: 'success', is_error: false, result: 'the answer', status: 'done', num_turns: 1 });
    expect(typeof res.session_id).toBe('string');
  });

  test('stream-json prints init, the events and the result', async () => {
    const r = await run('stream-json');
    const types = r.out.trim().split('\n').map((l) => JSON.parse(l).type);
    expect(types[0]).toBe('system');
    expect(types).toContain('user');
    expect(types).toContain('assistant');
    expect(types).not.toContain('delta');
    expect(types.at(-1)).toBe('result');
  });

  test('a model that fails gives an error result and a non-zero exit', async () => {
    const r = await run('json', false, () => ({
      async chat() {
        throw new Error('connection refused');
      },
    }) as unknown as LLM);
    const res = JSON.parse(r.out.trim().split('\n').at(-1)!);
    expect(res.is_error).toBe(true);
    expect(r.code).not.toBe(0);
  });

  test('the text answer goes out as the model wrote it, escapes included: a pipe or a file is read by a program; a terminal is cleaned by the CLI', async () => {
    const llm = () => new FakeLLM([say('before\x1b[2J\x1b]52;c;aGk=\x07\x1b[31mafter')]);
    expect((await run('text', false, llm)).out).toBe('before\x1b[2J\x1b]52;c;aGk=\x07\x1b[31mafter\n');
  });

  test('wireEvent renames t to type', () => {
    expect(wireEvent({ t: 'note', text: 'x' })).toEqual({ type: 'note', text: 'x' });
  });
});
