import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { settingsHome } from '../config/settings';
import { resolveApiKey } from '../llm/key';
import { readAuth, resolveKeyValue } from './auth';
import { applyCatalog, catalogEntry, loadCatalog, type Catalog } from './catalog';
import { type Api, PRESETS, presetFor } from './presets';
import type { Level } from './thinking';

type Env = Record<string, string | undefined>;

export interface ModelDef {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<'text' | 'image'>;
  temperature?: number;
  toolMode?: 'native' | 'text';
  chatTemplateKwargs?: Record<string, unknown>;
  thinkingLevels?: Partial<Record<Level, { deep: number; routine: number }>>;
  /** US dollars per million tokens. */
  cost?: { input: number; output: number; cacheRead?: number };
}

/** How requests authenticate besides a key: AWS SigV4 for Bedrock, an Azure AD token for Azure. */
export type Auth = 'aws-sigv4' | 'azure-ad';

export interface ProviderDef {
  baseUrl: string;
  api: Api;
  apiKey?: string;
  headers?: Record<string, string>;
  auth?: Auth;
  /** The AWS region Bedrock requests are signed for. */
  region?: string;
  models: ModelDef[];
}

export interface Registry {
  providers: Record<string, ProviderDef>;
  warnings: string[];
  /** The offline model catalog snapshot (models.dev, trimmed); absent in hand-built registries. */
  catalog?: Catalog;
}

const APIS: Api[] = ['openai-completions', 'anthropic-messages'];
const AUTHS: Auth[] = ['aws-sigv4', 'azure-ad'];
export const DEFAULT_BASE_URL = 'http://localhost:8080/v1';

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

function mergeModels(a: ModelDef[], b: ModelDef[]): ModelDef[] {
  const out = a.map((m) => ({ ...m }));
  for (const m of b) {
    const i = out.findIndex((x) => x.id === m.id);
    if (i >= 0) out[i] = { ...out[i]!, ...m };
    else out.push({ ...m });
  }
  return out;
}

function readFile(file: string, into: Record<string, ProviderDef>, warn: (s: string) => void, env: Env): void {
  if (!existsSync(file)) return;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    warn(`${file}: not valid JSON`);
    return;
  }
  const providers = (raw as { providers?: unknown } | null)?.providers;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) {
    warn(`${file}: expected {"providers": {...}}`);
    return;
  }
  for (const [name, v] of Object.entries(providers as Record<string, unknown>)) {
    const p = (v ?? {}) as Record<string, unknown>;
    const prev = into[name];
    let auth = prev?.auth;
    if (p.auth !== undefined) {
      if (AUTHS.includes(p.auth as Auth)) auth = p.auth as Auth;
      else warn(`${file}: provider ${name}: unknown auth ${String(p.auth)}`);
    }
    const bedrock = auth === 'aws-sigv4';
    const region = bedrock ? ((typeof p.region === 'string' ? p.region : prev?.region) ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? 'us-east-1') : undefined;
    const baseUrl = typeof p.baseUrl === 'string' ? p.baseUrl : (prev?.baseUrl ?? (bedrock ? `https://bedrock-runtime.${region}.amazonaws.com` : undefined));
    if (!baseUrl) {
      warn(`${file}: provider ${name}: baseUrl is required`);
      continue;
    }
    let api = prev?.api ?? (bedrock ? 'anthropic-messages' : 'openai-completions');
    if (p.api !== undefined) {
      if (APIS.includes(p.api as Api)) api = p.api as Api;
      else warn(`${file}: provider ${name}: unknown api ${String(p.api)}`);
    }
    if (bedrock && api !== 'anthropic-messages') {
      warn(`${file}: provider ${name}: auth aws-sigv4 needs api anthropic-messages`);
      continue;
    }
    const models: ModelDef[] = [];
    for (const m of Array.isArray(p.models) ? p.models : []) {
      if (!m || typeof m !== 'object' || typeof (m as ModelDef).id !== 'string' || !(m as ModelDef).id) {
        warn(`${file}: provider ${name}: a model without an id`);
        continue;
      }
      models.push(m as ModelDef);
    }
    into[name] = {
      baseUrl,
      api,
      ...(typeof p.apiKey === 'string' ? { apiKey: p.apiKey } : prev?.apiKey ? { apiKey: prev.apiKey } : {}),
      ...(p.headers && typeof p.headers === 'object' ? { headers: { ...prev?.headers, ...(p.headers as Record<string, string>) } } : prev?.headers ? { headers: prev.headers } : {}),
      ...(auth ? { auth } : {}),
      ...(region ? { region } : {}),
      models: mergeModels(prev?.models ?? [], models),
    };
  }
}

export function loadRegistry(env: Env, root: string): Registry {
  const warnings: string[] = [];
  const providers: Record<string, ProviderDef> = {};
  for (const [name, p] of Object.entries(PRESETS)) providers[name] = { baseUrl: p.baseUrl, api: p.api, models: [] };
  providers.local = { baseUrl: env.ANU_BASE_URL ?? DEFAULT_BASE_URL, api: 'openai-completions', models: [] };
  readFile(join(settingsHome(env), 'models.json'), providers, (s) => warnings.push(s), env);
  const project = join(root, '.anu', 'models.json');
  if (existsSync(project)) {
    if (isTrusted(env, root)) readFile(project, providers, (s) => warnings.push(s), env);
    else warnings.push(`${project}: ignored, this project is not trusted (trust it with: anu trust)`);
  }
  return { providers, warnings, catalog: loadCatalog(env) };
}

export interface Resolved {
  providerName: string;
  provider: ProviderDef;
  model: ModelDef;
}

/** 'provider/model', or a model id of the local provider. Unknown models get a bare definition. */
export function resolveModel(reg: Registry, ref: string): Resolved {
  const slash = ref.indexOf('/');
  const head = slash > 0 ? ref.slice(0, slash) : '';
  const providerName = head && head !== 'local' && reg.providers[head] ? head : 'local';
  const id = providerName === 'local' && head !== 'local' ? ref : ref.slice(slash + 1);
  const provider = reg.providers[providerName]!;
  const found = provider.models.find((m) => m.id === id) ?? { id };
  const entry = reg.catalog ? catalogEntry(reg.catalog, id) : undefined;
  return { providerName, provider, model: applyCatalog(found, entry, providerName === 'local') };
}

/** auth.json, then the provider's apiKey, then the preset's variable; local falls back to ANU_API_KEY / LlamaForge. Never log it. */
export function keyFor(env: Env, reg: Registry, providerName: string): string | null {
  const stored = readAuth(env)[providerName]?.apiKey;
  if (stored) return resolveKeyValue(stored, env);
  const own = reg.providers[providerName]?.apiKey;
  if (own) return resolveKeyValue(own, env);
  const preset = presetFor(providerName);
  if (preset) return env[preset.keyEnv] || null;
  if (providerName === 'local') return resolveApiKey(env) ?? null;
  return null;
}
