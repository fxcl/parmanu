import type { Resources } from '../resources/load';
import { expandTemplate, splitArgs } from '../resources/prompts';
import { skillMessage } from '../resources/skills';
import { COMMANDS } from './command-defs';

const isBuiltin = (name: string) => COMMANDS.some((c) => c.name === name || c.aliases?.includes(name));

/** `/skill:name args` and `/template args` as the message to send; null for anything else (built-in commands win). */
export function expandInput(input: string, r: Pick<Resources, 'skills' | 'prompts'>): string | null {
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(input.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const rest = m[2]!.trim();
  if (name.startsWith('skill:')) {
    const s = r.skills.find((k) => k.name === name.slice('skill:'.length));
    return s ? skillMessage(s, rest) : null;
  }
  if (isBuiltin(name)) return null;
  const p = r.prompts.find((k) => k.name === name);
  return p ? expandTemplate(p.body, splitArgs(rest)) : null;
}

/** The skills and templates as slash-menu entries, listed after the built-in commands. */
export function resourceCommands(r: Pick<Resources, 'skills' | 'prompts'>): Array<{ name: string; help: string }> {
  return [
    ...r.skills.map((s) => ({ name: `skill:${s.name}`, help: s.description })),
    ...r.prompts
      .filter((p) => !isBuiltin(p.name))
      .map((p) => ({ name: p.name, help: p.argumentHint ? `${p.argumentHint}  ${p.description}` : p.description })),
  ];
}
