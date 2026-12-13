import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { settingsHome } from '../config/settings';

type Env = Record<string, string | undefined>;
export type AuthFile = Record<string, { apiKey: string }>;

export const authPath = (env: Env) => join(settingsHome(env), 'auth.json');

export function readAuth(env: Env): AuthFile {
  const p = authPath(env);
  if (!existsSync(p)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    throw new Error(`${p}: not valid JSON`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${p}: expected a JSON object`);
  const out: AuthFile = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = (v as { apiKey?: unknown } | null)?.apiKey;
    if (typeof key === 'string' && key) out[k] = { apiKey: key };
  }
  return out;
}

function writeAuth(env: Env, a: AuthFile): void {
  const home = settingsHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    // An earlier version may have left the home open to other local accounts; writing credentials tightens it.
    chmodSync(home, 0o700);
  } catch {
    // Windows: see the file chmod below.
  }
  const p = authPath(env);
  writeFileSync(p, `${JSON.stringify(a, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(p, 0o600);
  } catch {
    // Windows: the file stays under the user's profile, which only that user can read by default.
  }
}

export function setKey(env: Env, provider: string, value: string): void {
  writeAuth(env, { ...readAuth(env), [provider]: { apiKey: value } });
}

export function removeKey(env: Env, provider: string): boolean {
  const a = readAuth(env);
  if (!a[provider]) return false;
  delete a[provider];
  writeAuth(env, a);
  return true;
}

/** A literal, $NAME or !command. Null when $NAME is unset. Never log the result. */
export function resolveKeyValue(value: string, env: Env): string | null {
  if (value.startsWith('$')) return env[value.slice(1)] || null;
  if (!value.startsWith('!')) return value;
  const cmd = value.slice(1);
  const argv = process.platform === 'win32' ? ['cmd', '/d', '/s', '/c', cmd] : ['sh', '-c', cmd];
  const r = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe', timeout: 5000 });
  if (r.exitCode !== 0) throw new Error(`key command failed (exit ${r.exitCode ?? 'timeout'}): ${cmd}`);
  return r.stdout.toString().trim() || null;
}
