/** The agent run's public surface; what sits behind it is mapped in CONTEXT.md, under "Module seams". */
export type { AgentDeps } from './state';
export { promptModeFromEnv } from './schemas';
export { contextParts } from './prompts';
export { runAgent, resumeAgent, continueAgent, compactNow, DEFAULT_THINK, adaptiveThinkFromEnv, thinkFromEnv } from './loop';
