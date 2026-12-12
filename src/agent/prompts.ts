/** The system message and the harness's fixed words to the model. */

import { homedir } from 'node:os';
import { keywordsOf, loadRules, selectRuleSections } from '../context/files';
import type { ToolSchema } from '../llm/types';
import { systemPrompt } from './prompt';
import { modeOf, schemasFor } from './schemas';
import type { AgentDeps } from './state';

/** Chat: a reply with no text gets one nudge to answer in words. Runs and evals never send it. */
export const CHAT_SAY_IT = 'Your reply had no text. Answer the user in plain words now: what you found or did. Do not call a tool.';

function rulesFor(deps: AgentDeps, task: string): string {
  if (deps.contextFiles === false) return '';
  const rules = loadRules(deps.root, deps.home ?? homedir(), deps.includeGlobal);
  return rules.length ? selectRuleSections(rules, keywordsOf(task), 1500) : '';
}

/** The system message: the built-in prompt or the chat's replacement, then anything the chat appends. */
export function systemFor(deps: AgentDeps, task: string): string {
  const base =
    deps.system?.replace ??
    systemPrompt(rulesFor(deps, task), { lookup: Boolean(deps.lib), long: modeOf(deps) === 'long', full: modeOf(deps) === 'full' });
  return deps.system?.append ? `${base}\n\n${deps.system.append}` : base;
}

/** What the next request starts with, for /context: the system message and the tool schemas. */
export function contextParts(deps: AgentDeps): { system: string; tools: ToolSchema[] } {
  return { system: systemFor(deps, ''), tools: schemasFor(deps) };
}

export const STUCK_NOTE = (turns: number, failing: string) =>
  `Stop probing. For ${turns} turns in a row every command you sent was one the harness had already run on this same code, so nothing new can come of it.${failing}Pick the most likely cause from what you have already seen and, in your next reply, edit the source file to fix it. If you cannot tell the cause, read the source file and the test that fails, then edit.`;
