/** The system message and the harness's fixed words to the model. */

import { homedir } from 'node:os';
import { keywordsOf, loadRules, selectRuleSections } from '../context/files';
import type { ToolSchema } from '../llm/types';
import { AUTHORITY, promptSections, type PromptSection } from './prompt';
import { SUBAGENT_GUIDE } from './fullprompt';
import { modeOf, schemasFor } from './schemas';
import type { AgentDeps } from './state';

/** Chat: a reply with no text gets one nudge to answer in words. Runs and evals never send it. */
export const CHAT_SAY_IT = 'Your reply had no text. Answer the user in plain words now: what you found or did. Do not call a tool.';

function rulesFor(deps: AgentDeps, task: string): string {
  if (deps.contextFiles === false) return '';
  const rules = loadRules(deps.root, deps.home ?? homedir(), deps.includeGlobal);
  return rules.length ? selectRuleSections(rules, keywordsOf(task), 1500) : '';
}

/** The system message as named sections, so its order, source and budget can be checked before joining. */
function systemSections(deps: AgentDeps, task: string): PromptSection[] {
  const opts = {
    lookup: Boolean(deps.lib) && (!deps.only || deps.only.includes('lookup')),
    // One mode, chosen here: a subagent's narrow scope outranks whatever prompt mode the run was given.
    mode: deps.role === 'subagent' ? ('subagent' as const) : modeOf(deps),
  };
  const sections: PromptSection[] = deps.system?.replace !== undefined
    ? [{ id: 'replacement', source: 'chat', text: deps.system.replace }]
    : promptSections(rulesFor(deps, task), opts);
  if (deps.role === 'subagent' && deps.system?.replace !== undefined) {
    sections.push({ id: 'subagent-scope', source: 'builtin', text: `${AUTHORITY}\n\n${SUBAGENT_GUIDE}` });
  }
  if (deps.system?.append) sections.push({ id: 'append', source: 'chat', text: deps.system.append });
  return sections;
}

/** The system message: the built-in prompt or the chat's replacement, then anything the chat appends. */
export function systemFor(deps: AgentDeps, task: string): string {
  return systemSections(deps, task).map((s) => s.text).join('\n\n');
}

/** What the next request starts with, for /context: the system message and the tool schemas. */
export function contextParts(deps: AgentDeps): { system: string; tools: ToolSchema[] } {
  return { system: systemFor(deps, ''), tools: schemasFor(deps) };
}

export const STUCK_NOTE = (turns: number, failing: string) =>
  `Stop probing. For ${turns} turns in a row every command you sent was one the harness had already run on this same code, so nothing new can come of it.${failing}Pick the most likely cause from what you have already seen and, in your next reply, edit the source file to fix it. If you cannot tell the cause, read the source file and the test that fails, then edit.`;
