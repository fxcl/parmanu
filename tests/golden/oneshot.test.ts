import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESIGN_SYSTEM } from '../../src/agent/design';
import { main, type CliIO } from '../../src/cli';
import type { ChatRequest, ChatResult, LLM, ToolCall } from '../../src/llm/types';
import { fixtureFiles, makeRepo } from '../helpers/repo';

/**
 * The 45/45 guard. `anu run --agent` with the 45/45 environment must send the same requests, for the same scripted
 * model, as it did at a339c66 (the commit that scored 45/45). The fixture was rebased for the request-quality change: the prompt now has an explicit authority boundary,
 * request-only harness context and the restored check guidance. Rebase it again only when a request change is intended
 * and reviewed.
 */
export const ENV_45: Record<string, string> = {
  ANU_RACE: '0',
  ANU_LOOP: '0',
  ANU_TEMPERATURE: '1.0',
  ANU_PROMPT: 'full',
  ANU_DESIGN: '1',
  ANU_CALLSITE: '1',
  ANU_HANG: '1',
  ANU_WHY: '1',
};
/** Every variable that changes the harness; the test clears them so the developer's shell cannot leak in. */
export const HARNESS_VARS = [
  ...Object.keys(ENV_45),
  'ANU_RESTART',
  'ANU_ADAPTIVE_THINK',
  'ANU_THINK',
  'ANU_DESIGN_CHECKS',
  'ANU_DESIGN_MAX',
  'ANU_DESIGN_FLOOR',
  'ANU_DESIGN_NEAR',
  'ANU_RACE_LANES',
  'ANU_EXEC',
  'ANU_BASE_URL',
];
export const FIXTURE = join(import.meta.dir, 'oneshot.fixture.json');
export const TASK = 'Fix add in math.js';

let n = 0;
const calls = (...cs: Array<[string, Record<string, unknown>]>): Partial<ChatResult> => ({
  toolCalls: cs.map(([name, args]): ToolCall => ({ id: `g${++n}`, name, args })),
});

/** A scripted model that also answers the harness's side requests (compaction, design), so the script stays short. */
export class GoldenModel implements LLM {
  requests: ChatRequest[] = [];
  /** The profile the CLI built for the model: it carries the temperature, which the client adds to the wire request. */
  profile: unknown = null;
  private script: Partial<ChatResult>[];
  constructor() {
    n = 0;
    this.script = [
      calls(['read', { path: 'math.js' }]),
      calls(['edit', { path: 'math.js', old: 'return a - b;', new: 'return a + b;' }]),
      calls(['finish', { summary: 'fixed add' }]),
    ];
  }
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(structuredClone({ ...req, signal: undefined }));
    const base = { content: '', toolCalls: [], parseFailures: 0, usage: { prompt: 0, completion: 5 } };
    const last = req.messages.at(-1);
    if (last?.role === 'user' && last.content.startsWith('Your context is nearly full')) return { ...base, content: '## Task status\nfix add' };
    if (req.messages[0]?.content === DESIGN_SYSTEM) return { ...base, content: 'A: add returns a + b' };
    const r = this.script.shift();
    if (!r) throw new Error(`golden script ran out at request ${this.requests.length}`);
    return { ...base, ...r };
  }
}

/** Drops what legitimately differs between runs: the temp repo path, the deadline-based timeout, test durations. */
export function normalize(model: GoldenModel, root: string): string {
  const roots = [root, root.replaceAll('\\', '/'), JSON.stringify(root).slice(1, -1)];
  let s = JSON.stringify(
    { profile: model.profile, requests: model.requests.map(({ timeoutMs: _t, signal: _s, ...r }) => r) },
    null,
    1,
  );
  for (const r of roots) s = s.split(r).join('<ROOT>');
  return s.replace(/duration_ms[\\":\s]*[\d.]+/g, 'duration_ms X').replace(/\d+(\.\d+)?ms\b/g, 'Xms');
}

export function goldenIO(cwd: string, model: GoldenModel, env: Record<string, string | undefined>): CliIO {
  return {
    out: () => {},
    err: () => {},
    env,
    cwd,
    isTTY: false,
    makeLLM: (profile) => {
      model.profile = profile;
      return model;
    },
  };
}

export function compareToFixture(actual: string): void {
  if (!existsSync(FIXTURE)) writeFileSync(FIXTURE, actual);
  expect(actual).toBe(readFileSync(FIXTURE, 'utf8'));
}

describe('golden: the 45/45 one-shot path', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of HARNESS_VARS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of HARNESS_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('run --agent with the 45/45 environment sends the recorded requests', async () => {
    // At a339c66 the harness read its switches from process.env, so they go there as well as into io.env.
    Object.assign(process.env, ENV_45);
    const root = makeRepo(fixtureFiles('js-add'));
    const model = new GoldenModel();
    const env = { ...ENV_45, ANU_MODEL: 'fake-model', ANU_CTX: '32768', ANU_LIBINDEX: '0' };
    const code = await main(['run', '--agent', '--headless', '--no-global', '--wall-min', '30', TASK], goldenIO(root, model, env));
    expect(code).toBe(0);
    compareToFixture(normalize(model, root));
  }, 120_000);

  test('-p with no settings files sends the same requests: the defaults are the 45/45 switches', async () => {
    // process.env has no harness variables here (beforeEach), so every switch must reach the agent explicitly.
    const root = makeRepo(fixtureFiles('js-add'));
    const home = mkdtempSync(join(tmpdir(), 'parmanu-home-'));
    const model = new GoldenModel();
    const env = { ANU_CTX: '32768', ANU_LIBINDEX: '0', ANU_HOME: home };
    const code = await main(['-p', '--model', 'fake-model', '--no-global', TASK], goldenIO(root, model, env));
    expect(code).toBe(0);
    compareToFixture(normalize(model, root));
  }, 120_000);
});
