import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { turnFacts } from '../../src/agent/facts';
import { Session } from '../../src/agent/session';
import { newState, type AgentDeps } from '../../src/agent/state';
import { HeadlessAsker } from '../../src/ask/asker';
import { Ledger } from '../../src/ledger/ledger';
import { profileFor } from '../../src/llm/profiles';
import type { LLM } from '../../src/llm/types';

const llm: LLM = {
  async chat() {
    throw new Error('not called');
  },
};

function setup(profile = profileFor('fake-model'), sessionModel = 'fake-model') {
  const dir = mkdtempSync(join(tmpdir(), 'parmanu-facts-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const deps: AgentDeps = {
    root: dir,
    llm,
    profile,
    asker: new HeadlessAsker(),
    ledger,
    wallMs: 120_000,
    includeGlobal: false,
    window: 32768,
    sessionPath: join(dir, 'session.jsonl'),
  };
  const session = new Session(deps.sessionPath);
  session.start({ task: 't', model: sessionModel, base: 'abc', window: 32768 }, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'task' },
  ]);
  const a = newState(deps, session, 'task', 'abc');
  return { a, ledger };
}

describe('turnFacts signals', () => {
  test('no cost is shown when the model has no price', () => {
    const { a, ledger } = setup();
    ledger.append('llm', { prompt: 1000, completion: 500 });
    expect(turnFacts(a)).not.toContain('cost ~');
  });

  test('a priced model shows the run cost from the ledger usage, cache hits at the cache rate', () => {
    const profile = { ...profileFor('fake-model'), cost: { input: 3, output: 15, cacheRead: 0.3 } };
    const { a, ledger } = setup(profile);
    ledger.append('llm', { prompt: 1_000_000, completion: 500_000, cached: 100_000 });
    // (900k * $3 + 100k * $0.3 + 500k * $15) / 1M = $10.23
    expect(turnFacts(a)).toContain('cost ~$10.23');
  });

  test('a stored cost is summed as written, not repriced at the current model rates', () => {
    const profile = { ...profileFor('fake-model'), cost: { input: 3, output: 15, cacheRead: 0.3 } };
    const { a, ledger } = setup(profile, 'old-model');
    // Priced when ledgered under the old model; at today's rates this usage would read $10.23.
    ledger.append('llm', { prompt: 1_000_000, completion: 500_000, cached: 100_000, cost: 1.5 });
    expect(turnFacts(a)).toContain('cost ~$1.50');
    // The sum is cached by record count, and a new record invalidates it.
    ledger.append('llm', { prompt: 0, completion: 0, cost: 0.5 });
    expect(turnFacts(a)).toContain('cost ~$2.00');
  });

  test('a model changed since the session began is said plainly', () => {
    const { a } = setup(profileFor('new-model'), 'old-model');
    const facts = turnFacts(a);
    expect(facts).toContain('Model changed');
    expect(facts).toContain('old-model');
    expect(facts).toContain('new-model');
  });

  test('the same model says nothing about a change', () => {
    const { a } = setup();
    expect(turnFacts(a)).not.toContain('Model changed');
  });

  test('no-op state lines are omitted, and appear only when there is something to act on', () => {
    const { a } = setup();
    expect(turnFacts(a)).not.toContain('Green checkpoint');
    expect(turnFacts(a)).not.toContain('Last edit failed');
    expect(turnFacts(a)).not.toContain('Files touched by the last tool batch');
    a.green = { files: {}, diff: '' };
    a.greenTurn = 3;
    a.lastEditFailed = true;
    a.refusedTurns = 2;
    const facts = turnFacts(a);
    expect(facts).toContain('Green checkpoint: yes (turn 3)');
    expect(facts).toContain('Last edit failed: yes; repeated tool refusals: 2.');
  });

  test('the progress line is off by default and appears after five silent turns when opted in', () => {
    const { a } = setup();
    a.turn = 7;
    a.lastTextTurn = 1;
    expect(turnFacts(a)).not.toContain('Progress:');
    a.deps.progressNudge = true;
    expect(turnFacts(a)).toContain('Progress: 5 turns');
    a.lastTextTurn = 6;
    expect(turnFacts(a)).not.toContain('Progress:');
  });
});
