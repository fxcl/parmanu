import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/**
 * The trusted list as a write must see it: a file that exists but does not parse is an error, not an empty
 * list. Reading leniently is safe (untrusted is the safe direction); writing over it would silently drop
 * every project trusted so far, which is how the file got broken matters less than not making it worse.
 */
function trustedForWrite(env: Env): string[] {
  const p = trustPath(env);
  if (!existsSync(p)) return [];
  let j: { projects?: unknown };
  try {
    j = JSON.parse(readFileSync(p, 'utf8')) as { projects?: unknown };
  } catch (e) {
    throw new Error(`${p}: not valid JSON (${(e as Error).message}); refusing to overwrite it`);
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${p}: expected a JSON object; refusing to overwrite it`);
  return Array.isArray(j.projects) ? j.projects.map(String) : [];
}

export const isTrusted = (env: Env, root: string) => trusted(env).includes(resolve(root));

export function trustProject(env: Env, root: string): void {
  const list = trustedForWrite(env);
  if (list.includes(resolve(root))) return;
  mkdirSync(settingsHome(env), { recursive: true });
  writeFileSync(trustPath(env), `${JSON.stringify({ projects: [...list, resolve(root)] }, null, 2)}\n`);
}

