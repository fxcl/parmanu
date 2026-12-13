import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Env, settingsHome } from '../config/settings';
import { docsTool } from '../docs/embedded';
import { isTrusted } from '../models/registry';
import type { PackageResources } from '../packages/resources';
import { loadPackages } from '../packages/store';
import type { Tool } from '../tools/types';
import { type AgentDef, discoverAgents } from '../agents/defs';
import { discoverPrompts, type PromptTemplate } from './prompts';
import { discoverSkills, type Skill, skillsSection, skillToolFor } from './skills';

export interface ResourceFlags {
  /** false: --no-context-files (no AGENTS.md or CLAUDE.md in the system prompt). */
  contextFiles?: boolean;
  /** --system-prompt: text, or a path to a file. */
  systemPrompt?: string;
  /** --append-system-prompt: text, or a path to a file. */
  appendSystemPrompt?: string;
}

export interface Resources {
  skills: Skill[];
  prompts: PromptTemplate[];
  /** Replaces parmanu's built-in system prompt. */
  systemReplace?: string;
  /** Added after the system prompt. */
  systemAppend?: string;
  contextFiles: boolean;
  /** Shown in yellow when the chat opens. */
  warnings: string[];
  /** The project's .anu resources that did not load because the project is not trusted. */
  untrusted: string[];
  /** Installed packages: their hooks, extensions and themes load beside these skills and prompts. */
  packages?: PackageResources[];
  /** Subagents for the task tool: agent files, then the built-in ones. */
  agents?: AgentDef[];
}

const PROJECT_FILES = ['skills', 'prompts', 'agents', 'SYSTEM.md', 'APPEND_SYSTEM.md', 'packages.json'];

/** A flag's value: the file's text when it names a file, the value itself otherwise. */
function textOrFile(root: string, v: string): string {
  try {
    const p = resolve(root, v);
    if (statSync(p).isFile()) return readFileSync(p, 'utf8').trim();
  } catch {
    // Not a path: the value is the text.
  }
  return v.trim();
}

const readIf = (p: string): string | undefined => (existsSync(p) ? readFileSync(p, 'utf8').trim() : undefined);

/** Everything the chat adds to the agent: skills, templates, system prompt files and flags, with warnings. */
export function loadResources(o: { env: Env; root: string; includeGlobal: boolean; home?: string; flags?: ResourceFlags }): Resources {
  const flags = o.flags ?? {};
  const trusted = isTrusted(o.env, o.root);
  const pk = loadPackages({ env: o.env, root: o.root, trusted, includeGlobal: o.includeGlobal });
  const opts = {
    env: o.env,
    root: o.root,
    trusted,
    includeGlobal: o.includeGlobal,
    home: o.home,
    packageSkills: pk.packages.flatMap((p) => p.skills),
    packagePrompts: pk.packages.flatMap((p) => p.prompts),
  };
  const sk = discoverSkills(opts);
  const pr = discoverPrompts(opts);
  const ag = discoverAgents({ ...opts, packageAgents: pk.packages.flatMap((p) => p.agents) });
  const warnings = [...pk.warnings, ...sk.warnings, ...pr.warnings, ...ag.warnings];
  const proj = join(o.root, '.anu');
  const glob = settingsHome(o.env);

  const untrusted = trusted ? [] : PROJECT_FILES.filter((f) => existsSync(join(proj, f))).map((f) => `.anu/${f}`);
  if (untrusted.length) warnings.push(`This project has ${untrusted.join(', ')}, which parmanu loads only after you trust the project: /trust`);

  let systemReplace: string | undefined;
  let source = '';
  if (flags.systemPrompt !== undefined) {
    systemReplace = textOrFile(o.root, flags.systemPrompt);
    source = '--system-prompt';
  } else if (trusted && existsSync(join(proj, 'SYSTEM.md'))) {
    systemReplace = readIf(join(proj, 'SYSTEM.md'));
    source = join(proj, 'SYSTEM.md');
  } else if (o.includeGlobal && existsSync(join(glob, 'SYSTEM.md'))) {
    systemReplace = readIf(join(glob, 'SYSTEM.md'));
    source = join(glob, 'SYSTEM.md');
  }
  if (systemReplace !== undefined) warnings.push(`The system prompt is replaced (${source}): parmanu's built-in instructions are off.`);

  const appends = [
    o.includeGlobal ? readIf(join(glob, 'APPEND_SYSTEM.md')) : undefined,
    trusted ? readIf(join(proj, 'APPEND_SYSTEM.md')) : undefined,
    flags.appendSystemPrompt !== undefined ? textOrFile(o.root, flags.appendSystemPrompt) : undefined,
  ].filter((s): s is string => Boolean(s));

  return {
    skills: sk.skills,
    prompts: pr.prompts,
    agents: ag.agents,
    ...(systemReplace !== undefined ? { systemReplace } : {}),
    ...(appends.length ? { systemAppend: appends.join('\n\n') } : {}),
    contextFiles: flags.contextFiles !== false,
    warnings,
    untrusted,
    ...(pk.packages.length ? { packages: pk.packages } : {}),
  };
}

/** The agent's system field: the replacement, and the appended text plus the skills section. */
export function systemFor(r: Resources): { replace?: string; append?: string } {
  const append = [r.systemAppend, skillsSection(r.skills)].filter(Boolean).join('\n\n');
  return { ...(r.systemReplace !== undefined ? { replace: r.systemReplace } : {}), ...(append ? { append } : {}) };
}

/** The chat's extra tools: docs always, skill when a skill the model may invoke exists. */
export function toolsFor(r: Resources): Tool[] {
  return r.skills.some((s) => !s.disableModelInvocation) ? [docsTool, skillToolFor(r.skills)] : [docsTool];
}
