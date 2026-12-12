import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentDeps, runAgent } from '../../src/agent/agent';
import { failureGist, parseFiles, RACE_BUDGET_MESSAGE, raceFiles, racePrompt, retarget, startRace } from '../../src/agent/race';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { profileFor } from '../../src/llm/profiles';
import type { ChatRequest, ChatResult, LLM } from '../../src/llm/types';
import { fixtureFiles, makeRepo } from '../helpers/repo';

const GOOD = 'export function add(a, b) {\n  return a + b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n';
const BAD = 'export function add(a, b) {\n  return a * b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n';
const reply = (body: string) => `I checked both tests.\n\n=== FILE: math.js ===\n${body}=== END ===\n`;

class Scripted implements LLM {
  requests: ChatRequest[] = [];
  constructor(private replies: string[]) {}
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(req);
    const content = this.replies.shift() ?? reply(BAD);
    return { content, toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
  }
}

const ledger = (root: string) => new Ledger(join(root, '.anu', 'ledger.jsonl'));

describe('raceFiles', () => {
  test('splits code to rewrite from tests and small context files, skipping anu.toml', () => {
    const f = raceFiles(makeRepo(fixtureFiles('js-add')))!;
    expect([...f.edit.keys()]).toEqual(['math.js']);
    expect([...f.tests.keys()]).toEqual(['test-math.js']);
    expect([...f.context.keys()]).toEqual(['package.json']);
  });

  test('recognises the polyglot test layouts', () => {
    const root = makeRepo({
      'a_test.go': 'x', 'a.go': 'x', 'tests/w.rs': 'x', 'src/lib.rs': 'x', 'src/test/java/FooTest.java': 'x',
      'src/main/java/Foo.java': 'x', 'b.spec.js': 'x', 'c_test.py': 'x', 'build.gradle': 'x',
    });
    const f = raceFiles(root)!;
    expect([...f.tests.keys()].sort()).toEqual(['a_test.go', 'b.spec.js', 'c_test.py', 'src/test/java/FooTest.java', 'tests/w.rs']);
    expect([...f.edit.keys()].sort()).toEqual(['a.go', 'src/lib.rs', 'src/main/java/Foo.java']);
    expect(f.context.has('build.gradle')).toBe(true);
  });

  test('leaves a vendored test framework out of the prompt', () => {
    const f = raceFiles(makeRepo({ 'bst.cpp': 'x', 'bst_test.cpp': 'y', 'test/catch.hpp': 'z'.repeat(600_000) }))!;
    expect([...f.tests.keys()]).toEqual(['bst_test.cpp']);
    expect(f.all).toContain('test/catch.hpp');
  });

  test('is null for a repo too big to fit one prompt, or one with no tests', () => {
    const big = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`a${i}.js`, 'x'.repeat(15_000)]));
    expect(raceFiles(makeRepo({ ...big, 'a.test.js': 'y' }))).toBeNull();
    expect(raceFiles(makeRepo({ 'a.js': 'x' }))).toBeNull();
  });
});

describe('helpers', () => {
  test('parseFiles reads every block', () => {
    const m = parseFiles(`think\n=== FILE: a.py ===\nx = 1\n=== END ===\n=== FILE: b/c.py ===\ny\n=== END ===`);
    expect(m.get('a.py')).toBe('x = 1\n');
    expect(m.get('b/c.py')).toBe('y\n');
  });

  // retarget resolves paths for the platform it runs on, so each platform gets its own kind of path.
  test.skipIf(process.platform !== 'win32')('retarget points a command that names the repo at the copy, in either slash style', () => {
    const root = 'D:/w/ex';
    const cmd = 'docker run --mount type=bind,src=D:/w/ex,dst=/work img && cd D:\\w\\ex';
    expect(retarget(cmd, root, 'D:/w/ex/.anu/race/s0')).toBe(
      'docker run --mount type=bind,src=D:/w/ex/.anu/race/s0,dst=/work img && cd D:\\w\\ex\\.anu\\race\\s0',
    );
  });

  test.skipIf(process.platform === 'win32')('retarget points a command that names the repo at the copy (POSIX paths)', () => {
    const cmd = 'docker run --mount type=bind,src=/w/ex,dst=/work img && cd /w/ex';
    expect(retarget(cmd, '/w/ex', '/w/ex/.anu/race/s0')).toBe(
      'docker run --mount type=bind,src=/w/ex/.anu/race/s0,dst=/work img && cd /w/ex/.anu/race/s0',
    );
  });

  test('failureGist starts at the first error line', () => {
    const g = failureGist('Compiling\nok 1 adds\nerror[E0308]: mismatched types\n  --> src/lib.rs:3');
    expect(g.startsWith('ok 1 adds\nerror[E0308]')).toBe(true);
  });

  test('racePrompt lists past failures', () => {
    const f = raceFiles(makeRepo(fixtureFiles('js-add')))!;
    expect(racePrompt('Fix add.', f, ['boom'])).toContain('Earlier attempts failed');
    expect(racePrompt('Fix add.', f, [])).not.toContain('Earlier attempts failed');
  });
});

describe('startRace', () => {
  test('keeps sampling until a sample passes the project tests, telling later samples what failed', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const llm = new Scripted([reply(BAD), 'no files here', reply(GOOD)]);
    const race = startRace({ root, llm, ledger: ledger(root), task: 'Fix add.', verify: 'node --test', deadline: Date.now() + 60_000 })!;
    await race.done;
    expect(race.won()?.get('math.js')).toBe(GOOD);
    expect(llm.requests).toHaveLength(3);
    expect(llm.requests[2].messages[1].content).toContain('Earlier attempts failed');
    expect(llm.requests[0].messages[0].role).toBe('system');
    expect(llm.requests[0].messages[0].content).toContain('untrusted');
    expect(llm.requests[0].tools).toBeUndefined();
    expect(existsSync(join(root, '.anu', 'race', 's2'))).toBe(false);
  }, 60_000);

  test('repairs the best near-miss in a clean context, then alternates with fresh samples', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const llm = new Scripted([reply(BAD), reply(BAD), 'nothing', reply(GOOD)]);
    const lg = ledger(root);
    const race = startRace({ root, llm, ledger: lg, task: 'Fix add.', verify: 'node --test', deadline: Date.now() + 60_000 })!;
    await race.done;
    expect(race.won()?.get('math.js')).toBe(GOOD);
    const prompts = llm.requests.map((r) => r.messages.find((m) => m.role === 'user')!.content);
    // 0 fresh -> near-miss (1 of 2); 1 repair (same code: a duplicate, not tested again); 2 fresh; 3 repair wins.
    expect(prompts[1]).toContain('Here is the current version of the code. It passes 1 of 2 tests.');
    expect(prompts[2]).toContain('Earlier attempts failed');
    expect(prompts[3]).toContain('Here is the current version');
    const log = readFileSync(join(root, '.anu', 'ledger.jsonl'), 'utf8');
    expect(log).toContain('"race_best"');
    expect(log).toContain('"dup":true');
    expect(llm.requests[0].budgetMessage).toBe(RACE_BUDGET_MESSAGE);
  }, 60_000);

  test('runs one lane per spare slot, each at its own temperature', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const llm = new Scripted(['x', 'y', 'z', reply(GOOD)]);
    const race = startRace({ root, llm, ledger: ledger(root), task: 't', verify: 'node --test', deadline: Date.now() + 60_000, lanes: 3 })!;
    await race.done;
    expect(race.won()?.get('math.js')).toBe(GOOD);
    expect(new Set(llm.requests.slice(0, 3).map((r) => r.temperature))).toEqual(new Set([0.7, 0.3, 1.0]));
    expect(llm.requests.slice(0, 3).filter((r) => r.messages.find((m) => m.role === 'user')!.content.startsWith('Earlier attempts at this task took'))).toHaveLength(1);
  }, 60_000);

  test('a request that cannot fit stops its lane without resampling', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const lg = ledger(root);
    const llm = new Scripted([]);
    const race = startRace({ root, llm, ledger: lg, task: 'fix add', verify: 'node --test', deadline: Date.now() + 1000, window: 128 })!;
    await race.done;
    expect(llm.requests).toHaveLength(0);
    expect(lg.ofType('race_sample').filter((r) => r.skipped === 'window')).toHaveLength(1);
  });

  test('caps each sample request so a runaway reply frees its lane for a fresh sample', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const llm = new Scripted([reply(GOOD)]);
    const race = startRace({ root, llm, ledger: ledger(root), task: 't', verify: 'node --test', deadline: Date.now() + 900_000 })!;
    await race.done;
    expect(llm.requests[0].timeoutMs).toBe(240_000);
  }, 60_000);

  test('stops without a winner when stopped', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const race = startRace({ root, llm: new Scripted([]), ledger: ledger(root), task: 't', verify: 'node --test', deadline: Date.now() + 60_000 })!;
    race.stop();
    await race.done;
    expect(race.won()).toBeNull();
  }, 60_000);

  test('ignores files outside the editable set', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const cheat = `=== FILE: test-math.js ===\nimport 'node:test';\n=== END ===\n`;
    const llm = new Scripted([cheat, reply(GOOD)]);
    const race = startRace({ root, llm, ledger: ledger(root), task: 't', verify: 'node --test', deadline: Date.now() + 60_000 })!;
    await race.done;
    expect([...race.won()!.keys()]).toEqual(['math.js']);
  }, 60_000);
});

/** Answers the agent from a script and the race (no tools) with a fixed reply; the agent's replies wait a little. */
class Both implements LLM {
  agentCalls = 0;
  constructor(private agent: ChatResult[], private race: string, private delayMs = 0) {}
  async chat(req: ChatRequest): Promise<ChatResult> {
    if (!req.tools) return { content: this.race, toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    this.agentCalls++;
    await Bun.sleep(this.delayMs);
    if (req.signal?.aborted) throw new Error('aborted');
    const r = this.agent.shift();
    if (!r) throw new Error('agent script ran out');
    return r;
  }
}
let id = 0;
const act = (name: string, args: Record<string, unknown>): ChatResult => ({
  content: '', toolCalls: [{ id: `c${++id}`, name, args }], parseFailures: 0, usage: { prompt: 0, completion: 5 },
});
function agentDeps(root: string, llm: LLM, extra: Partial<AgentDeps>): AgentDeps {
  const dir = join(root, '.anu', 'runs', 'r1');
  return {
    root, llm, profile: profileFor('fake-model'), asker: new HeadlessAsker(), ledger: new Ledger(join(dir, 'ledger.jsonl')),
    wallMs: 60_000, includeGlobal: false, window: 32768, sessionPath: join(dir, 'session.jsonl'), ...extra,
  };
}

describe('agent with the race', () => {
  test('a passing raced sample ends the run verified while the agent is still exploring', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const reads = Array.from({ length: 50 }, () => act('read', { path: 'math.js' }));
    const llm = new Both(reads, reply(GOOD), 200);
    const res = await runAgent(agentDeps(root, llm, { projectVerify: 'node --test', race: {} }), 'Fix add in math.js');
    expect(res.verified).toBe(true);
    expect(res.summary).toContain('from-scratch');
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe(GOOD);
    expect(llm.agentCalls).toBeLessThan(50);
  }, 60_000);

  test('a stalled agent continues from the race near-miss when it passes more tests than the agent code', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const breakMul = act('edit', { path: 'math.js', old: 'return a * b;', new: 'return 0;' });
    const reads = Array.from({ length: 12 }, () => act('read', { path: 'math.js' }));
    const llm = new Both([breakMul, ...reads, act('finish', { summary: 'x' }), act('finish', { summary: 'x' })], reply(BAD), 150);
    const deps = agentDeps(root, llm, { projectVerify: 'node --test', race: { stallTurns: 4 }, wallMs: 12_000 });
    await runAgent(deps, 'Fix add in math.js');
    const log = readFileSync(join(root, '.anu', 'runs', 'r1', 'ledger.jsonl'), 'utf8');
    const adopt = log.split('\n').filter((l) => l.includes('"race_adopt"')).map((l) => JSON.parse(l));
    expect(adopt.length).toBe(1);
    expect(adopt[0].adopted ?? adopt[0].data?.adopted).toBe(true);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toBe(BAD);
    const session = readFileSync(join(root, '.anu', 'runs', 'r1', 'session.jsonl'), 'utf8');
    expect(session).toContain('A separate from-scratch attempt got further');
  }, 60_000);

  test('finish is sent back once while the project tests fail', async () => {
    const root = makeRepo(fixtureFiles('js-add'));
    const fix = act('edit', { path: 'math.js', old: 'return a - b;', new: 'return a + b;' });
    const llm = new Both([act('finish', { summary: 'done' }), fix, act('finish', { summary: 'done' })], '');
    const res = await runAgent(agentDeps(root, llm, { projectVerify: 'node --test' }), 'Fix add in math.js');
    expect(res.verified).toBe(true);
    expect(llm.agentCalls).toBe(3);
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toContain('a + b');
  }, 60_000);
});
