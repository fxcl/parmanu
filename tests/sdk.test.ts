import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ENV } from '../src/config/settings';
import { runRpc } from '../src/headless/rpc';
import { RequestRejectedError } from '../src/llm/client';
import { createSession, RpcClient } from '../src/sdk';
import { FakeLLM, call, say } from './helpers/fake-llm';
import { fixtureFiles, makeRepo } from './helpers/repo';

function place() {
  const root = makeRepo(fixtureFiles('js-add'));
  const home = mkdtempSync(join(tmpdir(), 'parmanu-sdk-'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  return { root, env };
}

/** An in-memory line pipe. */
function pipe() {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(s: string) {
      for (const l of s.split('\n')) if (l) queue.push(l);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *lines() {
      while (true) {
        while (queue.length) yield queue.shift()!;
        if (ended) return;
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
}

describe('sdk', () => {
  test('createSession answers in-process and streams events', async () => {
    const { root, env } = place();
    const s = await createSession({ cwd: root, env, model: 'fake-model', includeGlobal: false, makeLLM: () => new FakeLLM([say('sdk answer')]) });
    const types: string[] = [];
    s.subscribe((e) => types.push(String(e.type)));
    expect((await s.prompt('hi'))?.summary).toBe('sdk answer');
    expect(types).toContain('assistant');
    expect(s.state()).toMatchObject({ turns: 1, model: 'fake-model' });
    await s.close();
  });

  test('ANU_LIBINDEX=0 skips the library index and still answers', async () => {
    const { root, env } = place();
    const libDir = join(root, 'libindex-store');
    const s = await createSession({
      cwd: root,
      env: { ...env, ANU_LIBINDEX: '0', ANU_LIBINDEX_DIR: libDir },
      model: 'fake-model',
      includeGlobal: false,
      makeLLM: () => new FakeLLM([say('no index needed')]),
    });
    expect((await s.prompt('hi'))?.summary).toBe('no index needed');
    await s.close();
    const { existsSync } = await import('node:fs');
    expect(existsSync(libDir)).toBe(false);
  });

  test('createSession needs a model', async () => {
    const { root, env } = place();
    let err = '';
    await createSession({ cwd: root, env: { ...env, ANU_MODEL: '' }, includeGlobal: false }).catch((e) => (err = e.message));
    expect(err).toContain('no model');
  });

  test('RpcClient preserves the optional rejection detail through the server JSON response', async () => {
    const { root, env } = place();
    const toServer = pipe();
    const toClient = pipe();
    const server = runRpc({
      setup: {
        root, env, model: 'fake-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: undefined,
        includeGlobal: false, wallMs: 60_000,
        makeLLM: () => ({ async chat() { throw new RequestRejectedError('request rejected', 404, 'other', 'synthetic model is unavailable'); } }),
      },
      lines: toServer.lines(),
      out: (s) => toClient.push(s),
      err: () => {},
    }).finally(() => toClient.end());
    const client = new RpcClient({ write: (line) => toServer.push(line), lines: toClient.lines(), end: () => toServer.end() });
    try {
      await client.ready;
      const result = await client.prompt('hi');
      expect(result.status).toBe('infra_error');
      expect(result.detail).toBe('synthetic model is unavailable');
    } finally {
      await client.close();
      await server;
    }
  });

  test('RpcClient drives an rpc session and answers its questions', async () => {
    const { root, env } = place();
    const toServer = pipe();
    const toClient = pipe();
    const server = runRpc({
      setup: {
        root,
        env,
        model: 'fake-model',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: undefined,
        includeGlobal: false,
        wallMs: 60_000,
        permissionMode: 'default',
        makeLLM: () => new FakeLLM([call('bash', { cmd: 'node -v' }), say('done here')]),
      },
      lines: toServer.lines(),
      out: (s) => toClient.push(s),
      err: () => {},
    }).finally(() => toClient.end());
    const c = new RpcClient({ write: (l) => toServer.push(l), lines: toClient.lines(), end: () => toServer.end() });
    const asked: unknown[] = [];
    c.onAsk = (q) => {
      asked.push(q.kind);
      return 'yes';
    };
    expect(typeof (await c.ready)).toBe('string');
    expect((await c.prompt('run node -v')).summary).toBe('done here');
    expect(asked).toEqual(['tool']);
    expect(await c.state()).toMatchObject({ turns: 1, mode: 'default' });
    let err = '';
    await c.command('bogus').catch((e) => (err = e.message));
    expect(err).toBe('unknown command bogus');
    await c.close();
    expect(await server).toBe(0);
  });
});
