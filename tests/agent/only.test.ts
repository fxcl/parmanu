import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentDeps, runAgent } from '../../src/agent/agent';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { InfraError } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import { Session } from '../../src/agent/session';
import type { LLM } from '../../src/llm/types';
import { FakeLLM, call, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

let runs = 0;

function deps(llm: LLM, only?: string[]): AgentDeps {
  const root = makeRepo(fixtureFiles('js-add'));
  const dir = join(root, '.anu', 'runs', `o${++runs}`);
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
    ...(only ? { only } : {}),
  };
}

const names = (fake: FakeLLM) => fake.requests[0]!.tools!.map((t) => t.name);
const toolOut = (fake: FakeLLM, i: number) => fake.requests[i]!.messages.filter((m) => m.role === 'tool').at(-1)!.content;

describe('only', () => {
  test('a subagent sees and runs only its tools; finish stays; a call to another tool is refused', async () => {
    const fake = new FakeLLM([call('write', { path: 'new.js', content: 'x' }), say('ok')]);
    const d = deps(fake, ['read', 'grep']);
    await runAgent(d, 'look around');
    expect(names(fake)).toEqual(['read', 'grep', 'finish']);
    expect(toolOut(fake, 1)).toBe('This agent cannot use write. Its tools: read, grep, finish.');
    expect(existsSync(join(d.root, 'new.js'))).toBe(false);
  });

  test('a duplicate extra tool is offered once, under the built-in implementation, and warned once', async () => {
    const fake = new FakeLLM([call('read', { path: 'math.js' }), say('ok')]);
    const duplicate = { readOnly: true, schema: { name: 'read', description: 'duplicate', parameters: {} }, async run() { return 'wrong'; } };
    const d = { ...deps(fake), extraTools: [duplicate] };
    await runAgent(d, 'read math');
    expect(names(fake).filter((n) => n === 'read')).toHaveLength(1);
    expect(d.ledger.ofType('tool_duplicate')).toHaveLength(1);
    expect(toolOut(fake, 1)).toContain('function add');
  });

  test('numeric strings are accepted where the tool implementation coerces them', async () => {
    const fake = new FakeLLM([call('read', { path: 'math.js', offset: '2', limit: '1' }), say('ok')]);
    await runAgent(deps(fake), 'read one line');
    const result = fake.requests[1]!.messages.find((m) => m.role === 'tool')!;
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('return a - b;');
  });

  test('missing required arguments are refused before execution and marked as a tool error', async () => {
    const fake = new FakeLLM([call('read', {}), say('done')]);
    await runAgent(deps(fake), 'read nothing');
    const result = fake.requests[1]!.messages.find((m) => m.role === 'tool')!;
    expect(result.isError).toBe(true);
    expect(result.content).toContain('path');
    expect(result.content).toContain('required');
  });

  test('an interrupted tool stops the batch and preserves its paired history', async () => {
    const { Interrupted } = await import('../../src/llm/abortable');
    const fake = new FakeLLM([{ toolCalls: [
      { id: 'a', name: 'interrupt', args: {} }, { id: 'b', name: 'write', args: { path: 'not-run', content: 'x' } },
    ] }, say('unexpected')]);
    const d = { ...deps(fake), extraTools: [{ readOnly: true, schema: { name: 'interrupt', description: '', parameters: {} }, async run() { throw new Interrupted(); } }] };
    expect((await runAgent(d, 'stop')).status).toBe('stopped');
    expect(existsSync(join(d.root, 'not-run'))).toBe(false);
    expect(Session.load(d.sessionPath).messages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, m.isError])).toEqual([['a', true], ['b', true]]);
  });

  test('finish is validated like any other tool', async () => {
    const fake = new FakeLLM([call('finish', {}), say('done')]);
    await runAgent(deps(fake), 'finish without a summary');
    const result = fake.requests[1]!.messages.find((m) => m.role === 'tool')!;
    expect(result.isError).toBe(true);
    expect(result.content).toContain('summary');
    expect(result.content).toContain('required');
  });

  test('a file written before an interrupt is persisted for later recovery policies', async () => {
    const { Interrupted } = await import('../../src/llm/abortable');
    const fake = new FakeLLM([{ toolCalls: [
      { id: 'w', name: 'write', args: { path: 'helper.js', content: 'x\n' } },
      { id: 'i', name: 'interrupt', args: {} },
    ] }]);
    const extraTools = [{ readOnly: true, schema: { name: 'interrupt', description: '', parameters: {} }, async run() { throw new Interrupted(); } }];
    const d = { ...deps(fake), extraTools };
    await runAgent(d, 'stop after writing');
    expect(Session.load(d.sessionPath).state.written).toEqual(['helper.js']);
  });

  test('a failed tool batch still records a result for every call, including calls never run', async () => {
    const fake = new FakeLLM([{ toolCalls: [
      { id: 'boom', name: 'explode', args: {} },
      { id: 'later', name: 'never', args: {} },
    ] }]);
    const extraTools = [
      { readOnly: true, schema: { name: 'explode', description: 'fail', parameters: { type: 'object' } }, async run() { throw new InfraError('boom'); } },
      { readOnly: true, schema: { name: 'never', description: 'never', parameters: { type: 'object' } }, async run() { return 'wrong'; } },
    ];
    const d = { ...deps(fake), extraTools };
    const res = await runAgent(d, 'fail');
    expect(res.status).toBe('infra_error');
    const saved = Session.load(d.sessionPath);
    const results = saved.messages.filter((m) => m.role === 'tool');
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ isError: true, content: expect.stringContaining('boom') });
    expect(results[1]).toMatchObject({ isError: true, content: expect.stringContaining('Not run') });
  });

  test('bash brings set_check and baseline; without only every tool is offered', async () => {
    const a = new FakeLLM([say('ok')]);
    await runAgent(deps(a, ['bash']), 'x');
    expect(names(a)).toEqual(['bash', 'set_check', 'baseline', 'finish']);
    const b = new FakeLLM([say('ok')]);
    await runAgent(deps(b), 'x');
    expect(names(b)).toContain('write');
    expect(names(b)).toContain('note');
  });
});
