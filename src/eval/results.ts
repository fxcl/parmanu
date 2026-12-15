import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from './configs';
import type { Lang } from './exercise';
import type { Split } from './split';

export interface EvalResult {
  config: Config;
  model: string;
  exercise: string;
  lang: Lang;
  split: Split;
  parmanuCommit: string;
  benchCommit: string;
  startedAt: string;
  wallMs: number;
  agentExit: number | null;
  agentTimedOut: boolean;
  claimed: boolean | null;
  passed: boolean;
  testExit: number | null;
  testTimedOut: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  asks: number | null;
  falseClaimsCaught: number | null;
  parseFailures: number | null;
  /** Ledger diagnostics are absent in older result files and null when no complete event stream was captured. */
  llmReplies?: number | null;
  emptyReplyRetries?: number | null;
  compactions?: number | null;
  argAliases?: number | null;
  argCoercions?: number | null;
  testTail: string;
  /** The agent stopped Docker or deleted the scoring image during its run; both were restored before scoring. Its own test runs failed meanwhile. */
  imageLost?: boolean;
  /** The agent ran past the wall mark into the grace minutes; a pass here is a time problem, not a capability one. */
  late?: boolean;
}

export const resultKey = (r: Pick<EvalResult, 'config' | 'model' | 'exercise'>) => `${r.config}|${r.model}|${r.exercise}`;

export function appendResult(path: string, r: EvalResult): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(r)}\n`);
}

/** Later lines win, so a rerun replaces an earlier result. A torn last line is skipped. */
export function readResults(path: string): EvalResult[] {
  if (!existsSync(path)) return [];
  const byKey = new Map<string, EvalResult>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as EvalResult;
      byKey.set(resultKey(r), r);
    } catch {
      // torn line from an interrupted run
    }
  }
  return [...byKey.values()];
}
