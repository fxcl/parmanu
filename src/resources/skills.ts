import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Env, settingsHome } from '../config/settings';
import { parseFrontmatter } from '../context/files';
import { ToolError, type Tool } from '../tools/types';

export interface Skill {
  name: string;
  description: string;
  path: string;
  body: string;
  /** `disable-model-invocation: true`: kept for `/skill:name`, hidden from the model and the skill tool. */
  disableModelInvocation?: boolean;
}

/** The skills the model may see and invoke; the rest stay reachable only from the person's slash command. */
export const modelSkills = (skills: Skill[]): Skill[] => skills.filter((s) => !s.disableModelInvocation);

export interface DiscoverOpts {
  env: Env;
  root: string;
  /** The project is trusted: its .anu resources load. */
  trusted: boolean;
  /** false (--no-global): nothing from outside the repo. */
  includeGlobal: boolean;
  /** The user's home; tests pass a temp dir. */
  home?: string;
  /** Installed packages' skill folders, read after parmanu's own. */
  packageSkills?: string[];
  /** Installed packages' prompt folders (a plugin's commands/), read after parmanu's own. */
  packagePrompts?: string[];
}

/** Skill and template names: lowercase letters, digits and dashes. */
export const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The first folder with a name wins: .anu/skills (trusted), the project's, parmanu's home, the global ones, then packages'. */
export function discoverSkills(o: DiscoverOpts): { skills: Skill[]; warnings: string[] } {
  const home = o.home ?? homedir();
  const dirs: string[] = [];
  if (o.trusted) dirs.push(join(o.root, '.anu', 'skills'));
  dirs.push(join(o.root, '.claude', 'skills'), join(o.root, '.agents', 'skills'), join(o.root, '.pi', 'skills'));
  if (o.includeGlobal) {
    dirs.push(join(settingsHome(o.env), 'skills'), join(home, '.claude', 'skills'), join(home, '.agents', 'skills'), join(home, '.pi', 'agent', 'skills'));
  }
  dirs.push(...(o.packageSkills ?? []));
  const out = new Map<string, Skill>();
  const warnings: string[] = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of [...new Bun.Glob('*/SKILL.md').scanSync({ cwd: d })].sort()) {
      const path = join(d, f);
      const { data, body } = parseFrontmatter(readFileSync(path, 'utf8'));
      const name = data.name || f.split(/[\\/]/)[0]!;
      if (!NAME.test(name)) {
        warnings.push(`Skipped skill ${path}: the name "${name}" must be lowercase letters, digits and dashes.`);
        continue;
      }
      if (!data.description) {
        warnings.push(`Skipped skill ${path}: it has no description in its frontmatter.`);
        continue;
      }
      if (!out.has(name)) out.set(name, { name, description: data.description, path, body: body.trim(), disableModelInvocation: (data['disable-model-invocation'] ?? '').toLowerCase() === 'true' });
    }
  }
  return { skills: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings };
}

/** The part of the system prompt that lists the skills; empty when there are none the model may invoke. */
export function skillsSection(skills: Skill[]): string {
  const visible = modelSkills(skills);
  if (!visible.length) return '';
  return [
    '# Skills',
    'A skill is a set of instructions for one kind of task. When the task matches a skill below, call the skill tool with its name first and follow what it returns.',
    ...visible.map((s) => `- ${s.name}: ${s.description}`),
  ].join('\n');
}

/** The skill tool: returns a skill's instructions (the read tool cannot leave the repo, and skills often live outside it). */
export function skillToolFor(skills: Skill[]): Tool {
  return {
    readOnly: true,
    schema: {
      name: 'skill',
      description: 'Load the full instructions of a skill listed in the system prompt.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
    async run(args) {
      const visible = modelSkills(skills);
      const s = visible.find((k) => k.name === args.name);
      if (!s) throw new ToolError(`unknown skill: ${String(args.name)}. Skills: ${visible.map((k) => k.name).join(', ')}`);
      return s.body;
    },
  };
}

/** What `/skill:name args` sends: the skill's instructions, then what the user typed after the name. */
export function skillMessage(s: Skill, args: string): string {
  return `Use the skill "${s.name}" (${s.path}):\n\n${s.body}${args ? `\n\n${args}` : ''}`;
}
