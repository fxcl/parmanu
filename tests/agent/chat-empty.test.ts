import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps, runAgent } from '../../src/agent/agent';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';
import { FakeLLM, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

let runs = 0;

function deps(llm: LLM): AgentDeps {
  const root = makeRepo(fixtureFiles('js-add'));
  const dir = join(root, '.anu', 'runs', `e${++runs}`);
  return {
    root,
    llm,
    profile: profileFor('fake-model'),
    asker: new HeadlessAsker(),
    ledger: new Ledger(join(dir, 'ledger.jsonl')),
    wallMs: 60_000,
    includeGlobal: false,
    window: 32768,
    sessionPath: join(dir, 'session.jsonl'),
    chat: true,
    loop: null,
    restart: null,
    design: null,
  };
}

describe('chat: a reply with no text', () => {
  test('is resent in place: no empty turn and no nudge enter the conversation, and the answer is the summary', async () => {
    const fake = new FakeLLM([say(''), say('the answer')]);
    const d = deps(fake);
    const res = await runAgent(d, 'what is in math.js?');
    expect(res.summary).toBe('the answer');
    // The resend saw the same conversation: no empty assistant turn, no "say it" nudge.
    expect(fake.requests[1]!.messages.some((m) => m.role === 'assistant' && m.content === '')).toBe(false);
    expect(fake.requests[1]!.messages.some((m) => m.content.includes('Your reply had no text'))).toBe(false);
    expect(d.ledger.ofType('empty_reply_retry')).toHaveLength(1);
  });

  test('two silent resends, then the named nudge, then the turn ends', async () => {
    const fake = new FakeLLM([say(''), say(''), say(''), say('')]);
    const d = deps(fake);
    const res = await runAgent(d, 'hi');
    expect(res.summary).toBe('done');
    expect(fake.remaining).toBe(0);
    expect(d.ledger.ofType('empty_reply_retry')).toHaveLength(2);
    // The third empty fell through to the old path, which nudged once.
    expect(fake.requests[3]!.messages.some((m) => m.content.includes('Your reply had no text'))).toBe(true);
  });

  test('a truncated empty reply keeps its output-limit nudge instead of a silent resend', async () => {
    const d = deps(new FakeLLM([{ content: '', truncated: true }, say('the answer')]));
    const res = await runAgent(d, 'hi');
    expect(res.summary).toBe('the answer');
    expect(d.ledger.ofType('empty_reply_retry')).toHaveLength(0);
  });
});
