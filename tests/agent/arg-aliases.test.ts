import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type AgentDeps, runAgent } from '../../src/agent/agent';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';
import { FakeLLM, call, say } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

let runs = 0;

function deps(llm: LLM, extra: Partial<AgentDeps> = {}): AgentDeps {
  const root = makeRepo(fixtureFiles('js-add'));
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

const toolReplies = (fake: FakeLLM) =>
  fake.requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => m.content);

describe('argument aliases', () => {
  test('bash called with "command" runs the command instead of failing on the missing "cmd"', async () => {
    const fake = new FakeLLM([call('bash', { command: 'echo alias-ok', description: 'echo test' }), say('done')]);
    await runAgent(deps(fake), 'run echo');
    expect(toolReplies(fake)[0]).toContain('alias-ok');
    expect(toolReplies(fake)[0]).not.toContain('missing required argument');
  });

  test('"cmd" wins when the call carries both names', async () => {
    const fake = new FakeLLM([call('bash', { cmd: 'echo canonical', command: 'echo shadowed' }), say('done')]);
    await runAgent(deps(fake), 'run echo');
    expect(toolReplies(fake)[0]).toContain('canonical');
    expect(toolReplies(fake)[0]).not.toContain('shadowed');
  });

  test('the permission check sees the command under the name it reads, "cmd"', async () => {
    const fake = new FakeLLM([call('bash', { command: 'echo seen' }), say('done')]);
    const seen: Array<Record<string, unknown>> = [];
    await runAgent(
      deps(fake, {
        permit: async (_name, args) => {
          seen.push(args);
          return null;
        },
      }),
      'run echo',
    );
    expect(seen[0]?.cmd).toBe('echo seen');
  });

  test('a numeric argument written as a string reaches the tool as a number', async () => {
    const fake = new FakeLLM([call('bash', { cmd: 'echo timed', description: 'echo test', timeout_s: '5' }), say('done')]);
    const d = deps(fake);
    await runAgent(d, 'run echo');
    expect(toolReplies(fake)[0]).toContain('timed');
    // bash only honors a numeric timeout_s; the ledger record proves the coerced value arrived as a number.
    expect(d.ledger.ofType('bash_timeout')).toEqual([expect.objectContaining({ requested_s: 5 })]);
  });

  test('a boolean argument written as a string reaches the tool as a boolean', async () => {
    const fake = new FakeLLM([call('grep', { pattern: 'RETURN', path: 'math.js', ignore_case: 'true' }), say('done')]);
    await runAgent(deps(fake), 'find return');
    expect(toolReplies(fake)[0]).toContain('return a - b;');
    expect(toolReplies(fake)[0]).not.toContain('must be boolean');
  });

  test('a numeric argument that does not parse is still rejected by name', async () => {
    const fake = new FakeLLM([call('bash', { cmd: 'echo never', description: 'echo test', timeout_s: 'soon' }), say('done')]);
    await runAgent(deps(fake), 'run echo');
    expect(toolReplies(fake)[0]).toContain('argument "timeout_s" must be integer');
  });

  test('alias and scalar coercions are ledgered by name and type, never by value', async () => {
    const fake = new FakeLLM([call('bash', { command: 'echo ledger-secret-shape', description: 'echo test', timeout_s: '5' }), say('done')]);
    const d = deps(fake);
    await runAgent(d, 'run echo');
    const recs = d.ledger.ofType('arg_coerced');
    expect(recs).toHaveLength(1);
    expect(recs[0]).toEqual(expect.objectContaining({ tool: 'bash' }));
    expect(recs[0]!.adjustments).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'alias', from: 'command', to: 'cmd' }),
      expect.objectContaining({ kind: 'coerce', from: 'timeout_s', to: 'timeout_s', fromType: 'string', toType: 'number' }),
    ]));
    expect(JSON.stringify(recs)).not.toContain('ledger-secret-shape');
  });

  test('boolean "false" and case/whitespace variants coerce (false stays false, " TRUE " matches)', async () => {
    const off = new FakeLLM([call('grep', { pattern: 'RETURN', path: 'math.js', ignore_case: ' FALSE ' }), say('done')]);
    await runAgent(deps(off), 'find return');
    expect(toolReplies(off)[0]).not.toContain('must be boolean');
    expect(toolReplies(off)[0]).not.toContain('return a - b;');
    const on = new FakeLLM([call('grep', { pattern: 'RETURN', path: 'math.js', ignore_case: ' TRUE ' }), say('done')]);
    await runAgent(deps(on), 'find return');
    expect(toolReplies(on)[0]).toContain('return a - b;');
  });

  test('a float written as a string reaches a number argument as a number', async () => {
    const show = {
      readOnly: true,
      schema: { name: 'echo_number', description: 'Echo a number back with its type.', parameters: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] } },
      async run(args: Record<string, unknown>) {
        return `${typeof args.value}:${String(args.value)}`;
      },
    };
    const fake = new FakeLLM([call('echo_number', { value: '2.5' }), say('done')]);
    await runAgent(deps(fake, { extraTools: [show] }), 'show 2.5');
    expect(toolReplies(fake)[0]).toBe('number:2.5');
  });

  test('a boolean string that does not parse is still rejected by name', async () => {
    const fake = new FakeLLM([call('grep', { pattern: 'RETURN', path: 'math.js', ignore_case: 'yes' }), say('done')]);
    await runAgent(deps(fake), 'find return');
    expect(toolReplies(fake)[0]).toContain('argument "ignore_case" must be boolean');
  });

  test('an array argument written as a string is still rejected by name', async () => {
    const show = {
      readOnly: true,
      schema: { name: 'echo_tags', description: 'Echo tags back.', parameters: { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } }, required: ['tags'] } },
      async run(args: Record<string, unknown>) {
        return `tags: ${JSON.stringify(args.tags)}`;
      },
    };
    const fake = new FakeLLM([call('echo_tags', { tags: 'a,b' }), say('done')]);
    await runAgent(deps(fake, { extraTools: [show] }), 'show tags');
    expect(toolReplies(fake)[0]).toContain('argument "tags" must be array');
  });

  test('set_check called with "command" takes the alias like bash does, and permit sees "cmd"', async () => {
    const fake = new FakeLLM([call('set_check', { command: 'true' }), say('done')]);
    const seen: Array<Record<string, unknown>> = [];
    await runAgent(
      deps(fake, {
        permit: async (_name, args) => {
          seen.push(args);
          return null;
        },
      }),
      'check true',
    );
    expect(toolReplies(fake)[0]).toContain('Check registered: `true`');
    expect(seen[0]?.cmd).toBe('true');
  });

  test('a tool that asks for "text" does not take the alias: only a schema requiring "cmd" does', async () => {
    const echo = {
      readOnly: true,
      schema: { name: 'echo_text', description: 'Echo text back.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
      async run(args: Record<string, unknown>) {
        return `echo: ${String(args.text)}`;
      },
    };
    const fake = new FakeLLM([call('echo_text', { command: 'hi' }), say('done')]);
    await runAgent(deps(fake, { extraTools: [echo] }), 'say hi');
    expect(toolReplies(fake)[0]).toBe('Tool echo_text: missing required argument "text".');
  });
});
