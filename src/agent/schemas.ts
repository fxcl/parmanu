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
export const promptModeFromEnv = (env: Record<string, string | undefined>): PromptMode => {
  if (env.ANU_PROMPT === 'freehand') {
    // Freehand drops the method scaffolding small models need (prompt.ts); say so where it is switched on, so an
    // inherited or copied ANU_PROMPT=freehand does not silently degrade a small local model.
    console.warn('ANU_PROMPT=freehand: minimal guidance meant for eval comparison on capable models; do not use it with small local models, which need the method scaffolding it drops.');
    return 'freehand';
  }
  return env.ANU_PROMPT === 'full' ? 'full' : env.ANU_PROMPT === 'long' ? 'long' : 'short';
};
export const modeOf = (deps: AgentDeps): PromptMode => {
  const mode = deps.promptMode ?? 'short';
  // Full mode's system prompt plus full tool descriptions measure ~7.3k tokens: a quarter of a 32k window
  // before the task, rules or history, so below 64k the run gets the long guide instead, in prompt and
  // schemas together (both read the mode here). Freehand drops the method scaffolding small models need,
  // so at or below 32k it gets short instead: a startup warning (promptModeFromEnv) does not rescue an
  // inherited or copied ANU_PROMPT=freehand on a small local model, the downgrade does. The comparison
  // includes 32768 itself because that is DEFAULT_WINDOW, the fallback detectWindow returns when a server
  // reports no window at all: a strict < would let exactly the unmeasured small-local case keep freehand.
  // An unknown window (0) keeps the requested mode, so an explicit eval ask is honoured when unmeasured.
  if (mode === 'full' && deps.window > 0 && deps.window < 65536) return 'long';
  if (mode === 'freehand' && deps.window > 0 && deps.window <= 32768) return 'short';
  return mode;
};
// A subagent's role outranks the run's prompt mode here too (prompt.ts picks its guide the same way), so a
// chat subagent inheriting promptMode 'full' from its parent does not pay for full tool descriptions.
const baseSchemas = (deps: AgentDeps) =>
  deps.role !== 'subagent' && modeOf(deps) === 'full' ? (deps.lib ? FULL.lib : FULL.plain) : deps.lib ? LIB_SCHEMAS : SCHEMAS;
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

/** One alias copy or scalar coercion withArgAliasesTracked performed, by name and value type only: never the value,
 * which may be a credential or file content the run's ledger should not carry. */
export interface ArgAdjustment { kind: 'alias' | 'coerce'; from: string; to: string; fromType: string; toType: string }

/**
 * The call's arguments normalized for the hooks, the permission check and the tool itself: an alias copied to
 * the required name it stands for (`command` must not reach them as a call with no `cmd`), and a scalar the
 * model wrote as a string coerced to the type its schema declares. validateArgs already accepts numeric
 * strings, but tools disagree on coercing them (fs does, bash's timeout_s does not), so the conversion
 * happens once, here. A string that does not parse is left alone for validateArgs to reject by name.
 * Also returns what it changed, so callers can ledger the adjustment without re-deriving it.
 */
export function withArgAliasesTracked(schema: ToolSchema, args: Record<string, unknown>): { args: Record<string, unknown>; adjustments: ArgAdjustment[] } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { args, adjustments: [] };
  const adjustments: ArgAdjustment[] = [];
  const required = Array.isArray(schema.parameters.required) ? schema.parameters.required as string[] : [];
  const out = { ...args };
  for (const key of required) {
    if (!Object.hasOwn(out, key)) {
      const alias = (ARG_ALIASES[key] ?? []).find((a) => Object.hasOwn(args, a));
      if (alias !== undefined) {
        out[key] = args[alias];
        adjustments.push({ kind: 'alias', from: alias, to: key, fromType: typeof args[alias], toType: typeof out[key] });
      }
    }
  }
  const properties = (schema.parameters.properties ?? {}) as Record<string, { type?: string }>;
  for (const [key, rule] of Object.entries(properties)) {
    const value = out[key];
    if (!rule || typeof value !== 'string') continue;
    if (rule.type === 'boolean') {
      const t = value.trim().toLowerCase();
      if (t === 'true' || t === 'false') {
        out[key] = t === 'true';
        adjustments.push({ kind: 'coerce', from: key, to: key, fromType: 'string', toType: 'boolean' });
      }
    } else if (rule.type === 'integer' || rule.type === 'number') {
      const t = value.trim();
      const n = Number(t);
      if (t !== '' && Number.isFinite(n)) {
        out[key] = n;
        adjustments.push({ kind: 'coerce', from: key, to: key, fromType: 'string', toType: 'number' });
      }
    }
  }
  return { args: out, adjustments };
}

/** Ledger one call's alias/coercion adjustments on the run ledger, so a surprising rescue is visible after the fact. */
export function ledgerArgAdjustments(ledger: { append(t: string, data?: Record<string, unknown>): unknown }, tool: string, turn: number, adjustments: ArgAdjustment[]): void {
  if (adjustments.length) ledger.append('arg_coerced', { tool, turn, adjustments });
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
