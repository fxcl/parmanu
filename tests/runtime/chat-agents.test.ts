import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { DEFAULT_ENV } from '../../src/config/settings';
import type { ChatRequest, LLM } from '../../src/llm/types';
import { type ChatEvent, ChatRuntime } from '../../src/runtime/chat';
import { FakeLLM, call, lastUser, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

/** The main chat's requests go to `main`, a subagent's to `sub`, so their order does not matter. */
function split(main: FakeLLM, sub: FakeLLM): LLM {
  const isSub = (req: ChatRequest) => req.messages.some((m) => m.role === 'system' && m.content.includes('You are a subagent'));
  return { chat: (req) => (isSub(req) ? sub.chat(req) : main.chat(req)) };
}

function runtime(llm: LLM) {
  const root = makeRepo(fixtureFiles('js-add'));
  const rt = new ChatRuntime({
    root,
    env: { ...DEFAULT_ENV, ANU_CTX: '32768', ANU_LIBINDEX: '0' },
    model: 'fake-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: undefined,
    asker: new HeadlessAsker(),
    includeGlobal: false,
    wallMs: 120_000,
    makeLLM: () => llm,
  });
  const events: ChatEvent[] = [];
  rt.subscribe((e) => events.push(e));
  return { rt, events, root };
}

const lastTool = (fake: FakeLLM, i: number) => fake.requests[i]!.messages.filter((m) => m.role === 'tool').at(-1)!.content;

describe('subagents and todos', () => {
  test('todo_write keeps the list in the run; a foreground task returns the subagent report, with only its tools', async () => {
    const main = new FakeLLM([
      call('todo_write', { todos: [{ content: 'Find add', status: 'in_progress', activeForm: 'Finding add' }] }),
      call('task', { description: 'Find add', prompt: 'Where is add defined?', subagent_type: 'explore' }),
      say('add is in math.js'),
    ]);
    const sub = new FakeLLM([call('read', { path: 'math.js' }), say('add is defined in math.js:1')]);
    const { rt, events, root } = runtime(split(main, sub));
    expect((await rt.prompt('where is add?'))?.summary).toBe('add is in math.js');
    expect(rt.todos()).toEqual([{ content: 'Find add', status: 'in_progress', activeForm: 'Finding add' }]);
    const runDir = join(root, '.anu', 'runs', rt.state().runId);
    expect(JSON.parse(readFileSync(join(runDir, 'todos.json'), 'utf8'))).toHaveLength(1);
    expect(lastTool(main, 2)).toBe('add is defined in math.js:1');
    expect(main.requests[1]!.messages.at(-1)!.content).toContain('Finding add');
    expect(sub.requests.flatMap((r) => r.messages).some((m) => m.content.includes('Finding add'))).toBe(false);
    const subTools = sub.requests[0]!.tools!.map((t) => t.name);
    expect(subTools).toContain('read');
    expect(subTools).not.toContain('task');
    expect(subTools).not.toContain('todo_write');
    expect(subTools).not.toContain('write');
    expect(existsSync(join(runDir, 'agents', 'explore-1', 'session.jsonl'))).toBe(true);
    const runs = events.filter((e) => e.t === 'agent').map((e) => (e as { run: { id: string; state: string } }).run);
    expect(runs.map((r) => [r.id, r.state])).toEqual([
      ['explore-1', 'running'],
      ['explore-1', 'done'],
    ]);
    expect(rt.agentList()[0]).toMatchObject({ id: 'explore-1', agent: 'explore', description: 'Find add', state: 'done' });
    expect(events.some((e) => e.t === 'todos')).toBe(true);
  });

  test('a background task returns at once; its report arrives as the next message', async () => {
    const main = new FakeLLM([
      call('task', { description: 'Count files', prompt: 'How many js files are there?', run_in_background: true }),
      say('started it'),
      say('there are 2'),
    ]);
    const sub = new FakeLLM([say('2 js files')]);
    const { rt } = runtime(split(main, sub));
    expect((await rt.prompt('count the files'))?.summary).toBe('started it');
    expect(lastTool(main, 1)).toStartWith('Started general-purpose-1 in the background (Count files).');
    for (let i = 0; i < 200 && main.requests.length < 3; i++) await Bun.sleep(10);
    while (rt.busy) await Bun.sleep(10);
    const report = lastUser(main.requests[2]!);
    expect(report).toContain('Background agent general-purpose-1 (Count files) finished. Its report:');
    expect(report).toContain('2 js files');
    expect(rt.agentList()[0]!.state).toBe('done');
  });

  test('a new session starts with no todos; stopAgent refuses an unknown id', async () => {
    const main = new FakeLLM([call('todo_write', { todos: [{ content: 'A', status: 'pending' }] }), say('ok')]);
    const { rt } = runtime(split(main, new FakeLLM([])));
    await rt.prompt('plan');
    expect(rt.todos()).toHaveLength(1);
    rt.newSession();
    expect(rt.todos()).toEqual([]);
    expect(rt.stopAgent('nope-1')).toBe(false);
    expect(rt.agents().map((a) => a.name)).toEqual(['general-purpose', 'explore']);
  });
});
