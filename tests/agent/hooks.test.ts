import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps, continueAgent, runAgent } from '../../src/agent/agent';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';
import type { Tool } from '../../src/tools/types';
import { FakeLLM, call, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

const RULES = { ...fixtureFiles('js-add'), 'AGENTS.md': '# Rules\nRULE-XYZ\n' };

let runs = 0;

/** Pass the same root to compare two runs: the system prompt names the repo's AGENTS.md path. */
function deps(llm: LLM, extra: Partial<AgentDeps> = {}, root = makeRepo(RULES)): AgentDeps {
  const dir = join(root, '.anu', 'runs', `r${++runs}`);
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
    ...extra,
  };
}

const echo: Tool = {
  readOnly: true,
  schema: { name: 'echo', description: 'Echo text back.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  async run(args) {
    return `echo: ${String(args.text)}`;
  },
};

describe('agent chat hooks', () => {
  test('an extra tool is offered after the built-in ones and runs', async () => {
    const fake = new FakeLLM([call('echo', { text: 'hi' }), say('done')]);
    await runAgent(deps(fake, { extraTools: [echo] }), 'say hi');
    const names = fake.requests[0].tools!.map((t) => t.name);
    expect(names.at(-1)).toBe('echo');
    expect(names).toContain('read');
    expect(fake.requests[1].messages.some((m) => m.role === 'tool' && m.content.includes('echo: hi'))).toBe(true);
  });

  test('without extra tools the schema list has no echo', async () => {
    const fake = new FakeLLM([say('done')]);
    await runAgent(deps(fake), 'say hi');
    expect(fake.requests[0].tools!.map((t) => t.name)).not.toContain('echo');
  });

  test('system.replace replaces the system prompt; system.append is added after it', async () => {
    const a = new FakeLLM([say('done')]);
    await runAgent(deps(a, { system: { replace: 'You are a pirate.' } }), 'hi');
    expect(a.requests[0].messages[0]).toEqual({ role: 'system', content: 'You are a pirate.' });

    const root = makeRepo(RULES);
    const base = new FakeLLM([say('done')]);
    await runAgent(deps(base, {}, root), 'hi');
    const b = new FakeLLM([say('done')]);
    await runAgent(deps(b, { system: { append: 'Always answer in French.' } }, root), 'hi');
    expect(b.requests[0].messages[0].content).toBe(`${base.requests[0].messages[0].content}\n\nAlways answer in French.`);

    const c = new FakeLLM([say('done')]);
    await runAgent(deps(c, { system: { replace: 'Short.', append: 'More.' } }), 'hi');
    expect(c.requests[0].messages[0].content).toBe('Short.\n\nMore.');
  });

  test('contextFiles: false leaves AGENTS.md out', async () => {
    const on = new FakeLLM([say('done')]);
    await runAgent(deps(on), 'hi');
    expect(on.requests[0].messages[0].content).toContain('RULE-XYZ');
    const off = new FakeLLM([say('done')]);
    await runAgent(deps(off, { contextFiles: false }), 'hi');
    expect(off.requests[0].messages[0].content).not.toContain('RULE-XYZ');
  });

  test('steer: queued messages go in after the step, before the next request', async () => {
    const queue = [['also print bye']];
    const fake = new FakeLLM([call('echo', { text: 'hi' }), say('done')]);
    await runAgent(deps(fake, { extraTools: [echo], steer: () => queue.shift() ?? [] }), 'say hi');
    const msgs = fake.requests[1].messages;
    const i = msgs.findIndex((m) => m.role === 'tool');
    expect(msgs[i + 1]).toEqual({ role: 'user', content: 'also print bye' });
    expect(fake.requests[0].messages.some((m) => m.content === 'also print bye')).toBe(false);
  });

  test('without steer nothing is added after the tool result', async () => {
    const fake = new FakeLLM([call('echo', { text: 'hi' }), say('done')]);
    await runAgent(deps(fake, { extraTools: [echo] }), 'say hi');
    const msgs = fake.requests[1].messages;
    expect(msgs.at(-2)!.role).toBe('tool');
    expect(msgs.at(-1)!.content).toContain('Harness context');
  });

  test('images go with the first message and with a continued message; without images no field is set', async () => {
    const png = { mime: 'image/png', data: 'iVBORw0K' };
    const fake = new FakeLLM([say('a cat'), say('a dog'), say('ok')]);
    const d = deps(fake);
    await runAgent(d, 'what is this?', [png]);
    expect(fake.requests[0].messages[1]!.images).toEqual([png]);
    await continueAgent(d, 'and this?', [png, png]);
    expect(fake.requests[1].messages.find((m) => m.content === 'and this?')).toEqual({ role: 'user', content: 'and this?', images: [png, png] });
    await continueAgent(d, 'thanks');
    expect(fake.requests[2].messages.find((m) => m.content === 'thanks')).toEqual({ role: 'user', content: 'thanks' });
  });
});
