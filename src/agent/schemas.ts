/** The tools a run is offered: the built-ins, the checks and finish, with the prompt mode picking the guide (fullprompt.ts). */

import { bashTool } from '../tools/bash';
import { editTool, globTool, grepTool, readTool, writeTool } from '../tools/fs';
import { lookupTool } from '../tools/lookup';
import { noteTool } from '../tools/meta';
import type { Tool } from '../tools/types';
import { fullSchemas } from './fullprompt';
import { BASELINE, FINISH, SET_CHECK } from './tools';
import type { AgentDeps } from './state';

const TOOLS: Tool[] = [readTool, editTool, writeTool, globTool, grepTool, bashTool, noteTool];
const SCHEMAS = [...TOOLS.map((t) => t.schema), SET_CHECK, BASELINE, FINISH];
const LIB_SCHEMAS = [...SCHEMAS.slice(0, TOOLS.length), lookupTool.schema, ...SCHEMAS.slice(TOOLS.length)];
/** lookup is offered only when the run has a library index. */
const FULL = { plain: fullSchemas(SCHEMAS), lib: fullSchemas(LIB_SCHEMAS) };
export type PromptMode = 'short' | 'long' | 'full';
export const promptModeFromEnv = (env: Record<string, string | undefined>): PromptMode =>
  env.ANU_PROMPT === 'full' ? 'full' : env.ANU_PROMPT === 'long' ? 'long' : 'short';
export const modeOf = (deps: AgentDeps): PromptMode => deps.promptMode ?? promptModeFromEnv(process.env);
const baseSchemas = (deps: AgentDeps) =>
  modeOf(deps) === 'full' ? (deps.lib ? FULL.lib : FULL.plain) : deps.lib ? LIB_SCHEMAS : SCHEMAS;
const allSchemas = (deps: AgentDeps) =>
  deps.extraTools?.length ? [...baseSchemas(deps), ...deps.extraTools.map((t) => t.schema)] : baseSchemas(deps);
/** Whether a subagent limited to `only` may use the tool; the checks run commands, so they come with bash. */
export const allowed = (only: string[] | undefined, name: string) =>
  !only || name === FINISH.name || only.includes(name) || ((name === SET_CHECK.name || name === BASELINE.name) && only.includes('bash'));
export const schemasFor = (deps: AgentDeps) => (deps.only ? allSchemas(deps).filter((s) => allowed(deps.only, s.name)) : allSchemas(deps));
const BY_NAME = new Map([...TOOLS, lookupTool].map((t) => [t.schema.name, t]));

/** The tool a call names: a built-in (lookup included) or one the chat added; undefined when there is none. */
export function resolveTool(deps: AgentDeps, name: string): Tool | undefined {
  return BY_NAME.get(name) ?? deps.extraTools?.find((t) => t.schema.name === name);
}
