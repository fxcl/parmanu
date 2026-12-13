/**
 * The agent run's public surface; what sits behind it is mapped in CONTEXT.md, under "Module seams".
 * Production code under `src/` outside `src/agent/` imports nothing behind this file directly: the boundary
 * test in tests/ fails on a new bypass. Tests are exempt; `tests/agent/` imports internals white-box on
 * purpose. Inside the package the same rule holds for `src/session/` (assembly)
 * and `src/sessions/` (run storage), whose names differ only by the trailing "s".
 */
export type { AgentDeps, ChatHooks, CheckRun, CoreDeps, Persisted, PolicyOpts, State } from './state';
export { newState, restoreState } from './state';
export { Session, Session as SessionFile, estimate, type SessionRecord } from './session';
export { turnFacts } from './facts';
export { estimateInputTokens, estimateTotalTokens } from './request';
export { promptModeFromEnv } from './schemas';
export { contextParts } from './prompts';
export { runAgent, resumeAgent, continueAgent, compactNow, DEFAULT_THINK, adaptiveThinkFromEnv, thinkFromEnv } from './loop';
export {
  type Checkpoint,
  type Writes,
  baseProblem,
  checkpointProblem,
  damagedCheckpoint,
  filesProblem,
  fileStates,
  restoreCheckpoint,
  takeCheckpoint,
  writeFiles,
} from './checkpoint';
export { detectWindow } from './window';
export { loopFromEnv } from './looper';
export { restartFromEnv } from './restart';
export { designFromEnv } from './design';
export { callSiteFromEnv } from './callsite';
export { hangFromEnv } from './hang';
export { whyFromEnv } from './why';
