import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { settingsHome } from './settings';

type Env = Record<string, string | undefined>;

/**
 * Whether this project's own files (models, skills, prompts, hooks) may be read.
 * Trust is a config concern, not a model-registry one: the registry, resource
 * loading and package installs all gate on it, so it lives here beside settings.
 */
const trustPath = (env: Env) => join(settingsHome(env), 'trusted.json');

function trusted(env: Env): string[] {
  try {
    const j = JSON.parse(readFileSync(trustPath(env), 'utf8')) as { projects?: unknown };
    return Array.isArray(j.projects) ? j.projects.map(String) : [];
  } catch {
    return [];
  }
}

export const isTrusted = (env: Env, root: string) => trusted(env).includes(resolve(root));

export function trustProject(env: Env, root: string): void {
  const list = trusted(env);
  if (list.includes(resolve(root))) return;
  mkdirSync(settingsHome(env), { recursive: true });
  writeFileSync(trustPath(env), `${JSON.stringify({ projects: [...list, resolve(root)] }, null, 2)}\n`);
}

