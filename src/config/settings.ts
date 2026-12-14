import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '../util';

export type Env = Record<string, string | undefined>;

export interface Settings {
  model?: string;
  baseUrl?: string;
  /** ANU_* variables, as strings, exactly as they would be set in the shell. */
  env?: Record<string, string>;
}

/**
 * The harness switches of the run that scored 45/45 (commit a339c66). Chat and `anu -p` start from these;
 * `anu run` and `anu resume` never apply settings, so eval configs behave exactly as before.
 */
export const DEFAULT_ENV: Readonly<Record<string, string>> = {
  ANU_RACE: '0',
  ANU_LOOP: '0',
  ANU_TEMPERATURE: '1.0',
  ANU_PROMPT: 'full',
  ANU_DESIGN: '1',
  ANU_CALLSITE: '1',
  ANU_HANG: '1',
  ANU_WHY: '1',
};

export const settingsHome = (env: Env): string => env.ANU_HOME || join(homedir(), '.anu');
export const globalSettingsPath = (env: Env): string => join(settingsHome(env), 'settings.json');
export const projectSettingsPath = (root: string): string => join(root, '.anu', 'settings.json');

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${path}: not valid JSON (${(e as Error).message})`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${path}: expected a JSON object`);
  const o = raw as Record<string, unknown>;
  const s: Settings = {};
  if (typeof o.model === 'string') s.model = o.model;
  if (typeof o.baseUrl === 'string') s.baseUrl = o.baseUrl;
  if (o.env && typeof o.env === 'object' && !Array.isArray(o.env)) {
    s.env = {};
    for (const [k, v] of Object.entries(o.env as Record<string, unknown>)) if (typeof v === 'string') s.env[k] = v;
  }
  return s;
}

export interface Applied {
  env: Env;
  /** The settings files that exist and were read, global first. */
  files: string[];
}

/** Defaults, then ~/.anu/settings.json, then <root>/.anu/settings.json, then the variables already set. */
export function applySettings(env: Env, root: string): Applied {
  const files: string[] = [];
  const out: Env = { ...DEFAULT_ENV };
  for (const p of [globalSettingsPath(env), projectSettingsPath(root)]) {
    if (!existsSync(p)) continue;
    files.push(p);
    const s = readSettings(p);
    Object.assign(out, s.env ?? {});
    if (s.model) out.ANU_MODEL = s.model;
    if (s.baseUrl) out.ANU_BASE_URL = s.baseUrl;
  }
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return { env: out, files };
}

/** Sets one key (model, baseUrl or env.NAME) in a settings file, creating it if needed. */
export function setSetting(path: string, key: string, value: string): Settings {
  const s = readSettings(path);
  if (key === 'model') s.model = value;
  else if (key === 'baseUrl') s.baseUrl = value;
  else if (/^env\.[A-Z][A-Z0-9_]*$/.test(key)) s.env = { ...s.env, [key.slice(4)]: value };
  else throw new Error(`unknown setting ${key}: use model, baseUrl or env.<NAME>`);
  mkdirSync(dirname(path), { recursive: true });
  // Through a temp file (writeFileAtomic): settings is read by every command, so a crash mid-write would
  // leave a half JSON that breaks them all until it is fixed by hand.
  writeFileAtomic(path, `${JSON.stringify(s, null, 2)}\n`);
  return s;
}
