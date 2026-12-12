import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps, continueAgent, runAgent } from '../../src/agent/agent';
import type { SessionRecord } from '../../src/agent/session';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { AbortableLLM } from '../../src/llm/abortable';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';
import { FakeLLM, call, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

function setup(llm: LLM) {
  const root = makeRepo(fixtureFiles('js-add'));
  const dir = join(root, '.anu', 'runs', 'c1');
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const seen: SessionRecord[] = [];
  const deps: AgentDeps = {
    root,
    llm,
    profile: profileFor('fake-model'),
    asker: new HeadlessAsker(),
    ledger,
    wallMs: 120_000,
    includeGlobal: false,
    window: 32768,
    sessionPath: join(dir, 'session.jsonl'),
    chat: true,
    loop: null,
    restart: null,
    design: null,
    observe: (r) => seen.push(r),
  };
  return { root, ledger, deps, seen };
}

describe('chat mode', () => {
  test('a plain answer with nothing changed ends the turn; the next message continues the same session', async () => {
    const m = new FakeLLM([say('add is in math.js'), call('read', { path: 'math.js' }), say('it subtracts')]);
    const s = setup(m);
    const r1 = await runAgent(s.deps, 'where is add?');
    expect(r1.summary).toBe('add is in math.js');
    expect(m.requests).toHaveLength(1);

    const r2 = await continueAgent(s.deps, 'what does it do?');
    expect(r2.summary).toBe('it subtracts');
    const msgs = m.requests.at(-1)!.messages;
    expect(msgs.some((x) => x.role === 'user' && x.content.includes('where is add?'))).toBe(true);
    expect(msgs.some((x) => x.role === 'assistant' && x.content === 'add is in math.js')).toBe(true);
    expect(msgs.some((x) => x.role === 'user' && x.content === 'what does it do?')).toBe(true);
    expect(s.ledger.all().some((x) => x.t === 'run_start' && x.mode === 'continue')).toBe(true);
    expect(s.ledger.all().some((x) => x.t === 'user_message' && x.text === 'what does it do?')).toBe(true);
    expect(s.seen.some((r) => r.k === 'msg' && r.m.role === 'assistant' && r.m.content === 'it subtracts')).toBe(true);
  });

  test('current harness state is request-only, and the stored prefix stays stable across messages', async () => {
    const m = new FakeLLM([say('first answer'), say('second answer')]);
    const s = setup(m);
    await runAgent(s.deps, 'first question');
    const first = m.requests[0]!;
    expect(first.messages.at(-1)!.content).toContain('Harness context');
    expect(first.messages.slice(0, -1)).toHaveLength(2);

    await continueAgent(s.deps, 'second question');
    const second = m.requests[1]!;
    expect(second.messages.slice(0, 2)).toEqual(first.messages.slice(0, -1));
    expect(second.messages.at(-1)!.content).toContain('Harness context');
    expect(s.seen.some((r) => r.k === 'msg' && r.m.content.includes('Harness context'))).toBe(false);
  });

  test('an abort mid-request stops the turn, and the session continues afterwards', async () => {
    const hang: LLM = {
      chat: (req) => new Promise((_, rej) => req.signal?.addEventListener('abort', () => rej(new Error('aborted')))),
    };
    const llm = new AbortableLLM(hang);
    const s = setup(llm);
    const p = runAgent(s.deps, 'where is add?');
    setTimeout(() => llm.abort(), 200);
    const r = await p;
    expect(r.status).toBe('stopped');
    expect(s.ledger.all().some((x) => x.t === 'interrupted')).toBe(true);

    const r2 = await continueAgent({ ...s.deps, llm: new FakeLLM([say('hello again')]) }, 'are you there?');
    expect(r2.summary).toBe('hello again');
  });

  test('without chat, a plain answer does not end the run (the eval path is unchanged)', async () => {
    const m = new FakeLLM([say('add is in math.js'), call('finish', { summary: 'nothing to do' })]);
    const s = setup(m);
    await runAgent({ ...s.deps, chat: undefined }, 'where is add?');
    expect(m.requests.length).toBeGreaterThanOrEqual(2);
  });
});
