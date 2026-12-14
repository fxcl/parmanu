import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpAsker, acpMcpServers, runAcp, toolKind } from '../../src/acp/acp';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { SessionSetup } from '../../src/session/build';
import { FakeLLM, call, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

type Frame = Record<string, any>;

/** A pushable line source: the test is the ACP client. */
class Lines implements AsyncIterable<string> {
  private q: string[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  push(s: string) {
    this.q.push(s);
    this.waiter?.();
  }

  close() {
    this.closed = true;
    this.waiter?.();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.q.length) {
        yield this.q.shift()!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((r) => {
        this.waiter = r;
      });
    }
  }
}

function setup(fake: FakeLLM): { lines: Lines; frames: Frame[]; done: Promise<number>; root: string } {
  const root = makeRepo(fixtureFiles('js-add'));
  const home = mkdtempSync(join(tmpdir(), 'parmanu-acp-'));
  const env = { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  const setupObj: SessionSetup = {
    root,
    env,
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    includeGlobal: false,
    wallMs: 60_000,
    makeLLM: () => fake,
  };
  const lines = new Lines();
  const frames: Frame[] = [];
  const done = runAcp({
    setup: setupObj,
    lines,
    out: (s) => {
      for (const l of s.split('\n')) if (l.trim()) frames.push(JSON.parse(l));
    },
    err: () => {},
  });
  const send = (f: Frame) => lines.push(JSON.stringify(f));
  return { lines: Object.assign(lines, { send }), frames, done, root } as any;
}

async function waitFor(frames: Frame[], pred: (f: Frame) => boolean, what: string): Promise<Frame> {
  const t0 = Date.now();
  for (;;) {
    const f = frames.find(pred);
    if (f) return f;
    if (Date.now() - t0 > 20_000) throw new Error(`timed out waiting for ${what}; got: ${JSON.stringify(frames).slice(0, 600)}`);
    await Bun.sleep(10);
  }
}

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: '2.0', id, method, params });

describe('acpMcpServers', () => {
  const one = (server: Frame) => acpMcpServers([server]);

  test('accepts a clean stdio server and a dotted name', () => {
    const [s] = one({ name: 'docs.lookup', command: 'npx', args: ['-y', 'x'], env: { TOKEN: 't' } });
    expect(s).toMatchObject({ name: 'docs.lookup', type: 'stdio', env: { TOKEN: 't' } });
    const [h] = one({ name: 'web', url: 'https://mcp.example/sse', headers: [{ name: 'authorization', value: 'Bearer t' }] });
    expect(h).toMatchObject({ name: 'web', type: 'http', headers: { authorization: 'Bearer t' } });
  });

  test('rejects a CR or LF in a header value and a non-token header name', () => {
    expect(() => one({ name: 'web', url: 'https://x/', headers: { 'x-a': 'v\r\nX-Evil: 1' } })).toThrow(/CR or LF/);
    expect(() => one({ name: 'web', url: 'https://x/', headers: { 'bad name': 'v' } })).toThrow(/valid header name/);
    expect(() => one({ name: 's', command: 'c', env: { A: 'a\0b' } })).toThrow(/NUL/);
  });

  test('rejects urls with credentials, a fragment, or a non-http scheme', () => {
    expect(() => one({ name: 'web', url: 'https://user:pass@x/' })).toThrow(/credentials/);
    expect(() => one({ name: 'web', url: 'https://x/#frag' })).toThrow(/credentials/);
    expect(() => one({ name: 'web', url: 'file:///etc/passwd' })).toThrow(/http or https/);
    expect(() => one({ name: 'web', url: 'not a url' })).toThrow(/invalid url/);
  });

  test('rejects more than 64 servers', () => {
    const many = Array.from({ length: 65 }, (_, i) => ({ name: `s${i}`, command: 'c' }));
    expect(() => acpMcpServers(many)).toThrow(/64/);
  });
});

describe('acp', () => {
  test('initialize, session/new, prompt streams text and ends the turn; load replays without executing', async () => {
    const fake = new FakeLLM([say('hello from acp')]);
    const h = setup(fake) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }));
    const init = await waitFor(h.frames, (f) => f.id === 1, 'initialize result');
    expect(init.result.protocolVersion).toBe(1);
    expect(init.result.agentCapabilities.loadSession).toBe(true);
    h.lines.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    h.lines.send(rpc(2, 'session/new', { cwd: h.root }));
    const created = await waitFor(h.frames, (f) => f.id === 2, 'session/new result');
    const sessionId = created.result.sessionId as string;
    expect(typeof sessionId).toBe('string');
    expect(created.result.modes.availableModes.map((m: Frame) => m.id)).toContain('plan');

    h.lines.send(rpc(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] }));
    const chunk = await waitFor(
      h.frames,
      (f) => f.method === 'session/update' && f.params.update.sessionUpdate === 'agent_message_chunk',
      'agent_message_chunk',
    );
    expect(JSON.stringify(chunk)).toContain('hello from acp');
    const prompted = await waitFor(h.frames, (f) => f.id === 3, 'prompt result');
    expect(prompted.result.stopReason).toBe('end_turn');
    expect(fake.remaining).toBe(0);

    const before = h.frames.length;
    h.lines.send(rpc(4, 'session/load', { sessionId, cwd: h.root }));
    const loaded = await waitFor(h.frames, (f) => f.id === 4, 'load result');
    expect(loaded.error).toBeUndefined();
    const replayed: Frame[] = h.frames.slice(before);
    expect(replayed.some((f) => f.method === 'session/update' && f.params.update.sessionUpdate === 'user_message_chunk')).toBe(true);
    expect(replayed.some((f) => f.method === 'session/update' && JSON.stringify(f).includes('hello from acp'))).toBe(true);
    expect(fake.remaining).toBe(0); // replay executed nothing

    h.lines.close();
    await h.done;
  }, 60_000);

  test('an unknown method and a missing session get JSON-RPC errors, not a crash', async () => {
    const h = setup(new FakeLLM([])) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1 }));
    await waitFor(h.frames, (f) => f.id === 1, 'initialize');
    h.lines.send(rpc(2, 'session/dance', {}));
    expect((await waitFor(h.frames, (f) => f.id === 2, 'method error')).error.code).toBe(-32601);
    h.lines.send(rpc(3, 'session/prompt', { sessionId: 'nope', prompt: [{ type: 'text', text: 'hi' }] }));
    expect((await waitFor(h.frames, (f) => f.id === 3, 'session error')).error.code).toBe(-32602);
    h.lines.close();
    await h.done;
  }, 60_000);

  test('an unexpected error reaches the client as fixed wording, the detail kept off the protocol', async () => {
    const h = setup(new FakeLLM([])) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1 }));
    await waitFor(h.frames, (f) => f.id === 1, 'initialize');
    // A run directory whose session file is a directory makes the load's read fail in a way no
    // AcpError describes: the client must get fixed wording, not the raw file-system error.
    mkdirSync(join(h.root, '.anu', 'runs', '20260101T000000-abcd', 'session.jsonl'), { recursive: true });
    h.lines.send(rpc(2, 'session/load', { sessionId: '20260101T000000-abcd', cwd: h.root }));
    const r = await waitFor(h.frames, (f) => f.id === 2, 'load error');
    expect(r.error).toEqual({ code: -32603, message: 'parmanu could not complete the request.' });
    h.lines.close();
    await h.done;
  }, 60_000);

  test('session/cancel stops a running prompt with a cancelled stop reason', async () => {
    const hanging = {
      async chat(req: { signal?: AbortSignal }) {
        return new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    };
    const h = setup(hanging as any) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1 }));
    await waitFor(h.frames, (f) => f.id === 1, 'initialize');
    h.lines.send(rpc(2, 'session/new', { cwd: h.root }));
    const sessionId = (await waitFor(h.frames, (f) => f.id === 2, 'session/new')).result.sessionId as string;
    h.lines.send(rpc(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] }));
    await Bun.sleep(200);
    h.lines.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    const prompted = await waitFor(h.frames, (f) => f.id === 3, 'cancelled prompt result');
    expect(prompted.result.stopReason).toBe('cancelled');
    h.lines.close();
    await h.done;
  }, 60_000);

  test('session/cancel during a permission request refuses it and ends the prompt', async () => {
    const fake = new FakeLLM([call('bash', { cmd: 'rm -rf build' }), say('done')]);
    const h = setup(fake) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1 }));
    await waitFor(h.frames, (f) => f.id === 1, 'initialize');
    h.lines.send(rpc(2, 'session/new', { cwd: h.root }));
    const sessionId = (await waitFor(h.frames, (f) => f.id === 2, 'session/new')).result.sessionId as string;
    h.lines.send(rpc(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'clean up' }] }));
    await waitFor(h.frames, (f) => f.method === 'session/request_permission', 'permission request');
    h.lines.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    const prompted = await waitFor(h.frames, (f) => f.id === 3, 'cancelled prompt result');
    expect(prompted.result.stopReason).toBe('cancelled');
    h.lines.close();
    await h.done;
  }, 60_000);

  test('closing stdin during a permission request still ends startup teardown', async () => {
    const fake = new FakeLLM([call('bash', { cmd: 'rm -rf build' }), say('done')]);
    const h = setup(fake) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1 }));
    await waitFor(h.frames, (f) => f.id === 1, 'initialize');
    h.lines.send(rpc(2, 'session/new', { cwd: h.root }));
    const sessionId = (await waitFor(h.frames, (f) => f.id === 2, 'session/new')).result.sessionId as string;
    h.lines.send(rpc(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'clean up' }] }));
    await waitFor(h.frames, (f) => f.method === 'session/request_permission', 'permission request');
    h.lines.close();
    const code = await Promise.race([h.done, Bun.sleep(15_000).then(() => 'hung')]);
    expect(code).toBe(0);
  }, 60_000);

  test('a second prompt on a busy session is rejected as busy, and a bogus load id never reaches the filesystem', async () => {
    const hanging = {
      async chat(req: { signal?: AbortSignal }) {
        return new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    };
    const h = setup(hanging as any) as any;
    h.lines.send(rpc(1, 'initialize', { protocolVersion: 1 }));
    await waitFor(h.frames, (f) => f.id === 1, 'initialize');
    h.lines.send(rpc(2, 'session/new', { cwd: h.root }));
    const sessionId = (await waitFor(h.frames, (f) => f.id === 2, 'session/new')).result.sessionId as string;
    h.lines.send(rpc(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] }));
    await Bun.sleep(200);
    h.lines.send(rpc(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'again' }] }));
    const busy = await waitFor(h.frames, (f) => f.id === 4, 'busy prompt result');
    expect(busy.error.code).toBe(-32602);
    expect(busy.error.message).toContain('busy');
    h.lines.send(rpc(5, 'session/load', { sessionId: '../outside' }));
    const bad = await waitFor(h.frames, (f) => f.id === 5, 'invalid load result');
    expect(bad.error.code).toBe(-32602);
    expect(bad.error.message).toContain('invalid session id');
    h.lines.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    const prompted = await waitFor(h.frames, (f) => f.id === 3, 'cancelled prompt result');
    expect(prompted.result.stopReason).toBe('cancelled');
    h.lines.close();
    await h.done;
  }, 60_000);
});

describe('AcpAsker', () => {
  test('allow-once, reject and editor errors map onto tool answers; unanswered means refused', async () => {
    const sent: Frame[] = [];
    const asker = new AcpAsker((f) => sent.push(f), () => 'sess-1');
    const p1 = asker.approveTool!({ tool: 'Bash', detail: 'ls', always: 'Bash(ls)' });
    const req1 = sent.at(-1)!;
    expect(req1.method).toBe('session/request_permission');
    expect(req1.params.toolCall.kind).toBe('execute');
    expect(req1.params.options.map((o: Frame) => o.optionId)).toEqual(['allow-once', 'allow-always', 'reject-once']);
    asker.handle({ jsonrpc: '2.0', id: req1.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
    expect(await p1).toBe('yes');

    const p2 = asker.approveTool!({ tool: 'Read', detail: 'a.ts' });
    const req2 = sent.at(-1)!;
    expect(req2.params.options).toHaveLength(2);
    asker.handle({ jsonrpc: '2.0', id: req2.id, error: { code: -32601, message: 'method not found' } });
    expect(await p2).toEqual({ no: expect.stringContaining('did not answer') });

    const p3 = asker.approveDestructive('rm -rf build');
    asker.cancelAll();
    expect(await p3).toBe(false);
  });

  test('two sessions waiting at once never share a request id, and an answer settles only its own ask', async () => {
    const sent1: Frame[] = [];
    const sent2: Frame[] = [];
    const a1 = new AcpAsker((f) => sent1.push(f), () => 'sess-1');
    const a2 = new AcpAsker((f) => sent2.push(f), () => 'sess-2');
    const p1 = a1.approveTool!({ tool: 'Bash', detail: 'ls' });
    const p2 = a2.approveTool!({ tool: 'Bash', detail: 'pwd' });
    const id1 = sent1.at(-1)!.id;
    const id2 = sent2.at(-1)!.id;
    expect(id1).not.toBe(id2);
    // Session 2's answer must not reach session 1's asker, and session 1's ask stays unanswered until its own.
    expect(a1.handle({ jsonrpc: '2.0', id: id2, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } })).toBe(false);
    expect(await Promise.race([p1, Bun.sleep(20).then(() => 'pending' as const)])).toBe('pending');
    // Session 2's own asker still settles its ask; session 1's stays refused only via cancel.
    expect(a2.handle({ jsonrpc: '2.0', id: id2, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } })).toBe(true);
    expect(await p2).toBe('yes');
    a1.cancelAll();
    expect(await p1).toEqual({ no: expect.stringContaining('session ended') });
  });
});

describe('acpMcpServers / toolKind', () => {
  test('stdio and http session servers convert; malformed input is a protocol error', () => {
    expect(acpMcpServers([{ name: 'docs', command: 'node', args: ['s.js'], env: [{ name: 'K', value: 'v' }] }])).toEqual([
      { name: 'docs', type: 'stdio', command: 'node', args: ['s.js'], env: { K: 'v' }, source: 'acp session' },
    ]);
    expect(acpMcpServers([{ name: 'web', url: 'https://x/mcp', headers: [{ name: 'A', value: 'b' }] }])).toEqual([
      { name: 'web', type: 'http', url: 'https://x/mcp', headers: { A: 'b' }, source: 'acp session' },
    ]);
    expect(() => acpMcpServers([{ name: 'bad name', command: 'x' }])).toThrow('may only use letters');
    expect(() => acpMcpServers([{ name: 'x' }])).toThrow('needs a command or a url');
    expect(toolKind('Bash')).toBe('execute');
    expect(toolKind('Read')).toBe('read');
    expect(toolKind('mcp__a__b')).toBe('other');
  });
});
