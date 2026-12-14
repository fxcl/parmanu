import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ENV } from '../../src/config/settings';
import { type OutputFormat, runPrint, wireEvent } from '../../src/headless/print';
import type { LLM } from '../../src/llm/types';
import { FakeLLM, lastUser, say } from '../helpers/fake-llm';
import { INIT_PROMPT } from '../../src/tui/command-defs';
import { fixtureFiles, makeRepo } from '../helpers/repo';

async function run(format: OutputFormat, partial = false, llm: () => LLM = () => new FakeLLM([say('the answer')]), prompt = 'what is it?') {
  const root = makeRepo(fixtureFiles('js-add'));
  const home = mkdtempSync(join(tmpdir(), 'parmanu-print-'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  let out = '';
  let err = '';
  const code = await runPrint({
    setup: { root, env, model: 'fake-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: undefined, includeGlobal: false, wallMs: 60_000, makeLLM: llm },
    prompt,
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
    expect(res).toMatchObject({ schema: 1, type: 'result', subtype: 'success', is_error: false, result: 'the answer', status: 'done', num_turns: 1 });
    expect(typeof res.session_id).toBe('string');
  });

  test('stream-json prints init, the events and the result', async () => {
    const r = await run('stream-json');
    const lines = r.out.trim().split('\n').map((l) => JSON.parse(l));
    const types = lines.map((l) => l.type);
    expect(types[0]).toBe('system');
    expect(lines[0]).toMatchObject({ schema: 1, subtype: 'init' });
    expect(lines.at(-1)).toMatchObject({ schema: 1, type: 'result' });
    expect(types).toContain('user');
    expect(types).toContain('assistant');
    expect(types).not.toContain('delta');
    expect(types.at(-1)).toBe('result');
  });

  test('SIGINT stops the turn and exits 130', async () => {
    const hanging = () => ({
      chat: (req: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    }) as unknown as LLM;
    const pending = run('json', false, hanging);
    await Bun.sleep(100);
    process.emit('SIGINT');
    const r = await pending;
    expect(r.code).toBe(130);
  }, 30_000);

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

  test('a broken pipe on the init line still removes the SIGINT handler', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const home = mkdtempSync(join(tmpdir(), 'parmanu-print-'));
    const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
    const before = process.listenerCount('SIGINT');
    await expect(
      runPrint({
        setup: { root, env, model: 'fake-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: undefined, includeGlobal: false, wallMs: 60_000, makeLLM: () => new FakeLLM([say('the answer')]) },
        prompt: 'what is it?',
        format: 'stream-json',
        out: () => {
          throw new Error('broken pipe');
        },
        err: () => {},
      }),
    ).rejects.toThrow('broken pipe');
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  test('the text answer goes out as the model wrote it, escapes included: a pipe or a file is read by a program; a terminal is cleaned by the CLI', async () => {
    const llm = () => new FakeLLM([say('before\x1b[2J\x1b]52;c;aGk=\x07\x1b[31mafter')]);
    expect((await run('text', false, llm)).out).toBe('before\x1b[2J\x1b]52;c;aGk=\x07\x1b[31mafter\n');
  });

  test('a session command is refused before the model is asked', async () => {
    const fake = new FakeLLM([say('the answer')]);
    const r = await run('json', false, () => fake, '/compact');
    const res = JSON.parse(r.out.trim().split('\n').at(-1)!);
    expect(r.code).toBe(2);
    expect(res.is_error).toBe(true);
    expect(res.result).toContain('/compact');
    expect(res.result).toContain('chat UI');
    expect(fake.requests.length).toBe(0);
  });

  test('/init reaches the model as its built-in prompt; a leading space stays literal', async () => {
    const fake = new FakeLLM([say('the answer'), say('the answer')]);
    const init = await run('json', false, () => fake, '/init');
    expect(init.code).toBe(0);
    expect(lastUser(fake.requests.at(-1)!)).toContain(INIT_PROMPT);
    const literal = await run('text', false, () => fake, ' /init');
    expect(literal.code).toBe(0);
    const sent = lastUser(fake.requests.at(-1)!);
    expect(sent).toContain('/init');
    expect(sent).not.toContain('Look through this repository');
  });

  test('wireEvent renames t to type', () => {
    expect(wireEvent({ t: 'note', text: 'x' })).toEqual({ type: 'note', text: 'x' });
  });
});
