import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadlessAsker } from '../../src/ask/asker';
import { runForeman } from '../../src/foreman/foreman';
import type { RunDeps } from '../../src/run/types';
import { Ledger } from '../../src/ledger/ledger';
import { InfraError } from '../../src/llm/client';
import { profileFor } from '../../src/llm/profiles';
import { call, FakeLLM, say, type Turn } from '../helpers/fake-llm';
import { fixtureFiles, makeRepo } from '../helpers/repo';

const TASK = 'Fix the add function in math.js so the adds test passes';

function deps(script: Turn[]): { d: RunDeps; llm: FakeLLM } {
  const root = makeRepo(fixtureFiles('js-add'));
  const llm = new FakeLLM(script);
  const d: RunDeps = {
    root,
    llm,
    profile: profileFor('fake-model'),
    asker: new HeadlessAsker(),
    ledger: new Ledger(join(root, '.anu', 'runs', 'test', 'ledger.jsonl')),
    wallMs: 10 * 60_000,
    home: mkdtempSync(join(tmpdir(), 'parmanu-home-')),
    includeGlobal: false,
    // The scripts below walk the planned flow; the fast path has its own test.
    fastPath: false,
  };
  return { d, llm };
}

const UNDERSTAND = [
  call('read', { path: 'math.js' }),
  call('submit_understanding', {
    goal: 'Make add return the sum of a and b',
    acceptance: ['the adds test passes'],
    relevant_files: ['math.js', 'test-math.js'],
    unknowns: [],
    verify_cmd: '',
    confidence: 'high',
  }),
  say('Make add return the sum of its two arguments so the adds test passes.'),
  say('Make add return the sum of its two arguments so the adds test passes.'),
  call('submit_plan', { items: [{ text: 'Fix add in math.js to return a + b', files: ['math.js'], done_when: 'the adds test passes' }], confidence: 'high' }),
];
const FIX = call('edit', { path: 'math.js', old: 'return a - b;', new: 'return a + b;' });
const DONE_OK = call('done', { summary: 'add now returns a + b', files_changed: ['math.js'], tests_passed: true });
const diagnosis = (evidence: string) =>
  call('submit_diagnosis', { symptom: 'the step failed', cause: 'add subtracts instead of adding', evidence, next_action: 'change - to + in add' });

describe('runForeman', () => {
  test('happy path: understand, plan, one step, verified', async () => {
    const { d, llm } = deps([...UNDERSTAND, FIX, call('bash', { cmd: 'node --test --test-reporter=tap' }), DONE_OK]);
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true, falseClaims: 0, changed: ['math.js'] });
    expect(llm.remaining).toBe(0);
    expect(readFileSync(join(d.root, 'math.js'), 'utf8')).toContain('a + b');
    expect(r.summary).toContain('parmanu done (verified)');
    expect(d.ledger.ofType('final')).toHaveLength(1);
  }, 60_000);

  test('steps see the files the understanding found relevant, such as the tests, not just the file they edit', async () => {
    const { d, llm } = deps([...UNDERSTAND, FIX, DONE_OK]);
    await runForeman(d, TASK);
    // Request 6 is the first turn of step 1.
    const stepBrief = llm.requests[5].messages[1].content;
    expect(stepBrief).toContain('## math.js');
    expect(stepBrief).toContain('## test-math.js');
  }, 60_000);

  test('once a step turns the failing tests green, the remaining steps are skipped', async () => {
    const twoSteps = [
      ...UNDERSTAND.slice(0, -1),
      call('submit_plan', {
        items: [
          { text: 'Fix add in math.js to return a + b', files: ['math.js'], done_when: 'the adds test passes' },
          { text: 'Tidy up the comments in math.js', files: ['math.js'], done_when: 'comments read well' },
        ],
        confidence: 'high',
      }),
    ];
    const { d, llm } = deps([...twoSteps, FIX, DONE_OK]);
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true });
    expect(llm.remaining).toBe(0);
    expect(d.ledger.ofType('tests_green')).toHaveLength(1);
  }, 60_000);

  test('a retry that finds the earlier attempt already made the change can finish without editing again', async () => {
    // Attempt 1 edits, then spends its remaining turns checking and never calls done.
    const checking = Array.from({ length: 11 }, (_, i) => call('read', { path: 'math.js', offset: i + 1 }));
    const { d, llm } = deps([...UNDERSTAND, FIX, ...checking, diagnosis('return a + b;'), DONE_OK]);
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true });
    expect(llm.remaining).toBe(0);
    expect(d.ledger.ofType('capsule_end').filter((e: any) => e.label === 'step 1').map((e: any) => e.status)).toEqual(['budget', 'finished']);
    expect(d.ledger.ofType('step_failed')).toHaveLength(0);
    // Request 19 is the first turn of attempt 2, after one diagnosis turn: it is told what attempt 1 already did.
    const retryBrief = String(llm.requests[18].messages[1].content);
    expect(retryBrief).toContain('Your previous attempt');
    expect(retryBrief).toContain('edit math.js');
  }, 60_000);

  test('understand gets a last turn to submit, and its notes and the files it read reach the plan', async () => {
    const reads = ['math.js', 'test-math.js', 'math.js', 'test-math.js', 'math.js', 'test-math.js'].map((p, i) => call('read', { path: p, offset: i + 1 }));
    const { d, llm } = deps([
      ...reads,
      call('note', { text: 'Only math.js needs to change; the tests are complete.' }),
      call('read', { path: 'math.js', offset: 9 }),
      ...UNDERSTAND.slice(2),
      FIX,
      DONE_OK,
    ]);
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true });
    // Turn 8 of understand offered only submit_understanding.
    expect(llm.requests[7].tools!.map((t) => t.name)).toEqual(['submit_understanding']);
    const u = d.ledger.ofType('understanding')[0];
    expect(u.fallback).toBe(true);
    expect(u.relevant_files).toEqual(['math.js', 'test-math.js']);
    // Request 11 is the plan; it sees the note.
    expect(String(llm.requests[10].messages[1].content)).toContain('Only math.js needs to change');
  }, 60_000);

  test('a false done claim is caught, counted, diagnosed with real evidence, and both reach the retry', async () => {
    const { d, llm } = deps([...UNDERSTAND, DONE_OK, diagnosis('expected 4 but got 0'), diagnosis('return a - b;'), FIX, DONE_OK]);
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true, falseClaims: 1 });
    expect(llm.remaining).toBe(0);
    // Request 7 is the diagnosis: it cannot change files.
    const diagTools = llm.requests[6].tools!.map((t) => t.name);
    expect(diagTools).toContain('submit_diagnosis');
    for (const t of ['edit', 'write', 'bash']) expect(diagTools).not.toContain(t);
    // The invented evidence was rejected, so request 8 carries the rejection.
    expect(String(llm.requests[7].messages.at(-1)!.content)).toContain('copied exactly');
    expect(d.ledger.ofType('diagnosis')).toHaveLength(1);
    // Request 9 is the first turn of the retry capsule.
    const retryBrief = String(llm.requests[8].messages[1].content);
    expect(retryBrief).toContain('claim_match');
    expect(retryBrief).toContain('Cause: add subtracts instead of adding');
    expect(retryBrief).toContain('Do next: change - to + in add');
  }, 60_000);

  test('an infra error ends the run as infra_error', async () => {
    const { d } = deps([
      () => {
        throw new InfraError('router unreachable');
      },
    ]);
    const r = await runForeman(d, TASK);
    expect(r.status).toBe('infra_error');
    expect(d.ledger.ofType('infra_error')).toHaveLength(1);
  }, 60_000);

  test('each successful edit in a step runs the check and shows the result in the same tool output', async () => {
    const { d, llm } = deps([...UNDERSTAND, FIX, DONE_OK]);
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true });
    // Request 7 answers the edit made on request 6.
    const out = String(llm.requests[6].messages.at(-1)!.content);
    expect(out).toContain('edited math.js');
    expect(out).toContain('passed after this change');
  }, 60_000);

  test('when the understanding names one source file, planning is skipped and one step does the work', async () => {
    const { d, llm } = deps([...UNDERSTAND.slice(0, -1), FIX, DONE_OK]);
    d.fastPath = true;
    const r = await runForeman(d, TASK);
    expect(r).toMatchObject({ status: 'done', verified: true });
    expect(llm.remaining).toBe(0);
    expect(llm.requests.some((q) => q.tools?.some((t) => t.name === 'submit_plan'))).toBe(false);
    expect(d.ledger.ofType('plan')[0]).toMatchObject({ fast: true, items: [expect.objectContaining({ files: ['math.js'] })] });
  }, 60_000);
});
