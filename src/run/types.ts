import type { Asker } from '../ask/asker';
import type { Ledger } from '../ledger/ledger';
import type { Profile } from '../llm/profiles';
import type { LLM } from '../llm/types';

/**
 * The types every way of running the agent shares: the chat runtime, the foreman runs and the SDK.
 * They live here, not in foreman, so the lower layers never depend on a product mode.
 */
export interface RunDeps {
  root: string;
  llm: LLM;
  profile: Profile;
  asker: Asker;
  ledger: Ledger;
  wallMs: number;
  includeGlobal: boolean;
  home?: string;
  shellTimeoutMs?: number;
  verifyTimeoutMs?: number;
  /** Set false to skip the two temperature-0.7 goal samples (saves two calls). */
  ambiguityCheck?: boolean;
  /** When the understanding names a single source file, skip the plan capsule and do the work in one step. Default on. */
  fastPath?: boolean;
}

export type RunStatus = 'done' | 'failed' | 'stopped' | 'infra_error';

export interface RunResult {
  status: RunStatus;
  verified: boolean;
  changed: string[];
  falseClaims: number;
  asks: number;
  assumptions: number;
  summary: string;
  /** The rejected request's own server message, for the person reading the failure. It rides beside
   * `summary`, never in it: summaries reach the model (subagent results), server text must not. */
  detail?: string;
}
