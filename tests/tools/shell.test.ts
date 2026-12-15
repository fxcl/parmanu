import { expect, test } from 'bun:test';
import { bashTool, hostGit } from '../../src/tools/bash';
import { cleanEnv, collectBoundedText, pipefail, runShell } from '../../src/tools/shell';
import { makeCtx } from '../helpers/ctx';
import { makeRepo } from '../helpers/repo';

test('runShell captures stdout, stderr and the exit code', async () => {
  const r = await runShell('echo out; echo err 1>&2; exit 3', makeRepo({}), 10_000);
  expect(r.code).toBe(3);
  expect(r.output).toContain('out');
  expect(r.output).toContain('err');
  expect(r.timedOut).toBe(false);
});

test('collectBoundedText keeps head and tail and marks the omitted middle', async () => {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode('START'));
      for (let i = 0; i < 10; i++) c.enqueue(enc.encode('x'.repeat(1000)));
      c.enqueue(enc.encode('END'));
      c.close();
    },
  });
  const out = await collectBoundedText(stream, 2000);
  expect(out.startsWith('START')).toBe(true);
  expect(out.endsWith('END')).toBe(true);
  expect(out).toContain('bytes omitted');
  expect(out.length).toBeLessThan(2600);
});

test('collectBoundedText keeps multi-byte characters whole at the head and tail cuts', async () => {
  const enc = new TextEncoder();
  const oneChunk = (body: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(body)); c.close(); } });
  // The first puts the head cut inside a character, the second the tail cut.
  for (const body of [`a${'é'.repeat(3000)}`, `${'é'.repeat(3000)}a`]) {
    const out = await collectBoundedText(oneChunk(body), 2000);
    expect(out).not.toContain('\uFFFD');
    expect(out).toContain('bytes omitted');
    expect(out).toContain('é');
  }
});

test('collectBoundedText passes small output through unchanged', async () => {
  const out = await collectBoundedText(new Response('hello\n').body, 2000);
  expect(out).toBe('hello\n');
});

test('collectBoundedText passes output between half and the keep limit through whole', async () => {
  const enc = new TextEncoder();
  const body = 'a'.repeat(1500);
  const oneChunk = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(body));
      c.close();
    },
  });
  expect(await collectBoundedText(oneChunk, 2000)).toBe(body);
  const chunked = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode('START'));
      for (let i = 0; i < 3; i++) c.enqueue(enc.encode('x'.repeat(600)));
      c.enqueue(enc.encode('END'));
      c.close();
    },
  });
  const out = await collectBoundedText(chunked, 2000);
  expect(out).toBe(`START${'x'.repeat(1800)}END`);
});

test('runShell bounds very large output instead of holding it whole', async () => {
  const r = await runShell("printf START; head -c 6000000 /dev/zero | tr '\\000' 'x'; printf END", makeRepo({}), 30_000);
  expect(r.code).toBe(0);
  expect(r.output.startsWith('START')).toBe(true);
  expect(r.output.endsWith('END')).toBe(true);
  expect(r.output).toContain('bytes omitted');
  expect(r.output.length).toBeLessThan(4_200_000);
});

test('runShell times out', async () => {
  const r = await runShell('sleep 5', makeRepo({}), 300);
  expect(r.timedOut).toBe(true);
  expect(r.code).toBe(124);
});

test('cleanEnv drops parmanu secrets', () => {
  const env = cleanEnv({ PATH: '/bin', ANU_API_KEY: 'k', ANU_LLAMAFORGE_CONFIG: '/c.json', ANU_EMBED_KEY: 'e' });
  expect(env).toEqual({ PATH: '/bin' });
});

test('cleanEnv scrubs names and globs listed in ANU_SHELL_SCRUB, keeping the rest', () => {
  const env = cleanEnv({
    PATH: '/bin',
    MY_SECRET: 's',
    GITHUB_TOKEN: 't',
    AWS_PROFILE: 'dev',
    ANU_SHELL_SCRUB: 'MY_SECRET, *_TOKEN',
  });
  expect(env.PATH).toBe('/bin');
  expect(env.AWS_PROFILE).toBe('dev');
  expect(env.MY_SECRET).toBeUndefined();
  expect(env.GITHUB_TOKEN).toBeUndefined();
});

test('cleanEnv with ANU_SHELL_INCLUDE_ONLY keeps only the allow-listed names, and secrets stay scrubbed', () => {
  const env = cleanEnv({
    PATH: '/bin',
    HOME: '/home/x',
    AWS_PROFILE: 'dev',
    GITHUB_TOKEN: 't',
    ANU_API_KEY: 'k',
    ANU_SHELL_INCLUDE_ONLY: 'PATH, HOME, ANU_API_KEY, *_PROFILE',
  });
  expect(Object.keys(env).sort()).toEqual(['AWS_PROFILE', 'HOME', 'PATH']);
  expect(env.ANU_API_KEY).toBeUndefined();
  expect(env.GITHUB_TOKEN).toBeUndefined();
});

test('bash tool honours a model-set timeout_s and clamps it in the ledger', async () => {
  const root = makeRepo({});
  const ctx = makeCtx(root);
  const slow = await bashTool.run({ cmd: 'sleep 5', timeout_s: 1 }, ctx);
  expect(slow).toContain('timed out');
  const fast = await bashTool.run({ cmd: 'echo hi', timeout_s: 999_999, description: 'Print a greeting' }, ctx);
  expect(fast).toStartWith('exit code 0');
  const recs = ctx.ledger.ofType('bash_timeout');
  expect(recs.length).toBeGreaterThanOrEqual(2);
  expect(recs[0]!.effective_ms).toBe(1000);
  expect(recs.at(-1)!.effective_ms).toBeLessThanOrEqual(1_800_000);
  const props = bashTool.schema.parameters.properties as Record<string, unknown>;
  expect(Object.keys(props)).toContain('timeout_s');
  expect(Object.keys(props)).toContain('description');
});

test('bash tool does not widen a configured shell timeout when the model asks for longer', async () => {
  const ctx = makeCtx(makeRepo({}), { shellTimeoutMs: 2000 });
  const out = await bashTool.run({ cmd: 'sleep 5', timeout_s: 999_999 }, ctx);
  expect(out).toContain('timed out');
  expect(ctx.ledger.ofType('bash_timeout').at(-1)!.effective_ms).toBe(2000);
});

test('bash tool reports the exit code', async () => {
  const out = await bashTool.run({ cmd: 'echo hi' }, makeCtx(makeRepo({})));
  expect(out).toBe('exit code 0\nhi\n');
});

test('bash tool blocks destructive commands unless approved', async () => {
  const root = makeRepo({});
  await expect(bashTool.run({ cmd: 'rm -rf src' }, makeCtx(root))).rejects.toThrow('destructive');
  const ok = await bashTool.run({ cmd: 'rm -rf nothing-here' }, makeCtx(root, { approveDestructive: async () => true }));
  expect(ok).toStartWith('exit code 0');
});

test('hostGit: only git with text filters, no redirection or other programs', () => {
  expect(hostGit('git diff HEAD -- a.py | head -50')).toBe(true);
  expect(hostGit('git status --short && git log --oneline -5')).toBe(true);
  expect(hostGit('git stash && python t.py && git stash pop')).toBe(false);
  expect(hostGit('git diff > out.txt')).toBe(false);
  expect(hostGit('cd sub && git diff')).toBe(false);
  expect(hostGit('git log -S"$(cat x)"')).toBe(false);
});

test('with ANU_EXEC, git-only commands run on the host with container paths mapped; others go through the prefix', async () => {
  const root = makeRepo({ 'a.txt': 'one\n' });
  const saved = process.env.ANU_EXEC;
  process.env.ANU_EXEC = 'echo CONTAINER -w /testbed';
  try {
    const ctx = makeCtx(root);
    const git = await bashTool.run({ cmd: 'git log --oneline -- /testbed/a.txt | wc -l' }, ctx);
    expect(git).toMatch(/^exit code 0\n\s*1\s*$/);
    expect(await bashTool.run({ cmd: 'ls' }, ctx)).toContain('CONTAINER');
  } finally {
    if (saved === undefined) delete process.env.ANU_EXEC;
    else process.env.ANU_EXEC = saved;
  }
});

test('a check piped through tail keeps the failing exit code', async () => {
  // cpp/meetup, java/sgf-parsing, rust/forth (heldout): `anu-test ... 2>&1 | tail -5` exited 0 while tests failed.
  const r = await runShell(pipefail('echo FAILED; exit 2 | tail -1; false | tail -1'), makeRepo({}), 10_000);
  expect(r.code).not.toBe(0);
  const ok = await runShell(pipefail('echo all good | tail -1'), makeRepo({}), 10_000);
  expect(ok.code).toBe(0);
});
