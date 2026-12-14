/** The tools a run is offered: the built-ins, the checks and finish, with the prompt mode picking the guide (fullprompt.ts). */

import { bashTool } from '../tools/bash';
import { editTool, globTool, grepTool, readTool, writeTool } from '../tools/fs';
import type { ToolSchema } from '../llm/types';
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
export type PromptMode = 'short' | 'long' | 'full' | 'freehand';
export const promptModeFromEnv = (env: Record<string, string | undefined>): PromptMode =>
  env.ANU_PROMPT === 'full' ? 'full' : env.ANU_PROMPT === 'long' ? 'long' : env.ANU_PROMPT === 'freehand' ? 'freehand' : 'short';
export const modeOf = (deps: AgentDeps): PromptMode => deps.promptMode ?? promptModeFromEnv(process.env);
const baseSchemas = (deps: AgentDeps) =>
  modeOf(deps) === 'full' ? (deps.lib ? FULL.lib : FULL.plain) : deps.lib ? LIB_SCHEMAS : SCHEMAS;
const allSchemas = (deps: AgentDeps) => {
  const out = [...baseSchemas(deps)];
  const names = new Set(out.map((s) => s.name));
  for (const tool of deps.extraTools ?? []) {
    if (names.has(tool.schema.name)) {
      if (!deps.ledger.ofType('tool_duplicate').some((r) => r.name === tool.schema.name)) deps.ledger.append('tool_duplicate', { name: tool.schema.name });
      continue;
    }
    names.add(tool.schema.name);
    out.push(tool.schema);
  }
  return out;
};
/** Whether a subagent limited to `only` may use the tool; the checks run commands, so they come with bash. */
export const allowed = (only: string[] | undefined, name: string) =>
  !only || name === FINISH.name || only.includes(name) || ((name === SET_CHECK.name || name === BASELINE.name) && only.includes('bash'));
export const schemasFor = (deps: AgentDeps) => (deps.only ? allSchemas(deps).filter((s) => allowed(deps.only, s.name)) : allSchemas(deps));

/** Other names a small model writes for a required argument, by that argument's name. */
const ARG_ALIASES: Record<string, string[]> = { cmd: ['command'] };

/**
 * The call's arguments with an alias copied to the required name it stands for. It runs before the hooks, the
 * permission check and validateArgs: all three read `cmd`, so a call made with `command` must not reach them as
 * a call with no command, nor fail as one.
 */
export function withArgAliases(schema: ToolSchema, args: Record<string, unknown>): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const required = Array.isArray(schema.parameters.required) ? schema.parameters.required as string[] : [];
  const out = { ...args };
  for (const key of required) {
    if (!Object.hasOwn(out, key)) {
      const alias = (ARG_ALIASES[key] ?? []).find((a) => Object.hasOwn(args, a));
      if (alias !== undefined) out[key] = args[alias];
    }
  }
  return out;
}

/** The small JSON Schema subset the tool schemas use: enough to reject a bad call before it reaches a tool. */
export function validateArgs(schema: ToolSchema, args: Record<string, unknown>): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return `Tool ${schema.name}: arguments must be an object.`;
  const properties = (schema.parameters.properties ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  const required = Array.isArray(schema.parameters.required) ? schema.parameters.required as string[] : [];
  for (const key of required) {
    if (!Object.hasOwn(args, key)) return `Tool ${schema.name}: missing required argument "${key}".`;
  }
  for (const [key, rule] of Object.entries(properties)) {
    const value = args[key];
    if (!rule || typeof rule !== 'object' || value === undefined) continue;
    const type = rule.type;
    const numeric = typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
    const ok = type === 'string' ? typeof value === 'string'
      : type === 'integer' ? numeric && Number.isInteger(Number(value))
      : type === 'number' ? numeric
      : type === 'boolean' ? typeof value === 'boolean'
      : type === 'array' ? Array.isArray(value)
      : type === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value)
      : true;
    if (!ok) return `Tool ${schema.name}: argument "${key}" must be ${type}.`;
    if (Array.isArray(rule.enum) && rule.enum.every((v) => v === null || typeof v !== 'object') && !rule.enum.includes(value)) return `Tool ${schema.name}: argument "${key}" must be one of: ${rule.enum.join(', ')}.`;
  }
  return null;
}

const BY_NAME = new Map(TOOLS.map((t) => [t.schema.name, t]));

/** The tool a call names: a built-in, lookup when the run has an index, or one the chat added. */
export function resolveTool(deps: AgentDeps, name: string): Tool | undefined {
  if (name === lookupTool.schema.name && deps.lib) return lookupTool;
  return BY_NAME.get(name) ?? deps.extraTools?.find((t) => t.schema.name === name);
}
