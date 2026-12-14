import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AgentDeps, DEFAULT_THINK, policiesFromEnv, resumeAgent, runAgent, thinkFromEnv } from '../../src/agent/agent';
import { newState } from '../../src/agent/state';
import { adaptiveThinkFromEnv } from '../../src/agent/loop';
import { Session } from '../../src/agent/session';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { ContextOverflowError, InfraError, RequestRejectedError } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import type { ChatRequest, ChatResult, LLM, ToolCall } from '../../src/llm/types';
import { fixtureFiles, makeRepo } from '../helpers/repo';
import { DESIGN_SYSTEM } from '../../src/agent/design';

let n = 0;
/** 'infra' and 'overflow': the request fails, with the harness's error for a broken server and for a prompt too long. */
type Reply = Partial<ChatResult> | 'infra' | 'overflow';
/** One reply with several tool calls, the way the agent loop expects the model to batch independent work. */
const calls = (...cs: Array<[string, Record<string, unknown>]>): Reply => ({
  toolCalls: cs.map(([name, args]): ToolCall => ({ id: `t${++n}`, name, args })),
});

/**
 * A scripted model. Compaction requests are answered on the side with a handover note, so a script doesn't have to
 * know when compaction fires. Usage is reported as 0 so the session falls back to its own estimates.
 */
class Model implements LLM {
  requests: ChatRequest[] = [];
  compactions = 0;
  /** Whether the previous request was one half of a compaction, so a split pair counts as one compaction. */
  private lastWasCompaction = false;
  loopNotes = 0;
  designCalls = 0;
  designReply = 'REJECTED: add subtracts its arguments\nA: add returns the sum a + b of its two arguments\nB: add folds over an argument list';
  constructor(private script: Reply[]) {}
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(structuredClone(req));
    const last = req.messages.at(-1);
    const base = { content: '', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    if (last?.role === 'user' && last.content.startsWith('Your context is nearly full')) {
      this.compactions++;
      this.lastWasCompaction = true;
      expect(req.think).toBe(false);
      return { ...base, content: '## Task status\nadd() subtracts; fix in math.js line 2.\n## Next steps\nEdit math.js.' };
    }
    // The second half of a split compaction: answering it is part of the same compaction, not another one,
    // unless it is the only half asked for, in which case it is the compaction.
    if (last?.role === 'user' && last.content.startsWith('Summarize the beginning of the current user task')) {
      if (!this.lastWasCompaction) this.compactions++;
      this.lastWasCompaction = true;
      expect(req.think).toBe(false);
      return { ...base, content: '## Original request\nFix add in math.js.\n## Early progress\nReading notes.txt.\n## Context needed to continue\nEdit math.js line 2.' };
    }
    this.lastWasCompaction = false;
    if (last?.role === 'user' && last.content.startsWith('This pass is over')) {
      this.loopNotes++;
      expect(req.think).toBe(false);
      return { ...base, content: LOOP_NOTE };
    }
    if (req.messages[0]?.content === DESIGN_SYSTEM) {
      this.designCalls++;
      expect(req.think).toBe(true);
      return { ...base, content: this.designReply };
    }
    const r = this.script.shift();
    if (!r) throw new Error(`script ran out at request ${this.requests.length}`);
    if (r === 'infra') throw new InfraError('server went away');
    if (r === 'overflow') throw new ContextOverflowError("LLM request rejected: the context no longer fits the model's window (HTTP 400)");
    return { ...base, ...r };
  }
  sawText(s: string): boolean {
    return this.requests.some((r) => r.messages.some((m) => m.content.includes(s)));
  }
}

const LOOP_NOTE = '## Evidence\nnot ok 1 - add\n## Cause\nadd multiplies\n## Ruled out\n- rewriting add as a * b + 1\n## Next\nfix mul to a * b';
const CHECK = 'node --test test-math.js';
const FIX: [string, Record<string, unknown>] = ['edit', { path: 'math.js', old: 'return a - b;', new: 'return a + b;' }];
const BREAK: [string, Record<string, unknown>] = ['edit', { path: 'math.js', old: 'return a + b;', new: 'return a * b + 0;' }];
const FINISH: [string, Record<string, unknown>] = ['finish', { summary: 'fixed add' }];

function setup(files: Record<string, string> = fixtureFiles('js-add'), window = 32768) {
  const root = makeRepo(files);
  const dir = join(root, '.anu', 'runs', 'r1');
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const deps = (llm: LLM): AgentDeps => ({
    root,
    llm,
    profile: profileFor('fake-model'),
    asker: new HeadlessAsker(),
    ledger,
    wallMs: 120_000,
    includeGlobal: false,
    window,
    sessionPath: join(dir, 'session.jsonl'),
  });
  return { root, ledger, deps, math: () => readFileSync(join(root, 'math.js'), 'utf8') };
}

describe('agent loop', () => {
  test('check fails, fix makes it pass, finish ends verified; several calls in one reply all run', async () => {
    const s = setup();
    const m = new Model([calls(['read', { path: 'math.js' }], ['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true, changed: ['math.js'] });
    expect(m.sawText('It fails now')).toBe(true);
    expect(m.sawText('CHECK PASSED')).toBe(true);
    expect(m.requests.map((r) => r.thinkBudget)).toEqual([DEFAULT_THINK.deep, DEFAULT_THINK.deep, DEFAULT_THINK.routine]);
  });

  test('adaptive thinking: with the switch on, deep turns think and routine turns do not; off, think is left unset', async () => {
    const script = () => [
      calls(['set_check', { cmd: CHECK }]),
      calls(['read', { path: 'nope.js' }]),
      calls(['edit', { path: 'math.js', old: 'no such line', new: 'x' }]),
      calls(FIX),
      calls(FINISH),
    ];
    const on = setup();
    const m = new Model(script());
    await runAgent({ ...on.deps(m), adaptiveThink: true }, 'Fix add in math.js');
    expect(m.requests.map((r) => r.think)).toEqual([true, true, false, true, false]);
    const off = setup();
    const m2 = new Model(script());
    await runAgent({ ...off.deps(m2), adaptiveThink: false }, 'Fix add in math.js');
    expect(m2.requests.map((r) => r.think)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  test('adaptiveThinkFromEnv reads ANU_ADAPTIVE_THINK=1', () => {
    expect(adaptiveThinkFromEnv({ ANU_ADAPTIVE_THINK: '1' })).toBe(true);
    expect(adaptiveThinkFromEnv({})).toBe(false);
  });

  test('policiesFromEnv is the one place the harness switches are read', () => {
    const on = policiesFromEnv({ ANU_LOOP: '0', ANU_THRASH: '0', ANU_PROMPT: 'long', ANU_DESIGN: '1', ANU_PROGRESS_NUDGE: '1', ANU_ADAPTIVE_THINK: '1' });
    expect(on.loop).toBeNull();
    expect(on.thrash).toBe(false);
    expect(on.promptMode).toBe('long');
    expect(on.design).not.toBeNull();
    expect(on.progressNudge).toBe(true);
    expect(on.adaptiveThink).toBe(true);
    const defaults = policiesFromEnv({});
    expect(defaults.loop).not.toBeNull();
    expect(defaults.thrash).toBe(true);
    expect(defaults.restart).toBeNull();
    expect(defaults.hang).toBe(false);
    expect(defaults.progressNudge).toBe(false);
  });

  test('newState defaults come from deps alone, never from process.env', () => {
    const s = setup();
    const deps = s.deps(new Model([]));
    const saved = { ...process.env };
    process.env.ANU_LOOP = '0';
    process.env.ANU_THRASH = '0';
    process.env.ANU_HANG = '1';
    try {
      const a = newState(deps, new Session(deps.sessionPath), 'task', 'abc');
      expect(a.looper).not.toBeNull();
      expect(a.thrash.enabled).toBe(true);
      expect(a.hang).toBeNull();
    } finally {
      for (const k of ['ANU_LOOP', 'ANU_THRASH', 'ANU_HANG']) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  test('usage is priced into the ledger at write time, at the profile rates then in force', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    const base = s.deps(m);
    const res = await runAgent({ ...base, profile: { ...base.profile, cost: { input: 3, output: 15, cacheRead: 0.3 } } }, 'Fix add in math.js');
    expect(res.status).toBe('done');
    const llm = s.ledger.ofType('llm');
    expect(llm.length).toBeGreaterThan(0);
    // The fake model reports 0 prompt / 5 completion per reply: 5 tokens at $15 per million.
    for (const r of llm) expect(r.cost).toBeCloseTo((5 * 15) / 1_000_000, 12);
  });

  test('deep thinking follows a failing check or a failed edit, not a failed read', async () => {
    const s = setup();
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['read', { path: 'nope.js' }]),
      calls(['edit', { path: 'math.js', old: 'no such line', new: 'x' }]),
      calls(FIX),
      calls(FINISH),
    ]);
    await runAgent(s.deps(m), 'Fix add in math.js');
    const { deep, routine } = DEFAULT_THINK;
    expect(m.requests.map((r) => r.thinkBudget)).toEqual([deep, deep, routine, deep, routine]);
  });

  test('a check that passes while no repository file has changed is not a green (matplotlib-25311)', async () => {
    const s = setup();
    const m = new Model([
      calls(['write', { path: 'check.mjs', content: 'process.exit(1);\n' }]),
      calls(['set_check', { cmd: 'node check.mjs' }]),
      calls(['write', { path: 'check.mjs', content: 'process.exit(0);\n' }]),
      calls(FIX),
      calls(FINISH),
    ]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('no file of the repository differs from the start')).toBe(true);
    const greens = s.ledger.ofType('green');
    expect(greens).toHaveLength(1);
    expect(greens[0].turn).toBe(4);
    expect(res.verified).toBe(true);
  });

  test('baseline runs tests on the original and the changed code, reports the difference, and leaves the fix in place', async () => {
    const s = setup();
    const report = [
      "const src = require('fs').readFileSync('math.js', 'utf8');",
      "console.log('FAILED t.py::test_old');",
      "console.log(src.includes('a + b') ? 'FAILED t.py::test_sub' : 'FAILED t.py::test_add');",
    ].join('\n');
    const m = new Model([
      calls(['write', { path: 'report.cjs', content: report }]),
      calls(FIX),
      calls(['baseline', { cmd: 'node report.cjs' }]),
      calls(FINISH),
    ]);
    await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('Newly failing with your change (1); fix the code, not the tests:\n  t.py::test_sub')).toBe(true);
    expect(m.sawText('Fixed by your change (1):\n  t.py::test_add')).toBe(true);
    expect(s.math()).toContain('return a + b;');
  });

  test('ratchet: finish is refused once when an earlier passing version of the check fails on the final code (django-13794)', async () => {
    const s = setup();
    const strong = "import { add } from './math.js';\nif (add(2, 2) !== 4) process.exit(1);\n";
    const weak = "import { add } from './math.js';\nif (add(1, 0) !== 1) process.exit(1);\n";
    const m = new Model([
      calls(['write', { path: 'check.mjs', content: strong }]),
      calls(['set_check', { cmd: 'node check.mjs' }]),
      calls(FIX),
      calls(['write', { path: 'check.mjs', content: weak }], ['edit', { path: 'math.js', old: 'return a + b;', new: 'return a;' }]),
      calls(FINISH),
      calls(['edit', { path: 'math.js', old: 'return a;', new: 'return a + b;' }]),
      calls(FINISH),
    ]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('an earlier version of your check, which passed at turn 3, fails')).toBe(true);
    expect(s.ledger.ofType('ratchet')).toHaveLength(1);
    expect(readFileSync(join(s.root, 'check.mjs'), 'utf8')).toBe(weak);
    expect(s.math()).toContain('return a + b;');
    expect(res).toMatchObject({ status: 'done', verified: true });
  });

  test('a check registered after a fix made in an earlier turn is accepted', async () => {
    const s = setup();
    const m = new Model([calls(FIX), calls(['set_check', { cmd: CHECK }]), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('already passes')).toBe(false);
    expect(s.ledger.ofType('green')).toHaveLength(1);
    expect(res).toMatchObject({ status: 'done', verified: true });
  });

  test('ANU_THINK overrides the thinking budgets; junk falls back to the defaults', () => {
    expect(thinkFromEnv({ ANU_THINK: '4096, 1024' })).toEqual({ deep: 4096, routine: 1024 });
    expect(thinkFromEnv({ ANU_THINK: 'lots' })).toEqual(DEFAULT_THINK);
    expect(thinkFromEnv({})).toEqual(DEFAULT_THINK);
  });

  test('a check that already passes before any fix is sent back', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: 'node -e "process.exit(0)"' }]), calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('already passes')).toBe(true);
    expect(res.verified).toBe(true);
  });

  test('finish is refused once while the check fails; a second finish ends the run unverified', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FINISH), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('Not finished')).toBe(true);
    expect(res).toMatchObject({ status: 'failed', verified: false });
  });

  test('wandering after the fix cannot cost the fix: the last passing state is restored', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(BREAK), calls(FINISH), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res.verified).toBe(true);
    expect(s.math()).toContain('return a + b;');
    expect(s.ledger.ofType('restored_green')).toHaveLength(1);
  });

  test('when the last passing state cannot be put back, the run says so instead of claiming a restore', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(['bash', { cmd: 'rm math.js && mkdir math.js' }]), calls(FINISH), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res.verified).toBe(false);
    expect(res.summary).toContain('was not put back: math.js: it is a directory now');
    expect(res.summary).not.toContain('Restored the last state');
    expect(s.ledger.ofType('restored_green')).toEqual([expect.objectContaining({ refused: 'math.js: it is a directory now' })]);
  });

  test('once the check passes and nothing changes, the run is nudged and then ended', async () => {
    const s = setup();
    const read = calls(['read', { path: 'test-math.js' }]);
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), ...Array.from({ length: 7 }, () => ({ ...(read as object) }))]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('Call finish now')).toBe(true);
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(s.ledger.ofType('end')[0].why).toBe('idle');
  });

  test('the harness does not end a run on its own while the project tests fail (h2h cpp/knapsack, javascript/bowling)', async () => {
    const s = setup();
    const read = calls(['read', { path: 'test-math.js' }]);
    const m = new Model([calls(FIX), ...Array.from({ length: 20 }, () => structuredClone(read))]);
    const res = await runAgent({ ...s.deps(m), projectVerify: 'node -e "process.exit(3)"', maxTurns: 14 }, 'Fix add in math.js');
    expect(s.ledger.ofType('end')[0].why).toBe('limit');
    expect(m.sawText('already registered as your check')).toBe(true);
    expect(res.verified).toBe(false);
  });

  test('a plain answer or a finish does not end the run while the project tests fail', async () => {
    const s = setup();
    const m = new Model([calls(FIX), { content: 'Done.' }, calls(FINISH), calls(FINISH)]);
    await runAgent({ ...s.deps(m), projectVerify: 'node -e "process.exit(3)"' }, 'Fix add in math.js');
    expect(m.sawText('Not finished')).toBe(true);
    expect(s.ledger.ofType('end')[0].why).toBe('finish');
  });

  test('the project tests are the check from the start: the first edit gets their result without set_check (h2h cpp/binary-search-tree)', async () => {
    const s = setup();
    const m = new Model([calls(FIX), calls(FINISH)]);
    const res = await runAgent({ ...s.deps(m), projectVerify: CHECK }, 'Fix add in math.js');
    expect(String(m.requests[0].messages[1].content)).toContain('already registered as your check');
    expect(m.sawText(`Check \`${CHECK}\` after this change: exit 0`)).toBe(true);
    expect(m.sawText('turns and still no check')).toBe(false);
    expect(res).toMatchObject({ status: 'done', verified: true });
  });

  test('set_check cannot replace the project tests: they stay the check (cwhy r1 go/forth lost 100 turns to a check that only printed "go.mod file not found")', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: 'node -e "process.exit(0)"' }]), calls(FIX), calls(FINISH)]);
    const res = await runAgent({ ...s.deps(m), projectVerify: CHECK }, 'Fix add in math.js');
    expect(m.sawText('stay your check')).toBe(true);
    expect(m.sawText(`Check \`${CHECK}\` after this change: exit 0`)).toBe(true);
    expect(res).toMatchObject({ status: 'done', verified: true });
  });

  test('a reply that repeats an earlier one on the same code is cut from the history, shown the file, and resampled hotter (h2h Q6 python/food-chain)', async () => {
    const s = setup();
    const noop: [string, Record<string, unknown>] = ['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b;' }];
    const m = new Model([calls(noop), calls(noop), calls(noop), calls(FIX), calls(FINISH)]);
    const res = await runAgent({ ...s.deps(m), projectVerify: CHECK }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.requests.map((r) => r.temperature)).toEqual([undefined, undefined, 1.1, 1.2, undefined]);
    expect(s.ledger.ofType('loop').map((e) => e.streak)).toEqual([1, 2]);
    const fixReq = m.requests[3];
    const noopsSeen = fixReq.messages.filter((x) => x.role === 'assistant' && JSON.stringify(x.toolCalls ?? []).includes('return a - b;","new":"return a - b;')).length;
    expect(noopsSeen).toBe(1);
    const notes = fixReq.messages.filter((x) => x.role === 'user' && x.content.includes('repeated, call for call'));
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain('2 times in a row');
    expect(notes[0].content).toContain('Current math.js');
    expect(notes[0].content).toContain('return a - b;');
  });

  test('rewrites that stop getting closer: the closest version is restored and whole-file writes pause (java/hangman, libidx r1)', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {\n  return ${add};\n}\n\nexport function mul(a, b) {\n  return ${mul};\n}\n`;
    const closest = file('a + b', 'a + b + 0'); // 1 of 2 tests pass
    const fresh = (i: number): Reply => calls(['write', { path: 'math.js', content: file(`a * b + ${i}`, `a + b + ${i}`) }]); // 0 of 2
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: closest }]),
      fresh(10),
      fresh(11),
      fresh(12),
      fresh(13),
      fresh(14),
      fresh(15),
      calls(['edit', { path: 'math.js', old: 'return a + b + 0;', new: 'return a * b;' }]),
      calls(FINISH),
    ]);
    // Looping off: a pass boundary would restore the closest version before the thrash guard is due.
    const res = await runAgent({ ...s.deps(m), loop: null }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    const ev = s.ledger.ofType('thrash');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ files: ['math.js'], bestTurn: 2, restored: true });
    expect(m.sawText('no version got closer than the one you had at turn 2 (1/2 tests pass)')).toBe(true);
    expect(m.sawText('whole-file rewrites of it are paused')).toBe(true);
    expect(s.math()).toContain('return a * b;');
    expect(s.math()).toContain('return a + b;');
  });

  test('when the thrash guard cannot put the closest version back, the model is told what the repository holds and shown the check the tree really gives', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {\n  return ${add};\n}\n\nexport function mul(a, b) {\n  return ${mul};\n}\n`;
    const fresh = (i: number): Reply => calls(['write', { path: 'math.js', content: file(`a * b + ${i}`, `a + b + ${i}`) }]);
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: file('a + b', 'a + b + 0') }]),
      fresh(10),
      fresh(11),
      fresh(12),
      fresh(13),
      // The file the closest version holds is now a directory: it cannot be put back.
      calls(['bash', { cmd: 'rm math.js && mkdir math.js' }]),
      calls(FINISH),
      calls(FINISH),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), loop: null }, 'Fix add in math.js');
    expect(res.verified).toBe(false);
    expect(s.ledger.ofType('thrash')).toEqual([expect.objectContaining({ files: ['math.js'], bestTurn: 2, restored: false, refused: 'math.js: it is a directory now' })]);
    expect(m.sawText('It could not be put back (math.js: it is a directory now): the repository holds your latest version, not that one.')).toBe(true);
    // The check the tree gives now is the one the model is shown, not the closest version's.
    expect(m.sawText('ERR_UNSUPPORTED_DIR_IMPORT')).toBe(true);
  });

  test('a run that ends on the limit hands in the version that passed the most tests, not the last edit (crust go/forth peaked at 39/49)', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {\n  return ${add};\n}\n\nexport function mul(a, b) {\n  return ${mul};\n}\n`;
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: file('a + b', 'a + b + 0') }]), // 1 of 2: the best
      calls(['write', { path: 'math.js', content: file('a * b + 1', 'a + b + 2') }]), // 0 of 2
      calls(['edit', { path: 'math.js', old: 'return a * b + 1;', new: 'return a * b + 3;' }]), // 0 of 2, and the turns run out
      ...Array.from({ length: 4 }, () => calls(['read', { path: 'math.js' }])),
    ]);
    const res = await runAgent({ ...s.deps(m), loop: null, maxTurns: 4 }, 'Fix add in math.js');
    expect(s.ledger.ofType('end')[0].why).toBe('limit');
    expect(s.ledger.ofType('handin_best')).toEqual([expect.objectContaining({ bestTurn: 2 })]);
    expect(s.math()).toContain('return a + b;');
    expect(res.summary).toContain('turn 2');
  });

  test('looped episodes: two failed checks end a pass, two worse pass ends in a row bring the closest version back, and each pass starts fresh from task, code and note', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {\n  return ${add};\n}\n\nexport function mul(a, b) {\n  return ${mul};\n}\n`;
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: file('a + b', 'a + b + 0') }]), // 1 of 2: the closest so far
      calls(['write', { path: 'math.js', content: file('a * b + 1', 'a + b + 2') }]), // 0 of 2: pass 1 ends worse, kept
      calls(['write', { path: 'math.js', content: file('a * b + 3', 'a + b + 4') }]), // 0 of 2
      calls(['write', { path: 'math.js', content: file('a * b + 5', 'a + b + 6') }]), // 0 of 2: pass 2 ends worse again, restored
      calls(['edit', { path: 'math.js', old: 'return a + b + 0;', new: 'return a * b;' }]),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), loop: { checks: 2, tokens: 1e9 } }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.loopNotes).toBe(2);
    expect(s.ledger.ofType('loop_pass')).toEqual([
      expect.objectContaining({ pass: 2, turn: 3, restored: false, escalated: false }),
      expect.objectContaining({ pass: 3, turn: 5, restored: true, escalated: false }),
    ]);
    expect(s.ledger.ofType('loop_restore')).toEqual([expect.objectContaining({ bestTurn: 2 })]);
    // The first request of pass 2: system plus one user message holding the packet, the pass header, the note and the restored code.
    const p2 = m.requests.find((r) => r.messages.some((x) => x.content.includes('# Pass 3')))!;
    expect(p2.messages.slice(0, -1)).toHaveLength(2);
    expect(p2.messages.at(-1)!.content).toContain('Harness context');
    const text = p2.messages[1].content;
    expect(text.startsWith(m.requests[0].messages[1].content)).toBe(true);
    expect(text).toContain('rewriting add as a * b + 1');
    expect(text).toContain('return a + b + 0;');
    expect(text).toContain('put back the closest version');
    expect(p2.thinkBudget).toBe(DEFAULT_THINK.deep);
    expect(s.math()).toContain('return a * b;');
  });

  test('when the closest version cannot be put back at the end of a pass, the next pass starts from what the repository holds', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {\n  return ${add};\n}\n\nexport function mul(a, b) {\n  return ${mul};\n}\n`;
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: file('a + b', 'a + b + 0') }]), // 1 of 2: the closest so far
      calls(['write', { path: 'math.js', content: file('a * b + 1', 'a + b + 2') }]), // pass 1 ends worse, kept
      calls(['write', { path: 'math.js', content: file('a * b + 3', 'a + b + 4') }]),
      // The file the closest version holds is now a directory: it cannot be put back when the pass ends worse again.
      calls(['bash', { cmd: 'rm math.js && mkdir math.js' }]),
      calls(['write', { path: 'other.js', content: 'x\n' }]),
      calls(FINISH),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), loop: { checks: 2, tokens: 1e9 } }, 'Fix add in math.js');
    expect(res.verified).toBe(false);
    expect(s.ledger.ofType('loop_restore')).toEqual([expect.objectContaining({ bestTurn: 2, refused: 'math.js: it is a directory now' })]);
    const p3 = m.requests.find((r) => r.messages.some((x) => x.content.includes('# Pass 3')))!;
    expect(p3.messages[1]!.content).not.toContain('put back the closest version');
  });

  test('looped episodes off with loop: null; a single failed check does not end a pass', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a * b;' }]), calls(['edit', { path: 'math.js', old: 'return a * b;\n}\n\nexport', new: 'return a + b;\n}\n\nexport' }]), calls(FINISH)]);
    await runAgent({ ...s.deps(m), loop: { checks: 2, tokens: 1e9 } }, 'Fix add in math.js');
    expect(m.loopNotes).toBe(0);
    const s2 = setup();
    const m2 = new Model([calls(['set_check', { cmd: CHECK }]), calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b - 1;' }]), calls(['edit', { path: 'math.js', old: 'return a - b - 1;', new: 'return a - b - 2;' }]), calls(['edit', { path: 'math.js', old: 'return a - b - 2;', new: 'return a + b;' }]), calls(FINISH)]);
    await runAgent({ ...s2.deps(m2), loop: null }, 'Fix add in math.js');
    expect(m2.loopNotes).toBe(0);
    expect(s2.ledger.ofType('loop_pass')).toHaveLength(0);
  }, 20_000);

  test('restart-smart: after N failed checks with no gain, the closest version comes back, the conversation starts fresh, and the stalled attempt is offered as a diff and saved files', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {
  return ${add};
}

export function mul(a, b) {
  return ${mul};
}
`;
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: file('a + b', 'a + b + 0') }]), // 1 of 2: the closest so far
      calls(['write', { path: 'math.js', content: file('a * b + 1', 'a + b + 2') }]), // 0 of 2
      calls(['write', { path: 'math.js', content: file('a * b + 3', 'a + b + 4') }]), // 0 of 2: stalled, restart
      calls(['edit', { path: 'math.js', old: 'return a + b + 0;', new: 'return a * b;' }]),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), wallMs: 600_000, loop: null, restart: { stallChecks: 2, minTokens: 0, max: 1 } }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(s.ledger.ofType('restart')).toEqual([expect.objectContaining({ n: 1, turn: 4, restored: true })]);
    const fresh = m.requests.find((r) => r.messages.some((x) => x.content.includes('# Fresh start 1')))!;
    expect(fresh.messages.slice(0, -1)).toHaveLength(2);
    expect(fresh.messages.at(-1)!.content).toContain('Harness context');
    const text = fresh.messages[1].content;
    expect(text.startsWith(m.requests[0].messages[1].content)).toBe(true);
    expect(text).toContain('put back to the version that came closest');
    expect(text).toContain('return a + b + 0;');
    expect(text).toContain('+  return a * b + 3;');
    expect(text).toContain('.anu/attempt-1/');
    expect(readFileSync(join(s.root, '.anu', 'attempt-1', 'math.js'), 'utf8')).toContain('a * b + 3');
    expect(s.math()).toContain('return a * b;');
    expect(s.math()).toContain('return a + b;');
  });

  test('restart-smart: when the closest version cannot be put back, the fresh start begins from what the repository holds and the ledger says why', async () => {
    const s = setup();
    const file = (add: string, mul: string) => `export function add(a, b) {\n  return ${add};\n}\n\nexport function mul(a, b) {\n  return ${mul};\n}\n`;
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'math.js', content: file('a + b', 'a + b + 0') }]), // 1 of 2: the closest so far
      calls(['write', { path: 'math.js', content: file('a * b + 1', 'a + b + 2') }]), // 0 of 2
      // The file the closest version holds is now a directory: it cannot be put back.
      calls(['bash', { cmd: 'rm math.js && mkdir math.js' }]),
      calls(['write', { path: 'other.js', content: 'x\n' }]),
      calls(FINISH),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), wallMs: 600_000, loop: null, restart: { stallChecks: 2, minTokens: 0, max: 1 } }, 'Fix add in math.js');
    expect(res.verified).toBe(false);
    expect(s.ledger.ofType('restart')).toEqual([expect.objectContaining({ n: 1, restored: false, refused: 'math.js: it is a directory now' })]);
    const fresh = m.requests.find((r) => r.messages.some((x) => x.content.includes('# Fresh start 1')))!;
    expect(fresh.messages[1]!.content).not.toContain('put back to the version that came closest');
  });

  test('design switch: after N failed checks with no gain, a fresh-context call names designs, the code goes back to the base and the conversation restarts under design A', async () => {
    const s = setup();
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b - 1;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 1;', new: 'return a - b - 2;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 2;', new: 'return a - b - 3;' }]), // stalled: switch
      calls(FIX),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), wallMs: 600_000, loop: null, restart: null, design: { stallChecks: 2, max: 1, floorTurns: 0 } }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.designCalls).toBe(1);
    const call = m.requests.find((r) => r.messages[0].content === DESIGN_SYSTEM)!;
    expect(call.messages).toHaveLength(2);
    expect(call.messages[1].content).toContain('return a - b - 3;');
    expect(s.ledger.ofType('design_switch')).toEqual([expect.objectContaining({ n: 1, turn: 4, ok: true, reverted: ['math.js'] })]);
    const fresh = m.requests.find((r) => r.messages.some((x) => x.content.includes('# New design 1')))!;
    expect(fresh.messages.slice(0, -1)).toHaveLength(2);
    expect(fresh.messages.at(-1)!.content).toContain('Harness context');
    const text = fresh.messages[1].content;
    expect(text.startsWith(m.requests[0].messages[1].content)).toBe(true);
    expect(text).toContain('- add subtracts its arguments');
    expect(text).toContain('add returns the sum a + b');
    expect(text).toContain('.anu/design-1/');
    expect(readFileSync(join(s.root, '.anu', 'design-1', 'math.js'), 'utf8')).toContain('a - b - 3');
    expect(s.math()).toContain('return a + b;');
  });

  test('design switch saves and reverts untracked files written in an earlier tool batch', async () => {
    const s = setup();
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['write', { path: 'helper.js', content: 'export const helper = 1;\n' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b - 1;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 1;', new: 'return a - b - 2;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 2;', new: 'return a - b - 3;' }]),
      calls(FIX),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), wallMs: 600_000, loop: null, restart: null, design: { stallChecks: 2, max: 1, floorTurns: 0 } }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(s.ledger.ofType('design_switch')).toEqual([expect.objectContaining({ reverted: ['helper.js', 'math.js'] })]);
    expect(readFileSync(join(s.root, '.anu', 'design-1', 'helper.js'), 'utf8')).toBe('export const helper = 1;\n');
    expect(existsSync(join(s.root, 'helper.js'))).toBe(false);
  });

  test('design switch: a BUG verdict keeps the code and hands the model the diagnosis instead of resetting', async () => {
    const s = setup();
    const m = new Model([
      calls(['set_check', { cmd: CHECK }]),
      calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b - 1;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 1;', new: 'return a - b - 2;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 2;', new: 'return a - b - 3;' }]), // stalled: review
      calls(['edit', { path: 'math.js', old: 'return a - b - 3;', new: 'return a + b;' }]),
      calls(FINISH),
    ]);
    m.designReply = 'BUG: add subtracts where it should add; change the minus in add to a plus.';
    const res = await runAgent({ ...s.deps(m), wallMs: 600_000, loop: null, restart: null, design: { stallChecks: 2, max: 1, floorTurns: 0 } }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.designCalls).toBe(1);
    expect(s.ledger.ofType('design_switch')).toEqual([expect.objectContaining({ n: 1, turn: 4, ok: true, kept: true, bug: expect.stringContaining('subtracts') })]);
    expect(existsSync(join(s.root, '.anu', 'design-1'))).toBe(false);
    const next = m.requests.find((r) => r.messages[0].content !== DESIGN_SYSTEM && r.messages.some((x) => x.content.includes('change the minus in add to a plus')))!;
    expect(next.messages.some((m) => m.content.includes('Keep the design'))).toBe(true);
    expect(next.messages.some((x) => x.content.includes('# New design'))).toBe(false);
    expect(next.messages.length).toBeGreaterThan(2);
  });

  test('design switch: an unusable design reply changes nothing; off by default', async () => {
    const s = setup();
    const script = () => [
      calls(['set_check', { cmd: CHECK }]),
      calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b - 1;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 1;', new: 'return a - b - 2;' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b - 2;', new: 'return a + b;' }]),
      calls(FINISH),
    ];
    const m = new Model(script());
    m.designReply = 'The design looks fine to me.';
    await runAgent({ ...s.deps(m), wallMs: 600_000, loop: null, restart: null, design: { stallChecks: 1, max: 1, floorTurns: 0 } }, 'Fix add in math.js');
    expect(m.designCalls).toBe(1);
    expect(s.ledger.ofType('design_switch')).toEqual([expect.objectContaining({ ok: false })]);
    expect(s.math()).toContain('return a + b;');
    const s2 = setup();
    const m2 = new Model(script());
    await runAgent({ ...s2.deps(m2), loop: null, restart: null }, 'Fix add in math.js');
    expect(m2.designCalls).toBe(0);
  }, 20_000);

  test('restart-smart is off by default', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a - b - 1;' }]), calls(['edit', { path: 'math.js', old: 'return a - b - 1;', new: 'return a - b - 2;' }]), calls(['edit', { path: 'math.js', old: 'return a - b - 2;', new: 'return a + b;' }]), calls(FINISH)]);
    await runAgent({ ...s.deps(m), loop: null }, 'Fix add in math.js');
    expect(s.ledger.ofType('restart')).toHaveLength(0);
  });

  test('a repeated reply that runs bash is left to the command guard', async () => {
    const s = setup();
    const probe = calls(['bash', { cmd: 'node -e "console.log(1)"' }]);
    const m = new Model([structuredClone(probe), structuredClone(probe), calls(FIX), calls(FINISH)]);
    await runAgent({ ...s.deps(m), projectVerify: CHECK }, 'Fix add in math.js');
    expect(s.ledger.ofType('loop')).toHaveLength(0);
  });

  test('turns of only refused repeats get a stop-probing note with the failing check (h2h java/go-counting)', async () => {
    const s = setup();
    const probe = calls(['bash', { cmd: 'node -e "console.log(1)"' }]);
    const m = new Model([...Array.from({ length: 7 }, () => structuredClone(probe)), calls(FIX), calls(FINISH)]);
    await runAgent({ ...s.deps(m), projectVerify: CHECK }, 'Fix add in math.js');
    expect(m.sawText('Stop probing')).toBe(true);
    expect(s.ledger.ofType('nudge').some((n) => n.text === 'stuck: refused repeats')).toBe(true);
  });

  test('with passing project tests the idle end still happens', async () => {
    const s = setup();
    const read = calls(['read', { path: 'test-math.js' }]);
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), ...Array.from({ length: 7 }, () => structuredClone(read))]);
    const res = await runAgent({ ...s.deps(m), projectVerify: CHECK }, 'Fix add in math.js');
    expect(s.ledger.ofType('end')[0].why).toBe('idle');
    expect(res.verified).toBe(true);
  });

  test('failed edits to a repository file after green are not idling (sphinx-8035, gn4)', async () => {
    const s = setup();
    const same = calls(['edit', { path: 'math.js', old: 'return a + b;', new: 'return a + b;' }]);
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), ...Array.from({ length: 7 }, () => structuredClone(same)), calls(FINISH)]);
    await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('new is identical to old')).toBe(true);
    expect(s.ledger.ofType('end')[0].why).toBe('finish');
  });

  test('a slow check is told so once (sympy-13878, gn4)', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    await runAgent({ ...s.deps(m), slowCheckMs: 0 }, 'Fix add in math.js');
    const said = m.requests.at(-1)!.messages.filter((x) => x.content.includes('This check took'));
    expect(said).toHaveLength(1);
  });

  test('untracked files written by commands (test databases, caches) do not keep a finished run alive', async () => {
    const s = setup();
    const junk = calls(['bash', { cmd: 'node -e "require(\'fs\').writeFileSync(\'junk.db\', String(Date.now()))"' }]);
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), ...Array.from({ length: 7 }, () => structuredClone(junk))]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(s.ledger.ofType('end')[0].why).toBe('idle');
  });

  test('turns that show test failures after the check passes are not idle: the run is not cut off mid-investigation', async () => {
    const s = setup();
    // Piped through tail, so the exit code is 0 even though tests failed (sphinx-8035, M2).
    const failing = calls(['bash', { cmd: 'node -e "console.log(\'FAILED tests/test_x.py::test_a - TypeError\\n9 failed, 53 passed\')" | tail -2' }]);
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), ...Array.from({ length: 7 }, () => structuredClone(failing)), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(s.ledger.ofType('end')[0].why).toBe('finish');
    expect(res.verified).toBe(true);
  });

  test('a plain answer after the check passes ends the run', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), { content: 'Done: add() now adds.' }]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(res.summary).toContain('add() now adds');
  });

  test('a small window compacts into a handover note plus harness facts, and the run still finishes', async () => {
    const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const s = setup({ ...fixtureFiles('js-add'), 'notes.txt': big }, 6000);
    const reads = Array.from({ length: 6 }, (_, i) => calls(['read', { path: 'notes.txt', offset: i * 50 + 1, limit: 50 }]));
    const m = new Model([calls(['set_check', { cmd: CHECK }]), ...reads, calls(FIX), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.compactions).toBeGreaterThan(0);
    const compacts = s.ledger.ofType('compact');
    expect(compacts.length).toBe(m.compactions);
    for (const c of compacts) expect(Number(c.requestAfter)).toBeLessThan(Number(c.requestBefore));
    const after = m.requests.find((r) => r.messages[1]?.content.includes('Handover note'));
    expect(after?.messages[1].content).toContain('Facts recorded by the harness');
    expect(after?.messages[1].content).toContain(CHECK);
    // Every request the run sent fit in the window, counting the reply's reserve.
    for (const r of m.requests) {
      const est = r.messages.reduce((t, x) => t + Math.ceil((x.content.length + JSON.stringify(x.toolCalls ?? []).length) / 3.2) + 6, 0);
      expect(est + (r.maxTokens ?? 0)).toBeLessThanOrEqual(6000 + 500);
    }
  });

  test('tool schemas count towards the hard limit, so an oversized tool set compacts before the first request', async () => {
    const s = setup(fixtureFiles('js-add'), 6000);
    const huge = {
      readOnly: true,
      schema: { name: 'huge', description: 'x'.repeat(20_000), parameters: { type: 'object' } },
      async run() { return ''; },
    };
    const m = new Model([{ content: 'done' }]);
    const res = await runAgent({ ...s.deps(m), chat: true, extraTools: [huge] }, 'Fix add in math.js');
    expect(res.status).toBe('done');
    expect(m.compactions).toBe(1);
  });

  test('a model that only explores is told to register a check, and a repeated probe is called out', async () => {
    const s = setup();
    const probe = calls(['bash', { cmd: 'node -e "console.log(1+1)"' }]);
    const explore = Array.from({ length: 8 }, () => structuredClone(probe));
    const m = new Model([...explore, calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res.verified).toBe(true);
    expect(m.sawText('investigating without a check')).toBe(true);
    expect(m.sawText('3 times')).toBe(true);
    // Probes 5-7 were refused repeats, so the stuck note (turn 7) comes before the no-check nudge (turn 8).
    expect(s.ledger.ofType('nudge').map((n) => n.text === "stuck: refused repeats")).toEqual([true, false]);
  });

  test('rewriting an untracked check script counts as a change: the check reruns and can go green', async () => {
    const s = setup();
    const wrong = "import { add } from './math.js';\nif (add(1, 1) !== 3) process.exit(1);\n";
    const right = "import { add } from './math.js';\nif (add(1, 1) !== 2) process.exit(1);\n";
    const m = new Model([
      calls(['write', { path: 'check.mjs', content: wrong }]),
      calls(['set_check', { cmd: 'node check.mjs' }]),
      calls(FIX),
      calls(['write', { path: 'check.mjs', content: right }]),
      calls(FINISH),
    ]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.sawText('Check `node check.mjs` after this change: exit 0')).toBe(true);
    expect(res).toMatchObject({ status: 'done', verified: true });
  });

  test('an agent request may run until the deadline, and one that runs it out ends the run as out of time', async () => {
    const s = setup();
    const seen: ChatRequest[] = [];
    let k = 0;
    const llm: LLM = {
      async chat(req) {
        seen.push(req);
        if (k++ === 0) return { content: '', toolCalls: (calls(['read', { path: 'math.js' }], ['set_check', { cmd: CHECK }]) as ChatResult).toolCalls, parseFailures: 0, usage: { prompt: 0, completion: 5 } };
        await Bun.sleep(1600);
        throw new InfraError('LLM request failed after 1 attempts: TimeoutError');
      },
    };
    const res = await runAgent({ ...s.deps(llm), wallMs: 1500 }, 'Fix add in math.js');
    expect(seen[0].timeoutMs).toBeGreaterThanOrEqual(1000);
    expect(res.status).not.toBe('infra_error');
    expect(s.ledger.ofType('end').at(-1)).toMatchObject({ why: 'limit' });
  });

  test('the request time limit follows the time left, not a fixed cap', async () => {
    const s = setup();
    const m = new Model([calls(['read', { path: 'math.js' }], ['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    await runAgent({ ...s.deps(m), wallMs: 900_000 }, 'Fix add in math.js');
    expect(m.requests[0].timeoutMs).toBeGreaterThan(800_000);
  });

  test('a run cut off by an infrastructure error resumes from its session file with its check', async () => {
    const s = setup();
    const first = new Model([calls(['read', { path: 'math.js' }], ['set_check', { cmd: CHECK }]), 'infra']);
    const r1 = await runAgent(s.deps(first), 'Fix add in math.js');
    expect(r1.status).toBe('infra_error');
    expect(r1.summary).toContain('session is saved');
    expect(r1.summary).not.toContain('anu resume');

    const second = new Model([calls(FIX), calls(FINISH)]);
    const r2 = await resumeAgent(s.deps(second));
    expect(r2).toMatchObject({ status: 'done', verified: true, changed: ['math.js'] });
    expect(second.requests[0].messages.some((x) => x.content.includes('Fix add in math.js'))).toBe(true);
    expect(second.sawText('has now resumed')).toBe(true);
    expect(second.sawText('CHECK PASSED')).toBe(true);
  });

  test('a prompt the server turns away as too long is compacted once, whatever the estimates said, and sent again', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), 'overflow', calls(FIX), calls(FINISH)]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.compactions).toBe(1);
    expect(s.ledger.ofType('compact')).toEqual([expect.objectContaining({ reason: 'overflow' })]);
    expect(s.ledger.ofType('llm').map((r) => r.turn)).toEqual([1, 2, 3]);
    expect(m.sawText('Handover note from earlier in this run')).toBe(true);
  });

  test('still too long after that compaction: the run ends as infra_error and says where to look', async () => {
    const s = setup();
    const m = new Model(['overflow', 'overflow']);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res.status).toBe('infra_error');
    expect(res.summary).toContain('still does not fit');
    expect(res.summary).toContain('ANU_CTX');
    expect(m.compactions).toBe(1);
    expect(m.requests).toHaveLength(3);
  });

  test('when even the request for the handover note is too long, the conversation is still cut down', async () => {
    const s = setup();
    let asks = 0;
    const llm: LLM = {
      async chat(req) {
        if (req.messages.at(-1)!.content.startsWith('Your context is nearly full')) throw new ContextOverflowError('too long for the note');
        if (++asks === 1) throw new ContextOverflowError("LLM request rejected: the context no longer fits the model's window (HTTP 400)");
        return { content: '', toolCalls: [{ id: 'finish', name: 'finish', args: { summary: 'gave up' } }], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    expect(res.status).not.toBe('infra_error');
    expect(asks).toBe(2);
    const saved = Session.load(s.deps(llm).sessionPath);
    expect(saved.messages.some((m) => m.content.includes('(No handover note was written'))).toBe(true);
  });

  test('a compaction the estimates asked for, whose handover note the server turns away as too long, cuts the conversation down without it', async () => {
    const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const s = setup({ ...fixtureFiles('js-add'), 'notes.txt': big }, 6000);
    const reads = Array.from({ length: 6 }, (_, i) => calls(['read', { path: 'notes.txt', offset: i * 50 + 1, limit: 50 }]));
    const m = new Model([calls(['set_check', { cmd: CHECK }]), ...reads, calls(FIX), calls(FINISH)]);
    // The server's window is smaller than the one parmanu measured: the request for the note does not fit either.
    const llm: LLM = {
      async chat(req) {
        const lastText = req.messages.at(-1)!.content;
        if (lastText.startsWith('Your context is nearly full') || lastText.startsWith('Summarize the beginning of the current user task')) throw new ContextOverflowError("LLM request rejected: the context no longer fits the model's window (HTTP 400)");
        return m.chat(req);
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.sawText('No handover note was written')).toBe(true);
  });

  test('the next compaction request carries the previous handover note', async () => {
    const big = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const s = setup({ ...fixtureFiles('js-add'), 'notes.txt': big }, 6000);
    const reads = Array.from({ length: 12 }, (_, i) => calls(['read', { path: 'notes.txt', offset: (i % 8) * 50 + 1, limit: 50 }]));
    const m = new Model([calls(['set_check', { cmd: CHECK }]), ...reads, calls(FIX), calls(FINISH)]);
    await runAgent(s.deps(m), 'Fix add in math.js');
    const asks = m.requests.filter((r) => r.messages.at(-1)!.content.startsWith('Your context is nearly full'));
    expect(asks.length).toBeGreaterThanOrEqual(2);
    // The first compaction may be a split-only one (no older history yet), so the carried note is first
    // asserted on whichever rolling request follows a landed compaction, not on a fixed index.
    const carried = asks.filter((r) => r.messages.at(-1)!.content.includes('previous handover note'));
    expect(carried.length).toBeGreaterThanOrEqual(1);
    expect(carried.some((r) => r.messages.at(-1)!.content.includes('add() subtracts; fix in math.js line 2.'))).toBe(true);
  });

  test('a server that rejects images with 400 gets the same turn again without them, once, and the model is told', async () => {
    const s = setup();
    const seen: ChatRequest[] = [];
    const llm: LLM = {
      async chat(req) {
        seen.push(structuredClone(req));
        if (req.messages.some((m) => m.images?.length)) throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'image');
        const base = { content: '', parseFailures: 0, usage: { prompt: 0, completion: 5 } };
        // The first accepted reply edits and registers the check; the second finishes verified.
        return seen.length < 3
          ? { ...base, toolCalls: [{ id: 'c1', name: 'set_check', args: { cmd: CHECK } }, { id: 'c2', name: 'edit', args: { path: 'math.js', old: 'return a - b;', new: 'return a + b;' } }] }
          : { ...base, toolCalls: [{ id: 'finish', name: 'finish', args: { summary: 'done' } }] };
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js', [{ mime: 'image/png', data: 'aGVsbG8=' }]);
    expect(res.status).toBe('done');
    // One rejected physical request, then the same turn accepted without pictures, then the finish.
    expect(seen).toHaveLength(3);
    expect(seen[0]!.messages.some((m) => m.images?.length)).toBe(true);
    expect(seen[1]!.messages.some((m) => m.images?.length)).toBe(false);
    expect(seen[2]!.messages.some((m) => m.images?.length)).toBe(false);
    expect(seen[1]!.messages.at(-1)!.content).toContain('Images dropped');
    expect(s.ledger.ofType('request_sanitized')).toEqual([expect.objectContaining({ status: 400, dropped: 'images' })]);
    // The stored session keeps the pictures; only what is sent changed.
    expect(Session.load(s.deps(llm).sessionPath).messages.some((m) => m.images?.length)).toBe(true);
  });

  test('an image rejection whose resend fails for another reason leaves no sanitization behind', async () => {
    const s = setup();
    let asks = 0;
    const llm: LLM = {
      async chat(req) {
        asks++;
        if (req.messages.some((m) => m.images?.length)) throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'image');
        throw new InfraError('LLM request failed: HTTP 500');
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js', [{ mime: 'image/png', data: 'aGVsbG8=' }]);
    expect(res.status).toBe('infra_error');
    // The classified resend happened (and carried no pictures), but it never succeeded, so nothing was
    // promoted: no ledger entry, and the stored state still sends pictures on a later resume.
    expect(asks).toBe(2);
    expect(s.ledger.ofType('request_sanitized')).toHaveLength(0);
    expect(Session.load(s.deps(llm).sessionPath).state.imagesDropped).not.toBe(true);
  });

  test('a reasoning rejection whose resend fails for another reason is not promoted either', async () => {
    const s = setup();
    let asks = 0;
    const llm: LLM = {
      async chat() {
        asks++;
        const base = { content: '', parseFailures: 0, usage: { prompt: 0, completion: 5 } };
        if (asks === 1) {
          return {
            ...base,
            toolCalls: [{ id: 'c1', name: 'read', args: { path: 'math.js' }, extra: { extra_content: { google: { thought_signature: 'sig' } } } }],
          };
        }
        if (asks === 2) throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'reasoning');
        throw new InfraError('LLM request failed: HTTP 500');
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    expect(res.status).toBe('infra_error');
    expect(asks).toBe(3);
    expect(s.ledger.ofType('request_sanitized')).toHaveLength(0);
    expect(Session.load(s.deps(llm).sessionPath).state.reasoningStripped).not.toBe(true);
  });

  test('a reasoning rejection with no carried-over reasoning in the session is not resend-promoted', async () => {
    const s = setup();
    let asks = 0;
    const llm: LLM = {
      async chat() {
        asks++;
        const base = { content: '', parseFailures: 0, usage: { prompt: 0, completion: 5 } };
        if (asks === 1) {
          // No reasoningDetails and no tool-call extra: nothing in the session is there to strip.
          return { ...base, toolCalls: [{ id: 'c1', name: 'read', args: { path: 'math.js' } }] };
        }
        if (asks === 2) throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'reasoning');
        return { ...base, toolCalls: [{ id: 'fin', name: 'finish', args: { summary: 'should not be reached' } }] };
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    // Like the image path with no pictures: nothing to sanitize, so the rejection is unrecoverable.
    expect(res.status).toBe('infra_error');
    expect(asks).toBe(2);
    expect(s.ledger.ofType('request_sanitized')).toHaveLength(0);
    expect(Session.load(s.deps(llm).sessionPath).state.reasoningStripped).not.toBe(true);
  });

  test('a reasoning rejection resends stripped when the client alone holds the reasoning (the Anthropic thinking case)', async () => {
    const s = setup();
    const seen: ChatRequest[] = [];
    // Anthropic keeps its thinking blocks in client memory, keyed by tool-call id, and never in the session
    // message: no reasoningDetails, no tool-call extra. The loop must ask the client, or it misjudges this as
    // "nothing to strip" and ends the run on a rejection a stripped resend would have cleared.
    let held = false;
    const llm: LLM & { hasCarriedReasoning(msgs: typeof seen[number]['messages']): boolean } = {
      hasCarriedReasoning(msgs) {
        return held && msgs.some((m) => m.toolCalls?.some((c) => c.id === 'c1'));
      },
      async chat(req) {
        seen.push(structuredClone(req));
        if (req.stripReasoning) held = false;
        const base = { content: '', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
        if (seen.length === 1) {
          held = true;
          return { ...base, toolCalls: [{ id: 'c1', name: 'read', args: { path: 'math.js' } }] };
        }
        if (seen.length === 2) throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'reasoning');
        if (seen.length === 3) {
          return { ...base, toolCalls: [{ id: 'c2', name: 'set_check', args: { cmd: CHECK } }, { id: 'c3', name: 'edit', args: { path: 'math.js', old: 'return a - b;', new: 'return a + b;' } }] };
        }
        return { ...base, toolCalls: [{ id: 'fin', name: 'finish', args: { summary: 'done' } }] };
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    expect(res.status).toBe('done');
    expect(seen).toHaveLength(4);
    expect(seen[1]!.messages.some((m) => m.reasoningDetails !== undefined || m.toolCalls?.some((c) => c.extra))).toBe(false);
    expect(seen[2]!.stripReasoning).toBe(true);
    expect(s.ledger.ofType('request_sanitized')).toEqual([expect.objectContaining({ status: 400, dropped: 'reasoning' })]);
  });

  test('a 400 rejection with nothing to sanitize ends the run instead of retrying in a loop', async () => {
    const s = setup();
    let asks = 0;
    const llm: LLM = {
      async chat() {
        asks++;
        throw new RequestRejectedError('LLM request rejected: HTTP 400', 400);
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    expect(res.status).toBe('infra_error');
    expect(asks).toBe(1);
    expect(s.ledger.ofType('request_sanitized')).toHaveLength(0);
  });
  test('a plain 400 that names neither pictures nor reasoning drops nothing and ends the run', async () => {
    const s = setup();
    const seen: ChatRequest[] = [];
    const llm: LLM = {
      async chat(req) {
        seen.push(structuredClone(req));
        throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'other', 'messages[0]: input is required');
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js', [{ mime: 'image/png', data: 'aGVsbG8=' }]);
    expect(res.status).toBe('infra_error');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.messages.some((m) => m.images?.length)).toBe(true);
    expect(s.ledger.ofType('request_sanitized')).toHaveLength(0);
    // The server's own words reach the person (result.detail, the ledger) but not the summary the model can read.
    expect(res.detail).toBe('messages[0]: input is required');
    expect(res.summary).not.toContain('input is required');
    expect(s.ledger.ofType('infra_error')[0]!.detail).toBe('messages[0]: input is required');
  });

  test('a reasoning rejection resends the turn once stripped of vendor reasoning, pictures untouched', async () => {
    const s = setup();
    const seen: ChatRequest[] = [];
    const llm: LLM = {
      async chat(req) {
        seen.push(structuredClone(req));
        const base = { content: '', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
        if (seen.length === 1) {
          return {
            ...base,
            reasoningDetails: [{ type: 'reasoning.text', text: 'plan' }],
            toolCalls: [{ id: 'c1', name: 'read', args: { path: 'math.js' }, extra: { extra_content: { google: { thought_signature: 'sig' } } } }],
          };
        }
        if (seen.length === 2) throw new RequestRejectedError('LLM request rejected: HTTP 400', 400, 'reasoning');
        if (seen.length === 3) {
          return { ...base, toolCalls: [{ id: 'c2', name: 'set_check', args: { cmd: CHECK } }, { id: 'c3', name: 'edit', args: { path: 'math.js', old: 'return a - b;', new: 'return a + b;' } }] };
        }
        return { ...base, toolCalls: [{ id: 'fin', name: 'finish', args: { summary: 'done' } }] };
      },
    };
    const res = await runAgent(s.deps(llm), 'Fix add in math.js');
    expect(res.status).toBe('done');
    // Physical resend of turn 2 only: logic turns are read, edit, finish.
    expect(seen).toHaveLength(4);
    expect(seen[1]!.stripReasoning).toBeUndefined();
    expect(seen[1]!.messages.some((m) => m.toolCalls?.some((c) => c.extra))).toBe(true);
    expect(seen[2]!.stripReasoning).toBe(true);
    expect(seen[2]!.messages.some((m) => m.toolCalls?.some((c) => c.extra))).toBe(false);
    expect(seen[2]!.messages.some((m) => m.reasoningDetails !== undefined)).toBe(false);
    expect(s.ledger.ofType('request_sanitized')).toEqual([expect.objectContaining({ status: 400, dropped: 'reasoning' })]);
  });

  test('an over-long tool output is filed whole and the model is told where, so it need not re-run', async () => {
    const s = setup();
    const big = "console.log('H'.repeat(400) + 'MIDDLE' + 'M'.repeat(120000) + 'T'.repeat(400))";
    const m = new Model([
      calls(['bash', { cmd: `node -e "${big}"` }]),
      calls(['set_check', { cmd: CHECK }], FIX),
      calls(FINISH),
    ]);
    const res = await runAgent(s.deps(m), 'Fix add in math.js');
    expect(res.status).toBe('done');
    expect(m.sawText('full output: .anu/runs/r1/outputs/')).toBe(true);
    const filed = readdirSync(join(s.root, '.anu', 'runs', 'r1', 'outputs'));
    expect(filed).toHaveLength(1);
    expect(readFileSync(join(s.root, '.anu', 'runs', 'r1', 'outputs', filed[0]!), 'utf8')).toContain('MIDDLE');
  });

  test('the first request goes out before the pre-turn snapshot lands, but no tool runs until it has', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }], FIX), calls(FINISH)]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const running = runAgent({ ...s.deps(m), beforeTools: () => gate }, 'Fix add in math.js');
    // Give the loop its first request and reply; the edit must still be waiting on the gate.
    await Bun.sleep(300);
    expect(m.requests.length).toBe(1);
    expect(s.math()).toContain('return a - b;');
    release();
    const res = await running;
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(s.math()).toContain('return a + b;');
    expect(m.requests.length).toBe(2);
  });

  test('a snapshot that never landed fails closed: the request happened, zero tools ran', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }], FIX), calls(FINISH)]);
    const res = await runAgent({ ...s.deps(m), beforeTools: async () => { throw new InfraError('no snapshot'); } }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'infra_error' });
    expect(m.requests.length).toBe(1);
    expect(s.math()).toContain('return a - b;');
  });

});

describe('library index in the loop', () => {
  const JAR = '/root/.gradle/caches/modules-2/files-2.1/io.reactivex.rxjava2/rxjava/2.2.12/abc/rxjava-2.2.12.jar';
  const WARM = ['Function', 'BiFunction', 'Function3']
    .map((c) => `class\tio.reactivex.functions\t${c}\t\t${JAR}`)
    .join('\n');
  const JAVAC = [
    '/work/src/main/java/Hangman.java:3: error: cannot find symbol',
    'import io.reactivex.functions.Function2;',
    '                             ^',
    '  symbol:   class Function2',
    '  location: package io.reactivex.functions',
    '1 error',
  ].join('\n');

  test('a failed command gets the missing-name hint, lookup answers, and the tool is offered', async () => {
    const { LibIndex } = await import('../../src/libindex/index');
    const { Store } = await import('../../src/libindex/store');
    const run = async (script: string) =>
      script.includes("'io.reactivex.functions.BiFunction'")
        ? { code: 0, output: 'public interface io.reactivex.functions.BiFunction<T1, T2, R> {\n  public abstract R apply(T1, T2);\n}', timedOut: false }
        : !script.startsWith('javap') && script.includes('modules-2')
          ? { code: 0, output: WARM, timedOut: false }
          : { code: 1, output: '', timedOut: false };
    const lib = new LibIndex(new Store(':memory:'), run, ['java']);
    await lib.warm();
    const s = setup({ ...fixtureFiles('js-add'), 'err.txt': `${JAVAC}\n` });
    const m = new Model([
      calls(['bash', { cmd: 'cat err.txt; exit 1' }], ['lookup', { query: 'io.reactivex.functions.BiFunction' }]),
      calls(['set_check', { cmd: CHECK }]),
      calls(FIX),
      calls(FINISH),
    ]);
    const res = await runAgent({ ...s.deps(m), lib }, 'Fix add in math.js');
    expect(res).toMatchObject({ status: 'done', verified: true });
    expect(m.requests[0].tools?.some((t) => t.name === 'lookup')).toBe(true);
    expect(m.sawText('`Function2` does not exist in io.reactivex.functions')).toBe(true);
    expect(m.sawText('BiFunction<T1, T2, R>')).toBe(true);
    expect(m.sawText('`io.reactivex.functions.BiFunction` (java) contains:')).toBe(true);
    const ledger = readFileSync(join(s.root, '.anu', 'runs', 'r1', 'ledger.jsonl'), 'utf8');
    expect(ledger).toContain('"libindex_hint"');
    expect(ledger).toContain('"lookup"');
  });

  test('without an index the lookup tool is not offered', async () => {
    const s = setup();
    const m = new Model([calls(['set_check', { cmd: CHECK }]), calls(FIX), calls(FINISH)]);
    await runAgent(s.deps(m), 'Fix add in math.js');
    expect(m.requests[0].tools?.some((t) => t.name === 'lookup')).toBe(false);
  });
});
