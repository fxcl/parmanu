import { join } from 'node:path';
import {
  type AgentDeps,
  adaptiveThinkFromEnv,
  callSiteFromEnv,
  designFromEnv,
  detectWindow,
  hangFromEnv,
  loopFromEnv,
  promptModeFromEnv,
  restartFromEnv,
  thinkFromEnv,
  whyFromEnv,
} from '../agent/agent';
import type { RunDeps } from '../run/types';
import { LibIndex } from '../libindex/index';
import { resolveVerifyCmd } from '../verify/verify';

export type Env = Record<string, string | undefined>;

export interface AgentSetup {
  base: RunDeps;
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
  env: Env;
  runId: string;
  /**
   * Hand the agent its harness switches read from `env`, so it never reads process.env (chat and -p, whose env has
   * the settings applied). False for `anu run` / `resume`: they keep reading process.env as at a339c66.
   */
  explicit: boolean;
  err(s: string): void;
}

/** Every AgentDeps field the agent would otherwise read from process.env. */
export function harnessFromEnv(env: Env): Partial<AgentDeps> {
  return {
    promptMode: promptModeFromEnv(env),
    loop: loopFromEnv(env),
    restart: restartFromEnv(env),
    design: designFromEnv(env),
    callsite: callSiteFromEnv(env),
    hang: hangFromEnv(env),
    why: whyFromEnv(env),
    adaptiveThink: adaptiveThinkFromEnv(env),
  };
}

export async function buildAgentDeps(s: AgentSetup): Promise<{ deps: AgentDeps; close(): void }> {
  const { base, env } = s;
  const win = await detectWindow(s.baseUrl, s.model, s.apiKey, env);
  if (win.source === 'default') s.err(`  (could not measure the context window; assuming ${win.tokens} tokens. Set ANU_CTX to override.)`);
  // The project's own test command, when anu.toml names one, gates finish and lets a second server slot race.
  const verify = resolveVerifyCmd(base.root, {});
  const projectVerify = verify?.source === 'config' ? verify.cmd : undefined;
  const raceEnv = env.ANU_RACE;
  const racing = Boolean(projectVerify) && raceEnv !== '0' && (raceEnv === '1' || (win.slots ?? 1) >= 2);
  // The installed libraries, indexed in the background: lookup answers from it and failed checks get hints.
  const lib = await LibIndex.open(base.root, { ledger: base.ledger, env });
  const deps: AgentDeps = {
    ...base,
    ...(lib ? { lib } : {}),
    think: thinkFromEnv(env),
    window: win.tokens,
    sessionPath: join(base.root, '.anu', 'runs', s.runId, 'session.jsonl'),
    ...(projectVerify ? { projectVerify } : {}),
    // One sampling lane per slot beyond the agent's: np=4 gives three. ANU_RACE_LANES overrides.
    ...(racing ? { race: { lanes: Number(env.ANU_RACE_LANES) || Math.max(1, (win.slots ?? 2) - 1) } } : {}),
    ...(s.explicit ? harnessFromEnv(env) : {}),
  };
  return { deps, close: () => lib?.close() };
}
